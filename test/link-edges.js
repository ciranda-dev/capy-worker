// The device link's two sides (link.js) without a DHT: real SecretStream pairs
// joined in memory carry phase B, and blind-pairing's two ends are played here (the member's
// request and the candidate's answer), so every refusal, every malformed message and every race
// the protocol answers can be driven one by one
const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { EventEmitter } = require('events')
const SecretStream = require('@hyperswarm/secret-stream')
const { Duplex } = require('streamx')
const BlindPairing = require('blind-pairing')
const { DeviceLink, LinkRequest, macOf, channelIdOf, inviteOf } = require('../workers/lib/link')
const { Identity, generateWords, bootstrapFor } = require('../workers/lib/identity')
const { deviceCode } = require('../workers/lib/devices')

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

// Two ends of a connection in memory: a (the new device's) and b (the words device's)
async function connection(t) {
  let rawA = null
  let rawB = null
  rawA = new Duplex({
    write(data, cb) {
      rawB.push(data)
      cb(null)
    }
  })
  rawB = new Duplex({
    write(data, cb) {
      rawA.push(data)
      cb(null)
    }
  })
  const a = new SecretStream(true, rawA)
  const b = new SecretStream(false, rawB)
  a.on('error', noop)
  b.on('error', noop)
  t.teardown(() => {
    a.destroy()
    b.destroy()
  })
  await Promise.all([a.opened, b.opened])
  return { a, b }
}

// A swarm as link.js sees one: its key, its connections, joinPeer and the connection event
function fakeSwarm(keyPair, connections = []) {
  const swarm = new EventEmitter()
  swarm.keyPair = keyPair
  swarm.connections = new Set(connections)
  swarm.joined = []
  swarm.left = []
  swarm.joinPeer = (key) => swarm.joined.push(key)
  swarm.leavePeer = (key) => swarm.left.push(key)
  swarm.listen = () => Promise.resolve()
  return swarm
}

// blind-pairing's member side, played: a request is handed in by hand
function fakeMember() {
  return {
    closed: false,
    addMember({ onadd }) {
      this.onadd = onadd
      return { close: () => ((this.closed = true), Promise.resolve()) }
    }
  }
}

// ...and its candidate side: what the candidate asks with, and how it hears an answer
function fakeCandidate() {
  const blind = {
    addCandidate({ userData, onadd }) {
      const request = new EventEmitter()
      blind.candidate = { userData, onadd, request, closed: false }
      blind.candidate.close = () => {
        blind.candidate.closed = true
        return Promise.resolve()
      }
      return blind.candidate
    }
  }
  return blind
}

// A member request for `link`, as blind-pairing hands one in: it opens to userData, and its
// confirm or deny go back to the candidate the way blind-pairing carries them
function requestFor(link, userData, candidate = null, { inviteId = link.invite.id } = {}) {
  const request = {
    inviteId,
    answers: [],
    open: () => {
      if (userData === null) throw new Error('Failed to open invite with provided key')
      return userData
    },
    confirm(reply) {
      request.answers.push({ confirm: reply })
      if (candidate) candidate.onadd({ key: reply.key, data: reply.additional.data })
    },
    deny({ status }) {
      request.answers.push({ deny: status })
      const codes = { 1: 'PAIRING_REJECTED', 2: 'INVITE_USED', 3: 'INVITE_EXPIRED' }
      if (candidate) candidate.request.emit('rejected', { code: codes[status] })
    }
  }
  return request
}

async function words() {
  const list = generateWords()
  return { list, identity: await Identity.from(list) }
}

// The two sides wired: the member's swarm holds b (whose other side is the new device's key),
// the new device's holds a. admit is the account's
async function wired(t, { admit, linkFor, reachFor = 60000, linkReach, platform = 'ios' } = {}) {
  const { a, b } = await connection(t)
  const { list, identity } = await words()
  const memberSwarm = fakeSwarm({ publicKey: b.publicKey }, [b])
  const member = fakeMember()
  const link = new DeviceLink(member, memberSwarm, {
    name: 'Mac · ybndrf',
    platform: 'darwin',
    code: 'ybndrf',
    linkFor,
    reachFor: linkReach,
    admit:
      admit ||
      (async ({ device }) => ({
        key: crypto.randomBytes(32),
        encryptionKey: crypto.randomBytes(32),
        lineage: await bootstrapFor(list, device, [identity.lineage])
      })),
    secrets: () => ({ identity: identity.key, pairingSecret: identity.pairingSecret })
  })
  t.teardown(() => link.close())
  // The new device's swarm key is a's own; the member side's connection b names it
  const candidateSwarm = fakeSwarm({ publicKey: a.publicKey }, [a])
  const blind = fakeCandidate()
  const request = new LinkRequest(blind, candidateSwarm, link.link, {
    name: 'Lia’s iPhone', // a name given here is never sent: its type is
    platform,
    reachFor
  })
  t.teardown(() => request.close())
  return { a, b, link, request, blind, member, memberSwarm, candidateSwarm, identity, list }
}

const states = (emitter) => {
  const seen = []
  emitter.on('state', (view) => seen.push(view.state))
  return seen
}

const until = async (check, ms = 5000) => {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('not yet')
    await tick(10)
  }
}

test('should link a device in memory, from the request to the welcome', async (t) => {
  const w = await wired(t)
  const linkStates = states(w.link)
  const asked = states(w.request)
  w.request.start()
  const { userData, onadd } = w.blind.candidate
  t.ok(userData && onadd, 'it asked with its request')
  // The member: a request for another invite, one that doesn't open, one with keys of the wrong
  // size, then the real one
  w.link._onadd(requestFor(w.link, userData, null, { inviteId: crypto.randomBytes(32) }))
  w.link._onadd(requestFor(w.link, null))
  const { getEncoding } = require('../spec/schema')
  const c = require('compact-encoding')
  const Request = getEncoding('@capy/link-request')
  const short = c.encode(Request, {
    box: crypto.randomBytes(8),
    peer: crypto.randomBytes(32),
    name: 'x',
    platform: 'x',
    at: 1
  })
  w.link._onadd(requestFor(w.link, short))
  t.is(w.link.state, 'open', 'none of those took the link')
  const first = requestFor(w.link, userData, w.blind.candidate)
  w.link._onadd(first)
  t.is(w.link.state, 'taken')
  t.ok(first.answers[0].confirm, 'phase A: an intro, sealed to the request')
  t.alike(w.candidateSwarm.joined, [w.memberSwarm.keyPair.publicKey], 'it connects to the desk')
  // The same request again (DHT and connection): the same answer
  const again = requestFor(w.link, userData)
  w.link._onadd(again)
  t.ok(again.answers[0].confirm)
  await until(() => w.link.state === 'asked')
  await until(() => w.request.state === 'asked')
  // The new device by its type (it has no code before it has a writer), never a name;
  // the words device by its label
  t.is(c.decode(Request, userData).name, 'iPhone', 'the request carries the type, not the name')
  t.alike(w.link.view(), {
    state: 'asked',
    expires: w.link.expires,
    name: 'iPhone',
    platform: 'ios',
    code: '',
    slow: false
  })
  t.alike(w.request.view().other, { name: 'Mac · ybndrf', platform: 'darwin', code: 'ybndrf' })
  t.alike(w.request.view().device, { name: 'iPhone', platform: 'ios', code: '' })
  // A second hello is answered again, and a late intro changes nothing
  w.request._send({ t: 'hello', mac: '00'.repeat(32), device: '00'.repeat(32) })
  w.request._answered({ data: null })
  await tick()
  t.is(w.link.state, 'asked')

  const done = new Promise((resolve) => w.request.once('done', resolve))
  const writer = crypto.randomBytes(32)
  w.request.once('accepted', ({ identity }) => {
    t.ok(identity.equals(w.identity.key), 'the identity, after Accept only')
    w.request.writer(writer)
    w.request.writer(crypto.randomBytes(32)) // once only
  })
  w.link.accept()
  const joined = await done
  t.ok(joined.lineage && joined.account && joined.encryptionKey, 'the welcome')
  t.is(joined.by, 'Mac · ybndrf')
  await until(() => w.link.state === 'added')
  // Once it has a writer, both sides know its code: the one the list shows
  t.is(w.link.view().code, deviceCode(writer), 'the added device’s code, from its writer')
  t.is(w.request.view().device.code, deviceCode(writer))
  t.alike(asked.slice(0, 2), ['asking', 'connecting'])
  t.ok(linkStates.includes('accepting') && linkStates.includes('adding'))
  t.is(w.request.state, 'done')
  t.exception(() => w.link.accept(), /No device is waiting/)
  // Once added: any other request hears "used"; one that ends nothing more changes nothing
  const third = requestFor(w.link, userData)
  w.link._onadd(third)
  t.is(third.answers[0].deny, 2, 'used, for the same request too')
  const lateBlind = fakeCandidate()
  const late = new LinkRequest(lateBlind, fakeSwarm(crypto.keyPair()), w.link.link, {})
  t.teardown(() => late.close())
  late.start()
  const other = lateBlind.candidate.userData
  const fourth = requestFor(w.link, other)
  w.link._onadd(fourth)
  t.is(fourth.answers[0].deny, 2, 'used')
  w.link.decline()
  w.link.cancel()
  t.is(w.link.state, 'added')
})

test('should refuse what doesn’t keep to the protocol on either side', async (t) => {
  const w = await wired(t)
  w.request.start()
  const { userData } = w.blind.candidate
  w.link._onadd(requestFor(w.link, userData, w.blind.candidate))
  await until(() => w.link.state === 'asked')
  // The member: nothing that isn't an object, a hello with a wrong MAC, a writer before Accept
  await w.link._onmessage(null, w.b)
  await w.link._onmessage({ t: 'writer', key: '00'.repeat(32) }, w.b)
  t.is(w.link.state, 'asked')
  // The new device: nonsense, an accept with bad keys, a welcome before its time, a refusal it
  // doesn't know
  w.request._onmessage(null)
  w.request._onmessage({ t: 'accept', identity: 'zz', secret: 'zz' })
  w.request._onmessage({ t: 'welcome', account: '00'.repeat(32) })
  t.is(w.request.state, 'asked')
  // Raw bytes over the channel that are no JSON, or too many, are dropped
  const message = w.request.channel.messages[0]
  message.send(b4a.from('not json'))
  message.send(b4a.alloc(17 * 1024))
  await tick(50)
  t.is(w.link.state, 'asked', 'nothing changed')
  // A writer that isn't a key after Accept, then a bad welcome: the new device fails
  w.link.accept()
  await until(() => w.request.state === 'accepted')
  await w.link._onmessage({ t: 'writer', key: 'nope' }, w.b)
  t.is(w.link.state, 'accepting')
  w.request.state = 'joining'
  w.request._onmessage({ t: 'welcome', account: '00'.repeat(32), encryptionKey: 'x' })
  t.is(w.request.state, 'failed')
})

test('should fail the welcome when its proof isn’t for this device', async (t) => {
  for (const lineage of [42, 'zz', 'ab'.repeat(40), 'f'.repeat(20000)]) {
    const w = await wired(t)
    w.request.start()
    w.link._onadd(requestFor(w.link, w.blind.candidate.userData, w.blind.candidate))
    await until(() => w.request.state === 'asked')
    w.link.accept()
    await until(() => w.request.state === 'accepted')
    w.request.state = 'joining'
    const hex = '00'.repeat(32)
    w.request._onmessage({ t: 'welcome', account: hex, encryptionKey: hex, lineage })
    t.is(w.request.state, 'failed', `a lineage of ${String(lineage).slice(0, 8)}… is refused`)
  }
})

test('should say failed on both sides when adding the device fails', async (t) => {
  const w = await wired(t, { admit: () => Promise.reject(new Error('the account is closing')) })
  w.request.start()
  w.link._onadd(requestFor(w.link, w.blind.candidate.userData, w.blind.candidate))
  await until(() => w.link.state === 'asked')
  w.request.once('accepted', () => w.request.writer(crypto.randomBytes(32)))
  w.link.accept()
  await until(() => w.link.state === 'failed')
  await until(() => w.request.state === 'failed')
  t.pass('failed, and the new device hears so')
})

test('should refuse both devices, and tell a device that comes back why', async (t) => {
  const w = await wired(t)
  w.request.start()
  w.link._onadd(requestFor(w.link, w.blind.candidate.userData, w.blind.candidate))
  await until(() => w.link.state === 'asked')
  const blind = fakeCandidate()
  const second = new LinkRequest(blind, fakeSwarm(crypto.keyPair()), w.link.link, {})
  t.teardown(() => second.close())
  second.start()
  w.link._onadd(requestFor(w.link, blind.candidate.userData, blind.candidate))
  t.is(w.link.state, 'two')
  await until(() => second.state === 'two')
  await until(() => w.request.state === 'two')
  // The first request again: two, sealed
  const again = requestFor(w.link, w.blind.candidate.userData)
  w.link._onadd(again)
  t.ok(again.answers[0].confirm, 'it hears it too')
  // A device whose channel opens after the end is told why
  const { a, b } = await connection(t)
  w.link.first.peer = a.publicKey
  w.link._pairOn(b)
  w.link._pairOn(b) // once per connection
  const told = []
  const Protomux = require('protomux')
  const channel = Protomux.from(a).createChannel({
    protocol: 'capy/device-link',
    id: w.link.channelId,
    messages: [{ encoding: require('compact-encoding').raw, onmessage: (m) => told.push(m) }]
  })
  channel.open()
  await until(() => told.length > 0)
  t.alike(JSON.parse(b4a.toString(told[0])), { t: 'refuse', why: 'two' })
  // and a connection from any other key gets no channel
  const { a: a2, b: b2 } = await connection(t)
  w.link._pairOn(b2)
  const ch = Protomux.from(a2).createChannel({ protocol: 'capy/device-link', id: w.link.channelId })
  ch.open()
  await tick(50)
  t.ok(ch.closed || !ch.opened, 'no channel for another key')
})

test('should deny a late request on a link that ended, with its reason', async (t) => {
  for (const [end, status] of [
    ['cancel', 1],
    ['expire', 3]
  ]) {
    const w = await wired(t)
    if (end === 'cancel') w.link.cancel()
    else w.link._expire()
    w.request.start()
    const late = requestFor(w.link, w.blind.candidate.userData, w.blind.candidate)
    w.link._onadd(late)
    t.is(late.answers[0].deny, status)
    await until(() => w.request.ended)
    t.is(w.request.state, end === 'cancel' ? 'cancelled' : 'expired')
  }
  // A link whose time ran out while nobody had asked: its first request finds it expired
  const w = await wired(t)
  w.link.expires = Date.now() - 1
  w.request.start()
  const late = requestFor(w.link, w.blind.candidate.userData)
  w.link._onadd(late)
  t.is(late.answers[0].deny, 3)
  t.is(w.link.state, 'expired')
  // and an accept after its time
  const x = await wired(t)
  x.request.start()
  x.link._onadd(requestFor(x.link, x.blind.candidate.userData, x.blind.candidate))
  await until(() => x.link.state === 'asked')
  x.link.expires = Date.now() - 1
  t.exception(() => x.link.accept(), /This link has expired/)
  t.is(x.link.state, 'expired')
  await until(() => x.request.state === 'expired')
})

test('should keep a second device out after Accept, with "used"', async (t) => {
  const w = await wired(t, {
    admit: () => new Promise(noop) // still adding
  })
  w.request.start()
  w.link._onadd(requestFor(w.link, w.blind.candidate.userData, w.blind.candidate))
  await until(() => w.link.state === 'asked')
  w.link.accept()
  const blind = fakeCandidate()
  const second = new LinkRequest(blind, fakeSwarm(crypto.keyPair()), w.link.link, {})
  t.teardown(() => second.close())
  second.start()
  const late = requestFor(w.link, blind.candidate.userData, blind.candidate)
  w.link._onadd(late)
  t.is(late.answers[0].deny, 2)
  await until(() => second.state === 'used')
  t.is(w.link.state, 'accepting', 'the first goes on')
})

test('should end a request by itself: an expired invite, the link’s time, Cancel', async (t) => {
  // An invite whose time is up asks nothing at all
  const { invite } = BlindPairing.createInvite(crypto.randomBytes(32), { expires: Date.now() - 1 })
  const link = 'capy://device/' + require('z32').encode(invite)
  t.ok(inviteOf(link))
  const blind = fakeCandidate()
  const old = new LinkRequest(blind, fakeSwarm(crypto.keyPair()), link, {})
  old.start()
  t.is(old.state, 'expired')
  t.absent(blind.candidate, 'nothing asked')
  // One that ends while it waits
  const { invite: soon } = BlindPairing.createInvite(crypto.randomBytes(32), {
    expires: Date.now() + 1500
  })
  const b2 = fakeCandidate()
  const waiting = new LinkRequest(b2, fakeSwarm(crypto.keyPair()), inviteLink(soon), {})
  waiting.start()
  await until(() => waiting.state === 'expired')
  t.ok(b2.candidate.closed, 'its ask closed')
  // A refusal blind-pairing doesn't name changes nothing; Cancel ends it
  const b3 = fakeCandidate()
  const third = new LinkRequest(b3, fakeSwarm(crypto.keyPair()), inviteLink(soon), {})
  third.expires = 0
  third.start()
  b3.candidate.request.emit('rejected', { code: 'SOMETHING' })
  t.is(third.state, 'asking')
  third.writer(crypto.randomBytes(32)) // not accepted: nothing
  await third.close()
  t.is(third.state, 'cancelled')
  // An answer that isn't sealed to it, or isn't an intro, does nothing; "two" ends it
  const b4 = fakeCandidate()
  const fourth = new LinkRequest(b4, fakeSwarm(crypto.keyPair()), inviteLink(soon), {})
  fourth.expires = 0
  fourth.start()
  fourth._answered({ data: crypto.randomBytes(80) })
  fourth._answered({ data: crypto.encrypt(b4a.from('{"kind":"other"}'), fourth.box.publicKey) })
  fourth._answered({ data: crypto.encrypt(b4a.from('[1'), fourth.box.publicKey) })
  t.is(fourth.state, 'asking')
  fourth._answered({ data: crypto.encrypt(b4a.from('{"kind":"two"}'), fourth.box.publicKey) })
  t.is(fourth.state, 'two')
  t.exception(() => fourth.retry(), /Nothing to try again/)
})

test('should try again after it can’t reach the other device, while the link lives', async (t) => {
  const w = await wired(t, { reachFor: 1 })
  w.candidateSwarm.connections.clear() // no connection yet
  w.request.start()
  w.link._onadd(requestFor(w.link, w.blind.candidate.userData, w.blind.candidate))
  await until(() => w.request.state === 'cantreach')
  // A connection from another key is not the one
  const other = await connection(t)
  w.request._connected(other.a)
  t.is(w.request.channel, null)
  // Try again: phase B anew, and the connection comes
  w.request.reachFor = 60000
  w.request.retry()
  t.is(w.request.state, 'connecting')
  t.ok(w.candidateSwarm.left.length === 1, 'it left the peer before joining it again')
  w.candidateSwarm.emit('connection', w.a)
  await until(() => w.request.state === 'asked')
  w.request._connected(w.a) // its channel is open already
  // And after its time, Try again says expired
  const x = await wired(t, { reachFor: 1 })
  x.candidateSwarm.connections.clear()
  x.request.start()
  x.link._onadd(requestFor(x.link, x.blind.candidate.userData, x.blind.candidate))
  await until(() => x.request.state === 'cantreach')
  x.request.expires = Date.now() - 1
  x.request.retry()
  t.is(x.request.state, 'expired')
})

test('should say when a wait for the other device is slow, on either side', async (t) => {
  // Each wait that hangs on the other device says so once it lasts reachFor, and the
  // answer that comes after still moves it on, slow no more
  let added = null
  const w = await wired(t, {
    reachFor: 30,
    linkReach: 30,
    admit: async ({ device }) => {
      await new Promise((resolve) => (added = resolve)) // the account takes its time
      return {
        key: crypto.randomBytes(32),
        encryptionKey: crypto.randomBytes(32),
        lineage: await bootstrapFor(w.list, device, [w.identity.lineage])
      }
    }
  })
  const seen = { link: [], request: [] }
  w.link.on('state', (view) => seen.link.push(view.state + (view.slow ? ' slow' : '')))
  w.request.on('state', (view) => seen.request.push(view.state + (view.slow ? ' slow' : '')))
  w.candidateSwarm.connections.clear() // no connection yet: phase B waits
  // The new device: nobody answers its request
  w.request.start()
  t.is(w.request.view().slow, false)
  await until(() => w.request.slow)
  t.alike(seen.request, ['asking', 'asking slow'], 'still asking, and slow')
  // The answer comes: found, and slow no more; the words device waits for its hello
  w.link._onadd(requestFor(w.link, w.blind.candidate.userData, w.blind.candidate))
  t.is(w.request.state, 'connecting')
  t.is(w.request.slow, false)
  await until(() => w.link.slow)
  t.is(w.link.state, 'taken', 'the words device still waits, and says it is slow')
  t.alike(w.link.view().slow, true)
  // The connection comes: asked on both, slow no more
  await until(() => w.request.state === 'cantreach')
  w.request.reachFor = 60000
  w.request.retry()
  w.candidateSwarm.emit('connection', w.a)
  await until(() => w.link.state === 'asked' && w.request.state === 'asked')
  t.is(w.link.slow, false)
  // Accept: the new device takes its time to say its writer, then the account its time to add it
  let accepted = false
  w.request.once('accepted', () => (accepted = true))
  w.link.accept()
  await until(() => accepted)
  await until(() => w.link.slow)
  t.is(w.link.state, 'accepting', 'Accept, and no writer yet: slow')
  w.request.reachFor = 30
  w.request.writer(crypto.randomBytes(32))
  await until(() => w.link.state === 'adding')
  t.is(w.link.slow, false)
  await until(() => w.request.slow)
  t.is(w.request.state, 'joining', 'no welcome yet: slow')
  added()
  await until(() => w.request.state === 'done')
  t.is(w.request.slow, false, 'in')
  await until(() => w.link.state === 'added')
  t.ok(seen.link.includes('taken slow') && seen.link.includes('accepting slow'))
  t.ok(seen.request.includes('joining slow'))
})

test('should say who it is with a MAC of this connection only', async (t) => {
  const secret = crypto.randomBytes(32)
  const hash = crypto.randomBytes(64)
  t.ok(macOf(secret, hash).equals(macOf(secret, hash)))
  t.absent(macOf(secret, hash).equals(macOf(crypto.randomBytes(32), hash)))
  t.absent(channelIdOf(secret).equals(macOf(secret, hash)))
  // a hello with another connection's MAC is not taken
  const w = await wired(t)
  w.request.start()
  w.link._onadd(requestFor(w.link, w.blind.candidate.userData))
  const fake = { handshakeHash: crypto.randomBytes(64) }
  await w.link._onmessage({ t: 'hello', mac: '00'.repeat(32), device: '11'.repeat(32) }, fake)
  await w.link._onmessage({ t: 'hello', mac: 'nope', device: '11'.repeat(32) }, fake)
  t.is(w.link.state, 'taken', 'still waiting for the real one')
})

function inviteLink(invite) {
  return 'capy://device/' + require('z32').encode(invite)
}

function noop() {}

test('should take the odd cases on both sides calmly', async (t) => {
  const Protomux = require('protomux')
  const c = require('compact-encoding')
  const { getEncoding } = require('../spec/schema')
  const w = await wired(t, { platform: '' })
  w.request.start()
  t.is(w.request.view().device.name, 'Device', 'a device that says no platform')
  // A request with a name of its own (an app from before said its host name) and an odd
  // platform, as a modified app sends it: the name is never shown, the type is
  const Request = getEncoding('@capy/link-request')
  const userData = c.encode(Request, {
    ...c.decode(Request, w.blind.candidate.userData),
    name: 'Lias-MacBook-Pro',
    platform: 'ios-simulator\u0001'
  })
  w.link._onadd(requestFor(w.link, userData, w.blind.candidate))
  t.alike([w.link.view().name, w.link.view().platform], ['iPhone', 'iossimulator'])
  await until(() => w.link.state === 'asked')
  w.link._set('asked') // the same state again: said once
  w.request._set('asked')
  // A second channel on the same connection is no channel: each side keeps its one
  const mux = Protomux.from(w.b)
  w.link._open(w.b, mux) // open already: nothing
  const kept = w.link.channel
  w.link.channel = null
  w.link._open(w.b, mux)
  t.is(w.link.channel, null, 'Protomux opens no second one')
  w.link.channel = kept
  const mine = w.request.channel
  w.request.channel = null
  w.request._connected(w.a)
  t.is(w.request.channel, null)
  w.request.channel = mine
  // A listener that throws never reaches Protomux
  w.request.once('accepted', () => {
    throw new Error('a listener that throws')
  })
  w.link.accept()
  await until(() => w.request.state === 'accepted')
  // An intro after the end, or one with no name
  w.link.decline()
  w.link._expire() // ended: nothing more
  await until(() => w.request.ended)
  w.request._answered({ data: null })
  const fresh = new LinkRequest(fakeCandidate(), fakeSwarm(crypto.keyPair()), w.link.link, {})
  t.teardown(() => fresh.close())
  fresh.expires = 0
  const intro = {
    kind: 'intro',
    peer: '00'.repeat(32),
    secret: '11'.repeat(32),
    name: '',
    platform: ''
  }
  fresh._answered({ data: crypto.encrypt(b4a.from(JSON.stringify(intro)), fresh.box.publicKey) })
  t.is(fresh.other.name, 'Unnamed device', 'a words device that gives no name nor code')
  // A second intro, or one sealed to a request that ended, changes nothing
  const named = { ...intro, name: 'Other' }
  fresh._answered({ data: crypto.encrypt(b4a.from(JSON.stringify(named)), fresh.box.publicKey) })
  t.is(fresh.other.name, 'Unnamed device', 'the first intro stays')
  const late = crypto.encrypt(b4a.from(JSON.stringify(named)), w.request.box.publicKey)
  w.request._answered({ data: late })
  t.is(w.request.other.name, 'Mac · ybndrf', 'and an ended request keeps its own')
  // A words device from before 1.0.12 gives a name and no code; a code that is none is no code
  const older = new LinkRequest(fakeCandidate(), fakeSwarm(crypto.keyPair()), w.link.link, {})
  t.teardown(() => older.close())
  const before = { ...intro, name: 'Desk', platform: 'darwin', code: 'NOT-A-CODE' }
  older._answered({ data: crypto.encrypt(b4a.from(JSON.stringify(before)), older.box.publicKey) })
  t.alike(older.other, { name: 'Desk', platform: 'darwin', code: '' })
  // A link with no time on it never ends by itself
  const { invite } = BlindPairing.createInvite(crypto.randomBytes(32))
  const forever = new LinkRequest(
    fakeCandidate(),
    fakeSwarm(crypto.keyPair()),
    inviteLink(invite),
    {}
  )
  t.is(forever.expires, 0)
  forever.start()
  t.is(forever._timer, null)
  await forever.close()
})
