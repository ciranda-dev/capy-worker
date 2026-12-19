const { audioFrame, videoFrame, recordingIdOf, recordingChunk } = require('./rules')
const { filePathOf } = require('./files')

module.exports = function callsMessages({ session, reply }) {
  // The signed-in identity's own pictures (lib/backgrounds.js), or `fallback` when nobody
  // is signed in or the disk refuses: the window always gets its answer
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
    // AskToJoin, the window holds Ask to join (it asks first while the room's switch is on)
    'join-call': (msg) => {
      session
        .requireAccount()
        .calls.joinCall(msg.roomId, msg.meeting ?? null, msg.askToJoin === true)
    },
    // Ask to join: the room's switch (its owner or an admin), asking to join its call and
    // withdrawing the ask, and letting people in, or not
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
    // What the window's AI client has waiting or running, for the call's diagnostics
    'call-load': (msg) => {
      session.requireAccount().callState.setCallLoad({ asr: msg.asr, llm: msg.llm, nmt: msg.nmt })
    },
    // The window's own video that second, for the call's diagnostics.
    // and its background effect's measured ms a frame, level and dropped frames
    'call-frames': (msg) => {
      session.requireAccount().callState.setCallFrames({
        camera: msg.camera,
        screen: msg.screen,
        backdrop: msg.backdrop,
        hidden: msg.hidden,
        minimized: msg.minimized
      })
    },
    // (7B): a "Catch me up" card's first token, as the AI worker measured it, for the
    // call's diagnostics
    'call-ai': (msg) => {
      session.requireAccount().callState.setCallAi({ catchUp: msg.catchUp })
    },
    // Your own pictures for the background in calls (lib/backgrounds.js), on this
    // device only; every ask is answered, so the window never waits on one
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
    // Recording the call you're in, to this device's disk; who may, by the room's rule
    'recording-start': async (msg) => {
      const { roomId } = msg
      const { id, path, offset } = await session
        .requireAccount()
        .roomSettings.startRecording(roomId, msg.name)
      reply({ type: 'recording-started', roomId, id, path, offset })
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
      const { id, path, name, size, callId, offset } = recording
      reply({ type: 'recording-ended', roomId, id, path, name, size, callId, offset })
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
    // Whose video the window's stage shows, the only video it takes
    'call-view': (msg) => {
      session.requireAccount().calls.takeVideo(msg.roomId, {
        camera: msg.camera ?? null,
        screen: msg.screen ?? null
      })
    },
    'end-call': async (msg) => {
      await session.requireAccount().calls.endCall(msg.roomId)
    },
    // In the call: your hand, a reaction, the room owner's control of someone
    hand: (msg) => {
      session.requireAccount().calls.setHand(msg.roomId, msg.up)
    },
    react: (msg) => {
      session.requireAccount().calls.react(msg.roomId, msg.emoji)
    },
    // The call's round: start it with a time each, and anyone moves it along
    'round-start': (msg) => {
      session.requireAccount().callTools.startRound(msg.roomId, msg.secs)
    },
    'round-act': (msg) => {
      session.requireAccount().callTools.actRound(msg.roomId, msg.action)
    },
    // The call's polls: start one, vote, and anyone closes it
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
    // Presenting a PDF: the window renders the pages, the worker carries them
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
    // Breakout rooms: anyone splits the call, ends the break, moves, or sends a line
    // to every group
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
    // Notes of calls (4): what each person said, the minutes, and reading them back
    'add-segment': async (msg) => {
      await session.requireAccount().tasks.addSegment(msg.roomId, msg)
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
    'get-moments': async (msg) => {
      const account = session.requireAccount()
      const moments = await account.history.getMoments(msg.roomId, msg.callId, msg.minutes)
      const ask = typeof msg.ask === 'string' ? msg.ask.slice(0, 64) : null // which asking
      reply({ type: 'moments', roomId: msg.roomId, callId: msg.callId, ask, moments })
    },
    // A room's meetings, and a repeating one over time
    'get-insights': async (msg) => {
      const insights = await session.requireAccount().history.getInsights(msg.roomId)
      reply({ type: 'room-insights', roomId: msg.roomId, ...insights })
    }
  }
}
