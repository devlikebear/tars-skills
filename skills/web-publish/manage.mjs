// Turns an app's address off, or deletes the app for good. Both use
// Cloudflare's immutable ids, so another resource with the same name is safe.
// Neither uses `wrangler delete`.
import { Cloudflare, isRefused } from './api.mjs'
import { PublishError } from './errors.mjs'
import { findTaggedWorker, ownedDatabase, ownedWorker, requireKnownDatabase, workerUnknown } from './owned.mjs'
import { stopIfCancelled } from './processes.mjs'
import { withState } from './state.mjs'

const isLeft = (status) => status === 'pending' || status === 'deleting'

/** Turns off workers.dev and Version URLs. Keeps the Worker and its data. */
export function turnAddressOff({ home, state: stateFile }) {
  return withState(stateFile, async (state, save) => {
    // Still allowed if a deletion could not remove the Worker.
    if (state?.deletion && !isLeft(state.deletion.worker)) throw new PublishError('app_deleted')
    if (!state?.worker?.id) throw new PublishError('not_published')
    const cloudflare = await Cloudflare.connect(home, state.account)
    await ownedWorker(cloudflare, state)
    stopIfCancelled()
    const before = state.address_enabled
    state.address_enabled = null
    save(state)
    try {
      await cloudflare.turnOffAddress(state.worker.id)
    } catch (error) {
      if (!isRefused(error)) throw new PublishError('address_off_unconfirmed')
      state.address_enabled = before
      save(state)
      throw error
    }
    let subdomain
    try {
      ;({ subdomain } = await ownedWorker(cloudflare, state))
    } catch (error) {
      if (error.code === 'cancelled') throw error
    }
    if (subdomain?.enabled !== false || subdomain.previews_enabled !== false) throw new PublishError('address_off_unconfirmed')
    state.address_enabled = false
    save(state)
    return { address_enabled: false, version_urls_enabled: false, state }
  })
}

/** Deletes the Worker and database that the state proves are TARS's. Can be rerun. */
export function deleteApp({ home, state: stateFile, 'confirm-name': confirmed }) {
  return withState(stateFile, async (state, save) => {
    if (!state) throw new PublishError('not_published')
    if (confirmed !== state.name) throw new PublishError('name_not_confirmed')
    requireKnownDatabase(state)
    const report = () => ({ worker: state.deletion.worker, database: state.deletion.database })
    const done = () => ({ ...report(), state })
    if (state.deletion && !Object.values(state.deletion).some(isLeft)) return done()

    const cloudflare = await Cloudflare.connect(home, state.account)
    if (!state.deletion) {
      if (state.worker && !state.worker.id) {
        // The first publish stopped before it learned the Worker's id. Only
        // its tag can prove which one it is, and a create could still arrive.
        const { ours } = await findTaggedWorker(cloudflare, state)
        if (!ours) throw workerUnknown(state)
        state.worker.id = ours.id
        save(state)
      }
      if (state.worker) await ownedWorker(cloudflare, state)
      if (state.database) await ownedDatabase(cloudflare, state)
      state.deletion = { worker: state.worker ? 'pending' : 'none', database: state.database ? 'pending' : 'none' }
      save(state)
    }

    const set = (kind, status) => {
      state.deletion[kind] = status
      if (kind === 'worker' && !isLeft(status)) state.address_enabled = false
      save(state)
    }
    const proveAllLeft = async () => {
      for (const [kind, prove] of [['worker', ownedWorker], ['database', ownedDatabase]]) {
        const status = state.deletion[kind]
        if (!isLeft(status)) continue
        try {
          await prove(cloudflare, state)
        } catch (error) {
          if (error.code !== `${kind}_missing`) throw error
          // Both were proved when this deletion started. Since then, it was
          // deleted by an earlier try here, or removed by someone else.
          set(kind, status === 'deleting' ? 'deleted' : 'missing')
        }
      }
    }
    const remove = async (kind, destroy) => {
      // Everything that is left must be proved before anything is deleted.
      await proveAllLeft()
      const before = state.deletion[kind]
      if (!isLeft(before)) return
      stopIfCancelled()
      set(kind, 'deleting')
      try {
        await destroy()
      } catch (error) {
        if (isRefused(error)) set(kind, before)
        throw new PublishError('delete_incomplete', { ...error.details, ...report() })
      }
      set(kind, 'deleted')
    }
    await remove('worker', () => cloudflare.deleteWorker(state.worker.id))
    await remove('database', () => cloudflare.deleteDatabase(state.database.id))
    return done()
  })
}
