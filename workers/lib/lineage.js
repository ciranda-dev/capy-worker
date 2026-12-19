const b4a = require('b4a')
const IdentityKey = require('keet-identity-key')
const { verify, signable } = require('./identity')
const { record: shape } = require('./checks')
const { COUNT } = require('./limits')

const MAX_REVOKED = COUNT.revocations

async function revokedOf(view, key) {
  if (typeof view?.find !== 'function' || !b4a.isBuffer(key) || key.byteLength !== 32) return []
  const query = { gte: { key }, lte: { key }, limit: MAX_REVOKED }
  const lineages = []
  for await (const revocation of view.find('@capy/revocations', query)) {
    lineages.push(revocation.lineage)
  }
  return lineages
}

async function signerIn(view, proof, data) {
  const hex = verify(proof, data)
  if (hex === null) return null
  const revoked = await revokedOf(view, b4a.from(hex, 'hex'))
  return revoked.length === 0 ? hex : verify(proof, data, revoked)
}

async function signedIn(view, proof, data, key) {
  if (!b4a.isBuffer(key) && typeof key !== 'string') return false
  const hex = typeof key === 'string' ? key : b4a.toString(key, 'hex')
  return (await signerIn(view, proof, data)) === hex
}

async function revokedIn(view, proof, data, key) {
  const revoked = await revokedOf(view, key)
  if (revoked.length === 0 || verify(proof, data) === null) return false
  return verify(proof, data, revoked) === null
}

function isLineageOf(lineage, key) {
  try {
    return IdentityKey.verify(lineage, null, { expectedIdentity: key }) !== null
  } catch {
    return false
  }
}

async function applyRevocation(data, context, baseKey, only = null) {
  if (!shape.revocation(data)) return
  if (only !== null && b4a.toString(data.key, 'hex') !== only) return
  if (!isLineageOf(data.lineage, data.key)) return
  const signed = signable.revocation(baseKey, data)
  if (!(await signedIn(context.view, data.proof, signed, data.key))) return
  if (await context.view.get('@capy/revocations', { key: data.key, device: data.device })) return
  if ((await revokedOf(context.view, data.key)).length >= MAX_REVOKED) return
  await context.view.insert('@capy/revocations', data)
}

function revocationOf(identity, baseKey, { device, lineage, at }) {
  const data = { key: identity.key, device, lineage, at }
  data.proof = identity.sign(signable.revocation(baseKey, data))
  return data
}

async function revocationsOf(view) {
  return await view.find('@capy/revocations', {}).toArray()
}

module.exports = {
  MAX_REVOKED,
  revokedOf,
  signerIn,
  signedIn,
  revokedIn,
  isLineageOf,
  applyRevocation,
  revocationOf,
  revocationsOf
}
