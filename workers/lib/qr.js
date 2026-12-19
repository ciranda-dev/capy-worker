const b4a = require('b4a')

// A QR code encoder that runs offline, for invites: byte mode, error correction level M
// (15% of the code can be lost), the smallest version that fits, and the mask with the lowest
// penalty, as ISO/IEC 18004 describes it. It follows Project Nayuki's QR Code generator
// (MIT, https://www.nayuki.io/page/qr-code-generator-library), cut down to what an invite
// needs. No package: the docs use none, and an encoder is small.
//
// Its notice, as the MIT License asks:
//   Copyright © 2026 Project Nayuki. (MIT License)
//   https://www.nayuki.io/page/qr-code-generator-library
//
//   Permission is hereby granted, free of charge, to any person obtaining a copy of this
//   software and associated documentation files (the "Software"), to deal in the Software without
//   restriction, including without limitation the rights to use, copy, modify, merge, publish,
//   distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
//   Software is furnished to do so, subject to the following conditions:
//   * The above copyright notice and this permission notice shall be included in all copies or
//     substantial portions of the Software.
//   * The Software is provided "as is", without warranty of any kind, express or implied,
//     including but not limited to the warranties of merchantability, fitness for a particular
//     purpose and noninfringement. In no event shall the authors or copyright holders be liable
//     for any claim, damages or other liability, whether in an action of contract, tort or
//     otherwise, arising from, out of or in connection with the Software or the use or other
//     dealings in the Software.

// Per version 1-40 at level M: error correction codewords per block, and blocks
const ECC_PER_BLOCK = [
  -1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28,
  28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28
]
const BLOCKS = [
  -1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25,
  26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49
]
const LEVEL_M = 0 // the format bits of level M
const PENALTY_N1 = 3
const PENALTY_N2 = 3
const PENALTY_N3 = 40
const PENALTY_N4 = 10

// text -> { size, rows }: rows of '1' (dark) and '0' (light), `size` each, without the quiet
// zone (4 modules of light around it, which whoever draws it adds)
function qrOf(text) {
  const data = b4a.from(String(text), 'utf8')
  const version = versionFor(data.byteLength)
  const qr = new Qr(version)
  qr.draw(codewordsOf(data, version))
  return { size: qr.size, rows: qr.modules.map((row) => row.map(Number).join('')) }
}

// The smallest version whose data codewords hold the text in byte mode
function versionFor(length) {
  for (let version = 1; version <= 40; version++) {
    const countBits = version < 10 ? 8 : 16
    if (4 + countBits + length * 8 <= dataCodewords(version) * 8) return version
  }
  throw new Error('Too long for a QR code')
}

function rawModules(version) {
  let result = (16 * version + 128) * version + 64
  if (version >= 2) {
    const align = Math.floor(version / 7) + 2
    result -= (25 * align - 10) * align - 55
    if (version >= 7) result -= 36
  }
  return result
}

function dataCodewords(version) {
  return Math.floor(rawModules(version) / 8) - ECC_PER_BLOCK[version] * BLOCKS[version]
}

// The bytes as data codewords (mode, count, data, terminator, padding), then split into
// blocks, each with its error correction, interleaved
function codewordsOf(data, version) {
  const bits = []
  const push = (value, length) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1)
  }
  push(0b0100, 4) // byte mode
  push(data.byteLength, version < 10 ? 8 : 16)
  for (const byte of data) push(byte, 8)
  const capacity = dataCodewords(version) * 8
  push(0, Math.min(4, capacity - bits.length))
  push(0, (8 - (bits.length % 8)) % 8)
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) push(pad, 8)
  const bytes = []
  for (let i = 0; i < bits.length; i += 8) {
    bytes.push(bits.slice(i, i + 8).reduce((byte, bit) => (byte << 1) | bit, 0))
  }
  return interleave(bytes, version)
}

function interleave(data, version) {
  const blocks = BLOCKS[version]
  const eccLength = ECC_PER_BLOCK[version]
  const raw = Math.floor(rawModules(version) / 8)
  const shortBlocks = blocks - (raw % blocks)
  const shortLength = Math.floor(raw / blocks)
  const divisor = rsDivisor(eccLength)
  const parts = []
  for (let i = 0, k = 0; i < blocks; i++) {
    const block = data.slice(k, k + shortLength - eccLength + (i < shortBlocks ? 0 : 1))
    k += block.length
    const ecc = rsRemainder(block, divisor)
    if (i < shortBlocks) block.push(0)
    parts.push(block.concat(ecc))
  }
  const result = []
  for (let i = 0; i < parts[0].length; i++) {
    parts.forEach((part, j) => {
      // the short blocks' padding byte isn't sent
      if (i !== shortLength - eccLength || j >= shortBlocks) result.push(part[i])
    })
  }
  return result
}

// Reed-Solomon over GF(2^8) with the polynomial 0x11d, as the standard says
function rsDivisor(degree) {
  const result = new Array(degree).fill(0)
  result[degree - 1] = 1
  let root = 1
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      result[j] = gfMultiply(result[j], root)
      if (j + 1 < result.length) result[j] ^= result[j + 1]
    }
    root = gfMultiply(root, 0x02)
  }
  return result
}

function rsRemainder(data, divisor) {
  const result = divisor.map(() => 0)
  for (const byte of data) {
    const factor = byte ^ result.shift()
    result.push(0)
    divisor.forEach((coefficient, i) => {
      result[i] ^= gfMultiply(coefficient, factor)
    })
  }
  return result
}

function gfMultiply(x, y) {
  let z = 0
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d)
    z ^= ((y >>> i) & 1) * x
  }
  return z
}

class Qr {
  constructor(version) {
    this.version = version
    this.size = version * 4 + 17
    this.modules = grid(this.size)
    this.fixed = grid(this.size) // the function patterns, which data and masks leave alone
  }

  draw(codewords) {
    this._functionPatterns()
    this._codewords(codewords)
    let best = 0
    let lowest = Infinity
    for (let mask = 0; mask < 8; mask++) {
      this._mask(mask)
      this._formatBits(mask)
      const penalty = this._penalty()
      if (penalty < lowest) {
        best = mask
        lowest = penalty
      }
      this._mask(mask) // masking twice undoes it
    }
    this._mask(best)
    this._formatBits(best)
  }

  _set(x, y, dark) {
    this.modules[y][x] = dark
    this.fixed[y][x] = true
  }

  _functionPatterns() {
    const size = this.size
    for (let i = 0; i < size; i++) {
      this._set(6, i, i % 2 === 0)
      this._set(i, 6, i % 2 === 0)
    }
    this._finder(3, 3)
    this._finder(size - 4, 3)
    this._finder(3, size - 4)
    const positions = this._alignmentPositions()
    const last = positions.length - 1
    for (let i = 0; i <= last; i++) {
      for (let j = 0; j <= last; j++) {
        const corner = (i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)
        if (!corner) this._alignment(positions[i], positions[j])
      }
    }
    this._formatBits(0) // reserved now, drawn for real once the mask is chosen
    this._versionBits()
  }

  _finder(x, y) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const distance = Math.max(Math.abs(dx), Math.abs(dy))
        const xx = x + dx
        const yy = y + dy
        if (xx >= 0 && xx < this.size && yy >= 0 && yy < this.size) {
          this._set(xx, yy, distance !== 2 && distance !== 4)
        }
      }
    }
  }

  _alignment(x, y) {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        this._set(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
      }
    }
  }

  _alignmentPositions() {
    if (this.version === 1) return []
    const count = Math.floor(this.version / 7) + 2
    const step = Math.floor((this.version * 8 + count * 3 + 5) / (count * 4 - 4)) * 2
    const result = [6]
    for (let position = this.size - 7; result.length < count; position -= step) {
      result.splice(1, 0, position)
    }
    return result
  }

  _formatBits(mask) {
    const data = (LEVEL_M << 3) | mask
    let rem = data
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
    const bits = ((data << 10) | rem) ^ 0x5412
    const bit = (i) => ((bits >>> i) & 1) !== 0
    for (let i = 0; i <= 5; i++) this._set(8, i, bit(i))
    this._set(8, 7, bit(6))
    this._set(8, 8, bit(7))
    this._set(7, 8, bit(8))
    for (let i = 9; i < 15; i++) this._set(14 - i, 8, bit(i))
    for (let i = 0; i < 8; i++) this._set(this.size - 1 - i, 8, bit(i))
    for (let i = 8; i < 15; i++) this._set(8, this.size - 15 + i, bit(i))
    this._set(8, this.size - 8, true) // always dark
  }

  _versionBits() {
    if (this.version < 7) return
    let rem = this.version
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)
    const bits = (this.version << 12) | rem
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) !== 0
      const a = this.size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      this._set(a, b, dark)
      this._set(b, a, dark)
    }
  }

  // The data goes up and down two columns at a time, from the right, skipping the timing column
  _codewords(codewords) {
    let i = 0
    for (let right = this.size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5
      for (let vert = 0; vert < this.size; vert++) {
        for (let j = 0; j < 2; j++) {
          const x = right - j
          const upward = ((right + 1) & 2) === 0
          const y = upward ? this.size - 1 - vert : vert
          if (!this.fixed[y][x] && i < codewords.length * 8) {
            this.modules[y][x] = ((codewords[i >>> 3] >>> (7 - (i & 7))) & 1) !== 0
            i++
          }
        }
      }
    }
  }

  _mask(mask) {
    for (let y = 0; y < this.size; y++) {
      for (let x = 0; x < this.size; x++) {
        if (!this.fixed[y][x] && MASKS[mask](x, y)) this.modules[y][x] = !this.modules[y][x]
      }
    }
  }

  // The standard's four penalties: runs of one colour, 2x2 blocks, patterns that look like a
  // finder, and how far dark is from half
  _penalty() {
    const size = this.size
    const at = (x, y) => this.modules[y][x]
    let result = 0
    for (let line = 0; line < size; line++) {
      result += runPenalty((i) => at(i, line), size) + runPenalty((i) => at(line, i), size)
      result += finderPenalty((i) => at(i, line), size) + finderPenalty((i) => at(line, i), size)
    }
    let dark = 0
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (at(x, y)) dark++
        if (x < size - 1 && y < size - 1) {
          const color = at(x, y)
          if (color === at(x + 1, y) && color === at(x, y + 1) && color === at(x + 1, y + 1)) {
            result += PENALTY_N2
          }
        }
      }
    }
    const total = size * size
    const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1
    return result + Math.max(0, k) * PENALTY_N4
  }
}

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0
]

// Five or more modules of one colour in a row: 3, and 1 more for each one past five
function runPenalty(get, size) {
  let result = 0
  let run = 1
  for (let i = 1; i <= size; i++) {
    if (i < size && get(i) === get(i - 1)) {
      run++
      continue
    }
    if (run >= 5) result += PENALTY_N1 + run - 5
    run = 1
  }
  return result
}

// Dark-light-dark-dark-dark-light-dark with four light modules on either side (the quiet zone
// counts as light)
const FINDER = [true, false, true, true, true, false, true]
function finderPenalty(get, size) {
  const light = (i) => i < 0 || i >= size || !get(i)
  let result = 0
  for (let i = 0; i + 7 <= size; i++) {
    if (!FINDER.every((dark, j) => get(i + j) === dark)) continue
    const before = [1, 2, 3, 4].every((j) => light(i - j))
    const after = [7, 8, 9, 10].every((j) => light(i + j))
    if (before || after) result += PENALTY_N3
  }
  return result
}

function grid(size) {
  return Array.from({ length: size }, () => new Array(size).fill(false))
}

module.exports = { qrOf, versionFor, rsDivisor, rsRemainder, codewordsOf }
