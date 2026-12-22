module.exports = function meetingsMessages({ session, log, reply }) {
  return {
    'schedule-meeting': async (msg) => {
      const { roomId, ref } = msg
      const meetingId = await session.requireAccount().meetings.scheduleMeeting(roomId, msg.meeting)
      reply({ type: 'meeting-scheduled', roomId, ref, meetingId })
    },
    'edit-meeting': async (msg) => {
      await session.requireAccount().meetings.editMeeting(msg.roomId, msg.meetingId, msg.meeting)
    },
    'edit-occurrence': async (msg) => {
      const { roomId, meetingId, occurrence, change } = msg
      await session.requireAccount().meetings.editOccurrence(roomId, meetingId, occurrence, change)
    },
    'cancel-meeting': async (msg) => {
      const { roomId, meetingId, occurrence = null } = msg
      await session.requireAccount().meetings.cancelMeeting(roomId, meetingId, occurrence)
    },
    rsvp: async (msg) => {
      const { roomId, meetingId, occurrence, answer } = msg
      await session.requireAccount().meetings.rsvp(roomId, meetingId, occurrence, answer)
    },
    'get-meetings': async (msg) => {
      const meetings = await session.requireAccount().meetings.getMeetings(msg.roomId)
      reply({ type: 'meetings', roomId: msg.roomId, meetings })
    },
    'get-upcoming': async (msg) => {
      const { from, to, ref } = msg
      const items = await session.requireAccount().meetings.getUpcoming({ from, to })
      reply({ type: 'upcoming', from, to, ref, items })
    },
    'add-room-poll': async (msg) => {
      const messageId = await session.requireAccount().ballots.addRoomPoll(msg.roomId, msg.poll)
      reply({ type: 'room-poll-added', roomId: msg.roomId, ref: msg.ref, messageId })
    },
    'vote-room-poll': async (msg) => {
      await session.requireAccount().ballots.voteRoomPoll(msg.roomId, msg.messageId, msg.choices)
    },
    'close-room-poll': async (msg) => {
      await session.requireAccount().ballots.closeRoomPoll(msg.roomId, msg.messageId)
    },
    'get-room-polls': async (msg) => {
      const polls = await session.requireAccount().ballots.getRoomPolls(msg.roomId)
      reply({ type: 'room-polls', roomId: msg.roomId, polls })
    },
    'propose-times': async (msg) => {
      const proposalId = await session
        .requireAccount()
        .ballots.proposeTimes(msg.roomId, msg.proposal)
      reply({ type: 'times-proposed', roomId: msg.roomId, ref: msg.ref, proposalId })
    },
    'answer-times': async (msg) => {
      await session.requireAccount().ballots.answerTimes(msg.roomId, msg.proposalId, msg.answers)
    },
    'answer-from-calendar': async (msg) => {
      const { roomId, proposalId, ref } = msg
      const answers = await session
        .requireAccount()
        .ballots.answerFromCalendar(roomId, proposalId, session.calendars())
      reply({ type: 'calendar-answered', roomId, ref, proposalId, answers })
    },
    'get-calendars': async () => {
      reply({ type: 'calendars', ...(await session.calendars().list()) })
    },
    'import-calendar': async (msg) => {
      const calendar = await session.calendars().add(msg.file, msg.tz)
      session.checkCalendar()
      reply({ type: 'calendar-imported', ref: msg.ref, calendar })
      reply({ type: 'calendars', ...(await session.calendars().list()) })
    },
    'remove-calendar': async (msg) => {
      await session.calendars().remove(msg.id)
      session.checkCalendar()
      reply({ type: 'calendars', ...(await session.calendars().list()) })
    },
    'pick-time': async (msg) => {
      const { roomId, proposalId, slot, ref } = msg
      const meetingId = await session.requireAccount().ballots.pickTime(roomId, proposalId, slot)
      reply({ type: 'time-picked', roomId, ref, proposalId, meetingId })
    },
    'cancel-proposal': async (msg) => {
      await session.requireAccount().ballots.cancelProposal(msg.roomId, msg.proposalId)
    },
    'get-proposals': async (msg) => {
      const proposals = await session.requireAccount().ballots.getProposals(msg.roomId)
      reply({ type: 'proposals', roomId: msg.roomId, proposals })
    },
    'approve-minutes': async (msg) => {
      await session.requireAccount().ballots.approveMinutes(msg.roomId, msg.callId, msg.digest)
    },
    'get-approvals': async (msg) => {
      const approvals = await session.requireAccount().ballots.getApprovals(msg.roomId)
      reply({ type: 'approvals', roomId: msg.roomId, approvals })
    },
    'get-ics': async (msg) => {
      const { roomId, meetingId, occurrence = null } = msg
      const ics = await session.requireAccount().meetings.getIcs(roomId, meetingId, occurrence)
      reply({ type: 'ics', roomId, meetingId, occurrence, ics })
    },
    'get-agenda': async (msg) => {
      const agenda = await session.requireAccount().meetings.getAgenda(msg.roomId, msg.callId)
      reply({ type: 'agenda', roomId: msg.roomId, ...agenda })
    },
    'set-agenda': async (msg) => {
      await session.requireAccount().meetings.setAgenda(msg.roomId, msg)
    },
    'move-on': (msg) => {
      session.requireAccount().calls.moveOn(msg.roomId, msg.vote ?? null)
    },
    'get-last-time': async (msg) => {
      const { roomId, meetingId, occurrence } = msg
      const found = await session
        .requireAccount()
        .history.getLastTime(roomId, { meetingId, occurrence })
      reply({ type: 'last-time', roomId, ...found })
    },
    'set-checkin': async (msg) => {
      const { roomId, meetingId, occurrence, yesterday, today, blockers } = msg
      const fields = { meetingId, occurrence, yesterday, today, blockers }
      await session.requireAccount().checkins.setCheckin(roomId, fields)
      reply({ type: 'checkin-set', roomId, meetingId, occurrence })
    },
    'get-checkins': async (msg) => {
      const checkins = await session.requireAccount().checkins.getCheckins(msg.roomId)
      reply({ type: 'checkins', roomId: msg.roomId, ...checkins })
    },
    'make-blocker-task': async (msg) => {
      const { roomId, meetingId, occurrence, key, text } = msg
      const fields = { meetingId, occurrence, key, text }
      const id = await session.requireAccount().checkins.makeBlockerTask(roomId, fields)
      reply({ type: 'task-set', roomId, id, request: msg.request })
    },
    'get-prepare': async (msg) => {
      const { roomId, meetingId, occurrence } = msg
      const prepare = await session
        .requireAccount()
        .checkins.getPrepare(roomId, meetingId, occurrence)
      reply({ type: 'prepare', roomId, ...prepare })
    },
    'get-checkin-source': async (msg) => {
      const { roomId, meetingId, occurrence } = msg
      const source = await session
        .requireAccount()
        .checkins.getCheckinSource(roomId, meetingId, occurrence)
      reply({ type: 'checkin-source', roomId, ...source })
    },
    'get-week-checkins': async (msg) => {
      const { roomId, meetingId, occurrence } = msg
      const week = await session
        .requireAccount()
        .checkins.getWeekCheckins(roomId, meetingId, occurrence)
      reply({ type: 'week-checkins', roomId, ...week })
    },
    'set-task': async (msg) => {
      const id = await session.requireAccount().tasks.setTask(msg.roomId, msg.task)
      reply({ type: 'task-set', roomId: msg.roomId, id, request: msg.request })
    },
    'get-tasks': async (msg) => {
      const tasks = await session
        .requireAccount()
        .tasks.getTasks(msg.roomId, { open: msg.open === true })
      reply({ type: 'tasks', roomId: msg.roomId, tasks, open: msg.open === true })
    },
    'mark-decision': async (msg) => {
      const marked = await session.requireAccount().tasks.markDecision(msg.roomId, msg)
      reply({ type: 'decision-marked', roomId: msg.roomId, request: msg.request, ...marked })
    },
    'mark-task': async (msg) => {
      const id = await session.requireAccount().tasks.markTask(msg.roomId, msg)
      reply({ type: 'task-marked', roomId: msg.roomId, request: msg.request, id })
    },
    'get-decisions': async (msg) => {
      const log = await session.requireAccount().tasks.getDecisions(msg.roomId)
      reply({ type: 'decisions', roomId: msg.roomId, ...log })
    },
    'edit-decision': async (msg) => {
      await session.requireAccount().tasks.editDecision(msg.roomId, msg)
    },
    'withdraw-decision': async (msg) => {
      await session.requireAccount().tasks.editDecision(msg.roomId, msg, { withdraw: true })
    },
    'get-commitments': async () => {
      reply({ type: 'commitments', ...(await session.requireAccount().tasks.getCommitments()) })
    },
    'review-decision': async (msg) => {
      await session.requireAccount().tasks.reviewDecision(msg.roomId, msg)
    },
    'dissent-decision': async (msg) => {
      await session.requireAccount().tasks.dissentDecision(msg.roomId, msg)
    },
    'add-found-decision': async (msg) => {
      const added = await session.requireAccount().tasks.addFoundDecision(msg.roomId, msg)
      reply({
        type: 'found-added',
        kind: 'decision',
        roomId: msg.roomId,
        request: msg.request,
        ...added
      })
    },
    'add-found-task': async (msg) => {
      const added = await session.requireAccount().tasks.addFoundTask(msg.roomId, msg)
      reply({
        type: 'found-added',
        kind: 'task',
        roomId: msg.roomId,
        request: msg.request,
        ...added
      })
    },
    'keep-question': async (msg) => {
      const id = await session.requireAccount().tasks.keepQuestion(msg.roomId, msg)
      reply({ type: 'found-added', kind: 'kept', roomId: msg.roomId, request: msg.request, id })
    }
  }
}
