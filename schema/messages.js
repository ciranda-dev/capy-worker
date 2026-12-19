module.exports = [
  {
    name: 'message',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'text', type: 'string', required: true },
      { name: 'info', type: 'json' },
      // Signed by the author's identity (keet-identity-key), absent on older messages
      { name: 'proof', type: 'buffer' },
      // What the message says ({ text, files }), sealed with a key of its own that never
      // goes in the log (shred.js); `text` is then empty. Absent on older messages
      { name: 'box', type: 'buffer' },
      // Set in apply when a delete applies ({ by, at, author }, identity keys as hex); the
      // record then keeps only what clearing its files needs
      { name: 'deleted', type: 'json' }
    ]
  },
  // A person's name and look in a room, signed by their identity
  {
    name: 'profile',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'name', type: 'string', required: true },
      { name: 'look', type: 'uint', required: true },
      { name: 'status', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true },
      // A small WebP (trust.photoOf), its hash in what the proof signs
      { name: 'photo', type: 'buffer' }
    ]
  },
  // The newest message a person has read in a room, signed by their identity
  {
    name: 'receipt',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'until', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // The newest message a person's device has in a room, signed by their identity
  {
    name: 'delivered',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'until', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // The status this identity picked, signed by their identity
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
  // A message pinned or unpinned for everyone in a room, signed by whoever did it
  {
    name: 'pin',
    fields: [
      { name: 'id', type: 'string', required: true }, // the message's id
      { name: 'pinned', type: 'bool', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // A reaction to a message: one emoji, on or off, signed by whoever reacted; the newest
  // change wins. `writer` is the device that wrote it (set in apply), which caps how many
  // different emoji one device puts on a message
  {
    name: 'reaction',
    fields: [
      { name: 'id', type: 'string', required: true }, // the message's id
      { name: 'emoji', type: 'string', required: true },
      { name: 'on', type: 'bool', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true },
      { name: 'writer', type: 'buffer' } // set in apply
    ]
  },
  // Identity and trust. Someone you verified or blocked, as your account keeps them:
  // signed by your identity (by) for your account, so only your devices write them
  {
    name: 'contact',
    fields: [
      { name: 'key', type: 'buffer', required: true }, // their identity
      { name: 'verified', type: 'bool', required: true },
      { name: 'blocked', type: 'bool', required: true },
      { name: 'name', type: 'string', required: true }, // as their profile said, when it changed
      { name: 'at', type: 'uint', required: true },
      { name: 'by', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // A message deleted: a tombstone signed by whoever deleted it, the message's author or
  // the room's owner, checked in apply. `writer` is set in apply (the device that wrote it)
  {
    name: 'deletion',
    fields: [
      { name: 'id', type: 'string', required: true }, // the message's id
      { name: 'key', type: 'buffer', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true },
      { name: 'writer', type: 'buffer' }
    ]
  },
  // A device's prekey in a room (keybox.js): an X25519 public key that the others wrap each
  // message's secret to, and the device's keys core, where its own messages' wrapped copies go.
  // Written by the device's writer (`writer`), signed by its identity (`key`); the room keeps the
  // newest one per writer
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
  // A message edited by its author. What it says now is sealed in `box` with a secret of its
  // own, bound to the room, the message's id and the edit's number `n` (1 to COUNT.editsPerMessage),
  // and wrapped to the other devices' prekeys as a message's is (`wrapped`, its place in the keys
  // core, or -1 for none: a required int, since an optional field drops a place 0); the identity
  // signs all of it. Only the message's own signer edits it, checked in apply; the newest edit
  // replaces the text and nothing of the older ones is kept but their key box places (`copies`,
  // apply's), for each device to clear its copy. An app before 1.0.21 can't decode the route and
  // skips it: it keeps showing the first text
  {
    name: 'edit',
    fields: [
      { name: 'id', type: 'string', required: true }, // the message's id
      { name: 'key', type: 'buffer', required: true }, // the identity that edits: its author
      { name: 'n', type: 'uint', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'box', type: 'buffer', required: true },
      { name: 'wrapped', type: 'int', required: true }, // its place in a keys core, or -1
      { name: 'proof', type: 'buffer', required: true },
      { name: 'writer', type: 'buffer' }, // apply's: the device that wrote it
      { name: 'copies', type: 'json' } // apply's: [{ writer, wrapped, key }] of every edit that counted
    ]
  }
]
