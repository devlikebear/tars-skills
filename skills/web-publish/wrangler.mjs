// Runs one exact Wrangler version with its own login. It never uses the
// project's Wrangler or the person's own login.
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { PublishError } from './errors.mjs'
import { privateDir, withLock } from './files.mjs'
import { findNpm, npmEnv, run, stopIfCancelled, withTempDir } from './processes.mjs'

export const WRANGLER_VERSION = '4.169.0'
export const SCOPES = ['account:read', 'user:read', 'workers_scripts:write', 'd1:write']

const HERE = path.dirname(fileURLToPath(import.meta.url))
const MINUTE = 60_000
const SIGN_IN_HOST = 'dash.cloudflare.com'

/**
 * The address of a fake API for tests, or null. It must be on loopback. It
 * works only with the fake Wrangler, and the fake Wrangler only with it, so
 * a test can never be half real.
 */
export function testApi() {
  const value = process.env.TARS_PUBLISH_TEST_API
  if (!value) return null
  const url = URL.parse(value)
  if (url?.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password) {
    throw new PublishError('test_api_not_allowed')
  }
  return value.replace(/\/$/, '')
}

const toolDir = (home) => path.join(home, 'tools', `wrangler-${WRANGLER_VERSION}`)

function installedScript(home) {
  const dir = path.join(toolDir(home), 'node_modules', 'wrangler')
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
    const isFake = manifest.tarsPublishFake === true
    if (manifest.version === WRANGLER_VERSION && isFake === (testApi() !== null)) return path.join(dir, 'bin', 'wrangler.js')
  } catch (error) {
    if (error instanceof PublishError) throw error
  }
  return null
}

/** Installs the locked Wrangler if it is missing. Does not touch any account. */
export async function setup(home) {
  privateDir(home)
  return withLock(path.join(home, 'setup'), 'setup_busy', 0, async () => {
    if (installedScript(home)) return { installed: false }
    const tools = privateDir(path.join(home, 'tools'))
    const staging = path.join(tools, `installing-${randomBytes(6).toString('hex')}`)
    try {
      fs.mkdirSync(staging)
      fs.copyFileSync(path.join(HERE, 'wrangler-package.json'), path.join(staging, 'package.json'))
      fs.copyFileSync(path.join(HERE, 'wrangler-package-lock.json'), path.join(staging, 'package-lock.json'))
      const npm = findNpm()
      // The lock has a checksum for every package. Wrangler needs no install scripts.
      const args = [npm.script, 'ci', '--ignore-scripts', '--no-audit', '--no-fund']
      const { ok } = await withTempDir((temp) => run(args, { env: npmEnv(temp, npm), cwd: staging, timeoutMs: 10 * MINUTE }))
      if (!ok) throw new PublishError('setup_failed')
      fs.rmSync(toolDir(home), { recursive: true, force: true })
      fs.renameSync(staging, toolDir(home))
    } finally {
      fs.rmSync(staging, { recursive: true, force: true })
    }
    if (!installedScript(home)) throw new PublishError('setup_failed')
    return { installed: true }
  })
}

/**
 * Wrangler's HOME. Wrangler uses ~/.wrangler when that folder exists, even if
 * XDG_CONFIG_HOME is set, so creating it here fixes where the login is kept.
 */
function loginHome(home) {
  privateDir(home)
  const login = privateDir(path.join(home, 'login'))
  privateDir(path.join(login, '.wrangler'))
  return login
}

const loginFile = (home) => path.join(home, 'login', '.wrangler', 'config', 'default.toml')

export function hasLogin(home) {
  loginHome(home)
  return fs.existsSync(loginFile(home))
}

/**
 * Holds the Wrangler lock while `work` runs. Any Wrangler command can renew
 * the saved login, and Cloudflare may accept each refresh token only once, so
 * only one runs at a time. `work` gets a function that starts Wrangler.
 */
export async function withWrangler(home, work) {
  loginHome(home)
  if (!installedScript(home)) throw new PublishError('wrangler_not_ready')
  return withLock(path.join(home, 'wrangler'), 'login_busy', MINUTE / 2, () => work((args, options) => start(home, args, options)))
}

// In an empty folder, so that it finds no .env file or project config.
function start(home, args, options) {
  const login = loginHome(home)
  const script = installedScript(home)
  if (!script) throw new PublishError('wrangler_not_ready')
  return withTempDir((temp) => {
    const cwd = path.join(temp, 'empty')
    const tmp = path.join(temp, 'tmp')
    fs.mkdirSync(cwd)
    fs.mkdirSync(tmp)
    // This is the whole environment. Wrangler registers a subdomain by itself
    // when a variable such as CLAUDECODE tells it that an agent is running it.
    const env = {
      PATH: [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
      HOME: login,
      TMPDIR: tmp,
      LANG: 'en_US.UTF-8',
      NO_COLOR: '1',
      DO_NOT_TRACK: '1',
      WRANGLER_HIDE_BANNER: 'true',
      WRANGLER_NO_SKILLS_UPDATE_PROMPTS: 'true',
      WRANGLER_SEND_ERROR_REPORTS: 'false',
      WRANGLER_SEND_METRICS: 'false',
      WRANGLER_WRITE_LOGS: 'false',
    }
    return run([script, ...args], { env, cwd, ...options })
  })
}

/**
 * The access token, kept only in memory. Wrangler may renew the saved login
 * here. A cancel waits for that, so that a new refresh token is not lost.
 */
export async function readToken(home) {
  if (!hasLogin(home)) throw new PublishError('not_connected')
  const { ok, stdout } = await withWrangler(home, (wrangler) => wrangler(['auth', 'token', '--json'], { timeoutMs: MINUTE, finishOnCancel: true }))
  stopIfCancelled()
  try {
    const { type, token } = JSON.parse(stdout)
    if (ok && type === 'oauth' && /^[\x21-\x7e]+$/.test(token)) return token
  } catch {
    // Falls through. The output may hold a token, so nothing from it is kept.
  }
  throw new PublishError('login_not_usable')
}

function readSignInCode(text) {
  const match = /please visit:\s+(\S+)\s+and enter the code:\s+(\S+)\s+You have (?:(\d+) minutes?)?(?: and )?(?:(\d+) seconds?)? to approve/.exec(text)
  if (!match) return null
  const url = URL.parse(match[1])
  const expires = Number(match[3] ?? 0) * 60 + Number(match[4] ?? 0)
  const trusted = url?.protocol === 'https:' && url.host === SIGN_IN_HOST && !url.username && !url.password
  return { trusted: trusted && /^[A-Za-z0-9-]{4,32}$/.test(match[2]) && expires > 0, url: match[1], code: match[2], expires_in_seconds: expires }
}

// Wrangler does not write this file in one step, so it can be incomplete.
function hasCompleteLogin(home) {
  try {
    const text = fs.readFileSync(loginFile(home), 'utf8')
    return /^oauth_token = "[^"]+"$/m.test(text) && /^refresh_token = "[^"]+"$/m.test(text)
  } catch {
    return false
  }
}

/**
 * Signs in. Calls `onCode` as soon as Wrangler has shown the address and code.
 * The lock covers every check, so two runs cannot replace or remove each
 * other's login.
 */
export function connect(home, onCode) {
  return withWrangler(home, async (wrangler) => {
    // Even one that seems unusable may only have no network. Replacing it
    // would leave it active at Cloudflare, so the person signs out first.
    if (hasLogin(home)) throw new PublishError('already_connected')
    let shown = null
    let result
    let failure
    try {
      result = await wrangler(['login', '--device', '--browser=false', '--scopes', ...SCOPES], {
        timeoutMs: 6 * MINUTE,
        onOutput: ({ stdout }, stop) => {
          if (shown) return
          shown = readSignInCode(stdout)
          if (!shown) return
          const { trusted, ...code } = shown
          if (trusted) onCode(code)
          else stop()
        },
      })
    } catch (error) {
      failure = error
    }
    if (shown?.trusted === false) {
      // Nobody was shown this address, so nothing it led to can be trusted.
      fs.rmSync(loginFile(home), { force: true })
      throw new PublishError('connect_failed')
    }
    // The person may have approved just before a cancel, a timeout or an
    // error. The saved login says what is true.
    if (hasCompleteLogin(home)) return { connected: true }
    if (failure) throw failure
    const text = result.stdout + result.stderr
    if (text.includes('Consent denied')) throw new PublishError('connect_denied')
    if (result.timedOut || /Device code expired|Device authorization timed out/.test(text)) throw new PublishError('connect_expired')
    throw new PublishError('connect_failed')
  })
}

/** Asks Cloudflare to end the login, then removes it from this computer. */
export function disconnect(home) {
  if (!hasLogin(home)) return { connected: false, revoke_requested: false }
  return withWrangler(home, async (wrangler) => {
    const { ok, stdout } = await wrangler(['logout'], { timeoutMs: MINUTE, finishOnCancel: true })
    if (!hasLogin(home)) return { connected: false, revoke_requested: true }
    // This means that Wrangler found no login it could use in the file, so it
    // could not ask Cloudflare to end it. Any other failure keeps the file.
    if (!ok || !stdout.includes('Not logged in')) throw new PublishError('disconnect_failed')
    fs.rmSync(loginFile(home))
    return { connected: false, revoke_requested: false }
  })
}
