const Corestore = require('corestore')
const b4a = require('b4a')

// corestore 7.16.1 reopens a core a peer asks for while it is purged, and reads storage being removed
Corestore.prototype._attachMaybe = async function attachMaybe(muxer, discoveryKey) {
  if (this.opened === false) await this.ready()
  const id = b4a.toString(discoveryKey, 'hex')
  if (!this.cores.opened(id) && !(await this.storage.hasCore(discoveryKey, { ifMigrated: true }))) {
    return
  }
  if (this.closing || this.cores.map.get(id)?.closing) return
  const core = this._openCore(discoveryKey, { createIfMissing: false })
  if (!core) return
  if (!core.opened) {
    try {
      await core.ready()
    } catch (err) {
      if (err.code !== 'STORAGE_EMPTY') throw err
      this.cores._gc(core)
      return
    }
  }
  if (!core.replicator.attached(muxer)) core.replicator.attachTo(muxer)
  core.checkIfIdle()
}
