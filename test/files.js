const test = require('brittle')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const Corestore = require('corestore')
const Hyperblobs = require('hyperblobs')
const Account = require('../workers/lib/account')
const createIPCHandler = require('../workers/lib/ipc')
const {
  SEND_FILE,
  Uploads,
  cleanName,
  cleanType,
  isBlob,
  isUploadId,
  mediaOf,
  fileStart,
  fileChunk,
  filePathOf,
  filesMessage,
  filesView
} = require('../workers/lib/files')
const { createSwarms, newIdentity } = require('./helpers')

const KEY = 'yrbzmbmq5jbcmwjbbpyobwxksk1nkqdaj9x4mi4fp4u5j9ffg4eo' // any valid core key, z32
const PREVIEW = 'data:image/webp;base64,UklGRg=='
const blob = (fields = {}) => ({
  key: KEY,
  blockOffset: 0,
  blockLength: 1,
  byteOffset: 0,
  byteLength: 5,
  ...fields
})

async function openBlobs(t) {
  const store = new Corestore(await t.tmp())
  const blobs = new Hyperblobs(store.get({ name: 'blobs' }))
  await blobs.ready()
  t.teardown(() => store.close())
  return blobs
}

async function writeTmp(t, name, data) {
  const dir = await t.tmp()
  const file = path.join(dir, name)
  await fs.promises.writeFile(file, data)
  return file
}

test('should stream a file off disk into a blob, as the docs do', async (t) => {
  const blobs = await openBlobs(t)
  const uploads = new Uploads(blobs)
  const big = b4a.alloc(600 * 1024, 3) // past a progress step
  const file = await writeTmp(t, 'clip.mp4', big)
  const told = []
  const added = await uploads.fromPath(file, { onProgress: (bytes) => told.push(bytes) })
  t.is(added.name, 'clip.mp4')
  t.is(added.type, 'video/mp4', 'its type from its name')
  t.is(added.size, big.byteLength)
  t.ok(isBlob(added.blob))
  t.is(told[told.length - 1], big.byteLength, 'progress ends at the whole file')
  t.ok(told.length >= 2)
  t.alike(await blobs.get(added.blob), big)

  const text = await uploads.fromPath(await writeTmp(t, 'notes.txt', 'hi'))
  t.is(text.type, 'text/plain', 'without its charset')
  await t.exception(uploads.fromPath(path.dirname(file)), /Only files/)
  await t.exception(uploads.fromPath(path.join(path.dirname(file), 'nope')), /ENOENT|no such/i)
})

test('should refuse a file over 10 MB from disk, which goes as a big one (1.0.15)', async (t) => {
  t.is(SEND_FILE, 10e6, '10 MB, 25 MB from 1.0.10 to 1.0.14')
  const uploads = new Uploads(await openBlobs(t))
  const file = await writeTmp(t, 'huge.bin', '')
  await fs.promises.truncate(file, SEND_FILE + 1) // sparse: no real 10 MB written
  await t.exception(uploads.fromPath(file), /at most 10 MB/)
})

test('should write a pasted file in pieces and say where its bytes are', async (t) => {
  const blobs = await openBlobs(t)
  const uploads = new Uploads(blobs)
  const id = uploads.start({ name: 'paste.png', type: 'image/png', size: 11 })
  t.ok(isUploadId(id))
  t.is(await uploads.write(id, b4a.from('hello ')), 6)
  t.is(await uploads.write(id, b4a.from('world')), 11)
  const done = await uploads.end(id)
  t.is(done.name, 'paste.png')
  t.is(done.type, 'image/png')
  t.is(done.size, 11)
  t.ok(isBlob(done.blob), 'a blob id with the core key')
  t.is(b4a.toString(done.bytes), 'hello world', 'small enough: kept for its preview')
  t.is(b4a.toString(await blobs.get(done.blob)), 'hello world')
  await t.exception(uploads.write(id, b4a.from('x')), /No file is being sent/, 'it ended')

  // A big piece fills the stream's buffer: the write waits for it to drain; not kept
  const big = b4a.alloc(21 * 1024 * 1024, 7)
  const second = uploads.start({ name: 'big', type: 'image/png', size: big.byteLength })
  t.is(await uploads.write(second, big), big.byteLength)
  const end = await uploads.end(second)
  t.is(end.blob.byteLength, big.byteLength)
  t.is(end.bytes, null)
})

test('should refuse pieces that do not match what the file said', async (t) => {
  const uploads = new Uploads(await openBlobs(t))
  const meta = (size) => ({ name: 'f', type: 'text/plain', size })
  const over = uploads.start(meta(3))
  await t.exception(uploads.write(over, b4a.from('four')), /More bytes/)
  t.absent(uploads.open.has(over), 'given up')

  const under = uploads.start(meta(10))
  await uploads.write(under, b4a.from('half'))
  await t.exception(uploads.end(under), /ended before all its bytes/)

  const dropped = uploads.start(meta(5))
  uploads.abort(dropped)
  uploads.abort(dropped) // already gone
  t.absent(uploads.open.has(dropped))
  uploads.start(meta(1))
  uploads.start(meta(1))
  uploads.close()
  t.is(uploads.open.size, 0, 'closing gives up on every upload')
})

test('should clean names and types it is given', (t) => {
  t.is(cleanName('../../etc/passwd'), 'passwd', 'no folders')
  t.is(cleanName('C:\\Users\\ana\\report.pdf'), 'report.pdf')
  t.is(cleanName('a\u0000b\u0007c\u007f.txt'), 'abc.txt', 'no control characters')
  t.is(cleanName('..'), 'file')
  t.is(cleanName('   '), 'file')
  t.is(cleanName(42), 'file')
  t.is([...cleanName('x'.repeat(300))].length, 200, 'not too long')
  t.is(cleanType('IMAGE/PNG'), 'image/png')
  t.is(cleanType('text/plain; charset=utf-8'), 'text/plain')
  t.is(cleanType('not a type'), 'application/octet-stream')
  t.is(cleanType(null), 'application/octet-stream')
})

test('should check what the view sends about files', (t) => {
  t.alike(fileStart({ name: 'a/b.png', mime: 'image/png', size: 10 }), {
    name: 'b.png',
    type: 'image/png',
    size: 10
  })
  // A pasted file has no path, so it can't be a big one: 10 MB at most
  t.is(fileStart({ name: 'p.png', mime: 'image/png', size: SEND_FILE }).size, SEND_FILE)
  t.exception(() => fileStart({ name: 'big', mime: '', size: SEND_FILE + 1 }), /at most 10 MB/)
  t.exception(() => fileStart({ name: 'odd', size: 1.5 }), /at most 10 MB/)

  const id = 'ab'.repeat(16)
  t.is(b4a.toString(fileChunk({ uploadId: id, data: 'aGk=' }).data), 'hi')
  t.exception(() => fileChunk({ uploadId: 'x', data: 'aGk=' }), /uploadId/)
  for (const data of [42, '', 'abc', 'no base64!', 'A'.repeat(1400004)]) {
    t.exception(() => fileChunk({ uploadId: id, data }), /base64 piece/)
  }
  t.absent(isUploadId(null))

  t.is(filePathOf({ path: '/Users/ana/cat.png' }), '/Users/ana/cat.png')
  for (const bad of [42, 'relative/cat.png', '/' + 'x'.repeat(4096)]) {
    t.exception(() => filePathOf({ path: bad }), /absolute path/)
  }
})

test('should keep only sensible sizes, lengths and previews', (t) => {
  t.alike(mediaOf({ width: 640, height: 480, duration: 3.5, preview: PREVIEW }), {
    width: 640,
    height: 480,
    duration: 3.5,
    preview: PREVIEW
  })
  t.alike(mediaOf({ width: 640 }), {}, 'both sides')
  t.alike(mediaOf({ width: 0, height: 0 }), {}, 'no zero-sized pictures')
  t.alike(mediaOf({ duration: -1, preview: 'data:text/html;base64,PGI+' }), {})
  t.alike(mediaOf({ preview: 'data:image/webp;base64,' + 'A'.repeat(100 * 1024) }), {})
  t.alike(mediaOf(null), {})
})

test('should check the message that shares files', (t) => {
  const file = { name: 'cat.png', type: 'image/png', size: 5, blob: blob() }
  t.alike(filesMessage({ text: '  look ', files: [file] }), {
    text: 'look',
    files: [{ name: 'cat.png', type: 'image/png', size: 5, blob: blob() }]
  })
  const full = filesMessage({
    files: [
      { ...file, blob: { ...blob(), extra: 'dropped' }, width: 640, height: 480, preview: PREVIEW }
    ]
  })
  t.alike(full.files[0], {
    name: 'cat.png',
    type: 'image/png',
    size: 5,
    blob: blob(),
    width: 640,
    height: 480,
    preview: PREVIEW
  })
  t.is(full.text, '', 'a caption is optional')

  t.exception(() => filesMessage({ text: 42, files: [file] }), /text must be/)
  t.exception(() => filesMessage({ text: 'x'.repeat(4097), files: [file] }), /text must be/)
  t.exception(() => filesMessage({ files: [] }), /1 to 10 files/)
  t.exception(() => filesMessage({ files: new Array(11).fill(file) }), /1 to 10 files/)
  t.exception(() => filesMessage({ files: 'cat' }), /1 to 10 files/)
  t.exception(() => filesMessage({ files: [null] }), /its size/)
  t.exception(() => filesMessage({ files: [{ ...file, size: -1 }] }), /its size/)
  t.exception(() => filesMessage({ files: [{ ...file, blob: {} }] }), /its size/)
  t.exception(() => filesMessage({ files: [{ ...file, blob: blob({ key: 'nope' }) }] }), /its size/)
  t.exception(() => filesMessage({ files: [{ ...file, size: 6 }] }), /don't match/)
  t.exception(() => filesMessage({ files: [{ ...file, preview: '<svg>' }] }), /data: URL/)
  t.absent(isBlob(null))
  t.absent(isBlob({ key: 42 }))
  t.absent(isBlob(blob({ byteLength: -1 })))

  // A ref may say its core is encrypted with the room's key, and keeps saying so
  const sealed = { ...file, blob: blob({ encrypted: true }) }
  t.alike(filesMessage({ files: [sealed] }).files[0].blob, blob({ encrypted: true }))
  t.ok(isBlob(blob({ encrypted: true })))
  for (const encrypted of [false, 'yes', 1, null]) {
    t.absent(isBlob(blob({ encrypted })), 'encrypted is true or absent')
  }
})

test("should show the view a message's files, whoever wrote them", (t) => {
  t.alike(filesView('nope'), [])
  t.alike(
    filesView([
      {
        name: '../x.mov',
        type: 'video/quicktime',
        size: 9,
        width: 1920,
        height: 1080,
        duration: 2,
        preview: PREVIEW
      },
      {
        name: 'bad',
        type: 'text/html',
        size: -3,
        width: 10,
        preview: 'javascript:alert(1)',
        blob: blob()
      },
      null
    ]),
    [
      {
        name: 'x.mov',
        type: 'video/quicktime',
        size: 9,
        width: 1920,
        height: 1080,
        duration: 2,
        preview: PREVIEW
      },
      { name: 'bad', type: 'text/html', size: 0 },
      { name: 'file', type: 'application/octet-stream', size: 0 }
    ]
  )
})

// Two people in a room, the way main.js builds accounts; A makes previews
async function twoPeople(t, { preview } = {}) {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const accounts = []
  for (const swarm of [swarmA, swarmB]) {
    const store = new Corestore(await t.tmp())
    swarm.on('connection', (connection) => {
      connection.on('error', () => {})
      if (!store.closing) store.replicate(connection)
    })
    const account = new Account(store.namespace('account'), swarm, {
      identity: await newIdentity(),
      preview: accounts.length === 0 ? preview : undefined
    })
    t.teardown(async () => {
      await account.close()
      await store.close()
    })
    await account.ready()
    accounts.push(account)
  }
  const [a, b] = accounts
  const roomA = await a.roomList.addRoom('Design', { at: 1 })
  const roomB = await b.roomList.joinRoom((await a.roomList.getRooms())[0].invite)
  return { a, b, roomA, roomB }
}

function nextMessage(account, roomId, filter) {
  return new Promise((resolve) => {
    account.on('messages', function onmessages(id, messages) {
      const message = id === roomId && messages.find(filter)
      if (!message) return
      account.removeListener('messages', onmessages)
      resolve(message)
    })
  })
}

test('should share files in a room, as links to their bytes', async (t) => {
  const previewed = []
  const preview = (source, type) => {
    previewed.push([typeof source === 'string' ? 'path' : 'bytes', type])
    const found = type.startsWith('image/')
      ? { preview: PREVIEW, width: 2, height: 1 }
      : { width: 'odd' }
    return Promise.resolve(found)
  }
  const { a, b, roomA, roomB } = await twoPeople(t, { preview })
  const photoPath = await writeTmp(t, 'plan.png', 'not really a png')
  const photo = await a.transfers.addFilePath(roomA, photoPath)
  t.alike(
    { ...photo, blob: isBlob(photo.blob) },
    {
      name: 'plan.png',
      type: 'image/png',
      size: 16,
      blob: true,
      preview: PREVIEW,
      width: 2,
      height: 1
    },
    'a picked photo, read off disk, with its preview made in the worker'
  )
  const script = await a.transfers.addFilePath(roomA, await writeTmp(t, 'run.sh', ''))
  t.is(script.size, 0)
  t.absent('width' in script, 'a preview maker that makes no sense is ignored')

  const pasted = await a.transfers.startFile(roomA, {
    name: 'paste.png',
    type: 'image/png',
    size: 3
  })
  await a.transfers.writeFile(roomA, pasted, b4a.from('png'))
  const paste = await a.transfers.endFile(roomA, pasted)
  t.is(paste.preview, PREVIEW, "a pasted image's preview from its bytes")
  t.absent('bytes' in paste)
  const huge = b4a.alloc(21 * 1024 * 1024, 1) // too big to keep for a preview
  const big = await a.transfers.startFile(roomA, {
    name: 'huge.png',
    type: 'image/png',
    size: huge.byteLength
  })
  await a.transfers.writeFile(roomA, big, huge)
  t.absent(
    'preview' in (await a.transfers.endFile(roomA, big)),
    'a big pasted image goes without one'
  )
  const dropped = await a.transfers.startFile(roomA, { name: 'x', type: 'text/plain', size: 1 })
  a.transfers.abortFile(roomA, dropped)
  t.alike(previewed, [
    ['path', 'image/png'],
    ['path', 'application/x-sh'],
    ['bytes', 'image/png']
  ])

  const shown = nextMessage(b, roomB, (message) => message.files)
  const id = await a.transfers.addFiles(
    roomA,
    filesMessage({ text: 'the plan', files: [photo, script] })
  )
  const seen = await shown
  t.is(seen.id, id)
  t.is(seen.text, 'the plan')
  t.alike(seen.files, [
    { name: 'plan.png', type: 'image/png', size: 16, width: 2, height: 1, preview: PREVIEW },
    { name: 'run.sh', type: 'application/x-sh', size: 0 }
  ])

  const [image, shell] = await b.transfers.getFiles(roomB, id)
  t.ok(image.link.startsWith('http://127.0.0.1:'), 'served by the blob server')
  t.ok(image.link.includes('type=image%2Fpng'), 'a photo is served as a photo')
  t.ok(shell.link.includes('type=application%2Foctet-stream'), 'anything else as bytes to save')

  // The bytes came over from the message's own core, which B opened with its secret
  const core = b.roomOpen._room(roomB).media.get(photo.blob.key).core
  t.ok(core, "B opened the message's core")
  t.is(b4a.toString(await new Hyperblobs(core).get(photo.blob)), 'not really a png')

  // A record another app wrote wrong still answers, without a link
  const odd = await a.roomOpen
    ._room(roomA)
    .messages.addMessage('broken', { at: Date.now(), files: [{ name: 'x' }] })
  t.alike(await a.transfers.getFiles(roomA, odd), [{ link: null }])
  const plain = await a.roomOpen._room(roomA).messages.addMessage('no files', { at: Date.now() })
  t.alike(await a.transfers.getFiles(roomA, plain), [], 'a message without files has none')
  await t.exception(a.transfers.getFiles(roomA, 'nope'), /Message not found/)

  // Without a preview maker, files go without previews
  const bare = await b.transfers.addFilePath(roomB, photoPath)
  t.absent('preview' in bare)
  const bytes = await b.transfers.startFile(roomB, { name: 'p.png', type: 'image/png', size: 1 })
  await b.transfers.writeFile(roomB, bytes, b4a.from('p'))
  t.absent('preview' in (await b.transfers.endFile(roomB, bytes)))
})

test('should route files from the view', async (t) => {
  const calls = []
  const written = []
  const record = { name: 'hi.txt', type: 'text/plain', size: 5, blob: blob() }
  const account = {
    transfers: {
      addFilePath: (roomId, filePath, { onProgress }) => {
        calls.push(['addFilePath', roomId, filePath])
        onProgress(3)
        return record
      },
      startFile: (roomId, file) => {
        calls.push(['startFile', roomId, file])
        return 'ab'.repeat(16)
      },
      writeFile: (roomId, uploadId, data) => {
        calls.push(['writeFile', roomId, uploadId, b4a.toString(data)])
        return 2
      },
      endFile: (roomId, uploadId) => {
        calls.push(['endFile', roomId, uploadId])
        return record
      },
      abortFile: (roomId, uploadId) => calls.push(['abortFile', roomId, uploadId]),
      addFiles: (roomId, message) => {
        calls.push(['addFiles', roomId, message.text, message.files.length])
        return 'm1'
      },
      getFiles: (roomId, messageId) => {
        calls.push(['getFiles', roomId, messageId])
        return [{ link: 'http://x' }]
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
  const send = (message) => handle(JSON.stringify(message))
  const uploadId = 'ab'.repeat(16)
  await send({ type: 'file-add', roomId: 'r1', ref: 6, path: '/tmp/hi.txt' })
  await send({ type: 'file-add', roomId: 'r1', ref: 6, path: 'hi.txt' })
  await send({
    type: 'file-start',
    roomId: 'r1',
    ref: 7,
    name: 'a/hi.txt',
    mime: 'text/plain',
    size: 2
  })
  await send({ type: 'file-chunk', roomId: 'r1', ref: 7, uploadId, data: 'aGk=' })
  await send({ type: 'file-end', roomId: 'r1', ref: 7, uploadId })
  await send({ type: 'file-abort', roomId: 'r1', uploadId })
  await send({ type: 'file-abort', roomId: 'r1', uploadId: 'nope' })
  await send({ type: 'add-files', roomId: 'r1', ref: 8, text: 'hi', files: [record] })
  await send({ type: 'get-files', roomId: 'r1', messageId: 'm1' })
  t.alike(calls, [
    ['addFilePath', 'r1', '/tmp/hi.txt'],
    ['startFile', 'r1', { name: 'hi.txt', type: 'text/plain', size: 2 }],
    ['writeFile', 'r1', uploadId, 'hi'],
    ['endFile', 'r1', uploadId],
    ['abortFile', 'r1', uploadId],
    ['addFiles', 'r1', 'hi', 1],
    ['getFiles', 'r1', 'm1']
  ])
  t.alike(written, [
    { type: 'file-progress', roomId: 'r1', ref: 6, bytes: 3 },
    { type: 'file-done', roomId: 'r1', ref: 6, file: record },
    {
      type: 'error',
      request: 'file-add',
      roomId: 'r1',
      message: 'path must be the absolute path of a file'
    },
    { type: 'file-started', roomId: 'r1', ref: 7, uploadId },
    { type: 'file-progress', roomId: 'r1', ref: 7, bytes: 2 },
    { type: 'file-done', roomId: 'r1', ref: 7, file: record },
    {
      type: 'error',
      request: 'file-abort',
      roomId: 'r1',
      message: 'uploadId must be an upload id'
    },
    { type: 'files-added', roomId: 'r1', ref: 8, messageId: 'm1' },
    { type: 'files', roomId: 'r1', messageId: 'm1', files: [{ link: 'http://x' }] }
  ])
})
