const b4a = require('b4a')
const logged = require('./lib/logged')
const busy = require('./lib/busy')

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
  session.on('devices', (devices) => write({ type: 'devices', devices }))
  session.on('removed', (info = {}) => {
    write({
      type: 'device-removed',
      by: info.by ?? null,
      byLabel: info.byLabel ?? null,
      at: info.at ?? null,
      erased: !!info.erased
    })
  })
  session.on('link-status', (status) => write({ type: 'link-status', ...status }))
  session.on('device-link', (state) => write({ type: 'device-link-state', ...state }))
  session.on('watch-link', (state) => write({ type: 'watch-link-state', ...state }))
  session.on('words-send', (state) => write({ type: 'words-send-state', ...state }))
  session.on('words-offer', (state) => write({ type: 'words-offer', ...state }))
  session.on('pin-resets', (asks) => write({ type: 'pin-resets', asks }))
  session.on('pin-reset', ({ why, by }) => {
    write({ type: 'pin-reset', why })
    write({ type: 'pin-reset-status', state: 'done', why, by: by ?? null })
  })
  session.on('messages', (roomId, messages) => write({ type: 'messages', roomId, messages }))
  session.on('peers', (roomId, count) => write({ type: 'peers', roomId, count }))
  session.on('members', (roomId, members) => write({ type: 'members', roomId, members }))
  session.on('reports', (roomId, reports) => write({ type: 'reports', roomId, reports }))
  session.on('typing', (roomId, keys) => write({ type: 'typing', roomId, keys }))
  session.on('receipts', (roomId, receipts) => write({ type: 'receipts', roomId, receipts }))
  session.on('delivered', (roomId, delivered) => write({ type: 'delivered', roomId, delivered }))
  session.on('status', (status) => write({ type: 'status', ...status }))
  session.on('pins', (roomId, pins) => write({ type: 'pins', roomId, pins }))
  session.on('big-file', (roomId, messageId, status) => {
    write({ type: 'big-file', roomId, messageId, ...status })
  })
  session.on('file-progress', (roomId, messageId, status) => {
    write({ type: 'file-progress', roomId, messageId, ...status })
  })
  session.on('reactions', (roomId, reactions) => write({ type: 'reactions', roomId, reactions }))
  session.on('audio', (roomId, { from, seq, at, data }) => {
    write({ type: 'audio', roomId, from, seq, at, data: b4a.toString(data, 'base64') })
  })
  session.on('screen-audio', (roomId, { from, seq, at, data }) => {
    write({ type: 'screen-audio', roomId, from, seq, at, data: b4a.toString(data, 'base64') })
  })
  session.on('video', (roomId, { from, seq, at, key, track, data }) => {
    write({ type: 'video', roomId, from, seq, at, key, track, data: b4a.toString(data, 'base64') })
  })
  session.on('keyframe', (roomId, track) => write({ type: 'keyframe', roomId, track }))
  session.on('call', (roomId, people, callId, callMs, limit, mine = [], unlinked = 0) => {
    write({ type: 'call', roomId, people, callId, callMs, limit, mine, unlinked })
  })
  session.on('call-full', (roomId) => write({ type: 'call-full', roomId }))
  session.on('calls', (roomId, calls) => write({ type: 'calls', roomId, calls }))
  session.on('insights', (roomId, insights) => write({ type: 'insights', roomId, insights }))
  session.on('call-ended', (roomId, by) => write({ type: 'call-ended', roomId, by }))
  session.on('clip', (roomId, clipId, clip) => write({ type: 'clip', roomId, clipId, ...clip }))
  session.on('canvas-live', (roomId, live) => write({ type: 'canvas-live', roomId, ...live }))
  session.on('note-live', (roomId, live) => write({ type: 'note-live', roomId, ...live }))
  session.on('screen-ink', (roomId, { from, ink }) =>
    write({ type: 'screen-ink', roomId, from, ink })
  )
  session.on('note', (roomId, callId, blocks) => write({ type: 'note', roomId, callId, blocks }))
  session.on('reaction', (roomId, { from, emoji }) =>
    write({ type: 'reaction', roomId, from, emoji })
  )
  session.on('round', (roomId, round) => write({ type: 'round', roomId, round }))
  session.on('poll', (roomId, poll) => write({ type: 'poll', roomId, poll }))
  session.on('polls', (roomId, callId, polls) => write({ type: 'polls', roomId, callId, polls }))
  session.on('deck', (roomId, deck) => write({ type: 'deck', roomId, deck }))
  session.on('deck-want', (roomId, want) => write({ type: 'deck-want', roomId, ...want }))
  session.on('deck-page', (roomId, page) => write({ type: 'deck-page', roomId, ...page }))
  session.on('breakout', (roomId, breakout) => write({ type: 'breakout', roomId, breakout }))
  session.on('breakout-line', (roomId, { from, text }) =>
    write({ type: 'breakout-line', roomId, from, text })
  )
  session.on('call-control', (roomId, { by, action }) => {
    write({ type: 'call-control', roomId, by, action })
  })
  session.on('call-asks', (roomId, asks) => write({ type: 'call-asks', roomId, asks }))
  session.on('call-ask', (roomId, ask) => write({ type: 'call-ask', roomId, ...ask }))
  session.on('recording-rule', (roomId, rule) => write({ type: 'recording-rule', roomId, ...rule }))
  session.on('canvas', (roomId, boardId, elements, lock = null) => {
    write({ type: 'canvas', roomId, boardId, elements, lock })
  })
  session.on('meetings', (roomId, meetings) => write({ type: 'meetings', roomId, meetings }))
  session.on('agenda', (roomId, agenda) => write({ type: 'agenda', roomId, ...agenda }))
  session.on('tasks', (roomId, tasks) => write({ type: 'tasks', roomId, tasks }))
  session.on('checkins', (roomId, checkins) => write({ type: 'checkins', roomId, ...checkins }))
  session.on('decisions-changed', (roomId) => write({ type: 'decisions-changed', roomId }))
  session.on('questions-changed', (roomId) => write({ type: 'questions-changed', roomId }))
  session.on('transcript-changed', (roomId) => write({ type: 'transcript-changed', roomId }))
  session.on('glossary', (roomId, terms) => write({ type: 'glossary', roomId, terms }))
  session.on('decision-reviews', (roomId, reviews) => {
    write({ type: 'decision-reviews', roomId, reviews })
  })
  session.on('decision-written', (roomId, written) => {
    write({ type: 'decision-written', roomId, ...written })
  })
  session.on('room-polls', (roomId, polls) => write({ type: 'room-polls', roomId, polls }))
  session.on('proposals', (roomId, proposals) => write({ type: 'proposals', roomId, proposals }))
  session.on('approvals', (roomId, approvals) => write({ type: 'approvals', roomId, approvals }))
  session.on('writer-flooding', (roomId, info) => {
    const message = { type: 'writer-flooding', roomId, ...info }
    if (refusedWriters.size < 64) refusedWriters.set(roomId + ':' + info.key, message)
    write(message)
  })
  session.on('older-joiner', (roomId) => write({ type: 'older-joiner', roomId }))
  session.on('room-files-changed', (roomId) => write({ type: 'room-files-changed', roomId }))
  session.on('file-transfers', (roomId, transfers) => {
    write({ type: 'file-transfers', roomId, transfers })
  })
  busy.watch(({ count, kinds }) => write({ type: 'uploads', count, kinds }))
  session.on('room-files-progress', (roomId, progress) => {
    write({ type: 'room-files-progress', roomId, ...progress })
  })
  session.on('erased', (roomId, reason) => write({ type: 'room-erased', roomId, reason }))
  session.on('messages-changed', (roomId, messages) => {
    write({ type: 'messages-changed', roomId, messages })
  })
  session.on('contacts', (contacts) => write({ type: 'contacts', contacts }))
  session.on('contact-offers', (offers) => write({ type: 'contact-offers', offers }))
  session.on('left', (roomId) => write({ type: 'room-left', roomId }))
  session.on('existing-room', (roomId, rejoined) =>
    write({ type: 'room-existing', roomId, rejoined: rejoined === true })
  )
  session.on('extension', (message) => write(message))
}
