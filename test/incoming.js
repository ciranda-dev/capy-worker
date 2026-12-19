const test = require('brittle')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const idEnc = require('hypercore-id-encoding')
const { EventEmitter } = require('events')
const Corestore = require('corestore')
const RemoteBitfield = require('hypercore/lib/remote-bitfield')
const Account = require('../workers/lib/account')
const createIPCHandler = require('../workers/lib/ipc')
const { Incoming, hasSome } = require('../workers/lib/incoming')
const { Rate } = require('../workers/lib/rate')
const Dispatch = require('../spec/dispatch')
const { createSwarms, newIdentity, addLegacyMessage } = require('./helpers')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// A Hypercore as Incoming uses it: the blocks it has, its peers, and the ranges asked of it
class FakeCore extends EventEmitter {
  constructor(have = [], peers = []) {
    super()
    this.have = new Set(have)
    this.peers = peers
    this.ranges = []
  }

  ready() {
    return Promise.resolve()
  }

  count(start, end) {
    let n = 0
    for (let i = start; i < end; i++) if (this.have.has(i)) n++
    return Promise.resolve(n)
  }

  download({ start, end }) {
    let resolve = null
    let reject = null
    const done = new Promise((res, rej) => {
      resolve = res
      reject = rej
    })
    done.catch(() => {})
    const range = {
      start,
      end,
      destroyed: false,
      done: () => done,
      destroy() {
        range.destroyed = true
        reject(new Error('destroyed'))
      },
      resolve,
      reject
    }
    this.ranges.push(range)
    return range
  }

  // A block comes from a peer; a range all here resolves, as Hypercore's does
  give(index) {
    this.have.add(index)
    this.emit('download', index, 10)
    for (const range of this.ranges) {
      if (range.destroyed) continue
      let all = true
      for (let i = range.start; i < range.end; i++) if (!this.have.has(i)) all = false
      if (all) range.resolve()
    }
  }
}

function peer({ contiguous = 0, blocks = [] } = {}) {
  const remoteBitfield = new RemoteBitfield()
  for (const index of blocks) remoteBitfield.set(index, true)
  return { remoteContiguousLength: contiguous, remoteBitfield }
}

const blob = (blockOffset, blockLength, byteLength) => ({
  key: 'k',
  blockOffset,
  blockLength,
  byteOffset: 0,
  byteLength
})

test('should know a peer that has some of a range', (t) => {
  t.ok(hasSome(peer({ contiguous: 3 }), 2, 5), 'from the start')
  t.absent(hasSome(peer({ contiguous: 2 }), 2, 5), 'not up to it')
  t.ok(hasSome(peer({ blocks: [4] }), 2, 5), 'one block in it')
  t.absent(hasSome(peer({ blocks: [5] }), 2, 5), 'one block after it')
  t.absent(hasSome(peer(), 2, 5), 'nothing')
})

test('should count what is here, and download nothing when all of it is', async (t) => {
  const core = new FakeCore([0, 1, 2])
  const told = []
  const incoming = new Incoming([{ core, blob: blob(0, 3, 250) }], {
    onchange: (status) => told.push(status)
  })
  await incoming.ready()
  t.alike(incoming.status(), {
    state: 'done',
    bytes: 250,
    size: 250,
    sources: 0,
    speed: null,
    left: null
  })
  incoming.start()
  t.is(core.ranges.length, 0, 'nothing asked for')
  t.alike(
    told,
    [{ state: 'done', bytes: 250, size: 250, sources: 0, speed: null, left: null }],
    'said once'
  )
  incoming.close()

  const none = new Incoming([])
  await none.ready()
  t.alike(
    none.status(),
    { state: 'done', bytes: 0, size: 0, sources: 0, speed: null, left: null },
    'a message with none'
  )
  none._tell(true)
  none._tell(true) // said once
})

test('should wait for a source, download from it, report it throttled, and end done', async (t) => {
  const core = new FakeCore([0])
  const other = new FakeCore()
  const told = []
  const incoming = new Incoming(
    [
      { core, blob: blob(0, 100, 1000) },
      { core: other, blob: blob(0, 1, 7) }
    ],
    { onchange: (status) => told.push(status), every: 40, tick: 10 }
  )
  await incoming.ready()
  t.alike(incoming.status(), {
    state: 'waiting',
    bytes: 10,
    size: 1007,
    sources: 0,
    speed: null,
    left: null
  })
  incoming.start()
  incoming.start() // once
  t.is(core.ranges.length, 1)
  t.is(told.at(-1).state, 'waiting', 'nobody has it')

  core.peers.push(peer({ blocks: [5] }))
  await sleep(30)
  t.alike(
    told.at(-1),
    { state: 'downloading', bytes: 10, size: 1007, sources: 1, speed: null, left: null },
    'a source'
  )
  await sleep(50)
  const before = told.length
  core.give(1)
  core.emit('download', 500) // outside every range
  t.is(told.length, before + 1, 'the first percent is said now')
  t.is(told.at(-1).bytes, 20)
  core.give(2)
  core.give(3)
  core.give(4)
  t.is(told.length, before + 1, 'the next ones wait')
  await sleep(60)
  t.is(told.length, before + 2)
  t.is(told.at(-1).bytes, 50, 'then said once')

  for (let i = 5; i < 100; i++) core.give(i)
  await sleep(10)
  t.is(incoming.status().state, 'waiting', 'the other file is still missing, and nobody has it')
  other.peers.push(peer({ contiguous: 1 }))
  other.give(0)
  await sleep(10)
  t.alike(told.at(-1), {
    state: 'done',
    bytes: 1007,
    size: 1007,
    sources: 0,
    speed: null,
    left: null
  })
  t.absent(incoming.running, 'nothing runs once all is here')
  incoming.close()
  incoming.close()
  t.is(core.listenerCount('download'), 0, 'stops listening')
})

test('should say it failed when a source sends nothing, or the download breaks, and try again', async (t) => {
  const core = new FakeCore([], [peer({ contiguous: 10 })])
  const told = []
  const here = { core: new FakeCore([0]), blob: blob(0, 1, 5) } // a file all here already
  const incoming = new Incoming([{ core, blob: blob(0, 2, 20) }, here], {
    onchange: (status) => told.push(status.state),
    tick: 10,
    stall: 40
  })
  await incoming.ready()
  incoming.start()
  t.is(told.at(-1), 'downloading')
  await sleep(80)
  t.is(told.at(-1), 'failed', 'nothing came from the source it had')
  t.ok(core.ranges[0].destroyed, 'its range went')

  incoming.retry()
  t.is(core.ranges.length, 2, 'Try again asks again')
  t.is(told.at(-1), 'downloading')
  t.is(core.listenerCount('download'), 1, 'listening once')
  core.ranges[1].reject(new Error('the core closed'))
  await sleep(5)
  t.is(told.at(-1), 'failed', 'a download that broke')
  core.peers.length = 0
  await sleep(20)
  t.is(incoming.status().state, 'failed', 'stays failed until Try again')

  incoming.retry()
  t.is(told.at(-1), 'waiting', 'tried again, and nobody has it now')
  incoming.close()
  incoming.retry()
  incoming.start()
  t.is(core.ranges.length, 3, 'nothing after close')
  incoming._tell(true)
  t.is(told.at(-1), 'waiting', 'nor said')
})

// Two people in a room on a test network, each with an account on a store of its own
async function twoPeople(t) {
  const swarms = await createSwarms(t, 3)
  const people = []
  for (const swarm of swarms.slice(0, 2)) people.push(await openPerson(t, swarm))
  const [a, b] = people
  const roomA = await a.account.roomList.addRoom('Photos', { at: 1 })
  const roomB = await b.account.roomList.joinRoom((await a.account.roomList.getRooms())[0].invite)
  return { a, b, roomA, roomB, swarms }
}

async function openPerson(t, swarm, { dir, identity } = {}) {
  dir = dir || (await t.tmp())
  identity = identity || (await newIdentity())
  const store = new Corestore(dir)
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    if (!store.closing) store.replicate(connection)
  })
  const account = new Account(store.namespace('account'), swarm, {
    identity,
    keysDir: dir + '-keys'
  })
  let closing = null
  const close = () => {
    closing =
      closing ||
      (async () => {
        await account.close()
        await store.close()
        await swarm.destroy()
      })()
    return closing
  }
  t.teardown(close)
  await account.ready()
  return { dir, identity, account, close }
}

async function untilOpen(account, roomId, id) {
  while (true) {
    const message = await account.roomOpen._room(roomId).getMessage(id)
    if (message && !message.locked) return message
    await sleep(50)
  }
}

function progressOf(account, messageId, state) {
  return new Promise((resolve) => {
    account.on('file-progress', function onprogress(roomId, id, status) {
      if (id !== messageId || status.state !== state) return
      account.removeListener('file-progress', onprogress)
      resolve(status)
    })
  })
}

test("should download a message's photo as the view looks at it, and wait for its sender", async (t) => {
  t.timeout(120000)
  const { a, b, roomA, roomB, swarms } = await twoPeople(t)
  const photoPath = path.join(await t.tmp(), 'beach.png')
  await fs.promises.writeFile(photoPath, b4a.alloc(300000, 7)) // five blocks of Hyperblobs
  const photo = await a.account.transfers.addFilePath(roomA, photoPath)
  const id = await a.account.transfers.addFiles(roomA, { text: '', files: [photo] })
  t.alike(
    await a.account.transfers.watchFiles(roomA, id),
    { state: 'done', bytes: 300000, size: 300000, sources: 0, speed: null, left: null },
    "the sender's own is all here"
  )
  a.account.transfers.unwatchFiles(roomA, id)

  // B has the message and its key, and A goes before B looks at the photo
  await untilOpen(b.account, roomB, id)
  await a.close()
  const waiting = await b.account.transfers.watchFiles(roomB, id)
  t.alike(
    waiting,
    { state: 'waiting', bytes: 0, size: 300000, sources: 0, speed: null, left: null },
    'nobody has it'
  )
  t.is(b.account._incoming.size, 1)

  // A comes back: the photo comes, and B hears how far along it is
  const done = progressOf(b.account, id, 'done')
  await openPerson(t, swarms[2], { dir: a.dir, identity: a.identity })
  t.alike(await done, {
    state: 'done',
    bytes: 300000,
    size: 300000,
    sources: 0,
    speed: null,
    left: null
  })
  t.alike(await b.account.transfers.retryFiles(roomB, id), {
    state: 'done',
    bytes: 300000,
    size: 300000,
    sources: 0,
    speed: null,
    left: null
  })
  b.account.transfers.unwatchFiles(roomB, id)
  b.account.transfers.unwatchFiles(roomB, id)
  t.is(b.account._incoming.size, 0, 'off screen: nothing kept')
  t.is((await b.account.transfers.watchFiles(roomB, id)).state, 'done', 'what came stays')
})

test('should say a message is locked, and find files of messages from before 9.2', async (t) => {
  t.timeout(120000)
  const { a, b, roomA, roomB } = await twoPeople(t)
  const room = a.account.roomOpen._room(roomA)
  const sealed = await a.account.messages.addMessage(roomA, 'hello', { at: 2 })
  const locked = { state: 'locked', bytes: 0, size: 0, sources: 0, speed: null, left: null }
  // Its key forgotten here, as on a device that never got it
  const realGet = room.getMessage.bind(room)
  room.getMessage = async (messageId) => ({ ...(await realGet(messageId)), locked: true })
  t.alike(await a.account.transfers.watchFiles(roomA, sealed), locked)
  t.alike(await a.account.transfers.retryFiles(roomA, sealed), locked)
  t.is(a.account._incoming.size, 0, 'nothing kept: its key may come')
  room.getMessage = realGet
  t.alike(
    await a.account.transfers.watchFiles(roomA, 'nope'),
    { state: 'done', bytes: 0, size: 0, sources: 0, speed: null, left: null },
    'a message that is not here has nothing to download'
  )

  // Files in the room's own core, as apps before 9.2 shared them: this device's, and the other's
  const at = await room.blobs.put(b4a.from('old photo'))
  const blob = { key: idEnc.normalize(room.blobs.core.key), ...at, encrypted: true }
  const file = { name: 'old.png', type: 'image/png', size: 9, blob }
  const old = await addLegacyMessage(room, '', { at: 3, files: [file] })
  const mine = await a.account.transfers.watchFiles(roomA, old)
  t.is(mine.state, 'done', "this device's own core")
  while (!(await b.account.roomOpen._room(roomB).getMessage(old))) await sleep(50)
  const theirs = progressOf(b.account, old, 'done')
  const first = await b.account.transfers.watchFiles(roomB, old)
  t.ok(['done', 'waiting', 'downloading'].includes(first.state))
  if (first.state !== 'done') await theirs
  t.pass("the other's core, from before 9.2")

  // A delete ends what it watched
  t.is(b.account._incoming.size, 1)
  b.account.roomOpen._room(roomB).emit('deleted', [old])
  t.is(b.account._incoming.size, 0, 'a deleted message watches nothing')
  await a.account.transfers.watchFiles(roomA, old)
  await a.account.close()
  t.is(a.account._incoming.size, 0, 'a closed account watches nothing')
  await t.exception(b.account.transfers.watchFiles('nope', old), /Room not found/)
  t.is(b.account._incoming.size, 0)
})

test("should route a message's files on screen from the view", async (t) => {
  const calls = []
  const written = []
  const status = { state: 'downloading', bytes: 1, size: 2, sources: 1, speed: null, left: null }
  const account = {
    transfers: {
      watchFiles: (roomId, messageId) => {
        calls.push(['watch', roomId, messageId])
        return status
      },
      retryFiles: (roomId, messageId) => {
        calls.push(['retry', roomId, messageId])
        return status
      },
      unwatchFiles: (roomId, messageId) => calls.push(['unwatch', roomId, messageId]),
      downloadFiles: (roomId, messageId) => {
        calls.push(['download', roomId, messageId])
        return status
      }
    }
  }
  const handle = createIPCHandler({
    session: { requireAccount: () => account },
    pear: {},
    write: (data) => written.push(JSON.parse(data)),
    exit: () => {},
    log: () => {}
  })
  await handle(JSON.stringify({ type: 'watch-files', roomId: 'r', messageId: 'm' }))
  await handle(JSON.stringify({ type: 'retry-files', roomId: 'r', messageId: 'm' }))
  await handle(JSON.stringify({ type: 'unwatch-files', roomId: 'r', messageId: 'm' }))
  await handle(JSON.stringify({ type: 'download-files', roomId: 'r', messageId: 'm' }))
  t.alike(calls, [
    ['watch', 'r', 'm'],
    ['retry', 'r', 'm'],
    ['unwatch', 'r', 'm'],
    ['download', 'r', 'm']
  ])
  t.alike(written, [
    { type: 'file-progress', roomId: 'r', messageId: 'm', ...status },
    { type: 'file-progress', roomId: 'r', messageId: 'm', ...status },
    { type: 'files-asked', roomId: 'r', messageId: 'm' },
    { type: 'file-progress', roomId: 'r', messageId: 'm', ...status }
  ])
})

test("should measure a voice message's pieces, wait for its sender, and have nothing to measure while it records", async (t) => {
  t.timeout(120000)
  const { a, b, roomA, roomB, swarms } = await twoPeople(t)
  const pieces = [b4a.alloc(70000, 1), b4a.alloc(70000, 2), b4a.alloc(9000, 3)]
  const size = 149000
  const pending = { state: 'pending', bytes: 0, size: 0, sources: 0, speed: null, left: null }
  const clipId = await a.account.transfers.startClip(roomA, { kind: 'voice' })
  for (const piece of pieces.slice(0, 2)) {
    await a.account.transfers.addClipChunk(roomA, clipId, piece)
  }
  t.alike(
    await a.account.transfers.watchFiles(roomA, clipId),
    pending,
    'still recording: its pieces still come'
  )
  t.alike(await a.account.transfers.retryFiles(roomA, clipId), pending)
  t.is(a.account._incoming.size, 0, 'nothing kept: it ends later')
  // The view stopping before the answer is in: nothing is left over
  const racing = a.account.transfers.watchFiles(roomA, clipId)
  a.account.transfers.unwatchFiles(roomA, clipId)
  t.alike(await racing, pending)

  await a.account.transfers.addClipChunk(roomA, clipId, pieces[2])
  await a.account.transfers.endClip(roomA, clipId, { duration: 4000, waveform: [10, 90] })
  const own = await a.account.transfers.watchFiles(roomA, clipId)
  t.alike(
    own,
    { state: 'done', bytes: size, size, sources: 0, speed: null, left: null },
    "the sender's own is all here"
  )
  a.account.transfers.unwatchFiles(roomA, clipId)

  // B has the message, its key and the end of the clip, but none of its bytes, and A goes
  await untilOpen(b.account, roomB, clipId)
  while (!(await b.account.roomOpen._room(roomB).clips.getClip(clipId)).done) await sleep(50)
  await a.close()
  const waiting = await b.account.transfers.watchFiles(roomB, clipId)
  t.alike(
    waiting,
    { state: 'waiting', bytes: 0, size, sources: 0, speed: null, left: null },
    'nobody has it'
  )

  const done = progressOf(b.account, clipId, 'done')
  await openPerson(t, swarms[2], { dir: a.dir, identity: a.identity })
  t.alike(await done, { state: 'done', bytes: size, size, sources: 0, speed: null, left: null })
  b.account.transfers.unwatchFiles(roomB, clipId)
  t.is(b.account._incoming.size, 0)
})

test('should measure the pieces of a video message from before 9.2, and of one deleted', async (t) => {
  t.timeout(120000)
  const { a, b, roomA, roomB } = await twoPeople(t)
  const room = a.account.roomOpen._room(roomA)
  // An older app's clip: its pieces in the room's shared core, their records in the clear
  const key = idEnc.normalize(room.blobs.core.key)
  const first = await room.blobs.put(b4a.from('an old clip '.repeat(20)))
  const second = await room.blobs.put(b4a.from('and its end'))
  const clip = await addLegacyMessage(room, 'Video message', { at: 5, clip: true })
  const record = (n, extra) => ({ id: clip + '/00000' + n, blob: extra.blob, info: extra.info })
  const pieces = [
    record(0, { blob: { key, ...first, encrypted: true }, info: { clip, fragIdx: 0 } }),
    record(1, { blob: { key, ...second, encrypted: true }, info: { clip, fragIdx: 1 } })
  ]
  await room.base.append(Dispatch.encode('@capy/add-video', pieces[0]))
  t.is((await room.clips.clipParts(clip)).pending, true, 'it has not ended')
  await room.base.append(Dispatch.encode('@capy/add-video', pieces[1]))
  await room.base.append(
    Dispatch.encode('@capy/add-video', {
      id: clip + '/000002',
      blob: {},
      info: { clip, fragIdx: 2, end: true }
    })
  )
  const size = first.byteLength + second.byteLength
  const { parts, locked, pending } = await room.clips.fileParts(clip)
  t.is(parts.length, 2, 'a part per piece')
  t.is(parts[0].core, room.blobs.core, "this device's own core")
  t.absent(locked)
  t.absent(pending)
  t.alike(await a.account.transfers.watchFiles(roomA, clip), {
    state: 'done',
    bytes: size,
    size,
    sources: 0,
    speed: null,
    left: null
  })

  while (!(await b.account.roomOpen._room(roomB).getMessage(clip))) await sleep(50)
  while (!(await b.account.roomOpen._room(roomB).clips.getClip(clip)).done) await sleep(50)
  const theirs = progressOf(b.account, clip, 'done')
  const seen = await b.account.transfers.watchFiles(roomB, clip)
  t.is(seen.size, size)
  if (seen.state !== 'done') await theirs
  t.pass("the other's core, from before 9.2")
  b.account.transfers.unwatchFiles(roomB, clip)

  // A deleted one has no pieces to measure
  a.account.transfers.unwatchFiles(roomA, clip)
  await room.edits.deleteMessage(clip)
  t.alike((await room.clips.clipParts(clip)).parts, [])
  t.alike(await a.account.transfers.watchFiles(roomA, clip), {
    state: 'done',
    bytes: 0,
    size: 0,
    sources: 0,
    speed: null,
    left: null
  })

  // What a watch made is closed with the account, whatever it made
  a.account._incoming.set('r/x', Promise.resolve({ state: 'locked' }))
  a.account._incoming.set('r/y', Promise.reject(new Error('it broke')))
  await a.account.close()
  t.is(a.account._incoming.size, 0)
})

test('should say how fast it comes, and how long is left once the speed is steady', async (t) => {
  const core = new FakeCore([], [peer({ contiguous: 100 })])
  const incoming = new Incoming([{ core, blob: blob(0, 100, 100000) }], { every: 5 })
  incoming.rate = new Rate({ window: 400, least: 50 }) // the same math, on a shorter clock
  await incoming.ready()
  incoming.start()
  t.alike(
    [incoming.status().speed, incoming.status().left],
    [null, null],
    'nothing has come: no speed'
  )
  for (let i = 0; i < 40; i++) {
    core.give(i)
    await sleep(10)
  }
  const status = incoming.status()
  t.is(status.state, 'downloading')
  t.ok(status.speed > 0 && status.speed < 400000, `measured (${status.speed} B/s)`)
  t.ok(Number.isInteger(status.left) && status.left >= 1, `with the time left (${status.left} s)`)
  await sleep(450)
  t.is(incoming.status().speed, null, 'it falls to nothing when blocks stop')
  incoming.close()
})

test('should ignore a range that finishes after it was replaced', async (t) => {
  const core = new FakeCore([], [peer({ contiguous: 10 })])
  const incoming = new Incoming([{ core, blob: blob(0, 2, 20) }])
  await incoming.ready()
  incoming.start()
  const old = core.ranges[0]
  incoming.retry()
  t.is(core.ranges.length, 2, 'asked again')
  await incoming._partDone(incoming.parts[0], old) // the first range says it is done, late
  t.is(incoming.status().state, 'downloading', 'the late word counts for nothing')
  incoming.close()
})
