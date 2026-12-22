const MODEL = 'FLUX_2_KLEIN_4B_Q4_0'
const ENCODER = 'QWEN3_4B_Q4_K_M'
const VAE = 'FLUX_2_KLEIN_4B_VAE'
const FILES = [MODEL, ENCODER, VAE]
const SIDES = [512, 384, 256]
const MAX_INSTRUCTION = 200
const BAD_INSTRUCTION = 'Say in a few words how to change the photo'

function instructionOf(text) {
  const said = typeof text === 'string' ? text.trim().replace(/\s+/g, ' ') : ''
  if (!said || [...said].length > MAX_INSTRUCTION) throw new Error(BAD_INSTRUCTION)
  return said
}

function promptOf(instruction) {
  return `Edit @image1: ${instruction}. Keep the same person, with the same face, pose and framing.`
}

// im2col decodes the VAE about 8 times faster than direct convolution on Metal
function loadConfigOf(sdk) {
  return {
    prediction: 'flux2_flow',
    llmModelSrc: sdk[ENCODER],
    vaeModelSrc: sdk[VAE],
    vaeConvDirect: false
  }
}

// FLUX.2 [klein] 4B is step-distilled: four steps and no classifier-free guidance
function requestOf({ modelId, requestId, instruction, png, seed }) {
  return {
    modelId,
    requestId,
    prompt: promptOf(instruction),
    initImages: [png],
    width: SIDES[0],
    height: SIDES[0],
    steps: 4,
    cfgScale: 1,
    samplingMethod: 'euler',
    seed
  }
}

function downloadOf(done, total) {
  let downloaded = 0
  for (const bytes of done.values()) downloaded += bytes
  downloaded = Math.min(total, downloaded)
  return { downloaded, total, percentage: total > 0 ? (downloaded / total) * 100 : 0 }
}

function sizeOf(sdk) {
  const sizes = FILES.map((name) => sdk?.[name]?.expectedSize)
  return sizes.every((size) => Number.isFinite(size) && size > 0)
    ? sizes.reduce((sum, size) => sum + size, 0)
    : null
}

module.exports = {
  MODEL,
  FILES,
  SIDES,
  MAX_INSTRUCTION,
  BAD_INSTRUCTION,
  instructionOf,
  promptOf,
  loadConfigOf,
  requestOf,
  downloadOf,
  sizeOf
}
