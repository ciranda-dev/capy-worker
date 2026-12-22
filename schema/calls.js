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
      { name: 'proof', type: 'buffer', required: true },
      // an older worker checks only the proof above, so the voice is signed on its own
      { name: 'voice', type: 'uint' },
      { name: 'name', type: 'string' },
      { name: 'voiceProof', type: 'buffer' }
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
  },
  {
    name: 'call-question',
    fields: [
      { name: 'callId', type: 'string', required: true },
      { name: 'id', type: 'string', required: true },
      { name: 'momentMs', type: 'uint', required: true },
      { name: 'text', type: 'string', required: true },
      { name: 'anon', type: 'bool', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true },
      { name: 'seq', type: 'uint' }
    ]
  },
  {
    name: 'question-mark',
    fields: [
      { name: 'callId', type: 'string', required: true },
      { name: 'id', type: 'string', required: true },
      { name: 'answered', type: 'bool', required: true },
      { name: 'answeredMs', type: 'uint', required: true },
      { name: 'hidden', type: 'bool', required: true },
      { name: 'pinned', type: 'bool', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'question-vote',
    fields: [
      { name: 'callId', type: 'string', required: true },
      { name: 'id', type: 'string', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'up', type: 'bool', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'segment-edit',
    fields: [
      { name: 'callId', type: 'string', required: true },
      { name: 'speaker', type: 'buffer', required: true },
      { name: 'startMs', type: 'uint', required: true },
      { name: 'text', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'speaker-name',
    fields: [
      { name: 'callId', type: 'string', required: true },
      { name: 'speaker', type: 'buffer', required: true },
      { name: 'voice', type: 'uint', required: true },
      { name: 'name', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'glossary-term',
    fields: [
      { name: 'term', type: 'string', required: true },
      { name: 'deleted', type: 'bool', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'slide',
    fields: [
      { name: 'callId', type: 'string', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'startMs', type: 'uint', required: true },
      { name: 'page', type: 'uint', required: true },
      { name: 'text', type: 'string', required: true },
      { name: 'picture', type: 'buffer' },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'slide-picture',
    fields: [
      { name: 'callId', type: 'string', required: true },
      { name: 'startMs', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'picture', type: 'buffer', required: true }
    ]
  }
]
