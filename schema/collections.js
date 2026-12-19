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
  // The writers that came in with a signed identity, the account's contacts and the
  // room's bans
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
  // The deletes that applied, one per message (the first one wins), the ones that came
  // before their message, how many of those there are, and which message each core of files is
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
  // The account's devices, and which device of which identity each room writer is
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
  // Each person's role in the room, the newest change that its signer was allowed to make
  {
    name: 'roles',
    schema: '@capy/role',
    key: ['target']
  },
  // Each writer's newest prekey
  {
    name: 'prekeys',
    schema: '@capy/prekey',
    key: ['writer']
  },
  // Who is muted in the room, who left it, and the rooms the account's identity left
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
  // The renames that counted, by when: the newest one is the room's name
  {
    name: 'renames',
    schema: '@capy/rename',
    key: ['at']
  },
  // Who has the room's messages, said without anyone reading them. New collections go
  // last, like the operations in schema.js: their ids are their place in this list
  {
    name: 'delivered',
    schema: '@capy/delivered',
    key: ['key']
  },
  // The status this identity picked
  {
    name: 'status',
    schema: '@capy/status',
    key: ['key']
  },
  // The talking times of each call, a batch each
  {
    name: 'talks',
    schema: '@capy/talk',
    key: ['callId', 'key', 'startMs']
  },
  // The daily check-ins, by person, meeting and occurrence (a person's are counted in apply)
  {
    name: 'checkins',
    schema: '@capy/checkin',
    key: ['key', 'meetingId', 'occurrence']
  },
  // The decisions marked in calls
  {
    name: 'decisions',
    schema: '@capy/decision',
    key: ['callId', 'id']
  },
  // The blocks of each call's shared notes
  {
    name: 'notes',
    schema: '@capy/note',
    key: ['callId', 'id']
  },
  // The results of the polls of each call
  {
    name: 'polls',
    schema: '@capy/poll',
    key: ['callId', 'id']
  },
  // The room's library of saved boards
  {
    name: 'boards',
    schema: '@capy/saved-board',
    key: ['id']
  },
  // The recap of each call
  {
    name: 'recaps',
    schema: '@capy/recap',
    key: ['callId']
  },
  // The room's picture, the newest change that counted (apply keeps only that one)
  {
    name: 'room-photos',
    schema: '@capy/room-photo',
    key: ['at']
  },
  // The messages whose link preview was removed for everyone (a deletion's shape: the
  // message's id, who removed it, when, signed), the first one that applies winning
  {
    name: 'hidden-previews',
    schema: '@capy/deletion',
    key: ['id']
  },
  // A room's Files, the tree's items and each file's versions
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
  // What each device of the account is, the lineages revoked (in the account and in
  // every room), the PIN resets asked and approved, and who removed a device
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
  // Each board's lock as it stands, the newest lock or unlock that counted
  {
    name: 'canvas-locks',
    schema: '@capy/canvas-lock',
    key: ['boardId']
  },
  // The name each device of the account was given, the newest that counted
  {
    name: 'device-names',
    schema: '@capy/device-name',
    key: ['device']
  },
  // The purge of each person's messages that counted, the latest cut-off
  {
    name: 'purges',
    schema: '@capy/purge',
    key: ['target']
  },
  // The reports sent to the room's owner and admins, the first copy of an id
  {
    name: 'reports',
    schema: '@capy/report',
    key: ['id']
  },
  // The room's Ask to join switch, the newest change that counted (apply keeps only that one)
  {
    name: 'asks-to-join',
    schema: '@capy/ask-to-join',
    key: ['at']
  },
  // Every version of each voter's vote on each ballot (by its `n`), each ballot's close, the
  // find-a-time proposals and their picks, each member's approvals of a call's minutes (one per
  // digest), and the room's polls by ballot ('poll/' and the message's id; `count` is the close time
  // asked for, or 0), until their message is deleted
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
  // Each edited message's edit that counts (the newest), and the edits that came before
  // their message (a modified app's: an honest one edits what it has), which wait for it, bounded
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
  // The room's recording rule, the newest change that counted (apply keeps only that one)
  {
    name: 'recording-rules',
    schema: '@capy/recording-rule',
    key: ['at']
  },
  {
    name: 'extension-records',
    schema: '@capy/extension-record',
    key: ['id']
  }
]
