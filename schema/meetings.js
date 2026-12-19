module.exports = [
  // A scheduled meeting: what and when (data, as rules.meetingOf reads it), signed by
  // whoever wrote this version. The organizer is who scheduled it first; only they and the
  // room's owner change it after
  {
    name: 'meeting',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'data', type: 'json', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true },
      { name: 'organizer', type: 'buffer' } // set in apply
    ]
  },
  // What changed for one occurrence of a meeting alone (moved, cancelled, its own agenda),
  // named by the date it was scheduled on
  {
    name: 'meeting-change',
    fields: [
      { name: 'meetingId', type: 'string', required: true },
      { name: 'occurrence', type: 'string', required: true },
      { name: 'data', type: 'json', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // Someone's answer for one occurrence: 'yes' (Going), 'maybe' or 'no' (Can't)
  {
    name: 'rsvp',
    fields: [
      { name: 'meetingId', type: 'string', required: true },
      { name: 'occurrence', type: 'string', required: true },
      { name: 'answer', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // A task: an action item from a call's minutes, or one someone added; anyone in the
  // room edits it, the newest change wins, a removed one stays as a tombstone
  {
    name: 'task',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'title', type: 'string', required: true },
      { name: 'owner', type: 'string', required: true }, // an identity key, or a name as said
      { name: 'due', type: 'string', required: true }, // as said ("Friday"), or ''
      { name: 'dueAt', type: 'uint', required: true }, // that day's end, when it's clear; 0 if not
      { name: 'done', type: 'bool', required: true },
      { name: 'deleted', type: 'bool', required: true },
      { name: 'callId', type: 'string', required: true }, // the call it came from, or ''
      { name: 'meetingId', type: 'string', required: true }, // the scheduled meeting, or ''
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true },
      // Ms into the call when it was marked with the Task button; absent on other tasks
      // (useDefault false: an absent one reads as undefined, not as the moment 0)
      { name: 'momentMs', type: 'uint', useDefault: false }
    ]
  },
  // One person's daily check-in for one occurrence of a scheduled meeting, the newest
  // change of each person winning. New structs go last, like the collections
  {
    name: 'checkin',
    fields: [
      { name: 'meetingId', type: 'string', required: true },
      { name: 'occurrence', type: 'string', required: true },
      { name: 'yesterday', type: 'string', required: true },
      { name: 'today', type: 'string', required: true },
      { name: 'blockers', type: 'string', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // A decision marked in a call, at a moment of its clock (ms since the call began). It
  // belongs to the call, which is how it belongs to its meeting. Only its author edits it
  // (the text) or withdraws it (`deleted`, with no text left), and the moment never changes
  {
    name: 'decision',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'callId', type: 'string', required: true },
      { name: 'text', type: 'string', required: true },
      { name: 'momentMs', type: 'uint', required: true },
      { name: 'deleted', type: 'bool', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // A vote on a ballot (ballots.js, wired by votes.js): a room's poll ('poll/' and the poll
  // message's id) or a find-a-time proposal ('time/' and its id). `choices` is the whole choice: option
  // indexes (a poll) or one answer per slot (a proposal: 0 no, 1 if needed, 2 yes), none to take a
  // vote back. `n` is the voter's own count of their votes on that ballot, so their newest is the
  // highest and a copy of an older one written again changes nothing; `at` is when the voter's clock
  // says, shown and never compared. Votes are open and named: signed by the voter, read by every
  // member. An app before 1.0.21 can't decode the route and skips it
  {
    name: 'vote',
    fields: [
      { name: 'ballot', type: 'string', required: true },
      { name: 'choices', type: 'uint', array: true },
      { name: 'n', type: 'uint', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // A ballot closed by a poll's author, the room's owner or an admin, or a proposal called off
  // by its organizer, the owner or an admin. `counted` lists exactly the votes it counts: [[voter's
  // identity as hex, n], ...] by voter, each the newest vote of theirs the closer's device had, so
  // every device counts the same votes whatever order the records come in, as soon as it applies.
  // The first close that counts is the ballot's end; a poll's close time is only a reminder to whoever
  // may close it
  {
    name: 'ballot-close',
    fields: [
      { name: 'ballot', type: 'string', required: true },
      { name: 'counted', type: 'json', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // Find a time, 2 to 8 times proposed for a meeting (data, as votes.proposalOf reads it: a
  // meeting's title, description, time zone, length, repeat and agenda, and `slots`, each a date and
  // a time in that zone), signed by its organizer. The first copy of an id is the proposal, which
  // never changes
  {
    name: 'proposal',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'data', type: 'json', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // The time a proposal's organizer picked (`slot`, its index), written right after the
  // meeting it makes (a set-meeting with the proposal's id): it closes the proposal, and `counted` is
  // the answers it closes with, as a ballot-close's
  {
    name: 'pick',
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'slot', type: 'uint', required: true },
      { name: 'counted', type: 'json', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  },
  // A member approves a call's shared minutes: `digest` is the hash of the minutes record it
  // approves (votes.minutesDigest: the call, who wrote them, the model and the text), so an approval
  // says which words, and counts only while those are the call's minutes
  {
    name: 'approval',
    fields: [
      { name: 'callId', type: 'string', required: true },
      { name: 'digest', type: 'buffer', required: true },
      { name: 'at', type: 'uint', required: true },
      { name: 'key', type: 'buffer', required: true },
      { name: 'proof', type: 'buffer', required: true }
    ]
  }
]
