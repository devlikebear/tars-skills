import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (name) => fs.readFileSync(path.join(here, name), 'utf8')
const contract = read('CONTRACT.md')
const sources = fs.readdirSync(here).filter((name) => name.endsWith('.mjs') && !name.endsWith('.test.mjs')).map(read).join('\n')

test('CONTRACT.md lists every error, problem and reason code', () => {
  const codes = [
    ...sources.matchAll(/(?:PublishError|failure|refuse|unsupported)\('([a-z]+_[a-z_]+)'/g),
    ...sources.matchAll(/code: '([a-z_]+)'/g),
    ...sources.matchAll(/(?:'|\? |: )'?([a-z]+(?:_[a-z]+)*_not_allowed)'/g),
    ...sources.matchAll(/withLock\([^\n]*?'([a-z_]+_busy)'/g),
  ].map((match) => match[1]).filter((code) => !['compatibility_date', 'no_bundle', 'd1_databases'].includes(code))
  assert.equal(new Set(codes).size > 50, true)
  for (const code of [...new Set(codes), 'cancelled', 'rate_limited', 'cloudflare_refused', 'worker_missing', 'database_missing']) {
    assert.equal(contract.includes(`\`${code}\``), true, code)
  }
})

test('CONTRACT.md lists every command', () => {
  const commands = [...read('tars-publish.mjs').matchAll(/^ {2}'?([a-z-]+)'?: \[\[/gm)].map((match) => match[1])
  assert.equal(commands.length, 15)
  for (const command of commands) assert.match(contract, new RegExp(`\`${command}( |\`)`), command)
})

test('SKILL.md cannot be started by a user and warns agents off', () => {
  assert.match(read('SKILL.md'), /^---\n[\s\S]*\nuser-invocable: false\n[\s\S]*\n---\n/)
  for (const command of ['connect', 'disconnect', 'subdomain-create', 'publish', 'address-off', 'delete']) assert.match(read('SKILL.md'), new RegExp(`\`${command}\``))
})
