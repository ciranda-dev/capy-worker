const { image } = require('bare-media')
const { cover, WIDTH, HEIGHT } = require('./lib/backgrounds')

const MIMETYPE = 'image/webp'

module.exports = async function encodeBackground(file) {
  const buffer = await image.read(file)
  let rgba = await image.decode(buffer, { maxFrames: 1 })
  if (Array.isArray(rgba.frames)) rgba = rgba.frames[0]
  try {
    rgba = await image.orientate(rgba, { file: buffer })
  } catch {}
  const cropped = image.crop(rgba, cover(rgba.width, rgba.height))
  const big = await image.resize(cropped, { maxWidth: WIDTH, maxHeight: HEIGHT })
  const small = await image.resize(cropped, { maxWidth: WIDTH / 8, maxHeight: HEIGHT / 8 })
  return {
    picture: await image.encode(big, { mimetype: MIMETYPE }),
    thumb: await image.encode(small, { mimetype: MIMETYPE })
  }
}
