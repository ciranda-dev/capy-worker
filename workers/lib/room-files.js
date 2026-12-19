const b4a = require('b4a')
const Dispatch = require('../../spec/dispatch')
const { record, nextAt } = require('./checks')
const roomfiles = require('./roomfiles')
const { noop, latest } = require('./room-view')

module.exports = class RoomFiles {
  constructor(room) {
    this.room = room
  }

  _addFileRoutes() {
    this.room.router.add('@capy/set-room-file', (data, context) => {
      return roomfiles.applyFile(data, context, this.room.hex)
    })
  }

  // Each change gets a time after the one it follows, whatever this device's clock says
  async setFiles(changes) {
    if (this.room.secure) throw new Error('A secure room keeps no files')
    const records = []
    const keys = []
    let at = Date.now()
    const made = new Map()
    for (const change of changes) {
      // After this batch's last record of the item too, so two versions never share a time
      const current =
        made.get(change.id) ||
        (change.op === 'version'
          ? (await this.getFileVersions(change.id)).reduce(latest, null)
          : await this.room.base.view.get('@capy/file-items', { id: change.id }))
      at = nextAt(current, at)
      const record = this.room.meetings._sign(roomfiles.changeOf({ ...change, at }), 'roomFile')
      made.set(change.id, record)
      records.push(Dispatch.encode('@capy/set-room-file', record))
      if (change.secret) {
        const id = roomfiles.fileKeyId(record)
        await this.room.keys.set(id, change.secret)
        keys.push({ id, secret: change.secret })
      }
    }
    if (records.length > 0) await this.room._append(records)
    if (keys.length > 0) this.room.emit('keys', keys)
  }

  async getFileItems() {
    return await this.room.base.view.find('@capy/file-items', {}).toArray()
  }

  async getFileItem(id) {
    return await this.room.base.view.get('@capy/file-items', { id })
  }

  async getFileVersions(id = null) {
    const query = id === null ? {} : { gte: { id }, lte: { id } }
    return await this.room.base.view.find('@capy/file-versions', query).toArray()
  }

  async _fileDrives() {
    const keys = new Map()
    for (const version of await this.getFileVersions()) {
      keys.set(b4a.toString(version.drive, 'hex'), version.drive)
    }
    return [...keys.values()]
  }

  // A file removed from Files only leaves the tree: no device acts on someone else's record
  _sweepFiles() {
    this.room._sweeping = this.room._sweeping.then(() => this._sweepNow()).catch(noop)
    return this.room._sweeping
  }

  async _sweepNow() {
    if (this.room.closing || !this.room.drives) return
    // A core only on disk would be served by the store to any connection, so each is gated
    const added = await this.room.base.view.get('@capy/counters', { name: roomfiles.VERSIONS })
    const known = added ? added.count : 0
    if (known !== this.room._gated) {
      this.room._gated = known
      await this.room.drives.coresOf(await this._fileDrives())
    }
  }
}
