const b4a = require('b4a')
const logged = require('./lib/logged')
const busy = require('./lib/busy')

// What the session says goes to the window as it happens; what the window asks is lib/ipc.js
module.exports = function forwardEvents(
  session,
  { write, identityMessage, pushRooms, sayBlobServer, refusedWriters }
) {
  session.on('identity', (me) => {
    write(identityMessage(me))
    if (!me) return
    sayBlobServer()
    pushRooms().catch(logged('rooms after sign in'))
  })
  session.on('update', () => pushRooms().catch(logged('rooms after an update')))
  // Your devices: the list changed, or another one removed this device (it logged out)
  session.on('devices', (devices) => write({ type: 'devices', devices }))
  // Who removed it (its label, and as { platform, code, nickname }) and when; it erased
  // what it kept of the account (lib/session.js)
  session.on('removed', (info = {}) => {
    write({
      type: 'device-removed',
      by: info.by ?? null,
      byLabel: info.byLabel ?? null,
      at: info.at ?? null,
      erased: !!info.erased
    })
  })
  // A new device using a link, and the link this words device shows, as they go
  session.on('link-status', (status) => write({ type: 'link-status', ...status }))
  session.on('device-link', (state) => write({ type: 'device-link-state', ...state }))
  // The Apple Watch this words device links, as it goes (lib/watchlink.js)
  session.on('watch-link', (state) => write({ type: 'watch-link-state', ...state }))
  // Your other devices' PIN resets waiting here, and this device's PIN, which may go: main
  // alone reads { type: 'pin-reset' } (electron/lockstate.js, never the window); the window hears
  // the reset went through (pin-reset-status) once main did it
  session.on('pin-resets', (asks) => write({ type: 'pin-resets', asks }))
  session.on('pin-reset', ({ why, by }) => {
    write({ type: 'pin-reset', why })
    write({ type: 'pin-reset-status', state: 'done', why, by: by ?? null })
  })
  session.on('messages', (roomId, messages) => write({ type: 'messages', roomId, messages }))
  session.on('peers', (roomId, count) => write({ type: 'peers', roomId, count }))
  session.on('members', (roomId, members) => write({ type: 'members', roomId, members }))
  // The reports the room's owner and admins read here, for them alone
  session.on('reports', (roomId, reports) => write({ type: 'reports', roomId, reports }))
  session.on('typing', (roomId, keys) => write({ type: 'typing', roomId, keys }))
  session.on('receipts', (roomId, receipts) => write({ type: 'receipts', roomId, receipts }))
  // Who has the room's messages, said without anyone reading them
  session.on('delivered', (roomId, delivered) => write({ type: 'delivered', roomId, delivered }))
  // Your status: the one you picked, and what this device says now
  session.on('status', (status) => write({ type: 'status', ...status }))
  session.on('pins', (roomId, pins) => write({ type: 'pins', roomId, pins }))
  // A big file coming in: how far along it is
  session.on('big-file', (roomId, messageId, status) => {
    write({ type: 'big-file', roomId, messageId, ...status })
  })
  // A chat message's files coming in: how far along they are
  session.on('file-progress', (roomId, messageId, status) => {
    write({ type: 'file-progress', roomId, messageId, ...status })
  })
  session.on('reactions', (roomId, reactions) => write({ type: 'reactions', roomId, reactions }))
  // Live audio frames, base64 so they ride the pipe as JSON like everything else
  session.on('audio', (roomId, { from, seq, at, data }) => {
    write({ type: 'audio', roomId, from, seq, at, data: b4a.toString(data, 'base64') })
  })
  // Live video frames, whole again, the same way, camera or shared screen; and asks
  // for a keyframe of yours
  session.on('video', (roomId, { from, seq, at, key, track, data }) => {
    write({ type: 'video', roomId, from, seq, at, key, track, data: b4a.toString(data, 'base64') })
  })
  session.on('keyframe', (roomId, track) => write({ type: 'keyframe', roomId, track }))
  // Who is in each room's call, its id and how long ago it began (4), and the live insights of
  // the one you're in
  // and your other devices in it, which are you, and how many in it have no link
  // to this device
  session.on('call', (roomId, people, callId, callMs, limit, mine = [], unlinked = 0) => {
    write({ type: 'call', roomId, people, callId, callMs, limit, mine, unlinked })
  })
  // The call filled up just before you joined it, and you left it
  session.on('call-full', (roomId) => write({ type: 'call-full', roomId }))
  // The room's past calls and their notes (4)
  session.on('calls', (roomId, calls) => write({ type: 'calls', roomId, calls }))
  session.on('insights', (roomId, insights) => write({ type: 'insights', roomId, insights }))
  session.on('call-ended', (roomId, by) => write({ type: 'call-ended', roomId, by }))
  // A video message being watched grew: its pieces' links, in order
  session.on('clip', (roomId, clipId, clip) => write({ type: 'clip', roomId, clipId, ...clip }))
  // The call's canvas: live edits and cursors, and a watched board that changed
  session.on('canvas-live', (roomId, live) => write({ type: 'canvas-live', roomId, ...live }))
  // The call's shared notes: where someone is typing, and the blocks kept in the room
  session.on('note-live', (roomId, live) => write({ type: 'note-live', roomId, ...live }))
  session.on('note', (roomId, callId, blocks) => write({ type: 'note', roomId, callId, blocks }))
  // In the call: someone's reaction, and the room owner's control of you
  session.on('reaction', (roomId, { from, emoji }) =>
    write({ type: 'reaction', roomId, from, emoji })
  )
  // The call's round: its state, or null once there is none
  session.on('round', (roomId, round) => write({ type: 'round', roomId, round }))
  // The call's poll: its state, or null; and the results the room keeps of the call's polls
  session.on('poll', (roomId, poll) => write({ type: 'poll', roomId, poll }))
  session.on('polls', (roomId, callId, polls) => write({ type: 'polls', roomId, callId, polls }))
  // Presenting a PDF: its state (null once there is none), a page somebody wants of ours
  // and the image of a page we asked for
  session.on('deck', (roomId, deck) => write({ type: 'deck', roomId, deck }))
  session.on('deck-want', (roomId, want) => write({ type: 'deck-want', roomId, ...want }))
  session.on('deck-page', (roomId, page) => write({ type: 'deck-page', roomId, ...page }))
  // Breakout rooms: the break's state (null once there is none), and a line to every group
  session.on('breakout', (roomId, breakout) => write({ type: 'breakout', roomId, breakout }))
  session.on('breakout-line', (roomId, { from, text }) =>
    write({ type: 'breakout-line', roomId, from, text })
  )
  session.on('call-control', (roomId, { by, action }) => {
    write({ type: 'call-control', roomId, by, action })
  })
  // Ask to join: who asks to join the room's call, to its owner and admins, and where this
  // device's own ask stands ({ asking, heard, answer, call })
  session.on('call-asks', (roomId, asks) => write({ type: 'call-asks', roomId, asks }))
  session.on('call-ask', (roomId, ask) => write({ type: 'call-ask', roomId, ...ask }))
  session.on('recording-rule', (roomId, rule) => write({ type: 'recording-rule', roomId, ...rule }))
  session.on('canvas', (roomId, boardId, elements, lock = null) => {
    write({ type: 'canvas', roomId, boardId, elements, lock })
  })
  // Scheduled meetings: a room's meetings changed, and the agenda of the call you're in
  session.on('meetings', (roomId, meetings) => write({ type: 'meetings', roomId, meetings }))
  session.on('agenda', (roomId, agenda) => write({ type: 'agenda', roomId, ...agenda }))
  // The room's tasks changed
  session.on('tasks', (roomId, tasks) => write({ type: 'tasks', roomId, tasks }))
  session.on('checkins', (roomId, checkins) => write({ type: 'checkins', roomId, ...checkins }))
  // ...and its decisions: the log asks for them again
  session.on('decisions-changed', (roomId) => write({ type: 'decisions-changed', roomId }))
  // A room's polls (by message id), its find-a-time proposals, and who approved its calls'
  // minutes (by call id), each when it changed
  session.on('room-polls', (roomId, polls) => write({ type: 'room-polls', roomId, polls }))
  session.on('proposals', (roomId, proposals) => write({ type: 'proposals', roomId, proposals }))
  session.on('approvals', (roomId, approvals) => write({ type: 'approvals', roomId, approvals }))
  session.on('writer-flooding', (roomId, info) => {
    const message = { type: 'writer-flooding', roomId, ...info }
    if (refusedWriters.size < 64) refusedWriters.set(roomId + ':' + info.key, message)
    write(message)
  })
  // A secure room of more than 8 refused someone whose app is older: the owner is told why
  session.on('older-joiner', (roomId) => write({ type: 'older-joiner', roomId }))
  // ...and its Files: the panel asks for the tree again; downloads and uploads as they go
  session.on('room-files-changed', (roomId) => write({ type: 'room-files-changed', roomId }))
  session.on('file-transfers', (roomId, transfers) => {
    write({ type: 'file-transfers', roomId, transfers })
  })
  // Files and recordings being written into the stores; main's restart by itself waits
  busy.watch(({ count, kinds }) => write({ type: 'uploads', count, kinds }))
  session.on('room-files-progress', (roomId, progress) => {
    write({ type: 'room-files-progress', roomId, ...progress })
  })
  // A secure room is gone from this device, keys and all
  session.on('erased', (roomId, reason) => write({ type: 'room-erased', roomId, reason }))
  session.on('messages-changed', (roomId, messages) => {
    write({ type: 'messages-changed', roomId, messages })
  })
  session.on('contacts', (contacts) => write({ type: 'contacts', contacts }))
  // A room you left is gone from this device, left here or on another device of yours
  session.on('left', (roomId) => write({ type: 'room-left', roomId }))
  // An invite of a room you're in: that room opens instead
  session.on('existing-room', (roomId, rejoined) =>
    write({ type: 'room-existing', roomId, rejoined: rejoined === true })
  )
}
