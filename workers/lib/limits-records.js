const RECORDS = {
  '@capy/add-writer': {
    fields: { key: 'key', identity: 'key', proof: 'proof', at: 'time' },
    count: 'PER_PERSON.writers'
  },
  '@capy/add-invite': {
    fields: {
      id: 'block',
      invite: 'block',
      publicKey: 'block',
      expires: 'time',
      for: 'key',
      used: 'flag'
    },
    count: 'COUNT.roomInvites'
  },
  '@capy/add-message': {
    fields: {
      id: 'id',
      text: 'TEXT.message',
      info: 'COUNT.mentionsPerMessage',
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
      photo: 'BYTES.photo',
      clears: 'time',
      extraProof: 'proof'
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
      proof: 'proof',
      voice: 'enum',
      name: 'TEXT.voiceName',
      voiceProof: 'proof'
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
  '@capy/lock-canvas': {
    fields: { boardId: 'id', locked: 'flag', at: 'time', key: 'key', proof: 'proof' },
    count: 'PER_PERSON.canvas'
  },
  '@capy/set-meeting': {
    fields: {
      id: 'id',
      data: 'BYTES.meeting',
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
      momentMs: 'time',
      assignedBy: 'key',
      assignProof: 'proof'
    },
    count: 'PER_PERSON.tasks'
  },
  '@capy/set-settings': {
    fields: {
      key: 'key',
      capacity: 'time',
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
    count: 'creator'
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
      proof: 'proof',
      saved: 'flag',
      nickname: 'TEXT.contactName',
      note: 'TEXT.contactNote',
      ignored: 'flag',
      reach: 'key',
      mutual: 'flag'
    },
    count: 'account'
  },
  '@capy/set-contact-offer': {
    fields: {
      id: 'id',
      key: 'key',
      kind: 'enum',
      invite: 'id',
      name: 'TEXT.roomName',
      person: 'TEXT.contactName',
      state: 'enum',
      at: 'time',
      by: 'key',
      proof: 'proof',
      text: 'TEXT.messageRequest',
      reach: 'key'
    },
    count: 'COUNT.contactOffers'
  },
  '@capy/set-contact-add': {
    fields: {
      key: 'key',
      room: 'id',
      kind: 'enum',
      invite: 'id',
      state: 'enum',
      at: 'time',
      by: 'key',
      proof: 'proof',
      text: 'TEXT.messageRequest'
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
  '@capy/edit-message': {
    fields: {
      id: 'id',
      key: 'key',
      n: 'COUNT.editsPerMessage',
      at: 'time',
      box: 'block',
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
    count: 'one per key'
  },
  '@capy/set-mute': {
    fields: { key: 'key', target: 'key', muted: 'flag', at: 'time', proof: 'proof' },
    count: 'one per key'
  },
  '@capy/purge-member': {
    fields: { key: 'key', target: 'key', upTo: 'time', at: 'time', proof: 'proof' },
    count: 'one per key'
  },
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
    count: 'chat'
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
  '@capy/set-decision-review': {
    fields: {
      callId: 'id',
      id: 'id',
      due: 'id',
      verdict: 'enum',
      replacedBy: 'id',
      at: 'time',
      key: 'key',
      proof: 'proof'
    },
    count: 'one per key'
  },
  '@capy/set-dissent': {
    fields: {
      callId: 'id',
      id: 'id',
      reason: 'TEXT.dissent',
      at: 'time',
      key: 'key',
      proof: 'proof'
    },
    count: 'one per key'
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
      options: 'COUNT.pollOptionsMax',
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
    count: 'chat'
  },
  '@capy/hide-preview': {
    fields: { id: 'id', key: 'key', at: 'time', proof: 'proof', writer: 'apply' },
    count: 'one per key'
  },
  '@capy/set-ask-to-join': {
    fields: { key: 'key', on: 'flag', at: 'time', proof: 'proof' },
    count: 'chat'
  },
  '@capy/set-recording-rule': {
    fields: { key: 'key', who: 'enum', at: 'time', proof: 'proof' },
    count: 'chat'
  },
  '@capy/set-vote': {
    fields: {
      ballot: 'id',
      choices: 'COUNT.roomPollOptionsMax',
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
      counted: 'COUNT.ballotVoters',
      at: 'time',
      key: 'key',
      proof: 'proof'
    },
    count: 'PER_PERSON.closes'
  },
  '@capy/set-proposal': {
    fields: {
      id: 'id',
      data: 'BYTES.meeting',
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
    count: 'PER_PERSON.approvals'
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
  },
  '@capy/set-call-comment': {
    fields: {
      callId: 'id',
      id: 'id',
      momentMs: 'time',
      text: 'TEXT.callComment',
      voice: 'id',
      deleted: 'flag',
      key: 'key',
      proof: 'proof',
      seq: 'apply',
      writer: 'apply'
    },
    count: 'COUNT.commentsPerCall'
  },
  '@capy/set-call-question': {
    fields: {
      callId: 'id',
      id: 'id',
      momentMs: 'time',
      text: 'TEXT.question',
      anon: 'flag',
      key: 'key',
      proof: 'proof',
      seq: 'apply'
    },
    count: 'PER_PERSON.questions'
  },
  '@capy/set-question-mark': {
    fields: {
      callId: 'id',
      id: 'id',
      answered: 'flag',
      answeredMs: 'time',
      hidden: 'flag',
      pinned: 'flag',
      at: 'time',
      key: 'key',
      proof: 'proof'
    },
    count: 'COUNT.questionsPerCall'
  },
  '@capy/set-question-vote': {
    fields: {
      callId: 'id',
      id: 'id',
      key: 'key',
      up: 'flag',
      at: 'time',
      proof: 'proof'
    },
    count: 'one per key'
  },
  '@capy/set-segment-edit': {
    fields: {
      callId: 'id',
      speaker: 'key',
      startMs: 'time',
      text: 'TEXT.lineEdit',
      at: 'time',
      key: 'key',
      proof: 'proof'
    },
    count: 'PER_PERSON.lineEdits'
  },
  '@capy/set-speaker-name': {
    fields: {
      callId: 'id',
      speaker: 'key',
      voice: 'enum',
      name: 'TEXT.speakerName',
      at: 'time',
      key: 'key',
      proof: 'proof'
    },
    count: 'PER_PERSON.speakerNames'
  },
  '@capy/set-glossary-term': {
    fields: { term: 'TEXT.glossaryTerm', deleted: 'flag', at: 'time', key: 'key', proof: 'proof' },
    count: 'COUNT.glossaryTerms'
  },
  '@capy/add-slide': {
    fields: {
      callId: 'id',
      key: 'key',
      startMs: 'time',
      page: 'COUNT.deckPages',
      text: 'TEXT.slide',
      picture: 'BYTES.slide',
      proof: 'proof'
    },
    count: 'COUNT.slidesPerCall'
  }
}

module.exports = { RECORDS }
