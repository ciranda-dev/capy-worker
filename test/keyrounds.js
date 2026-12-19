// Asking for the message keys this device misses in rounds: the newest first, at most
// what a member's device looks up at once, again until each comes or nobody has it
const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { EventEmitter } = require('events')
const Corestore = require('corestore')
const Room = require('../workers/lib/room')
const Presence = require('../workers/lib/presence')
const { KeyStore } = require('../workers/lib/shred')
const { KeyRounds, wireKeys, ROUND } = require('../workers/lib/keyrounds')
const { TOPIC, createSwarms, waitFor, newIdentity, linkKeys } = require('./helpers')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const PRESENCE_TOPIC = b4a.from(TOPIC, 'hex')

async function until(fn, what = 'it', ms = 30000) {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > ms) throw new Error('timed out waiting for ' + what)
    await sleep(20)
  }
}

// Message ids as Room#addMessage makes them, oldest first
function idsOf(count) {
  return Array.from({ length: count }, (_, i) => String(1000 + i).padStart(15, '0') + '-0a0b0c0d')
}

const newestFirst = (ids) => [...ids].sort().reverse()

test('should ask newest first, in rounds, and go on once the answers stop coming', async (t) => {
  const ids = idsOf(1200)
  const missing = new Set(ids)
  const asked = []
  const rounds = new KeyRounds({
    missing: () => [...missing],
    ask: (list) => asked.push(list),
    gap: 30,
    quiet: 30,
    wait: 60000
  })
  t.teardown(() => rounds.close())
  rounds.kick()
  rounds.kick() // one round, however often
  await until(() => asked.length === 1, 'the first round')
  t.is(asked[0].length, ROUND, 'at most what a member looks up at once')
  t.alike(asked[0], newestFirst(ids).slice(0, ROUND), 'the newest first')

  // The answers come: the next round goes once they stop, long before `wait`
  const started = Date.now()
  rounds.answered(['000000000000001-ffffffff']) // not this round's: nothing changes
  for (const id of asked[0].slice(0, 300)) missing.delete(id)
  rounds.answered(asked[0].slice(0, 300))
  await until(() => asked.length === 2, 'the second round')
  t.ok(Date.now() - started < 5000)
  t.alike(asked[1], newestFirst(ids).slice(ROUND, 2 * ROUND), 'the next newest')
  t.is(rounds._tried.get(asked[0][400]).tries, 1, 'what nobody answered waits a while')
  t.absent(asked[1].includes(asked[0][400]))

  for (const id of asked[1]) missing.delete(id)
  rounds.answered(asked[1])
  await until(() => asked.length === 3, 'the third round')
  t.alike(asked[2], newestFirst(ids).slice(2 * ROUND), 'and the oldest last')
  t.is(rounds.rounds, 3)
})

test('should back off a key nobody answers, stop, and start again on a new connection', async (t) => {
  const [first, second] = idsOf(2)
  const missing = new Set([first, second])
  const asked = []
  const rounds = new KeyRounds({
    missing: () => [...missing],
    ask: (list) => {
      asked.push({ at: Date.now(), list })
      return 1
    },
    gap: 0,
    quiet: 0,
    wait: 40,
    tries: 3
  })
  t.teardown(() => rounds.close())
  rounds.kick()
  await until(() => asked.length === 3, 'three tries', 5000)
  t.ok(asked[2].at - asked[1].at > asked[1].at - asked[0].at - 5, 'each wait longer')
  await sleep(600)
  t.is(asked.length, 3, 'then it stops')
  t.is(rounds._timer, null, 'and nothing waits')
  t.is(rounds._tried.get(first).tries, 3)

  // A member's device connects: asked for again, from the first try
  rounds.reset()
  await until(() => asked.length === 4, 'asked again')
  t.alike(asked[3].list, [second, first])
  // One answered meanwhile is forgotten
  missing.delete(second)
  rounds.answered([second])
  await until(() => rounds._tried.get(first)?.tries === 1, 'the next round')
  t.absent(rounds._tried.has(second))
  t.absent(rounds._askedAt.has(second))
})

test('should ask for nothing while no member is connected, and count no try', async (t) => {
  const missing = idsOf(3)
  let calls = 0
  const rounds = new KeyRounds({
    missing: () => [...missing],
    ask: () => {
      calls++
      return 0
    },
    gap: 0
  })
  t.teardown(() => rounds.close())
  rounds.kick()
  await until(() => calls === 1, 'a round')
  await sleep(50)
  t.is(calls, 1)
  t.is(rounds.rounds, 0)
  t.is(rounds._tried.size, 0)
  t.is(rounds._timer, null, 'the next connection starts them')
})

test('should put what the view shows locked first, whatever its tries, at most every so often', async (t) => {
  const ids = idsOf(600)
  const missing = new Set(ids)
  const asked = []
  const rounds = new KeyRounds({
    missing: () => [...missing],
    ask: (list) => asked.push(list),
    gap: 0,
    quiet: 0,
    wait: 30,
    tries: 1,
    seen: 300
  })
  t.teardown(() => rounds.close())
  rounds.kick()
  await until(() => asked.length === 2, 'both rounds')
  await sleep(400) // longer than `seen`
  t.is(asked.length, 2, 'every key tried once, then nothing')

  // On screen: an old one, one that isn't missing, and one asked for a moment ago
  const shown = [ids[3], ids[599], '000000000000002-ffffffff']
  rounds._askedAt.set(ids[599], Date.now())
  rounds.want(shown)
  await until(() => asked.length === 3, 'asked again')
  t.alike(asked[2], [ids[3]], 'first, though it was tried')
  rounds.want([ids[3]])
  rounds.want([])
  await sleep(100)
  t.is(asked.length, 3, 'not again so soon')

  // What the view wants and a key that came meanwhile: forgotten at the next round
  rounds._askedAt.delete(ids[5])
  rounds.want([ids[5]])
  missing.delete(ids[5])
  rounds.reset()
  await until(() => asked.length === 4, 'the next round')
  t.absent(rounds._first.has(ids[5]))
  t.absent(asked[3].includes(ids[5]))

  // A round due sooner stays; closed, nothing more goes
  rounds._schedule(Date.now() + 60000)
  rounds._schedule(Date.now() + 120000)
  t.ok(rounds._at < Date.now() + 61000)
  rounds.close()
  rounds.kick()
  t.is(rounds._timer, null)
})

test('should wire a room’s keys to its presence', async (t) => {
  const presence = new EventEmitter()
  const room = new EventEmitter()
  const sent = []
  const wanted = []
  presence.keys = {
    askKeys: (ids) => {
      wanted.push(ids)
      return 1
    },
    sendKeys: (entries, peer = null) => sent.push([entries, peer])
  }
  let fail = true
  const added = []
  room.messageKeys = {
    missingKeys: () => ['000000000000001-0a0b0c0d'],
    keysFor: (ids) =>
      fail
        ? Promise.reject(new Error('closing'))
        : Promise.resolve(ids.map((id) => ({ id, secret: 'k' }))),
    addKeys: (entries) => {
      added.push(entries)
      return Promise.reject(new Error('closing'))
    }
  }
  const rounds = wireKeys(room, presence, { gap: 0 })
  const peer = {}
  presence.emit('keys-want', ['a'], peer) // the room closing under it: nothing goes
  await sleep(20)
  fail = false
  presence.emit('keys-want', ['b'], peer)
  presence.emit('keys', [{ id: 'c' }], peer)
  await sleep(20)
  t.alike(sent, [[[{ id: 'b', secret: 'k' }], peer]], 'what it has, to who asked')
  t.alike(added, [[{ id: 'c' }]])
  room.emit('keys', [{ id: 'd' }])
  t.alike(sent[1], [[{ id: 'd' }], null], 'this device’s keys to every member')
  presence.emit('keys-peer', peer)
  await until(() => wanted.length === 1, 'a round')
  room.emit('unlocked', ['000000000000001-0a0b0c0d'])
  room.emit('missing', ['x'])
  presence.emit('close')
  t.ok(rounds.closed, 'closed with the presence')
})

// Rooms of the 9.2 tests: box: false leaves the key box out, link: false keeps keys from going
// between them by themselves, so a key only goes over presence
async function openRoom(t, swarm, { invite, identity, link }) {
  const dir = await t.tmp()
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const keys = new KeyStore(dir + '-keys.json')
  const room = new Room(store, swarm, { invite, identity, keys, prekeys: null })
  const close = async () => {
    await room.close()
    await store.close()
  }
  t.teardown(close)
  await room.ready()
  if (link) linkKeys(t, room)
  return { room, close }
}

test('should open over 512 locked messages from another device of yours, its author offline', async (t) => {
  t.timeout(180000)
  const swarms = await createSwarms(t, 3)
  const author = await newIdentity()
  const you = await newIdentity() // both of your devices
  const stranger = await newIdentity()
  const a = await openRoom(t, swarms[0], { identity: author, link: true })
  await a.room.people.setOwner()
  const invite = await a.room.getInvite()
  const b = await openRoom(t, swarms[1], { invite, identity: you, link: true }) // your old one
  const c = await openRoom(t, swarms[2], { invite, identity: you, link: false }) // the new one
  const count = ROUND + 88
  const ids = []
  for (let i = 0; i < count; i++) {
    ids.push(await a.room.messages.addMessage('m' + i, { at: 1000 + i }))
  }
  const deleted = ids[0]
  const secret = b4a.from(a.room.keys.get(deleted))
  await a.room.edits.deleteMessage(deleted)
  const live = ids.slice(1)
  await until(() => live.every((id) => b.room.keys.has(id)), 'your old device has every key')
  await until(
    () => c.room.messageKeys.missingKeys().length === live.length,
    'the new one, all of them locked'
  )
  await until(async () => (await c.room.getMessage(deleted))?.deleted, 'and the delete')
  t.alike(
    await c.room.messageKeys.addKeys([{ id: deleted, secret }]),
    [],
    'a deleted message’s key is refused'
  )
  c.room.messageKeys.wantKeys([deleted]) // as if the view still showed it
  await a.close() // the author goes offline

  // Your two devices meet over presence, as the account wires it; and someone the room removed
  const [swarmB, swarmC, swarmD] = await createSwarms(t, 3)
  const secretOfRoom = crypto.randomBytes(32)
  const presenceOf = (swarm, identity, banned = new Set()) => {
    const presence = new Presence(swarm, { identity, keySecret: secretOfRoom, banned })
    t.teardown(() => presence.close())
    presence.open(PRESENCE_TOPIC)
    return presence
  }
  const pb = presenceOf(swarmB, you, new Set([stranger.hex]))
  const wants = []
  pb.on('keys-want', (list, peer) => wants.push({ list, peer }))
  wireKeys(b.room, pb)
  const pd = presenceOf(swarmD, stranger) // removed from the room, and asking
  const toB = waitFor(pd, 'keys-peer') // a member's device, as it sees it
  const pc = presenceOf(swarmC, you, new Set([stranger.hex]))
  const rounds = wireKeys(c.room, pc)
  const asked = []
  const ask = rounds.ask
  rounds.ask = (list) => {
    asked.push(list)
    return ask(list)
  }
  for (const swarm of [swarmB, swarmD, swarmC]) {
    await swarm.join(PRESENCE_TOPIC, { client: true, server: true }).flushed()
  }

  await until(() => c.room.messageKeys.missingKeys().length === 1, 'every message opens', 60000)
  t.alike(c.room.messageKeys.missingKeys(), [deleted], 'but the deleted one, which nobody serves')
  t.ok(rounds.rounds >= 2, rounds.rounds + ' rounds')
  t.alike(asked[0], newestFirst(live).slice(0, ROUND), 'the newest first')
  t.ok(asked[0].length <= ROUND && asked.every((list) => list.length <= ROUND))
  t.ok(asked.flat().includes(deleted), 'the deleted one is asked for')
  t.is((await c.room.getMessage(live.at(-1))).text, 'm' + (count - 1))
  t.is((await c.room.getMessage(live[0])).text, 'm1')
  t.alike(await b.room.messageKeys.keysFor([deleted]), [])

  // The removed device asks and gets nothing; your old device never even hears it
  await toB
  let got = 0
  pd.on('keys', () => got++)
  t.ok(pd.keys.askKeys(live.slice(0, 128)) >= 1, 'it asks your devices')
  await sleep(1000)
  t.is(got, 0, 'nothing for someone the room keeps out')
  t.ok(
    wants.every(({ peer }) => pb.budgets._identityOf(peer) === you.hex),
    'every want it answered came from your devices'
  )
})
