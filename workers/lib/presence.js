const ReadyResource = require('ready-resource')
const PresenceHello = require('./presence-hello')
const PresenceCall = require('./presence-call')
const PresenceMedia = require('./presence-media')
const PresenceMessages = require('./presence-messages')
const PresenceRemovals = require('./presence-removals')
const PresenceAskToJoin = require('./presence-ask-to-join')
const PresenceProbe = require('./presence-probe')
const PresenceKeys = require('./presence-keys')
const PresenceBudgets = require('./presence-budgets')
const Protomux = require('protomux')
const c = require('compact-encoding')
const { MAX_PAGE_CHARS } = require('./deck')
const { Seats, callLimit, ignoresLimit, CALL_LIMIT } = require('./seats')
const { VOICES, PREROLL, PROBE_PEOPLE, ECHOING, ECHO_ASKS, ECHO_MAX } = require('./presence-limits')
const datagrams = require('./presence-datagrams')
const { route, unroute } = datagrams
const inbound = require('./presence-inbound')
const { jsonUpTo, budgeted, inboundBudgets, DROPPED, PER_IDENTITY, ANONYMOUS } = inbound
const { provenKey } = require('./presence-proofs')
const asking = require('./presence-asking')
const Link = require('./quality')

const { TRACKS } = datagrams
const { NEW_CALL, waitingOf } = asking
const RANK = { active: 0, away: 1, busy: 2 }
const { DENY_FOR, ASK_KEPT, CALL_OVER } = asking

// Who is in a room right now and its call, on one Protomux channel per connection whose id is
// the room's discovery key: connections are shared by every room and the updater.
const PROTOCOL = 'capy/presence'
// Characters of one JSON message, by kind
const MAX_STATE = 4096
const MAX_EVENT = 1024
const MAX_VOICE = 8192 // a voice state names up to CALL_LIMIT seated keys
const MAX_LIVE = 512 * 1024 // a whole board template is at most 3.2 KB; a bigger paste settles in the room
const MAX_KEYS = 64 * 1024
const MAX_REMOVALS_CHARS = 16 * 1024
const MAX_VERDICTS_CHARS = 16 * 1024
const IDENTIFY_FOR = 30000 // ms a channel has to say who it is in a room with a key to prove
const ASKED_FOR = 30000 // ms a page this side asked for is waited for

class Presence extends ReadyResource {
  constructor(
    swarm,
    {
      identity = null,
      visible = true,
      members = null,
      capacity = 0,
      secret = null,
      keySecret = null,
      blocked = new Set(),
      banned = new Set(),
      revoked = new Map(),
      relayed = null,
      perIdentity = PER_IDENTITY,
      identifyFor = IDENTIFY_FOR,
      denyFor = DENY_FOR,
      askKept = ASK_KEPT,
      callOver = CALL_OVER
    } = {}
  ) {
    super()
    this.hellos = new PresenceHello(this)
    this.callState = new PresenceCall(this)
    this.streams = new PresenceMedia(this)
    this.messages = new PresenceMessages(this)
    this.removals = new PresenceRemovals(this)
    this.joinAsks = new PresenceAskToJoin(this)
    this.prober = new PresenceProbe(this)
    this.keys = new PresenceKeys(this)
    this.budgets = new PresenceBudgets(this)
    this.swarm = swarm
    this.identity = identity
    this.visible = visible
    this.members = members
    this.blocked = blocked
    this.banned = banned
    this.revoked = revoked // identity key -> the device proofs of its lineages the room revoked
    this._proofs = new Map() // channel -> { hello, member }: what it proved with, to look again
    this.relayed = relayed // (socket) => whether it goes through a blind relay
    // the media bytes handed to connections, ever: a call's send rate (calllog.js)
    this.sentBytes = 0
    this.perIdentity = Math.max(1, perIdentity)
    this.identifyFor = identifyFor // ms a channel has to prove who it is (0: forever)
    this._byIdentity = new Map() // identity key -> Set of its channels here
    this._shared = new Map() // identity key -> { inbound: [Budget] } it spends
    this._identifyTimers = new Map()
    this.admitted = null // identity keys the room admitted; null: every identity its own
    this._identified = new Map() // channel -> identity key it proved to this member
    this._told = new Set()
    this.capacity = capacity
    this.secret = secret
    this.keySecret = keySecret
    this._keyed = new Set()
    this._keyTimes = new Map()
    this.topic = null
    this.channels = new Set()
    this._proven = new Map() // channel -> identity key its hello proved, member or not
    this._trusted = new Set()
    this._seated = new Set()
    this._seats = new Seats() // who has a seat in the call, in the order this device saw them
    this._seatsSaid = '[]'
    this._settled = true // this side's seat is sure: false for a while after it joined
    this._before = new Set()
    // whose camera and screen this side takes (Sets of identity keys), null: everyone's
    this._takes = { camera: null, screen: null }
    this._takeSaid = new Map()
    this._voices = null // whose voices go to the window now, null: everyone's
    this._spokeAt = new Map()
    this._preroll = new Map() // identity key -> their last PREROLL audio frames, not handed on
    this._who = new Map() // channel -> identity key it proved, if it may be named
    this._statuses = new Map()
    this._statusesSeen = ''
    this.status = 'active'
    this._bySocket = new Map()
    this._typing = new Map()
    this._voice = new Map() // channel -> the call state that side said, while it is in the call
    this._callSeen = '[[],[]]'
    this._callSince = null
    this._callId = null
    this._callStart = null
    this._callIds = new Set() // this side's call id and the ones it merged into it
    this._removals = new Map() // `${call} ${key}` -> { call, key, by, proof }, oldest first
    // (by, key) => whether `by` may take `key` out of a call; the account says
    this.mayRemove = nobody
    this.askToJoin = false
    // (identity key) => whether they are the room's owner or an admin; the account says
    this.isHost = nobody
    this._knows = false // this side's app holds Ask to join
    this._asking = null // this side's ask, out of the call: { call (an id, or 'new'), id }
    this._askers = new Map()
    this._askSeen = new Map() // identity key -> { at, gone }: when this side first saw them ask
    this._asksSeen = '[]'
    this._echoed = new Set()
    this._echoSaid = new Map()
    this._heardSeen = false
    this._admits = new Map() // `${call} ${key}` -> { call, key, by, proof }, oldest first
    // identity key -> their newest denial { call, key, by, proof, deny, seen }
    this._denies = new Map()
    this._denied = new Set() // `${call} ${key} ${ask ids}` of the denials held here, oldest first
    this._denyTimers = new Set()
    this.denyFor = denyFor
    this.askKept = askKept
    this.callOver = callOver
    this._endedAt = new Map() // call id -> since when nobody is in it here
    this._forgetTimer = null
    this._speaking = false
    this._video = false
    this._screen = false
    this._recording = false
    this._handAt = null
    this._moveOn = null
    this._eventTimes = new Map()
    this._roundTimes = new Map()
    this.roundSource = null
    this._deckTimes = new Map()
    this._wantTimes = new Map()
    this._pageSeen = new Map()
    this.deckSource = null
    this._breakoutTimes = new Map()
    this.breakoutSource = null
    this._group = null
    // (identity key) => whether media goes to and comes from them now (a break); null: everyone
    this.hears = null
    this._pollTimes = new Map()
    this.pollSource = null
    this._canvasSeen = new Map()
    this._keyframeTimes = new Map()
    this._throttles = new Map() // channel -> { hello, voice }: each { times, held }
    this._frames = new Map() // channel -> Map(track -> { done, partial }) frames being put together
    this._links = new Map() // channel -> Link (quality.js)
    this._numbered = { camera: 0, screen: 0 } // the number of this side's last datagram, by track
    this._mediaIn = new Map() // spender -> { audio, fragments, partials, camera, screen } budgets
    this._backlog = new Map() // channel -> bytes of large messages queued since it last drained
    this._askedAt = new Map()
    this._opens = new WeakMap() // socket -> Budget of the times the other side opened this room
    this._probing = null
    this._probes = new Map() // channel -> { id, tags, back } of the test this side runs
    this._answers = new Map() // channel -> { id, expect, resolve } of the answer it waits for
    this._burstStop = null
    this._echoes = new Map() // channel -> { id, until, tally, rate, left } of a test taken here
    this._echoAsks = new Map() // who asks (identity, or the pool) -> Budget of tests they asked
    this._onconnection = this._onconnection.bind(this)
    this.swarm.on('connection', this._onconnection)
  }

  get peers() {
    return this.channels.size
  }

  get online() {
    return new Set(this._who.values())
  }

  get inCall() {
    return this._callSince !== null
  }

  get speaking() {
    return this._speaking
  }

  get video() {
    return this._video
  }

  get screen() {
    return this._screen
  }

  get recording() {
    return this._recording
  }

  get hand() {
    return this._handAt !== null
  }

  get handAt() {
    return this._handAt
  }

  get moveOn() {
    return this._moveOn
  }

  get callId() {
    return this._callId
  }

  // a secure room's capacity, else the call limit (seats.js)
  get limit() {
    if (this.capacity) return this.capacity
    return ignoresLimit() ? CALL_LIMIT : callLimit()
  }

  // the others in the call that this side can name and that have a seat in it
  get call() {
    const all = new Map()
    let yours = false
    const out = this.removals._out()
    for (const [channel, state] of this._voice) {
      const key = this._who.get(channel)
      if (!key) continue
      // another device of yours is you, not someone else in the call (`mine`)
      if (this._isMine(channel)) yours = true
      // nor someone taken out of it, nor someone who should have asked to join it
      else if (!out.has(key) && this.joinAsks._lets(key, state)) all.set(key, { ...state })
    }
    const keys = [...all.keys()]
    // a person holds one seat, whichever of their devices is in the call
    if (this.identity && (this.inCall || yours)) keys.push(this.identity.hex)
    const seated = this._seats.update(keys, this.limit)
    const call = new Map()
    for (const [key, state] of all) if (seated.has(key)) call.set(key, state)
    return call
  }

  // people in the call that someone here seats but no channel here names: counted, never shown
  get unlinked() {
    const out = new Set()
    if (!this.identity) return out
    const here = this.online
    const gone = this.removals._out()
    for (const state of this.call.values()) {
      for (const key of state.seats || []) {
        if (key === this.identity.hex || here.has(key) || gone.has(key)) continue
        if (this.banned.has(key) || this.blocked.has(key)) continue
        if (this.members !== null && !this.members.has(key)) continue
        if (out.size < this.limit) out.add(key)
      }
    }
    return out
  }

  // this identity's other devices in the call: they are you, so `call` leaves them out
  get mine() {
    const out = []
    for (const [channel, state] of this._voice) {
      if (!this._isMine(channel)) continue
      const { since, speaking, video, screen, recording, callId, start } = state
      out.push({ since, speaking, video, screen, recording, callId, start })
    }
    return out.sort((a, b) => a.since - b.since)
  }

  _isMine(channel) {
    return this.identity !== null && this._who.get(channel) === this.identity.hex
  }

  setMembers(members) {
    this.members = members
    for (const channel of this.channels) this._name(channel, this._nameable(channel))
  }

  setBanned(banned) {
    this.banned = banned
    for (const channel of this.channels) this._retell(channel)
  }

  // a channel that proved itself through a revoked lineage now proves nobody
  setRevoked(revoked) {
    this.revoked = revoked
    for (const channel of this.channels) {
      const proofs = this._proofs.get(channel)
      const socket = channel.userData
      if (this._proven.get(channel)) {
        this._proven.set(channel, provenKey(proofs.hello, socket, revoked))
      }
      if (this._identified.get(channel) && !provenKey(proofs.member, socket, revoked)) {
        this._identified.delete(channel)
      }
      this._name(channel, this._nameable(channel))
      this._retell(channel)
    }
  }

  _remember(channel, kind, proof) {
    const proofs = this._proofs.get(channel)
    if (proofs) proofs[kind] = proof
  }

  setBlocked(blocked) {
    this.blocked = blocked
    for (const channel of this.channels) this._name(channel, this._nameable(channel))
  }

  // Hyperswarm keeps one connection per peer, so the room opens on the ones it already has too
  open(topic) {
    if (this.topic) throw new Error('already in a room')
    this.topic = topic
    for (const socket of this.swarm.connections) this._openChannel(socket)
  }

  _trusts(channel) {
    return this.secret === null || this._trusted.has(channel)
  }

  // once the room keeps anyone out, only a channel that proved who it is is told anything
  _tells(channel) {
    if (!this._trusts(channel)) return false
    if (this.banned.size === 0 && this.revoked.size === 0) return true
    const key = this._proven.get(channel) || this._identified.get(channel) || null
    return key !== null && !this.banned.has(key)
  }

  _retell(channel) {
    const tells = this._tells(channel)
    if (tells === this._told.has(channel)) return
    if (tells) this._told.add(channel)
    else this._told.delete(channel)
    this.hellos._hello(channel)
    if ((this.inCall || this._asking !== null) && tells) this.callState._sendVoice(channel)
    if (this.inCall && !tells) channel.messages[2].send({ call: null, speaking: false })
    if (tells && this._keyed.has(channel)) this.emit('keys-peer', channel)
  }

  _nameable(channel) {
    const key = this._proven.get(channel) || null
    if (key === null || !this._trusts(channel) || this.blocked.has(key)) return null
    // a peer that only knows the discovery key (anyone on the DHT) is never named
    if (this.keySecret !== null && !this._keyed.has(channel)) return null
    return this.members === null || this.members.has(key) ? key : null
  }

  _onconnection(socket) {
    socket.on('error', noop) // the peer that stays sees ECONNRESET when the other one quits
    if (this.topic) this._openChannel(socket)
  }

  _openChannel(socket) {
    const mux = Protomux.from(socket)
    // Protomux rejects an open it can't pair: answer a late one with a new channel, a few times
    mux.pair({ protocol: PROTOCOL, id: this.topic }, () => {
      if (this.budgets._opensOf(socket).take()) this._openChannel(socket)
    })
    // each message is budgeted before it is decoded, so a flood is never parsed
    const inCall = () => this.inCall && this.callState._inCallOn(channel)
    const hearsState = () => inCall() && this.secret === null
    const asked = () => hearsState() && Date.now() - (this._askedAt.get(channel) || 0) < ASKED_FOR
    const keys = () => this.keySecret !== null && this._trusts(channel)
    const told = () => this._tells(channel)
    const kinds = [
      [jsonUpTo(MAX_STATE), (hello) => this.hellos._onhello(hello, channel)],
      [c.none, () => this.messages._ontyping(channel)],
      [jsonUpTo(MAX_VOICE), (state) => this.callState._onvoice(state, channel)],
      [c.none, () => this.messages._onend(channel)],
      [c.none, () => this.messages._onkeyframe(channel, 'camera')],
      [c.none, () => this.messages._onkeyframe(channel, 'screen')],
      [
        jsonUpTo(MAX_LIVE, { sized: true }),
        (live) => this.messages._oncanvas(live, channel),
        inCall
      ],
      [jsonUpTo(MAX_EVENT), (event) => this.messages._oncallevent(event, channel), inCall],
      [jsonUpTo(MAX_EVENT), (erase) => this.messages._onerase(erase, channel)],
      [jsonUpTo(MAX_KEYS), (message) => this.keys._onkeys(message, channel), keys],
      [jsonUpTo(MAX_STATE), (round) => this.messages._onround(round, channel), hearsState],
      [jsonUpTo(MAX_STATE), (deck) => this.messages._ondeck(deck, channel), hearsState],
      [jsonUpTo(MAX_EVENT), (want) => this.messages._ondeckwant(want, channel), hearsState],
      [
        jsonUpTo(MAX_PAGE_CHARS, { sized: true }),
        (page) => this.messages._ondeckpage(page, channel),
        asked
      ],
      [jsonUpTo(MAX_STATE), (breakout) => this.messages._onbreakout(breakout, channel), hearsState],
      [jsonUpTo(MAX_STATE), (poll) => this.messages._onpoll(poll, channel), hearsState],
      [jsonUpTo(MAX_EVENT), (probe) => this.prober._onprobe(probe, channel)],
      [
        jsonUpTo(MAX_REMOVALS_CHARS),
        (removals) => this.removals._onremovals(removals, channel),
        told
      ],
      [
        jsonUpTo(MAX_VERDICTS_CHARS),
        (verdicts) => this.joinAsks._onverdicts(verdicts, channel),
        told
      ]
    ]
    const anonymous = inboundBudgets(ANONYMOUS)
    const messages = kinds.map(([encoding, onmessage, when = always], index) => {
      const budget = () => this.budgets._inboundOf(channel, anonymous)[index]
      return {
        encoding: budgeted(encoding, budget, when),
        onmessage: (value) => {
          if (value === DROPPED) return
          // safety-catch rethrows a TypeError out of reach of any catch, ending the worker in Bare
          try {
            onmessage(value)
          } catch (err) {
            this.emit('warning', err)
          }
        }
      }
    })
    const channel = mux.createChannel({
      protocol: PROTOCOL,
      id: this.topic,
      userData: socket,
      messages,
      ondrain: () => this._backlog.delete(channel),
      onopen: () => {
        this.channels.add(channel)
        this._proofs.set(channel, {})
        this._bySocket.set(socket, channel)
        route(socket, this)
        this.emit('peers', this.peers)
        this.hellos._greet(channel)
        this.budgets._awaitIdentity(channel)
      },
      onclose: () => {
        if (!this.channels.delete(channel)) return
        this._bySocket.delete(socket)
        unroute(socket, this)
        this.emit('peers', this.peers)
        this._voice.delete(channel)
        this._frames.delete(channel)
        this._links.delete(channel)
        this._backlog.delete(channel)
        this.budgets._unclaim(channel)
        this._askedAt.delete(channel)
        this._keyframeTimes.delete(channel)
        this._proven.delete(channel)
        this._trusted.delete(channel)
        this._identified.delete(channel)
        this._proofs.delete(channel)
        this._told.delete(channel)
        this._keyed.delete(channel)
        this._keyTimes.delete(channel)
        this._takeSaid.delete(channel)
        this._echoed.delete(channel)
        this._echoSaid.delete(channel)
        this._probes.delete(channel)
        this._echoes.delete(channel)
        this.prober._answer(channel, null)
        this.hellos._unthrottle(channel)
        this._name(channel, null)
        this.hellos._status(channel, null)
        if (this._askers.has(channel)) this.joinAsks._noteAsk(channel, null)
        if (this.askToJoin) this.joinAsks._asksChanged()
        this.joinAsks._askChanged()
      }
    })
    // null while the connection closes or a closed presence's channel is still on it
    if (channel === null) return
    channel.open()
  }

  _name(channel, key) {
    const before = this._who.get(channel) || null
    if (before === key) return
    if (key) this._who.set(channel, key)
    else this._who.delete(channel)
    if (before && ![...this._who.values()].includes(before)) {
      this._eventTimes.delete(before)
      this._roundTimes.delete(before)
      this._deckTimes.delete(before)
      this._wantTimes.delete(before)
      this._pageSeen.delete(before)
      this._breakoutTimes.delete(before)
      this._pollTimes.delete(before)
      this._canvasSeen.delete(before)
    }
    if (before && !this.online.has(before)) this.messages._stopTyping(before)
    this.emit('online', this.online)
    this.callState._callChanged()
    if (this._asking !== null) this.callState._sendVoice(channel)
    if (this._askers.has(channel)) {
      for (const who of [before, key]) if (who) this.joinAsks._seeAsk(who)
    }
    if (this.askToJoin) this.joinAsks._asksChanged()
    if (this._echoed.has(channel)) this.joinAsks._askChanged()
  }

  _close() {
    this.swarm.removeListener('connection', this._onconnection)
    if (this.topic) {
      for (const socket of this.swarm.connections) {
        Protomux.from(socket).unpair({ protocol: PROTOCOL, id: this.topic })
      }
    }
    for (const timer of this._typing.values()) clearTimeout(timer)
    this._typing.clear()
    for (const channel of [...this._throttles.keys()]) this.hellos._unthrottle(channel)
    for (const timer of this._identifyTimers.values()) clearTimeout(timer)
    this._identifyTimers.clear()
    if (this._burstStop) this._burstStop()
    for (const channel of [...this._answers.keys()]) this.prober._answer(channel, null)
    for (const timer of this._denyTimers) clearTimeout(timer)
    this._denyTimers.clear()
    clearTimeout(this._forgetTimer)
    for (const channel of this.channels) channel.close()
  }

  // identity key -> { status }: the best of what their devices say wins
  get statuses() {
    const out = new Map()
    for (const [channel, said] of this._statuses) {
      const key = this._who.get(channel)
      if (!key) continue
      const current = out.get(key)
      if (!current || RANK[said.status] < RANK[current.status]) out.set(key, said)
    }
    return out
  }

  get shown() {
    return this._shown
  }

  get _shown() {
    return this.visible || this.inCall || this._asking !== null
  }

  // how many people take this side's camera and screen, which sets what the camera sends each
  get audience() {
    const out = { camera: new Set(), screen: new Set() }
    for (const channel of this.channels) {
      if (!this.callState._media(channel)) continue
      const takes = this._voice.get(channel).takes
      for (const track of TRACKS) {
        if (takes[track]) out[track].add(this._who.get(channel))
      }
    }
    return { camera: out.camera.size, screen: out.screen.size }
  }

  // identity key -> { call, at, older }: who asks, and who waits in the call unable to ask
  get asks() {
    const out = new Map()
    if (!this.askToJoin) return out
    const now = Date.now()
    const going = this.removals._going()
    const gone = this.removals._out()
    const take = (channel, call, id, older) => {
      const key = this._who.get(channel)
      if (!key || out.has(key) || this._isMine(channel) || this.isHost(key) === true) return
      if (gone.has(key) || !this._tells(channel)) return
      if (call !== NEW_CALL && !going.has(call)) return
      if (this.joinAsks._admittedTo(key, call === NEW_CALL ? going : [call])) return
      const denied = this._denies.get(key)
      if (denied && (denied.deny.includes(id) || now - denied.seen < this.denyFor)) return
      let seen = this._askSeen.get(key)
      if (!seen) this._askSeen.set(key, (seen = { at: now, gone: null }))
      out.set(key, { call, at: seen.at, older })
    }
    for (const [channel, ask] of this._askers) take(channel, ask.call, ask.id, false)
    for (const [channel, state] of this._voice) {
      if (state.callId !== null) take(channel, state.callId, waitingOf(state.callId), !state.knows)
    }
    return new Map([...out].sort((a, b) => a[1].at - b[1].at))
  }

  get asking() {
    return this._asking === null ? null : this._asking.call
  }

  get askHeard() {
    for (const channel of this._echoed) {
      if (this.isHost(this.budgets._identityOf(channel)) === true) return true
    }
    return false
  }

  // each side judges its own link to the other; nothing is sent for it
  get quality() {
    const out = new Map()
    const now = Date.now()
    for (const channel of this._voice.keys()) {
      const key = this._who.get(channel)
      if (!key || !this._seated.has(key)) continue
      if (key === this.identity?.hex) continue
      const reading = this.prober._readingOf(channel, now)
      const before = out.get(key)
      if (!before || Link.rank(reading.level) > Link.rank(before.level)) out.set(key, reading)
    }
    return out
  }

  get links() {
    const out = []
    for (const channel of this.channels) {
      if (!this._who.get(channel)) continue
      out.push(this.prober._transportOf(channel))
    }
    return out
  }
}

function always() {
  return true
}

function noop() {}

function nobody() {
  return false
}

module.exports = Presence

// For the tests that read datagrams as an older or a newer app would, and push each bound
module.exports.datagrams = {
  encodeAudio: datagrams.encodeAudio,
  encodeVideo: datagrams.encodeVideo,
  encodeProbe: datagrams.encodeProbe,
  echoOf: datagrams.echoOf,
  decode: datagrams.decode,
  MEDIA: datagrams.MEDIA,
  HEADER: datagrams.HEADER,
  NUMBERED_HEADER: datagrams.NUMBERED_HEADER,
  NUMBERED_FRAGMENT: datagrams.NUMBERED_FRAGMENT,
  PROBE_BODY: datagrams.PROBE_BODY
}
module.exports.probing = { PROBE_PEOPLE, ECHOING, ECHO_ASKS, ECHO_MAX }
module.exports.crowd = { VOICES, PREROLL, MAX_VOICE }
module.exports.asking = {
  VERDICTS: asking.VERDICTS,
  MAX_VERDICTS: asking.MAX_VERDICTS,
  DENY_FOR,
  ASK_KEPT,
  NEW_CALL: asking.NEW_CALL,
  DENY_IDS: asking.DENY_IDS,
  waitingOf: asking.waitingOf
}
module.exports.inbound = {
  jsonUpTo,
  budgeted,
  inboundBudgets,
  DROPPED,
  INBOUND: inbound.INBOUND,
  MEDIA_IN: inbound.MEDIA_IN,
  BACKLOG: inbound.BACKLOG,
  PER_IDENTITY,
  ANONYMOUS,
  POOL: inbound.POOL,
  POOL_CHANNELS: inbound.POOL_CHANNELS
}
