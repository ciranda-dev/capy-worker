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
const RoomMeetings = require('./room-meetings')
const RoomVotes = require('./room-votes')
const RoomGuard = require('./room-guard')
const logged = require('./logged')
const Autobase = require('autobase')
const { Base } = require('./lost')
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
      // Shared with the blind peers' client, so a blind peer's wakeup reaches this room
      wakeup = null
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
    this.meetings = new RoomMeetings(this)
    this.votes = new RoomVotes(this)
    this.guard = new RoomGuard(this)
    this.store = store
    this.onfreed = onfreed
    this.big = big
    this.swarm = swarm
    this.net = net
    this._create = settings
    this._key = encryptionKey
    this.settings = null
    this._lobby = lobby // the throwaway key a secure room's invite is for
    this.identity = identity
    this.name = name
    this.info = info
    this.invite = invite
    this.pairing = new BlindPairing(swarm)
    this.member = null
    this.base = null
    this.blobs = null
    this.blobCores = new Map() // keyed as idEnc normalizes a core key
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
    this.leftover = [] // for the account to purge after a cancelled join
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
    // Verifying is most of what building the view costs, so each message is verified once a run
    this._signers = new Map()
    this.signersKept = signers
    this.media = new Map()
    this.drives = null
    this._filesLink = filesLink
    // Cores another room or the account uses, which this room's clears must never take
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
    // The generated router refuses to dispatch until every route in spec/dispatch has a handler
    this.router = new Dispatch.Router()
    this.members._addMemberRoutes()
    this.messages._addMessageRoutes()
    this.edits._addEditRoutes()
    this.router.add('@capy/set-profile', Room.applyProfile)
    this.people._addPeopleRoutes()
    this.clips._addMediaRoutes()
    this.calls._addCallRoutes()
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
      if (other === room || !other.opened || other.closing) continue
      if (has(other._coresHere())) return true
    }
    if (!base?.opened) return false
    const own = [
      crypto.discoveryKey(base.key),
      base.local.discoveryKey,
      base.view.core.discoveryKey
    ]
    return has(own) || has([...base.store.sessions].map((session) => session.discoveryKey))
  }

  // Only the profile's signer can set it, and an older one never replaces a newer one
  static async applyProfile(data, context) {
    if (!record.profile(data)) return
    if (!isProfileRecord(data)) return
    if (!(await signedIn(context.view, data.proof, signable.profile(data), data.key))) return
    const current = await context.view.get('@capy/profiles', { key: data.key })
    if (current && current.at >= data.at) return
    await context.view.insert('@capy/profiles', data)
  }

  async _open() {
    await this.keys.load()
    await this.cleared.load()
    await this.hidden.load()
    await this.dismissed.load()
    await this.refusals.load()
    const local = Autobase.getLocalCore(this.store)
    await local.ready()
    // Empty means no block and no referrer: a member's answer sets the referrer before any write
    const wrote = local.length > 0
    const isEmpty = !wrote && (await Autobase.getUserData(local)).referrer === null
    const localKey = local.key
    await local.close()

    let key = null
    let encryptionKey = this.secure && !this.invite ? this._key || crypto.randomBytes(32) : null

    if (isEmpty && this.invite) {
      // A failed _open never reaches _close, so the pairing is closed here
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
    // Judging blocks as they decode stops a bad writer here instead of closing the room
    this.judged = new refuse.JudgedStore(this.store, localKey)
    for (const key of this.refusals.list()) this.judged.refuse(key, 'flooding')
    // Refuses writes while this writer lags the room's record of it, instead of draining forever
    this.base = new Base(this.judged, key, {
      wakeup: this._wakeupProtocol,
      encrypt: true,
      encryptionKey,
      // Keeps a secure room's key on disk as noise (an Autobase 7 option its docs don't list)
      blindEncryption: this.secure ? blindKey(encryptionKey) : null,
      open: (store) => HyperDB.bee(store.get('view'), Db, { extension: false, autoUpdate: true }),
      apply: async (nodes, view, host) => {
        const paces = new Paces(view)
        for (const node of nodes) {
          // Skipped the same on every peer, so a modified app's block can't stop the view
          const op = node.value.byteLength > MAX_OP ? null : decodeOp(node.value)
          await paces.step(node.from.key, op, node.value.byteLength) // every block, skipped too
          if (op === null) continue
          await dispatch(this.router, op, { view, base: host, from: node.from.key })
        }
        await paces.flush()
        await view.flush()
        // A local refusal made outside apply, since this device's own clock judges times ahead
        const flooding = paces.flooding(Date.now(), this.guard._self())
        if (flooding.length > 0) setTimeout(() => this.guard._refuseFloods(flooding), 0)
      },
      close: (view) => view.close()
    })
    this.base.lostMessage = NOT_IN
    // With no listener Autobase throws its error, which took the worker down on every device
    this.base.on('error', logged('room base'))
    const writablePromise = new Promise((resolve) => {
      this.base.on('update', () => {
        if (this.base.writable) resolve()
        this.emit('update')
      })
    })
    // A failed _open never reaches _close: what it opened is closed here
    try {
      await this.base.ready()
      // Counted before anything writes here, so nothing goes out until the lost blocks are back
      await this.base.checkLost()
      // Opened before anything is sent; the prekey is published once the room is on its topic
      if (this.prekeys && this.identity) {
        this.keybox = new KeyBox(this, this.prekeys)
        await this.keybox.open({ publish: false })
      }
      this.base.on('update', () => this.messageKeys._catchUp())
      this.messageKeys._catchUp()
      // Writers refused before Autobase has them (after a restart) are retried at each update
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
      await this.guard._pruneRefusals().catch(noop)
      this._guardTimer = setInterval(() => this.guard._guardWriters().catch(noop), GUARD_TICK)
      if (this._guardTimer.unref) this._guardTimer.unref()
      if (!this.secure) {
        // Encrypted so a blind peer that mirrors it can't read it
        this.blobs = new Hyperblobs(
          this.store.get({ name: 'encrypted-blobs', encryption: this.base.encryptionKey })
        )
        await this.blobs.ready()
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
        // A watch's writer has no device of its own to wake it, so this device does
        this.lightWriters = new LightWriters(this.base, this.judged, {
          signed: (view, data) => this.members._joinSigned(view, data),
          refused: (hex) => this.judged.isRefused(hex)
        })
        this.base.on('update', () => this.lightWriters.update())
        this.lightWriters.update()
        // Looks again in the first minute, for members that opened the room at the same moment
        this._topic = this.swarm.join(this.base.discoveryKey)
        this._stopLooking = lookAgain(this._topic)
      }
      // The whole history, to read when nobody else is online
      this.base.view.core.download({ start: 0, end: -1 })
      // Published after joining the topic: a view block missing here only comes from a peer
      if (this.keybox) await this.keybox.publish()
      // Waits for the add-writer even after a restart between the answer and its arrival
      const letIn = wrote || (await this.base.view.get('@capy/writers', { key: localKey }))
      if (!this.base.writable && !letIn) {
        this.awaitingWriter = true
        this.emit('awaiting-writer')
        await this._joining(writablePromise)
        this.awaitingWriter = false
      }
    } catch (err) {
      // A cancelled join had the room's cores and topic open since a member answered
      if (err.cancelled) {
        this.leftover = this.space._coresHere()
        await this.swarm.leave(this.base.discoveryKey)
      }
      this._stopLooking()
      await this.lightWriters?.close()
      if (this.drives) await this.drives.close()
      if (this.keybox) await this.keybox.close()
      if (this.blobs) await this.blobs.close()
      await this.base.close()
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
    if (this.isCreator && !(await this.members.getSettings())) {
      await this.members._setSettings(this._create)
    }
    this.settings = settingsView(await this.members.getSettings())
    await this.members._resumeInvite()
    await this.members._reachMembers()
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

  // Unlike close, the room isn't closed under whoever opened it; once it's in, it's in
  cancel() {
    if (this.opened) return false
    this._callOff(Object.assign(new Error(CANCELLED), { cancelled: true }))
    return true
  }

  // Waits a moment to be let in, then says why instead of Autobase's "Not writable"
  async _append(value) {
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
    // A refused ask (a candidate still closing, a ban) is tried again at the next open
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
    return record
  }

  async setProfile(profile) {
    await this._append(
      Dispatch.encode('@capy/set-profile', Room.signProfile(this.identity, profile))
    )
  }

  // The swarm dials each device it finds, reaching someone in the call with no link here
  lookAgain() {
    if (this._topic === null) return
    this._topic.refresh().catch(noop) // the swarm may be closing
  }

  // So an erase record reaches the members online before this device forgets the room
  async flushed(timeout) {
    await Room.flushed(this.base.local, timeout)
  }

  static async flushed(local, timeout) {
    const deadline = Date.now() + timeout
    const behind = () => local.peers.some((peer) => peer.remoteContiguousLength < local.length)
    while (behind() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }

  async _close() {
    clearInterval(this._guardTimer)
    // Autobase first: closing the view rejects reads waiting on peers, so the close never hangs
    await this.lightWriters?.close()
    await this.base.close()
    await this._catching
    this.uploads?.close()
    for (const clip of this._clips.values()) clip.release()
    this._clips.clear()
    // A draft's secret was only in memory, so what it wrote is noise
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

  // What capy's e2e attacker, capy-enterprise's tests and capy-watch's tests, tools and vectors
  // call on a room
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

// A handler that throws skips the op the same on every peer, so nothing stops a base
async function dispatch(router, op, context) {
  try {
    await router.dispatch(op, context)
  } catch {}
}

module.exports.dispatch = dispatch
module.exports.decodeOp = decodeOp
module.exports.REMOVED = REMOVED
