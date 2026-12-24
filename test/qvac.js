const test = require('brittle')
const b4a = require('b4a')
const FramedStream = require('framed-stream')
const PearRuntime = require('pear-runtime')
const { BAD_INSTRUCTION } = require('../workers/lib/photo-edit')
const { BYTES } = require('../workers/lib/limits')

// the qvac worker as the app runs it, with a home of its own: no model is on it
async function worker(t) {
  const home = await t.tmp()
  const before = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  Object.assign(process.env, { HOME: home, USERPROFILE: home })
  const run = PearRuntime.run(require.resolve('../workers/qvac.js'))
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  const pipe = new FramedStream(run)
  const answers = []
  const waiting = []
  pipe.on('data', (data) => {
    answers.push(JSON.parse(b4a.toString(data)))
    for (const wait of waiting.splice(0)) wait()
  })
  const exited = new Promise((resolve) => run.once('exit', resolve))
  t.teardown(async () => {
    pipe.write('pear:shutdown')
    await exited
  })
  return {
    send: (msg) => pipe.write(JSON.stringify(msg)),
    async next(match) {
      while (true) {
        const found = answers.findIndex(match)
        if (found !== -1) return answers.splice(found, 1)[0]
        await new Promise((resolve) => waiting.push(resolve))
      }
    }
  }
}

const JPEG = b4a.toString(b4a.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), 'base64')
const NO_READER = 'The text reading model is not on this device: download it in Settings'
const NOT_WEBP = `The photo must be a WebP of at most ${BYTES.photo / 1024} KB`

test(
  'should say a picture is not read without the reader, and forget a cancel that came after',
  { skip: typeof Bare !== 'undefined', timeout: 60000 },
  async (t) => {
    const qvac = await worker(t)
    qvac.send({ t: 'status' })
    const status = await qvac.next((msg) => msg.t === 'status')
    t.is(status.ocr?.cached, false, 'the reader is listed, not here')
    const read = (id) => qvac.send({ t: 'read-image', id, image: JPEG })
    const answer = (id) => qvac.next((msg) => msg.id === id)
    read('ocr:1')
    t.is((await answer('ocr:1')).message, NO_READER, 'a read says the reader is missing')
    qvac.send({ t: 'cancel', id: 'ocr:1' })
    read('ocr:1')
    const again = await answer('ocr:1')
    t.is(again.message, NO_READER, 'a read with that id later is not dropped')
    t.absent(again.cancelled)
  }
)

test(
  'should drop both reads of one id that a cancel reached, the one still waiting too',
  { skip: typeof Bare !== 'undefined', timeout: 60000 },
  async (t) => {
    const qvac = await worker(t)
    qvac.send({ t: 'read-image', id: 'ocr:1', image: JPEG })
    qvac.send({ t: 'read-image', id: 'ocr:1', image: JPEG })
    qvac.send({ t: 'cancel', id: 'ocr:1' })
    const first = await qvac.next((msg) => msg.id === 'ocr:1')
    const second = await qvac.next((msg) => msg.id === 'ocr:1')
    t.ok(first.cancelled, 'the first')
    t.ok(second.cancelled, 'the second, though the first ended before it')
  }
)

test(
  'should answer the photo edit frames by their ids, and let the photo model go, with no model on the device',
  { skip: typeof Bare !== 'undefined', timeout: 60000 },
  async (t) => {
    const qvac = await worker(t)
    const answer = (id) => qvac.next((msg) => msg.id === id)
    qvac.send({ t: 'photo-edit', id: 'photo:1', photo: JPEG, instruction: ' ' })
    t.is((await answer('photo:1')).message, BAD_INSTRUCTION, 'an edit with nothing said')
    qvac.send({ t: 'photo-edit', id: 'photo:2', photo: JPEG, instruction: 'add a hat' })
    t.is((await answer('photo:2')).message, NOT_WEBP, 'an edit of a photo no profile takes')
    qvac.send({ t: 'photo-delete', id: 'photo-delete:3' })
    const removed = await answer('photo-delete:3')
    t.alike(
      removed,
      { t: 'photo-deleted', id: 'photo-delete:3' },
      'a model not there goes all the same'
    )
    qvac.send({ t: 'unload', kind: 'image' })
    const gone = await qvac.next((msg) => msg.kind === 'image' || msg.t === 'error')
    t.alike(gone, { t: 'unloaded', kind: 'image' }, 'what a phone sends when it leaves the screen')
    qvac.send({ t: 'unload', kind: 'video' })
    const refused = await qvac.next((msg) => msg.t === 'error')
    t.is(
      refused.message,
      'kind must be one of asr, llm, embed, ocr',
      'any other kind is still refused'
    )
  }
)
