const { createCipheriv, createDecipheriv } = require('crypto')
const hcrypto = require('hypercore-crypto')
const b4a = require('b4a')

// A secret seals one version only, so the CTR counter start never repeats under a key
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
