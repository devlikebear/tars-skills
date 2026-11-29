// File helpers: a private folder, an atomic write and a lock.
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { PublishError } from './errors.mjs'
import { stopIfCancelled } from './processes.mjs'

/** Creates a folder only its owner can open, or checks that it is one. */
export function privateDir(dir) {
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = fs.lstatSync(dir)
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) throw new PublishError('home_not_private')
  return dir
}

/** Replaces `file` in one step, readable only by its owner. */
export function writeAtomic(file, text) {
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`
  try {
    const fd = fs.openSync(temp, 'wx', 0o600)
    try {
      fs.writeFileSync(fd, text)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(temp, file)
  } catch (error) {
    fs.rmSync(temp, { force: true })
    throw error
  }
  // Keeps the rename itself through a power cut.
  const dir = fs.openSync(path.dirname(file), 'r')
  try {
    fs.fsyncSync(dir)
  } finally {
    fs.closeSync(dir)
  }
}

/** When a process started, or '' if there is no such process or no answer. */
function startTime(pid) {
  try {
    return execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { env: { LC_ALL: 'C', TZ: 'UTC' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim()
  } catch {
    return ''
  }
}

// A process number can be used again, so the start time must match as well.
// Anything unclear counts as running.
function isRunning({ pid, started }) {
  try {
    process.kill(pid, 0)
  } catch (error) {
    if (error.code === 'ESRCH') return false
  }
  const gap = Math.abs(Date.parse(startTime(pid)) - Date.parse(started))
  return !(gap > 5000) // Linux can be off by a second or so.
}

function readOwner(lock) {
  try {
    const owner = JSON.parse(fs.readFileSync(lock, 'utf8'))
    return Number.isInteger(owner?.pid) && owner.pid > 0 && typeof owner.started === 'string' ? owner : null
  } catch (error) {
    if (error.code === 'ENOENT') throw error
    return null
  }
}

/**
 * Runs `work` while holding `<file>.lock`. A lock left by a process that has
 * ended is replaced. Two processes that replace it at the same moment could
 * both continue, so the caller should still run one command at a time.
 */
export async function withLock(file, busyCode, waitMs, work) {
  const lock = `${file}.lock`
  // Linking a finished file means that a lock is never empty or half-written.
  const mine = `${lock}.${randomBytes(6).toString('hex')}.tmp`
  const giveUp = Date.now() + waitMs
  try {
    fs.writeFileSync(mine, JSON.stringify({ pid: process.pid, started: startTime(process.pid) }), { flag: 'wx', mode: 0o600 })
    for (;;) {
      stopIfCancelled()
      try {
        fs.linkSync(mine, lock)
        break
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
      try {
        const owner = readOwner(lock)
        if (owner && !isRunning(owner)) {
          fs.rmSync(lock, { force: true })
          continue
        }
      } catch (error) {
        if (error.code === 'ENOENT') continue
        throw error
      }
      if (Date.now() >= giveUp) throw new PublishError(busyCode)
      await sleep(200)
    }
  } finally {
    fs.rmSync(mine, { force: true })
  }
  try {
    return await work()
  } finally {
    fs.rmSync(lock, { force: true })
  }
}
