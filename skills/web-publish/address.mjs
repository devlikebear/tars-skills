// The rules for names and addresses.
import { PublishError } from './errors.mjs'
import { stopIfCancelled } from './processes.mjs'

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/

/**
 * Cloudflare also allows capital letters, but addresses ignore case. A name
 * shaped like a Worker id is refused because the API takes either one.
 */
export function isAppName(name) {
  return LABEL.test(name) && !/^[0-9a-f]{32}$/.test(name)
}

export function addressOf(name, subdomain) {
  return `https://${name}.${subdomain}.workers.dev`
}

export async function checkName(cloudflare, name) {
  if (!isAppName(name)) return { available: false, reason: 'invalid', address: null }
  const subdomain = await cloudflare.subdomain()
  const taken = (await cloudflare.worker(name)) !== null
  return { available: !taken, reason: taken ? 'taken' : null, address: subdomain && addressOf(name, subdomain) }
}

export async function createSubdomain(cloudflare, name) {
  if (!LABEL.test(name)) throw new PublishError('subdomain_invalid')
  const existing = await cloudflare.subdomain()
  if (existing) throw new PublishError('subdomain_exists', { subdomain: existing })
  stopIfCancelled()
  await cloudflare.createSubdomain(name)
  return { subdomain: name }
}
