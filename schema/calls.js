module.exports = [
  {
    name: 'video',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'blob', type: 'json', required: true },
      { name: 'info', type: 'json' }
    ]
  },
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
  {
    name: 'canvas-element',
    fields: [
      { name: 'boardId', type: 'string', required: true },
      { name: 'id', type: 'string', required: true },
      { name: 'data', type: 'json', required: true },
      { name: 'deleted', type: 'bool', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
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
  {
    name: 'recording-rule',
    fields: [
      { name: 'key', type: 'buffer', required: true },
      { name: 'who', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'call-comment',
    fields: [
      { name: 'callId', type: 'string', required: true },
      { name: 'id', type: 'string', required: true },
      { name: 'momentMs', type: 'uint', required: true },
      { name: 'text', type: 'string', required: true },
      { name: 'voice', type: 'string', required: true },
      { name: 'deleted', type: 'bool', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true },
      { name: 'seq', type: 'uint' },
      { name: 'writer', type: 'buffer' }
    ]
  },
  {
    name: 'call-recording',
    fields: [
      { name: 'callId', type: 'string', required: true },
      { name: 'id', type: 'string', required: true }
    ]
  }
]
