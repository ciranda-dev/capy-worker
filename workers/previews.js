const { image, video } = require('bare-media')
const b4a = require('b4a')

const MIMETYPE = 'image/webp'
const SIDE = 256

module.exports = async function previewOf(source, type) {
  try {
    if (type.startsWith('image/')) return await imagePreview(source)
    if (type.startsWith('video/') && typeof source === 'string') return await videoPreview(source)
  } catch {}
  return {}
}

async function imagePreview(source) {
  const buffer = await image.read(source)
  let rgba = await image.decode(buffer, { maxFrames: 1 })
  try {
    rgba = await image.orientate(rgba, { file: buffer })
  } catch {}
  const small = await image.resize(rgba, { maxWidth: SIDE, maxHeight: SIDE })
  const encoded = await image.encode(small, { mimetype: MIMETYPE })
  return { preview: dataUrl(encoded), width: rgba.width, height: rgba.height }
}

async function videoPreview(path) {
  const meta = await video(path).metadata()
  const result = { width: meta.width, height: meta.height, duration: meta.duration }
  try {
    const frames = await video(path).extractFrames({ frameIndex: 0 })
    const frame = Array.isArray(frames) ? frames[0] : frames
    const small = await image.resize(frame, { maxWidth: SIDE, maxHeight: SIDE })
    result.preview = dataUrl(await image.encode(small, { mimetype: MIMETYPE }))
  } catch {}
  return result
}

function dataUrl(bytes) {
  return `data:${MIMETYPE};base64,${b4a.toString(bytes, 'base64')}`
}
