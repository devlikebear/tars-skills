// Puts an app online. Everything that can be refused is checked before the
// first change, and the state is saved before and after each change. A cancel
// is checked before the first of those saves, and never interrupts an API
// change that has been sent. CONTRACT.md describes every partial failure.
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { addressOf, isAppName } from './address.mjs'
import { Cloudflare, isRefused } from './api.mjs'
import { build, checkSource, collectBuild } from './build.mjs'
import { deployConfig } from './config.mjs'
import { PublishError, refuseWith } from './errors.mjs'
import { comparePublished, FENCE_TABLE, MIGRATIONS_TABLE } from './migrations.mjs'
import { findTaggedWorker, ownedDatabase, ownedWorker, requireKnownDatabase, requireNotDeleted, workerUnknown } from './owned.mjs'
import { removeDir, stopIfCancelled, withTempDir } from './processes.mjs'
import { newState, withState } from './state.mjs'
import { hasLogin, withWrangler } from './wrangler.mjs'

const DEPLOY_TIMEOUT_MS = 15 * 60_000

export function publish(options, progress) {
  const { home, source, state: stateFile, name } = options
  if (!isAppName(name)) throw new PublishError('name_invalid')
  if (isInside(path.dirname(stateFile), source) || isInside(home, source) || isInside(source, home)) throw new PublishError('bad_arguments')
  const report = (label, status) => progress({ event: 'step', step: label, status })
  const step = async (label, work) => {
    report(label, 'started')
    const result = await work()
    report(label, 'done')
    return result
  }

  return withState(stateFile, async (saved, save) => {
    const { state, checked } = await step('check', () => {
      requireNotDeleted(saved)
      const current = matchState(saved, options)
      requireKnownDatabase(current)
      if (!hasLogin(home)) throw new PublishError('not_connected')
      return { state: current, checked: checkSource(source, current) }
    })
    report('build', 'started')
    return withTempDir(async (work) => {
      const app = await build(source, checked.files, work)
      // This folder is made only now, so the build could not prepare it.
      return withTempDir(async (stage) => {
        const collected = collectBuild(app, stage, checked.database)
        removeDir(work)
        report('build', 'done')
        return finish({ home, stage, state, save, checked, step, ...collected })
      })
    })
  })
}

async function finish({ home, stage, state, save, checked, step, settings, marker }) {
  const { cloudflare, pending } = await step('account', async () => {
    const client = await Cloudflare.connect(home, state.account)
    await requireAddress(client, state)
    if (state.worker?.id) await ownedWorker(client, state)
    else await requireFreeName(client, state)
    if (state.database) await settleMigrations(client, state, save)
    const compared = comparePublished(checked.migrations, state.migrations)
    refuseWith('source_refused', compared.problems)
    return { cloudflare: client, pending: compared.pending }
  })

  await step('worker', () => createWorker(cloudflare, state, save))
  await step('database', () => checked.database && createDatabase(cloudflare, state, save))
  await step('migrations', () => pending.length && applyMigrations(cloudflare, state, save, pending))
  await step('deploy', async () => {
    // Checked again because the earlier steps take time. Wrangler deploys by
    // name, so a short race is left between this check and its upload.
    await ownedWorker(cloudflare, state)
    await requireAddress(cloudflare, state)
    const config = deployConfig({ name: state.name, accountId: state.account, settings, database: checked.database ? state.database : null, markerPath: marker.path })
    await deploy({ home, stage, config, cloudflare, state, save, marker })
  })
  return { address: state.address, marker, state }
}

/** True if `inner` is `outer` or is inside it. Either may not exist yet. */
function isInside(inner, outer) {
  const real = (target) => {
    try {
      return fs.realpathSync.native(target)
    } catch {
      const parent = path.dirname(target)
      return parent === target ? target : path.join(real(parent), path.basename(target))
    }
  }
  return `${real(inner)}/`.startsWith(`${real(outer)}/`)
}

function matchState(saved, { account, name, address }) {
  // With nothing created or possibly created, the person can choose again.
  if (!saved || (!saved.worker && !saved.database)) return newState({ account, name, address })
  if (saved.account !== account || saved.name !== name) throw new PublishError('state_mismatch')
  if (saved.address !== address) throw new PublishError('state_mismatch')
  return saved
}

async function requireAddress(cloudflare, state) {
  const subdomain = await cloudflare.subdomain()
  // Wrangler must never reach a deploy in an account without a subdomain.
  if (!subdomain) throw new PublishError('subdomain_missing')
  if (addressOf(state.name, subdomain) !== state.address) throw new PublishError('address_mismatch')
}

// A saved tag with no id means that an earlier create may have worked, or may
// still arrive. Nothing here may forget that tag unless it finds the Worker.
async function requireFreeName(cloudflare, state) {
  const { other } = await findTaggedWorker(cloudflare, state)
  if (other) throw state.worker ? workerUnknown(state) : new PublishError('name_taken')
}

async function createWorker(cloudflare, state, save) {
  if (state.worker?.id) return
  const { ours, other } = await findTaggedWorker(cloudflare, state)
  if (other) throw state.worker ? workerUnknown(state) : new PublishError('name_taken')
  let worker = ours
  if (!worker) {
    stopIfCancelled()
    const isFirstTry = state.worker === null
    // A retry keeps the tag, so whichever request arrives first is ours.
    state.worker ??= { id: null, tag: `tars-publish-${randomBytes(16).toString('hex')}` }
    save(state)
    try {
      // Cloudflare's docs say this fails if the Worker already exists.
      worker = await cloudflare.createWorker(state.name, state.worker.tag)
    } catch (error) {
      if (!isRefused(error)) throw error
      const after = await findTaggedWorker(cloudflare, state)
      if (!after.ours) {
        if (!isFirstTry) throw after.other ? workerUnknown(state) : error
        state.worker = null
        save(state)
        throw after.other ? new PublishError('name_taken') : error
      }
      worker = after.ours
    }
  }
  state.worker.id = worker.id
  save(state)
}

async function createDatabase(cloudflare, state, save) {
  if (state.database) return
  stopIfCancelled()
  const short = state.name.slice(0, 30).replace(/-+$/, '')
  const name = `tars-${short}-${randomBytes(8).toString('hex')}`
  state.database = { id: null, name, status: 'creating' }
  save(state)
  let created
  try {
    created = await cloudflare.createDatabase(name)
  } catch (error) {
    // Unless it was clearly refused, it may exist. Making another, or taking
    // one over by name, is not safe.
    if (!isRefused(error)) requireKnownDatabase(state)
    state.database = null
    save(state)
    throw error
  }
  // If the name is not the one sent, later ownership checks refuse it.
  state.database = { id: created.uuid, name, status: 'created' }
  save(state)
}

// The fence.
//
// A migration request whose answer was lost could still arrive later, so one
// look at the database cannot prove that it was not applied. Each migration
// therefore starts with `checkFence`, which fails unless the fence holds that
// attempt's token. Once the fence is known to hold a new token, no earlier
// request can apply, and the database's list is the final answer.

const newToken = () => randomBytes(16).toString('hex')

const moveFence = (token) => `INSERT INTO ${FENCE_TABLE} (id, token) VALUES (1, '${token}') ON CONFLICT (id) DO UPDATE SET token = excluded.token`

// With another token, or none, the inner SELECT is NULL and the insert fails.
const checkFence = (token) => moveFence(token).replace(`'${token}'`, `(SELECT token FROM ${FENCE_TABLE} WHERE token = '${token}')`)

// Sent as one batch with the first move. No older request has the new token,
// so none can apply even if the app had removed these tables.
const prepareTables = (token) => [
  `CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (position INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ${FENCE_TABLE} (id INTEGER PRIMARY KEY CHECK (id = 1), token TEXT NOT NULL)`,
  moveFence(token),
]

const readList = (cloudflare, state) => cloudflare.select(state.database.id, `SELECT name, sha256 FROM ${MIGRATIONS_TABLE} ORDER BY position`)

/** Settles 'applying' entries, and makes sure the database's list matches the state. */
async function settleMigrations(cloudflare, state, save) {
  await ownedDatabase(cloudflare, state)
  const isUnsettled = state.migrations.some((m) => m.status === 'applying')
  let hasList = isUnsettled
  if (isUnsettled) {
    stopIfCancelled()
    await cloudflare.execute(state.database.id, prepareTables(newToken()))
  } else {
    hasList = (await cloudflare.select(state.database.id, `SELECT name FROM sqlite_master WHERE type = 'table' AND name = '${MIGRATIONS_TABLE}'`)).length > 0
  }
  const list = new Map((hasList ? await readList(cloudflare, state) : []).map((row) => [row.name, row.sha256]))
  const published = []
  for (const { name, sha256, status } of state.migrations) {
    const found = list.get(name)
    if (found === undefined && status === 'applying') continue
    if (found !== sha256) throw new PublishError('migration_record_mismatch')
    published.push({ name, sha256, status: 'applied' })
    list.delete(name)
  }
  if (list.size) throw new PublishError('migration_record_mismatch')
  if (isUnsettled) {
    state.migrations = published
    save(state)
  }
}

async function applyMigrations(cloudflare, state, save, pending) {
  const { id } = state.database
  let token = newToken()
  stopIfCancelled()
  await cloudflare.execute(id, prepareTables(token))

  for (const { name, sha256, statements } of pending) {
    stopIfCancelled()
    const entry = { name, sha256, status: 'applying' }
    state.migrations.push(entry)
    save(state)
    // One batch, so a migration and its record are kept or undone together.
    // Every value here was checked, and none can contain a quote.
    const record = `INSERT INTO ${MIGRATIONS_TABLE} (name, sha256) VALUES ('${name}', '${sha256}')`
    try {
      await cloudflare.execute(id, [checkFence(token), ...statements.map((s) => s.sql), record])
    } catch (error) {
      const file = `migrations/${name}`
      let list
      try {
        token = newToken()
        await cloudflare.execute(id, [moveFence(token)])
        list = await readList(cloudflare, state)
      } catch (settleError) {
        if (settleError.code === 'cancelled') throw settleError
        throw new PublishError('migration_result_unknown', { file })
      }
      // Even after an error, the list may show that it was applied.
      if (!list.some((row) => row.name === name && row.sha256 === sha256)) {
        state.migrations.pop()
        save(state)
        throw new PublishError(isRefused(error) ? 'migration_failed' : 'migration_interrupted', { ...error.details, file })
      }
    }
    entry.status = 'applied'
    save(state)
  }
}

async function deploy({ home, stage, config, cloudflare, state, save, marker }) {
  const configPath = path.join(stage, 'wrangler.json')
  fs.writeFileSync(configPath, JSON.stringify(config), { flag: 'wx' })
  let hasStarted = false
  try {
    // --config also keeps Wrangler from following .wrangler/deploy/config.json.
    const args = ['deploy', '--config', configPath, '--autoconfig=false', '--experimental-provision=false']
    const { ok } = await withWrangler(home, (wrangler) => {
      // Nothing is saved while this waits for the lock, so if Wrangler never
      // starts, what is known about the live version is kept.
      stopIfCancelled()
      state.last_publish = { marker_path: marker.path, marker_value: marker.value, status: 'deploying' }
      state.address_enabled = null
      save(state)
      hasStarted = true
      return wrangler(args, { timeoutMs: DEPLOY_TIMEOUT_MS })
    })
    const { subdomain } = await ownedWorker(cloudflare, state)
    if (!ok || subdomain?.enabled !== true || subdomain.previews_enabled !== false) throw new PublishError('deploy_unconfirmed')
  } catch (error) {
    if (!hasStarted || error.code === 'cancelled') throw error
    // The new version may be live. The server can look for its marker.
    throw new PublishError('deploy_unconfirmed', { address: state.address, marker })
  }
  state.last_publish.status = 'deployed'
  state.address_enabled = true
  save(state)
}
