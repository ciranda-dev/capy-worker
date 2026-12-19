// Previews of photos and videos shared in a room, made in the worker the way the docs'
// photo backup makes them (https://docs.pears.com/p2p/how-to/stream-and-share-media/back-up-photos-in-a-peer-to-peer-app/):
// bare-media decodes the image, resizes it within 256×256 and encodes WebP, kept inline in the
// message as a data: URL so the room paints it before the full file loads. The docs leave the
// video preview a stub; here bare-media's video API (built on bare-ffmpeg) takes the first
// frame. Bare-only (native addons), so it lives outside workers/lib and main.js hands it to
// the account. A preview that fails is left out: the file is still shared.
const { image, video } = require('bare-media')
const b4a = require('b4a')

const MIMETYPE = 'image/webp'
const SIDE = 256

// source: a file's path, or its bytes (a pasted image). Resolves with
// { preview?, width?, height?, duration? }
module.exports = async function previewOf(source, type) {
  try {
    if (type.startsWith('image/')) return await imagePreview(source)
    if (type.startsWith('video/') && typeof source === 'string') return await videoPreview(source)
  } catch {}
  return {}
}

async function imagePreview(source) {
  const buffer = await image.read(source)
  let rgba = await image.decode(buffer, { maxFrames: 1 }) // an animation's first frame
  try {
    rgba = await image.orientate(rgba, { file: buffer }) // a phone photo stands up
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
  } catch {} // a codec bare-ffmpeg can't decode: no poster, still its size and length
  return result
}

function dataUrl(bytes) {
  return `data:${MIMETYPE};base64,${b4a.toString(bytes, 'base64')}`
}
