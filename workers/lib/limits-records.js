// Every record a device signs or writes in a room's log or an account's (spec/dispatch), and what
// bounds each of its fields and how many of it there are, as apply checks it. test/limits.js fails
// when a route or a field of one has no entry here, so a new record type can't come without its
// limits. A field's bound is a limit of limits.js ('TEXT.message', 'BYTES.photo', 'COUNT.…') or a
// shape: 'key' (32 bytes, or its 64 hex), 'id' (an id of a fixed pattern, at most 64 characters),
// 'time' (a time or a number apply holds in bounds), 'flag', 'enum' (one of a fixed list),
// 'proof' (a signature apply verifies, at most BYTES.proof or the block), 'apply' (apply writes
// it, never the sender), 'block' (only BYTES.block: what the room's creator writes once, or
// what apply reads by its shape alone). How many: a limit of limits.js, or 'one per key' (the
// newest one per what it names wins, so the view keeps one), 'once' (the first one counts),
// 'creator' (only the device that created the room writes it), 'account' (only this identity's
// own devices, in its account), 'chat' (a room's history grows as its people write: no count,
// the flood guard bounds how fast, guard.js)
const RECORDS = {
  '@capy/add-writer': {
    fields: { key: 'key', identity: 'key', proof: 'proof' },
    count: 'PER_PERSON.writers'
  },
  '@capy/add-invite': {
    fields: { id: 'block', invite: 'block', publicKey: 'block', expires: 'time' },
    count: 'creator'
  },
  '@capy/add-message': {
    fields: {
      id: 'id',
      text: 'TEXT.message', // and a sealed message's box text, as every device opens it
      info: 'COUNT.mentionsPerMessage', // a reply, mentions (TEXT.mention), a sticker, files, a poll
      proof: 'proof',
      box: 'block',
      deleted: 'apply'
    },
    count: 'chat'
  },
  '@capy/add-room': {
    fields: { id: 'id', name: 'TEXT.roomName', invite: 'id', info: 'block' },
    count: 'once'
  },
  '@capy/set-profile': {
    fields: {
      key: 'key',
      name: 'TEXT.nickname',
      look: 'enum',
      status: 'TEXT.status',
      at: 'time',
      proof: 'proof',
      photo: 'BYTES.photo'
    },
    count: 'one per key'
  },
  '@capy/set-receipt': {
    fields: { key: 'key', until: 'id', at: 'time', proof: 'proof' },
    count: 'one per key'
  },
  '@capy/set-pin': {
    fields: { id: 'id', pinned: 'flag', key: 'key', at: 'time', proof: 'proof' },
    count: 'one per key'
  },
  '@capy/set-owner': { fields: { key: 'key', at: 'time', proof: 'proof' }, count: 'creator' },
  '@capy/add-video': {
    fields: { id: 'id', blob: 'block', info: 'block' },
    count: 'PER_CLIP.pieces'
  },
  '@capy/add-segment': {
    fields: {
      callId: 'id',
      key: 'key',
      startMs: 'time',
      endMs: 'time',
      text: 'TEXT.segment',
      lang: 'TEXT.segmentLang',
      proof: 'proof'
    },
    count: 'COUNT.personSegments'
  },
  '@capy/set-attendance': {
    fields: { callId: 'id', key: 'key', joinedMs: 'time', leftMs: 'time', proof: 'proof' },
    count: 'PER_PERSON.calls'
  },
  '@capy/set-minutes': {
    fields: {
      callId: 'id',
      key: 'key',
      at: 'time',
      model: 'TEXT.model',
      minutes: 'TEXT.minutes',
      proof: 'proof'
    },
    count: 'PER_PERSON.calls'
  },
  '@capy/set-canvas': {
    fields: {
      boardId: 'id',
      id: 'id',
      data: 'BYTES.canvasElement',
      deleted: 'flag',
      at: 'time',
      key: 'key',
      proof: 'proof'
    },
    count: 'PER_PERSON.canvas'
  },
  // One per board, its newest lock or unlock; a board's first counts as a canvas one
  '@capy/lock-canvas': {
    fields: { boardId: 'id', locked: 'flag', at: 'time', key: 'key', proof: 'proof' },
    count: 'PER_PERSON.canvas'
  },
  '@capy/set-meeting': {
    fields: {
      id: 'id',
      data: 'BYTES.meeting', // TEXT.meetingTitle, meetingDescription, COUNT.agendaItems…
      at: 'time',
      key: 'key',
      proof: 'proof',
      organizer: 'apply'
    },
    count: 'PER_PERSON.meetings'
  },
  '@capy/set-occurrence': {
    fields: {
      meetingId: 'id',
      occurrence: 'id',
      data: 'BYTES.meeting',
      at: 'time',
      key: 'key',
      proof: 'proof'
    },
    count: 'PER_MEETING.changes'
  },
  '@capy/set-rsvp': {
    fields: {
      meetingId: 'id',
      occurrence: 'id',
      answer: 'enum',
      at: 'time',
      key: 'key',
      proof: 'proof'
    },
    count: 'PER_PERSON.rsvps'
  },
  '@capy/set-call-meeting': {
    fields: {
      callId: 'id',
      meetingId: 'id',
      occurrence: 'id',
      at: 'time',
      key: 'key',
      proof: 'proof'
    },
    count: 'PER_PERSON.calls'
  },
  '@capy/set-call-agenda': {
    fields: { callId: 'id', data: 'BYTES.meeting', at: 'time', key: 'key', proof: 'proof' },
    count: 'PER_PERSON.calls'
  },
  '@capy/set-task': {
    fields: {
      id: 'id',
      title: 'TEXT.taskTitle',
      owner: 'TEXT.taskOwner',
      due: 'TEXT.taskDue',
      dueAt: 'time',
      done: 'flag',
      deleted: 'flag',
      callId: 'id',
      meetingId: 'id',
      at: 'time',
      key: 'key',
      proof: 'proof',
      momentMs: 'time'
    },
    count: 'PER_PERSON.tasks'
  },
  '@capy/set-settings': {
    fields: {
      key: 'key',
      capacity: 'time', // 2 to 16 people (secure.js; 2 to 8 before 1.0.15)
      eraseOnEnd: 'flag',
      eraseAfter: 'time',
      at: 'time',
      peer: 'key',
      proof: 'proof'
    },
    count: 'creator'
  },
  '@capy/add-member': {
    fields: { key: 'key', writer: 'key', peer: 'key', proof: 'proof' },
    count: 'creator' // from the owner's device, up to the room's capacity
  },
  '@capy/erase-room': {
    fields: { key: 'key', reason: 'enum', at: 'time', proof: 'proof' },
    count: 'one per key'
  },
  '@capy/set-reaction': {
    fields: {
      id: 'id',
      emoji: 'TEXT.emoji',
      on: 'flag',
      at: 'time',
      key: 'key',
      proof: 'proof',
      writer: 'apply'
    },
    count: 'COUNT.reactionsPerMessage'
  },
  '@capy/set-contact': {
    fields: {
      key: 'key',
      verified: 'flag',
      blocked: 'flag',
      name: 'TEXT.contactName',
      at: 'time',
      by: 'key',
      proof: 'proof'
    },
    count: 'account'
  },
  '@capy/set-ban': {
    fields: {
      key: 'key',
      target: 'key',
      banned: 'flag',
      writers: 'COUNT.banWriters',
      at: 'time',
      proof: 'proof'
    },
    count: 'one per key'
  },
  '@capy/delete-message': {
    fields: { id: 'id', key: 'key', at: 'time', proof: 'proof', writer: 'apply' },
    count: 'one per key'
  },
  // A message edited by its author, up to COUNT.editsPerMessage times; the newest counts
  '@capy/edit-message': {
    fields: {
      id: 'id',
      key: 'key',
      n: 'COUNT.editsPerMessage',
      at: 'time',
      box: 'block', // its text TEXT.message, as every device opens it
      proof: 'proof',
      wrapped: 'time',
      writer: 'apply',
      copies: 'apply'
    },
    count: 'PER_PERSON.edits'
  },
  '@capy/set-device': {
    fields: {
      key: 'key',
      name: 'TEXT.deviceName',
      platform: 'id',
      origin: 'enum',
      at: 'time',
      seen: 'time',
      removed: 'time',
      proof: 'proof'
    },
    count: 'account'
  },
  '@capy/remove-device': {
    fields: { device: 'key', key: 'key', at: 'time', proof: 'proof' },
    count: 'one per key'
  },
  // What a device of the account is, a removed device's lineage revoked (in the
  // account and every room), and a PIN reset asked and approved
  '@capy/set-device-key': {
    fields: {
      writer: 'key',
      key: 'key',
      lineage: 'proof',
      words: 'flag',
      by: 'key',
      at: 'time',
      proof: 'proof'
    },
    count: 'one per key'
  },
  '@capy/revoke-device': {
    fields: { key: 'key', device: 'key', lineage: 'proof', at: 'time', proof: 'proof' },
    count: 'COUNT.revocations'
  },
  '@capy/ask-pin-reset': {
    fields: {
      nonce: 'key',
      device: 'key',
      key: 'key',
      at: 'time',
      proof: 'proof',
      approved: 'apply',
      approvedAt: 'apply'
    },
    count: 'account'
  },
  // The name the person gave a device of the account ('' takes it off), one per device
  '@capy/set-device-name': {
    fields: { device: 'key', key: 'key', name: 'TEXT.deviceName', at: 'time', proof: 'proof' },
    count: 'one per key'
  },
  '@capy/approve-pin-reset': {
    fields: {
      nonce: 'key',
      device: 'key',
      key: 'key',
      at: 'time',
      proof: 'proof',
      approved: 'apply',
      approvedAt: 'apply'
    },
    count: 'once'
  },
  '@capy/claim-writer': {
    fields: { key: 'key', identity: 'key', device: 'key', since: 'time', proof: 'proof' },
    count: 'one per key'
  },
  '@capy/set-role': {
    fields: { key: 'key', target: 'key', role: 'enum', at: 'time', proof: 'proof' },
    count: 'one per key'
  },
  '@capy/set-prekey': {
    fields: {
      writer: 'key',
      key: 'key',
      prekey: 'key',
      core: 'key',
      at: 'time',
      proof: 'proof'
    },
    count: 'one per key' // one per writer, and PER_PERSON.writers of those
  },
  '@capy/set-mute': {
    fields: { key: 'key', target: 'key', muted: 'flag', at: 'time', proof: 'proof' },
    count: 'one per key'
  },
  // With a mute, every message of the person muted deleted; one per person, the
  // latest cut-off
  '@capy/purge-member': {
    fields: { key: 'key', target: 'key', upTo: 'time', at: 'time', proof: 'proof' },
    count: 'one per key'
  },
  // A report to the room's owner and admins, what it says sealed to their
  // devices (reports.js); the first copy of an id counts
  '@capy/add-report': {
    fields: {
      id: 'id',
      key: 'key',
      at: 'time',
      box: 'BYTES.report',
      copies: 'COUNT.reportCopies',
      proof: 'proof'
    },
    count: 'PER_PERSON.reports'
  },
  '@capy/leave-room': {
    fields: { key: 'key', at: 'time', proof: 'proof', back: 'apply' },
    count: 'one per key'
  },
  '@capy/forget-room': { fields: { id: 'id', at: 'time' }, count: 'account' },
  '@capy/add-extension-record': { fields: { id: 'block', value: 'block' }, count: 'account' },
  '@capy/rename-room': {
    fields: { key: 'key', name: 'TEXT.roomName', at: 'time', proof: 'proof' },
    count: 'chat' // the owner's or an admin's, each a line in the history
  },
  '@capy/set-delivered': {
    fields: { key: 'key', until: 'id', at: 'time', proof: 'proof' },
    count: 'one per key'
  },
  '@capy/set-status': {
    fields: { key: 'key', status: 'enum', until: 'time', at: 'time', proof: 'proof' },
    count: 'account'
  },
  '@capy/add-talk': {
    fields: {
      callId: 'id',
      key: 'key',
      startMs: 'time',
      intervals: 'COUNT.talkIntervals',
      proof: 'proof'
    },
    count: 'PER_PERSON.talks'
  },
  '@capy/set-checkin': {
    fields: {
      meetingId: 'id',
      occurrence: 'id',
      yesterday: 'TEXT.checkin',
      today: 'TEXT.checkin',
      blockers: 'TEXT.checkin',
      at: 'time',
      key: 'key',
      proof: 'proof'
    },
    count: 'PER_PERSON.checkins'
  },
  '@capy/set-decision': {
    fields: {
      id: 'id',
      callId: 'id',
      text: 'TEXT.decision',
      momentMs: 'time',
      deleted: 'flag',
      at: 'time',
      key: 'key',
      proof: 'proof'
    },
    count: 'PER_PERSON.decisions'
  },
  '@capy/set-note': {
    fields: {
      callId: 'id',
      id: 'id',
      kind: 'enum',
      text: 'TEXT.noteBlock',
      done: 'flag',
      owner: 'key',
      task: 'id',
      pos: 'id',
      deleted: 'flag',
      base: 'time',
      at: 'time',
      key: 'key',
      proof: 'proof'
    },
    count: 'PER_PERSON.noteEdits'
  },
  '@capy/set-poll': {
    fields: {
      callId: 'id',
      id: 'id',
      kind: 'enum',
      question: 'TEXT.pollQuestion',
      options: 'COUNT.pollOptionsMax', // each TEXT.pollOption
      anon: 'flag',
      ref: 'id',
      starter: 'key',
      momentMs: 'time',
      tally: 'COUNT.pollVoters',
      votes: 'COUNT.pollVoters',
      at: 'time',
      key: 'key',
      proof: 'proof'
    },
    count: 'PER_PERSON.polls'
  },
  '@capy/set-board': {
    fields: {
      id: 'id',
      name: 'TEXT.boardName',
      template: 'id',
      from: 'id',
      count: 'COUNT.savedBoardElements',
      deleted: 'flag',
      at: 'time',
      key: 'key',
      proof: 'proof'
    },
    count: 'COUNT.savedBoards'
  },
  '@capy/set-recap': {
    fields: { callId: 'id', data: 'block', at: 'time', key: 'key', proof: 'proof' },
    count: 'PER_PERSON.calls'
  },
  '@capy/set-room-photo': {
    fields: { key: 'key', photo: 'BYTES.photo', at: 'time', proof: 'proof' },
    count: 'chat' // the owner's or an admin's, each a line in the history; the room keeps one
  },
  '@capy/hide-preview': {
    fields: { id: 'id', key: 'key', at: 'time', proof: 'proof', writer: 'apply' },
    count: 'one per key'
  },
  // The owner's or an admin's, each a line in the history; the room keeps one
  '@capy/set-ask-to-join': {
    fields: { key: 'key', on: 'flag', at: 'time', proof: 'proof' },
    count: 'chat'
  },
  // Likewise
  '@capy/set-recording-rule': {
    fields: { key: 'key', who: 'enum', at: 'time', proof: 'proof' },
    count: 'chat'
  },
  // (votes.js): a vote on a room's poll or a proposal, each version kept by the voter's own
  // `n` (at most COUNT.votesPerBallot), COUNT.ballotVoters people on one ballot; a ballot's close,
  // the first that counts; a proposal; its organizer's pick; a member's approval of a call's minutes,
  // one per version of them
  '@capy/set-vote': {
    fields: {
      ballot: 'id',
      choices: 'COUNT.roomPollOptionsMax', // or COUNT.proposalSlotsMax answers
      n: 'COUNT.votesPerBallot',
      at: 'time',
      key: 'key',
      proof: 'proof'
    },
    count: 'PER_PERSON.ballots'
  },
  '@capy/close-ballot': {
    fields: {
      ballot: 'id',
      counted: 'COUNT.ballotVoters', // each [key, COUNT.votesPerBallot]
      at: 'time',
      key: 'key',
      proof: 'proof'
    },
    count: 'PER_PERSON.closes'
  },
  '@capy/set-proposal': {
    fields: {
      id: 'id',
      data: 'BYTES.meeting', // a meeting's fields and COUNT.proposalSlotsMax times
      at: 'time',
      key: 'key',
      proof: 'proof'
    },
    count: 'PER_PERSON.proposals'
  },
  '@capy/pick-time': {
    fields: {
      id: 'id',
      slot: 'COUNT.proposalSlotsMax',
      counted: 'COUNT.ballotVoters',
      at: 'time',
      key: 'key',
      proof: 'proof'
    },
    count: 'once'
  },
  '@capy/approve-minutes': {
    fields: { callId: 'id', digest: 'key', at: 'time', key: 'key', proof: 'proof' },
    count: 'PER_PERSON.approvals' // and COUNT.approvalVersions of one call
  },
  '@capy/set-room-file': {
    fields: {
      id: 'id',
      op: 'enum',
      parent: 'id',
      name: 'TEXT.fileName',
      drive: 'key',
      path: 'id',
      seq: 'time',
      size: 'BYTES.bigFile',
      hash: 'id',
      type: 'id',
      seal: 'id',
      at: 'time',
      key: 'key',
      proof: 'proof'
    },
    count: 'COUNT.roomFiles'
  }
}

module.exports = { RECORDS }
