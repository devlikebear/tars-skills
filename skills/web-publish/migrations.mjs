// Reads migrations/*.sql. Only plain additions pass: CREATE TABLE, CREATE
// INDEX and ALTER TABLE ... ADD COLUMN. The tokenizer follows SQLite's rules,
// and anything it cannot read for certain is refused.
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { PublishError } from './errors.mjs'

// Both tables are in the app's own database. The first lists what this CLI
// applied. The second holds the fence, described in publish.mjs.
export const MIGRATIONS_TABLE = '_tars_publish_migrations'
export const FENCE_TABLE = '_tars_publish_fence'

export const MIGRATION_NAME = /^\d{1,9}_[A-Za-z0-9_-]{1,100}\.sql$/
const MAX_FILE_BYTES = 90_000
const SYMBOLS = ['->>', '||', '->', '==', '!=', '<>', '<=', '>=', '<<', '>>', ...'(),.;=<>+-*/%&|~']

const refuse = (reason) => {
  throw new PublishError('migration_not_allowed', { reason })
}

export function isInternalName(name) {
  return /^(sqlite_|_cf_|_tars_publish)/i.test(name) || name.toLowerCase() === 'd1_migrations'
}

// SQLite lets a name contain any character from 0x80 up. A byte order mark
// (0xfeff) is refused, because SQLite skips it in some places.
const isWide = (char) => char.charCodeAt(0) >= 0x80 && char.charCodeAt(0) !== 0xfeff
const isNamePart = (char) => char !== undefined && (/[A-Za-z0-9_$]/.test(char) || isWide(char))

function tokenize(sql) {
  const tokens = []
  let at = 0
  while (at < sql.length) {
    const start = at
    const char = sql[at]
    const push = (type, value) => tokens.push({ type, value, start, end: at })
    if (' \t\n\f\r'.includes(char)) {
      at += 1
    } else if (sql.startsWith('--', at)) {
      const end = sql.indexOf('\n', at)
      at = end < 0 ? sql.length : end
      push('comment')
    } else if (sql.startsWith('/*', at)) {
      // "/*/" does not close itself, and SQLite lets a comment run to the end.
      const end = sql.indexOf('*/', at + 2)
      if (end < 0) refuse('unclear_sql')
      at = end + 2
      push('comment')
    } else if (char === "'" || char === '"' || char === '`' || char === '[') {
      const value = readQuoted(sql, at)
      at = value.end
      push(char === "'" ? 'string' : 'name', value.text)
    } else if (/[0-9]/.test(char) || (char === '.' && /[0-9]/.test(sql[at + 1] ?? ''))) {
      const number = /^(0[xX][0-9a-fA-F]+|([0-9]+(\.[0-9]*)?|\.[0-9]+)([eE][+-]?[0-9]+)?)/.exec(sql.slice(at, at + 400))[0]
      at += number.length
      if (isNamePart(sql[at])) refuse('unclear_sql')
      push('number')
    } else if ((char === 'x' || char === 'X') && sql[at + 1] === "'") {
      const value = readQuoted(sql, at + 1)
      if (!/^([0-9a-fA-F]{2})*$/.test(value.text)) refuse('unclear_sql')
      at = value.end
      push('blob')
    } else if (/[A-Za-z_]/.test(char) || isWide(char)) {
      while (isNamePart(sql[at])) at += 1
      push('word', sql.slice(start, at))
    } else {
      // Parameters, control characters and a byte order mark end up here.
      const symbol = SYMBOLS.find((s) => sql.startsWith(s, at)) ?? refuse('unclear_sql')
      at += symbol.length
      push(symbol)
    }
  }
  return tokens
}

function readQuoted(sql, start) {
  const close = sql[start] === '[' ? ']' : sql[start]
  let text = ''
  for (let at = start + 1; at < sql.length; at += 1) {
    if (sql[at] === '\0') break
    if (sql[at] !== close) text += sql[at]
    else if (close !== ']' && sql[at + 1] === close) text += sql[(at += 1)]
    else return { text, end: at + 1 }
  }
  return refuse('unclear_sql')
}

// Only ASCII: toUpperCase() alone would turn a dotless i into I, unlike SQLite.
const isKeyword = ({ type, value }, word) => type === 'word' && /^[A-Za-z]+$/.test(value) && value.toUpperCase() === word

class Statement {
  constructor(tokens) {
    this.tokens = tokens
    this.at = 0
  }

  isWord(word) {
    const token = this.tokens[this.at]
    return token !== undefined && isKeyword(token, word)
  }

  take(word) {
    const found = this.isWord(word)
    if (found) this.at += 1
    return found
  }

  need(...words) {
    for (const word of words) if (!this.take(word)) refuse('not_an_addition')
  }

  // "a.b" names another database, so the caller's next check refuses the dot.
  name() {
    const token = this.tokens[this.at]
    if ((token?.type !== 'word' && token?.type !== 'name') || !token.value) refuse('unclear_sql')
    if (isInternalName(token.value)) refuse('reserved_name')
    this.at += 1
    return token.value
  }

  ifNotExists() {
    if (this.take('IF')) this.need('NOT', 'EXISTS')
  }

  // Skips a non-empty (...) group.
  group() {
    const start = this.at
    if (this.tokens[this.at]?.type !== '(') refuse('not_an_addition')
    let depth = 0
    do {
      const type = this.tokens[this.at]?.type
      if (!type) refuse('unclear_sql')
      if (type === '(') depth += 1
      if (type === ')') depth -= 1
      this.at += 1
    } while (depth > 0)
    if (this.at - start < 3) refuse('unclear_sql')
  }

  // Skips the rest, which must be balanced and have no comma outside a group.
  rest() {
    if (this.done()) refuse('unclear_sql')
    while (!this.done()) {
      const { type } = this.tokens[this.at]
      if (type === ')' || type === ',') refuse('unclear_sql')
      if (type === '(') this.group()
      else this.at += 1
    }
  }

  done() {
    return this.at >= this.tokens.length
  }

  end() {
    if (!this.done()) refuse('not_an_addition')
  }
}

function parseStatement(tokens) {
  for (const token of tokens) {
    if (isKeyword(token, 'SELECT')) refuse('not_an_addition')
  }
  const s = new Statement(tokens)
  if (s.take('ALTER')) {
    s.need('TABLE')
    const table = s.name()
    s.need('ADD', 'COLUMN')
    s.name()
    if (!s.done()) s.rest()
    return { kind: 'add_column', table }
  }
  s.need('CREATE')
  if (s.take('TABLE')) {
    s.ifNotExists()
    const table = s.name()
    s.group()
    const options = new Set()
    while (!s.done()) {
      const option = s.take('STRICT') ? 'STRICT' : (s.need('WITHOUT', 'ROWID'), 'WITHOUT ROWID')
      if (options.has(option)) refuse('unclear_sql')
      options.add(option)
      if (s.done()) break
      if (s.tokens[s.at].type !== ',' || s.at + 1 === s.tokens.length) refuse('unclear_sql')
      s.at += 1
    }
    return { kind: 'create_table', table }
  }
  s.take('UNIQUE')
  s.need('INDEX')
  s.ifNotExists()
  s.name()
  s.need('ON')
  const table = s.name()
  s.group()
  if (s.take('WHERE')) s.rest()
  s.end()
  return { kind: 'create_index', table }
}

/** The statements in one file, each without its comments. */
export function parseMigration(sql) {
  if (sql.includes('\0')) refuse('unclear_sql')
  const statements = []
  let current = []
  const flush = () => {
    const tokens = current.filter((token) => token.type !== 'comment')
    if (tokens.length) {
      const parsed = parseStatement(tokens)
      const { end } = tokens.at(-1)
      let text = ''
      let at = tokens[0].start
      for (const token of current) {
        if (token.type !== 'comment' || token.start < at || token.start >= end) continue
        text += `${sql.slice(at, token.start)} `
        at = token.end
      }
      statements.push({ ...parsed, sql: text + sql.slice(at, end) })
    }
    current = []
  }
  for (const token of tokenize(sql)) {
    if (token.type === ';') flush()
    else current.push(token)
  }
  flush()
  if (!statements.length) refuse('no_statements')
  return statements
}

// Wrangler 4.169.0 sorts by the leading number, then by the text.
export function compareNames(a, b) {
  return parseInt(a, 10) - parseInt(b, 10) || (a < b ? -1 : a > b ? 1 : 0)
}

/** Every migration in run order, and a problem for each file that is refused. */
export function readMigrations(sourceDir) {
  const dir = path.join(sourceDir, 'migrations')
  const migrations = []
  const problems = []
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false })
  if (!stat) return { migrations, problems }
  if (!stat.isDirectory()) return { migrations, problems: [{ code: 'migration_file_not_allowed', file: 'migrations' }] }
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return { migrations, problems: [{ code: 'file_unreadable', file: 'migrations' }] }
  }
  for (const entry of entries) {
    if (entry.name === '.gitkeep' && entry.isFile()) continue
    const file = `migrations/${entry.name}`
    if (!entry.isFile() || !MIGRATION_NAME.test(entry.name)) {
      problems.push({ code: 'migration_file_not_allowed', file })
      continue
    }
    try {
      if (fs.lstatSync(path.join(dir, entry.name)).size > MAX_FILE_BYTES) refuse('too_large')
      const bytes = fs.readFileSync(path.join(dir, entry.name))
      let text
      try {
        text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
      } catch {
        refuse('unclear_sql')
      }
      migrations.push({ name: entry.name, sha256: createHash('sha256').update(bytes).digest('hex'), statements: parseMigration(text) })
    } catch (error) {
      if (error instanceof PublishError) problems.push({ code: error.code, file, reason: error.details.reason })
      else problems.push({ code: 'file_unreadable', file })
    }
  }
  migrations.sort((a, b) => compareNames(a.name, b.name))
  return { migrations, problems }
}

/**
 * Compares the source's migrations with the published ones, both in run order.
 * New files must run after every published one.
 */
export function comparePublished(current, published) {
  const problems = []
  const byName = new Map(current.map((m) => [m.name, m]))
  for (const old of published) {
    const now = byName.get(old.name)
    if (!now) problems.push({ code: 'published_migration_missing', file: `migrations/${old.name}` })
    else if (now.sha256 !== old.sha256) problems.push({ code: 'published_migration_changed', file: `migrations/${old.name}` })
  }
  const names = new Set(published.map((m) => m.name))
  const last = published.at(-1)?.name
  const pending = current.filter((m) => !names.has(m.name))
  for (const m of pending) {
    if (last && compareNames(m.name, last) < 0) problems.push({ code: 'migration_order_changed', file: `migrations/${m.name}` })
  }
  return { problems, pending: problems.length ? [] : pending }
}
