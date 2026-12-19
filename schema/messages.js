module.exports = [
  {
    name: 'message',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'text', type: 'string', required: true },
      { name: 'info', type: 'json' },
      { name: 'proof', type: 'buffer' },
      { name: 'box', type: 'buffer' },
      { name: 'deleted', type: 'json' }
    ]
  },
  {
    name: 'profile',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'name', type: 'string', required: true },
      { name: 'look', type: 'uint', required: true },
      { name: 'status', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true },
      { name: 'photo', type: 'buffer' }
    ]
  },
  {
    name: 'receipt',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'until', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'delivered',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'until', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'status',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'status', type: 'string', required: true },
      { name: 'until', type: 'uint', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'pin',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'pinned', type: 'bool', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'reaction',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'emoji', type: 'string', required: true },
      { name: 'on', type: 'bool', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true },
      { name: 'writer', type: 'buffer' }
    ]
  },
  {
    name: 'contact',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'verified', type: 'bool', required: true },
      { name: 'blocked', type: 'bool', required: true },
      { name: 'name', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'by', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'deletion',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true },
      { name: 'writer', type: 'buffer' }
    ]
  },
  {
    name: 'prekey',
    fields: [
      { name: 'writer', type: 'buffer', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'prekey', type: 'buffer', required: true },
      { name: 'core', type: 'buffer', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'edit',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'n', type: 'uint', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'box', type: 'buffer', required: true },
      { name: 'wrapped', type: 'int', required: true },
      { name: 'proof', type: 'buffer', required: true },
      { name: 'writer', type: 'buffer' },
      { name: 'copies', type: 'json' }
    ]
  }
]
