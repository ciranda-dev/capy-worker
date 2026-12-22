const b4a = require('b4a')
const { TEXT } = require('./limits')
const { isCallId } = require('./rules')
const { isKeyHex } = require('./trust')
const { clock } = require('./ask')

const CALLS_SHOWN = 100
const LINES_SHOWN = 2000
const HITS_SHOWN = 50
const NOT_SHARED =
  'That room is not shared with AI tools on this computer, or is still opening: use an id from list_rooms'

const room = { type: 'string', description: 'The room, an id from list_rooms.' }
const input = (properties, required = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false
})

const TOOLS = [
  {
    name: 'list_rooms',
    title: 'List rooms',
    description:
      'The rooms the owner shared with AI tools on this computer: { rooms: [{ roomId, name }] }.',
    inputSchema: input({})
  },
  {
    name: 'search',
    title: 'Search',
    description:
      'Finds the first 8 words of the query, all of them, in any case and accent, in the messages, call ' +
      'transcripts, minutes, decisions and slides of the shared rooms: { results: [{ roomId, room, kind, at, ' +
      'text, messageId | callId, from, moment, page }], more }, the newest 50, each room giving its call ' +
      'notes before its messages. kind is message, transcript, minutes, decision or slide; from is who said ' +
      'or showed it and moment the time into the call, both missing on minutes; page is the page of the PDF ' +
      'a slide is, 0 for a shared screen; text is a snippet around the match.',
    inputSchema: input(
      {
        query: { type: 'string', description: 'The words to find.' },
        roomId: { type: 'string', description: 'Only this room. Empty: every shared room.' }
      },
      ['query']
    )
  },
  {
    name: 'list_calls',
    title: 'List calls',
    description:
      "A room's newest 100 calls, newest first: { calls: [{ callId, title, startedAt, endedAt, people }] }. " +
      'endedAt is null while the call goes on.',
    inputSchema: input({ roomId: room }, ['roomId'])
  },
  {
    name: 'get_call_notes',
    title: 'Call notes',
    description:
      "One call's notes: its people, minutes (by Capy's on-device AI, with approvedBy; null before any), the " +
      'decisions and tasks marked in it, and its transcript (the first 2,000 lines; transcriptCut says there ' +
      'are more).',
    inputSchema: input(
      { roomId: room, callId: { type: 'string', description: 'The call, an id from list_calls.' } },
      ['roomId', 'callId']
    )
  },
  {
    name: 'list_decisions',
    title: 'List decisions',
    description:
      "A room's decisions, by call, newest call first: { decisions: [{ callId, call, at, moment, by, text }] }.",
    inputSchema: input({ roomId: room }, ['roomId'])
  },
  {
    name: 'list_tasks',
    title: 'List tasks',
    description: "A room's tasks: { tasks: [{ title, owner, due, done, callId }] }.",
    inputSchema: input(
      { roomId: room, open: { type: 'boolean', description: 'Only the tasks not done yet.' } },
      ['roomId']
    )
  }
].map((tool) => ({
  ...tool,
  annotations: { title: tool.title, readOnlyHint: true, openWorldHint: false }
}))

const READS = {
  list_rooms: listRooms,
  search,
  list_calls: listCalls,
  get_call_notes: callNotes,
  list_decisions: listDecisions,
  list_tasks: listTasks
}

function run(account, rooms, name, args) {
  return READS[name](account, rooms, args)
}

async function listRooms(account, rooms) {
  const listed = (await account.roomList.getRooms()).filter((item) => rooms.has(item.id))
  return { rooms: listed.map((item) => ({ roomId: item.id, name: item.name })) }
}

async function search(account, rooms, { query, roomId }) {
  if (typeof query !== 'string' || !query.trim() || query.length > TEXT.ask.max) {
    throw new Error('query must be 1 to ' + TEXT.ask.max + ' characters')
  }
  const ids = roomId ? [shared(rooms, roomId)] : [...rooms]
  const names = new Map((await account.roomList.getRooms()).map((item) => [item.id, item.name]))
  const results = []
  for (const id of ids) {
    const nameOf = await peopleOf(account, id)
    // a voice message's transcript stays with its person on this device, never with outside agents
    const found = await account.tasks.search(id, query, { voice: false })
    const where = { roomId: id, room: names.get(id) }
    for (const call of found.calls) {
      for (const hit of call.hits) {
        const kind = hit.kind === 'segment' ? 'transcript' : hit.kind
        const result = { ...where, kind, at: iso(call.startedAt), callId: call.callId }
        if (hit.key) {
          result.from = nameOf(hit.key)
          result.moment = clock(hit.startMs)
        }
        if (hit.kind === 'slide') result.page = hit.page
        results.push({ ...result, text: hit.text })
      }
    }
    for (const message of found.messages) {
      results.push({
        ...where,
        kind: 'message',
        at: iso(message.at),
        from: nameOf(message.from),
        messageId: message.id,
        text: message.text
      })
    }
  }
  results.sort((a, b) => b.at.localeCompare(a.at))
  return { results: results.slice(0, HITS_SHOWN), more: results.length > HITS_SHOWN }
}

async function listCalls(account, rooms, { roomId }) {
  shared(rooms, roomId)
  const nameOf = await peopleOf(account, roomId)
  const calls = (await account.history.getCalls(roomId)).slice(0, CALLS_SHOWN)
  return {
    calls: calls.map((call) => ({
      callId: call.id,
      title: call.minutes?.title ?? '',
      startedAt: iso(call.startedAt),
      endedAt: call.endedAt === null ? null : iso(call.endedAt),
      people: call.people.map(nameOf)
    }))
  }
}

async function callNotes(account, rooms, { roomId, callId }) {
  shared(rooms, roomId)
  if (!isCallId(callId)) throw new Error('callId must be a call id from list_calls')
  if (!(await account.history.getCalls(roomId)).some((call) => call.id === callId)) {
    throw new Error('No such call in this room: use an id from list_calls')
  }
  const nameOf = await peopleOf(account, roomId)
  const notes = await account.history.getNotes(roomId, callId)
  const tasks = (await account.tasks.getTasks(roomId)).filter((task) => task.callId === callId)
  return {
    callId,
    startedAt: iso(notes.startedAt),
    endedAt: notes.endedAt === null ? null : iso(notes.endedAt),
    people: notes.people.map((person) => nameOf(person.key)),
    minutes: notes.minutes && minutesOf(notes.minutes, nameOf),
    decisions: notes.marks
      .filter((mark) => mark.kind === 'decision')
      .map((mark) => ({ moment: clock(mark.momentMs), by: nameOf(mark.by), text: mark.text })),
    tasks: tasks.map((task) => taskOf(task, nameOf)),
    transcript: notes.segments.slice(0, LINES_SHOWN).map((segment) => ({
      moment: clock(segment.startMs),
      from: segment.name
        ? segment.name + ', at ' + nameOf(segment.key) + "'s computer"
        : nameOf(segment.key),
      text: segment.text
    })),
    transcriptCut: notes.segments.length > LINES_SHOWN
  }
}

async function listDecisions(account, rooms, { roomId }) {
  shared(rooms, roomId)
  const nameOf = await peopleOf(account, roomId)
  const { groups } = await account.tasks.getDecisions(roomId)
  return {
    decisions: groups.flatMap((group) =>
      group.decisions.map((decision) => ({
        callId: group.callId,
        call: group.title || '',
        at: iso(group.startedAt),
        moment: clock(decision.momentMs),
        by: nameOf(decision.by),
        text: decision.text
      }))
    )
  }
}

async function listTasks(account, rooms, { roomId, open = false }) {
  shared(rooms, roomId)
  if (typeof open !== 'boolean') throw new Error('open must be true or false')
  const nameOf = await peopleOf(account, roomId)
  const tasks = await account.tasks.getTasks(roomId, { open })
  return { tasks: tasks.map((task) => taskOf(task, nameOf)) }
}

// the minutes as written and who approved them, without the record's signer, model and digest
function minutesOf(minutes, nameOf) {
  const { by, at, model, digest, approvedBy, approvedEarlier, mayApprove, ...written } = minutes
  return { ...written, approvedBy: approvedBy.map(nameOf) }
}

function taskOf(task, nameOf) {
  return {
    title: task.title,
    owner: isKeyHex(task.owner) ? nameOf(task.owner) : task.owner,
    due: task.due,
    done: task.done,
    callId: task.callId
  }
}

function shared(rooms, roomId) {
  if (!rooms.has(roomId)) throw new Error(NOT_SHARED)
  return roomId
}

async function peopleOf(account, roomId) {
  const names = new Map()
  for (const profile of await account.roomOpen._room(roomId).getProfiles()) {
    names.set(b4a.toString(profile.key, 'hex'), profile.name)
  }
  return (key) => names.get(key) || 'Someone'
}

function iso(ms) {
  return new Date(ms).toISOString()
}

module.exports = { TOOLS, run }
