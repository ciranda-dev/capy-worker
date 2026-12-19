const test = require('brittle')
const b4a = require('b4a')
const Hyperblobs = require('hyperblobs')
const Dispatch = require('../spec/dispatch')
const { MAX_CLIP } = require('../workers/lib/files')
const { createSwarms } = require('./helpers')
const { NO_SUCH, openRoom, textsOf, textsAndMessages } = require('./helpers/room')

test('should record a video message as blobs, and play it on another device', async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await openRoom(t, swarmA)
  const b = await openRoom(t, swarmB, { invite: await a.room.getInvite() })

  const clipId = await a.room.clips.addClip({ at: 7 })
  t.ok(/^0{14}7-[0-9a-f]{8}$/.test(clipId), 'the clip is a message')
  const pieces = [b4a.from('webm header'), b4a.from('second'), b4a.from('third')]
  await Promise.all(pieces.map((piece) => a.room.clips.addFragment(clipId, piece))) // in order anyway
  const recording = await a.room.clips.getClip(clipId)
  t.alike(
    recording.fragments.map((fragment) => fragment.fragIdx),
    [0, 1, 2]
  )
  t.absent(recording.done, 'still recording')
  await a.room.clips.endClip(clipId)
  t.exception(() => a.room.clips.addFragment(clipId, pieces[0]), /No video message is recording/)
  await t.exception(a.room.clips.endClip(clipId), /No video message is recording/)
  t.ok((await a.room.clips.getClip(clipId)).done, 'ended')
  t.is(
    (await a.room.clips.getClip(clipId)).meta,
    null,
    'a video message says nothing more at its end'
  )

  t.alike(await textsOf(b.room, 1), ['Video message'])
  let clip = await b.room.clips.getClip(clipId)
  while (!clip.done) {
    await new Promise((resolve) => b.room.once('update', resolve))
    clip = await b.room.clips.getClip(clipId)
  }
  t.is(clip.fragments.length, 3, 'B sees every piece')
  const key = clip.fragments[0].blob.key
  t.ok(b.room.media.has(key), "B opened the clip's own core, with its secret (9.2)")
  await b.room.clips.getClip(clipId)
  const blobs = new Hyperblobs(b.room.media.get(key).core)
  const played = []
  for (const fragment of clip.fragments) played.push(await blobs.get(fragment.blob))
  t.alike(played, pieces, 'the pieces come back as they were recorded')
  t.alike((await a.room.clips.getClip('000000000000000-00000000')).fragments, [], 'no such clip')
})

test('should keep a voice message as a clip, with its length and waveform at the end', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const a = await openRoom(t, swarm)
  const clipId = await a.room.clips.addClip({ at: 9, kind: 'voice' })
  await a.room.clips.addFragment(clipId, b4a.from('opus'))
  t.is((await a.room.clips.getClip(clipId)).meta, null, 'nothing known until it ends')
  await a.room.clips.endClip(clipId, { duration: 6100, waveform: [4, 60, 100, 12] })
  const clip = await a.room.clips.getClip(clipId)
  t.ok(clip.done)
  t.alike(clip.meta, { duration: 6100, waveform: [4, 60, 100, 12] })
  t.alike(await textsOf(a.room, 1), ['Voice message'])
})

test('should hold a video or voice message to 10 MB, what the blind peer carries', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const a = await openRoom(t, swarm)
  t.is(MAX_CLIP, 10e6, '10 MB, as the app says sizes (1.0.15; 25 MB from 1.0.10)')
  const clipId = await a.room.clips.addClip({ at: 10 })
  const second = b4a.alloc(1e6, 1) // a second of a video message is about a tenth of this
  for (let at = 0; at < MAX_CLIP / second.byteLength; at++) {
    await a.room.clips.addFragment(clipId, second)
  }
  await t.exception(
    async () => await a.room.clips.addFragment(clipId, b4a.from('one byte past it')),
    /A video or voice message can be up to 10 MB/
  )
  await a.room.clips.endClip(clipId)
  const clip = await a.room.clips.getClip(clipId)
  t.ok(clip.done, 'it ends with what came before the limit')
  t.is(clip.fragments.length, 10, 'all of it, exactly 10 MB, and nothing past it')

  const voice = await a.room.clips.addClip({ at: 11, kind: 'voice' })
  await t.exception(
    async () => await a.room.clips.addFragment(voice, b4a.alloc(MAX_CLIP + 1)),
    /up to 10 MB/,
    'a voice message too'
  )
  await a.room.clips.endClip(voice)
  t.is((await a.room.clips.getClip(voice)).fragments.length, 0)
})

test("should only take a clip's pieces from the device that wrote it", async (t) => {
  const [swarmA, swarmB] = await createSwarms(t, 2)
  const a = await openRoom(t, swarmA)
  const b = await openRoom(t, swarmB, { invite: await a.room.getInvite() })
  const clipId = await a.room.clips.addClip({ at: 1 })
  await a.room.messages.addMessage('just text', { at: 2 })
  const [, text] = await textsAndMessages(b.room, 2)

  // Each one well formed, so only who wrote it can fail it
  const forge = (info) =>
    b.room.base.append(
      Dispatch.encode('@capy/add-video', {
        id: info.clip ? info.clip + '/000000' : 'x' + Math.random(),
        blob: {},
        info: { ...info, end: true }
      })
    )
  await forge({ clip: clipId, fragIdx: 0 }) // someone else's clip
  await forge({ clip: text.id, fragIdx: 0 })
  await forge({ clip: NO_SUCH, fragIdx: 0 })
  await forge({ fragIdx: 0 })
  await b.room.base.append(Dispatch.encode('@capy/add-video', { id: 'y', blob: {} }))
  await b.room.messages.addMessage('done forging', { at: 3 })
  await textsOf(a.room, 3)
  t.is((await a.room.base.view.find('@capy/videos', {}).toArray()).length, 0, 'none of it counts')
})
