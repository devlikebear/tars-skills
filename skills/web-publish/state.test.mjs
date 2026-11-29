import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { newState, readState } from './state.mjs'

const HEX = 'a'.repeat(32)
// Each has one text field, marked '@@', inside an otherwise valid value.
const TEXT_FIELDS = {
  'worker.tag': [{ worker: { id: null, tag: '@@' } }, `tars-publish-${HEX}`],
  'database.name': [{ database: { id: null, name: '@@', status: 'creating' } }, 'tars-my-app'],
  'migrations.name': [{ migrations: [{ name: '@@', sha256: HEX + HEX, status: 'applied' }] }, '0001_books.sql'],
  'last_publish.marker_path': [{ last_publish: { marker_path: '@@', marker_value: HEX, status: 'deployed' } }, `/tars-publish/${HEX}.txt`],
}

test('text fields in the saved state must be text, not something that turns into it', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-state-'))
  t.after(() => fs.rmSync(dir, { recursive: true }))
  const file = path.join(dir, 'state.json')
  const state = newState({ account: HEX, name: 'my-app', address: 'https://my-app.my-place.workers.dev' })
  // Written as text, so that the test itself never serializes the deep value.
  const read = (change, json) => {
    fs.writeFileSync(file, JSON.stringify({ ...state, ...change }).replace('"@@"', () => json))
    return readState(file)
  }
  for (const [field, [change, good]] of Object.entries(TEXT_FIELDS)) {
    assert.equal(read(change, JSON.stringify(good)).name, 'my-app', field)
    assert.throws(() => read(change, JSON.stringify([good])), { code: 'state_invalid' }, `${field}: in a list`)
    assert.throws(() => read(change, '['.repeat(5000) + '1' + ']'.repeat(5000)), { code: 'state_invalid' }, `${field}: deeply nested`)
  }
})
