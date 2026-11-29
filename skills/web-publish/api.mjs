// Cloudflare API calls. The token stays in memory and is only ever sent as a
// header. Nothing from an answer reaches an error except its numbers.
import { PublishError } from './errors.mjs'
import { cancelSignal, stopIfCancelled } from './processes.mjs'
import { readToken, testApi } from './wrangler.mjs'

const REAL_API = 'https://api.cloudflare.com/client/v4'
const TIMEOUT_MS = 60_000
const MAX_ANSWER = 16 * 1024 * 1024

// Seen in Wrangler 4.169.0. Not on the API pages.
const WORKER_MISSING = [10007, 10090]
const SUBDOMAIN_MISSING = [10007]
const SUBDOMAIN_TAKEN = [10031]
const DATABASE_MISSING = [7404]
const AUTHENTICATION = 10000

// Cloudflare's default account name contains the owner's email address.
export function redactEmails(text) {
  return text.replace(/[^\s@"<>()]+@[^\s@"'<>()]+/gu, '[email]')
}

async function readBody(response) {
  const chunks = []
  let size = 0
  for await (const chunk of response.body ?? []) {
    size += chunk.length
    if (size > MAX_ANSWER) throw new PublishError('answer_too_large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** True when Cloudflare clearly said no, so the change did not happen. */
export function isRefused(error) {
  return error instanceof PublishError && error.refused === true
}

function failure(code, details, refused = false) {
  return Object.assign(new PublishError(code, details), { refused })
}

/**
 * Reads stop on a cancel. A change that has been sent does not: its answer is
 * the only proof of what happened. Callers check for a cancel with
 * `stopIfCancelled` before they save that a change is about to start.
 */
export class Cloudflare {
  #home
  #token
  #base

  constructor(home, token, accountId) {
    this.#home = home
    this.#token = token
    this.#base = testApi() ?? REAL_API
    this.account = `/accounts/${accountId}`
  }

  static async connect(home, accountId) {
    return new Cloudflare(home, await readToken(home), accountId)
  }

  async #read(method, path, body) {
    stopIfCancelled()
    try {
      return await this.#send(method, path, body, cancelSignal)
    } catch (error) {
      stopIfCancelled()
      if (error.code !== 'not_authorized') throw error
    }
    // The token may have ended, or been renewed, since it was read.
    this.#token = await readToken(this.#home)
    return this.#send(method, path, body, cancelSignal).finally(stopIfCancelled)
  }

  #change(method, path, body) {
    return this.#send(method, path, body)
  }

  async #send(method, path, body, signal) {
    let response
    let text
    try {
      response = await fetch(this.#base + path, {
        method,
        headers: {
          Authorization: `Bearer ${this.#token}`,
          'User-Agent': 'tars-publish',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error', // A redirect could send the token somewhere else.
        signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), ...(signal ? [signal] : [])]),
      })
      text = await readBody(response)
    } catch (error) {
      throw error instanceof PublishError ? error : new PublishError('network_error')
    }
    const { status } = response
    let answer = null
    try {
      answer = JSON.parse(text)
    } catch {
      if (method === 'DELETE' && response.ok && text === '') return null
    }
    if (response.ok && answer?.success === true) return answer.result
    const codes = Array.isArray(answer?.errors) ? answer.errors.map((e) => e?.code).filter(Number.isInteger).slice(0, 5) : []
    const details = { status, ...(codes.length ? { cloudflare_codes: codes } : {}) }
    const refused = status >= 400 && status < 500 && status !== 408 && answer?.success === false
    if (refused && (status === 401 || status === 403 || codes.includes(AUTHENTICATION))) throw failure('not_authorized', details, true)
    if (refused) throw failure(status === 429 ? 'rate_limited' : 'cloudflare_refused', details, true)
    throw failure('cloudflare_unavailable', details)
  }

  async #find(path, missingCodes) {
    try {
      return await this.#read('GET', path)
    } catch (error) {
      if (hasCode(error, missingCodes)) return null
      throw error
    }
  }

  async accounts() {
    const accounts = []
    for (let page = 1; page <= 20; page += 1) {
      const found = checkAnswer(await this.#read('GET', `/accounts?page=${page}&per_page=50`), Array.isArray)
      for (const { id, name } of found) accounts.push({ id, name: redactEmails(String(name)) })
      if (found.length < 50) break
    }
    return accounts
  }

  /** The account's workers.dev subdomain, or null. */
  async subdomain() {
    const found = await this.#find(`${this.account}/workers/subdomain`, SUBDOMAIN_MISSING)
    if (!found?.subdomain) return null
    return checkAnswer(found.subdomain, (name) => typeof name === 'string' && /^[a-z0-9-]{1,63}$/.test(name))
  }

  async createSubdomain(name) {
    try {
      const { subdomain } = (await this.#change('PUT', `${this.account}/workers/subdomain`, { subdomain: name })) ?? {}
      if (subdomain === name) return
    } catch (error) {
      if (hasCode(error, SUBDOMAIN_TAKEN, null)) throw new PublishError('subdomain_taken')
      if (isRefused(error)) throw error
    }
    throw new PublishError('subdomain_result_unknown')
  }

  /** Looks up a Worker by its immutable id or its name. */
  async worker(idOrName) {
    const found = await this.#find(`${this.account}/workers/workers/${encodeURIComponent(idOrName)}`, WORKER_MISSING)
    return found && checkAnswer(found, isWorker)
  }

  /** Creates an empty Worker with no address. Fails if the name is in use. */
  async createWorker(name, tag) {
    const body = { name, tags: [tag], subdomain: { enabled: false, previews_enabled: false } }
    return checkAnswer(await this.#change('POST', `${this.account}/workers/workers`, body), (worker) => isWorker(worker) && worker.name === name)
  }

  async turnOffAddress(workerId) {
    await this.#change('PATCH', `${this.account}/workers/workers/${workerId}`, { subdomain: { enabled: false, previews_enabled: false } })
  }

  async deleteWorker(workerId) {
    await this.#change('DELETE', `${this.account}/workers/workers/${workerId}`)
  }

  async database(id) {
    const found = await this.#find(`${this.account}/d1/database/${id}`, DATABASE_MISSING)
    return found && checkAnswer(found, isDatabase)
  }

  async createDatabase(name) {
    return checkAnswer(await this.#change('POST', `${this.account}/d1/database`, { name }), isDatabase)
  }

  async deleteDatabase(id) {
    await this.#change('DELETE', `${this.account}/d1/database/${id}`)
  }

  /** Runs one SELECT or PRAGMA that this CLI wrote, and returns its rows. */
  async select(id, sql) {
    return rowsOf(await this.#read('POST', `${this.account}/d1/database/${id}/query`, { sql }))
  }

  /** Runs statements that this CLI wrote or checked, as one batch. */
  async execute(id, statements) {
    rowsOf(await this.#change('POST', `${this.account}/d1/database/${id}/query`, { sql: statements.join(';\n') }))
  }
}

function rowsOf(results) {
  checkAnswer(results, (value) => Array.isArray(value) && value.length > 0 && value.every((r) => r?.success === true && Array.isArray(r.results)))
  return results[0].results
}

function hasCode(error, codes, status = 404) {
  return isRefused(error) && (status === null || error.details.status === status) && (error.details.cloudflare_codes ?? []).some((code) => codes.includes(code))
}

function checkAnswer(value, check) {
  if (!check(value)) throw failure('unexpected_answer', {})
  return value
}

export const isWorkerId = (id) => typeof id === 'string' && /^[0-9a-f]{32}$/.test(id)
export const isDatabaseId = (id) => typeof id === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)
const isWorker = (value) => isWorkerId(value?.id) && typeof value.name === 'string'
const isDatabase = (value) => isDatabaseId(value?.uuid) && typeof value.name === 'string'
