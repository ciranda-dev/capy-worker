const { performance } = require('perf_hooks')
const ReadyResource = require('ready-resource')
const RoomMembers = require('./room-members')
const RoomMessages = require('./room-messages')
const RoomEdits = require('./room-edits')
const RoomKeys = require('./room-keys')
const RoomMedia = require('./room-media')
const RoomSpace = require('./room-space')
const RoomFiles = require('./room-files')
const RoomPeople = require('./room-people')
const RoomInfo = require('./room-info')
const RoomCalls = require('./room-calls')
const RoomComments = require('./room-comments')
const RoomMeetings = require('./room-meetings')
const RoomVotes = require('./room-votes')
const RoomGuard = require('./room-guard')
const logged = require('./logged')
const Autobase = require('autobase')
const { Base, fetchLost } = require('./lost')
const refuse = require('./refuse')
const HyperDB = require('hyperdb')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const BlindPairing = require('blind-pairing')
const Hyperblobs = require('hyperblobs')
const { Uploads } = require('./files')
const Db = require('../../spec/db')
const Dispatch = require('../../spec/dispatch')
const { signable } = require('./identity')
const { signedIn } = require('./lineage')
const { KeyStore } = require('./shred')
const { KeyBox, PreKeys } = require('./keybox')
const { MAX_OP, record } = require('./checks')
const { blindKey, settingsView } = require('./secure')
const { isProfileRecord } = require('./trust')
const { Cleared } = require('./cleared')
const { Refusals } = require('./refusals')
const roomfiles = require('./roomfiles')
const { Drives, directOnly } = require('./drives')
const { lookAgain } = require('./discovery')
const { LightWriters } = require('./lightwriters')
const { Paces } = require('./room-paces')
const { bannedIn, noop } = require('./room-view')
const { settles } = require('./account-store')

const SIGNERS = 4096
const GUARD_TICK = 10 * 1000
const WAIT_TO_WRITE = 5000
const NOT_IN = 'Waiting for a member to let this device in'
const CANCELLED = 'The join was cancelled'
const REMOVED = 'The room’s owner removed you from this room'

class Room extends ReadyResource {
  constructor(
    store,
    swarm,
    {
      name = null,
      info = null,
      invite = null,
      identity = null,
      net = null,
      settings = null,
      encryptionKey = null,
      lobby = null,
      keys = null,
      cleared = null,
      hidden = null,
      dismissed = null,
      refusals = null,
      prekeys = undefined,
      known = noop,
      big = null,
      filesLink = null,
      elsewhere = () => false,
      onfreed = noop,
      signers = SIGNERS,
      wakeup = null,
      admits = noop
    } = {}
  ) {
    super()
    this.members = new RoomMembers(this)
    this.messages = new RoomMessages(this)
    this.edits = new RoomEdits(this)
    this.messageKeys = new RoomKeys(this)
    this.clips = new RoomMedia(this)
    this.space = new RoomSpace(this)
    this.files = new RoomFiles(this)
    this.people = new RoomPeople(this)
    this.details = new RoomInfo(this)
    this.calls = new RoomCalls(this)
    this.comments = new RoomComments(this)
    this.meetings = new RoomMeetings(this)
    this.votes = new RoomVotes(this)
    this.guard = new RoomGuard(this)
    this.store = store
    this.onfreed = onfreed
    this.admits = admits
    this.big = big
    this.swarm = swarm
    this.net = net
    this._create = settings
    this._key = encryptionKey
    this.settings = null
    this._lobby = lobby
    this.identity = identity
    this.name = name
    this.info = info
    this.invite = invite
    this.pairing = new BlindPairing(swarm)
    this.member = null
    this.base = null
    this.blobs = null
    this.blobCores = new Map()
    this.sealed = new Set()
    this._clips = new Map()
    this.uploads = null
    this._closed = new Promise((resolve, reject) => {
      this._abort = reject
    })
    this._closed.catch(noop)
    this._called = new Promise((resolve, reject) => {
      this._callOff = reject
    })
    this._called.catch(noop)
    this._known = known
    this.leftover = []
    this._asking = null
    this.waitToWrite = WAIT_TO_WRITE
    this._stopLooking = noop
    this._topic = null
    this.awaitingWriter = false
    this.keys = keys || new KeyStore()
    this.cleared = cleared || new Cleared()
    this.on('deleted', (ids) => this.cleared.delete(ids).catch(noop))
    this.hidden = hidden || new Cleared()
    this.on('deleted', (ids) => this.hidden.delete(ids).catch(noop))
    this.dismissed = dismissed || new Cleared()
    this._reportsOpened = new Map()
    this.refusals = refusals || new Refusals()
    this.prekeys = net !== null ? null : prekeys === undefined ? new PreKeys() : prekeys
    this.keybox = null
    this._signers = new Map()
    this.signersKept = signers
    this.media = new Map()
    this.drives = null
    this._filesLink = filesLink
    this._elsewhere = elsewhere
    this._gated = 0
    this._sweeping = Promise.resolve()
    this._drafts = new Map()
    this._missing = new Set()
    this._early = new Map()
    this._opened = new Map()
    this._dead = new Set()
    this._seen = { deleted: -1, sealed: -1, hidden: -1, edited: -1 }
    this._hiddenSeen = new Set()
    this._catching = Promise.resolve()
    this.refusedHere = new Set()
    this.asked = new Set()
    this.fetches = new Map()
    this.serves = () => true
    this._guardTimer = null
    this._seenWriters = new Map()
    this._floodLimits = {}
    this.judged = null
    this.lightWriters = null
    this._wakeupProtocol = wakeup
    this.floods = new Map()
    this.router = new Dispatch.Router()
    this.members._addMemberRoutes()
    this.messages._addMessageRoutes()
    this.edits._addEditRoutes()
    this.router.add('@capy/set-profile', Room.applyProfile)
    this.people._addPeopleRoutes()
    this.clips._addMediaRoutes()
    this.calls._addCallRoutes()
    this.comments._addCommentRoutes()
    this.meetings._addMeetingRoutes()
    this.details._addInfoRoutes()
    this.files._addFileRoutes()
    this.votes._addVoteRoutes()
  }

  get secure() {
    return this.net !== null
  }

  static usedElsewhere(rooms, room, base, id) {
    const has = (keys) => keys.some((key) => b4a.toString(key, 'hex') === id)
    for (const other of rooms) {
      // a room still opening holds its cores already, once its base has its own core
      if (other === room || other.closing || !other.base?.local) continue
      if (has(other.space._coresHere())) return true
    }
    if (!base?.opened) return false
    const own = [
      crypto.discoveryKey(base.key),
      base.local.discoveryKey,
      base.view.core.discoveryKey
    ]
    return has(own) || has([...base.store.sessions].map((session) => session.discoveryKey))
  }

  static async applyProfile(data, context) {
    if (!record.profile(data)) return
    if (!isProfileRecord(data)) return
    if (!(await signedIn(context.view, data.proof, signable.profile(data), data.key))) return
    const extra = data.clears
    if (
      extra &&
      !(await signedIn(context.view, data.extraProof, signable.profileExtra(data), data.key))
    ) {
      return
    }
    const current = await context.view.get('@capy/profiles', { key: data.key })
    // the same profile from an app that knew no times may have come first: the one with them wins
    const same = current?.at === data.at && extra && !current.extraProof
    if (current && current.at >= data.at && !same) return
    await context.view.insert('@capy/profiles', {
      ...data,
      extraProof: extra ? data.extraProof : null
    })
  }

  async _open() {
    await this.keys.load()
    await this.cleared.load()
    await this.hidden.load()
    await this.dismissed.load()
    await this.refusals.load()
    const local = Autobase.getLocalCore(this.store)
    await local.ready()
    await fetchLost(local, this.swarm)
    const wrote = local.length > 0
    const isEmpty = !wrote && (await Autobase.getUserData(local)).referrer === null
    const localKey = local.key
    await local.close()

    let key = null
    let encryptionKey = this.secure && !this.invite ? this._key || crypto.randomBytes(32) : null

    if (isEmpty && this.invite) {
      try {
        const res = await this._joining(this.members._pair(localKey))
        const existing = this._known(res.key)
        if (existing) throw Object.assign(new Error('Already in this room'), { existing })
        key = res.key
        encryptionKey = res.encryptionKey
      } catch (err) {
        await this.pairing.close()
        throw err
      }
    }
    this.judged = new refuse.JudgedStore(this.store, localKey)
    for (const key of this.refusals.list()) this.judged.refuse(key, 'flooding')
    this.base = new Base(this.judged, key, {
      wakeup: this._wakeupProtocol,
      encrypt: true,
      encryptionKey,
      // an Autobase 7 option its docs don't list; keeps a secure room's key on disk as noise
      blindEncryption: this.secure ? blindKey(encryptionKey) : null,
      open: (store) => HyperDB.bee(store.get('view'), Db, { extension: false, autoUpdate: true }),
      apply: async (nodes, view, host) => {
        const paces = new Paces(view)
        for (const node of nodes) {
          const op = node.value.byteLength > MAX_OP ? null : decodeOp(node.value)
          await paces.step(node.from.key, op, node.value.byteLength)
          if (op === null) continue
          await dispatch(this.router, op, { view, base: host, from: node.from.key })
        }
        await paces.flush()
        await view.flush()
        const flooding = paces.flooding(Date.now(), this.guard._self())
        if (flooding.length > 0) setTimeout(() => this.guard._refuseFloods(flooding), 0)
      },
      close: (view) => view.close()
    })
    this.base.lostMessage = NOT_IN
    // with no listener Autobase throws its error, which took the worker down on every device
    this.base.on('error', logged('room base'))
    const writablePromise = new Promise((resolve) => {
      this.base.on('update', () => {
        if (this.base.writable) resolve()
        this.emit('update')
      })
    })
    try {
      // each read here can wait for blocks no peer sends: the room's close ends the wait
      await this._until(this.base.ready())
      await this._until(this.base.checkLost())
      if (this.prekeys && this.identity) {
        this.keybox = new KeyBox(this, this.prekeys)
        await this._until(this.keybox.open({ publish: false }))
      }
      this.base.on('update', () => this.messageKeys._catchUp())
      this.messageKeys._catchUp()
      let refused = new Set()
      const act = () => {
        const later = (key) => !this.guard._onWriterRefused(key, this.judged.reasonOf(key))
        refused = new Set([...refused].filter(later))
      }
      this.judged.onRefused((key) => {
        refused.add(key)
        act()
      })
      this.base.on('update', act)
      await this._until(this.guard._pruneRefusals().catch(noop))
      this._guardTimer = setInterval(() => this.guard._guardWriters().catch(noop), GUARD_TICK)
      if (this._guardTimer.unref) this._guardTimer.unref()
      if (!this.secure) {
        this.blobs = new Hyperblobs(
          this.store.get({ name: 'encrypted-blobs', encryption: this.base.encryptionKey })
        )
        await this._until(this.blobs.ready())
        this.uploads = new Uploads(this.blobs, { encrypted: true })
        this.drives = new Drives(this.store, {
          encryptionKey: this.base.encryptionKey,
          mayCarry: this._filesLink || directOnly({ swarm: this.swarm }),
          connections: () => this.swarm.connections,
          onchange: () => this.emit('file-transfers'),
          secretOf: (version) => this.keys.get(roomfiles.fileKeyId(version)),
          wantKey: (version) => this.messageKeys.wantKeys([roomfiles.fileKeyId(version)]),
          onfreed: (bytes) => this.onfreed(bytes)
        })
        this.base.on('update', () => this.files._sweepFiles())
        this.files._sweepFiles()
        this.lightWriters = new LightWriters(this.base, this.judged, {
          signed: (view, data) => this.members._joinSigned(view, data),
          refused: (hex) => this.judged.isRefused(hex)
        })
        this.base.on('update', () => this.lightWriters.update())
        this.lightWriters.update()
        this._topic = this.swarm.join(this.base.discoveryKey)
        this._stopLooking = lookAgain(this._topic)
      }
      this.base.view.core.download({ start: 0, end: -1 })
      if (this.keybox) await this._until(this.keybox.publish())
      const letIn =
        wrote || (await this._until(this.base.view.get('@capy/writers', { key: localKey })))
      if (!this.base.writable && !letIn) {
        this.awaitingWriter = true
        this.emit('awaiting-writer')
        await this._joining(writablePromise)
        this.awaitingWriter = false
      }
      if (this.secure) {
        if (this.isCreator && !(await this._until(this.members.getSettings()))) {
          await this._until(this.members._setSettings(this._create))
        }
        this.settings = settingsView(await this._until(this.members.getSettings()))
        await this._until(this.members._resumeInvite())
        await this._until(this.members._reachMembers())
      }
    } catch (err) {
      clearInterval(this._guardTimer)
      if (err.cancelled) this.leftover = this.space._coresHere()
      if (err.cancelled || this._topic) await this.swarm.leave(this.base.discoveryKey)
      this._stopLooking()
      await this.lightWriters?.close()
      if (this.drives) await this.drives.close()
      if (this.keybox) await this.keybox.close()
      if (this.blobs) await this.blobs.close()
      const closing = this.base.close()
      // a base still opening waits on reads of its cores: closing them ends an open that never would
      if (!this.base.opened && !(await settles(closing))) await this.judged.close()
      await closing.catch(noop)
      await this.store.close()
      await this.pairing.close()
      throw err
    }
    if (!this.secure) {
      this.member = this.pairing.addMember({
        discoveryKey: this.base.discoveryKey,
        onadd: (request) => this.members._onrequest(request)
      })
      if (this.keybox) this.keybox.start().catch(noop)
      return
    }
    this.on('update', () => this.members._reachMembers().catch(noop))
  }

  close() {
    this._abort(new Error('The room closed'))
    return super.close()
  }

  _until(promise) {
    return Promise.race([promise, this._closed])
  }

  _joining(promise) {
    return Promise.race([promise, this._closed, this._called])
  }

  cancel() {
    if (this.opened) return false
    this._callOff(Object.assign(new Error(CANCELLED), { cancelled: true }))
    return true
  }

  async _append(value) {
    // a base short of its own blocks may never end a drain, and refuses the send anyway
    await this.base.checkLost()
    // writable can read true in the middle of a drain that ends with this device removed
    if (!this.base.held) await this.base.update()
    if (!this.base.writable) await this._canWrite()
    return await this.base.append(value)
  }

  async _canWrite() {
    if (this.identity && (await bannedIn(this.base.view, this.identity.key))) {
      throw new Error(REMOVED)
    }
    let onwritable = null
    let timer = null
    const writable = new Promise((resolve) => {
      onwritable = resolve
      timer = setTimeout(resolve, this.waitToWrite)
      this.base.on('writable', onwritable)
    })
    try {
      await this._until(writable)
    } finally {
      clearTimeout(timer)
      this.base.removeListener('writable', onwritable)
    }
    if (!this.base.writable) throw new Error(NOT_IN)
  }

  askAgain() {
    if (this._asking || !this.invite) return
    const done = () => {
      this._asking = null
    }
    this._asking = this.space
      .leftHere()
      .then((left) => (left ? null : this.members._pair(this.base.local.key)))
      .then(done, done)
  }

  get hex() {
    return b4a.toString(this.base.key, 'hex')
  }

  static signProfile(identity, profile) {
    const record = { key: identity.key, ...profile }
    record.proof = identity.sign(signable.profile(record))
    record.clears = record.clears || 0
    record.extraProof = record.clears ? identity.sign(signable.profileExtra(record)) : null
    return record
  }

  async setProfile(profile) {
    await this._append(
      Dispatch.encode('@capy/set-profile', Room.signProfile(this.identity, profile))
    )
  }

  lookAgain() {
    if (this._topic === null) return
    this._topic.refresh().catch(noop)
  }

  async flushed(timeout) {
    await Room.flushed(this.base.local, timeout)
  }

  static async flushed(local, timeout) {
    const deadline = performance.now() + timeout
    const behind = () => local.peers.some((peer) => peer.remoteContiguousLength < local.length)
    while (behind() && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }

  async _close() {
    clearInterval(this._guardTimer)
    // Autobase first: closing the view rejects reads waiting on peers, so close never hangs
    await this.lightWriters?.close()
    await this.base.close()
    await this._catching
    this.uploads?.close()
    for (const clip of this._clips.values()) clip.release()
    this._clips.clear()
    for (const draft of this._drafts.values()) {
      await draft.ready
      draft.uploads.close()
      await this.clips._purgeDraft(draft)
    }
    for (const { core, blobs } of this.media.values()) await (blobs || core).close()
    if (this.keybox) await this.keybox.close()
    clearTimeout(this._inviteTimer)
    this._stopLooking()
    if (this.member) await this.member.close()
    for (const core of this.blobCores.values()) await core.close()
    if (this.blobs) await this.blobs.close()
    await this._sweeping
    if (this.drives) await this.drives.close()
    await this.store.close()
    await this.pairing.close()
    await this.keys.close()
    await this.cleared.close()
    await this.dismissed.close()
    await this.refusals.close()
  }

  _sign(fields, kind) {
    return this.meetings._sign(fields, kind)
  }

  getInvite() {
    return this.members.getInvite()
  }

  getMessage(id) {
    return this.messages.getMessage(id)
  }

  getProfiles() {
    return this.people.getProfiles()
  }

  getOwner() {
    return this.people.getOwner()
  }

  getRoomInfo() {
    return this.details.getRoomInfo()
  }

  getMessages(...args) {
    return this.messages.getMessages(...args)
  }

  clipParts(id) {
    return this.clips.clipParts(id)
  }

  getClip(clipId) {
    return this.clips.getClip(clipId)
  }

  addMessage(...args) {
    return this.messages.addMessage(...args)
  }

  deleteMessage(id) {
    return this.edits.deleteMessage(id)
  }

  addFiles(text, info, ref) {
    return this.clips.addFiles(text, info, ref)
  }

  addWriter(...args) {
    return this.members.addWriter(...args)
  }

  verifyMessage(message) {
    return this.messages.verifyMessage(message)
  }

  editMessage(...args) {
    return this.edits.editMessage(...args)
  }

  addClip(info) {
    return this.clips.addClip(info)
  }

  draftFor(...args) {
    return this.clips.draftFor(...args)
  }

  addFragment(clipId, data) {
    return this.clips.addFragment(clipId, data)
  }

  endClip(clipId, meta) {
    return this.clips.endClip(clipId, meta)
  }

  setOwner() {
    return this.people.setOwner()
  }

  get isCreator() {
    return b4a.equals(this.base.local.key, this.base.key)
  }

  get me() {
    return this.identity ? b4a.toString(this.identity.key, 'hex') : null
  }
}

module.exports = Room

function decodeOp(value) {
  try {
    return Dispatch.decode(value)
  } catch {
    return null
  }
}

async function dispatch(router, op, context) {
  try {
    await router.dispatch(op, context)
  } catch {}
}

module.exports.dispatch = dispatch
module.exports.decodeOp = decodeOp
module.exports.REMOVED = REMOVED
