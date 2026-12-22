const test = require('brittle')
const edit = require('../workers/lib/photo-edit')

const sdk = {
  FLUX_2_KLEIN_4B_Q4_0: { name: 'FLUX_2_KLEIN_4B_Q4_0', expectedSize: 2460394048 },
  QWEN3_4B_Q4_K_M: { name: 'QWEN3_4B_Q4_K_M', expectedSize: 2497281312 },
  FLUX_2_KLEIN_4B_VAE: { name: 'FLUX_2_KLEIN_4B_VAE', expectedSize: 168120878 }
}

test('should take a short instruction in any language, on one line', (t) => {
  t.is(edit.instructionOf('  make it a cartoon \n'), 'make it a cartoon')
  t.is(edit.instructionOf('deixa em\t estilo   animado'), 'deixa em estilo animado')
  t.is(edit.instructionOf('اجعلها رسماً متحركاً'), 'اجعلها رسماً متحركاً')
  t.is(
    edit.instructionOf('😀'.repeat(edit.MAX_INSTRUCTION)),
    '😀'.repeat(edit.MAX_INSTRUCTION),
    'counted in characters, not UTF-16 units'
  )
  for (const bad of ['', '   ', 'x'.repeat(edit.MAX_INSTRUCTION + 1), null, undefined, 5, {}]) {
    t.exception(() => edit.instructionOf(bad), new RegExp(edit.BAD_INSTRUCTION), String(bad))
  }
})

test('should ask FLUX.2 to change the photo and keep the person', (t) => {
  t.is(
    edit.promptOf('make it a watercolor painting'),
    'Edit @image1: make it a watercolor painting. Keep the same person, with the same face, pose and framing.'
  )
})

test('should load FLUX.2 [klein] with its Qwen3 encoder and its VAE', (t) => {
  t.alike(edit.loadConfigOf(sdk), {
    prediction: 'flux2_flow',
    llmModelSrc: sdk.QWEN3_4B_Q4_K_M,
    vaeModelSrc: sdk.FLUX_2_KLEIN_4B_VAE,
    vaeConvDirect: false
  })
})

test('should edit at 512 pixels in four steps, from the photo as its reference', (t) => {
  const png = new Uint8Array([1, 2, 3])
  t.alike(
    edit.requestOf({ modelId: 'm', requestId: 'photo-1', instruction: 'pixel art', png, seed: 7 }),
    {
      modelId: 'm',
      requestId: 'photo-1',
      prompt: edit.promptOf('pixel art'),
      initImages: [png],
      width: 512,
      height: 512,
      steps: 4,
      cfgScale: 1,
      samplingMethod: 'euler',
      seed: 7
    }
  )
  t.alike(edit.SIDES, [512, 384, 256], 'the sides tried to keep a profile photo in 32 KB')
})

test('should say how much the three files take, or nothing when one is unknown', (t) => {
  t.is(edit.sizeOf(sdk), 2460394048 + 2497281312 + 168120878)
  t.is(edit.sizeOf({ ...sdk, FLUX_2_KLEIN_4B_VAE: { name: 'FLUX_2_KLEIN_4B_VAE' } }), null)
  t.is(edit.sizeOf({}), null)
  t.is(edit.sizeOf(null), null)
})

test('should add up the files the model still needs into one download', (t) => {
  const done = new Map()
  t.alike(edit.downloadOf(done, 300), { downloaded: 0, total: 300, percentage: 0 })
  done.set('flux', 100)
  done.set('vae', 50)
  t.alike(edit.downloadOf(done, 300), { downloaded: 150, total: 300, percentage: 50 })
  done.set('flux', 120)
  t.is(edit.downloadOf(done, 300).downloaded, 170, 'a file reported again counts once')
  done.set('encoder', 500)
  t.alike(edit.downloadOf(done, 300), { downloaded: 300, total: 300, percentage: 100 })
  t.alike(edit.downloadOf(new Map([['x', 5]]), 0), { downloaded: 0, total: 0, percentage: 0 })
})
