import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { comparePublished, parseMigration, readMigrations } from './migrations.mjs'

const refused = (sql) => {
  try {
    parseMigration(sql)
  } catch (error) {
    assert.equal(error.code, 'migration_not_allowed')
    return error.details.reason
  }
  assert.fail(`accepted: ${sql}`)
}

test('accepts plain tables, indexes and added columns', () => {
  const parsed = parseMigration(`
    -- DROP TABLE books; in a comment is not a statement
    CREATE TABLE IF NOT EXISTS "my ""books" (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      note TEXT NOT NULL DEFAULT 'a; DROP TABLE x; -- it''s text',
      size REAL DEFAULT 1.5e-3,
      raw BLOB DEFAULT x'00ff',
      owner INTEGER REFERENCES people(id) ON DELETE CASCADE ON UPDATE SET NULL,
      total INTEGER GENERATED ALWAYS AS (id * 2) STORED,
      CHECK (size >= 0 AND note <> '' /* ; */)
    ) STRICT, WITHOUT ROWID;
    CREATE UNIQUE INDEX by_note ON [books] (note COLLATE NOCASE, (size || 'x')) WHERE size > 0;
    ALTER TABLE \`books\` ADD COLUMN extra TEXT DEFAULT (datetime('now'))`)
  assert.deepEqual(parsed.map((s) => [s.kind, s.table]), [
    ['create_table', 'my "books'],
    ['create_index', 'books'],
    ['add_column', 'books'],
  ])
})

test('sends statements without comments and keeps quoted text as written', () => {
  const [statement] = parseMigration(`CREATE/* ; */TABLE t -- ;\n (a TEXT DEFAULT '/* ; -- */');`)
  assert.equal(statement.sql.includes("'/* ; -- */'"), true)
  assert.equal(statement.sql.replace("'/* ; -- */'", '').includes('/*'), false)
  assert.match(statement.sql, /^CREATE\s+TABLE t\s+\(a TEXT DEFAULT /)
})

test('refuses everything that is not a plain addition', () => {
  for (const sql of [
    'CREATE TABLE t AS SELECT 1',
    'CREATE TABLE t (a DEFAULT (SELECT 1))',
    'CREATE TEMP TABLE t (a)',
    'CREATE TEMPORARY TABLE t (a)',
    'CREATE VIRTUAL TABLE t USING fts5(a)',
    'CREATE TABLE main.t (a)',
    'CREATE TABLE t (a) ; INSERT INTO t VALUES (1)',
    'CREATE TABLE t (a) AS SELECT 1',
    'CREATE TABLE t (a) STRICT STRICT',
    "CREATE TABLE 't' (a)",
    'CREATE VIEW v AS SELECT 1',
    'CREATE TRIGGER x AFTER INSERT ON t BEGIN SELECT 1; END',
    'CREATE INDEX i ON main.t (a)',
    'CREATE INDEX i ON t (a) WHERE a IN (SELECT 1)',
    'DROP TABLE t',
    'ALTER TABLE t RENAME TO u',
    'ALTER TABLE t DROP COLUMN a',
    'ALTER TABLE t ADD a TEXT',
    'ALTER TABLE t ADD COLUMN a TEXT, b TEXT',
    'UPDATE t SET a = 1',
    'DELETE FROM t',
    'REPLACE INTO t VALUES (1)',
    'WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x',
    'PRAGMA foreign_keys = off',
    'BEGIN',
    'ATTACH DATABASE "x" AS y',
    '/**/ dRoP/* */TABLE t',
    'EXPLAIN CREATE TABLE t (a)',
  ]) refused(sql)
})

test('refuses text the parser cannot be sure about', () => {
  for (const sql of [
    '',
    '-- only a comment',
    ';;',
    "CREATE TABLE t (a DEFAULT 'open)",
    'CREATE TABLE "t (a)',
    'CREATE TABLE t (a) /* open',
    'CREATE TABLE t (a',
    'CREATE TABLE t (a))',
    'CREATE TABLE t ()',
    'CREATE TABLE t (a DEFAULT ?1)',
    'CREATE TABLE t (a DEFAULT :x)',
    'CREATE TABLE t (a DEFAULT @x)',
    'CREATE TABLE t (a) \u000b',
    `${String.fromCharCode(0xfeff)}CREATE TABLE t (a)`,
    'CREATE TABLE t (a\0)',
    "CREATE TABLE t (a DEFAULT x'0g')",
    'CREATE TABLE t (a DEFAULT 12abc)',
  ]) refused(sql)
})

test('refuses names that belong to SQLite, D1 or this CLI', () => {
  for (const sql of [
    'CREATE TABLE sqlite_x (a)',
    'CREATE TABLE "_CF_KV" (a)',
    'CREATE TABLE d1_migrations (a)',
    'CREATE TABLE _tars_publish_migrations (a)',
    'CREATE INDEX i ON _tars_publish_migrations (name)',
    'CREATE INDEX sqlite_i ON t (a)',
    'ALTER TABLE [_tars_publish_migrations] ADD COLUMN a',
  ]) assert.equal(refused(sql), 'reserved_name')
})

test('reads names outside ASCII', () => {
  assert.equal(parseMigration('CREATE TABLE 책 (제목 TEXT)')[0].table, '책')
  refused(`CREATE TABLE t${String.fromCharCode(0xa0)}x (a)`.replace('(a)', 'y (a)'))
})

const folder = (files) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-migrations-'))
  fs.mkdirSync(path.join(dir, 'migrations'))
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, 'migrations', name), text)
  return dir
}

test('reads migrations in the order Wrangler runs them', () => {
  const dir = folder({ '10_c.sql': 'CREATE TABLE c (a)', '9_b.sql': 'CREATE TABLE b (a)', '0009_a.sql': 'CREATE TABLE a (a)', '.gitkeep': '' })
  const { migrations, problems } = readMigrations(dir)
  assert.deepEqual(problems, [])
  assert.deepEqual(migrations.map((m) => m.name), ['0009_a.sql', '9_b.sql', '10_c.sql'])
  assert.match(migrations[0].sha256, /^[0-9a-f]{64}$/)
})

test('lists every bad migration file, and no migrations folder is fine', () => {
  const dir = folder({ 'init.sql': 'CREATE TABLE c (a)', '0001_a.sql': 'DROP TABLE a', 'notes.txt': 'x' })
  fs.mkdirSync(path.join(dir, 'migrations', 'more'))
  fs.symlinkSync('0001_a.sql', path.join(dir, 'migrations', '0002_link.sql'))
  fs.writeFileSync(path.join(dir, 'migrations', '0003_bytes.sql'), Buffer.from([0x2d, 0x2d, 0xff, 0x0a]))
  const { problems } = readMigrations(dir)
  assert.deepEqual(problems.map((p) => [p.code, p.file]).sort(), [
    ['migration_file_not_allowed', 'migrations/0002_link.sql'],
    ['migration_file_not_allowed', 'migrations/init.sql'],
    ['migration_file_not_allowed', 'migrations/more'],
    ['migration_file_not_allowed', 'migrations/notes.txt'],
    ['migration_not_allowed', 'migrations/0001_a.sql'],
    ['migration_not_allowed', 'migrations/0003_bytes.sql'],
  ])
  assert.deepEqual(readMigrations(fs.mkdtempSync(path.join(os.tmpdir(), 'tars-none-'))), { migrations: [], problems: [] })
})

test('published migrations must be present, unchanged and first', () => {
  const m = (name, sha256 = name) => ({ name, sha256 })
  const published = [m('0001_a.sql'), m('0003_c.sql')]
  const codes = (current) => comparePublished(current, published).problems.map((p) => [p.code, p.file])

  assert.deepEqual(comparePublished([...published, m('0004_d.sql')], published), { problems: [], pending: [m('0004_d.sql')] })
  assert.deepEqual(codes([m('0001_a.sql')]), [['published_migration_missing', 'migrations/0003_c.sql']])
  assert.deepEqual(codes([m('0001_a.sql', 'edited'), m('0003_c.sql')]), [['published_migration_changed', 'migrations/0001_a.sql']])
  assert.deepEqual(codes([m('0001_a.sql'), m('0002_b.sql'), m('0003_c.sql')]), [['migration_order_changed', 'migrations/0002_b.sql']])
  // A rename is a missing file and a file that runs too early.
  assert.deepEqual(codes([m('0001_a.sql'), m('0003_b.sql', '0003_c.sql')]), [['published_migration_missing', 'migrations/0003_c.sql'], ['migration_order_changed', 'migrations/0003_b.sql']])
})

test('sends exactly the statement it checked, and reads keywords as ASCII only', () => {
  const nbsp = String.fromCharCode(0xa0)
  assert.equal(parseMigration(`ALTER TABLE t ADD COLUMN note${nbsp} -- end`)[0].sql, `ALTER TABLE t ADD COLUMN note${nbsp}`)
  refused(`CREATE TABLE ${String.fromCharCode(0x131)}f NOT EXISTS x (a)`)
  refused(`CREATE TABLE x (a) ${String.fromCharCode(0x17f)}trict`)
})

test('a migration that is too large is refused', () => {
  const { problems } = readMigrations(folder({ '0001_big.sql': `CREATE TABLE t (a);${' '.repeat(90_000)}` }))
  assert.deepEqual(problems, [{ code: 'migration_not_allowed', file: 'migrations/0001_big.sql', reason: 'too_large' }])
})
