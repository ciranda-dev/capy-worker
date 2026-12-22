const Corestore = require('corestore')
const b4a = require('b4a')

const purgeCore = Corestore.prototype._purgeCore

// corestore 7.16.1 reopens a core a peer asks for while it is purged: until https://github.com/holepunchto/corestore/pull/193 is released
Corestore.prototype._purgeCore = async function purgeKept(discoveryKey, force) {
  const id = b4a.toString(discoveryKey, 'hex')
  this.cores.purging ??= new Set()
  this.cores.purging.add(id)
  try {
    return await purgeCore.call(this, discoveryKey, force)
  } finally {
    this.cores.purging.delete(id)
  }
}

Corestore.prototype._attachMaybe = async function attachMaybe(muxer, discoveryKey) {
  if (this.opened === false) await this.ready()
  const id = b4a.toString(discoveryKey, 'hex')
  if (!this.cores.opened(id) && !(await this.storage.hasCore(discoveryKey, { ifMigrated: true }))) {
    return
  }
  if (this.closing || this.cores.purging?.has(id)) return
  const core = this._openCore(discoveryKey, { createIfMissing: false })
  if (!core.opened) {
    try {
      await core.ready()
    } catch (err) {
      if (err.code !== 'STORAGE_EMPTY') throw err
      this.cores._gc(core)
      return
    }
  }
  if (this.closing || core.closing) return
  if (!core.replicator.attached(muxer)) core.replicator.attachTo(muxer)
  core.checkIfIdle()
}
