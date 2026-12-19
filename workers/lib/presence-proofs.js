const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { verify } = require('./identity')

const CAP = b4a.from('capy/presence-cap')
const KEY_CAP = b4a.from('capy/keys-cap')

function capOf(secret, socket, initiator, domain = CAP) {
  const side = b4a.from([initiator ? 1 : 0])
  return b4a.toString(crypto.hash([domain, secret, socket.handshakeHash, side]), 'hex')
}

function keyCapOf(secret, socket, initiator) {
  return capOf(secret, socket, initiator, KEY_CAP)
}

// b4a.from(hex) throws on bad hex in Bare, so check it is hex first
function provenKey(hello, socket, revoked = null) {
  if (!hello || typeof hello.key !== 'string' || !isHex(hello.proof)) return null
  const lineages = revoked?.get(hello.key) || null
  const key = verify(b4a.from(hello.proof, 'hex'), socket.handshakeHash, lineages)
  return key === hello.key ? key : null
}

function isHex(value) {
  return typeof value === 'string' && value.length % 2 === 0 && /^[0-9a-f]+$/.test(value)
}

function isIdentityKey(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

module.exports = { capOf, keyCapOf, provenKey, isHex, isIdentityKey }
