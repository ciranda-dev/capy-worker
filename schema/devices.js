module.exports = [
  // One device of the account's identity: its writer key in the account, what it's
  // called, how it came in (created the identity, started fresh, paired or merged), when it
  // asked to come in, when it was last open, and when another device removed it. Signed by the
  // identity over everything but seen and removed
  {
    name: 'device',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'name', type: 'string', required: true },
      { name: 'platform', type: 'string', required: true },
      { name: 'origin', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'seen', type: 'uint', required: true },
      { name: 'removed', type: 'uint' },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // A device the identity removes, from the account or from a room, signed for that base. at
  // is the device's `at` it removes (when it asked to come in), so replaying the removal after
  // the device came back in, with a newer one, removes nothing
  {
    name: 'removal',
    fields: [
      { name: 'device', type: 'buffer', required: true },
      { name: 'key', type: 'buffer', required: true }, // the identity
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // What a device asking to come into the account sends (blind-pairing's userData): its writer
  // key, a one-time key to seal the answer to, the account it's leaving (a merge) and the
  // identity's signature over all of it and the invite it answers
  {
    name: 'pairing-request',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'box', type: 'buffer', required: true },
      { name: 'account', type: 'buffer' },
      { name: 'name', type: 'string', required: true },
      { name: 'platform', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // What a device of the account is, beside its entry in devices: the lineage the
  // device that keeps the 24 words made for it when the person accepted it (`lineage`, its device
  // proof alone; `words` false, and `by` that device's writer), or that it keeps the words itself
  // (`words` true, no lineage: a words device starts a lineage of its own at every start). `key` is
  // the identity, which signs it over the account. An app before 1.0.12 can't decode the route and
  // skips it: a device with no such record keeps the words by construction
  {
    name: 'device-key',
    fields: [
      { name: 'writer', type: 'buffer', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'lineage', type: 'buffer' },
      { name: 'words', type: 'bool', required: true },
      { name: 'by', type: 'buffer' },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // A device's lineage revoked in a base (the account and every room of the identity's) as the
  // device is removed: every 1.0.12 device then refuses what that lineage signs (lineage.js).
  // `device` is its writer in the account, `lineage` its device proof alone; signed by the identity
  {
    name: 'revocation',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'device', type: 'buffer', required: true },
      { name: 'lineage', type: 'buffer', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // A device of the account asks to reset its PIN (`nonce` names the ask, `device` is its
  // writer), and another device of the account approves it: apply keeps the ask with the writer
  // that approved it (`approved`) and when (`approvedAt`)
  {
    name: 'pin-reset',
    fields: [
      { name: 'nonce', type: 'buffer', required: true },
      { name: 'device', type: 'buffer', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true },
      { name: 'approved', type: 'buffer' },
      { name: 'approvedAt', type: 'uint' }
    ]
  },
  // What a new device sends with a device link (blind-pairing's userData, link.js): the one-time
  // key the answer is sealed to, its swarm key, and the name and platform it gives itself. Anyone
  // holding the link can read it, so it holds no secret
  {
    name: 'link-request',
    fields: [
      { name: 'box', type: 'buffer', required: true },
      { name: 'peer', type: 'buffer', required: true },
      { name: 'name', type: 'string', required: true },
      { name: 'platform', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true }
    ]
  },
  // The name the person gave one of the account's devices in Settings → Devices (Rename), or
  // '' to take it off: `device` is its writer in the account, `key` the identity, which signs it over
  // the account. The newest one counts. Without one a device is shown as its type and a code from its
  // writer key ("Mac · i1hp55", devices.js), never the computer's own name. An app before 1.0.12
  // can't decode the route and skips it: it reads the name the device's entry carries
  {
    name: 'device-name',
    fields: [
      { name: 'device', type: 'buffer', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'name', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  }
]
