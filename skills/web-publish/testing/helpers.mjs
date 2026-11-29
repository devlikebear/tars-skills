import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { removeDir } from '../processes.mjs'
import { WRANGLER_VERSION } from '../wrangler.mjs'
import { ACCOUNT, FakeCloudflare } from './fake-cloudflare.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const ENTRY = path.join(here, '..', 'tars-publish.mjs')
const LEAKS = ['FAKE-ACCESS-TOKEN', 'FAKE-REFRESH-TOKEN', 'PERSONS-OWN-TOKEN', 'person@example.com', 'ENV-SECRET']

export const BOOKS = 'CREATE TABLE books (id INTEGER PRIMARY KEY, title TEXT NOT NULL);\n'

// Writes what the Vite plugin would, plus a copy of the build's environment.
const BUILD = `
import fs from 'node:fs'
const config = JSON.parse(fs.readFileSync('wrangler.jsonc', 'utf8'))
fs.mkdirSync('dist/app', { recursive: true })
fs.mkdirSync('dist/client/assets', { recursive: true })
fs.mkdirSync('.wrangler/deploy', { recursive: true })
fs.writeFileSync('dist/app/index.js', 'export default {}')
fs.writeFileSync('dist/app/index.js.map', '{}')
fs.writeFileSync('dist/client/index.html', '<h1>hi</h1>')
fs.writeFileSync('dist/client/assets/app.js.map', '{}')
fs.writeFileSync('dist/client/.assetsignore', 'wrangler.json\\n.dev.vars\\n')
fs.writeFileSync('dist/client/env.json', JSON.stringify({ env: process.env, cwd: process.cwd(), stale: fs.existsSync('dist/stale.js') }))
fs.writeFileSync('dist/app/wrangler.json', JSON.stringify({ ...config, main: 'index.js', no_bundle: true, vars: {}, assets: { ...config.assets, directory: '../client' } }))
fs.writeFileSync('.wrangler/deploy/config.json', JSON.stringify({ configPath: '../../dist/app/wrangler.json', auxiliaryWorkers: [] }))
console.log('ENV-SECRET would be printed here')
`

export class World {
  static async create(t) {
    const world = new World()
    world.root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tars-publish-test-')))
    world.cf = await new FakeCloudflare().start()
    world.home = path.join(world.root, 'home')
    world.state = path.join(world.root, 'state.json')
    world.tmp = path.join(world.root, 'tmp')
    world.person = path.join(world.root, 'person')
    fs.mkdirSync(world.tmp)
    // The person's own login, which must never be used or changed.
    world.personLogin = path.join(world.person, '.wrangler', 'config', 'default.toml')
    fs.mkdirSync(path.dirname(world.personLogin), { recursive: true })
    fs.writeFileSync(world.personLogin, 'oauth_token = "PERSONS-OWN-TOKEN"\n')
    fs.mkdirSync(world.home, { mode: 0o700 })
    world.installWrangler()
    t.after(() => {
      world.cf.stop()
      assert.equal(fs.readFileSync(world.personLogin, 'utf8'), 'oauth_token = "PERSONS-OWN-TOKEN"\n')
      removeDir(world.root)
    })
    return world
  }

  installWrangler(manifest = {}) {
    const dir = path.join(this.home, 'tools', `wrangler-${WRANGLER_VERSION}`, 'node_modules', 'wrangler')
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'wrangler', version: WRANGLER_VERSION, tarsPublishFake: true, ...manifest }))
    fs.copyFileSync(path.join(here, 'fake-wrangler.js'), path.join(dir, 'bin', 'wrangler.js'))
    fs.writeFileSync(path.join(dir, 'bin', 'fake.json'), JSON.stringify({ control: `${this.cf.origin}/control` }))
  }

  signIn() {
    const file = path.join(this.home, 'login', '.wrangler', 'config', 'default.toml')
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    fs.writeFileSync(file, 'oauth_token = "FAKE-ACCESS-TOKEN"\nrefresh_token = "FAKE-REFRESH-TOKEN"\n')
    return this
  }

  project(files = {}, config = {}) {
    const dir = fs.mkdtempSync(path.join(this.root, 'source-'))
    const all = {
      'package.json': JSON.stringify({ name: 'app', version: '0.0.0', private: true, scripts: { build: 'node build.mjs' } }),
      'package-lock.json': JSON.stringify({ name: 'app', version: '0.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'app', version: '0.0.0' } } }),
      'wrangler.jsonc': JSON.stringify({
        name: 'model-chosen', main: 'worker/index.ts', compatibility_date: '2026-11-19', assets: { binding: 'ASSETS', not_found_handling: 'single-page-application' },
        d1_databases: [{ binding: 'DB', database_name: 'x', database_id: '00000000-0000-0000-0000-000000000000' }], upload_source_maps: true, ...config,
      }),
      'build.mjs': BUILD,
      'migrations/0001_books.sql': BOOKS,
      ...files,
    }
    for (const [name, text] of Object.entries(all)) {
      if (text === null) continue
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
      fs.writeFileSync(path.join(dir, name), text)
    }
    return dir
  }

  start(args, env = {}) {
    const child = spawn(process.execPath, [ENTRY, ...args], {
      stdio: [args.includes('--watch-stdin') ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH, HOME: this.person, TMPDIR: this.tmp, TARS_PUBLISH_TEST_API: `${this.cf.origin}/client/v4`,
        // None of these may reach a child process.
        CLOUDFLARE_API_TOKEN: 'ENV-SECRET', CF_API_TOKEN: 'ENV-SECRET', CLOUDFLARE_ACCOUNT_ID: 'ENV-SECRET', WRANGLER_LOG: 'debug', CLAUDECODE: '1',
        AI_AGENT: 'crush', XDG_CONFIG_HOME: path.join(this.person, 'xdg'), npm_config_userconfig: '/ENV-SECRET', SOME_SECRET: 'ENV-SECRET', NODE_OPTIONS: '--no-warnings',
        ...env,
      },
    })
    const run = { child, lines: [], stderr: '' }
    let stdout = ''
    child.stderr.on('data', (chunk) => (run.stderr += chunk))
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      const parts = stdout.split('\n')
      stdout = parts.pop()
      for (const part of parts) {
        run.lines.push(JSON.parse(part))
        child.emit('line', run.lines.at(-1))
      }
    })
    run.finished = new Promise((done) => child.on('close', (status) => {
      run.status = status
      if (run.unchecked) return done(run)
      assert.equal(stdout, '', 'every line ends with a newline')
      assert.equal(run.stderr, '', 'nothing on stderr')
      const printed = JSON.stringify(run.lines)
      for (const leak of LEAKS) assert.equal(printed.includes(leak), false, `${leak} was printed`)
      assert.equal(run.lines.every((line) => line.protocol === 1), true)
      assert.deepEqual(run.lines.map((line) => line.type === 'result').indexOf(true), run.lines.length - 1, 'one result, at the end')
      run.result = run.lines.at(-1)
      assert.equal(status, run.result.ok ? 0 : 1)
      if (!this.runsTogether) assert.deepEqual(fs.readdirSync(this.tmp).filter((name) => name.startsWith('tars-publish-')), [], 'temporary folders are removed')
      assert.equal(fs.existsSync(`${this.state}.lock`), this.holdsLock === true, 'the lock is removed')
      done(run)
    }))
    return run
  }

  async run(args, env) {
    return (await this.start(args, env).finished).result
  }

  async fails(code, args, env) {
    const result = await this.run(args, env)
    assert.equal(result.ok ? 'ok' : result.error.code, code, JSON.stringify(result))
    return result.error
  }

  /** Kills the CLI without warning when a matching request arrives. */
  async crash(args, pattern, skip = 0) {
    const run = this.start(args)
    run.unchecked = true
    this.cf.fail(pattern, async () => {
      run.child.kill('SIGKILL')
      await once(run.child, 'close')
      throw new Error('never happened')
    }, skip)
    await run.finished
    assert.equal(run.child.signalCode, 'SIGKILL')
    for (const name of fs.readdirSync(this.tmp)) fs.rmSync(path.join(this.tmp, name), { recursive: true })
    return this.readState()
  }

  withHome(command, ...args) {
    return [command, '--home', this.home, ...args]
  }

  publishArgs(source, { name = 'my-app', address = `https://${name}.my-place.workers.dev`, account = ACCOUNT } = {}) {
    return this.withHome('publish', '--source', source, '--state', this.state, '--account', account, '--name', name, '--address', address)
  }

  readState() {
    assert.equal(fs.statSync(this.state).mode & 0o777, 0o600)
    return JSON.parse(fs.readFileSync(this.state, 'utf8'))
  }
}

export { ACCOUNT }
