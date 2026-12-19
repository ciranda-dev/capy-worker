const Hyperschema = require('hyperschema')
const HyperdbBuilder = require('hyperdb/builder')
const Hyperdispatch = require('hyperdispatch')

const SCHEMA_DIR = './spec/schema'
const DB_DIR = './spec/db'
const DISPATCH_DIR = './spec/dispatch'

const hyperSchema = Hyperschema.from(SCHEMA_DIR)
const schema = hyperSchema.namespace('capy')
for (const type of [
  ...require('./schema/rooms'),
  ...require('./schema/messages'),
  ...require('./schema/devices'),
  ...require('./schema/calls'),
  ...require('./schema/meetings')
]) {
  schema.register(type)
}
Hyperschema.toDisk(hyperSchema)

const hyperdb = HyperdbBuilder.from(SCHEMA_DIR, DB_DIR)
const db = hyperdb.namespace('capy')
for (const collection of require('./schema/collections')) db.collections.register(collection)
HyperdbBuilder.toDisk(hyperdb)

const hyperdispatch = Hyperdispatch.from(SCHEMA_DIR, DISPATCH_DIR, { offset: 0 })
const dispatch = hyperdispatch.namespace('capy')
dispatch.register({ name: 'add-writer', requestType: '@capy/writer' })
dispatch.register({ name: 'add-invite', requestType: '@capy/invite' })
dispatch.register({ name: 'add-message', requestType: '@capy/message' })
dispatch.register({ name: 'add-room', requestType: '@capy/room' })
dispatch.register({ name: 'set-profile', requestType: '@capy/profile' })
dispatch.register({ name: 'set-receipt', requestType: '@capy/receipt' })
dispatch.register({ name: 'set-pin', requestType: '@capy/pin' })
dispatch.register({ name: 'set-owner', requestType: '@capy/owner' })
dispatch.register({ name: 'add-video', requestType: '@capy/video' })
dispatch.register({ name: 'add-segment', requestType: '@capy/segment' })
dispatch.register({ name: 'set-attendance', requestType: '@capy/attendance' })
dispatch.register({ name: 'set-minutes', requestType: '@capy/minutes' })
dispatch.register({ name: 'set-canvas', requestType: '@capy/canvas-element' })
dispatch.register({ name: 'set-meeting', requestType: '@capy/meeting' })
dispatch.register({ name: 'set-occurrence', requestType: '@capy/meeting-change' })
dispatch.register({ name: 'set-rsvp', requestType: '@capy/rsvp' })
dispatch.register({ name: 'set-call-meeting', requestType: '@capy/call-meeting' })
dispatch.register({ name: 'set-call-agenda', requestType: '@capy/call-agenda' })
dispatch.register({ name: 'set-task', requestType: '@capy/task' })
dispatch.register({ name: 'set-settings', requestType: '@capy/settings' })
dispatch.register({ name: 'add-member', requestType: '@capy/member' })
dispatch.register({ name: 'erase-room', requestType: '@capy/erase' })
dispatch.register({ name: 'set-reaction', requestType: '@capy/reaction' })
dispatch.register({ name: 'set-contact', requestType: '@capy/contact' })
dispatch.register({ name: 'set-ban', requestType: '@capy/ban' })
dispatch.register({ name: 'delete-message', requestType: '@capy/deletion' })
dispatch.register({ name: 'set-device', requestType: '@capy/device' })
dispatch.register({ name: 'remove-device', requestType: '@capy/removal' })
dispatch.register({ name: 'claim-writer', requestType: '@capy/claim' })
dispatch.register({ name: 'set-role', requestType: '@capy/role' })
dispatch.register({ name: 'set-prekey', requestType: '@capy/prekey' })
dispatch.register({ name: 'set-mute', requestType: '@capy/mute' })
dispatch.register({ name: 'leave-room', requestType: '@capy/departure' })
dispatch.register({ name: 'forget-room', requestType: '@capy/forgotten-room' }) // the account's
dispatch.register({ name: 'rename-room', requestType: '@capy/rename' })
// Who has a room's messages. New operations go last: the ids are their place in this
// list, and one in the middle would take an id another one already has
dispatch.register({ name: 'set-delivered', requestType: '@capy/delivered' })
// The status this identity picked
dispatch.register({ name: 'set-status', requestType: '@capy/status' })
// A batch of someone's talking times in a call
dispatch.register({ name: 'add-talk', requestType: '@capy/talk' })
// Someone's daily check-in for an occurrence of a meeting
dispatch.register({ name: 'set-checkin', requestType: '@capy/checkin' })
// A decision marked in a call, edited or withdrawn by its author
dispatch.register({ name: 'set-decision', requestType: '@capy/decision' })
// A block of a call's shared notes
dispatch.register({ name: 'set-note', requestType: '@capy/note' })
// The result of a poll, a planning poker round or a fist of five in a call
dispatch.register({ name: 'set-poll', requestType: '@capy/poll' })
// A board saved to the room's library, renamed or removed by its author
dispatch.register({ name: 'set-board', requestType: '@capy/saved-board' })
// The recap of a call that ended
dispatch.register({ name: 'set-recap', requestType: '@capy/recap' })
// The room's picture, set, changed or taken off by its owner or an admin
dispatch.register({ name: 'set-room-photo', requestType: '@capy/room-photo' })
// A message's link preview removed for everyone, by whoever may delete the message
dispatch.register({ name: 'hide-preview', requestType: '@capy/deletion' })
// A change to a room's Files
dispatch.register({ name: 'set-room-file', requestType: '@capy/room-file' })
// What a device of the account is, a device's lineage revoked, and a PIN reset
// asked and approved. An app before 1.0.12 can't decode them and skips them
dispatch.register({ name: 'set-device-key', requestType: '@capy/device-key' })
dispatch.register({ name: 'revoke-device', requestType: '@capy/revocation' })
dispatch.register({ name: 'ask-pin-reset', requestType: '@capy/pin-reset' })
dispatch.register({ name: 'approve-pin-reset', requestType: '@capy/pin-reset' })
// A call's board locked or unlocked; an app before 1.0.12 skips it
dispatch.register({ name: 'lock-canvas', requestType: '@capy/canvas-lock' })
// A device of the account renamed (or its name taken off); an app before 1.0.12 skips it
dispatch.register({ name: 'set-device-name', requestType: '@capy/device-name' })
// Every message of someone muted deleted, with the mute; an app before 1.0.12 skips it
dispatch.register({ name: 'purge-member', requestType: '@capy/purge' })
// A report to the room's owner and admins, sealed to their devices; an app
// before it skips it
dispatch.register({ name: 'add-report', requestType: '@capy/report' })
// Ask to join turned on or off for the room's calls, by its owner or an admin; an app
// before 1.0.20 skips it
dispatch.register({ name: 'set-ask-to-join', requestType: '@capy/ask-to-join' })
// A vote on a room's poll or a find-a-time proposal, a ballot closed, a proposal, the time
// its organizer picked, and a call's minutes approved; an app before 1.0.21 skips them
dispatch.register({ name: 'set-vote', requestType: '@capy/vote' })
dispatch.register({ name: 'close-ballot', requestType: '@capy/ballot-close' })
dispatch.register({ name: 'set-proposal', requestType: '@capy/proposal' })
dispatch.register({ name: 'pick-time', requestType: '@capy/pick' })
dispatch.register({ name: 'approve-minutes', requestType: '@capy/approval' })
// A message edited by its author; an app before 1.0.21 skips it and shows the first text
dispatch.register({ name: 'edit-message', requestType: '@capy/edit' })
// Who may record the room's calls, by its owner or an admin; an app before 1.0.23 skips it
dispatch.register({ name: 'set-recording-rule', requestType: '@capy/recording-rule' })
dispatch.register({ name: 'add-extension-record', requestType: '@capy/extension-record' })
Hyperdispatch.toDisk(hyperdispatch)
