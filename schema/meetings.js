module.exports = [
  {
    name: 'meeting',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'data', type: 'json', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true },
      { name: 'organizer', type: 'buffer' }
    ]
  },
  {
    name: 'meeting-change',
    fields: [
      { name: 'meetingId', type: 'string', required: true },
      { name: 'occurrence', type: 'string', required: true },
      { name: 'data', type: 'json', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'rsvp',
    fields: [
      { name: 'meetingId', type: 'string', required: true },
      { name: 'occurrence', type: 'string', required: true },
      { name: 'answer', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'task',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'title', type: 'string', required: true },
      { name: 'owner', type: 'string', required: true },
      { name: 'due', type: 'string', required: true },
      { name: 'dueAt', type: 'uint', required: true },
      { name: 'done', type: 'bool', required: true },
      { name: 'deleted', type: 'bool', required: true },
      { name: 'callId', type: 'string', required: true },
      { name: 'meetingId', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true },
      // useDefault false: an absent value reads as undefined, not as moment 0
      { name: 'momentMs', type: 'uint', useDefault: false },
      // an older worker reads up to here, so who assigned it is signed on its own
      { name: 'assignedBy', type: 'buffer' },
      { name: 'assignProof', type: 'buffer' }
    ]
  },
  {
    name: 'checkin',
    fields: [
      { name: 'meetingId', type: 'string', required: true },
      { name: 'occurrence', type: 'string', required: true },
      { name: 'yesterday', type: 'string', required: true },
      { name: 'today', type: 'string', required: true },
      { name: 'blockers', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'decision',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'callId', type: 'string', required: true },
      { name: 'text', type: 'string', required: true },
      { name: 'momentMs', type: 'uint', required: true },
      { name: 'deleted', type: 'bool', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'vote',
    fields: [
      { name: 'ballot', type: 'string', required: true },
      { name: 'choices', type: 'uint', array: true },
      { name: 'n', type: 'uint', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'ballot-close',
    fields: [
      { name: 'ballot', type: 'string', required: true },
      { name: 'counted', type: 'json', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'proposal',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'data', type: 'json', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'pick',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'slot', type: 'uint', required: true },
      { name: 'counted', type: 'json', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'approval',
    fields: [
      { name: 'callId', type: 'string', required: true },
      { name: 'digest', type: 'buffer', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'decision-review',
    fields: [
      { name: 'callId', type: 'string', required: true },
      { name: 'id', type: 'string', required: true },
      { name: 'due', type: 'string', required: true },
      { name: 'verdict', type: 'string', required: true },
      { name: 'replacedBy', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  {
    name: 'dissent',
    fields: [
      { name: 'callId', type: 'string', required: true },
      { name: 'id', type: 'string', required: true },
      { name: 'reason', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  }
]
