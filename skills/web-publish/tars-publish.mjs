#!/usr/bin/env node
// Puts a vibe project online on Cloudflare. The TARS server runs this when a
// person clicks. Commands, fields and error codes are in CONTRACT.md.
import path from 'node:path'

import { checkName, createSubdomain } from './address.mjs'
import { Cloudflare } from './api.mjs'
import { checkSource } from './build.mjs'
import { listTables, MAX_ROWS, readRows } from './data.mjs'
import { PublishError } from './errors.mjs'
import { deleteApp, turnAddressOff } from './manage.mjs'
import { cancel, cancelOnSignals } from './processes.mjs'
import { publish } from './publish.mjs'
import { readState } from './state.mjs'
import { connect, disconnect, hasLogin, setup, WRANGLER_VERSION } from './wrangler.mjs'

const PROTOCOL = 1
const CLI_VERSION = '0.1.0'
const NODE_MINIMUM = '22.12.0' // Wrangler 4.169.0 requires it.

const isAbsolute = (value) => path.isAbsolute(value) && !value.includes('\0')
const OPTIONS = {
  home: isAbsolute,
  source: isAbsolute,
  state: isAbsolute,
  account: (value) => /^[0-9a-f]{32}$/.test(value),
  limit: (value) => /^[1-9]\d{0,2}$/.test(value) && Number(value) <= MAX_ROWS,
  offset: (value) => /^\d{1,9}$/.test(value),
  'watch-stdin': (value) => value === 'yes', // Every command accepts it.
}

// Each command's options. A name that ends in "?" can be left out.
const COMMANDS = {
  version: [[], () => ({ cli_version: CLI_VERSION, wrangler_version: WRANGLER_VERSION, node_minimum: NODE_MINIMUM })],
  setup: [['home'], ({ home }) => setup(home)],
  connect: [['home'], ({ home }, progress) => connect(home, (code) => progress({ event: 'code', ...code }))],
  status: [['home'], async ({ home }) => {
    if (!hasLogin(home)) return { connected: false }
    await (await Cloudflare.connect(home)).accounts()
    return { connected: true }
  }],
  accounts: [['home'], async ({ home }) => ({ accounts: await (await Cloudflare.connect(home)).accounts() })],
  disconnect: [['home'], ({ home }) => disconnect(home)],
  subdomain: [['home', 'account'], async ({ home, account }) => ({ subdomain: await (await Cloudflare.connect(home, account)).subdomain() })],
  'subdomain-create': [['home', 'account', 'name'], async ({ home, account, name }) => createSubdomain(await Cloudflare.connect(home, account), name)],
  'name-check': [['home', 'account', 'name'], async ({ home, account, name }) => checkName(await Cloudflare.connect(home, account), name)],
  check: [['source', 'state?'], ({ source, state }) => {
    const { database, pending, unsettled } = checkSource(source, state ? readState(state) : null)
    return { uses_database: database, new_migrations: pending.map((m) => m.name), unsettled_migrations: unsettled }
  }],
  publish: [['home', 'source', 'state', 'account', 'name', 'address'], publish],
  'data-tables': [['home', 'state'], listTables],
  'data-rows': [['home', 'state', 'table', 'limit?', 'offset?'], readRows],
  'address-off': [['home', 'state'], turnAddressOff],
  delete: [['home', 'state', 'confirm-name'], deleteApp],
}

function readArguments([command, ...rest]) {
  const bad = () => {
    throw new PublishError('bad_arguments')
  }
  if (!Object.hasOwn(COMMANDS, command ?? '')) bad()
  const required = COMMANDS[command][0].filter((name) => !name.endsWith('?'))
  const allowed = ['watch-stdin', ...COMMANDS[command][0].map((name) => name.replace('?', ''))]
  const options = {}
  for (let at = 0; at < rest.length; at += 2) {
    const name = rest[at].replace(/^--/, '')
    const value = rest[at + 1]
    if (!rest[at].startsWith('--') || value === undefined || Object.hasOwn(options, name)) bad()
    if (!allowed.includes(name)) bad()
    if (Object.hasOwn(OPTIONS, name) && !OPTIONS[name](value)) bad()
    options[name] = value
  }
  if (required.some((name) => !Object.hasOwn(options, name))) bad()
  return options
}

// If the caller has gone, nobody can see a code or a result, so this counts
// as a cancel: stop the children, clean up and end quietly.
let callerGone = false
process.stdout.on('error', () => {
  callerGone = true
  cancel()
})

async function print(value) {
  if (callerGone) return
  await new Promise((done) => process.stdout.write(`${JSON.stringify({ protocol: PROTOCOL, ...value })}\n`, done))
}

async function main() {
  const [command] = process.argv.slice(2)
  const name = Object.hasOwn(COMMANDS, command ?? '') ? command : null
  let result
  try {
    const [major, minor] = process.versions.node.split('.').map(Number)
    if (major < 22 || (major === 22 && minor < 12)) throw new PublishError('node_too_old', { node_minimum: NODE_MINIMUM })
    const options = readArguments(process.argv.slice(2))
    cancelOnSignals()
    if (options['watch-stdin']) process.stdin.on('end', cancel).on('error', cancel).resume()
    const fields = await COMMANDS[name][1](options, (event) => print({ type: 'progress', command: name, ...event }))
    result = { ok: true, ...fields }
  } catch (error) {
    // Any other error's message could hold something private.
    const { code, details } = error instanceof PublishError ? error : new PublishError('internal_error')
    result = { ok: false, error: { code, details } }
  }
  await print({ type: 'result', command: name, ...result })
  process.exit(result.ok && !callerGone ? 0 : 1)
}

// Anyone who can change this process's environment could turn off certificate checks.
delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
process.umask(0o077)
await main()
