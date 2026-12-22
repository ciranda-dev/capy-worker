module.exports = [
  {
    name: 'invites',
    schema: '@capy/invite',
    key: ['id']
  },
  {
    name: 'messages',
    schema: '@capy/message',
    key: ['id']
  },
  {
    name: 'rooms',
    schema: '@capy/room',
    key: ['id']
  },
  {
    name: 'profiles',
    schema: '@capy/profile',
    key: ['key']
  },
  {
    name: 'receipts',
    schema: '@capy/receipt',
    key: ['key']
  },
  {
    name: 'pins',
    schema: '@capy/pin',
    key: ['id']
  },
  {
    name: 'owners',
    schema: '@capy/owner',
    key: ['key']
  },
  {
    name: 'videos',
    schema: '@capy/video',
    key: ['id']
  },
  {
    name: 'segments',
    schema: '@capy/segment',
    key: ['callId', 'startMs', 'key']
  },
  {
    name: 'attendance',
    schema: '@capy/attendance',
    key: ['callId', 'key']
  },
  {
    name: 'call-minutes',
    schema: '@capy/minutes',
    key: ['callId']
  },
  {
    name: 'canvas',
    schema: '@capy/canvas-element',
    key: ['boardId', 'id']
  },
  {
    name: 'meetings',
    schema: '@capy/meeting',
    key: ['id']
  },
  {
    name: 'meeting-changes',
    schema: '@capy/meeting-change',
    key: ['meetingId', 'occurrence']
  },
  {
    name: 'rsvps',
    schema: '@capy/rsvp',
    key: ['meetingId', 'occurrence', 'key']
  },
  {
    name: 'call-meetings',
    schema: '@capy/call-meeting',
    key: ['callId']
  },
  {
    name: 'call-agendas',
    schema: '@capy/call-agenda',
    key: ['callId']
  },
  {
    name: 'tasks',
    schema: '@capy/task',
    key: ['id']
  },
  {
    name: 'room-settings',
    schema: '@capy/settings',
    key: ['key']
  },
  {
    name: 'members',
    schema: '@capy/member',
    key: ['key', 'writer']
  },
  {
    name: 'erasures',
    schema: '@capy/erase',
    key: ['key']
  },
  {
    name: 'reactions',
    schema: '@capy/reaction',
    key: ['id', 'emoji', 'key']
  },
  {
    name: 'writers',
    schema: '@capy/writer',
    key: ['key']
  },
  {
    name: 'contacts',
    schema: '@capy/contact',
    key: ['key']
  },
  {
    name: 'bans',
    schema: '@capy/ban',
    key: ['target']
  },
  {
    name: 'deletions',
    schema: '@capy/deletion',
    key: ['id']
  },
  {
    name: 'pending-deletes',
    schema: '@capy/deletion',
    key: ['id', 'key']
  },
  {
    name: 'counters',
    schema: '@capy/counter',
    key: ['name']
  },
  {
    name: 'media',
    schema: '@capy/media-claim',
    key: ['key']
  },
  {
    name: 'devices',
    schema: '@capy/device',
    key: ['key']
  },
  {
    name: 'claims',
    schema: '@capy/claim',
    key: ['key']
  },
  {
    name: 'roles',
    schema: '@capy/role',
    key: ['target']
  },
  {
    name: 'prekeys',
    schema: '@capy/prekey',
    key: ['writer']
  },
  {
    name: 'mutes',
    schema: '@capy/mute',
    key: ['target']
  },
  {
    name: 'departures',
    schema: '@capy/departure',
    key: ['key']
  },
  {
    name: 'forgotten-rooms',
    schema: '@capy/forgotten-room',
    key: ['id']
  },
  {
    name: 'renames',
    schema: '@capy/rename',
    key: ['at']
  },
  // new collections go last: an id is its place in this list
  {
    name: 'delivered',
    schema: '@capy/delivered',
    key: ['key']
  },
  {
    name: 'status',
    schema: '@capy/status',
    key: ['key']
  },
  {
    name: 'talks',
    schema: '@capy/talk',
    key: ['callId', 'key', 'startMs']
  },
  {
    name: 'checkins',
    schema: '@capy/checkin',
    key: ['key', 'meetingId', 'occurrence']
  },
  {
    name: 'decisions',
    schema: '@capy/decision',
    key: ['callId', 'id']
  },
  {
    name: 'notes',
    schema: '@capy/note',
    key: ['callId', 'id']
  },
  {
    name: 'polls',
    schema: '@capy/poll',
    key: ['callId', 'id']
  },
  {
    name: 'boards',
    schema: '@capy/saved-board',
    key: ['id']
  },
  {
    name: 'recaps',
    schema: '@capy/recap',
    key: ['callId']
  },
  {
    name: 'room-photos',
    schema: '@capy/room-photo',
    key: ['at']
  },
  {
    name: 'hidden-previews',
    schema: '@capy/deletion',
    key: ['id']
  },
  {
    name: 'file-items',
    schema: '@capy/file-item',
    key: ['id']
  },
  {
    name: 'file-versions',
    schema: '@capy/file-version',
    key: ['id', 'at', 'key']
  },
  {
    name: 'device-keys',
    schema: '@capy/device-key',
    key: ['writer']
  },
  {
    name: 'revocations',
    schema: '@capy/revocation',
    key: ['key', 'device']
  },
  {
    name: 'pin-resets',
    schema: '@capy/pin-reset',
    key: ['nonce']
  },
  {
    name: 'removed-by',
    schema: '@capy/removed-by',
    key: ['device']
  },
  {
    name: 'canvas-locks',
    schema: '@capy/canvas-lock',
    key: ['boardId']
  },
  {
    name: 'device-names',
    schema: '@capy/device-name',
    key: ['device']
  },
  {
    name: 'purges',
    schema: '@capy/purge',
    key: ['target']
  },
  {
    name: 'reports',
    schema: '@capy/report',
    key: ['id']
  },
  {
    name: 'asks-to-join',
    schema: '@capy/ask-to-join',
    key: ['at']
  },
  {
    name: 'votes',
    schema: '@capy/vote',
    key: ['ballot', 'key', 'n']
  },
  {
    name: 'ballot-closes',
    schema: '@capy/ballot-close',
    key: ['ballot']
  },
  {
    name: 'proposals',
    schema: '@capy/proposal',
    key: ['id']
  },
  {
    name: 'picks',
    schema: '@capy/pick',
    key: ['id']
  },
  {
    name: 'approvals',
    schema: '@capy/approval',
    key: ['callId', 'key', 'digest']
  },
  {
    name: 'room-polls',
    schema: '@capy/counter',
    key: ['name']
  },
  {
    name: 'edits',
    schema: '@capy/edit',
    key: ['id']
  },
  {
    name: 'pending-edits',
    schema: '@capy/edit',
    key: ['id', 'n', 'at']
  },
  {
    name: 'recording-rules',
    schema: '@capy/recording-rule',
    key: ['at']
  },
  {
    name: 'extension-records',
    schema: '@capy/extension-record',
    key: ['id']
  },
  {
    name: 'decision-reviews',
    schema: '@capy/decision-review',
    key: ['callId', 'id']
  },
  {
    name: 'dissents',
    schema: '@capy/dissent',
    key: ['callId', 'id', 'key']
  },
  {
    name: 'call-comments',
    schema: '@capy/call-comment',
    key: ['callId', 'id']
  },
  {
    name: 'call-recordings',
    schema: '@capy/call-recording',
    key: ['callId', 'id']
  },
  {
    name: 'call-questions',
    schema: '@capy/call-question',
    key: ['callId', 'id']
  },
  {
    name: 'question-marks',
    schema: '@capy/question-mark',
    key: ['callId', 'id']
  },
  {
    name: 'question-votes',
    schema: '@capy/question-vote',
    key: ['callId', 'id', 'key']
  },
  {
    name: 'segment-edits',
    schema: '@capy/segment-edit',
    key: ['callId', 'speaker', 'startMs']
  },
  {
    name: 'speaker-names',
    schema: '@capy/speaker-name',
    key: ['callId', 'speaker', 'voice']
  },
  {
    name: 'glossary',
    schema: '@capy/glossary-term',
    key: ['term']
  },
  {
    name: 'contact-offers',
    schema: '@capy/contact-offer',
    key: ['id']
  },
  {
    name: 'contact-adds',
    schema: '@capy/contact-add',
    key: ['key', 'room']
  },
  {
    name: 'slides',
    schema: '@capy/slide',
    key: ['callId', 'startMs', 'key']
  },
  {
    name: 'slide-pictures',
    schema: '@capy/slide-picture',
    key: ['callId', 'startMs', 'key']
  }
]
