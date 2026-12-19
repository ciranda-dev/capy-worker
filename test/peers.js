const test = require('brittle')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const createTestnet = require('hyperdht/testnet')
const DHT = require('hyperdht')
const Hyperswarm = require('hyperswarm')
const { KnownPeers, PER_ROOM, MAX, MAX_AGE } = require('../workers/lib/peers')

// Workers/lib/peers.js: the devices of your rooms' members, kept connected with the
// Pear docs' swarm.joinPeer, without a topic lookup

function fakeSwarm() {
  // the largest key there is: this side dials every device of these tests but one
  const swarm = { joined: new Set(), keyPair: { publicKey: b4a.alloc(32, 0xff) }, log: [] }
  swarm.joinPeer = (key) => {
    swarm.joined.add(b4a.toString(key, 'hex'))
    swarm.log.push(['join', b4a.toString(key, 'hex')])
  }
  swarm.leavePeer = (key) => {
    swarm.joined.delete(b4a.toString(key, 'hex'))
    swarm.log.push(['leave', b4a.toString(key, 'hex')])
  }
  return swarm
}

const who = (n) => n.toString(16).padStart(64, '0')
const device = (n) => b4a.from(who(n + 1000), 'hex')
const hexOf = (n) => who(n + 1000)

async function tmpFile(t) {
  return path.join(await t.tmp(), 'identity', 'peers.json')
}

test('a member device is joined while its room is open, and let go with it', async (t) => {
  const swarm = fakeSwarm()
  let now = 1000
  const peers = new KnownPeers(swarm, { now: () => now })
  peers.seen('room1', device(1), who(1))
  t.is(swarm.joined.size, 0, 'not while its room is not open')
  peers.openRoom('room1')
  t.ok(swarm.joined.has(hexOf(1)), 'joined once the room is open')
  peers.seen('room1', device(1), who(1)) // seen again: once
  t.is(swarm.log.length, 1)

  peers.seen('room1', swarm.keyPair.publicKey, who(9))
  t.absent(swarm.joined.has(b4a.toString(swarm.keyPair.publicKey, 'hex')), 'never this device')
  const larger = b4a.alloc(32, 0xff)
  larger[31] = 0xfe
  const bigger = fakeSwarm()
  bigger.keyPair = { publicKey: b4a.alloc(32, 0) }
  const smaller = new KnownPeers(bigger)
  smaller.openRoom('room1')
  smaller.seen('room1', larger, who(5))
  t.is(bigger.joined.size, 0, 'a device with the larger key is the one that dials')
  t.is(smaller.rooms.get('room1').size, 1, 'and is kept all the same')
  await smaller.close()
  peers.seen('room1', 'not a key', who(2))
  peers.seen('room1', device(2), 'not hex')
  t.is(swarm.joined.size, 1, 'only proven keys')

  // The same device in two rooms stays while one of them keeps it
  peers.openRoom('room2')
  now++
  peers.seen('room2', device(1), who(1))
  peers.dropRoom('room1')
  t.ok(swarm.joined.has(hexOf(1)), 'room2 still has it')
  peers.dropRoom('room2')
  t.absent(swarm.joined.has(hexOf(1)), 'let go with the last room')
  peers.dropRoom('room3') // none: nothing happens

  await peers.close()
  await peers.close() // once
  peers.openRoom('room1')
  peers.seen('room1', device(3), who(3))
  t.is(swarm.joined.size, 0, 'nothing after closing')
})

test("a person's device under a new key takes the place of its old one in a room", async (t) => {
  // The swarm's key is made anew at each start of the app: the phone's file held eight keys of
  // one person's device in one room, from its last eight starts, and dialed every one of them
  const swarm = fakeSwarm()
  let now = 1000
  const peers = new KnownPeers(swarm, { now: () => now })
  peers.openRoom('r')
  peers.openRoom('q')
  for (let start = 0; start < 8; start++) {
    now++
    peers.seen('r', device(start), who(1))
  }
  peers.seen('r', device(50), who(2)) // someone else's
  peers.seen('q', device(60), who(1)) // the same person in another room
  t.alike([...peers.rooms.get('r').keys()].sort(), [hexOf(7), hexOf(50)].sort(), 'their newest')
  t.alike([...swarm.joined].sort(), [hexOf(7), hexOf(50), hexOf(60)].sort(), 'only those dialed')
  t.ok(
    swarm.log.some(([what, hex]) => what === 'leave' && hex === hexOf(6)),
    'the old let go'
  )

  // one seen as of earlier than the newest (a list read back out of order) stays out
  now = 500
  peers.seen('r', device(3), who(1))
  t.absent(peers.rooms.get('r').has(hexOf(3)))
  t.ok(peers.rooms.get('r').has(hexOf(7)))
  await peers.close()
})

test('the people a room keeps out, you blocked or who left go', async (t) => {
  const swarm = fakeSwarm()
  const peers = new KnownPeers(swarm)
  peers.openRoom('r')
  peers.seen('r', device(1), who(1))
  peers.seen('r', device(2), who(2))
  peers.keepOnly('r', () => true)
  t.is(swarm.joined.size, 2, 'nobody to drop: nothing changes')
  peers.keepOnly('r', (key) => key !== who(2))
  t.alike([...swarm.joined], [hexOf(1)])
  t.ok(
    swarm.log.some(([what, hex]) => what === 'leave' && hex === hexOf(2)),
    'leavePeer'
  )
  peers.keepOnly('nowhere', () => false) // a room it doesn't know
  await peers.close()
  t.is(swarm.joined.size, 0, 'closing lets every device go')
})

test('light: the most recent PER_ROOM per room, MAX in all, none too old', async (t) => {
  const swarm = fakeSwarm()
  let now = MAX_AGE
  const peers = new KnownPeers(swarm, { now: () => now })
  for (let room = 0; room < 6; room++) {
    peers.openRoom('room' + room)
    for (let n = 0; n < PER_ROOM + 2; n++) {
      now++
      peers.seen('room' + room, device(room * 100 + n), who(room * 100 + n))
    }
  }
  t.is(peers.rooms.get('room0').size, PER_ROOM, 'each room keeps its most recent')
  t.absent(peers.rooms.get('room0').has(hexOf(0)), 'the oldest of a room went')
  t.is(swarm.joined.size, MAX, 'MAX joined in all')
  t.ok(swarm.joined.has(hexOf(500 + PER_ROOM + 1)), 'the newest are')
  t.absent(swarm.joined.has(hexOf(2)), 'the older ones are not')

  // Not seen for MAX_AGE: let go at the next change
  now += MAX_AGE
  peers.seen('room0', device(999), who(999))
  t.alike([...peers.rooms.keys()], ['room0'])
  t.alike([...swarm.joined], [hexOf(999)])
  await peers.close()
})

test('kept in a file, checked when read again', async (t) => {
  const file = await tmpFile(t)
  const swarm = fakeSwarm()
  const peers = new KnownPeers(swarm, { file })
  await peers.load() // none yet
  peers.openRoom('r')
  peers.seen('r', device(1), who(1))
  await peers.close()
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  t.is(saved.rooms.r[0].device, hexOf(1))
  t.is(saved.rooms.r[0].who, who(1))
  if (typeof Bare === 'undefined' && process.platform !== 'win32') {
    t.is(fs.statSync(file).mode & 0o777, 0o600, 'for this device only')
  }

  // Written as it changes, a moment later
  const later = new KnownPeers(fakeSwarm(), { file })
  await later.load()
  later.openRoom('r')
  t.ok(later.swarm.joined.has(hexOf(1)), 'a restart dials it at once')
  later.seen('r', device(2), who(2))
  later.seen('r', device(3), who(3)) // one write for both
  await new Promise((resolve) => setTimeout(resolve, 1300))
  t.is(JSON.parse(fs.readFileSync(file, 'utf8')).rooms.r.length, 3, 'written by itself')
  await later.close()

  // What isn't one is left out
  fs.writeFileSync(
    file,
    JSON.stringify({
      rooms: {
        r: [
          { device: hexOf(4), who: who(4), at: Date.now() },
          { device: hexOf(4), who: who(4), at: 1 }, // an older copy
          { device: hexOf(9), who: who(4), at: 1 }, // the same person's key of an earlier start
          { device: 'x', who: who(5), at: 1 },
          { device: hexOf(6), who: 'x', at: 1 },
          { device: hexOf(7), who: who(7), at: 'soon' },
          null
        ],
        'not a room id!': [{ device: hexOf(8), who: who(8), at: Date.now() }],
        q: 'nothing'
      }
    })
  )
  const checked = new KnownPeers(fakeSwarm(), { file })
  await checked.load()
  t.alike([...checked.rooms.keys()], ['r'])
  t.alike([...checked.rooms.get('r').keys()], [hexOf(4)])
  await checked.close()

  fs.writeFileSync(file, 'not json')
  const broken = new KnownPeers(fakeSwarm(), { file })
  await broken.load()
  t.is(broken.rooms.size, 0, 'a broken file is none')
  fs.writeFileSync(file, 'null')
  await broken.load()
  t.is(broken.rooms.size, 0)
  await broken.close()

  // A folder taken away while it writes (an erase going on): nothing breaks
  const gone = new KnownPeers(fakeSwarm(), { file: path.join(file, 'in-a-file', 'peers.json') })
  gone.openRoom('r')
  gone.seen('r', device(1), who(1))
  await gone.close()
  t.pass('a write that fails is let be')

  const memory = new KnownPeers(fakeSwarm())
  await memory.load()
  await memory.close()
  t.pass('without a file, in memory only')
})

test('a member device comes back after a restart without a topic lookup', async (t) => {
  const { bootstrap } = await createTestnet(3, (fn) => t.teardown(fn, { order: 2 }))
  const swarm = (keyPair) => {
    const one = new Hyperswarm({ keyPair, dht: new DHT({ bootstrap, host: '127.0.0.1' }) })
    t.teardown(() => one.destroy(), { order: 1 })
    return one
  }
  const connected = (one, key) =>
    new Promise((resolve) => {
      const check = () => {
        for (const socket of one.connections) {
          if (b4a.equals(socket.remotePublicKey, key)) return resolve(socket)
        }
        one.once('connection', check)
      }
      check()
    })
  // Ana's key is the larger: hers is the side that dials (peers.js)
  const [aKeys, bKeys] = [crypto.keyPair(), crypto.keyPair()].sort((x, y) =>
    b4a.compare(y.publicKey, x.publicKey)
  )
  const file = await tmpFile(t)

  // Bruno's device is up, listening as Hyperswarm does for its own key (no topic joined)
  let bruno = swarm(bKeys)
  await bruno.listen()
  bruno.on('connection', (socket) => socket.on('error', () => {}))

  // Ana's app met it in a room, and keeps it
  let ana = swarm(aKeys)
  ana.on('connection', (socket) => socket.on('error', () => {}))
  let peers = new KnownPeers(ana, { file })
  peers.openRoom('room')
  peers.seen('room', bKeys.publicKey, who(1))
  await connected(ana, bKeys.publicKey)
  t.pass('joined: connected by key')

  // Bruno's app restarts: Ana's swarm dials it again by itself
  await bruno.destroy()
  bruno = swarm(bKeys)
  await bruno.listen()
  bruno.on('connection', (socket) => socket.on('error', () => {}))
  await connected(ana, bKeys.publicKey)
  t.pass('and connected again after the other one restarted')

  // Ana's app restarts: the file dials Bruno at once, still with no topic
  await peers.close()
  await ana.destroy()
  ana = swarm(aKeys)
  ana.on('connection', (socket) => socket.on('error', () => {}))
  peers = new KnownPeers(ana, { file })
  await peers.load()
  peers.openRoom('room')
  await connected(ana, bKeys.publicKey)
  t.is(ana.topics().next().done, true, 'with no topic joined at all')
  await peers.close()
})
