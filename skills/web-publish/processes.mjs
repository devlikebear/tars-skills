// Runs child processes. Each one gets its own process group, so that a
// timeout, a cancel or a normal end also stops whatever it started.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { PublishError } from './errors.mjs'

const MAX_OUTPUT = 256 * 1024
const KILL_AFTER_MS = 3000
const CLOSE_AFTER_MS = 1000

const cancelled = new AbortController()
export const cancelSignal = cancelled.signal
cancelSignal.addEventListener('abort', () => {}) // keeps Node's listener warning away

export function cancel() {
  cancelled.abort()
}

export function cancelOnSignals() {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, cancel)
}

export function stopIfCancelled() {
  if (cancelSignal.aborted) throw new PublishError('cancelled')
}

/**
 * Resolves with whether it worked and its output, which must never be printed.
 * With `finishOnCancel`, a cancel lets it finish.
 */
export function run(args, { env, cwd, timeoutMs, onOutput, finishOnCancel = false }) {
  if (!finishOnCancel) stopIfCancelled()
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const killGroup = (signal) => {
      try {
        if (child.pid) process.kill(-child.pid, signal)
      } catch {
        // The group has already ended.
      }
    }
    let timedOut = false
    let killTimer
    const stop = () => {
      killGroup('SIGTERM')
      killTimer ??= setTimeout(() => killGroup('SIGKILL'), KILL_AFTER_MS)
    }
    const timer = setTimeout(() => {
      timedOut = true
      stop()
    }, timeoutMs)
    if (!finishOnCancel) cancelSignal.addEventListener('abort', stop, { once: true })

    const output = { stdout: '', stderr: '' }
    for (const name of ['stdout', 'stderr']) {
      child[name].setEncoding('utf8')
      child[name].on('data', (chunk) => {
        output[name] = (output[name] + chunk).slice(-MAX_OUTPUT)
        onOutput?.(output, stop)
      })
    }
    let closeTimer
    const finish = () => {
      clearTimeout(closeTimer)
      clearTimeout(timer)
      clearTimeout(killTimer)
      cancelSignal.removeEventListener('abort', stop)
    }
    child.on('error', () => {
      finish()
      reject(new PublishError('internal_error'))
    })
    child.on('exit', () => {
      // Anything left in the group could still change files. A process that
      // left the group can hold the pipes open, so they are closed soon after.
      killGroup('SIGKILL')
      closeTimer = setTimeout(() => {
        child.stdout.destroy()
        child.stderr.destroy()
      }, CLOSE_AFTER_MS)
    })
    child.on('close', (status) => {
      finish()
      if (cancelSignal.aborted && !finishOnCancel) reject(new PublishError('cancelled'))
      else resolve({ ok: status === 0 && !timedOut, timedOut, ...output })
    })
  })
}

/**
 * Removes a folder, even if a build took away its own permissions. What cannot
 * be removed stays, so that cleanup never replaces a real result.
 */
export function removeDir(dir) {
  const allow = (folder) => {
    // A build could have put a link here, and chmod would follow it.
    if (!fs.lstatSync(folder).isDirectory()) throw new Error('not a folder')
    fs.chmodSync(folder, 0o700)
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) if (entry.isDirectory()) allow(path.join(folder, entry.name))
  }
  for (const prepare of [() => {}, allow]) {
    try {
      prepare(dir)
      return fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // Tried again with the permissions restored.
    }
  }
  return undefined
}

/** Runs `work` with a new private temporary folder, and then removes it. */
export async function withTempDir(work) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tars-publish-')))
  try {
    return await work(dir)
  } finally {
    removeDir(dir)
  }
}

// Version managers can put a shell script or a program called npm in PATH.
function isNodeScript(file) {
  const fd = fs.openSync(file, 'r')
  try {
    const start = Buffer.alloc(128)
    return /^#!.*\bnode\b/.test(start.toString('latin1', 0, fs.readSync(fd, start)))
  } finally {
    fs.closeSync(fd)
  }
}

/** npm's own script, so that it runs with this same Node. */
export function findNpm() {
  const beside = path.dirname(process.execPath)
  const names = [...(process.env.PATH ?? '').split(path.delimiter).filter(path.isAbsolute), beside].map((dir) => path.join(dir, 'npm'))
  for (const name of [...names, path.join(beside, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')]) {
    try {
      const script = fs.realpathSync(name)
      if (fs.statSync(script).isFile() && isNodeScript(script)) return { script, bin: path.dirname(name) }
    } catch {
      // Missing or unreadable.
    }
  }
  throw new PublishError('npm_not_found')
}

/** The whole environment for npm. `dir` is a private folder for its files. */
export function npmEnv(dir, npm) {
  const home = path.join(dir, 'home')
  const tmp = path.join(dir, 'tmp')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(tmp, { recursive: true })
  return {
    PATH: [path.dirname(process.execPath), npm.bin, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(path.delimiter),
    HOME: home,
    TMPDIR: tmp,
    LANG: 'en_US.UTF-8',
    CI: 'true',
    NO_COLOR: '1',
    DO_NOT_TRACK: '1',
    WRANGLER_SEND_METRICS: 'false',
    WRANGLER_WRITE_LOGS: 'false',
    // The person's own npm settings can hold registry tokens.
    npm_config_userconfig: path.join(home, '.npmrc'),
    npm_config_globalconfig: path.join(home, 'global-npmrc'),
    npm_config_cache: path.join(dir, 'npm-cache'),
    npm_config_update_notifier: 'false',
  }
}
