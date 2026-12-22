const Protomux = require('protomux')
const crypto = require('hypercore-crypto')
const c = require('compact-encoding')
const b4a = require('b4a')
const logged = require('./logged')
const { signable, verify } = require('./identity')

const PROTOCOL = 'capy/contact'
const [NS_TOPIC, NS_CHANNEL] = crypto.namespace('capy/contacts', 2)
const TRIP_FOR = 90 * 1000
const LOOK_EVERY = 3000
const HELLO_WITHIN = 5000
const MAX_MESSAGE = 8192

const hex = (buffer) => b4a.toString(buffer, 'hex')
const isHex = (text) =>
  typeof text === 'string' && text.length % 2 === 0 && /^[0-9a-f]+$/.test(text)

function topicOf(reach) {
  return crypto.hash([NS_TOPIC, reach])
}

// keyed by the link's secret, or by the callee's key where a room proved who is on the other end
function channelIdOf(handshakeHash, key) {
  return crypto.hash([NS_CHANNEL, key, handshakeHash])
}

function helloOf(identity, socket) {
  const proof = identity.sign(signable.contactHello(socket.handshakeHash, socket.publicKey))
  return { t: 'hello', key: identity.hex, proof: hex(proof) }
}

// the signer's own connection key is signed, so a peer can't pass by echoing the other's hello
function provenKey(m, socket, revokedOf) {
  if (m.t !== 'hello' || typeof m.key !== 'string' || !isHex(m.proof)) return null
  const data = signable.contactHello(socket.handshakeHash, socket.remotePublicKey)
  return verify(b4a.from(m.proof, 'hex'), data, revokedOf(m.key)) === m.key ? m.key : null
}

function channelOn(socket, id, { onopen, onmessage, onclose }) {
  let message = null
  const channel = Protomux.from(socket).createChannel({
    protocol: PROTOCOL,
    id,
    onopen,
    onclose
  })
  if (!channel) return null
  let queue = Promise.resolve()
  const opened = {
    channel,
    from: null,
    send: (m) => {
      if (!channel.closed) message.send(b4a.from(JSON.stringify(m)))
    }
  }
  message = channel.addMessage({
    encoding: c.raw,
    onmessage: (raw) => {
      if (raw.byteLength > MAX_MESSAGE) return
      let m = null
      try {
        m = JSON.parse(b4a.toString(raw))
      } catch {
        return
      }
      if (!m || typeof m !== 'object') return
      queue = queue.then(() => onmessage(m)).catch(logged('contacts'))
    }
  })
  channel.open()
  return opened
}

class ContactPost {
  constructor(
    swarm,
    { identity, reach, blocked, revokedOf, provenOn, receive, outbox, delivered, reached }
  ) {
    this.swarm = swarm
    this.identity = identity
    this.blocked = blocked
    this.revokedOf = revokedOf
    this.provenOn = provenOn
    this.receive = receive
    this.outbox = outbox
    this.delivered = delivered
    this.reached = reached
    this._muxes = new Map()
    this._watched = new WeakSet()
    this._trips = new Map()
    this._closed = false
    this.reach = undefined
    this._topic = null
    this._links = new Set()
    this._onconnection = (socket) => {
      this._pairOn(socket)
      for (const trip of this._trips.values()) this._dial(trip, socket)
    }
    swarm.on('connection', this._onconnection)
    this.setReach(reach)
  }

  setReach(reach) {
    if (this._closed || reach === this.reach) return
    if (reach && this.reach && b4a.equals(reach, this.reach)) return
    this._topic?.destroy().catch(logged('contacts'))
    for (const opened of this._links) opened.channel.close()
    this._links.clear()
    for (const [mux, ids] of this._muxes) {
      for (const id of ids) mux.unpair({ protocol: PROTOCOL, id })
    }
    this._muxes.clear()
    this.reach = reach
    this._topic = reach ? this.swarm.join(topicOf(reach), { server: true, client: false }) : null
    for (const socket of this.swarm.connections) this._pairOn(socket)
  }

  _pairOn(socket) {
    const mux = Protomux.from(socket)
    if (this._muxes.has(mux)) return
    const room = channelIdOf(socket.handshakeHash, this.identity.key)
    const ids = [room]
    mux.pair({ protocol: PROTOCOL, id: room }, () => {
      if (this.provenOn(socket)) this._answer(socket, room, true)
    })
    if (this.reach) {
      const link = channelIdOf(socket.handshakeHash, this.reach)
      ids.push(link)
      mux.pair({ protocol: PROTOCOL, id: link }, () => this._answer(socket, link, false))
    }
    this._muxes.set(mux, ids)
    if (this._watched.has(socket)) return
    this._watched.add(socket)
    socket.once('close', () => this._muxes.delete(mux))
  }

  _answer(socket, id, room) {
    if (this._closed) return
    // on a link's channel this side goes first: whoever holds the link can't learn who calls
    const opened = channelOn(socket, id, {
      onopen: () => room || opened.send(helloOf(this.identity, socket)),
      onmessage: (m) => this._inbound(m, socket, opened, room),
      onclose: () => this._links.delete(opened)
    })
    if (opened && !room) this._links.add(opened)
  }

  async _inbound(m, socket, opened, room) {
    if (this._closed) return opened.channel.close()
    if (opened.from === null) {
      const key = provenKey(m, socket, this.revokedOf)
      if (key === null || key === this.identity.hex) return opened.channel.close()
      if (room && this.provenOn(socket) !== key) return opened.channel.close()
      opened.from = key
      // a blocked caller gets no hello on a room's channel, and no answer to what it sends on either
      if (room && !this.blocked(key)) opened.send(helloOf(this.identity, socket))
      return
    }
    if (this.blocked(opened.from)) return
    if (typeof m.id !== 'string' || m.id.length > 128) return
    if (m.t !== 'invite') return opened.send({ t: 'no', id: m.id })
    const ok = await this.receive(opened.from, m)
    if (ok === null) return
    const reply = { t: ok ? 'ok' : 'no', id: m.id }
    if (ok === 'mutual') reply.mutual = true
    opened.send(reply)
  }

  // every link known for them is tried at once: only the one their devices answer on is kept
  deliver(to, reaches = []) {
    if (this._closed) return
    const going = this._trips.get(to)
    const named = reaches.map(hex).join()
    if (going && going.named === named) return
    if (going) this._end(going)
    const trip = {
      to,
      named,
      links: reaches.map((reach) => {
        const topic = topicOf(reach)
        return { reach, topic, discovery: this.swarm.join(topic, { server: false, client: true }) }
      }),
      channels: new Map(),
      tried: new WeakSet(),
      flying: new Map(),
      timer: setTimeout(() => this._end(trip), TRIP_FOR),
      // a room proves who is on a connection a moment after it opens
      look: setInterval(() => this._dialAll(trip), LOOK_EVERY)
    }
    this._trips.set(to, trip)
    this._dialAll(trip)
  }

  _dialAll(trip) {
    for (const socket of this.swarm.connections) this._dial(trip, socket)
  }

  // only where a room proved them or on their link's topic, and nothing goes before they prove it is them
  _dial(trip, socket) {
    if (trip.tried.has(socket)) return
    const room = this.provenOn(socket) === trip.to
    const link = room ? null : trip.links.find((one) => this._foundOn(socket, one.topic))
    if (!room && !link) return
    const id = channelIdOf(socket.handshakeHash, room ? b4a.from(trip.to, 'hex') : link.reach)
    trip.tried.add(socket)
    const opened = channelOn(socket, id, {
      onopen: () => room && opened.send(helloOf(this.identity, socket)),
      onmessage: (m) => this._outbound(trip, m, socket, opened, room),
      onclose: () => {
        // refused before either side proved itself: a room may prove the caller in a moment
        if (opened.from === null) trip.tried.delete(socket)
        if (trip.channels.get(socket) === opened) trip.channels.delete(socket)
        for (const [id, flying] of trip.flying) if (flying.via === opened) trip.flying.delete(id)
      }
    })
    if (!opened) return trip.tried.delete(socket)
    opened.reach = link?.reach ?? null
    trip.channels.set(socket, opened)
    // their room may not have proven us yet: try again a moment later
    if (room) setTimeout(() => opened.from === null && opened.channel.close(), HELLO_WITHIN)
  }

  async _outbound(trip, m, socket, opened, room) {
    if (this._trips.get(trip.to) !== trip) return
    if (opened.from === null) {
      if (provenKey(m, socket, this.revokedOf) !== trip.to) return opened.channel.close()
      opened.from = trip.to
      if (!room) {
        opened.send(helloOf(this.identity, socket))
        this.reached(trip.to, opened.reach).catch(logged('contacts'))
      }
      return await this._sendWaiting(trip, opened)
    }
    if ((m.t !== 'ok' && m.t !== 'no') || !trip.flying.has(m.id)) return
    const { item, via } = trip.flying.get(m.id)
    if (via !== opened) return
    trip.flying.delete(m.id)
    await this.delivered(trip.to, item, m.t === 'ok', m.mutual === true)
    if (trip.flying.size === 0) await this._sendWaiting(trip, opened)
  }

  async _sendWaiting(trip, opened) {
    const items = (await this.outbox(trip.to)).filter((item) => !trip.flying.has(item.id))
    if (items.length === 0 && trip.flying.size === 0) return this._end(trip)
    for (const item of items) {
      trip.flying.set(item.id, { item, via: opened })
      opened.send(item)
    }
  }

  _end(trip) {
    if (this._trips.get(trip.to) !== trip) return
    this._trips.delete(trip.to)
    clearTimeout(trip.timer)
    clearInterval(trip.look)
    for (const { discovery } of trip.links) discovery.destroy().catch(logged('contacts'))
    for (const { channel } of trip.channels.values()) channel.close()
  }

  async close() {
    this._closed = true
    this.swarm.removeListener('connection', this._onconnection)
    for (const trip of [...this._trips.values()]) this._end(trip)
    for (const [mux, ids] of this._muxes) {
      for (const id of ids) mux.unpair({ protocol: PROTOCOL, id })
    }
    await this._topic?.destroy()
  }

  _foundOn(socket, topic) {
    const peer = this.swarm.peers.get(hex(socket.remotePublicKey))
    return !!peer?.topics.some((one) => b4a.equals(one, topic))
  }
}

module.exports = { ContactPost, topicOf, channelIdOf, PROTOCOL }
