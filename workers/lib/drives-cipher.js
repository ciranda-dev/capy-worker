const { createCipheriv, createDecipheriv } = require('crypto')
const hcrypto = require('hypercore-crypto')
const b4a = require('b4a')

// Each version's bytes are sealed with a secret of its own, as a chat message's are
// AES-256-CTR with a key and a counter start derived from it (a secret seals one version
// only, so the start never repeats under a key). The drive's own encryption (the room's key)
// stays underneath; Hypercore signs every block and the record names the plaintext's SHA-256,
// so changed bytes don't pass. Destroying the secret leaves noise in every copy
const BYTES = b4a.from('capy/file-bytes')
const IV = b4a.from('capy/file-iv')

function cipherOf(secret) {
  return createCipheriv('aes-256-ctr', hcrypto.hash([BYTES, secret]), ivOf(secret))
}

function decipherOf(secret) {
  return createDecipheriv('aes-256-ctr', hcrypto.hash([BYTES, secret]), ivOf(secret))
}

function ivOf(secret) {
  return hcrypto.hash([IV, secret]).subarray(0, 16)
}

// rs into ws through map(data) (a cipher's update), with backpressure; resolves once ws closed
function through(rs, ws, map) {
  return new Promise((resolve, reject) => {
    rs.on('error', reject)
    ws.on('error', reject)
    ws.on('close', resolve)
    rs.on('data', (data) => {
      if (ws.write(map(data))) return
      rs.pause()
      ws.once('drain', () => rs.resume())
    })
    rs.on('end', () => ws.end())
  })
}

module.exports = { cipherOf, decipherOf, through }
