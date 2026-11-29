import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { redactEmails } from './api.mjs'
import { ACCOUNT, World } from './testing/helpers.mjs'

const CODE = { protocol: 1, type: 'progress', command: 'connect', event: 'code', url: 'https://dash.cloudflare.com/oauth2/device', code: 'ABCD-1234', expires_in_seconds: 270 }

test('version names the protocol, the CLI and the pinned Wrangler', async (t) => {
  const world = await World.create(t)
  const result = await world.run(['version'])
  assert.equal(result.protocol, 1)
  assert.match(result.cli_version, /^\d+\.\d+\.\d+$/)
  assert.equal(result.wrangler_version, '4.169.0')
  assert.equal(result.node_minimum, '22.12.0')
})

test('connect reports the code before the person approves, and asks for four scopes', async (t) => {
  const world = await World.create(t)
  const run = await world.start(world.withHome('connect')).finished
  assert.deepEqual(run.lines[0], CODE)
  assert.equal(run.result.ok && run.result.connected, true)
  const login = world.cf.wrangler.find((call) => call.args[0] === 'login')
  assert.deepEqual(login.args, ['login', '--device', '--browser=false', '--scopes', 'account:read', 'user:read', 'workers_scripts:write', 'd1:write'])
  assert.equal(world.cf.requests.length, 0)
  await world.fails('already_connected', world.withHome('connect'))
})

test('Wrangler gets its own HOME, a fixed environment and an empty folder', async (t) => {
  const world = await World.create(t)
  await world.run(world.withHome('connect'))
  await world.run(world.withHome('status'))
  assert.equal(world.cf.wrangler.length >= 2, true)
  for (const call of world.cf.wrangler) {
    const env = { ...call.env }
    delete env.__CF_USER_TEXT_ENCODING // macOS adds this itself.
    assert.deepEqual(Object.keys(env).sort(), [
      'DO_NOT_TRACK', 'HOME', 'LANG', 'NO_COLOR', 'PATH', 'TMPDIR', 'WRANGLER_HIDE_BANNER', 'WRANGLER_NO_SKILLS_UPDATE_PROMPTS',
      'WRANGLER_SEND_ERROR_REPORTS', 'WRANGLER_SEND_METRICS', 'WRANGLER_WRITE_LOGS',
    ])
    assert.equal(env.HOME, path.join(world.home, 'login'))
    assert.equal(env.WRANGLER_WRITE_LOGS, 'false')
    assert.deepEqual(call.cwdFiles, [])
  }
  // Wrangler prefers ~/.wrangler to XDG, so this folder fixes where the login goes.
  const login = path.join(world.home, 'login', '.wrangler', 'config', 'default.toml')
  assert.equal(fs.statSync(login).mode & 0o077, 0)
  assert.equal(fs.statSync(world.home).mode & 0o777, 0o700)
})

test('connect reports denied, expired and failed sign-ins', async (t) => {
  const world = await World.create(t)
  for (const [mode, code] of [['login-denied', 'connect_denied'], ['login-expired', 'connect_expired'], ['login-timeout', 'connect_expired'], ['login-broken', 'connect_failed']]) {
    world.cf.mode = mode
    await world.fails(code, world.withHome('connect'))
  }
})

test('connect never passes on a sign-in address that is not Cloudflare', async (t) => {
  const world = await World.create(t)
  world.cf.mode = 'login-strange-url'
  const run = await world.start(world.withHome('connect')).finished
  assert.equal(run.lines.some((line) => line.event === 'code'), false)
  assert.equal(run.result.error.code, 'connect_failed')
  assert.equal((await world.run(world.withHome('status'))).connected, false)
})

test('a signal cancels a sign-in and stops Wrangler', async (t) => {
  const world = await World.create(t)
  world.cf.mode = 'login-hang'
  const run = world.start(world.withHome('connect'))
  run.child.once('line', () => run.child.kill('SIGTERM'))
  await run.finished
  assert.equal(run.result.error.code, 'cancelled')
})

test('status, accounts and disconnect', async (t) => {
  const world = await World.create(t)
  assert.equal((await world.run(world.withHome('status'))).connected, false)
  await world.fails('not_connected', world.withHome('accounts'))
  world.signIn()
  assert.equal((await world.run(world.withHome('status'))).connected, true)
  assert.deepEqual((await world.run(world.withHome('accounts'))).accounts, [{ id: ACCOUNT, name: "[email]'s Account" }])

  world.cf.mode = 'logout-broken'
  await world.fails('disconnect_failed', world.withHome('disconnect'))
  assert.equal((await world.run(world.withHome('status'))).connected, true)
  world.cf.mode = ''
  assert.equal((await world.run(world.withHome('disconnect'))).connected, false)
  assert.equal((await world.run(world.withHome('disconnect'))).connected, false)
})

test('accounts reads every page', async (t) => {
  const world = await World.create(t)
  world.signIn()
  world.cf.accounts = Array.from({ length: 51 }, (_, i) => ({ id: String(i).padStart(32, '0'), name: `a${i}` }))
  assert.equal((await world.run(world.withHome('accounts'))).accounts.length, 51)
})

test('a login Cloudflare no longer accepts is an error, not "disconnected"', async (t) => {
  const world = await World.create(t)
  world.signIn()
  world.cf.authorized = false
  await world.fails('not_authorized', world.withHome('status'))
})

test('answers from Cloudflare never reach the output, and redirects are not followed', async (t) => {
  const world = await World.create(t)
  world.signIn()
  world.cf.fail('GET /accounts', 'down')
  assert.deepEqual((await world.fails('cloudflare_unavailable', world.withHome('accounts'))).details, { status: 500 })
  world.cf.fail('GET /accounts', 'reject')
  assert.deepEqual((await world.fails('cloudflare_refused', world.withHome('accounts'))).details, { status: 400, cloudflare_codes: [9999] })
  world.cf.fail('GET /accounts', 'redirect')
  await world.fails('network_error', world.withHome('accounts'))
  assert.equal(world.cf.requests.some((r) => r.includes('stolen')), false)
})

test('every email address in an account name is hidden', () => {
  assert.equal(redactEmails("a.b+c@mail.example.co.kr's and 사용자@예시.한국 x@localhost"), "[email]'s and [email] [email]")
  assert.equal(redactEmails("o'brien@example.com's Account"), "[email]'s Account")
  assert.equal(redactEmails('My Team @ Home'), 'My Team @ Home')
})

test('the home folder must be private and not a link', async (t) => {
  const world = await World.create(t)
  fs.chmodSync(world.home, 0o755)
  await world.fails('home_not_private', world.withHome('status'))
  fs.chmodSync(world.home, 0o700)
  fs.symlinkSync(world.home, path.join(world.root, 'link'))
  await world.fails('home_not_private', ['status', '--home', path.join(world.root, 'link')])
  await world.fails('bad_arguments', ['status', '--home', 'relative'])
  const login = path.join(world.home, 'login')
  fs.symlinkSync(world.person, login)
  await world.fails('home_not_private', world.withHome('connect'))
})

test('the test API must be on loopback, and goes only with the fake Wrangler', async (t) => {
  const world = await World.create(t)
  world.signIn()
  for (const url of [
    'https://api.example.com/client/v4', 'http://localhost:1/client/v4', 'http://127.0.0.1.example.com/', 'http://127.0.0.1@example.com/', 'https://127.0.0.1/', 'file:///etc', 'x',
  ]) await world.fails('test_api_not_allowed', world.withHome('status'), { TARS_PUBLISH_TEST_API: url })
  // No override: a fake must not be used as if it were the real Wrangler.
  await world.fails('wrangler_not_ready', world.withHome('status'), { TARS_PUBLISH_TEST_API: '' })
  world.installWrangler({ tarsPublishFake: undefined })
  await world.fails('wrangler_not_ready', world.withHome('status'))
  world.installWrangler({ version: '4.170.0' })
  await world.fails('wrangler_not_ready', world.withHome('status'))
})

test('setup installs the locked Wrangler without running install scripts', async (t) => {
  const world = await World.create(t)
  fs.rmSync(path.join(world.home, 'tools'), { recursive: true })
  const bin = path.join(world.root, 'bin')
  fs.mkdirSync(bin)
  fs.writeFileSync(path.join(bin, 'npm'), `#!/usr/bin/env node
    const fs = require('node:fs')
    fs.writeFileSync(${JSON.stringify(path.join(world.root, 'npm.json'))}, JSON.stringify({ args: process.argv.slice(2), env: process.env, lock: JSON.parse(fs.readFileSync('package-lock.json')) }))
    fs.mkdirSync('node_modules/wrangler/bin', { recursive: true })
    fs.writeFileSync('node_modules/wrangler/package.json', JSON.stringify({ version: '4.169.0', tarsPublishFake: true }))
    fs.writeFileSync('node_modules/wrangler/bin/wrangler.js', '')
  `, { mode: 0o755 })
  // Not a Node script, and a folder that cannot be read. Both are skipped.
  const shim = path.join(world.root, 'shim')
  const locked = path.join(world.root, 'locked')
  fs.mkdirSync(shim)
  fs.copyFileSync('/bin/ls', path.join(shim, 'npm'))
  fs.mkdirSync(locked, { mode: 0 })
  t.after(() => fs.existsSync(locked) && fs.chmodSync(locked, 0o700))
  const env = { PATH: [locked, shim, bin].join(':') }
  assert.equal((await world.run(world.withHome('setup'), env)).installed, true)
  const npm = JSON.parse(fs.readFileSync(path.join(world.root, 'npm.json'), 'utf8'))
  assert.equal(npm.args[0], 'ci')
  assert.equal(npm.args.includes('--ignore-scripts'), true)
  assert.equal(JSON.stringify(npm.env).includes('ENV-SECRET'), false)
  assert.equal(npm.lock.packages['node_modules/wrangler'].version, '4.169.0')
  for (const [name, entry] of Object.entries(npm.lock.packages)) {
    if (name) assert.equal(entry.resolved.startsWith('https://registry.npmjs.org/') && entry.integrity.startsWith('sha512-'), true, name)
  }
  assert.equal((await world.run(world.withHome('setup'), env)).installed, false)
})

test('bad arguments are refused without repeating them', async (t) => {
  const world = await World.create(t)
  for (const args of [
    [], ['FAKE-ACCESS-TOKEN'], ['toString'], ['version', '--home', world.home], ['status'], ['status', '--home'], ['status', '--home', world.home, '--home', world.home],
    ['status', '--home', world.home, 'person@example.com'], ['status', '--home', world.home, '--token', 'FAKE-ACCESS-TOKEN'],
    ['check', '--source', world.root, '--state?', 'relative'], ['data-rows', '--home', world.home, '--state', world.state, '--table', 'x', '--limit?', '9'],
  ]) await world.fails('bad_arguments', args)
})

test('account address: read it, and create it once with a chosen name', async (t) => {
  const world = await World.create(t)
  world.signIn()
  const read = world.withHome('subdomain', '--account', ACCOUNT)
  const create = (name) => world.withHome('subdomain-create', '--account', ACCOUNT, '--name', name)
  assert.equal((await world.run(read)).subdomain, 'my-place')
  assert.deepEqual((await world.fails('subdomain_exists', create('other'))).details, { subdomain: 'my-place' })
  assert.equal(world.cf.changes().length, 0)

  world.cf.subdomain = null
  assert.equal((await world.run(read)).subdomain, null)
  for (const name of ['-a', 'a-', 'A', 'a.b', 'a/b', '', 'x'.repeat(64)]) await world.fails('subdomain_invalid', create(name))
  await world.fails('subdomain_taken', create('popular'))
  world.cf.fail('PUT /workers/subdomain', 'lost')
  await world.fails('subdomain_result_unknown', create('new-place'))
  assert.equal((await world.run(read)).subdomain, 'new-place')
  world.cf.subdomain = null
  assert.equal((await world.run(create('fresh'))).subdomain, 'fresh')
  await world.fails('bad_arguments', world.withHome('subdomain', '--account', '../x'))
})

test('app name: rules, use in the account, and the full address', async (t) => {
  const world = await World.create(t)
  world.signIn()
  const check = async (name) => world.run(world.withHome('name-check', '--account', ACCOUNT, '--name', name))
  for (const name of ['-a', 'a-', 'A', 'a_b', 'a.b', '', 'x'.repeat(64), 'a'.repeat(32)]) {
    const { available, reason } = await check(name)
    assert.deepEqual({ available, reason }, { available: false, reason: 'invalid' }, name)
  }
  const free = await check('my-app')
  assert.deepEqual([free.available, free.reason, free.address], [true, null, 'https://my-app.my-place.workers.dev'])
  world.cf.addWorker('my-app')
  const taken = await check('my-app')
  assert.deepEqual([taken.available, taken.reason], [false, 'taken'])
  world.cf.subdomain = null
  assert.equal((await check('free-app')).address, null)
  assert.equal(world.cf.changes().length, 0)
})

test('a saved login is reported as connected, even if Wrangler then fails or is cancelled', async (t) => {
  const late = await World.create(t)
  late.cf.mode = 'login-approved-late'
  const run = late.start(late.withHome('connect'))
  run.child.once('line', () => run.child.kill('SIGTERM'))
  await run.finished
  assert.equal(run.result.connected, true)

  const world = await World.create(t)
  world.cf.mode = 'login-saved-then-failed'
  assert.equal((await world.run(world.withHome('connect'))).connected, true)
})

test('connect never replaces a saved login, usable or not', async (t) => {
  const world = (await World.create(t)).signIn()
  const file = path.join(world.home, 'login', '.wrangler', 'config', 'default.toml')
  fs.writeFileSync(file, 'damaged')
  await world.fails('login_not_usable', world.withHome('status'))
  await world.fails('already_connected', world.withHome('connect'))
  assert.equal(world.cf.wrangler.some((call) => call.args[0] === 'login'), false)
  // Wrangler ignores a damaged file, so the CLI removes it and says so. That
  // includes one that was cut off after both tokens.
  fs.writeFileSync(file, 'oauth_token = "FAKE-ACCESS-TOKEN"\nrefresh_token = "FAKE-REFRESH-TOKEN"\nscopes = [ "acc')
  const result = await world.run(world.withHome('disconnect'))
  assert.deepEqual([result.connected, result.revoke_requested, fs.existsSync(file)], [false, false, false])
  world.signIn()
  assert.equal((await world.run(world.withHome('disconnect'))).revoke_requested, true)
})

test('a cancel lets Wrangler finish renewing the login', async (t) => {
  const world = (await World.create(t)).signIn()
  world.cf.mode = 'token-slow'
  const run = world.start(world.withHome('status'))
  while (!world.cf.wrangler.length) await new Promise((done) => setTimeout(done, 20))
  run.child.kill('SIGTERM')
  await run.finished
  assert.equal(run.result.error.code, 'cancelled')
  assert.match(fs.readFileSync(path.join(world.home, 'login', '.wrangler', 'config', 'default.toml'), 'utf8'), /renewal was saved/)
})

test('only one command uses Wrangler at a time', async (t) => {
  const world = (await World.create(t)).signIn()
  world.cf.mode = 'token-slow'
  world.runsTogether = true
  const started = Date.now()
  await Promise.all([world.run(world.withHome('status')), world.run(world.withHome('status'))])
  assert.equal(Date.now() - started >= 3000, true)
})

test('if stdout closes, the CLI stops Wrangler, cleans up and stays quiet', async (t) => {
  const world = await World.create(t)
  world.cf.mode = 'login-hang'
  const run = world.start(world.withHome('connect'))
  run.unchecked = true
  run.child.stdout.destroy()
  await run.finished
  assert.deepEqual([run.status, run.stderr, fs.readdirSync(world.tmp)], [1, '', []])
})

test('two sign-ins at once never replace or remove each other', async (t) => {
  const world = await World.create(t)
  world.cf.mode = 'login-slow'
  world.runsTogether = true
  const first = world.start(world.withHome('connect'))
  await new Promise((done) => first.child.once('line', done))
  world.cf.mode = 'login-strange-url'
  await world.fails('already_connected', world.withHome('connect'))
  await first.finished
  assert.equal(first.result.connected, true)
  assert.equal(world.cf.wrangler.filter((call) => call.args[0] === 'login').length, 1)
  assert.equal((await world.run(world.withHome('status'))).connected, true)
})

test('a cancel lets a sign-out finish', async (t) => {
  const world = (await World.create(t)).signIn()
  world.cf.mode = 'logout-slow'
  const run = world.start(world.withHome('disconnect'))
  while (!world.cf.wrangler.length) await new Promise((done) => setTimeout(done, 20))
  run.child.kill('SIGTERM')
  await run.finished
  assert.deepEqual([run.result.connected, run.result.revoke_requested], [false, true])
})

test('a cancel stops a read at once', async (t) => {
  const world = (await World.create(t)).signIn()
  const run = world.start(world.withHome('accounts'))
  world.cf.fail('GET /accounts', async () => {
    run.child.kill('SIGTERM')
    await new Promise((done) => setTimeout(done, 5000))
  })
  const started = Date.now()
  await run.finished
  assert.equal(run.result.error.code, 'cancelled')
  assert.equal(Date.now() - started < 4000, true)
})

test('with --watch-stdin, the caller going away cancels a sign-in that is waiting', async (t) => {
  const world = await World.create(t)
  world.cf.mode = 'login-hang'
  const run = world.start(world.withHome('connect', '--watch-stdin', 'yes'))
  run.child.once('line', () => run.child.stdin.end())
  await run.finished
  assert.equal(run.result.error.code, 'cancelled')
  assert.equal((await world.run(['version', '--watch-stdin', 'yes'])).ok, true)
  await world.fails('bad_arguments', ['version', '--watch-stdin', 'no'])
})
