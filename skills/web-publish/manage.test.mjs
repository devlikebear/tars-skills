import assert from 'node:assert/strict'
import test from 'node:test'

import { World } from './testing/helpers.mjs'

async function published(t) {
  const world = (await World.create(t)).signIn()
  world.source = world.project()
  assert.equal((await world.run(world.publishArgs(world.source))).ok, true)
  world.worker = [...world.cf.workers.values()][0]
  world.database = [...world.cf.databases.values()][0]
  world.cf.requests = []
  world.off = world.withHome('address-off', '--state', world.state)
  world.del = (name = 'my-app') => world.withHome('delete', '--state', world.state, '--confirm-name', name)
  world.rows = (table, ...extra) => world.withHome('data-rows', '--state', world.state, '--table', table, ...extra)
  return world
}

test('address off: both addresses off, data kept, and publishing turns it back on', async (t) => {
  const world = await published(t)
  world.database.sqlite.exec("INSERT INTO books VALUES (1, 'kept')")
  world.worker.subdomain.previews_enabled = true // Someone turned Version URLs on.
  const result = await world.run(world.off)
  assert.deepEqual([result.address_enabled, result.version_urls_enabled, result.state.address_enabled], [false, false, false])
  assert.deepEqual(world.worker.subdomain, { enabled: false, previews_enabled: false })
  assert.deepEqual(world.cf.changes(), [`PATCH /workers/workers/${world.worker.id}`])
  assert.deepEqual([world.cf.workers.size, world.cf.databases.size], [1, 1])

  assert.equal((await world.run(world.publishArgs(world.source))).state.address_enabled, true)
  assert.deepEqual(world.worker.subdomain, { enabled: true, previews_enabled: false })
  assert.deepEqual([...world.cf.databases.keys()], [world.database.uuid])
  assert.deepEqual((await world.run(world.rows('books'))).rows, [[1, 'kept']])
})

test('address off: an unknown result is not reported as off', async (t) => {
  for (const [kind, enabled] of [['down', true], ['lost', false], [() => {}, false]]) {
    const world = await published(t)
    world.cf.fail('PATCH /workers/workers/', kind)
    if (typeof kind === 'function') world.cf.fail('GET /workers/workers/', () => { world.worker.subdomain.previews_enabled = true }, 1)
    const error = await world.run(world.off)
    assert.equal(error.ok, false)
    assert.equal(error.error.code, 'address_off_unconfirmed')
    assert.equal(world.readState().address_enabled, null)
    assert.equal(world.worker.subdomain.enabled, enabled)
    assert.equal((await world.run(world.off)).address_enabled, false)
  }
})

test('address off and delete need the same Worker, not just the same name', async (t) => {
  const world = await published(t)
  world.cf.workers.clear()
  world.cf.addWorker('my-app')
  await world.fails('worker_missing', world.off)
  await world.fails('worker_missing', world.del())
  world.cf.workers.clear()
  world.cf.addWorker(world.worker.id)
  await world.fails('ownership_mismatch', world.off)
  await world.fails('ownership_mismatch', world.del())
  world.cf.workers.clear()
  world.cf.workers.set(world.worker.id, world.worker)
  world.cf.databases.clear()
  await world.fails('database_missing', world.del())
  assert.deepEqual([world.cf.changes(), world.cf.workers.size], [[], 1])
})

test('address off, delete and data need a saved publish', async (t) => {
  const world = (await World.create(t)).signIn()
  for (const args of [['address-off'], ['delete', '--confirm-name', 'my-app'], ['data-tables'], ['data-rows', '--table', 'books']]) {
    await world.fails('not_published', world.withHome(args[0], '--state', world.state, ...args.slice(1)))
  }
  assert.deepEqual(world.cf.requests, [])
})

test('delete: needs the exact name and deletes only its own two things', async (t) => {
  const world = await published(t)
  for (const name of ['', 'my-ap', 'My-App', ' my-app']) await world.fails('name_not_confirmed', world.del(name))
  assert.deepEqual(world.cf.requests, [])
  const other = world.cf.addWorker('other')
  const result = await world.run(world.del())
  assert.deepEqual([result.worker, result.database], ['deleted', 'deleted'])
  assert.deepEqual(world.cf.changes(), [`DELETE /workers/workers/${world.worker.id}`, `DELETE /d1/database/${world.database.uuid}`])
  assert.deepEqual([...world.cf.workers.keys(), ...world.cf.databases.keys()], [other.id])

  world.cf.requests = []
  assert.deepEqual((await world.run(world.del())).worker, 'deleted')
  await world.fails('app_deleted', world.publishArgs(world.source))
  await world.fails('app_deleted', world.off)
  await world.fails('app_deleted', world.rows('books'))
  assert.deepEqual(world.cf.requests, [])
})

test('delete: an app without a database', async (t) => {
  const world = (await World.create(t)).signIn()
  await world.run(world.publishArgs(world.project({ 'migrations/0001_books.sql': null }, { d1_databases: [] })))
  const result = await world.run(world.withHome('delete', '--state', world.state, '--confirm-name', 'my-app'))
  assert.deepEqual([result.worker, result.database, world.cf.workers.size], ['deleted', 'none', 0])
})

test('delete: continues after any failure', async (t) => {
  for (const pattern of ['DELETE /workers/workers/', 'DELETE /d1/database/']) {
    for (const kind of ['reject', 'lost', 'down']) {
      const world = await published(t)
      world.cf.fail(pattern, kind)
      const { details } = await world.fails('delete_incomplete', world.del())
      const status = kind === 'reject' ? 'pending' : 'deleting' // After a clear refusal, it is still there.
      assert.deepEqual([details.worker, details.database], pattern.includes('d1') ? ['deleted', status] : [status, 'pending'])
      if (kind === 'reject') assert.deepEqual([details.status, details.cloudflare_codes], [400, [9999]])
      await world.fails('app_deleted', world.publishArgs(world.source))
      const result = await world.run(world.del())
      assert.deepEqual([result.worker, result.database, world.cf.workers.size, world.cf.databases.size], ['deleted', 'deleted', 0, 0])
    }
  }
})

test('delete: a retry never deletes something that replaced its own', async (t) => {
  const world = await published(t)
  world.cf.fail('DELETE /workers/workers/', 'lost')
  await world.fails('delete_incomplete', world.del())
  const replacement = world.cf.addWorker('my-app')
  const result = await world.run(world.del())
  assert.deepEqual([result.worker, result.database], ['deleted', 'deleted'])
  assert.deepEqual([...world.cf.workers.keys()], [replacement.id])
})

test('delete: an app whose first publish stopped early', async (t) => {
  const world = (await World.create(t)).signIn()
  const source = world.project()
  world.cf.fail('POST /workers/workers', 'lost')
  await world.fails('network_error', world.publishArgs(source))
  const other = world.cf.addWorker('other')
  const result = await world.run(world.withHome('delete', '--state', world.state, '--confirm-name', 'my-app'))
  assert.deepEqual([result.worker, result.database], ['deleted', 'none'])
  assert.deepEqual([...world.cf.workers.keys()], [other.id])
})

test('saved data: lists the app tables only', async (t) => {
  const world = await published(t)
  world.database.sqlite.exec(`CREATE TABLE "odd ""name; --" (a); CREATE TABLE d1_migrations (a); CREATE TABLE _cf_KV (a); CREATE VIEW v AS SELECT 1;
    CREATE TABLE auto (id INTEGER PRIMARY KEY AUTOINCREMENT); CREATE TABLE _cfx (a)`)
  const { tables } = await world.run(world.withHome('data-tables', '--state', world.state))
  assert.deepEqual(tables, ['_cfx', 'auto', 'books', 'odd "name; --'])
  for (const name of ['d1_migrations', '_cf_KV', '_tars_publish_migrations', 'sqlite_sequence', 'sqlite_master', 'v', 'none', 'BOOKS', 'books; DROP TABLE books', '"books"']) {
    await world.fails('table_not_found', world.rows(name))
  }
  assert.deepEqual(world.cf.changes(), [])
})

test('saved data: pages are bounded and in a fixed order', async (t) => {
  const world = await published(t)
  for (let id = 120; id > 0; id -= 1) world.database.sqlite.exec(`INSERT INTO books VALUES (${id}, 'book ${id}')`)
  const first = await world.run(world.rows('books'))
  assert.deepEqual([first.columns, first.rows.length, first.rows[0], first.next_offset], [['id', 'title'], 50, [1, 'book 1'], 50])
  const last = await world.run(world.rows('books', '--offset', '100', '--limit', '25'))
  assert.deepEqual([last.rows.length, last.rows[0][0], last.next_offset], [20, 101, null])
  for (const extra of [['--limit', '0'], ['--limit', '101'], ['--limit', '1e1'], ['--limit', '-1'], ['--offset', '-1'], ['--offset', '1; DROP TABLE books'], ['--offset', '99999999999']]) {
    await world.fails('bad_arguments', world.rows('books', ...extra))
  }
})

test('saved data: odd names, long text, big numbers and bytes', async (t) => {
  const world = await published(t)
  world.database.sqlite.exec(`
    CREATE TABLE "odd ""t" ("a ""b" TEXT, "select" INTEGER, data BLOB, c0 REAL, PRIMARY KEY ("select")) WITHOUT ROWID;
    INSERT INTO "odd ""t" VALUES ('${'x'.repeat(2500)}', 2, x'00ff', NULL), ('short', 9007199254740993, x'', 1.5), ('low', -9223372036854775808, NULL, 2)`)
  const result = await world.run(world.rows('odd "t'))
  assert.deepEqual(result.columns, ['a "b', 'select', 'data', 'c0'])
  assert.deepEqual(result.rows, [
    ['low', '-9223372036854775808', null, 2],
    [{ type: 'text', start: 'x'.repeat(2000) }, 2, { type: 'bytes' }, null],
    ['short', '9007199254740993', { type: 'bytes' }, 1.5],
  ])
})

test('saved data: checks the saved database first, and never writes rows anywhere', async (t) => {
  const world = await published(t)
  world.database.sqlite.exec("INSERT INTO books VALUES (1, 'ROW-ONLY-ON-STDOUT')")
  const { execFileSync } = await import('node:child_process')
  assert.deepEqual((await world.run(world.rows('books'))).rows, [[1, 'ROW-ONLY-ON-STDOUT']])
  assert.throws(() => execFileSync('grep', ['-r', 'ROW-ONLY-ON-STDOUT', world.root]), { status: 1 })
  world.cf.fail('POST /d1/database/.*/query', 'down')
  await world.fails('cloudflare_unavailable', world.rows('books'))
  world.database.name = 'other'
  await world.fails('ownership_mismatch', world.rows('books'))
})

test('delete: while the Worker is still there, its address can be turned off', async (t) => {
  const world = await published(t)
  world.cf.fail('DELETE /workers/workers/', 'reject')
  await world.fails('delete_incomplete', world.del())
  assert.equal((await world.run(world.off)).address_enabled, false)
  assert.deepEqual(world.worker.subdomain, { enabled: false, previews_enabled: false })
  await world.run(world.del())
  await world.fails('app_deleted', world.off)
})

test('delete: every retry proves both before it deletes the Worker', async (t) => {
  const world = await published(t)
  world.cf.fail('DELETE /workers/workers/', 'reject')
  await world.fails('delete_incomplete', world.del())
  world.database.name = 'renamed'
  await world.fails('ownership_mismatch', world.del())
  assert.equal(world.cf.workers.size, 1)
  world.database.name = world.readState().database.name
  world.cf.fail('DELETE /d1/database/', 'reject')
  await world.fails('delete_incomplete', world.del())
  // A person removes the database in the dashboard. This CLI did not delete it.
  world.cf.databases.clear()
  const result = await world.run(world.del())
  assert.deepEqual([result.worker, result.database], ['deleted', 'missing'])
})

test('delete: a crash leaves a state that a retry can finish from', async (t) => {
  for (const [pattern, expected] of [['DELETE /workers/workers/', ['deleting', 'pending']], ['DELETE /d1/database/', ['deleted', 'deleting']]]) {
    const world = await published(t)
    const { deletion } = await world.crash(world.del(), pattern)
    assert.deepEqual([deletion.worker, deletion.database], expected)
    assert.equal((await world.run(world.del())).database, 'deleted')
    assert.deepEqual([world.cf.workers.size, world.cf.databases.size], [0, 0])
  }
})

test('address off: a refusal changes nothing, and the read-back uses the saved id', async (t) => {
  const world = await published(t)
  world.cf.fail('PATCH /workers/workers/', 'reject')
  await world.fails('cloudflare_refused', world.off)
  assert.equal(world.readState().address_enabled, true)
  world.cf.fail('GET /workers/workers/', () => {
    world.cf.workers.clear()
    world.cf.addWorker('my-app')
  }, 1)
  await world.fails('address_off_unconfirmed', world.off)
})

test('saved data: the database itself cuts rows and text', async (t) => {
  const world = await published(t)
  for (let id = 1; id < 50; id += 1) world.database.sqlite.exec(`INSERT INTO books VALUES (${id}, '${'y'.repeat(5000)}')`)
  await world.run(world.rows('books', '--limit', '10'))
  assert.equal(world.cf.lastRows.length, 11)
  assert.equal(JSON.stringify(world.cf.lastRows).length < 25_000, true)
  world.database.sqlite.exec("CREATE TABLE files (data BLOB); INSERT INTO files VALUES (zeroblob(100000))")
  assert.deepEqual((await world.run(world.rows('files'))).rows, [[{ type: 'bytes' }]])
  assert.equal(JSON.stringify(world.cf.lastRows).length < 100, true)
})

test('saved data: text with a NUL, a column called rowid, and composite keys', async (t) => {
  const world = await published(t)
  world.database.sqlite.exec(`
    CREATE TABLE nul (a TEXT); INSERT INTO nul VALUES ('abc' || char(0) || 'secret');
    CREATE TABLE odd (RowID TEXT); INSERT INTO odd VALUES ('b'), ('a');
    CREATE TABLE pair (a INTEGER, b INTEGER, c AS (a + b), PRIMARY KEY (b, a)); INSERT INTO pair (a, b) VALUES (1, 2), (2, 1), (1, 1);
    CREATE VIRTUAL TABLE search USING fts5(body); INSERT INTO search VALUES ('hello')`)
  assert.deepEqual((await world.run(world.rows('nul'))).rows, [[{ type: 'bytes' }]])
  assert.deepEqual((await world.run(world.rows('odd'))).rows, [['b'], ['a']])
  const pair = await world.run(world.rows('pair'))
  assert.deepEqual([pair.columns, pair.rows], [['a', 'b', 'c'], [[1, 1, 2], [2, 1, 3], [1, 2, 3]]])
  const search = await world.run(world.rows('search'))
  assert.deepEqual([search.columns, search.rows], [['body'], [['hello']]])
  assert.deepEqual((await world.run(world.withHome('data-tables', '--state', world.state))).tables, ['books', 'nul', 'odd', 'pair', 'search'])
})

test('saved data: a wide table with long names stays under the SQL limit', async (t) => {
  const world = await published(t)
  const names = Array.from({ length: 100 }, (_, i) => `"${'가'.repeat(35)}${i}"`)
  world.database.sqlite.exec(`CREATE TABLE wide (${names.join(', ')}); INSERT INTO wide (${names[0]}) VALUES (1)`)
  const result = await world.run(world.rows('wide'))
  assert.deepEqual([result.columns.length, result.rows[0][0]], [100, 1])
})

test('delete: continues if a person removes what Cloudflare refused to delete', async (t) => {
  const world = await published(t)
  world.cf.fail('DELETE /workers/workers/', 'reject')
  await world.fails('delete_incomplete', world.del())
  world.cf.workers.clear()
  const replacement = world.cf.addWorker('my-app')
  const result = await world.run(world.del())
  assert.deepEqual([result.worker, result.database, result.state.address_enabled], ['missing', 'deleted', false])
  assert.deepEqual([[...world.cf.workers.keys()], world.cf.databases.size], [[replacement.id], 0])
  await world.fails('app_deleted', world.off)
})

test('delete: the address is saved as off together with the Worker', async (t) => {
  const world = await published(t)
  const state = await world.crash(world.del(), 'DELETE /d1/database/')
  assert.deepEqual([state.deletion.worker, state.address_enabled], ['deleted', false])
})
