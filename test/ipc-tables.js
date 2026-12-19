const test = require('brittle')
const fs = require('fs')
const path = require('path')
const createIPCHandler = require('../workers/lib/ipc')
const Session = require('../workers/lib/session')
const { Updates } = require('../workers/lib/updates')
const { createSwarms, newIdentity } = require('./helpers')
const { openAccount } = require('./helpers/account')

// Anything at all: callable, and every property of it another one; never a thenable
function anything() {
  const fn = () => anything()
  return new Proxy(fn, { get: (_, key) => (key === 'then' ? undefined : anything()) })
}

// An object that records the name of every method called on it, and answers anything()
function recorder(names, extra = {}) {
  return new Proxy(
    {},
    {
      get(_, key) {
        if (key === 'then') return undefined
        if (key in extra) return extra[key]
        return () => {
          names.add(key)
          return anything()
        }
      }
    }
  )
}

function types() {
  const dir = path.join(__dirname, '..', 'workers', 'lib')
  const all = []
  for (const file of fs.readdirSync(dir).filter((f) => /^ipc-.+\.js$/.test(f))) {
    all.push(...Object.keys(require(path.join(dir, file))(anything())))
  }
  return all
}

// Every method name of the account and of each of its parts
function methodsOf(account) {
  const names = new Set()
  for (const part of [account, ...Object.values(account)]) {
    let proto = part && typeof part === 'object' ? Object.getPrototypeOf(part) : null
    while (proto && proto !== Object.prototype) {
      for (const name of Object.getOwnPropertyNames(proto)) names.add(name)
      proto = Object.getPrototypeOf(proto)
    }
  }
  return names
}

// Every message the window may send reaches a method a real account, the session and the
// updater have: none calls one that is not where the handler looks for it
test('every IPC message calls methods that exist', async (t) => {
  t.timeout(120000)
  const [swarm] = await createSwarms(t, 1)
  const { account } = await openAccount(t, swarm, { identity: await newIdentity() })
  const called = { session: new Set(), updates: new Set() }
  const session = recorder(called.session, { account, requireAccount: () => account })
  const errors = []
  const handle = createIPCHandler({
    session,
    pear: { ready: () => Promise.resolve() },
    updates: recorder(called.updates),
    mirror: anything(),
    relays: anything(),
    network: anything(),
    feedback: anything(),
    write: (message) => {
      if (typeof message !== 'string' || !message.startsWith('{')) return
      const reply = JSON.parse(message)
      if (reply.type === 'error') errors.push(reply)
    },
    exit: () => {},
    log: () => {},
    warn: () => {}
  })
  const all = types()
  t.ok(all.length > 200, all.length + ' message types')
  const roomId = 'f'.repeat(64)
  for (const type of all) {
    const sent = handle(JSON.stringify({ type, roomId, messageId: 'm', id: 'i' }))
    await Promise.race([sent, new Promise((resolve) => setTimeout(resolve, 500))])
  }
  const methods = methodsOf(account)
  const lost = errors.filter(({ message }) => {
    if (/ is not a function/.test(message)) return true
    const reading = message.match(/of undefined \(reading '([^']+)'\)/)
    return reading !== null && methods.has(reading[1])
  })
  t.alike(lost, [], 'no handler calls a method where it is not')
  const missing = (names, Cls) => [...names].filter((name) => !(name in Cls.prototype))
  t.alike(missing(called.session, Session), [], 'the session has them')
  t.alike(missing(called.updates, Updates), [], 'the updater has them')
})
