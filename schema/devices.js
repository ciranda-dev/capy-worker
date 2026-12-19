module.exports = [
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
  {
    name: 'removal',
    fields: [
      { name: 'device', type: 'buffer', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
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
