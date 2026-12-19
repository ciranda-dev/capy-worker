const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const createTestnet = require('hyperdht/testnet')
const DHT = require('hyperdht')
const Hyperswarm = require('hyperswarm')
const Presence = require('../workers/lib/presence')
const { KnownPeers } = require('../workers/lib/peers')
const { newIdentity } = require('./helpers')

// A call rings a member whose link to the caller dropped (reported on 1.0.18: a call from the
// phone rang the desktop only after about 30 s, or not at all). Real swarms on a local hyperdht testnet, as test/finding.js runs them: a
// desktop and a phone of two people in a room, each with the room's presence and the devices it
// keeps connected (peers.js, as account.js wires it). Their link drops and every dial between them
// is lost for a while, as a phone in the background or a network that changed loses them; the
// swarm dials again a few times and then waits 10 minutes (hyperswarm lib/retry-timer.js), and
// the room's topic is looked up again only every 10 minutes too (discovery.js). The way is open
// again, the phone starts a call, and the time until the desktop's presence has it in the call,
// the moment its window rings, is measured with and without the look at the call's start
// (account-calls.js joinCall: live.room.lookAgain(), the docs' discovery.refresh())

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(fn, ms) {
  const deadline = Date.now() + ms
  while (!fn()) {
    if (Date.now() > deadline) return false
    await sleep(20)
  }
  return true
}

// Hyperswarm's steps between dials to a device that failed (about 1, 5 and 15 s), made short;
// the last one, 10 minutes, as it is (test/finding.js)
const BACKOFFS = [100, 200, 400, 10 * 60 * 1000]

// The swarm's own dials to `to` fail while `cut.on`, as a hole-punch that timed out does
function cutOf(to) {
  return {
    to,
    on: false,
    dials: 0,
    failed: 0,
    at: 0,
    dial(socket) {
      this.dials++
      this.at = Date.now()
      if (!this.on) return
      this.failed++
      const err = new Error('Holepunching probe did not finish in time')
      err.code = 'HOLEPUNCH_PROBE_TIMEOUT'
      socket.destroy(err)
    }
  }
}

function swarmOf(t, bootstrap, { cut, ...opts }) {
  const dht = new DHT({ bootstrap, host: '127.0.0.1' })
  const connect = dht.connect.bind(dht)
  dht.connect = (key, options) => {
    const socket = connect(key, options)
    if (options && options.keyPair && b4a.equals(key, cut.to)) cut.dial(socket)
    return socket
  }
  const swarm = new Hyperswarm({ dht, backoffs: BACKOFFS, jitter: 0, ...opts })
  swarm.on('connection', (socket) => socket.on('error', noop))
  t.teardown(() => swarm.destroy(), { order: 1 })
  return swarm
}

function linkedTo(swarm, other) {
  for (const socket of swarm.connections) {
    if (b4a.equals(socket.remotePublicKey, other.keyPair.publicKey)) return true
  }
  return false
}

// The phone's key is the larger, so its device is the one that keeps the desktop's connected
// (peers.js initiates): the desktop never dials the phone by key, as half of all pairs are
async function pair(t) {
  const { bootstrap } = await createTestnet(3, (fn) => t.teardown(fn, { order: 3 }))
  const [phone, desktop] = [crypto.keyPair(), crypto.keyPair()].sort((x, y) =>
    b4a.compare(y.publicKey, x.publicKey)
  )
  const keys = { phone, desktop }
  const cuts = { phone: cutOf(desktop.publicKey), desktop: cutOf(phone.publicKey) }
  const ids = { phone: await newIdentity(), desktop: await newIdentity() }
  const members = new Set([ids.phone.hex, ids.desktop.hex])
  const room = crypto.randomBytes(32)
  const keySecret = crypto.randomBytes(32)
  const people = {}
  for (const name of ['desktop', 'phone']) {
    const swarm = swarmOf(t, bootstrap, { keyPair: keys[name], cut: cuts[name] })
    const presence = new Presence(swarm, { identity: ids[name], members, keySecret })
    const known = new KnownPeers(swarm)
    presence.on('member', (peer, key) => known.seen('room', peer.userData.remotePublicKey, key))
    known.openRoom('room')
    t.teardown(async () => {
      await known.close()
      await presence.close()
    })
    presence.open(room)
    const discovery = swarm.join(room)
    await discovery.flushed()
    people[name] = { swarm, presence, known, id: ids[name], discovery }
  }
  const { desktop: d, phone: p } = people
  t.ok(
    await until(() => d.presence.online.has(p.id.hex) && p.presence.online.has(d.id.hex), 20000),
    'the desktop and the phone in the room, connected'
  )
  t.ok(
    await until(() => p.known.joined.has(b4a.toString(desktop.publicKey, 'hex')), 10000),
    "the phone's device keeps the desktop's connected (peers.js)"
  )
  return { desktop: d, phone: p, cuts }
}

// Their link drops and the network loses every dial between them, until the swarm stops dialing
async function dropApart(t, { desktop, phone, cuts }) {
  cuts.phone.on = cuts.desktop.on = true
  for (const socket of [...desktop.swarm.connections]) socket.destroy()
  for (const socket of [...phone.swarm.connections]) socket.destroy()
  t.ok(await until(() => !desktop.presence.online.has(phone.id.hex), 10000), 'their link drops')
  const quiet = () => cuts.phone.failed >= 3 && Date.now() - cuts.phone.at > 1500
  t.ok(await until(quiet, 20000), "the phone's swarm dialed the desktop again, then stopped")
  cuts.phone.on = cuts.desktop.on = false // the way between them is open again
}

// Resolves with the ms from now until the desktop has the phone's call, or null after `ms`
function rings(desktop, phone, ms) {
  const from = Date.now()
  return until(() => desktop.presence.call.has(phone.id.hex), ms).then((ok) =>
    ok ? Date.now() - from : null
  )
}

test('a call reaches a member that is connected at once', async (t) => {
  t.timeout(60000)
  const { desktop, phone } = await pair(t)
  const ringing = rings(desktop, phone, 10000)
  phone.presence.callState.joinCall()
  const ms = await ringing
  t.ok(ms !== null && ms < 2000, 'the desktop has the call within 2 s')
  t.comment('connected: the desktop had the call ' + ms + ' ms after it started')
})

test('a call started without looking again never reaches a member whose link dropped', async (t) => {
  t.timeout(90000)
  const call = await pair(t)
  const { desktop, phone, cuts } = call
  await dropApart(t, call)
  const dials = cuts.phone.dials + cuts.desktop.dials
  const ringing = rings(desktop, phone, 15000)
  phone.presence.callState.joinCall() // as before: only the call's state, to the links there are
  t.is(await ringing, null, 'the desktop still has no call 15 s later')
  t.is(cuts.phone.dials + cuts.desktop.dials, dials, 'nobody dialed: the next look is minutes away')
  t.absent(linkedTo(phone.swarm, desktop.swarm), 'they stay apart')
  t.comment('link dropped, no look: nothing reached the desktop in 15 s (Hyperswarm: 10 min)')
})

test('a call that starts looks the room up again, and reaches a member whose link dropped', async (t) => {
  t.timeout(90000)
  const call = await pair(t)
  const { desktop, phone } = call
  await dropApart(t, call)
  const ringing = rings(desktop, phone, 15000)
  // account-calls.js joinCall, for a call that starts: live.room.lookAgain(), then the call's state
  phone.discovery.refresh().catch(noop)
  phone.presence.callState.joinCall()
  const ms = await ringing
  t.ok(ms !== null && ms < 5000, 'the desktop has the call within 5 s')
  t.ok(linkedTo(phone.swarm, desktop.swarm), 'linked again by the look')
  t.comment('link dropped, looked again at the start: the desktop had the call after ' + ms + ' ms')
})

function noop() {}
