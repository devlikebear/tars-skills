// Proves that a resource is the one TARS made. Cloudflare's immutable ids
// decide. A matching name is never enough.
import { PublishError } from './errors.mjs'

export function requireNotDeleted(state) {
  if (state?.deletion) throw new PublishError('app_deleted')
}

export async function ownedWorker(cloudflare, state) {
  // The API takes an id or a name here, so the returned id is compared too.
  const worker = await cloudflare.worker(state.worker.id)
  if (!worker) throw new PublishError('worker_missing')
  if (worker.id !== state.worker.id || worker.name !== state.name) throw new PublishError('ownership_mismatch')
  return worker
}

/**
 * The Worker that the saved random tag proves this CLI created, when the
 * answer with its id was lost. Also returns any other Worker with the name.
 */
export async function findTaggedWorker(cloudflare, state) {
  const found = await cloudflare.worker(state.name)
  const named = found?.name === state.name ? found : null
  const isOurs = named !== null && Boolean(state.worker) && Array.isArray(named.tags) && named.tags.includes(state.worker.tag)
  return { ours: isOurs ? named : null, other: isOurs ? null : found }
}

export function workerUnknown(state) {
  return new PublishError('worker_result_unknown', { name: state.name })
}

export function requireKnownDatabase(state) {
  if (state?.database?.status === 'creating') throw new PublishError('database_result_unknown', { database_name: state.database.name })
}

export async function ownedDatabase(cloudflare, state) {
  const database = await cloudflare.database(state.database.id)
  if (!database) throw new PublishError('database_missing')
  if (database.uuid !== state.database.id || database.name !== state.database.name) throw new PublishError('ownership_mismatch')
  return database
}
