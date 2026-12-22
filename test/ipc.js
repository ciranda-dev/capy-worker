const test = require('brittle')
const fs = require('fs')
const path = require('path')
const createIPCHandler = require('../workers/lib/ipc')
const { setup, json, parsed, recordingSession } = require('./helpers/ipc')

const later = (fn) => new Promise((resolve) => setTimeout(() => resolve(fn()), 10))

test('should apply the update on pear:applyUpdate and answer pear:updateApplied', async (t) => {
  const steps = []
  const pear = { ready: () => Promise.resolve(steps.push('ready')) }
  const updates = { apply: () => Promise.resolve(steps.push('apply')).then(() => ({ ok: true })) }
  const { handle, written } = setup({ pear, updates })

  await handle('pear:applyUpdate')

  t.alike(steps, ['ready', 'apply'])
  t.alike(written, ['pear:updateApplied'])
})

test('should answer update-failed when the update could not be applied (12.5)', async (t) => {
  const pear = { ready: () => Promise.resolve() }
  const failed = { ok: false, reason: 'read-only', message: 'EROFS', retryAt: 5 }
  const updates = { apply: () => Promise.resolve(failed), status: () => ({ state: 'failed' }) }
  const { handle, written } = setup({ pear, updates })

  await handle('pear:applyUpdate')
  await handle(json({ type: 'get-update-status' }))

  t.alike(parsed(written), [
    { type: 'update-failed', ...failed },
    { type: 'update-status', state: 'failed' }
  ])
})

test('should stop the chain on update-chain-skip, the splash’s "Open Capy now" (1.0.16)', async (t) => {
  let skipped = 0
  const { handle, written } = setup({ updates: { skipChain: () => skipped++ } })
  await handle(json({ type: 'update-chain-skip' }))
  t.is(skipped, 1)
  t.alike(written, [], 'its update-status says so')
  const phone = setup({ updates: {} })
  await phone.handle(json({ type: 'update-chain-skip' }))
  t.alike(phone.written, [])
})

test('should restart the download watch on system-resume, the computer waking', async (t) => {
  let woke = 0
  const { handle, written } = setup({ updates: { woke: () => woke++ } })
  await handle(json({ type: 'system-resume' }))
  t.is(woke, 1)
  t.alike(written, [])
  const phone = setup({ updates: {} })
  await phone.handle(json({ type: 'system-resume' }))
  t.alike(phone.written, [])
})

test('should run exit on pear:shutdown', async (t) => {
  const { handle, written, calls } = setup()

  await handle('pear:shutdown')

  t.is(calls.exit, 1)
  t.alike(written, [])
})

test('should log plain text and not answer it', async (t) => {
  const { handle, written, logged } = setup()

  await handle('Hello from renderer')

  t.alike(logged, ['Hello from renderer'])
  t.alike(written, [])
})

test('should log plain text to console.log by default', async (t) => {
  const original = console.log
  const logged = []
  console.log = (message) => logged.push(message)
  t.teardown(() => {
    console.log = original
  })
  const handle = createIPCHandler({ session: {}, pear: {}, write: () => {}, exit: () => {} })

  await handle('Hello from renderer')

  t.alike(logged, ['Hello from renderer'])
})

test('should hand identity messages to the session', async (t) => {
  const calls = []
  const { handle, written } = setup({ session: recordingSession(calls) })

  await handle(json({ type: 'new-words' }))
  await handle(json({ type: 'wordlist' }))
  await handle(json({ type: 'create-identity', name: 'lia', look: 2, extra: true }))
  await handle(json({ type: 'restore-identity', words: ['w1'] }))
  await handle(json({ type: 'open-words' }))
  await handle(json({ type: 'get-words' }))
  await handle(json({ type: 'set-profile', name: 'lia', look: 1, status: 'hi' }))
  await handle(json({ type: 'check-name', name: 'li' }))
  await handle(json({ type: 'check-name', name: 'victor' }))
  await handle(json({ type: 'privacy', readReceipts: true, typing: false, online: true }))
  await handle(json({ type: 'logout' }))

  t.alike(calls, [
    ['create', { name: 'lia', look: 2 }],
    ['restore', ['w1']],
    ['openWords'],
    ['setProfile', { name: 'lia', look: 1, status: 'hi', clears: undefined, photo: undefined }],
    ['setPrivacy', false],
    ['logout']
  ])
  t.alike(parsed(written), [
    { type: 'new-words', words: ['w1', 'w2'] },
    { type: 'wordlist', words: ['abandon', 'ability'] },
    { type: 'words', words: ['w1', 'w2'] },
    { type: 'name-check', name: 'li', available: false, reason: 'short' },
    { type: 'name-check', name: 'victor', available: true, reason: null }
  ])
})

test('should take the status you picked, and nothing about what the computer is doing', async (t) => {
  const calls = []
  const { handle, written } = setup({ session: recordingSession(calls) })

  await handle(json({ type: 'set-status', status: 'busy', until: 123 }))
  await handle(json({ type: 'set-status', status: 'away' }))
  await handle(json({ type: 'set-idle', away: true }))

  t.alike(calls, [
    ['setStatus', 'busy', 123],
    ['setStatus', 'away', 0]
  ])
  t.alike(written, [], 'and nothing answers it, not even an error')
})

test('should ignore what a window or a phone before 1.0.17 sends for the voice filter', async (t) => {
  const calls = []
  const { handle, written } = setup({ session: recordingSession(calls) })

  await handle(json({ type: 'voice-filter', preset: 'clear', stutter: true }))
  await handle(json({ type: 'voice-try', ref: 'try-1', preset: 'broadcast', data: 'b3B1cw==' }))
  await handle(json({ type: 'voice-live-open', key: 'room-1', preset: 'clear' }))
  await handle(json({ type: 'voice-live', key: 'room-1', ref: 7, pcm: 'AAAA' }))
  await handle(json({ type: 'voice-live-close', key: 'room-1' }))
  await handle(json({ type: 'attach' }))

  t.alike(calls, [], 'nothing reaches the session')
  t.alike(written, [], 'and nothing answers them, not even an error')
})

test('should answer an error message when something is refused', async (t) => {
  const session = {
    restore: () => Promise.reject(new Error('Type all 24 words')),
    requireAccount: () => {
      throw new Error('Log in first')
    }
  }
  const { handle, written } = setup({ session })

  await handle(json({ type: 'restore-identity', words: [] }))
  await handle(json({ type: 'add-message', roomId: 'r9', text: 'oi' }))
  await handle(json({ type: 'question-ask', roomId: 'r9', request: 'q1', text: 'why?' }))

  t.alike(parsed(written), [
    { type: 'error', request: 'restore-identity', message: 'Type all 24 words' },
    { type: 'error', request: 'add-message', roomId: 'r9', message: 'Log in first' },
    { type: 'error', request: 'question-ask', roomId: 'r9', ask: 'q1', message: 'Log in first' }
  ])
})

test('should give an error the ask of its request, a string of 64 characters at most', async (t) => {
  const session = {
    requireAccount: () => {
      throw new Error('Log in first')
    }
  }
  const { handle, written } = setup({ session })
  for (const ask of ['a1', 'x'.repeat(64), 'x'.repeat(65), 4]) {
    await handle(json({ type: 'add-message', roomId: 'r9', text: 'oi', ask }))
  }
  const enterprise = setup({ session: installed({ opened: true, extension: null }) })
  await enterprise.handle(json({ type: 'get-orgs', orgId: 'x', ask: 'a2' }))

  t.alike(
    parsed(written).map((message) => message.ask),
    ['a1', 'x'.repeat(64), undefined, undefined],
    'none for a tag too long or not a string'
  )
  t.alike(parsed(enterprise.written), [
    {
      type: 'error',
      request: 'get-orgs',
      orgId: 'x',
      ask: 'a2',
      message: 'Capy Enterprise did not open on this account'
    }
  ])
})

test('should give a contact’s error its key, id and link', async (t) => {
  const session = {
    requireAccount: () => {
      throw new Error('Log in first')
    }
  }
  const { handle, written } = setup({ session })
  await handle(json({ type: 'contact-save', link: 'capy://contact/x' }))
  await handle(json({ type: 'contact-save', link: 7 }))
  await handle(json({ type: 'set-contact', key: 'ab', blocked: true }))
  await handle(json({ type: 'contact-offer-answer', id: 'o1', accept: true }))

  const error = { type: 'error', message: 'Log in first' }
  t.alike(parsed(written), [
    { ...error, request: 'contact-save', link: 'capy://contact/x' },
    { ...error, request: 'contact-save' },
    { ...error, request: 'set-contact', key: 'ab' },
    { ...error, request: 'contact-offer-answer', id: 'o1' }
  ])
})

test('should answer an error for JSON that is not an object', async (t) => {
  const { handle, written } = setup()

  await handle('null')

  t.is(written.length, 1)
  t.is(JSON.parse(written[0]).type, 'error')
})

test('should not answer an unknown type', async (t) => {
  const { handle, written, logged } = setup()

  await handle(json({ type: 'dance' }))

  t.alike(written, [])
  t.alike(logged, [])
})

function installed(account) {
  return {
    extension: {},
    account,
    requireAccount() {
      if (!account.opened) throw new Error('Still waiting for your other devices')
      return account
    }
  }
}

test('should give the extension the types the core does not take, and answer what it says', async (t) => {
  const asked = []
  const extension = {
    request: async (msg) => {
      asked.push(msg.type)
      await later(() => {})
      if (msg.type === 'get-orgs') return { type: 'orgs', orgs: [] }
      if (msg.type === 'leave-org') throw new Error('Organization not found')
    }
  }
  const bootstrapNodes = { status: () => ({ nodes: [] }) }
  const session = installed({ opened: true, extension })
  const { handle, written } = setup({ session, bootstrapNodes })

  await handle(json({ type: 'get-orgs' }))
  await handle(json({ type: 'dance' }))
  await handle(json({ type: 'leave-org', orgId: 'x' }))
  await handle(json({ type: 'get-bootstrap' }))
  await handle(json({ type: 5 }))

  t.alike(asked, ['get-orgs', 'dance', 'leave-org'], 'never a type of the core')
  t.alike(parsed(written), [
    { type: 'orgs', orgs: [] },
    { type: 'error', request: 'leave-org', orgId: 'x', message: 'Organization not found' },
    { type: 'bootstrap', nodes: [], nearby: null }
  ])
  for (const session of [{ extension: {} }, { account: { opened: true, extension } }]) {
    const other = setup({ session })
    await other.handle(json({ type: 'get-orgs' }))
    t.alike(other.written, [])
  }
  for (const [account, message] of [
    [{ opened: false, extension: null }, 'Still waiting for your other devices'],
    [{ opened: true, extension: null }, 'Capy Enterprise did not open on this account']
  ]) {
    const other = setup({ session: installed(account) })
    await other.handle(json({ type: 'get-orgs' }))
    t.alike(parsed(other.written), [{ type: 'error', request: 'get-orgs', message }])
  }

  const leaving = installed({
    opened: true,
    extension: {
      request: () => {
        leaving.account = null
        return Promise.resolve({ type: 'orgs', orgs: ['old'] })
      }
    }
  })
  const left = setup({ session: leaving })
  await left.handle(json({ type: 'get-orgs' }))
  t.alike(left.written, [], 'never an answer for an account no longer signed in')
})

test('should say again what the worker said at boot when a window attaches', async (t) => {
  const order = []
  const { handle, written } = setup({
    session: {
      account: { roomSettings: { endRecordings: () => later(() => order.push('end recordings')) } }
    },
    announce: () => Promise.resolve(order.push('announce'))
  })
  await handle(json({ type: 'attach' }))
  t.alike(order, ['end recordings', 'announce'])
  await handle(json({ type: 'window-closed' }))
  t.alike(order, ['end recordings', 'announce', 'end recordings'], 'the window closed (macOS)')
  t.alike(written, [])
  const failing = setup({
    session: {
      account: { roomSettings: { endRecordings: () => Promise.reject(new Error('disk gone')) } }
    },
    announce: () => Promise.resolve(order.push('announce again'))
  })
  await failing.handle(json({ type: 'attach' }))
  t.is(order.at(-1), 'announce again')
  t.alike(failing.written, [])
  t.alike(failing.warned, ['attach: disk gone'])
  const bare = setup()
  await bare.handle(json({ type: 'attach' }))
  t.alike(bare.written, [])
})

test('should hand device messages to the session and its account', async (t) => {
  const calls = []
  const account = {
    opener: { linkCode: () => ({ code: 'abcd-efgh', expires: 5 }) },
    devices: {
      getDevices: () => Promise.resolve([{ key: 'k1', name: 'Desk', me: true }]),
      removeDevice: (key) => Promise.resolve(calls.push(['removeDevice', key])),
      renameDevice: (key, name) => Promise.resolve(calls.push(['renameDevice', key, name])),
      removeUnopened: () => Promise.resolve(calls.push(['removeUnopened']) && 3)
    }
  }
  const session = {
    requireAccount: () => account,
    startFresh: () => calls.push(['startFresh']),
    useLinkCode: (code) => calls.push(['useLinkCode', code])
  }
  const { handle, written } = setup({ session })

  await handle(json({ type: 'start-fresh' }))
  await handle(json({ type: 'use-link-code', code: 'abcd-efgh' }))
  await handle(json({ type: 'link-code' }))
  await handle(json({ type: 'get-devices' }))
  await handle(json({ type: 'remove-device', key: 'k2' }))
  await handle(json({ type: 'rename-device', key: 'k1', name: 'Work laptop' }))
  await handle(json({ type: 'remove-unopened-devices' }))

  t.alike(calls, [
    ['startFresh'],
    ['useLinkCode', 'abcd-efgh'],
    ['removeDevice', 'k2'],
    ['renameDevice', 'k1', 'Work laptop'],
    ['removeUnopened']
  ])
  t.alike(parsed(written), [
    { type: 'link-code', code: 'abcd-efgh', expires: 5 },
    { type: 'devices', devices: [{ key: 'k1', name: 'Desk', me: true }] },
    { type: 'unopened-removed', count: 3 }
  ])
})

test('should route the device flow, Recovery from a file and the PIN reset', async (t) => {
  const calls = []
  let linking = null
  const account = {
    links: {
      createDeviceLink: () => ({ link: 'capy://device/x', expires: 5, size: 21, rows: [] }),
      answerDeviceLink: (accept) => calls.push(['answer', accept]),
      cancelDeviceLink: () => calls.push(['cancel']),
      deviceLinkState: () => ({ state: 'asked', name: 'Phone' }),
      approvePinReset: (nonce) => calls.push(['approve', nonce]),
      getPinResets: () => [{ nonce: 'n' }]
    }
  }
  const session = {
    account: null,
    requireAccount: () => account,
    linkDevice: (link) => {
      calls.push(['link', link])
      linking = { state: 'asking' }
    },
    stopLinking: () => calls.push(['stop']),
    retryLink: () => calls.push(['retry']),
    linkStatus: () => linking,
    restoreFromFile: (path) => calls.push(['file', path]),
    forgetWords: () => calls.push(['forget']),
    askPinReset: () => ({ expires: 9, devices: ['Desk'], name: 'Phone' }),
    stopPinReset: () => calls.push(['stop-reset']),
    checkPinWords: (words) => {
      if (words.length !== 24) throw new Error('Those words don’t open this account')
      calls.push(['words'])
    }
  }
  const { handle, written } = setup({ session })
  await handle(json({ type: 'get-link-status' }))
  await handle(json({ type: 'get-device-link' }))
  await handle(json({ type: 'link-device', link: 'capy://device/abc' }))
  await handle(json({ type: 'get-link-status' }))
  await handle(json({ type: 'stop-linking' }))
  await handle(json({ type: 'retry-link' }))
  await handle(json({ type: 'device-link-start' }))
  await handle(json({ type: 'device-link-answer', accept: true }))
  await handle(json({ type: 'device-link-answer', accept: 'yes' }))
  await handle(json({ type: 'device-link-cancel' }))
  session.account = account
  await handle(json({ type: 'get-device-link' }))
  await handle(json({ type: 'restore-from-file', path: '/tmp/words.txt' }))
  await handle(json({ type: 'forget-words-here' }))
  await handle(json({ type: 'pin-reset-ask' }))
  await handle(json({ type: 'pin-reset-stop' }))
  await handle(json({ type: 'pin-reset-words', words: ['a'] }))
  await handle(json({ type: 'pin-reset-words', words: Array(24).fill('a') }))
  await handle(json({ type: 'pin-reset-approve', nonce: 'n' }))
  await handle(json({ type: 'get-pin-resets' }))
  t.alike(calls, [
    ['link', 'capy://device/abc'],
    ['stop'],
    ['retry'],
    ['answer', true],
    ['answer', false],
    ['cancel'],
    ['file', '/tmp/words.txt'],
    ['forget'],
    ['stop-reset'],
    ['words'],
    ['approve', 'n']
  ])
  t.alike(parsed(written), [
    { type: 'link-status', state: 'none' },
    { type: 'device-link-state', state: 'none' },
    { type: 'link-status', state: 'asking' },
    { type: 'device-link', link: 'capy://device/x', expires: 5, size: 21, rows: [] },
    { type: 'device-link-state', state: 'asked', name: 'Phone' },
    { type: 'pin-reset-asked', expires: 9, devices: ['Desk'], name: 'Phone' },
    {
      type: 'error',
      request: 'pin-reset-words',
      message: 'Those words don’t open this account'
    },
    { type: 'pin-reset-approved', nonce: 'n' },
    { type: 'pin-resets', asks: [{ nonce: 'n' }] }
  ])
})

test('should say where this device stands with its rooms (1.0.15)', async (t) => {
  const status = { connections: 2, holders: 1, opening: 0, applied: 120 }
  const { handle, written } = setup({
    session: { requireAccount: () => ({ refresher: { syncStatus: () => status } }) }
  })
  await handle(json({ type: 'get-sync' }))
  t.alike(parsed(written), [{ type: 'sync', ...status }])
})

test('should have one handler for each message type', (t) => {
  const dir = path.join(__dirname, '..', 'workers', 'lib')
  const types = []
  for (const name of fs.readdirSync(dir).filter((name) => /^ipc-.+\.js$/.test(name))) {
    types.push(...Object.keys(require(path.join(dir, name))({ reply() {}, log() {} })))
  }
  t.ok(types.length > 0)
  t.alike(
    types.filter((type, i) => types.indexOf(type) !== i),
    [],
    'a second one would replace the first'
  )
})
