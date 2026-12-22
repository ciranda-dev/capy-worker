const b4a = require('b4a')
const { audioFrame, videoFrame, recordingIdOf, recordingChunk } = require('./rules')
const { filePathOf } = require('./files')

module.exports = function callsMessages({ session, reply }) {
  const pictures = async (fn, fallback) => {
    try {
      return await fn(session.backgrounds())
    } catch {
      return fallback
    }
  }

  const recordingRule = async (msg) => {
    const account = session.requireAccount()
    const rule =
      msg.type === 'set-recording-rule'
        ? await account.roomSettings.setRecordingRule(msg.roomId, msg.who)
        : await account.roomSettings.getRecordingRule(msg.roomId)
    reply({ type: 'recording-rule', roomId: msg.roomId, ...rule })
  }

  return {
    audio: (msg) => {
      const frame = audioFrame(msg)
      session.requireAccount().transfers.sendAudio(msg.roomId, frame.data, frame)
    },
    'screen-audio': (msg) => {
      const frame = audioFrame(msg)
      session
        .requireAccount()
        .transfers.sendAudio(msg.roomId, frame.data, { ...frame, track: 'screen' })
    },
    'join-call': (msg) => {
      session
        .requireAccount()
        .calls.joinCall(
          msg.roomId,
          msg.meeting ?? null,
          msg.askToJoin === true,
          msg.huddle === true
        )
    },
    'set-ask-to-join': async (msg) => {
      await session.requireAccount().roomSettings.setAskToJoin(msg.roomId, msg.on)
    },
    'ask-to-join': (msg) => {
      session.requireAccount().roomSettings.askToJoin(msg.roomId)
    },
    'cancel-ask': (msg) => {
      session.requireAccount().roomSettings.cancelAsk(msg.roomId)
    },
    'answer-asks': async (msg) => {
      await session
        .requireAccount()
        .roomSettings.answerAsks(msg.roomId, msg.keys, msg.admit === true)
    },
    'leave-call': async (msg) => {
      await session.requireAccount().calls.leaveCall(msg.roomId)
    },
    video: (msg) => {
      const frame = videoFrame(msg)
      session.requireAccount().transfers.sendVideo(msg.roomId, frame.data, frame)
    },
    'call-load': (msg) => {
      session.requireAccount().callState.setCallLoad({ asr: msg.asr, llm: msg.llm, nmt: msg.nmt })
    },
    'call-frames': (msg) => {
      session.requireAccount().callState.setCallFrames({
        camera: msg.camera,
        screen: msg.screen,
        backdrop: msg.backdrop,
        hidden: msg.hidden,
        minimized: msg.minimized
      })
    },
    'call-ai': (msg) => {
      session.requireAccount().callState.setCallAi({ catchUp: msg.catchUp })
    },
    backgrounds: async (msg) => {
      const list = await pictures((store) => store.list(), [])
      reply({ type: 'backgrounds', ref: msg.ref, list })
    },
    'background-add': async (msg) => {
      const added = await pictures((store) => store.add(msg.path), { error: 'unreadable' })
      reply({ type: 'background-added', ref: msg.ref, ...added })
    },
    'background-get': async (msg) => {
      const data = await pictures((store) => store.get(msg.id), null)
      reply({ type: 'background', ref: msg.ref, id: msg.id, data })
    },
    'background-remove': async (msg) => {
      const ok = await pictures((store) => store.remove(msg.id), false)
      reply({ type: 'background-removed', ref: msg.ref, id: msg.id, ok })
    },
    camera: (msg) => {
      session.requireAccount().calls.setCamera(msg.roomId, msg.on)
    },
    screen: (msg) => {
      session.requireAccount().calls.setScreen(msg.roomId, msg.on)
    },
    'set-call-voices': (msg) => {
      session.requireAccount().calls.setVoices(msg.roomId, msg.on)
    },
    'recording-start': async (msg) => {
      const { roomId } = msg
      const { id, path, offset, source, host } = await session
        .requireAccount()
        .roomSettings.startRecording(roomId, msg.name, { source: msg.source, host: msg.host })
      reply({ type: 'recording-started', roomId, id, path, offset, source, host })
    },
    'studio-start': async (msg) => {
      await session.requireAccount().roomSettings.startStudio(msg.roomId)
      reply({ type: 'studio', roomId: msg.roomId, on: true })
    },
    'studio-stop': (msg) => {
      session.requireAccount().roomSettings.stopStudio(msg.roomId)
      reply({ type: 'studio', roomId: msg.roomId, on: false })
    },
    'recording-chunk': async (msg) => {
      const { id, data } = recordingChunk(msg)
      const kept = await session
        .requireAccount()
        .roomSettings.addRecordingChunk(msg.roomId, id, data)
      if (!kept) reply({ type: 'recording-full', roomId: msg.roomId, id })
    },
    'recording-end': async (msg) => {
      const { roomId } = msg
      const recording = await session
        .requireAccount()
        .roomSettings.endRecording(roomId, recordingIdOf(msg))
      const { id, path, name, size, callId, offset, source, host } = recording
      reply({
        type: 'recording-ended',
        roomId,
        id,
        path,
        name,
        size,
        callId,
        offset,
        source,
        host
      })
    },
    'recording-save': async (msg) => {
      const { roomId } = msg
      const id = recordingIdOf(msg)
      const to = filePathOf(msg)
      await session.requireAccount().roomSettings.saveRecording(roomId, id, to)
      reply({ type: 'recording-saved', roomId, id, path: to })
    },
    'recording-discard': async (msg) => {
      const { roomId } = msg
      const id = recordingIdOf(msg)
      await session.requireAccount().roomSettings.discardRecording(roomId, id)
      reply({ type: 'recording-discarded', roomId, id })
    },
    'get-recordings': async () => {
      const recordings = await session.requireAccount().roomSettings.getRecordings()
      reply({ type: 'recordings', recordings })
    },
    'get-recording-rule': recordingRule,
    'set-recording-rule': recordingRule,
    keyframe: (msg) => {
      session.requireAccount().calls.requestKeyframe(msg.roomId, msg.from, msg.track)
    },
    'call-view': (msg) => {
      session.requireAccount().calls.takeVideo(msg.roomId, {
        camera: msg.camera ?? null,
        screen: msg.screen ?? null
      })
    },
    'end-call': async (msg) => {
      await session.requireAccount().calls.endCall(msg.roomId)
    },
    hand: (msg) => {
      session.requireAccount().calls.setHand(msg.roomId, msg.up)
    },
    react: (msg) => {
      session.requireAccount().calls.react(msg.roomId, msg.emoji)
    },
    'round-start': (msg) => {
      session.requireAccount().callTools.startRound(msg.roomId, msg.secs)
    },
    'round-act': (msg) => {
      session.requireAccount().callTools.actRound(msg.roomId, msg.action)
    },
    'poll-start': (msg) => {
      session.requireAccount().callTools.startPoll(msg.roomId, msg)
    },
    'poll-vote': (msg) => {
      session.requireAccount().callTools.votePoll(msg.roomId, msg.choice)
    },
    'poll-end': (msg) => {
      session.requireAccount().callTools.endPoll(msg.roomId)
    },
    'get-polls': async (msg) => {
      const polls = await session.requireAccount().callTools.getPolls(msg.roomId, msg.callId)
      reply({ type: 'polls', roomId: msg.roomId, callId: msg.callId, polls })
    },
    'question-ask': async (msg) => {
      const id = await session.requireAccount().qa.ask(msg.roomId, msg)
      reply({ type: 'question-asked', roomId: msg.roomId, request: msg.request, id })
    },
    'question-vote': async (msg) => {
      await session.requireAccount().qa.vote(msg.roomId, msg)
    },
    'question-mark': async (msg) => {
      await session.requireAccount().qa.mark(msg.roomId, msg)
    },
    'get-questions': async (msg) => {
      const view = await session.requireAccount().qa.getQuestions(msg.roomId, msg.callId)
      reply({ type: 'questions', roomId: msg.roomId, ...view })
    },
    'deck-start': (msg) => {
      session.requireAccount().callTools.startDeck(msg.roomId, { name: msg.name, pages: msg.pages })
    },
    'deck-go': (msg) => {
      session.requireAccount().callTools.deckGo(msg.roomId, msg.page)
    },
    'deck-stop': (msg) => {
      session.requireAccount().callTools.stopDeck(msg.roomId)
    },
    'deck-want': (msg) => {
      session.requireAccount().callTools.deckWant(msg.roomId, msg.page)
    },
    'deck-send': (msg) => {
      session.requireAccount().callTools.deckSend(msg.roomId, {
        to: msg.to,
        deck: msg.deck,
        page: msg.page,
        width: msg.width,
        height: msg.height,
        data: msg.data
      })
    },
    'breakout-start': (msg) => {
      session.requireAccount().callTools.startBreakout(msg.roomId, {
        mode: msg.mode,
        n: msg.n,
        secs: msg.secs
      })
    },
    'breakout-end': (msg) => {
      session.requireAccount().callTools.endBreakout(msg.roomId)
    },
    'breakout-move': (msg) => {
      session.requireAccount().callTools.moveBreakout(msg.roomId, msg.group)
    },
    'breakout-line': (msg) => {
      session.requireAccount().callTools.breakoutLine(msg.roomId, msg.text)
    },
    'call-control': async (msg) => {
      await session.requireAccount().calls.controlCall(msg.roomId, msg.key, msg.action)
    },
    speaking: (msg) => {
      session.requireAccount().calls.setSpeaking(msg.roomId, msg.speaking)
    },
    'add-segment': async (msg) => {
      await session.requireAccount().tasks.addSegment(msg.roomId, msg)
    },
    'edit-line': async (msg) => {
      await session.requireAccount().tasks.editLine(msg.roomId, msg)
      reply({ type: 'line-edited', roomId: msg.roomId, callId: msg.callId })
    },
    'name-speaker': async (msg) => {
      await session.requireAccount().tasks.nameSpeaker(msg.roomId, msg)
      reply({ type: 'speaker-named', roomId: msg.roomId, callId: msg.callId })
    },
    'get-glossary': async (msg) => {
      const terms = await session.requireAccount().tasks.getGlossary(msg.roomId)
      reply({ type: 'glossary', roomId: msg.roomId, terms })
    },
    'set-glossary-term': async (msg) => {
      const account = session.requireAccount()
      await account.tasks.setGlossaryTerm(msg.roomId, msg)
      reply({
        type: 'glossary-set',
        roomId: msg.roomId,
        terms: await account.tasks.getGlossary(msg.roomId)
      })
    },
    'add-voices': async (msg) => {
      await session.requireAccount().tasks.addVoices(msg.roomId, msg)
      reply({ type: 'voices-added', roomId: msg.roomId, callId: msg.callId })
    },
    'add-slide': async (msg) => {
      const picture =
        typeof msg.picture === 'string' ? b4a.from(msg.picture, 'base64') : msg.picture
      await session.requireAccount().tasks.addSlide(msg.roomId, { ...msg, picture })
    },
    'get-slide-pictures': async (msg) => {
      const { roomId, callId } = msg
      const pictures = await session.requireAccount().history.getSlidePictures(roomId, callId)
      reply({ type: 'slide-pictures', roomId, callId, pictures })
    },
    'set-minutes': async (msg) => {
      await session.requireAccount().tasks.setMinutes(msg.roomId, msg)
    },
    'get-calls': async (msg) => {
      const calls = await session.requireAccount().history.getCalls(msg.roomId)
      reply({ type: 'calls', roomId: msg.roomId, calls })
    },
    'get-notes': async (msg) => {
      const notes = await session.requireAccount().history.getNotes(msg.roomId, msg.callId)
      reply({ type: 'notes', roomId: msg.roomId, ...notes })
    },
    'get-my-notes': async (msg) => {
      const kept = await session.requireAccount().tasks.getMyNotes(msg.roomId, msg.callId)
      reply({ type: 'my-notes', roomId: msg.roomId, callId: msg.callId, ...kept })
    },
    'set-my-notes': async (msg) => {
      const account = session.requireAccount()
      const kept = await account.tasks.setMyNotes(msg.roomId, msg.callId, msg.lines)
      reply({ type: 'my-notes', roomId: msg.roomId, callId: msg.callId, ...kept })
    },
    'set-my-notes-expanded': async (msg) => {
      const account = session.requireAccount()
      const kept = await account.tasks.setMyNotesExpanded(msg.roomId, msg.callId, msg.expanded)
      reply({ type: 'my-notes', roomId: msg.roomId, callId: msg.callId, ...kept })
    },
    'get-call-comments': async (msg) => {
      const comments = await session.requireAccount().comments.getComments(msg.roomId, msg.callId)
      reply({ type: 'call-comments', roomId: msg.roomId, ...comments })
    },
    'add-call-comment': async (msg) => {
      const { roomId, callId, momentMs, text } = msg
      const id = await session
        .requireAccount()
        .comments.addComment(roomId, { callId, momentMs, text })
      reply({ type: 'call-comment-added', roomId, callId, id })
    },
    'delete-call-comment': async (msg) => {
      const { roomId, callId, id } = msg
      await session.requireAccount().comments.deleteComment(roomId, callId, id)
      reply({ type: 'call-comment-deleted', roomId, callId, id })
    },
    'get-moments': async (msg) => {
      const account = session.requireAccount()
      const moments = await account.history.getMoments(msg.roomId, msg.callId, msg.minutes)
      const ask = typeof msg.ask === 'string' ? msg.ask.slice(0, 64) : null
      reply({ type: 'moments', roomId: msg.roomId, callId: msg.callId, ask, moments })
    },
    'get-insights': async (msg) => {
      const insights = await session.requireAccount().history.getInsights(msg.roomId)
      reply({ type: 'room-insights', roomId: msg.roomId, ...insights })
    }
  }
}
