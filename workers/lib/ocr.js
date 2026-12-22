const b4a = require('b4a')
const { TEXT, BYTES } = require('./limits')

const MAX_IMAGE = Math.ceil(BYTES.screenshot / 3) * 4

function imageOf(base64) {
  const image =
    typeof base64 === 'string' && base64.length <= MAX_IMAGE ? b4a.from(base64, 'base64') : null
  if (
    !image ||
    image.byteLength < 3 ||
    image[0] !== 0xff ||
    image[1] !== 0xd8 ||
    image[2] !== 0xff
  ) {
    throw new Error('image must be a JPEG of up to 1 MB, in base64')
  }
  return image
}

function textOf(blocks) {
  if (!Array.isArray(blocks)) throw new Error('The reader gave no blocks of text')
  const said = blocks.map((block) => (typeof block?.text === 'string' ? block.text : ''))
  const plain = said
    .join(' ')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim()
    .slice(0, TEXT.slide.max)
  // a cut can leave a lone high surrogate, which UTF-8 turns into U+FFFD
  return plain.replace(/[\uD800-\uDBFF]$/, '')
}

module.exports = { MAX_IMAGE, imageOf, textOf }
