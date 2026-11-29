// Turns a project's Wrangler config into the few settings a publish keeps.
// A setting passes only if it is read here, is listed as harmless, or is
// empty. Everything else is refused by name, and its value is never printed.

/** Parses JSON with comments and trailing commas. */
export function parseJsonc(text) {
  const parts = []
  let last = '' // the last character that is not a space or in a comment
  let comma = -1 // the part that holds a comma with a value before it, if that comma is `last`
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at]
    if (char === '"') {
      const start = at
      for (at += 1; at < text.length && text[at] !== '"'; at += 1) if (text[at] === '\\') at += 1
      parts.push(text.slice(start, at + 1))
      last = '"'
    } else if (text.startsWith('//', at)) {
      while (at + 1 < text.length && text[at + 1] !== '\n') at += 1
    } else if (text.startsWith('/*', at)) {
      const end = text.indexOf('*/', at + 2)
      if (end < 0) throw new SyntaxError('unclosed comment')
      parts.push(' ')
      at = end + 1
    } else {
      if ((char === '}' || char === ']') && last === ',' && comma >= 0) parts[comma] = ' '
      if (char === ',') comma = '[{,'.includes(last) ? -1 : parts.length
      if (!/\s/.test(char)) last = char
      parts.push(char)
    }
  }
  return JSON.parse(parts.join(''))
}

// Replaced by our own value, used only to build or run locally, or only a
// label. Dropping any of these cannot remove something the app relies on.
const HARMLESS = new Set([
  '$schema', 'name', 'topLevelName', 'configPath', 'userConfigPath', 'workers_dev', 'preview_urls', 'upload_source_maps', 'observability',
  'send_metrics', 'dependencies_instrumentation', 'dev', 'jsx_factory', 'jsx_fragment', 'minify', 'keep_names', 'legacy_env', 'python_modules',
])
const MODULE_RULES = [{ type: 'ESModule', globs: ['**/*.js', '**/*.mjs'] }]
const NOT_FOUND = ['none', '404-page', 'single-page-application']
const HTML = ['auto-trailing-slash', 'force-trailing-slash', 'drop-trailing-slash', 'none']
const MAX_ROUTES = 99 // Cloudflare allows 100, and the marker needs one.

// Not compared as text, because deep nesting would overflow the stack.
function isModuleRules(value) {
  const [rule] = Array.isArray(value) && value.length === 1 ? value : []
  return isObject(rule) && Object.keys(rule).sort().join() === 'globs,type' && rule.type === 'ESModule' &&
    Array.isArray(rule.globs) && rule.globs.length === 2 && MODULE_RULES[0].globs.every((glob, index) => rule.globs[index] === glob)
}

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
// The Vite plugin writes these even when the app does not use them.
const EMPTY_LISTS = { durable_objects: ['bindings'], queues: ['producers', 'consumers'], logfwdr: ['bindings'], triggers: ['crons'] }
const isMissing = (value) => value === undefined || value === null

/** True only if there is nothing to lose. `vars: { A: [] }` is not empty. */
function isEmpty(key, value) {
  if (isMissing(value) || (Array.isArray(value) && value.length === 0)) return true
  const lists = Object.hasOwn(EMPTY_LISTS, key) ? EMPTY_LISTS[key] : []
  return isObject(value) && Object.entries(value).every(([name, list]) => lists.includes(name) && Array.isArray(list) && list.length === 0)
}

function isPastDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00Z`)
  return date <= new Date() && date.toISOString().startsWith(value)
}
const label = (name) => (/^[A-Za-z0-9_$.-]{1,64}$/.test(name) ? name : '(unnamed)')

/**
 * `kind` is 'source' for the project's own config, or 'built' for the one the
 * Vite plugin writes. Only 'built' decides what is deployed.
 */
export function checkConfig(config, kind) {
  const problems = []
  const refuse = (setting) => problems.push({ code: 'setting_not_supported', setting: label(setting) })
  const built = kind === 'built'
  if (!isObject(config)) {
    refuse('config')
    return { problems, settings: null }
  }
  const settings = { compatibility_flags: [], assets: {}, database: false }

  for (const [key, value] of Object.entries(config)) {
    if (HARMLESS.has(key) || isEmpty(key, value)) continue
    if (key === 'main') {
      if (typeof value === 'string' && value) settings.main = value
      else refuse(key)
    } else if (key === 'compatibility_date') {
      if (isPastDate(value)) settings.compatibility_date = value
      else refuse(key)
    } else if (key === 'compatibility_flags') {
      if (Array.isArray(value) && value.every((flag) => typeof flag === 'string' && /^[a-z0-9_]{1,100}$/.test(flag))) settings.compatibility_flags = value
      else refuse(key)
    } else if (key === 'assets') {
      readAssets(value, settings, refuse)
    } else if (key === 'd1_databases') {
      readDatabases(value, settings, built, refuse)
    } else if (key === 'no_bundle') {
      if (typeof value !== 'boolean') refuse(key)
    } else if (!(key === 'rules' && built && isModuleRules(value))) {
      refuse(key)
    }
  }

  const refused = (setting) => problems.some((p) => p.setting.split('.')[0] === setting)
  if (built) {
    if (!settings.compatibility_date && !refused('compatibility_date')) refuse('compatibility_date')
    if (!settings.assetsDirectory && !refused('assets')) refuse('assets.directory')
    // A bundle the plugin did not finish would be rebuilt by Wrangler.
    if (settings.main && config.no_bundle !== true && !refused('no_bundle')) refuse('no_bundle')
    if (!settings.main && !refused('main')) {
      if (settings.database) refuse('d1_databases')
      if (settings.assets.run_worker_first) refuse('assets.run_worker_first')
      delete settings.assets.binding
    }
  }
  return { problems, settings: problems.length ? null : settings }
}

function readAssets(value, settings, refuse) {
  if (!isObject(value)) return refuse('assets')
  for (const [key, setting] of Object.entries(value)) {
    if (isMissing(setting)) continue
    const valid = {
      directory: () => typeof setting === 'string' && setting !== '',
      binding: () => typeof setting === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(setting) && setting !== 'DB',
      not_found_handling: () => NOT_FOUND.includes(setting),
      html_handling: () => HTML.includes(setting),
      run_worker_first: () => typeof setting === 'boolean' || isRouteList(setting),
    }
    if (!Object.hasOwn(valid, key) || !valid[key]()) refuse(`assets.${key}`)
    else if (key === 'directory') settings.assetsDirectory = setting
    else settings.assets[key] = setting
  }
  return undefined
}

function isRouteList(value) {
  // The same rules as Wrangler 4.169.0, so that a deploy cannot fail on them.
  if (!Array.isArray(value) || value.length > MAX_ROUTES) return false
  if (!value.every((rule) => typeof rule === 'string' && rule.length <= 100 && /^!?\//.test(rule))) return false
  const covered = (rule, index) => value.some((other, at) => at !== index && (other === rule || (other.endsWith('*') && rule.startsWith(other.slice(0, -1)))))
  return value.some((rule) => rule[0] === '/') && !value.some(covered)
}

function readDatabases(value, settings, built, refuse) {
  if (!Array.isArray(value) || value.length !== 1 || !isObject(value[0])) return refuse('d1_databases')
  for (const [key, setting] of Object.entries(value[0])) {
    if (isMissing(setting) || ['database_name', 'database_id', 'preview_database_id'].includes(key)) continue
    if (key === 'binding') continue // Checked below.
    if (key === 'remote' && setting === false) continue
    if (key === 'migrations_table' && setting === 'd1_migrations') continue
    // The plugin rewrites this path, so it is checked in the source config.
    if (key === 'migrations_dir' && (built || ['migrations', './migrations', 'migrations/'].includes(setting))) continue
    refuse(`d1_databases.${key}`)
  }
  if (value[0].binding !== 'DB') refuse('d1_databases.binding')
  settings.database = true
  return undefined
}

/** `run_worker_first` with one exclusion, so that the marker is always served as a file. */
export function excludeMarker(runWorkerFirst, markerPath) {
  if (!runWorkerFirst) return runWorkerFirst
  const rules = runWorkerFirst === true ? ['/*'] : runWorkerFirst
  const covers = (rule) => rule.startsWith('!') && rule.endsWith('*') && `!${markerPath}`.startsWith(rule.slice(0, -1))
  return rules.some(covers) ? rules : [...rules, `!${markerPath}`]
}

/** The only config a deploy uses. It is written next to worker/ and assets/. */
export function deployConfig({ name, accountId, settings, database, markerPath }) {
  const assets = { directory: 'assets', ...settings.assets }
  if (assets.run_worker_first !== undefined) assets.run_worker_first = excludeMarker(assets.run_worker_first, markerPath)
  return {
    name,
    account_id: accountId,
    ...(settings.main ? { main: `worker/${settings.main}`, no_bundle: true, rules: MODULE_RULES } : {}),
    compatibility_date: settings.compatibility_date,
    compatibility_flags: settings.compatibility_flags,
    workers_dev: true,
    preview_urls: false,
    upload_source_maps: false,
    send_metrics: false,
    observability: { enabled: false },
    dependencies_instrumentation: { enabled: false },
    assets,
    ...(database ? { d1_databases: [{ binding: 'DB', database_name: database.name, database_id: database.id }] } : {}),
  }
}
