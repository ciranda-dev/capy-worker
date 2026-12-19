const b4a = require('b4a')
const IdentityKey = require('keet-identity-key')
const { verify, signable } = require('./identity')
const { record: shape } = require('./checks')
const { COUNT } = require('./limits')

// Removing a device for good. keet-identity-key has no
// per-device revocation: a device's proof never expires. What it has is the epoch a root
// bootstrap carries down every chain it starts, and the receipt IdentityKey.verify returns, which
// a later proof "may be verified against". A device linked from the device that keeps the words
// gets a bootstrap of its own at Accept (identity.bootstrapFor), so its epoch is its lineage: it
// and anything it could ever attest. Removing it writes a revocation with its device proof alone
// into the account and into every room of the identity's, and from then on every 1.0.12 device
// refuses what that lineage signs: in apply (the revocations live in the base's view, so records
// before the revocation in the base's order stay and later ones go, the same on every device), in
// presence (a hello or a member's proof from it proves nobody: no "online", no message keys) and
// in the key box (no copy of a message's key wrapped to its prekeys). A words device is never
// revoked this way: it bootstraps anew at every start, and it is the identity. Nothing here
// compares proofs' bytes or reaches into keet-identity-key: identity.sameLineage uses the
// README's verify with its receipts only

const MAX_REVOKED = COUNT.revocations // lineages a base keeps revoked for one identity

// The device proofs of the lineages `view` keeps revoked for the identity `key` (a buffer)
async function revokedOf(view, key) {
  if (typeof view?.find !== 'function' || !b4a.isBuffer(key) || key.byteLength !== 32) return []
  const query = { gte: { key }, lte: { key }, limit: MAX_REVOKED }
  const lineages = []
  for await (const revocation of view.find('@capy/revocations', query)) {
    lineages.push(revocation.lineage)
  }
  return lineages
}

// The identity (hex) whose proof `proof` is over `data`, as identity.verify says, or null; null
// too for a proof from a lineage the base keeps revoked for that identity
async function signerIn(view, proof, data) {
  const hex = verify(proof, data)
  if (hex === null) return null
  const revoked = await revokedOf(view, b4a.from(hex, 'hex'))
  return revoked.length === 0 ? hex : verify(proof, data, revoked)
}

// Whether `proof` over `data` is the signature of `key` (hex or a buffer), from no revoked lineage
async function signedIn(view, proof, data, key) {
  if (!b4a.isBuffer(key) && typeof key !== 'string') return false
  const hex = typeof key === 'string' ? key : b4a.toString(key, 'hex')
  return (await signerIn(view, proof, data)) === hex
}

// Whether a proof that checks out comes from a lineage revoked in `view`, for `key` (a buffer);
// one that doesn't check out at all is no revoked one (it proves nothing either way)
async function revokedIn(view, proof, data, key) {
  const revoked = await revokedOf(view, key)
  if (revoked.length === 0 || verify(proof, data) === null) return false
  return verify(proof, data, revoked) === null
}

// A device proof alone (no data) of the identity `key`: what a revocation names
function isLineageOf(lineage, key) {
  try {
    return IdentityKey.verify(lineage, null, { expectedIdentity: key }) !== null
  } catch {
    return false // one that doesn't decode, or one over data
  }
}

// In apply (the account's and each room's route @capy/revoke-device): a device's lineage revoked
// in this base, signed by its identity for this base, from a lineage not revoked itself; its
// lineage a device proof of that identity. The first one per identity and device counts, and a
// base keeps MAX_REVOKED per identity at most. only: the identity (hex) whose alone it takes (the
// account's), or null for any member's (a room's)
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

// A revocation of `device` (its writer in the account) and its `lineage`, for the base with key
// `baseKey` (hex), signed by `identity`
function revocationOf(identity, baseKey, { device, lineage, at }) {
  const data = { key: identity.key, device, lineage, at }
  data.proof = identity.sign(signable.revocation(baseKey, data))
  return data
}

// The revocations a base keeps, every identity's: [{ key, device, lineage, at }]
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
