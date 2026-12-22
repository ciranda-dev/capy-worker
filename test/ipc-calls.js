const test = require('brittle')
const b4a = require('b4a')
const { setup, json, parsed, recordingSession } = require('./helpers/ipc')

test('should hand the notes of calls to the account, and answer with them', async (t) => {
  const calls = []
  const { handle, written } = setup({ session: recordingSession(calls) })

  await handle(json({ type: 'add-segment', roomId: 'r1', callId: 'c1', text: 'hi' }))
  await handle(json({ type: 'set-minutes', roomId: 'r1', callId: 'c1', minutes: { title: 'T' } }))
  await handle(json({ type: 'get-calls', roomId: 'r1' }))
  await handle(json({ type: 'get-notes', roomId: 'r1', callId: 'c1' }))
  await handle(json({ type: 'get-insights', roomId: 'r1' }))

  t.alike(calls, [
    ['addSegment', 'r1', 'c1', 'hi'],
    ['setMinutes', 'r1', 'c1', 'T'],
    ['getCalls', 'r1'],
    ['getNotes', 'r1', 'c1'],
    ['getInsights', 'r1']
  ])
  t.alike(parsed(written), [
    { type: 'calls', roomId: 'r1', calls: [{ id: 'c1' }] },
    { type: 'notes', roomId: 'r1', callId: 'c1', segments: [] },
    { type: 'room-insights', roomId: 'r1', meetings: [], series: [], you: [] }
  ])
})

test("should find the minutes' moments in the transcript, and say which asking it answers", async (t) => {
  const calls = []
  const moments = { decisions: [{ key: 'k', startMs: 2000 }], actionItems: [null] }
  const account = {
    history: {
      getMoments: (...args) => {
        calls.push(args)
        return Promise.resolve(moments)
      }
    }
  }
  const { handle, written } = setup({ session: { requireAccount: () => account } })
  const minutes = { decisions: ['Ship it'], actionItems: [{ task: 'Write it' }] }
  await handle(
    json({ type: 'get-moments', roomId: 'r1', callId: 'c1', minutes, ask: 'x'.repeat(80) })
  )
  await handle(json({ type: 'get-moments', roomId: 'r1', callId: 'c1', minutes, ask: 7 }))
  t.alike(calls, [
    ['r1', 'c1', minutes],
    ['r1', 'c1', minutes]
  ])
  t.alike(parsed(written), [
    { type: 'moments', roomId: 'r1', callId: 'c1', ask: 'x'.repeat(64), moments },
    { type: 'moments', roomId: 'r1', callId: 'c1', ask: null, moments }
  ])
})

test('should hand the canvas of a call to the account, and answer with it', async (t) => {
  const calls = []
  const { handle, written } = setup({ session: recordingSession(calls) })

  await handle(json({ type: 'canvas-live', roomId: 'r1', boardId: 'b1', cursor: null }))
  await handle(json({ type: 'canvas-save', roomId: 'r1', boardId: 'b1', elements: [{}, {}] }))
  await handle(json({ type: 'get-canvas', roomId: 'r1', boardId: 'b1' }))
  await handle(json({ type: 'watch-canvas', roomId: 'r1', boardId: 'b1' }))
  await handle(json({ type: 'unwatch-canvas', roomId: 'r1', boardId: 'b1' }))
  await handle(json({ type: 'canvas-lock', roomId: 'r1', boardId: 'b1', locked: true }))

  t.alike(calls, [
    ['sendCanvas', 'r1', 'b1', null],
    ['saveCanvas', 'r1', 'b1', 2],
    ['getCanvas', 'r1', 'b1'],
    ['getCanvasLock', 'r1', 'b1'],
    ['watchCanvas', 'r1', 'b1'],
    ['unwatchCanvas', 'r1', 'b1'],
    ['lockCanvas', 'r1', 'b1', true]
  ])
  t.alike(parsed(written), [
    {
      type: 'canvas',
      roomId: 'r1',
      boardId: 'b1',
      elements: [{ id: 'svc' }],
      lock: { by: 'aa', at: 1, may: false }
    }
  ])
})

test('should hand the sound and the ink of a shared screen to the account', async (t) => {
  const calls = []
  const account = {
    transfers: {
      sendAudio: (roomId, data, { seq, at, track }) =>
        calls.push(['sendAudio', roomId, b4a.toString(data), seq, at, track])
    },
    boards: { sendCanvas: (roomId, fields) => calls.push(['sendCanvas', roomId, fields]) }
  }
  const { handle } = setup({ session: { requireAccount: () => account } })
  const ink = { screen: 'ab'.repeat(32), kind: 'clear' }
  await handle(json({ type: 'screen-audio', roomId: 'r1', seq: 4, at: 50, data: 'b3B1cw==' }))
  await handle(json({ type: 'screen-ink', roomId: 'r1', ink, boardId: 'b1' }))
  t.alike(calls, [
    ['sendAudio', 'r1', 'opus', 4, 50, 'screen'],
    ['sendCanvas', 'r1', { ink }]
  ])
})

test("should hand the room's library of boards to the account, and answer with it", async (t) => {
  const calls = []
  const { handle, written } = setup({ session: recordingSession(calls) })
  await handle(json({ type: 'save-board', roomId: 'r1', name: 'Retro', elements: [], ref: 7 }))
  await handle(json({ type: 'get-boards', roomId: 'r1' }))
  await handle(json({ type: 'remove-board', roomId: 'r1', id: 'lib1' }))
  t.alike(calls, [
    ['saveBoard', 'r1', 'Retro'],
    ['getBoards', 'r1'],
    ['getBoards', 'r1'],
    ['removeBoard', 'r1', 'lib1'],
    ['getBoards', 'r1']
  ])
  const boards = { type: 'boards', roomId: 'r1', boards: [{ id: 'lib1' }] }
  t.alike(parsed(written), [
    { type: 'board-saved', roomId: 'r1', id: 'lib1', ref: 7 },
    boards,
    boards,
    boards
  ])
})

test('should hand the shared notes of a call to the account, and answer with them', async (t) => {
  const calls = []
  const { handle, written } = setup({ session: recordingSession(calls) })

  await handle(json({ type: 'note-live', roomId: 'r1', callId: 'c1', note: null }))
  await handle(json({ type: 'note-save', roomId: 'r1', callId: 'c1', ops: [{}, {}] }))
  await handle(json({ type: 'note-save', roomId: 'r1', callId: 'c1', ops: [{}], ref: 'x1' }))
  await handle(json({ type: 'get-note', roomId: 'r1', callId: 'c1' }))
  await handle(json({ type: 'note-task', roomId: 'r1', callId: 'c1', id: 'b1' }))
  await handle(json({ type: 'watch-note', roomId: 'r1', callId: 'c1' }))
  await handle(json({ type: 'unwatch-note', roomId: 'r1', callId: 'c1' }))

  t.alike(calls, [
    ['sendNote', 'r1', 'c1', null],
    ['saveNote', 'r1', 'c1', 2],
    ['saveNote', 'r1', 'c1', 1],
    ['getNote', 'r1', 'c1'],
    ['noteTask', 'r1', 'c1', 'b1'],
    ['watchNote', 'r1', 'c1'],
    ['unwatchNote', 'r1', 'c1']
  ])
  t.alike(parsed(written), [
    { type: 'note-saved', roomId: 'r1', callId: 'c1', ref: 'x1' },
    { type: 'note', roomId: 'r1', callId: 'c1', blocks: [{ id: 'b1' }] },
    { type: 'note-task', roomId: 'r1', callId: 'c1', id: 'b1', taskId: 'task1' }
  ])
})

test('should hand scheduled meetings to the account, and answer with them', async (t) => {
  const calls = []
  const { handle, written } = setup({ session: recordingSession(calls) })
  const meeting = { title: 'Standup' }

  await handle(json({ type: 'schedule-meeting', roomId: 'r1', ref: 7, meeting }))
  await handle(json({ type: 'edit-meeting', roomId: 'r1', meetingId: 'm1', meeting }))
  await handle(
    json({
      type: 'edit-occurrence',
      roomId: 'r1',
      meetingId: 'm1',
      occurrence: '2026-10-20',
      change: { time: '10:00' }
    })
  )
  await handle(json({ type: 'cancel-meeting', roomId: 'r1', meetingId: 'm1' }))
  await handle(
    json({ type: 'cancel-meeting', roomId: 'r1', meetingId: 'm1', occurrence: '2026-10-20' })
  )
  await handle(
    json({ type: 'rsvp', roomId: 'r1', meetingId: 'm1', occurrence: '2026-10-20', answer: 'yes' })
  )
  await handle(json({ type: 'get-meetings', roomId: 'r1' }))
  await handle(json({ type: 'get-upcoming', from: 1, to: 2, ref: 3 }))
  await handle(json({ type: 'get-ics', roomId: 'r1', meetingId: 'm1' }))
  await handle(json({ type: 'get-ics', roomId: 'r1', meetingId: 'm1', occurrence: '2026-10-20' }))
  const ref = { meetingId: 'm1', occurrence: '2026-10-20' }
  await handle(json({ type: 'join-call', roomId: 'r1', meeting: ref }))
  await handle(json({ type: 'join-call', roomId: 'r1', huddle: true }))
  await handle(json({ type: 'join-call', roomId: 'r1', askToJoin: true }))
  await handle(json({ type: 'get-agenda', roomId: 'r1', callId: 'c1' }))
  await handle(json({ type: 'set-agenda', roomId: 'r1', callId: 'c1', agenda: { current: 1 } }))

  t.alike(calls, [
    ['scheduleMeeting', 'r1', 'Standup'],
    ['editMeeting', 'r1', 'm1', 'Standup'],
    ['editOccurrence', 'r1', 'm1', '2026-10-20', '10:00'],
    ['cancelMeeting', 'r1', 'm1', null],
    ['cancelMeeting', 'r1', 'm1', '2026-10-20'],
    ['rsvp', 'r1', 'm1', '2026-10-20', 'yes'],
    ['getMeetings', 'r1'],
    ['getUpcoming', 1, 2],
    ['getIcs', 'r1', 'm1', null],
    ['getIcs', 'r1', 'm1', '2026-10-20'],
    ['joinCall', 'r1', ref, false, false],
    ['joinCall', 'r1', null, false, true],
    ['joinCall', 'r1', null, true, false],
    ['getAgenda', 'r1', 'c1'],
    ['setAgenda', 'r1', 'c1', 1]
  ])
  t.alike(parsed(written), [
    { type: 'meeting-scheduled', roomId: 'r1', ref: 7, meetingId: 'm1' },
    { type: 'meetings', roomId: 'r1', meetings: [{ id: 'm1' }] },
    { type: 'upcoming', from: 1, to: 2, ref: 3, items: [{ meetingId: 'm1' }] },
    { type: 'ics', roomId: 'r1', meetingId: 'm1', occurrence: null, ics: 'BEGIN:VCALENDAR' },
    {
      type: 'ics',
      roomId: 'r1',
      meetingId: 'm1',
      occurrence: '2026-10-20',
      ics: 'BEGIN:VCALENDAR'
    },
    { type: 'agenda', roomId: 'r1', callId: 'c1', meeting: null, agenda: null }
  ])
})

test('should hand daily check-ins to the account, and answer with them (11.5)', async (t) => {
  const calls = []
  const { handle, written } = setup({ session: recordingSession(calls) })
  const ref = { meetingId: 'm1', occurrence: '2026-10-20' }
  const answers = { yesterday: 'a', today: 'b', blockers: 'c' }

  await handle(json({ type: 'set-checkin', roomId: 'r1', ...ref, ...answers, extra: 1 }))
  await handle(json({ type: 'get-checkins', roomId: 'r1' }))
  await handle(
    json({ type: 'make-blocker-task', roomId: 'r1', ...ref, key: 'k', text: 'c', request: 9 })
  )

  t.alike(calls, [
    ['setCheckin', 'r1', { ...ref, ...answers }],
    ['getCheckins', 'r1'],
    ['makeBlockerTask', 'r1', { ...ref, key: 'k', text: 'c' }]
  ])
  t.alike(parsed(written), [
    { type: 'checkin-set', roomId: 'r1', ...ref },
    { type: 'checkins', roomId: 'r1', entries: [{ key: 'k' }], closed: [] },
    { type: 'task-set', roomId: 'r1', id: 't2', request: 9 }
  ])
})

test("should hand a room's tasks, search and pieces to index to the account", async (t) => {
  const calls = []
  const { handle, written } = setup({ session: recordingSession(calls) })

  await handle(json({ type: 'set-task', roomId: 'r1', task: { title: 'x' }, request: 7 }))
  await handle(json({ type: 'get-tasks', roomId: 'r1', open: true }))
  await handle(json({ type: 'get-tasks', roomId: 'r1', open: 'yes' }))
  await handle(json({ type: 'search', roomId: 'r1', query: 'linux' }))
  await handle(json({ type: 'get-index-docs', roomId: 'r1' }))

  t.alike(calls, [
    ['setTask', 'r1', { title: 'x' }],
    ['getTasks', 'r1', true],
    ['getTasks', 'r1', false],
    ['search', 'r1', 'linux'],
    ['getIndexDocs', 'r1']
  ])
  t.alike(parsed(written), [
    { type: 'task-set', roomId: 'r1', id: 't1', request: 7 },
    { type: 'tasks', roomId: 'r1', tasks: [{ id: 't1' }], open: true },
    { type: 'tasks', roomId: 'r1', tasks: [{ id: 't1' }], open: false },
    {
      type: 'search-results',
      roomId: 'r1',
      query: 'linux',
      terms: ['linux'],
      calls: [],
      messages: []
    },
    { type: 'index-docs', roomId: 'r1', docs: [{ id: 'd1' }] }
  ])
})

test('should mark decisions and tasks in the call, and hand the decisions log over (11.8)', async (t) => {
  const calls = []
  const { handle, written } = setup({ session: recordingSession(calls) })

  await handle(json({ type: 'mark-decision', roomId: 'r1', text: 'ship', momentMs: 9, request: 3 }))
  await handle(json({ type: 'mark-task', roomId: 'r1', title: 'send', request: 4 }))
  await handle(json({ type: 'get-decisions', roomId: 'r1' }))
  await handle(json({ type: 'edit-decision', roomId: 'r1', id: 'd1', text: 'ship it' }))
  await handle(json({ type: 'withdraw-decision', roomId: 'r1', id: 'd1' }))

  t.alike(calls, [
    ['markDecision', 'r1', 'ship', 9],
    ['markTask', 'r1', 'send'],
    ['getDecisions', 'r1'],
    ['editDecision', 'r1', 'd1', 'ship it', false],
    ['editDecision', 'r1', 'd1', undefined, true]
  ])
  t.alike(parsed(written), [
    { type: 'decision-marked', roomId: 'r1', request: 3, id: 'd1', momentMs: 5 },
    { type: 'task-marked', roomId: 'r1', request: 4, id: 't2' },
    { type: 'decisions', roomId: 'r1', groups: [], meetings: [] }
  ])
})

test('should add what the AI found, only when a person asks (11.13, 11.22)', async (t) => {
  const calls = []
  const { handle, written } = setup({ session: recordingSession(calls) })

  await handle(json({ type: 'add-found-decision', roomId: 'r1', text: 'ship', request: 1 }))
  await handle(json({ type: 'add-found-task', roomId: 'r1', title: 'send', request: 2 }))
  await handle(json({ type: 'keep-question', roomId: 'r1', text: 'who?', request: 3 }))

  t.alike(calls, [
    ['addFoundDecision', 'r1', 'ship'],
    ['addFoundTask', 'r1', 'send'],
    ['keepQuestion', 'r1', 'who?']
  ])
  t.alike(parsed(written), [
    { type: 'found-added', kind: 'decision', roomId: 'r1', request: 1, id: 'd2', momentMs: 7 },
    { type: 'found-added', kind: 'task', roomId: 'r1', request: 2, id: 't3', existed: false },
    { type: 'found-added', kind: 'kept', roomId: 'r1', request: 3, id: 't4' }
  ])
})

test('should hand video message pieces to the account, and answer with the clip', async (t) => {
  const calls = []
  const clipId = '001700000000000-0a1b2c3d'
  const account = {
    transfers: {
      startClip: (roomId, opts) => {
        calls.push(['startClip', roomId, opts])
        return clipId
      },
      addClipChunk: (roomId, id, data) =>
        calls.push(['addClipChunk', roomId, id, b4a.toString(data)]),
      endClip: (roomId, id, meta) => calls.push(['endClip', roomId, id, meta]),
      getClip: (roomId, id) => {
        calls.push(['getClip', roomId, id])
        return { fragments: [{ fragIdx: 0, link: 'http://127.0.0.1:1/x' }], done: false }
      }
    }
  }
  const { handle, written } = setup({ session: { requireAccount: () => account } })

  await handle(json({ type: 'clip-start', roomId: 'r1' }))
  await handle(json({ type: 'clip-chunk', roomId: 'r1', clipId, data: 'd2VibQ==' }))
  await handle(json({ type: 'clip-end', roomId: 'r1', clipId }))
  await handle(json({ type: 'clip-start', roomId: 'r1', kind: 'voice' }))
  await handle(
    json({ type: 'clip-end', roomId: 'r1', clipId, meta: { duration: 900, waveform: [50] } })
  )
  await handle(json({ type: 'clip-start', roomId: 'r1', kind: 'gif' }))
  await handle(json({ type: 'clip-end', roomId: 'r1', clipId, meta: { duration: -1 } }))
  await handle(
    json({
      type: 'clip-end',
      roomId: 'r1',
      clipId,
      meta: { duration: 6 * 60 * 1000, waveform: [] }
    })
  )
  await handle(json({ type: 'get-clip', roomId: 'r1', clipId }))
  await handle(json({ type: 'get-clip', roomId: 'r1', clipId: 'nope' }))
  await handle(json({ type: 'clip-chunk', roomId: 'r1', clipId, data: '!!' }))

  t.alike(calls, [
    ['startClip', 'r1', { kind: undefined }],
    ['addClipChunk', 'r1', clipId, 'webm'],
    ['endClip', 'r1', clipId, null],
    ['startClip', 'r1', { kind: 'voice' }],
    ['endClip', 'r1', clipId, { duration: 900, waveform: [50] }],
    ['getClip', 'r1', clipId]
  ])
  t.alike(parsed(written), [
    { type: 'clip-started', roomId: 'r1', clipId },
    { type: 'clip-started', roomId: 'r1', clipId },
    {
      type: 'error',
      request: 'clip-start',
      roomId: 'r1',
      message: 'kind must be voice, or none for a video'
    },
    {
      type: 'error',
      request: 'clip-end',
      roomId: 'r1',
      message: 'meta.duration must be ms'
    },
    {
      type: 'error',
      request: 'clip-end',
      roomId: 'r1',
      message: 'Voice messages are up to 5 minutes'
    },
    {
      type: 'clip',
      roomId: 'r1',
      clipId,
      fragments: [{ fragIdx: 0, link: 'http://127.0.0.1:1/x' }],
      done: false
    },
    {
      type: 'error',
      request: 'get-clip',
      roomId: 'r1',
      message: 'clipId must be a video message id'
    },
    {
      type: 'error',
      request: 'clip-chunk',
      roomId: 'r1',
      message: 'data must be a base64 piece of video'
    }
  ])
})

test("should hand the call's polls to the account (11.16)", async (t) => {
  const calls = []
  const { handle, written } = setup({ session: recordingSession(calls) })

  await handle(json({ type: 'poll-start', roomId: 'r1', kind: 'poker', question: 'Login' }))
  await handle(json({ type: 'poll-vote', roomId: 'r1', choice: 3 }))
  await handle(json({ type: 'poll-end', roomId: 'r1' }))
  await handle(json({ type: 'get-polls', roomId: 'r1', callId: 'c1' }))

  t.alike(calls, [
    ['startPoll', 'r1', 'poker', 'Login'],
    ['votePoll', 'r1', 3],
    ['endPoll', 'r1'],
    ['getPolls', 'r1', 'c1']
  ])
  t.alike(parsed(written), [{ type: 'polls', roomId: 'r1', callId: 'c1', polls: [{ id: 'p1' }] }])
})

test("should hand the call's round to the account", async (t) => {
  const calls = []
  const { handle } = setup({ session: recordingSession(calls) })

  await handle(json({ type: 'round-start', roomId: 'r1', secs: 90 }))
  await handle(json({ type: 'round-act', roomId: 'r1', action: 'next' }))

  t.alike(calls, [
    ['startRound', 'r1', 90],
    ['actRound', 'r1', 'next']
  ])
})

test('should hand the prepare, draft and week requests to the account (11.14, 11.23)', async (t) => {
  const calls = []
  const { handle, written } = setup({ session: recordingSession(calls) })
  const ref = { meetingId: 'm1', occurrence: '2026-10-23' }

  await handle(json({ type: 'get-prepare', roomId: 'r1', ...ref }))
  await handle(json({ type: 'get-checkin-source', roomId: 'r1', ...ref }))
  await handle(json({ type: 'get-week-checkins', roomId: 'r1', ...ref }))

  t.alike(calls, [
    ['getPrepare', 'r1', 'm1', '2026-10-23'],
    ['getCheckinSource', 'r1', 'm1', '2026-10-23'],
    ['getWeekCheckins', 'r1', 'm1', '2026-10-23']
  ])
  t.alike(parsed(written), [
    { type: 'prepare', roomId: 'r1', ...ref, last: null },
    { type: 'checkin-source', roomId: 'r1', ...ref, callId: null, lines: [], closed: false },
    { type: 'week-checkins', roomId: 'r1', ...ref, days: [] }
  ])
})

test('should hand the vote to move on and the request for last time to the account (11.15, 11.19)', async (t) => {
  const calls = []
  const { handle, written } = setup({ session: recordingSession(calls) })

  await handle(json({ type: 'move-on', roomId: 'r1', vote: { item: 'a', since: 5 } }))
  await handle(json({ type: 'move-on', roomId: 'r1' }))
  await handle(
    json({ type: 'get-last-time', roomId: 'r1', meetingId: 'm1', occurrence: '2026-10-22' })
  )

  t.alike(calls, [
    ['moveOn', 'r1', { item: 'a', since: 5 }],
    ['moveOn', 'r1', null],
    ['getLastTime', 'r1', { meetingId: 'm1', occurrence: '2026-10-22' }]
  ])
  t.alike(parsed(written), [
    { type: 'last-time', roomId: 'r1', meetingId: 'm1', occurrence: '2026-10-22', last: null }
  ])
})

test("should hand the call's presentation to the account", async (t) => {
  const calls = []
  const { handle } = setup({ session: recordingSession(calls) })

  await handle(json({ type: 'deck-start', roomId: 'r1', name: 'a.pdf', pages: 4 }))
  await handle(json({ type: 'deck-go', roomId: 'r1', page: 2 }))
  await handle(json({ type: 'deck-want', roomId: 'r1', page: 3 }))
  await handle(
    json({
      type: 'deck-send',
      roomId: 'r1',
      to: 'k',
      deck: 'd',
      page: 3,
      width: 10,
      height: 20,
      data: 'AAAA',
      extra: 'dropped'
    })
  )
  await handle(json({ type: 'deck-stop', roomId: 'r1' }))

  t.alike(calls, [
    ['startDeck', 'r1', { name: 'a.pdf', pages: 4 }],
    ['deckGo', 'r1', 2],
    ['deckWant', 'r1', 3],
    ['deckSend', 'r1', { to: 'k', deck: 'd', page: 3, width: 10, height: 20, data: 'AAAA' }],
    ['stopDeck', 'r1']
  ])
})

test("should hand the call's breakout rooms to the account", async (t) => {
  const calls = []
  const { handle } = setup({ session: recordingSession(calls) })

  await handle(json({ type: 'breakout-start', roomId: 'r1', mode: 'size', n: 3, secs: 300 }))
  await handle(json({ type: 'breakout-move', roomId: 'r1', group: 1 }))
  await handle(json({ type: 'breakout-line', roomId: 'r1', text: 'back in 1' }))
  await handle(json({ type: 'breakout-end', roomId: 'r1' }))

  t.alike(calls, [
    ['startBreakout', 'r1', { mode: 'size', n: 3, secs: 300 }],
    ['moveBreakout', 'r1', 1],
    ['breakoutLine', 'r1', 'back in 1'],
    ['endBreakout', 'r1']
  ])
})

test('should take the e2e call limit from main (1.0.10)', async (t) => {
  const seats = require('../workers/lib/seats')
  t.teardown(() => seats.setCallLimit(seats.CALL_LIMIT))
  const { handle } = setup({})
  await handle(json({ type: 'call-limit', limit: 2, force: true }))
  t.is(seats.callLimit(), 2)
  t.ok(seats.ignoresLimit())
  await handle(json({ type: 'call-limit', limit: 3 }))
  t.is(seats.callLimit(), 3)
  t.absent(seats.ignoresLimit())
})

test("should hand a call's questions and the corrections of its transcript to the account, and answer", async (t) => {
  const calls = []
  const call = (name, value) => (roomId, fields) => {
    calls.push([name, roomId, fields?.text ?? fields?.term ?? fields])
    return Promise.resolve(value)
  }
  const account = {
    qa: {
      ask: call('ask', 'q1'),
      vote: call('vote'),
      mark: call('mark'),
      getQuestions: call('getQuestions', { questions: [], moderates: false, anonymous: false })
    },
    tasks: {
      editLine: call('editLine'),
      nameSpeaker: call('nameSpeaker'),
      getGlossary: call('getGlossary', ['QVAC']),
      setGlossaryTerm: call('setGlossaryTerm'),
      addVoices: call('addVoices')
    },
    calls: { setVoices: (roomId, on) => calls.push(['setVoices', roomId, on]) }
  }
  const { handle, written } = setup({ session: { requireAccount: () => account } })

  await handle(json({ type: 'question-ask', roomId: 'r1', text: 'Why?', request: 5 }))
  await handle(json({ type: 'get-questions', roomId: 'r1', callId: 'c1' }))
  await handle(json({ type: 'question-vote', roomId: 'r1', callId: 'c1', id: 'q1', up: true }))
  await handle(json({ type: 'question-mark', roomId: 'r1', callId: 'c1', id: 'q1', pinned: true }))
  await handle(json({ type: 'edit-line', roomId: 'r1', callId: 'c1', text: 'Hello.' }))
  await handle(json({ type: 'name-speaker', roomId: 'r1', callId: 'c1', voice: 2, name: 'Rui' }))
  await handle(json({ type: 'get-glossary', roomId: 'r1' }))
  await handle(json({ type: 'set-glossary-term', roomId: 'r1', term: 'QVAC' }))
  await handle(json({ type: 'add-voices', roomId: 'r1', callId: 'c1', segments: [] }))
  await handle(json({ type: 'set-call-voices', roomId: 'r1', on: true }))

  t.alike(
    calls.map(([name, roomId]) => [name, roomId]),
    [
      ['ask', 'r1'],
      ['getQuestions', 'r1'],
      ['vote', 'r1'],
      ['mark', 'r1'],
      ['editLine', 'r1'],
      ['nameSpeaker', 'r1'],
      ['getGlossary', 'r1'],
      ['setGlossaryTerm', 'r1'],
      ['getGlossary', 'r1'],
      ['addVoices', 'r1'],
      ['setVoices', 'r1']
    ]
  )
  t.is(calls[0][2], 'Why?')
  t.is(calls[1][2], 'c1')
  t.alike(calls[2][2], { type: 'question-vote', roomId: 'r1', callId: 'c1', id: 'q1', up: true })
  t.is(calls[7][2], 'QVAC')
  t.alike(parsed(written), [
    { type: 'question-asked', roomId: 'r1', request: 5, id: 'q1' },
    { type: 'questions', roomId: 'r1', questions: [], moderates: false, anonymous: false },
    { type: 'line-edited', roomId: 'r1', callId: 'c1' },
    { type: 'speaker-named', roomId: 'r1', callId: 'c1' },
    { type: 'glossary', roomId: 'r1', terms: ['QVAC'] },
    { type: 'glossary-set', roomId: 'r1', terms: ['QVAC'] },
    { type: 'voices-added', roomId: 'r1', callId: 'c1' }
  ])
})
