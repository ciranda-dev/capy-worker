const test = require('brittle')
const b4a = require('b4a')
const idEnc = require('hypercore-id-encoding')
const { setup, json, parsed, recordingSession } = require('./helpers/ipc')

test('should hand room messages to the account', async (t) => {
  const calls = []
  const { handle, written } = setup({ session: recordingSession(calls) })

  await handle(json({ type: 'add-room', name: 'Weekly sync' }))
  await handle(json({ type: 'join-room', invite: 'yry7' }))
  await handle(json({ type: 'join-room', invite: 'off' }))
  await handle(json({ type: 'join-room', invite: 'bad' }))
  await handle(json({ type: 'cancel-join', invite: 'yry7' }))
  await handle(json({ type: 'add-message', roomId: 'r1', text: 'oi' }))
  await handle(json({ type: 'older', roomId: 'r1', before: '2' }))
  await handle(json({ type: 'want-keys', roomId: 'r1', ids: ['5'] }))
  await handle(json({ type: 'typing', roomId: 'r1' }))
  await handle(json({ type: 'read', roomId: 'r1', until: '9' }))
  await handle(json({ type: 'pin', roomId: 'r1', messageId: '7', pinned: true }))
  await handle(json({ type: 'audio', roomId: 'r1', seq: 4, at: 50, data: 'b3B1cw==' }))
  await handle(json({ type: 'join-call', roomId: 'r1' }))
  await handle(json({ type: 'speaking', roomId: 'r1', speaking: true }))
  await handle(json({ type: 'leave-call', roomId: 'r1' }))
  await handle(json({ type: 'end-call', roomId: 'r1' }))
  await handle(json({ type: 'video', roomId: 'r1', seq: 5, at: 60, key: true, data: 'dnA4' }))
  await handle(json({ type: 'camera', roomId: 'r1', on: true }))
  await handle(json({ type: 'keyframe', roomId: 'r1', from: 'ab' }))
  await handle(json({ type: 'screen', roomId: 'r1', on: true }))
  await handle(json({ type: 'keyframe', roomId: 'r1', from: 'ab', track: 'screen' }))
  await handle(
    json({ type: 'video', roomId: 'r1', seq: 6, at: 61, key: false, track: 'screen', data: 'dnA4' })
  )
  await handle(json({ type: 'hand', roomId: 'r1', up: true }))
  await handle(json({ type: 'react', roomId: 'r1', emoji: '🎉' }))
  await handle(json({ type: 'call-control', roomId: 'r1', key: 'ab', action: 'mute' }))
  await handle(json({ type: 'call-load', asr: true, llm: false, nmt: 'x' }))
  await handle(
    json({ type: 'call-frames', camera: { read: 1 }, screen: null, hidden: true, minimized: 0 })
  )
  await handle(json({ type: 'call-ai', catchUp: { ttftMs: 424, primed: true } }))

  t.alike(calls, [
    ['addRoom', 'Weekly sync', 'number', {}],
    ['joinRoom', 'yry7'],
    ['joinRoom', 'off'],
    ['joinRoom', 'bad'],
    ['cancelJoin', 'yry7'],
    ['addMessage', 'r1', 'oi', 'number'],
    ['getOlder', 'r1', '2'],
    ['wantKeys', 'r1', ['5']],
    ['typing', 'r1'],
    ['markRead', 'r1', '9'],
    ['pin', 'r1', '7', true],
    ['sendAudio', 'r1', 'opus', 4, 50],
    ['joinCall', 'r1', null, false, false],
    ['setSpeaking', 'r1', true],
    ['leaveCall', 'r1'],
    ['endCall', 'r1'],
    ['sendVideo', 'r1', 'vp8', 5, 60, true, 'camera'],
    ['setCamera', 'r1', true],
    ['requestKeyframe', 'r1', 'ab', undefined],
    ['setScreen', 'r1', true],
    ['requestKeyframe', 'r1', 'ab', 'screen'],
    ['sendVideo', 'r1', 'vp8', 6, 61, false, 'screen'],
    ['setHand', 'r1', true],
    ['react', 'r1', '🎉'],
    ['controlCall', 'r1', 'ab', 'mute'],
    ['setCallLoad', { asr: true, llm: false, nmt: 'x' }],
    [
      'setCallFrames',
      { camera: { read: 1 }, screen: null, backdrop: undefined, hidden: true, minimized: 0 }
    ],
    ['setCallAi', { catchUp: { ttftMs: 424, primed: true } }]
  ])
  t.alike(parsed(written), [
    { type: 'error', request: 'join-room', message: 'invite is not valid' },
    { type: 'older', roomId: 'r1', messages: [{ id: '1', text: 'old' }] }
  ])
})

test('should hand secure rooms to the account (6.3)', async (t) => {
  const calls = []
  const { handle } = setup({ session: recordingSession(calls) })
  await handle(
    json({ type: 'add-room', name: 'Cabinet', secure: true, capacity: 2, eraseOnEnd: false })
  )
  await handle(json({ type: 'erase-room', roomId: 'r1', everyone: true }))
  await handle(json({ type: 'erase-room', roomId: 'r1' }))
  await handle(json({ type: 'verify-member', roomId: 'r1', key: 'ab', verified: true }))
  t.alike(calls, [
    ['addRoom', 'Cabinet', 'number', { secure: true, capacity: 2 }],
    ['eraseRoom', 'r1', { everyone: true }],
    ['eraseRoom', 'r1', { everyone: false }],
    ['setVerified', 'r1', 'ab', true]
  ])
})

test('should hand replies, mentions, stickers and reactions to the account (9.1)', async (t) => {
  const calls = []
  const account = {
    messages: {
      addMessage: (roomId, text, info) =>
        calls.push(['addMessage', roomId, text, Object.keys(info)]),
      setReaction: (roomId, messageId, emoji, on) =>
        calls.push(['setReaction', roomId, messageId, emoji, on])
    },
    transfers: {
      addFiles: (roomId, message) => {
        calls.push(['addFiles', roomId, message.text, message.reply, message.files.length])
        return 'm2'
      }
    }
  }
  const { handle, written } = setup({ session: { requireAccount: () => account } })
  const mentions = [{ key: 'a'.repeat(64), start: 0, end: 4 }]
  const reply = '001760000000000-0a1b2c3d'
  const blob = {
    key: idEnc.normalize(b4a.alloc(32, 1)),
    blockOffset: 0,
    blockLength: 1,
    byteOffset: 0,
    byteLength: 2
  }
  const file = { name: 'a.txt', type: 'text/plain', size: 2, blob }

  await handle(json({ type: 'add-message', roomId: 'r1', text: '@lia hi', reply, mentions }))
  await handle(json({ type: 'add-message', roomId: 'r1', text: 'hi', sticker: 'hi' }))
  await handle(
    json({ type: 'set-reaction', roomId: 'r1', messageId: reply, emoji: '👍', on: true })
  )
  await handle(json({ type: 'add-files', roomId: 'r1', ref: 3, text: 'see', files: [file], reply }))

  t.alike(calls, [
    ['addMessage', 'r1', '@lia hi', ['at', 'reply', 'mentions']],
    ['addMessage', 'r1', 'hi', ['at', 'sticker']],
    ['setReaction', 'r1', reply, '👍', true],
    ['addFiles', 'r1', 'see', reply, 1]
  ])
  t.alike(parsed(written), [{ type: 'files-added', roomId: 'r1', ref: 3, messageId: 'm2' }])
})

test('should route identity and trust to the account (9.3)', async (t) => {
  const calls = []
  const account = {
    contactBook: {
      getContacts: () => [{ key: 'ab', safety: '1234 5678 9012' }],
      setContact: (key, change) => calls.push(['setContact', key, change]),
      getInviteQr: (roomId) => ({ invite: 'yb', size: 21, rows: ['1'] }),
      saveContact: (link) => (calls.push(['saveContact', link]), 'cd'),
      directRoom: (key, text) => (calls.push(['directRoom', key, text]), 'r2'),
      addToRoom: (roomId, keys) => (
        calls.push(['addToRoom', roomId, keys]),
        { added: keys, already: [] }
      ),
      getOffers: () => [{ id: 'o1' }],
      answerOffer: (id, accept) => (calls.push(['answerOffer', id, accept]), accept ? 'r3' : null),
      getContactCard: () => ({ key: 'ab', link: 'capy://contact/yb', size: 21, rows: ['1'] })
    }
  }
  const { handle, written } = setup({ session: { requireAccount: () => account } })
  const none = { saved: undefined, ignored: undefined, nickname: undefined, note: undefined }
  await handle(json({ type: 'get-contacts' }))
  await handle(json({ type: 'set-contact', key: 'ab', verified: true }))
  await handle(json({ type: 'set-contact', key: 'ab', blocked: true }))
  await handle(json({ type: 'set-contact', key: 'ab', saved: false, nickname: 'Bru', note: 'n' }))
  await handle(json({ type: 'get-invite-qr', roomId: 'r1' }))
  await handle(json({ type: 'contact-save', link: 'capy://contact/yb' }))
  await handle(json({ type: 'contact-direct', key: 'cd', text: 'hi' }))
  await handle(json({ type: 'contact-add-to-room', roomId: 'r1', keys: ['cd'] }))
  await handle(json({ type: 'get-contact-offers' }))
  await handle(json({ type: 'contact-offer-answer', id: 'o1', accept: true }))
  await handle(json({ type: 'get-contact-card' }))
  t.alike(calls, [
    ['setContact', 'ab', { verified: true, blocked: undefined, ...none }],
    ['setContact', 'ab', { verified: undefined, blocked: true, ...none }],
    [
      'setContact',
      'ab',
      { verified: undefined, blocked: undefined, ...none, saved: false, nickname: 'Bru', note: 'n' }
    ],
    ['saveContact', 'capy://contact/yb'],
    ['directRoom', 'cd', 'hi'],
    ['addToRoom', 'r1', ['cd']],
    ['answerOffer', 'o1', true]
  ])
  t.alike(parsed(written), [
    { type: 'contacts', contacts: [{ key: 'ab', safety: '1234 5678 9012' }] },
    { type: 'contact-set', key: 'ab' },
    { type: 'contact-set', key: 'ab' },
    { type: 'contact-set', key: 'ab' },
    { type: 'invite-qr', roomId: 'r1', invite: 'yb', size: 21, rows: ['1'] },
    { type: 'contact-saved', key: 'cd', link: 'capy://contact/yb' },
    { type: 'contact-room', roomId: 'r2', key: 'cd' },
    { type: 'contact-adds', roomId: 'r1', added: ['cd'], already: [] },
    { type: 'contact-offers', offers: [{ id: 'o1' }] },
    { type: 'contact-offer-answered', id: 'o1', roomId: 'r3' },
    { type: 'contact-card', key: 'ab', link: 'capy://contact/yb', size: 21, rows: ['1'] }
  ])
})

test('should make a typed link’s preview in the worker and send it with the message (13.17)', async (t) => {
  const calls = []
  const account = {
    messages: {
      makeLinkPreview: async (roomId, url) => {
        calls.push(['makeLinkPreview', roomId, url])
        return url === 'https://example.com/' ? { url, title: 'Example' } : null
      },
      addMessage: (roomId, text, info) => calls.push(['addMessage', roomId, text, info.preview])
    }
  }
  const { handle, written } = setup({ session: { requireAccount: () => account } })
  const preview = { url: 'https://example.com/', title: 'Example' }
  await handle(json({ type: 'link-preview', roomId: 'r1', url: 'https://example.com/' }))
  await handle(json({ type: 'link-preview', roomId: 'r1', url: 'https://example.org/' }))
  await handle(json({ type: 'add-message', roomId: 'r1', text: 'https://example.com/', preview }))
  t.alike(calls, [
    ['makeLinkPreview', 'r1', 'https://example.com/'],
    ['makeLinkPreview', 'r1', 'https://example.org/'],
    ['addMessage', 'r1', 'https://example.com/', preview]
  ])
  t.alike(parsed(written), [
    { type: 'link-preview', roomId: 'r1', url: 'https://example.com/', preview },
    { type: 'link-preview', roomId: 'r1', url: 'https://example.org/', preview: null }
  ])
})

test('should remove a sent message’s preview for everyone, or hide it here (13.17)', async (t) => {
  const calls = []
  const account = {
    messages: {
      removePreview: (roomId, messageId) => calls.push(['removePreview', roomId, messageId]),
      hidePreview: (roomId, messageId) => calls.push(['hidePreview', roomId, messageId])
    }
  }
  const { handle, written } = setup({ session: { requireAccount: () => account } })
  const id = '001760000000000-0a1b2c3d'
  await handle(json({ type: 'remove-preview', roomId: 'r1', messageId: id }))
  await handle(json({ type: 'hide-preview', roomId: 'r1', messageId: id }))
  t.alike(calls, [
    ['removePreview', 'r1', id],
    ['hidePreview', 'r1', id]
  ])
  t.alike(written, [])
})

test("should hand a room's Files to the account (13.21)", async (t) => {
  const calls = []
  const roomFiles = new Proxy(
    {
      getRoomFiles: async () => ({ tree: { folders: [], files: [] }, transfers: [], runs: false }),
      getFileVersions: async () => [{ version: 'v' }],
      addRoomFiles: async () => ({ files: 2, folders: 1 }),
      addRoomFolder: async () => 'f1',
      removeRoomFileHere: async () => ({ cleared: 1, bytes: 300 }),
      deleteRoomFile: () => Promise.resolve({ cleared: 2, bytes: 500 }),
      checkRoomFiles: () => Promise.resolve([{ id: 'a', mayReplace: true }]),
      setRoomFilesKeep: () => Promise.resolve({ keep: 1, cleared: 0, bytes: 0 }),
      saveRoomFile: async (roomId, { dest }) => dest
    },
    {
      get:
        (target, name) =>
        (...args) => {
          calls.push([name, args[0], args[1]?.id ?? null])
          return target[name] ? target[name](...args) : undefined
        }
    }
  )
  const account = { roomFiles }
  const { handle, written } = setup({ session: { requireAccount: () => account } })
  const send = (type, fields = {}) => handle(json({ type, roomId: 'r1', ...fields }))
  await send('get-room-files')
  await send('get-file-versions', { id: 'a' })
  await send('add-room-files', { paths: ['/x'], ref: 'u' })
  await send('add-file-version', { id: 'a', path: '/x', ref: 'v' })
  await send('add-room-folder', { name: 'D', ref: 'n' })
  await send('rename-room-file', { id: 'a', name: 'b' })
  await send('move-room-file', { id: 'a', parent: '' })
  await send('delete-room-file', { id: 'a' })
  await send('restore-file-version', { id: 'a', version: 'v' })
  await send('remove-room-file-here', { id: 'a' })
  await send('download-room-file', { id: 'a' })
  await send('control-download', { version: 'k', action: 'pause' })
  await send('save-room-file', { id: 'a', dest: '/out/a', ref: 's' })
  await send('check-room-files', { paths: ['/x'], ref: 'c' })
  await send('set-room-files-keep', { keep: 1 })
  t.alike(
    calls.map(([name]) => name),
    [
      'getRoomFiles',
      'getFileVersions',
      'addRoomFiles',
      'addFileVersion',
      'addRoomFolder',
      'renameRoomFile',
      'moveRoomFile',
      'deleteRoomFile',
      'restoreFileVersion',
      'removeRoomFileHere',
      'downloadRoomFile',
      'controlDownload',
      'saveRoomFile',
      'checkRoomFiles',
      'setRoomFilesKeep'
    ]
  )
  t.alike(parsed(written), [
    {
      type: 'room-files',
      roomId: 'r1',
      tree: { folders: [], files: [] },
      transfers: [],
      runs: false
    },
    { type: 'file-versions', roomId: 'r1', id: 'a', versions: [{ version: 'v' }] },
    { type: 'room-files-added', roomId: 'r1', ref: 'u', files: 2, folders: 1 },
    { type: 'room-files-added', roomId: 'r1', ref: 'v', files: 1, folders: 0 },
    { type: 'room-folder-added', roomId: 'r1', ref: 'n', id: 'f1' },
    { type: 'room-file-deleted', roomId: 'r1', id: 'a', cleared: 2, bytes: 500 },
    { type: 'room-file-removed', roomId: 'r1', id: 'a', cleared: 1, bytes: 300 },
    { type: 'room-file-saved', roomId: 'r1', id: 'a', ref: 's', path: '/out/a' },
    { type: 'room-files-check', roomId: 'r1', ref: 'c', same: [{ id: 'a', mayReplace: true }] },
    { type: 'room-files-keep', roomId: 'r1', keep: 1, cleared: 0, bytes: 0 }
  ])
})

test('should hand the account whose video the window shows (1.0.15)', async (t) => {
  const calls = []
  const account = { calls: { takeVideo: (roomId, views) => calls.push([roomId, views]) } }
  const { handle } = setup({ session: { requireAccount: () => account } })
  await handle(json({ type: 'call-view', roomId: 'r1', camera: ['k'] }))
  await handle(json({ type: 'call-view', roomId: 'r1', screen: [] }))
  t.alike(calls, [
    ['r1', { camera: ['k'], screen: null }],
    ['r1', { camera: null, screen: [] }]
  ])
})

test('should hand a room pinned, muted or the window kept to the account (15.13)', async (t) => {
  const calls = []
  const account = {
    readState: {
      setRoomPrefs: (roomId, prefs) => calls.push(['setRoomPrefs', roomId, prefs]),
      migrateRoomPrefs: (local) => {
        calls.push(['migrateRoomPrefs', local])
        return true
      }
    }
  }
  const { handle, written } = setup({ session: { requireAccount: () => account } })

  await handle(json({ type: 'set-room-pinned', roomId: 'r1', pinned: true }))
  await handle(json({ type: 'set-room-muted', roomId: 'r1', muted: false }))
  const local = { pinned: ['r1'], muted: [], lastRead: { r1: '9' } }
  await handle(json({ type: 'migrate-room-prefs', ...local }))

  t.alike(calls, [
    ['setRoomPrefs', 'r1', { pinned: true }],
    ['setRoomPrefs', 'r1', { muted: false }],
    ['migrateRoomPrefs', local]
  ])
  t.alike(parsed(written), [{ type: 'room-prefs-migrated', done: true }])
})

test('should answer every ask about your own background pictures (1.0.20)', async (t) => {
  const asked = []
  const store = {
    list: () => Promise.resolve([{ id: 'abcdef0123456789', at: 1, thumb: 'dGh1bWI=' }]),
    add: (path) => Promise.resolve((asked.push(['add', path]), { id: 'abcdef0123456789' })),
    get: (id) => Promise.resolve((asked.push(['get', id]), 'cGljdHVyZQ==')),
    remove: (id) => Promise.resolve((asked.push(['remove', id]), true))
  }
  let signedIn = true
  const session = {
    backgrounds: () => {
      if (!signedIn) throw new Error('Log in first')
      return store
    }
  }
  const { handle, written } = setup({ session })
  await handle(json({ type: 'backgrounds', ref: 'a' }))
  await handle(json({ type: 'background-add', ref: 'b', path: '/photos/me.jpg' }))
  await handle(json({ type: 'background-get', ref: 'c', id: 'abcdef0123456789' }))
  await handle(json({ type: 'background-remove', ref: 'd', id: 'abcdef0123456789' }))
  signedIn = false
  await handle(json({ type: 'backgrounds', ref: 'e' }))
  await handle(json({ type: 'background-add', ref: 'f', path: '/photos/me.jpg' }))
  await handle(json({ type: 'background-get', ref: 'g', id: 'x' }))
  await handle(json({ type: 'background-remove', ref: 'h', id: 'x' }))
  t.alike(asked, [
    ['add', '/photos/me.jpg'],
    ['get', 'abcdef0123456789'],
    ['remove', 'abcdef0123456789']
  ])
  t.alike(parsed(written), [
    { type: 'backgrounds', ref: 'a', list: [{ id: 'abcdef0123456789', at: 1, thumb: 'dGh1bWI=' }] },
    { type: 'background-added', ref: 'b', id: 'abcdef0123456789' },
    { type: 'background', ref: 'c', id: 'abcdef0123456789', data: 'cGljdHVyZQ==' },
    { type: 'background-removed', ref: 'd', id: 'abcdef0123456789', ok: true },
    { type: 'backgrounds', ref: 'e', list: [] },
    { type: 'background-added', ref: 'f', error: 'unreadable' },
    { type: 'background', ref: 'g', id: 'x', data: null },
    { type: 'background-removed', ref: 'h', id: 'x', ok: false }
  ])
})

test('should name the person or invite a failed contact request was for', async (t) => {
  const account = {
    contactBook: {
      directRoom: () => Promise.reject(new Error('Unblock them first')),
      answerOffer: () => Promise.reject(new Error('That invite is gone'))
    }
  }
  const { handle, written } = setup({ session: { requireAccount: () => account } })
  await handle(json({ type: 'contact-direct', key: 'cd' }))
  await handle(json({ type: 'contact-offer-answer', id: 'o1', accept: true }))
  t.alike(parsed(written), [
    { type: 'error', request: 'contact-direct', key: 'cd', message: 'Unblock them first' },
    { type: 'error', request: 'contact-offer-answer', id: 'o1', message: 'That invite is gone' }
  ])
})
