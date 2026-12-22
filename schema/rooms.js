module.exports = [
  {
    name: 'writer',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'identity', type: 'buffer' },
      { name: 'proof', type: 'buffer' },
      // set by the member who let them in; an older worker reads up to here
      { name: 'at', type: 'uint' }
    ]
  },
  {
    name: 'invite',
    fields: [
      { name: 'id', type: 'buffer', required: true },
      { name: 'invite', type: 'buffer', required: true },
      { name: 'publicKey', type: 'buffer', required: true },
      { name: 'expires', type: 'int', required: true },
      { name: 'for', type: 'buffer' },
      { name: 'used', type: 'bool' }
    ]
  },
  {
    name: 'room',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'name', type: 'string', required: true },
      { name: 'invite', type: 'string', required: true },
      { name: 'info', type: 'json' }
    ]
  },
  {
    name: 'owner',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'settings',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'capacity', type: 'uint', required: true },
      { name: 'eraseOnEnd', type: 'bool', required: true },
      { name: 'eraseAfter', type: 'uint', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'peer', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'member',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'writer', type: 'buffer', required: true },
      { name: 'peer', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'erase',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'reason', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'ban',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'target', type: 'buffer', required: true },
      { name: 'banned', type: 'bool', required: true },
      { name: 'writers', type: 'buffer', array: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'counter',
    fields: [
      { name: 'name', type: 'string', required: true },
      { name: 'count', type: 'uint', required: true }
    ]
  },
  {
    name: 'media-claim',
    fields: [
      { name: 'key', type: 'string', required: true },
      { name: 'id', type: 'string', required: true }
    ]
  },
  {
    name: 'claim',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'identity', type: 'buffer', required: true },
      { name: 'device', type: 'buffer', required: true },
      { name: 'since', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'role',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'target', type: 'buffer', required: true },
      { name: 'role', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'mute',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'target', type: 'buffer', required: true },
      { name: 'muted', type: 'bool', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'departure',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true },
      { name: 'back', type: 'bool' }
    ]
  },
  {
    name: 'forgotten-room',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true }
    ]
  },
  {
    name: 'rename',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'name', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'room-photo',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'photo', type: 'buffer' },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'room-file',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'op', type: 'string', required: true },
      { name: 'parent', type: 'string', required: true },
      { name: 'name', type: 'string', required: true },
      { name: 'drive', type: 'buffer', required: true },
      { name: 'path', type: 'string', required: true },
      { name: 'seq', type: 'uint', required: true },
      { name: 'size', type: 'uint', required: true },
      { name: 'hash', type: 'string', required: true },
      { name: 'type', type: 'string', required: true },
      { name: 'seal', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'file-item',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'kind', type: 'string', required: true },
      { name: 'parent', type: 'string', required: true },
      { name: 'name', type: 'string', required: true },
      { name: 'by', type: 'buffer', required: true },
      { name: 'created', type: 'uint', required: true },
      { name: 'deleted', type: 'bool', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true }
    ]
  },
  {
    name: 'file-version',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'drive', type: 'buffer', required: true },
      { name: 'path', type: 'string', required: true },
      { name: 'seq', type: 'uint', required: true },
      { name: 'size', type: 'uint', required: true },
      { name: 'hash', type: 'string', required: true },
      { name: 'type', type: 'string', required: true },
      { name: 'seal', type: 'string', required: true }
    ]
  },
  {
    name: 'removed-by',
    fields: [
      { name: 'device', type: 'buffer', required: true },
      { name: 'by', type: 'buffer', required: true },
      { name: 'at', type: 'uint', required: true }
    ]
  },
  {
    name: 'purge',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'target', type: 'buffer', required: true },
      { name: 'upTo', type: 'uint', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'report',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'box', type: 'buffer', required: true },
      { name: 'copies', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'ask-to-join',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'on', type: 'bool', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'extension-record',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'value', type: 'buffer', required: true }
    ]
  }
]
