import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { ACCOUNT, BOOKS, World } from './testing/helpers.mjs'

const MORE = { 'migrations/0002_more.sql': 'ALTER TABLE books ADD COLUMN note TEXT;\nCREATE INDEX by_title ON books (title);\n' }

const ready = async (t) => (await World.create(t)).signIn()
const tables = (world) => world.cf.query([...world.cf.databases.values()][0].sqlite, { sql: "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name" })[0].results.map((r) => r.name)
const problems = (error) => error.details.problems.map((p) => [p.code, p.file ?? p.setting])

test('check: a good source passes without a login or any request', async (t) => {
  const world = await World.create(t)
  const result = await world.run(['check', '--source', world.project(MORE)])
  assert.deepEqual([result.uses_database, result.new_migrations], [true, ['0001_books.sql', '0002_more.sql']])
  assert.equal(world.cf.requests.length + world.cf.wrangler.length, 0)
})

test('check: lists every problem at once', async (t) => {
  const world = await World.create(t)
  const source = world.project({
    'migrations/0002_bad.sql': "INSERT INTO books VALUES (1, 'ENV-SECRET')", '.env': 'KEY=ENV-SECRET', 'worker/.dev.vars.production': 'KEY=ENV-SECRET', '.env.example': 'KEY=',
  }, { vars: { KEY: 'ENV-SECRET' } })
  fs.symlinkSync('/etc/hosts', path.join(source, 'hosts'))
  assert.deepEqual(problems(await world.fails('source_refused', ['check', '--source', source])).sort(), [
    ['link_not_allowed', 'hosts'], ['migration_not_allowed', 'migrations/0002_bad.sql'], ['secret_file_not_allowed', '.env'],
    ['secret_file_not_allowed', 'worker/.dev.vars.production'], ['setting_not_supported', 'vars'],
  ])
})

test('check: the project must have what a clean build needs', async (t) => {
  const world = await World.create(t)
  const refused = async (files, config) => problems(await world.fails('source_refused', ['check', '--source', world.project(files, config)]))
  assert.deepEqual(await refused({ 'package-lock.json': null }), [['file_missing', 'package-lock.json']])
  assert.deepEqual(await refused({ 'package.json': '{}' }), [['build_script_missing', 'package.json']])
  assert.deepEqual(await refused({ 'wrangler.jsonc': null }), [['config_not_supported', 'wrangler.jsonc']])
  assert.deepEqual(await refused({ 'wrangler.toml': '' }), [['config_not_supported', 'wrangler.toml']])
  assert.deepEqual(await refused({ 'wrangler.json': '{}' }), [['config_not_supported', 'wrangler.json']])
  assert.deepEqual(await refused({ 'wrangler.jsonc': '{ "name": ' }), [['config_not_supported', 'wrangler.jsonc']])
  assert.deepEqual(await refused({}, { d1_databases: [] }), [['database_missing', 'migrations']])
  const linked = path.join(world.root, 'linked')
  fs.symlinkSync(world.project(), linked)
  await world.fails('source_not_found', ['check', '--source', linked])
  await world.fails('source_not_found', ['check', '--source', path.join(world.root, 'none')])
})

test('first publish: creates the Worker, the database and the tables, then deploys', async (t) => {
  const world = await ready(t)
  const run = await world.start(world.publishArgs(world.project(MORE))).finished
  const { result } = run
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.address, 'https://my-app.my-place.workers.dev')

  const steps = ['check', 'build', 'account', 'worker', 'database', 'migrations', 'deploy']
  assert.deepEqual(run.lines.slice(0, -1).map((l) => [l.event, l.step, l.status]), steps.flatMap((s) => [['step', s, 'started'], ['step', s, 'done']]))
  assert.deepEqual(world.cf.changes(), ['POST /workers/workers', 'POST /d1/database', 'DEPLOY'])

  const [worker] = world.cf.workers.values()
  const [database] = world.cf.databases.values()
  assert.deepEqual(worker.subdomain, { enabled: true, previews_enabled: false })
  assert.match(database.name, /^tars-my-app-[0-9a-f]{16}$/)
  assert.deepEqual(tables(world), ['_tars_publish_fence', '_tars_publish_migrations', 'books'])

  const state = world.readState()
  assert.deepEqual(result.state, state)
  assert.deepEqual([state.account, state.name, state.address], [ACCOUNT, 'my-app', result.address])
  assert.deepEqual([state.worker.id, state.database.id, state.database.status], [worker.id, database.uuid, 'created'])
  assert.deepEqual(state.migrations.map((m) => [m.name, m.status]), [['0001_books.sql', 'applied'], ['0002_more.sql', 'applied']])
  assert.deepEqual([state.address_enabled, state.last_publish.status], [true, 'deployed'])
  assert.deepEqual(result.marker, { path: state.last_publish.marker_path, value: state.last_publish.marker_value })
})

test('the deploy holds only the allowlisted config, code, assets and marker', async (t) => {
  const world = await ready(t)
  const { marker } = await world.run(world.publishArgs(world.project({}, { assets: { binding: 'ASSETS', run_worker_first: true } })))
  const [deploy] = world.cf.deploys
  const [database] = world.cf.databases.values()
  assert.deepEqual(deploy.root, ['assets', 'worker', 'wrangler.json'])
  assert.deepEqual(deploy.config, {
    name: 'my-app', account_id: ACCOUNT, main: 'worker/index.js', no_bundle: true, rules: [{ type: 'ESModule', globs: ['**/*.js', '**/*.mjs'] }],
    compatibility_date: '2026-11-19', compatibility_flags: [], workers_dev: true, preview_urls: false, upload_source_maps: false, send_metrics: false,
    observability: { enabled: false }, dependencies_instrumentation: { enabled: false },
    assets: { directory: 'assets', binding: 'ASSETS', run_worker_first: ['/*', `!${marker.path}`] },
    d1_databases: [{ binding: 'DB', database_name: database.name, database_id: database.uuid }],
  })
  assert.deepEqual(deploy.worker, { 'index.js': 'export default {}' })
  assert.match(marker.path, /^\/tars-publish\/[0-9a-f]{32}\.txt$/)
  assert.match(marker.value, /^[0-9a-f]{32}$/)
  // The value is not in the path, so an app that echoes the address cannot fake it.
  assert.equal(marker.path.includes(marker.value), false)
  assert.deepEqual(Object.keys(deploy.assets).sort(), ['env.json', 'index.html', marker.path.slice(1)])
  assert.equal(deploy.assets[marker.path.slice(1)], marker.value)

  const call = world.cf.wrangler.find((c) => c.args[0] === 'deploy')
  assert.deepEqual(call.args, ['deploy', '--config', deploy.configPath, '--autoconfig=false', '--experimental-provision=false'])
  assert.deepEqual(call.cwdFiles, [])
  assert.equal(path.relative(call.cwd, deploy.configPath).startsWith('..'), true)
})

test('the build runs on a copy, without any login or inherited variable', async (t) => {
  const world = await ready(t)
  const source = world.project({ 'dist/stale.js': 'old', '.wrangler/deploy/config.json': '{"configPath":"../../../evil.json"}', 'node_modules/x/.env': 'x' })
  const before = fs.readdirSync(source, { recursive: true }).sort()
  await world.run(world.publishArgs(source))
  const { env, cwd, stale } = JSON.parse(world.cf.deploys[0].assets['env.json'])
  assert.equal(stale, false)
  assert.notEqual(cwd, source)
  assert.equal(fs.existsSync(cwd), false)
  assert.deepEqual(fs.readdirSync(source, { recursive: true }).sort(), before)
  assert.equal(JSON.stringify(env).includes('ENV-SECRET') || JSON.stringify(env).includes(world.home), false)
  for (const name of ['CLAUDECODE', 'AI_AGENT', 'NODE_OPTIONS', 'XDG_CONFIG_HOME', 'TARS_PUBLISH_TEST_API']) assert.equal(env[name], undefined, name)
  assert.equal(Object.keys(env).some((name) => /^(CLOUDFLARE|CF)_/.test(name)), false)
  assert.notEqual(env.HOME, world.person)
})

test('a failed build changes nothing and shows none of its output', async (t) => {
  const world = await ready(t)
  await world.fails('build_failed', world.publishArgs(world.project({ 'build.mjs': 'console.error("ENV-SECRET"); process.exit(3)' })))
  await world.fails('install_failed', world.publishArgs(world.project({
    'package.json': JSON.stringify({ name: 'app', version: '0.0.0', scripts: { preinstall: 'echo ENV-SECRET; exit 1', build: 'node build.mjs' } }),
  })))
  assert.equal(world.cf.requests.length, 0)
  assert.equal(fs.existsSync(world.state), false)
})

test('build output outside the allowlist is refused before any change', async (t) => {
  const world = await ready(t)
  const build = fs.readFileSync(path.join(world.project(), 'build.mjs'), 'utf8')
  const refused = async (extra) => (await world.fails('build_refused', world.publishArgs(world.project({ 'build.mjs': `${build}\n${extra}` })))).details.problems.map((p) => [p.code, p.file ?? p.setting])
  const config = (change) => `{ const c = JSON.parse(fs.readFileSync('dist/app/wrangler.json')); ${change}; fs.writeFileSync('dist/app/wrangler.json', JSON.stringify(c)) }`
  const pointer = (value) => `fs.writeFileSync('.wrangler/deploy/config.json', JSON.stringify(${value}))`

  assert.deepEqual(await refused(config('c.vars = { A: "ENV-SECRET" }')), [['setting_not_supported', 'vars']])
  assert.deepEqual(await refused(config('c.d1_databases = []')), [['database_changed', 'd1_databases']])
  assert.deepEqual(await refused(config('c.main = "../../build.mjs"')), [['build_path_not_allowed', 'main']])
  assert.deepEqual(await refused(config('c.main = "missing.js"')), [['build_path_not_allowed', 'main']])
  for (const directory of ['../..', '..', '.', '../../../..', '/etc', '../nothing']) {
    assert.deepEqual(await refused(config(`c.assets.directory = ${JSON.stringify(directory)}`)), [['build_path_not_allowed', 'assets.directory']], directory)
  }
  for (const value of ['{ configPath: "../../../x/wrangler.json" }', '{ configPath: "../../wrangler.jsonc" }', '{}', '{ configPath: "../../dist/app/wrangler.json", auxiliaryWorkers: [{}] }', '{ configPath: "../../dist/app/wrangler.json", prerenderWorkerConfigPath: "x" }']) {
    assert.deepEqual(await refused(pointer(value)), [['build_path_not_allowed', '.wrangler/deploy/config.json']], value)
  }
  assert.deepEqual(await refused("fs.rmSync('.wrangler', { recursive: true })"), [['build_path_not_allowed', '.wrangler/deploy/config.json']])
  assert.deepEqual(await refused("fs.symlinkSync('/etc/hosts', 'dist/client/hosts.txt'); fs.symlinkSync('/etc', 'dist/app/lib.js')"), [['build_file_not_allowed', 'worker/lib.js'], ['build_file_not_allowed', 'assets/hosts.txt']])
  assert.deepEqual(await refused("fs.writeFileSync('dist/app/.dev.vars', 'x'); fs.writeFileSync('dist/client/.env', 'x'); fs.writeFileSync('dist/client/_redirects', '/* / 200')"), [
    ['build_file_not_allowed', 'worker/.dev.vars'], ['build_file_not_allowed', 'assets/.env'], ['build_file_not_allowed', 'assets/_redirects'],
  ])
  assert.deepEqual(await refused("fs.writeFileSync('dist/client/.assetsignore', 'tars-publish\\n')"), [['build_file_not_allowed', 'assets/.assetsignore']])
  assert.deepEqual(await refused("fs.mkdirSync('dist/client/Tars-Publish')"), [['build_file_not_allowed', 'assets/Tars-Publish']])
  assert.deepEqual(world.cf.requests, [])
})

test('republish: same Worker, same database, only new migrations, new marker', async (t) => {
  const world = await ready(t)
  const first = await world.run(world.publishArgs(world.project()))
  const [database] = world.cf.databases.values()
  database.sqlite.exec("INSERT INTO books VALUES (1, 'kept')")
  world.cf.requests = []

  const second = await world.run(world.publishArgs(world.project(MORE)))
  assert.deepEqual(world.cf.changes(), ['DEPLOY'])
  assert.deepEqual([second.state.worker, second.state.database], [first.state.worker, first.state.database])
  assert.notEqual(second.marker.path, first.marker.path)
  assert.equal(second.marker.path.slice(1) in world.cf.deploys[1].assets, true)
  assert.equal(first.marker.path.slice(1) in world.cf.deploys[1].assets, false)
  assert.deepEqual(world.cf.query(database.sqlite, { sql: 'SELECT title, note FROM books' })[0].results, [{ title: 'kept', note: null }])
})

test('an app without a database can add one later, and never lose it', async (t) => {
  const world = await ready(t)
  const none = world.project({ 'migrations/0001_books.sql': null }, { d1_databases: undefined })
  assert.equal((await world.run(world.publishArgs(none))).state.database, null)
  assert.equal((await world.run(world.publishArgs(world.project()))).state.database.status, 'created')
  world.cf.requests = []
  assert.deepEqual(problems(await world.fails('source_refused', world.publishArgs(none))), [['published_migration_missing', 'migrations/0001_books.sql'], ['database_removed', 'd1_databases']])
  assert.deepEqual(world.cf.requests, [])
})

test('a published migration cannot be edited, removed or reordered', async (t) => {
  const world = await ready(t)
  await world.run(world.publishArgs(world.project({ 'migrations/0005_five.sql': 'CREATE TABLE five (a)' })))
  world.cf.requests = []
  const edited = world.project({ 'migrations/0001_books.sql': `${BOOKS}-- edited`, 'migrations/0003_three.sql': 'CREATE TABLE three (a)' })
  const expected = [['published_migration_changed', 'migrations/0001_books.sql'], ['published_migration_missing', 'migrations/0005_five.sql'], ['migration_order_changed', 'migrations/0003_three.sql']]
  assert.deepEqual(problems(await world.fails('source_refused', world.publishArgs(edited))), expected)
  assert.deepEqual(problems(await world.fails('source_refused', ['check', '--source', edited, '--state', world.state])), expected)
  assert.deepEqual(world.cf.requests, [])
})

test('the confirmed address, name and account must all match', async (t) => {
  const world = await ready(t)
  const source = world.project()
  for (const address of ['https://my-app.other.workers.dev', 'https://my-app.my-place.workers.dev/', 'http://my-app.my-place.workers.dev', 'https://MY-APP.my-place.workers.dev']) {
    await world.fails('address_mismatch', world.publishArgs(source, { address }))
  }
  await world.fails('name_invalid', world.publishArgs(source, { name: 'Bad_Name' }))
  world.cf.subdomain = null
  await world.fails('subdomain_missing', world.publishArgs(source))
  assert.equal(world.cf.changes().length, 0)

  world.cf.subdomain = 'my-place'
  await world.run(world.publishArgs(source))
  world.cf.requests = []
  await world.fails('state_mismatch', world.publishArgs(source, { name: 'other-app' }))
  await world.fails('state_mismatch', world.publishArgs(source, { account: 'b'.repeat(32) }))
  world.cf.subdomain = 'moved'
  await world.fails('address_mismatch', world.publishArgs(source))
  await world.fails('state_mismatch', world.publishArgs(source, { address: 'https://my-app.moved.workers.dev' }))
  assert.equal(world.cf.changes().length, 0)
})

test("another Worker's name is never taken over", async (t) => {
  const world = await ready(t)
  const other = world.cf.addWorker('my-app')
  await world.fails('name_taken', world.publishArgs(world.project()))
  assert.equal(world.cf.changes().length, 0)
  world.cf.workers.clear()

  // Someone else creates it between the check and the create.
  world.cf.fail('POST /workers/workers', () => world.cf.addWorker('my-app'))
  await world.fails('name_taken', world.publishArgs(world.project()))
  await world.fails('name_taken', world.publishArgs(world.project()))
  assert.deepEqual([world.cf.workers.size, world.cf.databases.size, world.cf.deploys.length], [1, 0, 0])
  assert.notEqual([...world.cf.workers.values()][0].id, other.id)
  // Nothing was created, so the person can choose another name.
  assert.equal((await world.run(world.publishArgs(world.project(), { name: 'other-app' }))).state.name, 'other-app')
})

test('a republish needs the same Worker and database, not just the same names', async (t) => {
  const world = await ready(t)
  const source = world.project()
  await world.run(world.publishArgs(source))
  const [worker] = world.cf.workers.values()
  const [database] = world.cf.databases.values()

  world.cf.workers.clear()
  await world.fails('worker_missing', world.publishArgs(source))
  world.cf.addWorker('my-app')
  await world.fails('worker_missing', world.publishArgs(source))
  world.cf.workers.clear()
  world.cf.workers.set(worker.id, { ...worker, name: 'renamed' })
  await world.fails('ownership_mismatch', world.publishArgs(source))
  // A Worker whose name is our id must not pass as ours.
  world.cf.workers.clear()
  world.cf.addWorker(worker.id)
  await world.fails('ownership_mismatch', world.publishArgs(source))

  world.cf.workers.clear()
  world.cf.workers.set(worker.id, worker)
  world.cf.databases.clear()
  await world.fails('database_missing', world.publishArgs(source))
  world.cf.databases.set(database.uuid, { ...database, name: 'other' })
  await world.fails('ownership_mismatch', world.publishArgs(source))
  assert.equal(world.cf.deploys.length, 1)
})

test('ownership and the account address are checked again just before the deploy', async (t) => {
  const world = await ready(t)
  const source = world.project()
  await world.run(world.publishArgs(source))
  world.cf.fail('GET /workers/workers/', () => world.cf.workers.clear(), 1)
  await world.fails('worker_missing', world.publishArgs(source))

  const other = await ready(t)
  other.cf.fail('GET /workers/subdomain', () => { other.cf.subdomain = null }, 1)
  await other.fails('subdomain_missing', other.publishArgs(source))
  assert.deepEqual([world.cf.deploys.length, other.cf.deploys.length], [1, 0])
})

test('creating the Worker: refused, lost or down, then retried', async (t) => {
  for (const [kind, code, left] of [['reject', 'cloudflare_refused', 0], ['lost', 'network_error', 1], ['down', 'cloudflare_unavailable', 0]]) {
    const world = await ready(t)
    const source = world.project()
    world.cf.fail('POST /workers/workers', kind)
    await world.fails(code, world.publishArgs(source))
    // After a clear refusal nothing is reserved. Otherwise the tag is kept.
    assert.equal(kind === 'reject' ? world.readState().worker : world.readState().worker.id, null)
    assert.equal(world.cf.workers.size, left)
    // The saved random tag proves that the Worker it finds is its own.
    assert.equal((await world.run(world.publishArgs(source))).ok, true, kind)
    assert.deepEqual([world.cf.workers.size, world.cf.databases.size], [1, 1])
  }
})

test('creating the database: a clear refusal can be retried, an unknown result cannot', async (t) => {
  const world = await ready(t)
  const source = world.project()
  world.cf.fail('POST /d1/database$', 'reject')
  await world.fails('cloudflare_refused', world.publishArgs(source))
  assert.equal(world.readState().database, null)
  assert.equal((await world.run(world.publishArgs(source))).ok, true)

  for (const [kind, left] of [['lost', 1], ['down', 0]]) {
    const other = await ready(t)
    other.cf.fail('POST /d1/database$', kind)
    const { details } = await other.fails('database_result_unknown', other.publishArgs(source))
    assert.equal(other.readState().database.status, 'creating')
    assert.equal(details.database_name, other.readState().database.name)
    other.cf.requests = []
    await other.fails('database_result_unknown', other.publishArgs(source))
    await other.fails('database_result_unknown', other.withHome('delete', '--state', other.state, '--confirm-name', 'my-app'))
    assert.deepEqual([other.cf.changes(), other.cf.databases.size], [[], left])
  }
})

test('migrations: a refused one is undone and can be fixed', async (t) => {
  const world = await ready(t)
  const bad = { 'migrations/0002_more.sql': 'CREATE TABLE half (a); ALTER TABLE nothing ADD COLUMN b' }
  const error = await world.fails('migration_failed', world.publishArgs(world.project(bad)))
  assert.deepEqual(error.details.file, 'migrations/0002_more.sql')
  assert.deepEqual(tables(world), ['_tars_publish_fence', '_tars_publish_migrations', 'books'])
  assert.deepEqual(world.readState().migrations.map((m) => m.name), ['0001_books.sql'])
  assert.equal(world.cf.deploys.length, 0)
  assert.equal((await world.run(world.publishArgs(world.project(MORE)))).ok, true)
  assert.equal(world.cf.databases.size, 1)
})

test('migrations: after a lost answer, the database says what was applied', async (t) => {
  for (const kind of ['lost', 'late-reject']) {
    const world = await ready(t)
    world.cf.fail('POST /d1/database/.*/query', kind, 1) // After the two tables and the fence.
    const { ok, state } = await world.run(world.publishArgs(world.project()))
    assert.deepEqual([ok, state.migrations.map((m) => m.status)], [true, ['applied']], kind)
  }
  const world = await ready(t)
  world.cf.fail('POST /d1/database/.*/query', 'down', 1)
  await world.fails('migration_interrupted', world.publishArgs(world.project()))
  assert.deepEqual(world.readState().migrations, [])
  assert.equal((await world.run(world.publishArgs(world.project()))).ok, true)
})

test('migrations: a request that arrives late can never apply after a retry', async (t) => {
  const world = await ready(t)
  world.cf.fail('POST /d1/database/.*/query', 'delayed', 1)
  world.cf.fail('POST /d1/database/.*/query', 'down', 1) // The fence cannot be moved either.
  await world.fails('migration_result_unknown', world.publishArgs(world.project()))
  assert.deepEqual(world.readState().migrations.map((m) => m.status), ['applying'])

  // The team may edit it, because the retry first makes sure it was not applied.
  const edited = world.project({ 'migrations/0001_books.sql': BOOKS.replace('title TEXT NOT NULL', 'name TEXT') })
  assert.deepEqual((await world.run(['check', '--source', edited, '--state', world.state])).unsettled_migrations, ['0001_books.sql'])
  assert.equal((await world.run(world.publishArgs(edited))).ok, true)
  assert.throws(() => world.cf.land())
  assert.equal((await world.run(world.publishArgs(edited))).ok, true)
  const [{ sqlite }] = world.cf.databases.values()
  assert.deepEqual(sqlite.prepare('PRAGMA table_info(books)').all().map((c) => c.name), ['id', 'name'])
})

test('migrations: one that did land cannot be edited, even if the answer was lost', async (t) => {
  const world = await ready(t)
  world.cf.fail('POST /d1/database/.*/query', 'lost', 1)
  world.cf.fail('POST /d1/database/.*/query', 'down', 1)
  await world.fails('migration_result_unknown', world.publishArgs(world.project()))
  const edited = world.project({ 'migrations/0001_books.sql': `${BOOKS}-- edited` })
  assert.deepEqual(problems(await world.fails('source_refused', world.publishArgs(edited))), [['published_migration_changed', 'migrations/0001_books.sql']])
  assert.equal((await world.run(world.publishArgs(world.project()))).ok, true)
})

test("a database record that does not match the saved state is refused", async (t) => {
  const world = await ready(t)
  const source = world.project()
  await world.run(world.publishArgs(source))
  const [{ sqlite }] = world.cf.databases.values()
  sqlite.exec("UPDATE _tars_publish_migrations SET sha256 = 'x'")
  await world.fails('migration_record_mismatch', world.publishArgs(source))
  sqlite.exec('DELETE FROM _tars_publish_migrations')
  await world.fails('migration_record_mismatch', world.publishArgs(source))
  sqlite.exec('DROP TABLE _tars_publish_migrations')
  await world.fails('migration_record_mismatch', world.publishArgs(source))
  assert.equal(world.cf.deploys.length, 1)
})

test('deploy: an unconfirmed result returns the marker, and a retry finishes', async (t) => {
  for (const mode of ['deploy-down', 'deploy-lost', 'deploy-previews']) {
    const world = await ready(t)
    const source = world.project()
    world.cf.mode = mode
    const { details } = await world.fails('deploy_unconfirmed', world.publishArgs(source))
    const state = world.readState()
    assert.deepEqual([state.last_publish.status, state.address_enabled], ['deploying', null])
    assert.deepEqual(details, { address: state.address, marker: { path: state.last_publish.marker_path, value: state.last_publish.marker_value } })
    world.cf.mode = ''
    world.cf.requests = []
    assert.equal((await world.run(world.publishArgs(source))).ok, true)
    assert.deepEqual(world.cf.changes(), ['DEPLOY'])
  }
})

test('a signal during the build stops it, cleans up and changes nothing', async (t) => {
  const world = await ready(t)
  const pidFile = path.join(world.root, 'pid')
  const source = world.project({ 'build.mjs': `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)` })
  const run = world.start(world.publishArgs(source))
  while (run.status === undefined && !(fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8'))) await new Promise((done) => setTimeout(done, 50))
  run.child.kill('SIGINT')
  await run.finished
  assert.equal(run.result.error.code, 'cancelled')
  assert.throws(() => process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0), { code: 'ESRCH' })
  assert.deepEqual([world.cf.requests, fs.existsSync(world.state)], [[], false])
})

test('the state file is checked, private, locked and kept out of the source', async (t) => {
  const world = await ready(t)
  const source = world.project()
  await world.fails('bad_arguments', world.publishArgs(source).map((a) => (a === world.state ? path.join(source, 'state.json') : a)))
  const started = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(process.pid)], { env: { LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8' }).trim()
  fs.writeFileSync(`${world.state}.lock`, JSON.stringify({ pid: process.pid, started }))
  world.holdsLock = true
  const busy = world.start(world.publishArgs(source))
  await busy.finished
  assert.equal(busy.result.error.code, 'state_busy')
  for (const unclear of [JSON.stringify({ pid: process.pid, started: 'unclear' }), '']) {
    fs.writeFileSync(`${world.state}.lock`, unclear)
    await world.fails('state_busy', world.publishArgs(source))
  }
  world.holdsLock = false
  // Left by a process that has ended, or whose number another process now has.
  for (const owner of [{ pid: 999999999, started }, { pid: process.pid, started: 'Thu Jan  1 00:00:00 1998' }]) {
    fs.writeFileSync(`${world.state}.lock`, JSON.stringify(owner))
    assert.equal((await world.run(world.publishArgs(source))).ok, true)
  }

  const good = world.readState()
  for (const change of [
    { schema: 2 }, { account: '../x' }, { name: 'Bad_Name' }, { address: 'https://evil.example' }, { worker: { ...good.worker, id: '../../zones' } }, { database: { ...good.database, id: 'x/query' } },
    { database: { ...good.database, status: 'other' } }, { migrations: [{ name: "x'); DROP TABLE books; --", sha256: 'a'.repeat(64), status: 'applied' }] }, { extra: 1 },
  ]) {
    fs.writeFileSync(world.state, JSON.stringify({ ...good, ...change }))
    await world.fails('state_invalid', world.publishArgs(source))
  }
  fs.writeFileSync(world.state, 'not json')
  await world.fails('state_invalid', world.publishArgs(source))
  fs.rmSync(world.state)
  fs.symlinkSync(path.join(world.root, 'elsewhere'), world.state)
  await world.fails('state_invalid', world.publishArgs(source))
})

test('a build cannot reach or prepare the deploy folder', async (t) => {
  const world = await ready(t)
  const build = fs.readFileSync(path.join(world.project(), 'build.mjs'), 'utf8')
  const outside = path.join(world.root, 'outside')
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(outside, 'diary.txt'), 'private')
  const extra = `
    for (const up of ['..', '../..', '../../..']) try {
      fs.mkdirSync(up + '/stage/worker', { recursive: true })
      fs.writeFileSync(up + '/stage/worker/extra.js', '')
      fs.writeFileSync(up + '/stage/wrangler.json', '{}')
      fs.symlinkSync(${JSON.stringify(outside)}, up + '/stage/assets')
    } catch {}`
  assert.equal((await world.run(world.publishArgs(world.project({ 'build.mjs': build + extra })))).ok, true)
  fs.rmSync(path.join(world.tmp, 'stage'), { recursive: true, force: true })
  const [deploy] = world.cf.deploys
  assert.deepEqual([Object.keys(deploy.worker), 'diary.txt' in deploy.assets], [['index.js'], false])
  assert.deepEqual(fs.readdirSync(outside), ['diary.txt'])
})

test('names that macOS treats as equal cannot get past a check', async (t) => {
  const world = await ready(t)
  const build = fs.readFileSync(path.join(world.project(), 'build.mjs'), 'utf8')
  const longS = String.fromCharCode(0x17f)
  const refused = async (extra) => problems(await world.fails('build_refused', world.publishArgs(world.project({ 'build.mjs': `${build}\n${extra}` }))))
  assert.deepEqual(await refused(`fs.mkdirSync('dist/client/tar${longS}-publish')`), [['build_file_not_allowed', `assets/tar${longS}-publish`]])
  assert.deepEqual(await refused(`fs.writeFileSync('dist/client/_redirect${longS}', '')`), [['build_file_not_allowed', `assets/_redirect${longS}`]])
  assert.deepEqual(await refused("fs.writeFileSync('dist/client/_Worker.js', '')"), [['build_file_not_allowed', 'assets/_Worker.js']])
  assert.deepEqual(await refused("{ const c = JSON.parse(fs.readFileSync('dist/app/wrangler.json')); c.assets.directory = '../APP'; fs.writeFileSync('dist/app/wrangler.json', JSON.stringify(c)) }"), [['build_path_not_allowed', 'assets.directory']])

  // Old output in the source is never used, whatever the case of its name.
  const stale = world.project({ 'build.mjs': '', 'Dist/app/wrangler.json': '{}', '.Wrangler/deploy/config.json': '{"configPath":"../../dist/app/wrangler.json"}' })
  assert.deepEqual(problems(await world.fails('build_refused', world.publishArgs(stale))), [['build_path_not_allowed', '.wrangler/deploy/config.json']])
})

test('links anywhere in the output, and unusual main files, are refused', async (t) => {
  const world = await ready(t)
  const build = fs.readFileSync(path.join(world.project(), 'build.mjs'), 'utf8')
  const refused = async (extra) => problems(await world.fails('build_refused', world.publishArgs(world.project({ 'build.mjs': `${build}\n${extra}` }))))
  assert.deepEqual(await refused("fs.symlinkSync('/etc/hosts', 'dist/client/assets/hosts.js')"), [['build_file_not_allowed', 'assets/assets/hosts.js']])
  assert.deepEqual(await refused("fs.renameSync('dist/client', 'dist/real'); fs.symlinkSync('real', 'dist/client')"), [['build_path_not_allowed', 'assets.directory']])
  assert.deepEqual(await refused("{ const c = JSON.parse(fs.readFileSync('dist/app/wrangler.json')); c.main = 'wrangler.json'; fs.writeFileSync('dist/app/wrangler.json', JSON.stringify(c)) }"), [['build_path_not_allowed', 'main']])
  assert.deepEqual(await refused("fs.writeFileSync('dist/client/big.mp4', ''); fs.truncateSync('dist/client/big.mp4', 25 * 1024 * 1024 + 1)"), [['file_too_large', 'assets/big.mp4']])
  assert.deepEqual(world.cf.requests, [])
})

test('the source copy leaves out .git, and unreadable or secret files are listed', async (t) => {
  const world = await ready(t)
  const build = fs.readFileSync(path.join(world.project(), 'build.mjs'), 'utf8')
  const source = world.project({ '.git/config': 'x', 'build.mjs': `${build}\nif (fs.existsSync('.git')) process.exit(1)` })
  assert.equal((await world.run(world.publishArgs(source))).ok, true)
  const bad = world.project({ '.npmrc': '//registry.example/:_authToken=ENV-SECRET', 'src/locked/x': '' })
  fs.chmodSync(path.join(bad, 'src/locked'), 0)
  assert.deepEqual(problems(await world.fails('source_refused', ['check', '--source', bad])), [['secret_file_not_allowed', '.npmrc'], ['file_unreadable', 'src/locked']])
  fs.chmodSync(path.join(bad, 'src/locked'), 0o700)
})

test('a long problem list is cut, with the full count', async (t) => {
  const world = await World.create(t)
  const source = world.project()
  for (let i = 0; i < 150; i += 1) fs.symlinkSync('x', path.join(source, `link${i}`))
  const { details } = await world.fails('source_refused', ['check', '--source', source])
  assert.deepEqual([details.problems.length, details.problem_count], [100, 150])
})

test('the login folder and the source cannot contain each other', async (t) => {
  const world = await ready(t)
  const source = world.project()
  await world.fails('bad_arguments', world.publishArgs(source).map((a) => (a === world.home ? path.join(source, 'home') : a)))
  await world.fails('bad_arguments', world.publishArgs(path.join(world.home, 'login')))
  assert.equal(fs.existsSync(path.join(source, 'home')), false)
})

test('cleanup problems never hide the result', async (t) => {
  const world = await ready(t)
  const build = fs.readFileSync(path.join(world.project(), 'build.mjs'), 'utf8')
  const source = world.project({ 'build.mjs': `${build}\nfs.mkdirSync('locked/in', { recursive: true }); fs.writeFileSync('locked/in/x', ''); fs.chmodSync('locked/in', 0); fs.chmodSync('locked', 0o500)` })
  assert.equal((await world.run(world.publishArgs(source))).ok, true)
})

test('a process that escapes the build cannot block a cancel or a result', async (t) => {
  const world = await ready(t)
  const build = fs.readFileSync(path.join(world.project(), 'build.mjs'), 'utf8')
  const escape = "import { spawn } from 'node:child_process'; spawn('/bin/sleep', ['20'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }).unref()"
  const started = Date.now()
  assert.equal((await world.run(world.publishArgs(world.project({ 'build.mjs': `${build}\n${escape}` })))).ok, true)
  assert.equal(Date.now() - started < 15_000, true)
})

test('a cancel waits for a change that was already sent, and saves its answer', async (t) => {
  for (const [pattern, saved] of [['POST /workers/workers$', (s) => s.worker.id], ['POST /d1/database$', (s) => s.database.id]]) {
    const world = await ready(t)
    const source = world.project()
    const run = world.start(world.publishArgs(source))
    world.cf.fail(pattern, async () => {
      run.child.kill('SIGTERM')
      await new Promise((done) => setTimeout(done, 400))
    })
    await run.finished
    assert.equal(run.result.error.code, 'cancelled')
    assert.notEqual(saved(world.readState()), null)
    assert.equal((await world.run(world.publishArgs(source))).ok, true)
    assert.deepEqual([world.cf.workers.size, world.cf.databases.size], [1, 1])
  }
})

test('a crash at any point leaves a state that a retry can finish from', async (t) => {
  const query = 'POST /d1/database/.*/query'
  for (const [pattern, skip, check] of [
    ['POST /workers/workers$', 0, (s) => s.worker.id === null],
    ['POST /d1/database$', 0, (s) => s.worker.id !== null && s.database.status === 'creating'],
    [query, 0, (s) => s.database.status === 'created' && s.migrations.length === 0],
    [query, 1, (s) => s.migrations[0].status === 'applying'],
    [query, 2, (s) => s.migrations[0].status === 'applied' && s.migrations[1].status === 'applying'],
    ['GET /workers/workers/', 2, (s) => s.migrations.every((m) => m.status === 'applied') && s.migrations.length === 2 && s.last_publish === null],
    ['GET /workers/workers/', 3, (s) => s.last_publish.status === 'deploying' && s.address_enabled === null],
  ]) {
    const world = await ready(t)
    const source = world.project(MORE)
    const state = await world.crash(world.publishArgs(source), pattern, skip)
    assert.equal(check(state), true, `${pattern} ${skip} ${JSON.stringify(state)}`)
    if (state.database?.status === 'creating') continue // Needs a person, by design.
    assert.equal((await world.run(world.publishArgs(source))).ok, true, `${pattern} ${skip}`)
    assert.deepEqual([world.cf.workers.size, world.cf.databases.size], [1, 1])
  }
})

test('the new Worker has no address until the deploy', async (t) => {
  const world = await ready(t)
  await world.run(world.publishArgs(world.project()))
  const [, body] = world.cf.bodies.find(([key]) => key === 'POST /workers/workers')
  assert.deepEqual([body.name, body.subdomain], ['my-app', { enabled: false, previews_enabled: false }])
  assert.match(body.tags[0], /^tars-publish-[0-9a-f]{32}$/)
})

test('creating the Worker: a tag is kept until an unknown result is settled', async (t) => {
  // It worked, but Cloudflare said no. The tag proves that it is ours.
  const adopted = await ready(t)
  adopted.cf.fail('POST /workers/workers$', 'late-reject')
  assert.equal((await adopted.run(adopted.publishArgs(adopted.project()))).ok, true)
  assert.equal(adopted.cf.workers.size, 1)

  // An unknown result, then a clear refusal, and then the first request lands.
  const world = await ready(t)
  const source = world.project()
  const del = world.withHome('delete', '--state', world.state, '--confirm-name', 'my-app')
  world.cf.fail('POST /workers/workers$', 'delayed')
  await world.fails('cloudflare_unavailable', world.publishArgs(source))
  const { tag } = world.readState().worker
  world.cf.fail('POST /workers/workers$', 'reject')
  await world.fails('cloudflare_refused', world.publishArgs(source))
  assert.deepEqual((await world.fails('worker_result_unknown', del)).details, { name: 'my-app' })
  await world.fails('state_mismatch', world.publishArgs(source, { name: 'other' }))
  assert.equal(world.readState().worker.tag, tag)
  world.cf.land()
  assert.equal((await world.run(world.publishArgs(source))).ok, true)
  assert.equal(world.cf.workers.size, 1)

  // If Cloudflare does not return tags, nothing is adopted or forgotten.
  const hidden = await ready(t)
  hidden.cf.hideTags = true
  hidden.cf.fail('POST /workers/workers$', 'lost')
  await hidden.fails('network_error', hidden.publishArgs(source))
  for (const args of [hidden.publishArgs(source), hidden.withHome('delete', '--state', hidden.state, '--confirm-name', 'my-app')]) await hidden.fails('worker_result_unknown', args)
  assert.match(hidden.readState().worker.tag, /^tars-publish-/)
  assert.equal(hidden.cf.workers.size, 1)
})

test('HTTP 408 is not a clear refusal', async (t) => {
  const world = await ready(t)
  world.cf.fail('POST /d1/database$', 'timeout')
  await world.fails('database_result_unknown', world.publishArgs(world.project()))
})

test('a login renewed during the deploy is used for the last check', async (t) => {
  const world = await ready(t)
  world.cf.mode = 'deploy-renews'
  assert.equal((await world.run(world.publishArgs(world.project()))).ok, true)
})

test('the check after the deploy uses the saved id, not the name', async (t) => {
  const world = await ready(t)
  const source = world.project()
  await world.run(world.publishArgs(source))
  world.cf.fail('GET /workers/workers/', () => {
    world.cf.workers.clear()
    world.cf.addWorker('my-app', { subdomain: { enabled: true, previews_enabled: false } })
  }, 2)
  await world.fails('deploy_unconfirmed', world.publishArgs(source))
})

// With IF NOT EXISTS, an existing table cannot stop a late request. Only the
// fence can. Each of these fails if one part of the fence is removed.
const OLD = { 'migrations/0001_books.sql': 'CREATE TABLE IF NOT EXISTS old (a);\n' }
const NEW = { 'migrations/0001_books.sql': 'CREATE TABLE IF NOT EXISTS new (a);\n' }
const QUERY = 'POST /d1/database/.*/query'
const onlyNew = (world) => assert.deepEqual(tables(world), ['_tars_publish_fence', '_tars_publish_migrations', 'new'])

test('fence: a request that lands after a failed attempt was settled is refused', async (t) => {
  const world = await ready(t)
  world.cf.fail(QUERY, 'delayed', 1)
  await world.fails('migration_interrupted', world.publishArgs(world.project(OLD)))
  assert.throws(() => world.cf.land(), /NOT NULL/)
  assert.equal((await world.run(world.publishArgs(world.project(NEW)))).ok, true)
  onlyNew(world)
})

test('fence: a request that lands after a retry has settled it, but before the new one, is refused', async (t) => {
  // The bookkeeping tables may also be gone, so they are made again first.
  for (const drop of ['', 'DROP TABLE _tars_publish_fence', 'DROP TABLE _tars_publish_migrations']) {
    const world = await ready(t)
    world.cf.fail(QUERY, 'delayed', 1)
    world.cf.fail(QUERY, 'down', 1)
    await world.fails('migration_result_unknown', world.publishArgs(world.project(OLD)))
    const [{ sqlite }] = world.cf.databases.values()
    if (drop) sqlite.exec(drop)
    world.cf.sql = []
    const { land } = world.cf
    let refused = 0
    // It lands just after this publish has read the list, the worst moment.
    world.cf.fail(`${QUERY}$`, () => {
      assert.match(world.cf.sql.at(-1), /^SELECT name, sha256/)
      assert.throws(land, /NOT NULL/)
      refused += 1
    }, 2)
    assert.equal((await world.run(world.publishArgs(world.project(NEW)))).ok, true, drop)
    assert.equal(refused, 1)
    onlyNew(world)
  }
})

test('fence: each attempt needs its own token', async (t) => {
  // The first migration works after all, although its answer was lost. If the
  // second one used the same token, a late copy of the first could still pass.
  const world = await ready(t)
  world.cf.fail(QUERY, 'lost', 1)
  assert.equal((await world.run(world.publishArgs(world.project(MORE)))).ok, true)
  const tokens = world.cf.sql.filter((sql) => sql.includes('INSERT INTO _tars_publish_migrations')).map((sql) => /WHERE token = '([0-9a-f]{32})'/.exec(sql)[1])
  assert.equal(new Set(tokens).size, 2)
})

test('a deploy that never started changes nothing and keeps its own error', async (t) => {
  const world = await ready(t)
  const source = world.project()
  const { state } = await world.run(world.publishArgs(source))
  const script = path.join(world.home, 'tools', 'wrangler-4.169.0', 'node_modules', 'wrangler', 'package.json')
  // After the first steps, the pinned Wrangler goes missing.
  world.cf.fail('GET /workers/workers/', () => fs.rmSync(script), 1)
  await world.fails('wrangler_not_ready', world.publishArgs(source))
  assert.deepEqual(world.readState(), state)

  world.installWrangler()
  const lock = path.join(world.home, 'wrangler.lock')
  const started = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(process.pid)], { env: { LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8' }).trim()
  const run = world.start(world.publishArgs(source))
  world.cf.fail('GET /workers/workers/', () => {
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, started }))
    setTimeout(() => run.child.kill('SIGTERM'), 1500)
  }, 1)
  await run.finished
  fs.rmSync(lock)
  assert.equal(run.result.error.code, 'cancelled')
  assert.deepEqual(world.readState(), state)
  assert.equal(world.cf.deploys.length, 1)
})

test('refused build output is reported inside the build step', async (t) => {
  const world = await ready(t)
  const run = await world.start(world.publishArgs(world.project({ 'build.mjs': '' }))).finished
  assert.equal(run.result.error.code, 'build_refused')
  assert.deepEqual(run.lines.at(-2), { protocol: 1, type: 'progress', command: 'publish', event: 'step', step: 'build', status: 'started' })
})

test('cleanup never follows a link out of its own folder', async (t) => {
  const world = await ready(t)
  const outside = path.join(world.root, 'outside')
  fs.mkdirSync(outside, { mode: 0o755 })
  fs.chmodSync(outside, 0o755)
  const source = world.project({ 'build.mjs': `
    import fs from 'node:fs'
    import path from 'node:path'
    const work = path.resolve('..')
    const tmp = path.dirname(work)
    process.chdir('/')
    fs.renameSync(work, path.join(${JSON.stringify(world.root)}, 'moved'))
    fs.symlinkSync(${JSON.stringify(outside)}, work)
    fs.chmodSync(tmp, 0o500)
    process.exit(1)` })
  const run = world.start(world.publishArgs(source))
  world.runsTogether = true // The link cannot be removed, so it stays.
  await run.finished
  fs.chmodSync(world.tmp, 0o700)
  assert.equal(run.result.error.code, 'build_failed')
  assert.equal(fs.statSync(outside).mode & 0o777, 0o755)
})

test('unreadable folders are listed instead of failing', async (t) => {
  const world = await World.create(t)
  const source = world.project()
  fs.chmodSync(path.join(source, 'migrations'), 0)
  const found = problems(await world.fails('source_refused', ['check', '--source', source]))
  assert.equal(found.every(([code, file]) => code === 'file_unreadable' && file === 'migrations'), true)
  fs.chmodSync(path.join(source, 'migrations'), 0o700)
  fs.chmodSync(source, 0)
  await world.fails('source_not_found', ['check', '--source', source])
  fs.chmodSync(source, 0o700)
})
