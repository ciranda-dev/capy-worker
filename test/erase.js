const { performance } = require('perf_hooks')
const test = require('brittle')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const Corestore = require('corestore')
const Session = require('../workers/lib/session')
const { Identity, generateWords } = require('../workers/lib/identity')
const {
  Erasure,
  run,
  sharedBases,
  basesCores,
  tagOf,
  wordsHash,
  planOf
} = require('../workers/lib/erase')
const { STATE, stateText } = require('../workers/lib/secure')
const crypto = require('hypercore-crypto')
const { Reclaim, sizeOf } = require('@ciranda/tombstone')
const { createSwarms, waitFor, memoryWords, filesHaving } = require('./helpers')

async function openSession(
  t,
  swarm,
  { dir, store, words = memoryWords(), purgeRoom, reclaim } = {}
) {
  dir = dir || (await t.tmp())
  store = store || new Corestore(path.join(dir, 'corestore'))
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const at = (name) => path.join(dir, name)
  const session = new Session(store, swarm, words, {
    keysDir: at('message-keys'),
    clearedDir: at('cleared-files'),
    recordingsDir: at('recordings'),
    secureDir: at('secure-rooms'),
    eraseDir: at('erasing'),
    dataDirs: [at('ask'), at('chapters'), at('known-peers'), at('rooms')],
    peersDir: at('known-peers'),
    purgeRoom,
    reclaim
  })
  t.teardown(async () => {
    await session.close()
    await store.close()
  })
  await session.ready()
  return { session, store, words, dir, at }
}

const texts = async (account, id) =>
  (await account.roomOpen._room(id).messages.getMessages({ limit: 10 })).map(
    (message) => message.text
  )

const exists = (file) =>
  fs.promises.stat(file).then(
    () => true,
    () => false
  )

async function namedCores(store, identity, generation = 0) {
  const name = generation ? identity.hex + '-' + generation : identity.hex
  const ns = store.namespace('identities').namespace(name)
  const list = []
  for await (const key of store.list(ns.ns)) list.push(key)
  await ns.close()
  return list
}

test('should log out and keep everything, or erase this computer’s copy', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const asked = []
  const reclaim = { soon: (bytes, opts) => asked.push(opts) }
  const { session, store, words, at } = await openSession(t, swarm, { reclaim })
  const mine = session.newWords()
  await session.create({ name: 'lia', look: 1 })
  const identity = await Identity.from(mine)
  const room = await session.requireAccount().roomList.addRoom('Design', { at: 1 })
  const said = await session.requireAccount().messages.addMessage(room, 'kept', { at: 2 })
  await session.requireAccount().messages.editMessage(room, said, 'kept here')
  await fs.promises.mkdir(path.join(at('ask'), identity.hex), { recursive: true })
  await fs.promises.writeFile(path.join(at('ask'), identity.hex, room + '.json'), '{}')
  const call = path.join(at('rooms'), identity.hex, room)
  await fs.promises.mkdir(call, { recursive: true })
  await fs.promises.writeFile(path.join(call, 'call.pcm'), 'sound')
  await fs.promises.writeFile(path.join(call, 'call.voices.json'), '[]')
  const keys = path.join(at('message-keys'), identity.hex)
  t.ok(await exists(path.join(keys, room + '.json')), 'the room’s message keys are on disk')

  await session.logout()
  t.is(words.saved, null)
  const known = path.join(at('known-peers'), identity.hex)
  t.ok(await exists(path.join(known, 'peers.json')), 'the devices kept connected are on disk')
  t.ok((await namedCores(store, identity)).length > 0, 'the identity’s cores stay')
  t.ok(await exists(keys), 'and its message keys')
  await session.restore(mine)
  t.is(session.state, 'ready')
  t.alike(await texts(session.requireAccount(), room), ['kept here'])

  const purge = store.purge.bind(store)
  const order = []
  const offline = []
  store.purge = async (...args) => {
    order.push(await exists(keys))
    offline.push(swarm.suspended && swarm.connections.size === 0)
    return purge(...args)
  }
  const out = waitFor(session, 'identity')
  await session.logout({ erase: true })
  t.is(await out, null)
  store.purge = purge
  t.ok(order.length > 0 && order.every((there) => !there), 'no core went while a key was left')
  t.ok(offline.every(Boolean), 'nor while a peer could replicate it')
  t.absent(swarm.suspended, 'and the swarm goes on after')
  t.is(words.saved, null, 'the words are gone')
  t.alike(await namedCores(store, identity), [], 'every core under the identity’s name')
  t.absent(await exists(keys), 'its message keys and prekeys')
  t.absent(await exists(path.join(at('ask'), identity.hex)), 'its AI index')
  t.absent(await exists(path.join(at('rooms'), identity.hex)), 'the sound and voices of its calls')
  t.absent(await exists(known), 'the devices it kept connected')
  t.absent(await exists(path.join(at('erasing'), identity.hex + '.json')), 'the plan, once done')
  t.alike(await new Erasure(at('erasing')).pending(), [])
  t.alike(asked.at(-1), { full: true }, 'and the disk gives all of it back')

  await session.restore(mine)
  t.is(session.state, 'pairing', 'nothing of the account on this device')
  const ready = waitFor(session, 'identity', (me) => me && session.state === 'ready')
  session.startFresh()
  await ready
  t.alike(await session.requireAccount().roomList.getRooms(), [], 'and no room')
  t.ok((await namedCores(store, identity, 1)).length > 0, 'its new writers, under new names')
  t.alike(await namedCores(store, identity), [], 'none under the old ones')
})

test('should give an erased account’s space back, and leave none of its files’ bytes', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await t.tmp()
  const storeDir = path.join(dir, 'corestore')
  const store = new Corestore(storeDir)
  const reclaim = new Reclaim(store, { dir: storeDir, wait: 0 })
  const { session } = await openSession(t, swarm, { dir, store, reclaim })
  session.newWords()
  await session.create({ name: 'lia', look: 1 })
  const account = session.requireAccount()
  const room = await account.roomList.addRoom('Design', { at: 1 })
  const filePath = path.join(await t.tmp(), 'plans.bin')
  await fs.promises.writeFile(filePath, crypto.randomBytes(6e6))
  const file = await account.transfers.addFilePath(room, filePath, { draft: 'send' })
  const id = await account.transfers.addFiles(room, { text: 'plans', files: [file] }, 'send')
  const [{ core, blob }] = (await account.roomOpen._room(room).clips.fileParts(id)).parts
  const needle = (await core.get(blob.blockOffset + 10, { raw: true })).subarray(64, 128)
  await store.storage.compact()
  const before = await sizeOf(storeDir)
  const has = () => {
    const found = []
    const walk = (at) => {
      for (const name of fs.readdirSync(at)) {
        const file = path.join(at, name)
        if (fs.statSync(file).isDirectory()) walk(file)
        else if (fs.readFileSync(file).includes(needle)) found.push(file)
      }
    }
    walk(storeDir)
    return found
  }
  t.ok(has().length > 0, 'the file is on the disk')

  const out = waitFor(session, 'identity')
  await session.logout({ erase: true })
  await out
  const settled = () => reclaim.last !== null && !reclaim.timer
  while (!settled()) await new Promise((resolve) => setTimeout(resolve, 20))
  await reclaim.running
  const after = await sizeOf(storeDir)
  t.comment(before + ' → ' + after + ' bytes')
  t.ok(before - after > 5.4e6, 'its 6 MB came back')
  t.alike(has(), [], 'none of its bytes are left')
  await reclaim.close()
})

test('should leave another identity on this computer untouched', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const { session, store } = await openSession(t, swarmA)
  const peer = (await openSession(t, swarmB)).session

  peer.newWords()
  await peer.create({ name: 'mia', look: 2 })
  const both = await peer.requireAccount().roomList.addRoom('Both', { at: 1 })
  const invite = (await peer.requireAccount().roomList.getRooms())[0].invite
  await peer.requireAccount().messages.addMessage(both, 'for everyone', { at: 2 })

  const lia = session.newWords()
  await session.create({ name: 'lia', look: 1 })
  const own = await session.requireAccount().roomList.addRoom('Lia’s', { at: 3 })
  await session.requireAccount().messages.addMessage(own, 'lia only', { at: 4 })
  const shared = await session.requireAccount().roomList.joinRoom(invite)
  await session.logout()

  const victor = session.newWords()
  await session.create({ name: 'victor', look: 0 })
  const joined = await session.requireAccount().roomList.joinRoom(invite)
  await session.requireAccount().messages.addMessage(joined, 'victor was here', { at: 5 })
  const plan = await session.requireAccount().erasePlan()
  t.is(plan.shared, 1, 'the room lia is in too is left out')
  t.is(plan.rooms.length, 0)
  await swarmA.suspend()
  await session.logout({ erase: true })
  t.ok(swarmA.suspended, 'a swarm suspended before the erase stays so')
  await swarmA.resume()
  t.alike(await namedCores(store, await Identity.from(victor)), [], 'victor is gone')

  await session.restore(lia)
  t.is(session.state, 'ready', 'lia opens at once')
  const account = session.requireAccount()
  const ids = (await account.roomList.getRooms()).map((room) => room.id).sort()
  t.alike(ids, [own, shared].sort())
  t.alike(await texts(account, own), ['lia only'])
  await account.roomOpen._room(shared).base.update()
  t.ok((await texts(account, shared)).includes('for everyone'), 'the shared room reads')
})

test('should plan an erase for a room still opening, and leave secure rooms to the log out', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { session } = await openSession(t, swarm)
  session.newWords()
  await session.create({ name: 'lia', look: 1 })
  const account = session.requireAccount()
  const open = await account.roomList.addRoom('Design', { at: 1 })
  await account.messages.addMessage(open, 'kept', { at: 2 })
  await account.roomList.addRoom('Private', { at: 3 }, { secure: true, capacity: 2 })
  const hex = (key) => b4a.toString(key, 'hex')
  const base = hex(account.roomOpen._room(open).base.key)

  const whole = await account.erasePlan()
  t.alike(whole.rooms, [base], 'only the room that stays on disk')
  t.is(whole.shared, 0)

  const room = account.rooms.get(open)
  await room.close()
  account.rooms.delete(open)
  const opening = await account.erasePlan()
  t.alike(opening.rooms, [base], 'the same base, from its local core')
  t.ok(
    opening.namespaces.includes(hex(account.opener._roomStore(open).ns)),
    'and its namespace, whose named cores are this device’s'
  )
})

test('should finish an erase a crash cut short at the next start', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await t.tmp()
  const words = memoryWords()
  const store = new Corestore(path.join(dir, 'corestore'))
  const first = await openSession(t, swarm, { dir, store, words })
  const session = first.session
  const mine = session.newWords()
  await session.create({ name: 'lia', look: 1 })
  const identity = await Identity.from(mine)
  const room = await session.requireAccount().roomList.addRoom('Design', { at: 1 })
  const place = async (id, who) => {
    const dir = path.join(first.at('secure-rooms'), id)
    await fs.promises.mkdir(dir, { recursive: true })
    if (!who) return dir
    const state = { identity: who, key: crypto.randomBytes(32), keyPair: crypto.keyPair() }
    const rest = { lobby: null, eraseAt: Date.now() + 60000, joined: null, verified: new Set() }
    await fs.promises.writeFile(path.join(dir, STATE), stateText({ ...state, ...rest }))
    return dir
  }
  const secure = await place('lia', identity.hex)
  const theirs = await place('theirs', 'dd'.repeat(32))
  const unknown = await place('unknown', null)

  const purge = store.purge.bind(store)
  store.purge = () => {
    store.purge = purge
    return Promise.reject(new Error('killed'))
  }
  await t.exception(session.logout({ erase: true }), /killed/)
  t.ok(words.saved, 'the words are still here')
  t.is(session.me, null, 'but nobody is logged in')
  t.ok(await exists(path.join(first.at('erasing'), identity.hex + '.json')), 'the plan stays')

  const next = new Session(store, swarm, words, {
    keysDir: first.at('message-keys'),
    clearedDir: first.at('cleared-files'),
    secureDir: first.at('secure-rooms'),
    eraseDir: first.at('erasing'),
    dataDirs: [first.at('ask')]
  })
  await next.ready()
  t.teardown(() => next.close())
  t.is(next.me, null, 'the words were erased')
  t.is(words.saved, null)
  t.alike(await namedCores(store, identity), [])
  t.absent(await exists(path.join(first.at('message-keys'), identity.hex, room + '.json')))
  t.absent(await exists(secure), 'its secure room too')
  t.ok(await exists(theirs), 'not someone else’s')
  t.ok(await exists(unknown))
  t.absent(await exists(path.join(first.at('erasing'), identity.hex + '.json')))
  t.is(await next.erasure.generation(tagOf(identity)), 1)
})

test('should keep a log in waiting until the erase is done, and other words', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const big = []
  const { session } = await openSession(t, swarm, { purgeRoom: (base) => big.push(base) })
  const mine = session.newWords()
  await session.create({ name: 'lia', look: 1 })
  await session.requireAccount().roomList.addRoom('Design', { at: 1 })
  const erasing = session.logout({ erase: true })
  const back = session.restore(mine)
  await erasing
  await back
  t.is(session.state, 'pairing', 'in the next generation')
  t.is(big.length, 1, 'the room’s big files were asked to go')
  await session.logout()

  const other = generateWords()
  const words = memoryWords(other.join(' '))
  const plan = { identity: 'aa'.repeat(32), words: wordsHash(mine.join(' ')) }
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close())
  await run(store, { ...plan, namespaces: [], cores: [], rooms: [] }, { words })
  t.is(words.saved, other.join(' '))
})

test('should make new words wait for an erase, finish one that a close finds, and erase with no words file', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { session, words, store } = await openSession(t, swarm)
  const first = session.newWords()
  await session.create({ name: 'lia', look: 1 })
  const identity = await Identity.from(first)
  await session.requireAccount().roomList.addRoom('Design', { at: 1 })

  const erasing = session.logout({ erase: true })
  const next = session.newWords()
  const created = session.create({ name: 'mia', look: 2 })
  await erasing
  await created
  t.is(session.state, 'ready')
  t.is(session.me.name, 'mia')
  t.is(words.saved, next.join(' '))
  t.alike(await namedCores(store, identity), [], 'nothing of the first words is left')

  await words.remove()
  await session.logout({ erase: true })
  t.is(session.me, null)
  t.is(words.saved, null)
  t.alike(await session.erasure.pending(), [], 'and no plan is left')

  const again = session.newWords()
  await session.create({ name: 'noa', look: 3 })
  const third = await Identity.from(again)
  await session.requireAccount().roomList.addRoom('Last', { at: 2 })
  const going = session.logout({ erase: true })
  await session.close()
  await going
  t.alike(await namedCores(store, third), [], 'closed after the erase, not in the middle of it')
})

test('should refuse an erase while waiting for other devices, and still be logged in', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const { session } = await openSession(t, swarm)
  await session.restore(generateWords())
  await t.exception(session.logout({ erase: true }), /Still waiting for your other devices/)
  t.ok(session.me, 'still in')

  const ready = waitFor(session, 'identity', (me) => me && session.state === 'ready')
  session.startFresh()
  await ready
  session.account.erasePlan = () => Promise.reject(new Error('no plan'))
  await t.exception(session.logout({ erase: true }), /no plan/)
  t.is(session.state, 'ready')
})

test('should keep plans and generations on disk, and drop a plan it can’t read', async (t) => {
  const dir = await t.tmp()
  const erasure = new Erasure(dir)
  const tag = 'bb'.repeat(32)
  const plan = {
    v: 1,
    identity: 'aa'.repeat(32),
    tag,
    words: null,
    namespaces: [],
    cores: [],
    rooms: []
  }
  await erasure.start(plan)
  await fs.promises.writeFile(path.join(dir, 'cc'.repeat(32) + '.json'), 'not json')
  await fs.promises.writeFile(path.join(dir, 'notes.txt'), 'ignored')
  t.alike(await erasure.pending(), [plan])
  t.absent(await exists(path.join(dir, 'cc'.repeat(32) + '.json')), 'the broken one went')
  await erasure.bump(tag)
  await erasure.bump(tag)
  await erasure.close()
  t.is(await new Erasure(dir).generation(tag), 2, 'read back')
  await fs.promises.writeFile(
    path.join(dir, 'generations.json'),
    '{"tags":{"x":1,"' + tag + '":-1}}'
  )
  t.is(await new Erasure(dir).generation(tag), 0, 'what isn’t a generation is none')

  const memory = new Erasure()
  await memory.start(plan)
  t.alike(await memory.pending(), [plan])
  await memory.done(plan.identity)
  t.alike(await memory.pending(), [])
  await memory.bump(tag)
  t.is(await memory.generation(tag), 1)

  t.is(planOf(null), null)
  t.is(planOf({ ...plan, v: 2 }), null)
  t.is(planOf({ ...plan, cores: ['x'] }), null)
  t.is(planOf({ ...plan, words: 'x' }), null)
  t.alike(planOf(plan), plan)
  const made = [{ key: 'cc'.repeat(32), writers: ['dd'.repeat(32)] }]
  t.alike(planOf({ ...plan, made }), { ...plan, made }, 'with what its bases made (1.0.18)')
  t.is(planOf({ ...plan, made: 'x' }), null)
  t.is(planOf({ ...plan, made: [null] }), null)
  t.is(planOf({ ...plan, made: [{ key: 'cc'.repeat(32), writers: ['x'] }] }), null)
  t.is(wordsHash(' a  b\n'), wordsHash('a b'), 'the words as typed or saved')
  t.is(tagOf({ pairingSecret: b4a.alloc(32, 1) }).length, 64)
})

test('should tell which rooms another namespace’s writers are in', async (t) => {
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close())
  const one = store.namespace('one')
  const two = store.namespace('two')
  const base = b4a.alloc(32, 7)
  for (const ns of [one, two]) {
    const local = ns.get({ name: 'local' })
    await local.ready()
    await local.setUserData('referrer', base)
    await local.close()
  }
  const lone = store.namespace('three').get({ name: 'local' })
  await lone.ready()
  await lone.close()
  const hex = (ns) => b4a.toString(ns.ns, 'hex')
  t.alike([...(await sharedBases(store, new Set([hex(one)])))], [b4a.toString(base, 'hex')])
  t.alike([...(await sharedBases(store, new Set([hex(one), hex(two)])))], [])
})

test('should name the cores of a room’s writers, held on this device or not', async (t) => {
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close())
  const held = store.get({ name: 'held' })
  await held.ready()
  const away = crypto.keyPair().publicKey
  const base = b4a.alloc(32, 7)
  const hex = (key) => b4a.toString(key, 'hex')
  const found = await basesCores(store, [{ key: base, writers: [held.key, away] }])
  t.ok(found.has(hex(crypto.discoveryKey(base))), 'the base')
  t.ok(found.has(hex(held.discoveryKey)), 'a writer here')
  t.ok(found.has(hex(crypto.discoveryKey(away))), 'and one that was never here, in case it comes')
  t.absent(found.has(hex(crypto.discoveryKey(b4a.alloc(32, 8)))), 'no one else')
  await held.close()
})

test('should erase what a base made after its plan, looked for again as the erase runs', async (t) => {
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close())
  const hex = (key) => b4a.toString(key, 'hex')
  const writer = store.get({ name: 'writer' })
  await writer.ready()
  const plan = {
    v: 1,
    identity: 'aa'.repeat(32),
    tag: 'bb'.repeat(32),
    words: null,
    namespaces: [],
    cores: [],
    rooms: [],
    made: [{ key: hex(b4a.alloc(32, 7)), writers: [hex(writer.key)] }]
  }
  const prologue = { hash: b4a.alloc(32, 1), length: 1 }
  const later = store.get({ manifest: { ...writer.manifest, prologue } })
  await later.ready()
  const made = [hex(writer.discoveryKey), hex(later.discoveryKey)]
  await later.close()
  await writer.close()
  await run(store, planOf(plan), {})
  const left = []
  for await (const discoveryKey of store.list()) left.push(hex(discoveryKey))
  t.absent(left.includes(made[1]), 'the core it made after the plan')
  t.absent(left.includes(made[0]), 'and its writer')
})

test(
  'should come back after an erase from another device of the identity',
  { timeout: 120000 },
  async (t) => {
    const [swarmA, swarmB] = await createSwarms(t, 2)
    const desk = await openSession(t, swarmA)
    const a = desk.session
    a.newWords()
    await a.create({ name: 'lia', look: 1 })
    const words = await a.getWords()
    const room = await a.requireAccount().roomList.addRoom('Design', { at: 1 })
    await a.requireAccount().messages.addMessage(room, 'from the desk', { at: Date.now() })

    const b = (await openSession(t, swarmB)).session
    await b.restore(words)
    await waitFor(b, 'identity', (me) => me && b.state === 'ready')
    await eventually(async () =>
      (await b.requireAccount().roomList.getRooms()).some((r) => r.id === room && !r.syncing)
    )

    await a.logout()
    await a.restore(words)
    t.is(a.state, 'ready')
    await a.logout({ erase: true })
    t.alike(await namedCores(desk.store, await Identity.from(words)), [])
    const left = []
    for await (const key of desk.store.list()) left.push(key)
    t.alike(left, [], 'nothing of it is left in the store: earlier views and anchors went too')
    await a.restore(words)
    t.is(a.state, 'pairing', 'the desk asks the laptop')
    await waitFor(a, 'identity', (me) => me && a.state === 'ready')
    t.pass('the laptop let the desk in again')
    await eventually(async () =>
      (await a.requireAccount().roomList.getRooms()).some((r) => r.id === room && !r.syncing)
    )
    await eventually(async () => (await texts(a.requireAccount(), room)).includes('from the desk'))
    t.pass('the room and its message came back')
  }
)

async function eventually(check, ms = 60000) {
  const until = performance.now() + ms
  while (performance.now() < until) {
    if (await check().catch(() => false)) return
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error('timed out')
}

async function crashedAt(t, step) {
  const [swarm] = await createSwarms(t, 1)
  const dir = await t.tmp()
  const words = memoryWords()
  const store = new Corestore(path.join(dir, 'corestore'))
  const first = await openSession(t, swarm, { dir, store, words })
  const session = first.session
  const mine = session.newWords()
  await session.create({ name: 'lia', look: 1 })
  const identity = await Identity.from(mine)
  const account = session.requireAccount()
  const room = await account.roomList.addRoom('Design', { at: 1 })
  await account.messages.addMessage(room, 'gone soon', { at: 2 })
  const close = account.logout.bind(account)
  if (step === 'marker') {
    account.logout = () => Promise.reject(new Error('killed'))
  } else {
    const finish = session._finishErase.bind(session)
    session._finishErase = () => {
      session._finishErase = finish
      return Promise.reject(new Error('killed'))
    }
  }
  await t.exception(session.logout({ erase: true }), /killed/)
  t.ok(await exists(path.join(first.at('erasing'), identity.hex + '.json')), 'the plan stays')
  await close() // what a crash leaves: nothing more ran
  const next = new Session(store, swarm, words, {
    keysDir: first.at('message-keys'),
    clearedDir: first.at('cleared-files'),
    secureDir: first.at('secure-rooms'),
    eraseDir: first.at('erasing'),
    dataDirs: [first.at('ask')]
  })
  await next.ready()
  t.teardown(() => next.close())
  t.is(words.saved, null, 'the next start erased it')
  t.alike(await namedCores(store, identity), [])
  t.absent(await exists(path.join(first.at('message-keys'), identity.hex)))
  t.absent(await exists(path.join(first.at('erasing'), identity.hex + '.json')))
}

test('should finish an erase cut short after its plan was written', (t) => crashedAt(t, 'marker'))

test('should finish an erase cut short once the account closed', (t) => crashedAt(t, 'closed'))

test('should leave no room key behind, and nothing of the device’s own', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await t.tmp()
  const storeDir = path.join(dir, 'corestore')
  const store = new Corestore(storeDir)
  const { session, at } = await openSession(t, swarm, { dir, store })
  session.newWords()
  await session.create({ name: 'lia', look: 1 })
  const account = session.requireAccount()
  const room = await account.roomList.addRoom('Design', { at: 1 })
  await account.messages.addMessage(room, 'sealed', { at: 2 })
  const roomKey = b4a.from(account.roomOpen._room(room).base.encryptionKey)
  const accountKey = b4a.from(account.base.encryptionKey)
  t.ok(filesHaving(storeDir, roomKey).length > 0, 'the room key was on disk')

  const updates = store.get({ keyPair: crypto.keyPair() })
  await updates.append(b4a.from('an update drive, opened by key'))
  const mirror = store.namespace('blind-peering')
  const peering = mirror.get({ name: 'db' })
  await peering.append(b4a.from('blind peering'))

  const out = waitFor(session, 'identity')
  await session.logout({ erase: true })
  await out
  await store.storage.db.compact()
  for (const key of [roomKey, accountKey]) {
    t.alike(filesHaving(storeDir, key), [], 'no file holds a room’s or the account’s key')
  }
  t.absent((await exists(at('message-keys'))) && fs.readdirSync(at('message-keys')).length > 0)
  t.is(
    b4a.toString(await updates.get(0)),
    'an update drive, opened by key',
    'the update drive stays'
  )
  t.is(b4a.toString(await peering.get(0)), 'blind peering', 'and blind peering')
  await updates.close()
  await peering.close()
  await mirror.close()
})
