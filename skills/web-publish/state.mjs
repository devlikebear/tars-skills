// The saved state of one app: what TARS made in the account, and the only
// proof of what it may change or delete. It holds no secret. CONTRACT.md
// lists the fields.
import fs from 'node:fs'
import path from 'node:path'

import { isAppName } from './address.mjs'
import { isDatabaseId, isWorkerId } from './api.mjs'
import { PublishError } from './errors.mjs'
import { withLock, writeAtomic } from './files.mjs'
import { MIGRATION_NAME } from './migrations.mjs'

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const isHex = (value, length) => typeof value === 'string' && value.length === length && /^[0-9a-f]+$/.test(value)
// `test` alone would turn a list into text, which can overflow the stack.
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value)
const hasOnly = (value, keys) => isObject(value) && Object.keys(value).sort().join() === [...keys].sort().join()
const orNull = (check) => (value) => value === null || check(value)

const FIELDS = {
  schema: (v) => v === 1,
  account: (v) => isHex(v, 32),
  name: (v) => typeof v === 'string' && isAppName(v),
  address: (v, state) => typeof v === 'string' && v.startsWith(`https://${state.name}.`) && /^https:\/\/[a-z0-9-]+\.[a-z0-9-]{1,63}\.workers\.dev$/.test(v),
  // `tag` marks a Worker this CLI made, in case the answer with its id is lost.
  worker: orNull((v) => hasOnly(v, ['id', 'tag']) && orNull(isWorkerId)(v.id) && matches(v.tag, /^tars-publish-[0-9a-f]{32}$/)),
  database: orNull((v) => hasOnly(v, ['id', 'name', 'status']) && matches(v.name, /^tars-[a-z0-9-]{1,60}$/) &&
    ((v.status === 'creating' && v.id === null) || (v.status === 'created' && isDatabaseId(v.id)))),
  migrations: (v) => Array.isArray(v) && v.every((m) => hasOnly(m, ['name', 'sha256', 'status']) &&
    matches(m.name, MIGRATION_NAME) && isHex(m.sha256, 64) && ['applying', 'applied'].includes(m.status)),
  last_publish: orNull((v) => hasOnly(v, ['marker_path', 'marker_value', 'status']) &&
    matches(v.marker_path, /^\/tars-publish\/[0-9a-f]{32}\.txt$/) && isHex(v.marker_value, 32) && ['deploying', 'deployed'].includes(v.status)),
  address_enabled: orNull((v) => typeof v === 'boolean'),
  deletion: orNull((v) => hasOnly(v, ['worker', 'database']) && Object.values(v).every((s) => ['none', 'pending', 'deleting', 'deleted', 'missing'].includes(s))),
}

export function newState({ account, name, address }) {
  return { schema: 1, account, name, address, worker: null, database: null, migrations: [], last_publish: null, address_enabled: false, deletion: null }
}

/** The saved state, or null if there is none yet. Anything unexpected is refused. */
export function readState(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return null
  let state
  try {
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error()
    state = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    throw new PublishError('state_invalid')
  }
  if (!hasOnly(state, Object.keys(FIELDS)) || !Object.entries(FIELDS).every(([key, check]) => check(state[key], state))) {
    throw new PublishError('state_invalid')
  }
  return state
}

/** Runs `work` with the state locked. `save` writes it after each change. */
export function withState(file, work) {
  if (!fs.statSync(path.dirname(file), { throwIfNoEntry: false })?.isDirectory()) throw new PublishError('bad_arguments')
  return withLock(file, 'state_busy', 0, () => work(readState(file), (state) => writeAtomic(file, `${JSON.stringify(state, null, 2)}\n`)))
}
