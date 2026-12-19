const test = require('brittle')
const Account = require('../workers/lib/account')
const Room = require('../workers/lib/room')
const Session = require('../workers/lib/session')
const updates = require('../workers/lib/updates')

// What other repositories call on these classes directly (everything else is reached through
// their parts, or through the pipe): capy's e2e attacker, capy-enterprise's tests and capy-watch's
// tests, tools and vectors use Room, Account and Session, and capy's Electron main uses the
// updater's guard functions
const external = {
  Account: [
    'ready',
    'close',
    'on',
    'off',
    'erasePlan',
    'addMessage',
    '_room',
    'addRoom',
    'createWatchLink',
    'getRooms',
    'answerWatchLink',
    'joinRoom',
    'addFiles',
    'addFilePath',
    'startClip',
    'addClipChunk',
    'endClip',
    'deleteMessage',
    'removeDevice',
    'cancelJoin',
    '_mutedOnList',
    'getMembers',
    'leaveRoom',
    'renameRoom',
    'setRoomPrefs',
    'setStatus'
  ],
  Room: [
    'ready',
    'close',
    'setProfile',
    '_sign',
    'getInvite',
    'getMessage',
    'getProfiles',
    'getOwner',
    'getRoomInfo',
    'getMessages',
    'clipParts',
    'getClip',
    'addMessage',
    'deleteMessage',
    'addFiles',
    'addWriter',
    'verifyMessage',
    'editMessage',
    'addClip',
    'draftFor',
    'addFragment',
    'endClip',
    'setOwner'
  ],
  Session: ['ready', 'close', 'create', 'newWords']
}

test('the classes keep what other repositories call on them', (t) => {
  const classes = { Account, Room, Session }
  for (const [name, methods] of Object.entries(external)) {
    const missing = methods.filter(
      (method) => typeof classes[name].prototype[method] !== 'function'
    )
    t.alike(missing, [], name)
  }
  t.is(typeof Account.hasAccount, 'function')
  t.is(typeof Account.linkAt, 'function')
  t.is(typeof Room.dispatch, 'function', 'capy-enterprise reads room.js’s dispatch')
})

test('the updater keeps what the desktop app’s main process reads', (t) => {
  const used = [
    'BOOT_MS',
    'GUARD',
    'failureOf',
    'inspectPlace',
    'moveDecision',
    'onBooted',
    'onBootFailed',
    'onLaunch',
    'onQuit',
    'plistVersion',
    'readGuard',
    'rollback',
    'rolledBack',
    'writeGuard'
  ]
  t.alike(
    used.filter((name) => updates[name] === undefined),
    []
  )
  // the pipe and main.js drive a desktop Updates and a phone's updater the same way
  const missing = ['watch', 'apply', 'skipChain', 'status', 'place'].filter(
    (method) => typeof updates.Updates.prototype[method] !== 'function'
  )
  t.alike(missing, [])
})

// Each of those that lives in a part reaches it with what it was given
test('the kept methods hand their arguments to the part that does the work', (t) => {
  const parts = {
    Account: [
      Account,
      {
        erasePlan: 'erase',
        addMessage: 'messages',
        _room: 'roomOpen',
        addRoom: 'roomList',
        createWatchLink: 'links',
        getRooms: 'roomList',
        answerWatchLink: 'links',
        joinRoom: 'roomList',
        addFiles: 'transfers',
        addFilePath: 'transfers',
        startClip: 'transfers',
        addClipChunk: 'transfers',
        endClip: 'transfers',
        deleteMessage: 'messages',
        removeDevice: 'devices',
        cancelJoin: 'roomList',
        _mutedOnList: 'roomList',
        getMembers: 'members',
        leaveRoom: 'roomSettings',
        renameRoom: 'roomSettings',
        setRoomPrefs: 'readState',
        setStatus: 'readState'
      }
    ],
    Room: [
      Room,
      {
        _sign: 'meetings',
        getInvite: 'members',
        getMessage: 'messages',
        getProfiles: 'people',
        getOwner: 'people',
        getRoomInfo: 'details',
        getMessages: 'messages',
        clipParts: 'clips',
        getClip: 'clips',
        addMessage: 'messages',
        deleteMessage: 'edits',
        addFiles: 'clips',
        addWriter: 'members',
        verifyMessage: 'messages',
        editMessage: 'edits',
        addClip: 'clips',
        draftFor: 'clips',
        addFragment: 'clips',
        endClip: 'clips',
        setOwner: 'people'
      }
    ]
  }

  for (const [name, [Cls, owners]] of Object.entries(parts)) {
    for (const [method, part] of Object.entries(owners)) {
      const fn = Cls.prototype[method]
      const given = /\.\.\.args/.test(fn.toString()) ? [1, 2] : [1, 2, 3].slice(0, fn.length)
      const self = { [part]: { [method]: (...args) => args } }
      t.alike(fn.call(self, ...given), given, name + '#' + method)
    }
  }
})
