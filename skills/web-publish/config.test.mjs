import assert from 'node:assert/strict'
import test from 'node:test'

import { checkConfig, deployConfig, excludeMarker, parseJsonc } from './config.mjs'

// What the Vite plugin 1.70.2 writes for a React + Hono + D1 app.
const built = (extra = {}) => ({
  configPath: '/somewhere/wrangler.jsonc', userConfigPath: '/somewhere/wrangler.jsonc', topLevelName: 'app', definedEnvironments: [],
  compatibility_date: '2026-11-19', compatibility_flags: ['nodejs_compat'], jsx_factory: 'React.createElement', jsx_fragment: 'React.Fragment',
  rules: [{ type: 'ESModule', globs: ['**/*.js', '**/*.mjs'] }], name: 'app', main: 'index.js', triggers: {},
  assets: { binding: 'ASSETS', not_found_handling: 'single-page-application', directory: '../client' },
  vars: {}, durable_objects: { bindings: [] }, queues: { producers: [], consumers: [] }, kv_namespaces: [], k2: [], logfwdr: { bindings: [] },
  d1_databases: [{ binding: 'DB', database_name: 'x', database_id: '00000000-0000-0000-0000-000000000000', migrations_dir: '../../migrations' }],
  upload_source_maps: true, observability: { enabled: true }, python_modules: { exclude: ['**/*.pyc'] },
  dev: { ip: 'localhost', local_protocol: 'http' }, no_bundle: true, ...extra,
})

const problems = (config, kind = 'built') => checkConfig(config, kind).problems.map((p) => p.setting)

test('reads comments and trailing commas without touching strings', () => {
  assert.deepEqual(parseJsonc('/* a */ { "x": "// no, } /* */", // b\n "y": [1, 2,], }'), { x: '// no, } /* */', y: [1, 2] })
  const started = Date.now()
  parseJsonc(`{"dev":[${'[1,],'.repeat(100_000)}1]}`)
  assert.equal(Date.now() - started < 2000, true)
  for (const text of ['{ "a": 1 /* open', '{,}', '[1,,]', '', '{"a":1} x']) assert.throws(() => parseJsonc(text))
})

test('accepts the config the real Vite plugin writes', () => {
  const result = checkConfig(built(), 'built')
  assert.deepEqual(result.problems, [])
  assert.deepEqual(result.settings, {
    main: 'index.js', compatibility_date: '2026-11-19', compatibility_flags: ['nodejs_compat'],
    assets: { binding: 'ASSETS', not_found_handling: 'single-page-application' }, assetsDirectory: '../client', database: true,
  })
})

test('refuses secrets, variables, routes, schedules and anything unknown', () => {
  for (const [key, value] of Object.entries({
    vars: { API_KEY: 'hunter2' }, secrets: { required: ['A'] }, secrets_store_secrets: [{ binding: 'S' }], routes: ['example.com/*'], route: 'example.com/*',
    triggers: { crons: ['* * * * *'] }, kv_namespaces: [{ binding: 'KV' }], r2_buckets: [{ binding: 'R' }], services: [{ binding: 'S', service: 's' }],
    durable_objects: { bindings: [{ name: 'D' }] }, ai: { binding: 'AI' }, queues: { producers: [{ queue: 'q' }], consumers: [] }, env: { production: { vars: {} , name: 'x' } },
    define: { A: '1' }, alias: { a: 'b' }, build: { command: 'x' }, placement: { mode: 'smart' }, limits: { cpu_ms: 5 }, account_id: 'abc', unsafe: { metadata: { a: 1 } },
    tail_consumers: [{ service: 's' }], something_new: true, zero: 0, empty: '', nested: { a: [] }, logpush: true, definedEnvironments: ['production'], base_dir: 'x',
  })) {
    assert.deepEqual(problems(built({ [key]: value })), [key], key)
    assert.deepEqual(problems({ main: 'worker/index.ts', [key]: value }, 'source'), [key], key)
  }
})

test('never repeats a value, and hides a strange setting name', () => {
  const result = checkConfig(built({ vars: { API_KEY: 'hunter2' }, 'a b\n<secret>': 1 }), 'built')
  assert.equal(JSON.stringify(result).includes('hunter2'), false)
  assert.deepEqual(result.problems.map((p) => p.setting), ['vars', '(unnamed)'])
})

test('allows only one local D1 binding named DB', () => {
  const db = (extra) => ({ d1_databases: [{ binding: 'DB', ...extra }] })
  assert.deepEqual(problems(db({ remote: false, migrations_dir: './migrations' }), 'source'), [])
  for (const config of [
    db({ remote: true }), db({ binding: 'OTHER' }), db({ migrations_dir: 'sql' }), db({ migrations_table: 'mine' }), db({ migrations_pattern: 'migrations/*/x.sql' }), db({ new_thing: 1 }),
    { d1_databases: [{ binding: 'DB' }, { binding: 'DB2' }] }, { d1_databases: { binding: 'DB' } }, { d1_databases: ['DB'] },
  ]) assert.equal(checkConfig(config, 'source').problems.every((p) => p.setting.startsWith('d1_databases')), true)
  for (const config of [db({ remote: true }), db({ binding: 'OTHER' })]) assert.equal(checkConfig(config, 'source').problems.length, 1)
})

test('checks asset settings, flags, dates and build shape', () => {
  const assets = (extra) => built({ assets: { directory: '../client', ...extra } })
  assert.deepEqual(problems(assets({ run_worker_first: ['/api/*', '!/api/docs/*'] })), [])
  for (const [index, extra] of [
    { binding: 'DB' }, { binding: 'a-b' }, { not_found_handling: 'other' }, { html_handling: 'x' }, { run_worker_first: 'yes' }, { run_worker_first: [] },
    { run_worker_first: ['api'] }, { run_worker_first: ['!/a'] }, { run_worker_first: Array.from({ length: 100 }, (_, i) => `/${i}`) }, { extra: 1 },
  ].entries()) assert.equal(problems(assets(extra)).length, 1, `assets case ${index}`)
  for (const [index, extra] of [
    { assets: undefined }, { assets: { binding: 'ASSETS' } }, { compatibility_date: undefined }, { compatibility_date: '2026-1-1' }, { compatibility_flags: 'x' },
    { compatibility_flags: ['a b'] }, { no_bundle: false }, { rules: [{ type: 'Text', globs: ['**/*.txt'] }] }, { rules: JSON.parse('['.repeat(5000) + '1' + ']'.repeat(5000)) }, { main: 5 },
  // Not labelled with the value: one is too deep for JSON.stringify.
  ].entries()) assert.equal(problems(built(extra)).length, 1, `build case ${index}`)
})

test('an assets-only app cannot have Worker settings', () => {
  assert.deepEqual(problems({ compatibility_date: '2026-11-19', assets: { directory: '.' } }), [])
  assert.deepEqual(problems(built({ main: undefined, assets: { directory: '.' } })), ['d1_databases'])
  assert.deepEqual(problems(built({ main: undefined, d1_databases: [], assets: { directory: '.', run_worker_first: true } })), ['assets.run_worker_first'])
})

test('a top level that is not an object is refused', () => {
  for (const value of [null, [], 'x', 1]) assert.equal(checkConfig(value, 'built').problems.length, 1)
})

test('the marker is never routed to the Worker', () => {
  const marker = '/tars-publish/abc.txt'
  assert.equal(excludeMarker(undefined, marker), undefined)
  assert.equal(excludeMarker(false, marker), false)
  assert.deepEqual(excludeMarker(true, marker), ['/*', `!${marker}`])
  assert.deepEqual(excludeMarker(['/*', '!/x'], marker), ['/*', '!/x', `!${marker}`])
  // Wrangler refuses a rule that another rule already covers.
  assert.deepEqual(excludeMarker(['/api/*', '!/tars-*'], marker), ['/api/*', '!/tars-*'])
})

test('the deploy config holds the allowlist and nothing else', () => {
  const { settings } = checkConfig(built({ assets: { directory: '../client', binding: 'ASSETS', run_worker_first: true } }), 'built')
  const config = deployConfig({ name: 'my-app', accountId: 'a'.repeat(32), settings, database: { id: 'uuid', name: 'tars-my-app' }, markerPath: '/tars-publish/abc.txt' })
  assert.deepEqual(config, {
    name: 'my-app', account_id: 'a'.repeat(32), main: 'worker/index.js', no_bundle: true, rules: [{ type: 'ESModule', globs: ['**/*.js', '**/*.mjs'] }],
    compatibility_date: '2026-11-19', compatibility_flags: ['nodejs_compat'], workers_dev: true, preview_urls: false, upload_source_maps: false,
    send_metrics: false, observability: { enabled: false }, dependencies_instrumentation: { enabled: false },
    assets: { directory: 'assets', binding: 'ASSETS', run_worker_first: ['/*', '!/tars-publish/abc.txt'] },
    d1_databases: [{ binding: 'DB', database_name: 'tars-my-app', database_id: 'uuid' }],
  })
  const plain = deployConfig({ name: 'a', accountId: 'b', settings: { compatibility_date: '2026-11-19', compatibility_flags: [], assets: {}, database: false }, database: null, markerPath: '/m' })
  assert.equal('main' in plain || 'd1_databases' in plain || 'no_bundle' in plain, false)
})

test('only a truly empty value is ignored', () => {
  for (const vars of [{ A: [] }, { A: {} }, { A: null }, JSON.parse('{"a":'.repeat(5000) + '1' + '}'.repeat(5000))]) assert.deepEqual(problems(built({ vars })), ['vars'])
  assert.deepEqual(problems({ main: 'x.ts', env: { production: {} } }, 'source'), ['env'])
  assert.deepEqual(problems(built({ queues: { producers: [], consumers: [], other: [] } })), ['queues'])
  assert.deepEqual(problems(built({ triggers: { crons: [] }, queues: null, env: {} })), [])
  for (const binding of [null, {}, undefined]) assert.deepEqual(problems({ d1_databases: [{ binding }] }, 'source'), ['d1_databases.binding'])
})

test('dates and routes that a deploy would refuse are found first', () => {
  for (const compatibility_date of ['2026-99-99', '2026-02-30', '2999-01-01']) assert.deepEqual(problems(built({ compatibility_date })), ['compatibility_date'])
  for (const rules of [['/a', '/a'], ['/*', '/api/*'], ['/x', '!/a/*', '!/a/b']]) {
    assert.deepEqual(problems(built({ assets: { directory: 'x', run_worker_first: rules } })), ['assets.run_worker_first'])
  }
})
