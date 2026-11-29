// A small stand-in for the Cloudflare API. It listens on loopback only, and
// each D1 database is a real in-memory SQLite database.
import { randomBytes, randomUUID } from 'node:crypto'
import http from 'node:http'
import { DatabaseSync } from 'node:sqlite'

export const ACCOUNT = 'a'.repeat(32)

class Refusal extends Error {
  constructor(status, code) {
    super(`refused ${code}`)
    this.status = status
    this.code = code
  }
}

export class FakeCloudflare {
  accounts = [{ id: ACCOUNT, name: "person@example.com's Account" }]
  subdomain = 'my-place'
  takenSubdomains = new Set(['popular'])
  workers = new Map()
  databases = new Map()
  requests = []
  wrangler = []
  deploys = []
  mode = ''
  faults = []
  authorized = true
  token = 'FAKE-ACCESS-TOKEN'
  sql = []
  bodies = []

  async start() {
    this.server = http.createServer((req, res) => this.handle(req, res))
    await new Promise((done) => this.server.listen(0, '127.0.0.1', done))
    this.origin = `http://127.0.0.1:${this.server.address().port}`
    return this
  }

  stop() {
    this.server.closeAllConnections()
    this.server.close()
  }

  /**
   * Breaks the next request that matches, for example 'POST /d1/database$'.
   * kind: 'reject' (a clear 400), 'lost' (it works, but the answer is lost),
   * 'late-reject' (it works, but the answer is a clear 400), 'down' (nothing
   * happens, and the answer is a 500 page), or a function. With 'delayed',
   * the answer is a 500 page and it happens only when `this.land()` is called.
   */
  fail(pattern, kind, skip = 0) {
    this.faults.push({ pattern: new RegExp(`^${pattern}`), kind, skip })
  }

  addWorker(name, extra = {}) {
    const worker = { id: randomBytes(16).toString('hex'), name, tags: [], subdomain: { enabled: false, previews_enabled: false }, ...extra }
    this.workers.set(worker.id, worker)
    return worker
  }

  worker(idOrName) {
    return this.workers.get(idOrName) ?? [...this.workers.values()].find((w) => w.name === idOrName)
  }

  changes() {
    return this.requests.filter((r) => !r.startsWith('GET ') && !r.endsWith('/query'))
  }

  async handle(req, res) {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const text = Buffer.concat(chunks).toString()
    const body = text ? JSON.parse(text) : undefined
    const send = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    const { pathname, searchParams } = new URL(req.url, this.origin)
    if (pathname === '/control/started') {
      this.wrangler.push(body)
      return send(200, { mode: this.mode })
    }
    if (pathname === '/control/deploy') return send(200, { ok: this.deploy(body), token: this.token })

    const key = `${req.method} ${pathname.replace('/client/v4', '').replace(`/accounts/${ACCOUNT}`, '')}`
    this.requests.push(key + (searchParams.has('force') ? '?force' : ''))
    if (body) this.bodies.push([key, body])
    const fault = this.faults.find((f) => f.pattern.test(key) && f.skip-- <= 0)
    if (fault) this.faults.splice(this.faults.indexOf(fault), 1)
    try {
      if (req.headers.authorization !== `Bearer ${this.token}` || !this.authorized) throw new Refusal(403, 10000)
      if (fault?.kind === 'reject') throw new Refusal(400, 9999)
      if (fault?.kind === 'timeout') throw new Refusal(408, 9999)
      if (fault?.kind === 'redirect') {
        res.writeHead(302, { Location: `${this.origin}/client/v4/stolen` })
        return res.end()
      }
      if (fault?.kind === 'down') {
        res.writeHead(500)
        return res.end('<html>person@example.com</html>')
      }
      if (fault?.kind === 'delayed') {
        this.land = () => this.answer(req.method, key.slice(req.method.length + 1), body)
        res.writeHead(500)
        return res.end()
      }
      if (typeof fault?.kind === 'function') await fault.kind()
      const result = this.answer(req.method, key.slice(req.method.length + 1), body, Number(searchParams.get('page')))
      if (fault?.kind === 'lost') return res.destroy()
      if (fault?.kind === 'late-reject') throw new Refusal(400, 9999)
      return send(200, { success: true, errors: [], messages: [], result })
    } catch (error) {
      if (!(error instanceof Refusal)) return send(400, { success: false, errors: [{ code: 7500, message: `${error.message} person@example.com` }], result: null })
      return send(error.status, { success: false, errors: [{ code: error.code, message: 'for person@example.com' }], result: null })
    }
  }

  answer(method, route, body, page) {
    const [, area, kind, id, action] = route.split('/')
    const on = `${method} ${[area, kind].filter(Boolean).join('/')}`
    if (on === 'GET accounts') return this.accounts.slice((page - 1) * 50, page * 50)
    if (on === 'GET workers/subdomain') {
      if (!this.subdomain) throw new Refusal(404, 10007)
      return { subdomain: this.subdomain }
    }
    if (on === 'PUT workers/subdomain') {
      if (this.takenSubdomains.has(body.subdomain)) throw new Refusal(409, 10031)
      this.subdomain = body.subdomain
      return { subdomain: this.subdomain }
    }
    if (on === 'POST workers/workers') {
      if (this.worker(body.name)) throw new Refusal(409, 10040)
      return this.addWorker(body.name, { tags: this.hideTags ? [] : body.tags, subdomain: body.subdomain })
    }
    if (area === 'workers' && kind === 'workers') {
      const worker = this.worker(id)
      if (!worker) throw new Refusal(404, 10007)
      if (method === 'PATCH') Object.assign(worker.subdomain, body.subdomain)
      if (method === 'DELETE') this.workers.delete(worker.id)
      return worker
    }
    if (on === 'POST d1/database' && !id) {
      const database = { uuid: randomUUID(), name: body.name, sqlite: new DatabaseSync(':memory:') }
      this.databases.set(database.uuid, database)
      return { uuid: database.uuid, name: database.name }
    }
    if (area === 'd1' && kind === 'database') {
      const database = this.databases.get(id)
      if (!database) throw new Refusal(404, 7404)
      if (action === 'query') return this.query(database.sqlite, body)
      if (method === 'DELETE') this.databases.delete(id)
      return { uuid: database.uuid, name: database.name }
    }
    throw new Error(`unexpected request: ${method} ${route}`)
  }

  query(sqlite, { sql, params = [] }) {
    this.sql.push(sql)
    if (Buffer.byteLength(sql) > 100_000) throw new Error('statement too long')
    if (/^\s*(SELECT|PRAGMA)\b/i.test(sql)) {
      const results = sqlite.prepare(sql).all(...params).map((row) => Object.fromEntries(
        Object.entries(row).map(([key, value]) => [key, value instanceof Uint8Array ? [...value] : value]),
      ))
      this.lastRows = results
      return [{ success: true, results }]
    }
    sqlite.exec('BEGIN')
    try {
      sqlite.exec(sql)
      sqlite.exec('COMMIT')
    } catch (error) {
      sqlite.exec('ROLLBACK')
      throw error
    }
    return [{ success: true, results: [] }]
  }

  deploy(body) {
    this.requests.push('DEPLOY')
    if (this.mode === 'deploy-down') return false
    if (this.mode === 'deploy-renews') this.token = 'FAKE-ACCESS-TOKEN-2'
    const { config } = body
    const worker = this.worker(config.name) ?? this.addWorker(config.name)
    worker.subdomain = { enabled: config.workers_dev, previews_enabled: this.mode === 'deploy-previews' ? true : config.preview_urls }
    this.deploys.push(body)
    return this.mode !== 'deploy-lost'
  }
}
