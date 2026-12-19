module.exports = [
  {
    name: 'writer',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      // Who asked to come in, signed over the writer and the invite's topic (trust.js)
      { name: 'identity', type: 'buffer' },
      { name: 'proof', type: 'buffer' }
    ]
  },
  {
    name: 'invite',
    fields: [
      { name: 'id', type: 'buffer', required: true },
      { name: 'invite', type: 'buffer', required: true },
      { name: 'publicKey', type: 'buffer', required: true },
      { name: 'expires', type: 'int', required: true }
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
  // Who owns a room: the identity of the device that created it, which can end a call for
  // everyone. Only the room's first writer can set it, signed
  {
    name: 'owner',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // A secure room's settings, signed by its owner from the device that created it, set
  // once: how many people it holds, whether it's erased when its call ends, how long it lasts
  // at most (ms), and the key of the owner's side of the room's network
  {
    name: 'settings',
    fields: [
      { name: 'key', type: 'buffer', required: true }, // the owner's identity
      { name: 'capacity', type: 'uint', required: true },
      { name: 'eraseOnEnd', type: 'bool', required: true },
      { name: 'eraseAfter', type: 'uint', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'peer', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // Someone let into a secure room: their identity, the writer of their device, the key of
  // their side of the room's network, and their identity's signature over those
  {
    name: 'member',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'writer', type: 'buffer', required: true },
      { name: 'peer', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // A secure room's end, signed by a member: 'owner' (the owner erased it), 'ended' (its call
  // ended) or 'timer' (its time ran out)
  {
    name: 'erase',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'reason', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // Someone the room's owner keeps out: their writers are removed, and the room's devices
  // don't let them in again. Signed by the owner (key); the newest one wins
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
  // A count the room's apply keeps, by name: how many deletes wait for a message
  {
    name: 'counter',
    fields: [
      { name: 'name', type: 'string', required: true },
      { name: 'count', type: 'uint', required: true }
    ]
  },
  // Which message a Hypercore of files belongs to: the first message that names it
  {
    name: 'media-claim',
    fields: [
      { name: 'key', type: 'string', required: true }, // the core's key, as hypercore-id-encoding writes it
      { name: 'id', type: 'string', required: true }
    ]
  },
  // Which device of which identity a room's writer is, since the device's `at`, written by that
  // writer and signed by the identity, so the identity can remove it later and nobody else can
  {
    name: 'claim',
    fields: [
      { name: 'key', type: 'buffer', required: true }, // the writer
      { name: 'identity', type: 'buffer', required: true },
      { name: 'device', type: 'buffer', required: true },
      { name: 'since', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // A role in an open room: its owner names admins and moderators, an admin names and
  // removes moderators; 'member' takes a role back. Signed by whoever names it, checked in apply
  // (roles.js)
  {
    name: 'role',
    fields: [
      { name: 'key', type: 'buffer', required: true }, // the identity that names it
      { name: 'target', type: 'buffer', required: true }, // the identity named
      { name: 'role', type: 'string', required: true }, // 'admin', 'moderator' or 'member'
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // Someone muted in an open room: what they'd post in its chat is skipped in apply.
  // Signed by whoever may keep them out (roles.maysBan); the newest word wins
  {
    name: 'mute',
    fields: [
      { name: 'key', type: 'buffer', required: true }, // the identity that mutes
      { name: 'target', type: 'buffer', required: true }, // the identity muted
      { name: 'muted', type: 'bool', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // Someone who left an open room, signed by them: their writers go, and the history says
  // they left. `back` is set in apply when they come in again with an invite
  {
    name: 'departure',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true },
      { name: 'back', type: 'bool' }
    ]
  },
  // A room on the account's list that this identity left: the list can't forget a record,
  // so this says it's gone, on every device of the identity
  {
    name: 'forgotten-room',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true }
    ]
  },
  // A room renamed, signed by its owner or an admin (only its owner in a secure room),
  // checked in apply: the newest one that counted is the room's name, and the history says who
  // renamed it to what
  {
    name: 'rename',
    fields: [
      { name: 'key', type: 'buffer', required: true }, // the identity that renames it
      { name: 'name', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // The room's picture, set, changed or taken off (photo absent) by its owner or an admin
  // (only its owner in a secure room), checked in apply: the newest one that counted is the room's
  // picture, a small WebP as a profile's photo (trust.photoOf), and the history says who changed it
  {
    name: 'room-photo',
    fields: [
      { name: 'key', type: 'buffer', required: true }, // the identity that changes it
      { name: 'photo', type: 'buffer' },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // A room's Files. A signed change to the shared tree: a file or a folder placed in it
  // (the first copy of an id wins), renamed, moved, given a new version, or deleted. A file's
  // bytes are in a Hyperdrive of its writer's device (`drive`, at `path` in it, as of drive
  // version `seq`), with its size, its SHA-256 and its type; ops that place no bytes leave those
  // empty. The bytes are sealed with a key of the version's own, kept outside the log (shred.js),
  // and `seal` commits to that key, so a key a member sends is known to be the right one. `parent`
  // is a folder's id ('' for the top). roomfiles.js says what apply takes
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
  // A file or folder of the tree as apply keeps it: who placed it (`by`) and when
  // (`created`), and the last change that counted (`at`, by `key`)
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
  // One version of a file: where its bytes are, who added it and when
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
  // Which device of the account removed another one (the writer of the removal), for the screen
  // the removed device shows; apply writes it
  {
    name: 'removed-by',
    fields: [
      { name: 'device', type: 'buffer', required: true },
      { name: 'by', type: 'buffer', required: true },
      { name: 'at', type: 'uint', required: true }
    ]
  },
  // Muting someone in an open room deletes every message they wrote there, for
  // everyone, in this one record, signed by whoever muted them (roles.maysBan) and sent with the
  // mute: `upTo` is that mute's `at`, the cut-off. Apply deletes every message of theirs the room
  // holds at that place in the log, as the delete does one, and one of theirs dated up to `upTo`
  // that comes in later lands deleted. An app before 1.0.12 can't decode the route and skips it
  {
    name: 'purge',
    fields: [
      { name: 'key', type: 'buffer', required: true }, // the identity that mutes
      { name: 'target', type: 'buffer', required: true }, // the identity muted
      { name: 'upTo', type: 'uint', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // A report of a message or a person to the room's owner and admins, as the app
  // stores ask of an app where people write to each other (Apple's 1.2, Google Play's user-generated
  // content). What it says (who, which message, why, a note) is sealed in `box` with a secret of its
  // own, and `copies` wraps that secret to the newest prekey (keybox.js) of each device of the
  // owner and the admins at that moment, never the reported person's: nobody else, no server and no
  // blind peer can open it (reports.js). Signed by the identity that reports, checked in apply. An
  // app before it can't decode the route and skips it
  {
    name: 'report',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'key', type: 'buffer', required: true }, // the identity that reports
      { name: 'at', type: 'uint', required: true },
      { name: 'box', type: 'buffer', required: true },
      { name: 'copies', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // Ask to join, a room's switch for its calls, turned on or off by its owner or an admin
  // (never in a secure room), checked in apply as a rename is: the newest one that counted is the
  // room's switch, and the history says who turned it on or off. While it's on, someone who isn't an
  // owner or an admin waits in the lobby until one of them lets them into that call
  // (presence-ask-to-join.js). An app before 1.0.20 can't decode the route and skips it
  {
    name: 'ask-to-join',
    fields: [
      { name: 'key', type: 'buffer', required: true }, // the identity that turns it on or off
      { name: 'on', type: 'bool', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // What the capy-enterprise extension (loaded in workers/main.js) keeps on the account's list,
  // opaque to the account: the first one by its id counts
  {
    name: 'extension-record',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'value', type: 'buffer', required: true }
    ]
  }
]
