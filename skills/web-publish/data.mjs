// Reads an app's saved data. The caller gives a table name and a page, never
// SQL. Rows go only to stdout.
import { Cloudflare } from './api.mjs'
import { PublishError } from './errors.mjs'
import { isInternalName } from './migrations.mjs'
import { ownedDatabase, requireKnownDatabase, requireNotDeleted } from './owned.mjs'
import { readState } from './state.mjs'

const MAX_TEXT = 2000
const MAX_INTEGER = Number.MAX_SAFE_INTEGER
export const DEFAULT_ROWS = 50
export const MAX_ROWS = 100

const quote = (name) => `"${name.replaceAll('"', '""')}"`

async function open({ home, state: stateFile }) {
  const state = readState(stateFile)
  if (!state) throw new PublishError('not_published')
  requireNotDeleted(state)
  requireKnownDatabase(state)
  if (!state.database) throw new PublishError('no_database')
  const cloudflare = await Cloudflare.connect(home, state.account)
  await ownedDatabase(cloudflare, state)
  return (sql) => cloudflare.select(state.database.id, sql)
}

// `shadow` tables hold the insides of a search table, and are left out.
async function appTables(query) {
  const rows = await query('PRAGMA table_list')
  return rows.filter((row) => row.schema === 'main' && ['table', 'virtual'].includes(row.type) && !isInternalName(row.name)).map((row) => row.name).sort()
}

export async function listTables(options) {
  return { tables: await appTables(await open(options)) }
}

export async function readRows(options) {
  const limit = Number(options.limit ?? DEFAULT_ROWS)
  const offset = Number(options.offset ?? 0)
  const query = await open(options)
  // Only a name that the database itself listed is used, and always quoted.
  if (!(await appTables(query)).includes(options.table)) throw new PublishError('table_not_found')
  const table = quote(options.table)

  const info = (await query(`PRAGMA table_xinfo(${table})`)).filter((column) => column.hidden !== 1)
  const columns = info.map((column) => column.name)
  const key = info.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk).map((column) => `t.${quote(column.name)}`)
  // A table without a primary key has a rowid, unless its columns use all
  // three names for it. Then the rows are in the database's own order.
  const taken = new Set(columns.map((name) => name.toLowerCase()))
  const rowid = ['rowid', '_rowid_', 'oid'].find((name) => !taken.has(name))
  const order = key.length ? key : rowid ? [`t.${rowid}`] : []

  // Each name is used once, because D1 limits the length of a statement.
  const inner = `SELECT ${columns.map((name, index) => `t.${quote(name)} AS c${index}`).join(', ')} FROM ${table} AS t` +
    `${order.length ? ` ORDER BY ${order.join(', ')}` : ''} LIMIT ${limit + 1} OFFSET ${offset}`
  // Long text is cut in the database. JSON has no bytes and rounds big
  // integers. substr() stops at a NUL, so text with one is shown as bytes.
  const cells = columns.map((_, index) => {
    const c = `c${index}`
    return `CASE typeof(${c}) WHEN 'blob' THEN x''` +
      ` WHEN 'text' THEN CASE WHEN instr(CAST(${c} AS BLOB), x'00') THEN x'' ELSE substr(${c}, 1, ${MAX_TEXT + 1}) END` +
      ` WHEN 'integer' THEN CASE WHEN ${c} BETWEEN -${MAX_INTEGER} AND ${MAX_INTEGER} THEN ${c} ELSE CAST(${c} AS TEXT) END` +
      ` ELSE ${c} END AS ${c}`
  })
  const rows = await query(`SELECT ${cells.join(', ')} FROM (${inner})`)
  return {
    table: options.table,
    columns,
    rows: rows.slice(0, limit).map((row) => columns.map((_, index) => showCell(row[`c${index}`]))),
    next_offset: rows.length > limit ? offset + limit : null,
  }
}

function showCell(value) {
  if (typeof value === 'object' && value !== null) return { type: 'bytes' }
  if (typeof value !== 'string') return value ?? null
  const characters = [...value]
  return characters.length > MAX_TEXT ? { type: 'text', start: characters.slice(0, MAX_TEXT).join('') } : value
}
