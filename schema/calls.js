module.exports = [
  // A fragment of a video message, as the docs' live camera: one blob in the sender's
  // Hyperblobs core, tagged with its clip (the message's id) and its place in the recording.
  // The last one of a clip only says it ended ({ end: true } in info, an empty blob)
  {
    name: 'video',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'blob', type: 'json', required: true },
      { name: 'info', type: 'json' }
    ]
  },
  // One utterance of someone's voice in a call, signed by them: when (ms since the call
  // began) and what was said, transcribed on their own device. text is '' when they keep
  // transcription off, so the timing still counts
  {
    name: 'segment',
    fields: [
      { name: 'callId', type: 'string', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'startMs', type: 'uint', required: true },
      { name: 'endMs', type: 'uint', required: true },
      { name: 'text', type: 'string', required: true },
      { name: 'lang', type: 'string', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // When someone was in a call (ms since it began), signed by them as they leave it
  {
    name: 'attendance',
    fields: [
      { name: 'callId', type: 'string', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'joinedMs', type: 'uint', required: true },
      { name: 'leftMs', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // The minutes of a call, written by whoever's device made them; the newest wins
  {
    name: 'minutes',
    fields: [
      { name: 'callId', type: 'string', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'model', type: 'string', required: true },
      { name: 'minutes', type: 'json', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // One element of a call's canvas: a shape, an arrow, a note, the problem, the timer.
  // The newest change wins; it's signed by whoever made it
  {
    name: 'canvas-element',
    fields: [
      { name: 'boardId', type: 'string', required: true }, // the call's id
      { name: 'id', type: 'string', required: true },
      { name: 'data', type: 'json', required: true },
      { name: 'deleted', type: 'bool', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // The occurrence a call is, from the first person who joined it from the meeting
  {
    name: 'call-meeting',
    fields: [
      { name: 'callId', type: 'string', required: true },
      { name: 'meetingId', type: 'string', required: true },
      { name: 'occurrence', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // A call's agenda as it goes (data, as rules.callAgendaOf reads it): the newest one wins
  {
    name: 'call-agenda',
    fields: [
      { name: 'callId', type: 'string', required: true },
      { name: 'data', type: 'json', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // When someone's voice detector heard them in a call, a batch at a time, signed by them
  // (the call is the meeting: a scheduled occurrence has its call linked to it). startMs is the
  // first interval's start, which names the batch; intervals is [[startMs, endMs], …] in ms since
  // the call began. Talk share, interruptions and length are worked out from these, the same on
  // every device
  {
    name: 'talk',
    fields: [
      { name: 'callId', type: 'string', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'startMs', type: 'uint', required: true },
      { name: 'intervals', type: 'json', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // A block of a call's shared notes, signed by whoever wrote this version of it (the last
  // editor). The newest version of a block wins; a removed one stays as a tombstone (`deleted`).
  // `base` is the `at` of the version its writer was looking at (0 for a new block), which says
  // whether they had seen the one it replaces; `pos` sorts the blocks; `owner` and `task` are the
  // identity an @name made owner and the task a checkbox became, or ''
  {
    name: 'note',
    fields: [
      { name: 'callId', type: 'string', required: true },
      { name: 'id', type: 'string', required: true },
      { name: 'kind', type: 'string', required: true },
      { name: 'text', type: 'string', required: true },
      { name: 'done', type: 'bool', required: true },
      { name: 'owner', type: 'string', required: true },
      { name: 'task', type: 'string', required: true },
      { name: 'pos', type: 'string', required: true },
      { name: 'deleted', type: 'bool', required: true },
      { name: 'base', type: 'uint', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // The result of a quick poll, a planning poker round or a fist of five in a call, kept
  // under the call (so under its meeting). `options` is the choices (the deck for poker and fist),
  // `tally` the votes for each, `votes` [[voter's identity key as hex, option index]] and empty
  // when the poll hid who voted. The first copy of an id is the poll's; `starter` is the identity
  // that started it (hex) and `momentMs` when, on the call's own clock
  {
    name: 'poll',
    fields: [
      { name: 'callId', type: 'string', required: true },
      { name: 'id', type: 'string', required: true },
      { name: 'kind', type: 'string', required: true },
      { name: 'question', type: 'string', required: true },
      { name: 'options', type: 'json', required: true },
      { name: 'anon', type: 'bool', required: true },
      { name: 'ref', type: 'string', required: true },
      { name: 'starter', type: 'string', required: true },
      { name: 'momentMs', type: 'uint', required: true },
      { name: 'tally', type: 'json', required: true },
      { name: 'votes', type: 'json', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // A board kept in the room's library. Its elements are canvas-element records under its
  // own id (shaped like a call's); this names it, as its author saved it, renamed it or removed it
  {
    name: 'saved-board',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'name', type: 'string', required: true },
      { name: 'template', type: 'string', required: true },
      { name: 'from', type: 'string', required: true },
      { name: 'count', type: 'uint', required: true },
      { name: 'deleted', type: 'bool', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // The recap of a call that ended, written once (the first copy of a call's id wins):
  // what only the device that wrote it knew at the end (data, as recap.recapDataOf reads it)
  {
    name: 'recap',
    fields: [
      { name: 'callId', type: 'string', required: true },
      { name: 'data', type: 'json', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // A call's board locked or unlocked, signed by whoever does it. While it's locked
  // every device's apply takes the board's changes only from whoever locked it, the room's owner and
  // its admins, and only they unlock it. An app before 1.0.12 can't decode the route and skips it
  {
    name: 'canvas-lock',
    fields: [
      { name: 'boardId', type: 'string', required: true },
      { name: 'locked', type: 'bool', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // Who may record the room's calls ('everyone', 'admins' or 'owner'), set by its owner or
  // an admin (never in a secure room) as Ask to join is: the newest one that counted is the rule.
  // An app before 1.0.23 can't decode the route and skips it
  {
    name: 'recording-rule',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'who', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  }
]
