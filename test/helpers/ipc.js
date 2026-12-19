const b4a = require('b4a')
const createIPCHandler = require('../../workers/lib/ipc')

function setup({
  session = {},
  pear = {},
  updates = {},
  mirror = {},
  relays,
  network,
  feedback = {},
  sealer,
  announce
} = {}) {
  const written = []
  const logged = []
  const warned = []
  const calls = { exit: 0 }
  const handle = createIPCHandler({
    session,
    pear,
    updates,
    mirror,
    relays,
    network,
    feedback,
    sealer,
    write: (data) => written.push(data),
    exit: () => calls.exit++,
    announce,
    log: (message) => logged.push(message),
    warn: (message) => warned.push(message)
  })
  return { handle, written, logged, warned, calls }
}

const json = (value) => JSON.stringify(value)

const parsed = (written) => written.map((data) => JSON.parse(data))

// A session whose account records what it is asked
function recordingSession(calls) {
  const account = {
    roomList: {
      addRoom: (name, info, options) => calls.push(['addRoom', name, typeof info.at, options]),
      // A join called off throws cancelled, and any other failure throws as it is
      joinRoom: (invite) => {
        calls.push(['joinRoom', invite])
        if (invite === 'off') {
          return Promise.reject(
            Object.assign(new Error('The join was cancelled'), { cancelled: true })
          )
        }
        if (invite === 'bad') return Promise.reject(new Error('invite is not valid'))
        return Promise.resolve()
      },
      cancelJoin: (invite) => calls.push(['cancelJoin', invite])
    },
    roomSettings: {
      eraseRoom: (roomId, options) => calls.push(['eraseRoom', roomId, options]),
      endRecordings: () => Promise.resolve() // a window that attaches
    },
    messages: {
      setVerified: (roomId, key, verified) => calls.push(['setVerified', roomId, key, verified]),
      addMessage: (roomId, text, info) => calls.push(['addMessage', roomId, text, typeof info.at]),
      getOlder: (roomId, before) => {
        calls.push(['getOlder', roomId, before])
        return [{ id: '1', text: 'old' }]
      },
      wantKeys: (roomId, ids) => calls.push(['wantKeys', roomId, ids]),
      pin: (roomId, messageId, pinned) => calls.push(['pin', roomId, messageId, pinned])
    },
    callState: {
      setCallLoad: (busy) => calls.push(['setCallLoad', busy]),
      setCallFrames: (frames) => calls.push(['setCallFrames', frames]),
      setCallAi: (ai) => calls.push(['setCallAi', ai])
    },
    transfers: {
      typing: (roomId) => calls.push(['typing', roomId]),
      sendAudio: (roomId, data, { seq, at }) =>
        calls.push(['sendAudio', roomId, b4a.toString(data), seq, at]),
      sendVideo: (roomId, data, { seq, at, key, track }) =>
        calls.push(['sendVideo', roomId, b4a.toString(data), seq, at, key, track])
    },
    readState: {
      markRead: (roomId, until) => calls.push(['markRead', roomId, until]),
      setStatus: ({ status, until }) => {
        calls.push(['setStatus', status, until])
        return { status, until, now: status }
      }
    },
    calls: {
      setCamera: (roomId, on) => calls.push(['setCamera', roomId, on]),
      setScreen: (roomId, on) => calls.push(['setScreen', roomId, on]),
      requestKeyframe: (roomId, from, track) =>
        calls.push(['requestKeyframe', roomId, from, track]),
      joinCall: (roomId, meeting) => calls.push(['joinCall', roomId, meeting]),
      leaveCall: (roomId) => calls.push(['leaveCall', roomId]),
      endCall: (roomId) => calls.push(['endCall', roomId]),
      setHand: (roomId, up) => calls.push(['setHand', roomId, up]),
      react: (roomId, emoji) => calls.push(['react', roomId, emoji]),
      controlCall: (roomId, key, action) => calls.push(['controlCall', roomId, key, action]),
      setSpeaking: (roomId, speaking) => calls.push(['setSpeaking', roomId, speaking]),
      moveOn: (roomId, vote) => calls.push(['moveOn', roomId, vote])
    },
    callTools: {
      startRound: (roomId, secs) => calls.push(['startRound', roomId, secs]),
      actRound: (roomId, action) => calls.push(['actRound', roomId, action]),
      startPoll: (roomId, fields) =>
        calls.push(['startPoll', roomId, fields.kind, fields.question]),
      votePoll: (roomId, choice) => calls.push(['votePoll', roomId, choice]),
      endPoll: (roomId) => calls.push(['endPoll', roomId]),
      getPolls: (roomId, callId) => {
        calls.push(['getPolls', roomId, callId])
        return [{ id: 'p1' }]
      },
      startDeck: (roomId, deck) => calls.push(['startDeck', roomId, deck]),
      deckGo: (roomId, page) => calls.push(['deckGo', roomId, page]),
      stopDeck: (roomId) => calls.push(['stopDeck', roomId]),
      deckWant: (roomId, page) => calls.push(['deckWant', roomId, page]),
      deckSend: (roomId, page) => calls.push(['deckSend', roomId, page]),
      startBreakout: (roomId, opts) => calls.push(['startBreakout', roomId, opts]),
      endBreakout: (roomId) => calls.push(['endBreakout', roomId]),
      moveBreakout: (roomId, group) => calls.push(['moveBreakout', roomId, group]),
      breakoutLine: (roomId, text) => calls.push(['breakoutLine', roomId, text])
    },
    tasks: {
      addSegment: (roomId, { callId, text }) => calls.push(['addSegment', roomId, callId, text]),
      setMinutes: (roomId, { callId, minutes }) =>
        calls.push(['setMinutes', roomId, callId, minutes.title]),
      setTask: (roomId, task) => {
        calls.push(['setTask', roomId, task])
        return 't1'
      },
      markDecision: (roomId, fields) => {
        calls.push(['markDecision', roomId, fields.text, fields.momentMs])
        return { id: 'd1', momentMs: 5 }
      },
      markTask: (roomId, fields) => {
        calls.push(['markTask', roomId, fields.title])
        return 't2'
      },
      addFoundDecision: (roomId, fields) => {
        calls.push(['addFoundDecision', roomId, fields.text])
        return { id: 'd2', momentMs: 7 }
      },
      addFoundTask: (roomId, fields) => {
        calls.push(['addFoundTask', roomId, fields.title])
        return { id: 't3', existed: false }
      },
      keepQuestion: (roomId, fields) => {
        calls.push(['keepQuestion', roomId, fields.text])
        return 't4'
      },
      getDecisions: (roomId) => {
        calls.push(['getDecisions', roomId])
        return { groups: [], meetings: [] }
      },
      editDecision: (roomId, fields, options) => {
        calls.push(['editDecision', roomId, fields.id, fields.text, options?.withdraw === true])
      },
      getTasks: (roomId, { open }) => {
        calls.push(['getTasks', roomId, open])
        return [{ id: 't1' }]
      },
      search: (roomId, query) => {
        calls.push(['search', roomId, query])
        return { terms: [query], calls: [], messages: [] }
      },
      getIndexDocs: (roomId) => {
        calls.push(['getIndexDocs', roomId])
        return [{ id: 'd1' }]
      }
    },
    history: {
      getCalls: (roomId) => {
        calls.push(['getCalls', roomId])
        return [{ id: 'c1' }]
      },
      getNotes: (roomId, callId) => {
        calls.push(['getNotes', roomId, callId])
        return { callId, segments: [] }
      },
      getInsights: (roomId) => {
        calls.push(['getInsights', roomId])
        return { meetings: [], series: [], you: [] }
      },
      getLastTime: (roomId, ref) => {
        calls.push(['getLastTime', roomId, ref])
        return { ...ref, last: null }
      }
    },
    boards: {
      sendCanvas: (roomId, { boardId, cursor }) =>
        calls.push(['sendCanvas', roomId, boardId, cursor]),
      saveCanvas: (roomId, { boardId, elements }) =>
        calls.push(['saveCanvas', roomId, boardId, elements.length]),
      sendNote: (roomId, { callId, note }) => calls.push(['sendNote', roomId, callId, note]),
      saveNote: (roomId, { callId, ops }) => calls.push(['saveNote', roomId, callId, ops.length]),
      getNote: (roomId, callId) => {
        calls.push(['getNote', roomId, callId])
        return [{ id: 'b1' }]
      },
      noteTask: (roomId, { callId, id }) => {
        calls.push(['noteTask', roomId, callId, id])
        return 'task1'
      },
      watchNote: (roomId, callId) => calls.push(['watchNote', roomId, callId]),
      unwatchNote: (roomId, callId) => calls.push(['unwatchNote', roomId, callId]),
      getCanvas: (roomId, boardId) => {
        calls.push(['getCanvas', roomId, boardId])
        return [{ id: 'svc' }]
      },
      watchCanvas: (roomId, boardId) => calls.push(['watchCanvas', roomId, boardId]),
      getCanvasLock: (roomId, boardId) => {
        calls.push(['getCanvasLock', roomId, boardId])
        return { by: 'aa', at: 1, may: false }
      },
      lockCanvas: (roomId, { boardId, locked }) =>
        calls.push(['lockCanvas', roomId, boardId, locked]),
      saveBoard: (roomId, { name }) => {
        calls.push(['saveBoard', roomId, name])
        return 'lib1'
      },
      getBoards: (roomId) => {
        calls.push(['getBoards', roomId])
        return [{ id: 'lib1' }]
      },
      removeBoard: (roomId, id) => calls.push(['removeBoard', roomId, id]),
      unwatchCanvas: (roomId, boardId) => calls.push(['unwatchCanvas', roomId, boardId])
    },
    meetings: {
      scheduleMeeting: (roomId, meeting) => {
        calls.push(['scheduleMeeting', roomId, meeting.title])
        return 'm1'
      },
      editMeeting: (roomId, meetingId, meeting) =>
        calls.push(['editMeeting', roomId, meetingId, meeting.title]),
      editOccurrence: (roomId, meetingId, occurrence, change) =>
        calls.push(['editOccurrence', roomId, meetingId, occurrence, change.time]),
      cancelMeeting: (roomId, meetingId, occurrence) =>
        calls.push(['cancelMeeting', roomId, meetingId, occurrence]),
      rsvp: (roomId, meetingId, occurrence, answer) =>
        calls.push(['rsvp', roomId, meetingId, occurrence, answer]),
      getMeetings: (roomId) => {
        calls.push(['getMeetings', roomId])
        return [{ id: 'm1' }]
      },
      getUpcoming: ({ from, to }) => {
        calls.push(['getUpcoming', from, to])
        return [{ meetingId: 'm1' }]
      },
      getIcs: (roomId, meetingId, occurrence) => {
        calls.push(['getIcs', roomId, meetingId, occurrence])
        return 'BEGIN:VCALENDAR'
      },
      getAgenda: (roomId, callId) => {
        calls.push(['getAgenda', roomId, callId])
        return { callId, meeting: null, agenda: null }
      },
      setAgenda: (roomId, { callId, agenda }) =>
        calls.push(['setAgenda', roomId, callId, agenda.current])
    },
    checkins: {
      setCheckin: (roomId, fields) => calls.push(['setCheckin', roomId, fields]),
      getCheckins: (roomId) => {
        calls.push(['getCheckins', roomId])
        return { entries: [{ key: 'k' }], closed: [] }
      },
      getPrepare: (roomId, meetingId, occurrence) => {
        calls.push(['getPrepare', roomId, meetingId, occurrence])
        return { meetingId, occurrence, last: null }
      },
      getCheckinSource: (roomId, meetingId, occurrence) => {
        calls.push(['getCheckinSource', roomId, meetingId, occurrence])
        return { meetingId, occurrence, callId: null, lines: [], closed: false }
      },
      getWeekCheckins: (roomId, meetingId, occurrence) => {
        calls.push(['getWeekCheckins', roomId, meetingId, occurrence])
        return { meetingId, occurrence, days: [] }
      },
      makeBlockerTask: (roomId, fields) => {
        calls.push(['makeBlockerTask', roomId, fields])
        return 't2'
      }
    }
  }
  return {
    account,
    requireAccount: () => account,
    newWords: () => ['w1', 'w2'],
    wordlist: ['abandon', 'ability'],
    create: (profile) => calls.push(['create', profile]),
    restore: (words) => calls.push(['restore', words]),
    openWords: () => calls.push(['openWords']),
    getWords: () => Promise.resolve(['w1', 'w2']),
    logout: () => calls.push(['logout']),
    setProfile: (profile) => calls.push(['setProfile', profile]),
    checkName: (name) => ({
      available: name !== 'li',
      reason: name === 'li' ? 'short' : null
    }),
    setPrivacy: (privacy) => calls.push(['setPrivacy', privacy.typing])
  }
}

module.exports = { setup, json, parsed, recordingSession }
