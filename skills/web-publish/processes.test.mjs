import assert from 'node:assert/strict'
import test from 'node:test'

import { run } from './processes.mjs'

const script = (code, options = {}) => run(['-e', code], { env: {}, cwd: '/', timeoutMs: 10_000, ...options })
const isGone = async (pid) => {
  for (let i = 0; i < 20; i += 1) {
    try {
      process.kill(pid, 0)
    } catch {
      return true
    }
    await new Promise((done) => setTimeout(done, 100))
  }
  return false
}

test('a step that times out is never a success', async () => {
  const result = await script('process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000)', { timeoutMs: 500 })
  assert.deepEqual([result.ok, result.timedOut], [false, true])
})

test('a process that ignores SIGTERM is killed', async () => {
  const result = await script('process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)', { timeoutMs: 500 })
  assert.equal(result.ok, false)
})

test('what a step leaves running in its group is stopped when it ends', async () => {
  const result = await script('const c = require("node:child_process").spawn("/bin/sleep", ["30"], { stdio: "ignore" }); console.log(c.pid); c.unref()')
  assert.equal(result.ok, true)
  assert.equal(await isGone(Number(result.stdout)), true)
})

test('an escaped process that holds the output open cannot block a result', async () => {
  const started = Date.now()
  const escape = 'require("node:child_process").spawn("/bin/sleep", ["8"], { detached: true, stdio: ["ignore", "inherit", "inherit"] }).unref()'
  assert.equal((await script(escape)).ok, true)
  assert.equal(Date.now() - started < 5000, true)
})
