const test = require('brittle')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const Autobase = require('autobase')
const Corestore = require('corestore')
const Session = require('../workers/lib/session')
const Account = require('../workers/lib/account')
const Dispatch = require('../spec/dispatch')
const optional = require('../workers/lib/optional')
const { Relays } = require('../workers/lib/relays')
const { createSwarms, memoryWords, newIdentity, storage } = require('./helpers')

const hex = (key) => b4a.toString(key, 'hex')
const exists = (file) =>
  fs.promises.access(file).then(
    () => true,
    () => false
  )

test('the worker loads an optional package only when it is installed', (t) => {
  t.is(
    optional('capy-enterprise', () => require('capy-enterprise')),
    null,
    'none here'
  )
  t.is(
    optional('b4a', () => require('b4a')),
    b4a,
    'one that is'
  )
  t.exception(
    () => optional('./fixtures/broken-extension', () => require('./fixtures/broken-extension')),
    /capy-missing-dependency/,
    'one that is there and fails to load'
  )
})

function fakeExtension() {
  const parts = []
  return {
    parts,
    async open(account) {
      const store = account.store.namespace('fake')
      const base = new Autobase(store, null, {
        open: (store) => store.get('view'),
        apply: () => {}
      })
      await base.ready()
      const part = {
        account,
        store,
        base,
        closed: false,
        paused: [],
        suspend: () => pause('suspend'),
        resume: () => pause('resume'),
        erasable: () => [
          { base: base.key, cores: [base.discoveryKey], namespaces: [store.ns], autobase: base }
        ],
        async close() {
          part.closed = true
          await base.close()
        }
      }
      const pause = async (step) => {
        part.paused.push(step)
        await part.hold?.(step)
      }
      parts.push(part)
      return part
    }
  }
}

test('an extension opens with each account, keeps its records on the list, and goes with it', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await storage(t)
  const store = new Corestore(dir)
  const extension = fakeExtension()
  const relays = new Relays()
  const dhtBootstrap = ['203.0.113.10:49742']
  const session = new Session(store, swarm, memoryWords(), {
    eraseDir: dir + '-erasing',
    extension,
    relays,
    dhtBootstrap,
    release: '1.1.0'
  })
  t.teardown(async () => {
    await session.close()
    await store.close()
  })
  await session.ready()
  session.newWords()
  await session.create({ name: 'lia', look: 1 })
  const account = session.requireAccount()
  const [part] = extension.parts
  t.is(account.extension, part, 'the account holds what it opened')
  t.is(part.account, account)
  t.is(account.relays, relays, 'it reaches the app’s relays')
  t.alike(account.dhtBootstrap, dhtBootstrap, 'and the DHT this run started from')
  t.not(account.dhtBootstrap, dhtBootstrap, 'a copy, which the extension can’t change for main')
  t.is(account.release, '1.1.0', 'and this Capy’s version')
  const heard = []
  session.on('extension', (message) => heard.push(message))
  account.emit('extension', { type: 'orgs', orgs: [] })
  t.alike(heard, [{ type: 'orgs', orgs: [] }], 'what it tells the window goes through the session')

  const record = (value) => Dispatch.encode('@capy/add-extension-record', { id: 'a', value })
  await account.base.append(record(b4a.from('first')))
  await account.base.append(record(b4a.from('second')))
  const kept = await account.view.get('@capy/extension-records', { id: 'a' })
  t.alike(kept.value, b4a.from('first'), 'the first one by its id counts')

  const plan = await account.erasePlan()
  t.ok(plan.namespaces.includes(hex(part.store.ns)), 'an erase takes its namespace')
  t.ok(plan.cores.includes(hex(part.base.discoveryKey)), 'its cores')
  t.ok(
    plan.made.some((made) => made.key === hex(part.base.key)),
    'and what its log made'
  )

  const leaving = session.logout({ erase: true })
  account.emit('extension', { type: 'orgs', orgs: ['old'] })
  t.is(heard.length, 1, 'never from an account no longer signed in')
  await leaving
  t.ok(part.closed, 'it closes with the account')
  const left = []
  for await (const key of store.list(part.store.ns)) left.push(key)
  t.alike(left, [], 'and nothing of it is left')
})

test('the extension’s swarms pause and come back with the app’s, also when it opens meanwhile', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await storage(t)
  const store = new Corestore(dir)
  const extension = fakeExtension()
  const session = new Session(store, swarm, memoryWords(), {
    eraseDir: dir + '-erasing',
    extension
  })
  t.teardown(async () => {
    await session.close()
    await store.close()
  })
  await session.ready()
  await session.suspendSwarms()
  await session.resumeSwarms()
  t.pass('with no account signed in, nothing to pause')

  await session.suspendSwarms()
  session.newWords()
  await session.create({ name: 'lia', look: 1 })
  const [part] = extension.parts
  t.alike(part.paused, ['suspend'], 'one that opens while the app is away pauses')
  await session.resumeSwarms()
  t.alike(part.paused, ['suspend', 'resume'], 'and comes back with it')
  await session.suspendSwarms()
  await session.resumeSwarms()
  t.alike(part.paused, ['suspend', 'resume', 'suspend', 'resume'], 'each time the app goes')

  // the app comes back during a log out that then fails
  await session.suspendSwarms()
  const account = session.requireAccount()
  account.erasePlan = async () => {
    await session.resumeSwarms()
    throw new Error('the disk is full')
  }
  await t.exception(session.logout({ erase: true }), /the disk is full/)
  t.is(session.account, account, 'still signed in')
  t.alike(
    part.paused,
    ['suspend', 'resume', 'suspend', 'resume', 'suspend', 'resume'],
    'and its extension back with the app, once'
  )
})

test('an account a slow log out has set aside still pauses and comes back with the app', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await storage(t)
  const store = new Corestore(dir)
  const extension = fakeExtension()
  const session = new Session(store, swarm, memoryWords(), {
    eraseDir: dir + '-erasing',
    extension
  })
  t.teardown(async () => {
    await session.close()
    await store.close()
  })
  await session.ready()
  session.newWords()
  await session.create({ name: 'lia', look: 1 })
  const [part] = extension.parts
  const account = session.requireAccount()
  const plan = account.erasePlan.bind(account)
  t.alike(part.paused, ['resume'], 'it opens with the app awake')

  let aside = null
  account.erasePlan = async () => {
    await session.suspendSwarms()
    aside = [...part.paused]
    await session.resumeSwarms()
    throw new Error('the disk is full')
  }
  await t.exception(session.logout({ erase: true }), /the disk is full/)
  t.alike(aside, ['resume', 'suspend'], 'it pauses while the log out holds it aside')
  t.alike(part.paused, ['resume', 'suspend', 'resume'], 'and is back once with the account')

  account.erasePlan = plan
  const logout = account.logout.bind(account)
  let release = null
  part.hold = (step) => step === 'suspend' && new Promise((resolve) => (release = resolve))
  account.logout = async () => {
    const suspending = session.suspendSwarms()
    const resuming = session.resumeSwarms()
    await logout()
    release()
    await Promise.all([suspending, resuming])
  }
  await session.logout({ erase: true })
  t.alike(
    part.paused,
    ['resume', 'suspend', 'resume', 'suspend'],
    'paused while the account closes, and nothing after it closed'
  )
  t.ok(part.closed)
  await session.resumeSwarms()
  t.is(part.paused.length, 4)
})

test('the extension hears one step at a time: a resume waits for the suspend before it', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await storage(t)
  const store = new Corestore(dir)
  const extension = fakeExtension()
  const session = new Session(store, swarm, memoryWords(), {
    eraseDir: dir + '-erasing',
    extension
  })
  t.teardown(async () => {
    await session.close()
    await store.close()
  })
  await session.ready()
  session.newWords()
  await session.create({ name: 'lia', look: 1 })
  const [part] = extension.parts

  let release = null
  part.hold = (step) => step === 'suspend' && new Promise((resolve) => (release = resolve))
  const suspending = session.suspendSwarms()
  const resuming = session.resumeSwarms()
  await new Promise((resolve) => setTimeout(resolve, 20))
  t.alike(part.paused, ['resume', 'suspend'], 'not while its suspend runs')
  release()
  await Promise.all([suspending, resuming])
  t.alike(part.paused, ['resume', 'suspend', 'resume'], 'then, in turn')

  part.hold = (step) => {
    if (step === 'suspend') throw new Error('the org swarm did not suspend')
  }
  await t.exception(session.suspendSwarms(), /did not suspend/)
  await session.resumeSwarms()
  t.alike(
    part.paused,
    ['resume', 'suspend', 'resume', 'suspend', 'resume'],
    'a step that fails does not hold the next'
  )

  part.hold = (step) => step === 'suspend' && new Promise(() => {})
  session.suspendSwarms()
  await session.logout()
  session.newWords()
  await session.create({ name: 'noa', look: 2 })
  const next = extension.parts[1]
  t.alike(next.paused, ['suspend'], 'the next account’s extension')
  await session.resumeSwarms()
  t.alike(next.paused, ['suspend', 'resume'], 'is not held by one that never settled')
})

const record = (id, value) =>
  Dispatch.encode('@capy/add-extension-record', { id, value: b4a.from(value) })

async function openAccount(t, swarm, store, opts = {}) {
  const account = new Account(store, swarm, { identity: await newIdentity(), ...opts })
  t.teardown(() => account.close(), { order: 0 })
  await account.ready()
  return account
}

test('an account opens without an extension that fails to open', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close(), { order: 1 })
  const said = []
  const error = console.error
  console.error = (...args) => said.push(args.join(' '))
  const extension = {
    open() {
      throw new Error('broken')
    }
  }
  const account = await openAccount(t, swarm, store, { extension }).finally(() => {
    console.error = error
  })
  t.ok(account.opened, 'it opens')
  t.is(account.extension, null)
  t.alike(said, ['extension: broken'], 'and says why')
})

test('an account closes all the way when its extension fails to close', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close(), { order: 1 })
  const extension = {
    open: () => ({
      async close() {
        throw new Error('stuck')
      }
    })
  }
  const account = await openAccount(t, swarm, store, { extension })
  const said = []
  const error = console.error
  console.error = (...args) => said.push(args.join(' '))
  await account.close().finally(() => {
    console.error = error
  })
  t.ok(account.base.closed, 'its log closes')
  t.ok(account.blind.closed, 'and the rest after it')
  t.alike(said, ['extension: stuck'], 'and says why')
})

test('an account closes while a contacts refresh waits on its extension', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close(), { order: 1 })
  let asked = () => {}
  let ended = null
  const reading = new Promise((resolve, reject) => (ended = reject))
  // an organisation's view that waits for blocks no peer is there to send
  const extension = {
    open: () => ({
      directory: () => {
        asked()
        return reading
      },
      close: () => ended(new Error('closed'))
    })
  }
  const account = await openAccount(t, swarm, store, { extension })
  const waiting = new Promise((resolve) => (asked = resolve))
  account._trust()
  await waiting
  t.ok(account._trust.running, 'a refresh waits on the extension')
  const said = []
  const error = console.error
  console.error = (...args) => said.push(args.join(' '))
  await account.close().finally(() => {
    console.error = error
  })
  t.ok(account.base.closed, 'closed, the refresh ended with the extension')
  t.alike(said, [], 'and nothing called an error')
  t.alike(await account.contactBook._directory(), [], 'a closed account asks the extension nothing')
})

test('a merge brings the extension’s records along, the first one by id still counting', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close(), { order: 1 })
  const account = await openAccount(t, swarm, store)
  await account.base.append(record('kept', 'here'))
  const old = account.opener._makeBase(account.opener._storeAt('account-old'))
  await old.ready()
  await old.append([record('kept', 'there'), record('moved', 'there')])
  await old.close()
  await account.opener._import('account-old')
  await account.base.update()
  const value = async (id) => (await account.view.get('@capy/extension-records', { id })).value
  t.alike(await value('kept'), b4a.from('here'), 'the one here stays')
  t.alike(await value('moved'), b4a.from('there'), 'the other comes')
  const length = account.base.local.length
  await account.opener._import('account-old')
  t.is(account.base.local.length, length, 'nothing again the second time')
})

test('Log out and erase leaves an extension’s base that another identity here is in', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const store = new Corestore(await t.tmp())
  t.teardown(() => store.close(), { order: 1 })
  const extension = fakeExtension()
  const lia = await openAccount(t, swarm, store.namespace('lia'), { extension })
  const [part] = extension.parts
  const local = Autobase.getLocalCore(store.namespace('mia').namespace('fake'))
  await local.ready()
  await local.setUserData('referrer', part.base.key)
  await local.close()
  const plan = await lia.erasePlan()
  t.absent(plan.rooms.includes(hex(part.base.key)), 'its base stays')
  t.absent(plan.namespaces.includes(hex(part.store.ns)), 'and its namespace')
  t.is(plan.shared, 1)
})

async function signedIn(t, extension) {
  const [swarm] = await createSwarms(t, 1)
  const dir = await storage(t)
  const store = new Corestore(dir)
  const session = new Session(store, swarm, memoryWords(), {
    eraseDir: dir + '-erasing',
    extension
  })
  t.teardown(async () => {
    await session.close()
    await store.close()
  })
  await session.ready()
  t.is(session.enterprise, true, 'the package is here')
  session.newWords()
  await session.create({ name: 'lia', look: 1 })
  return { session, store, account: session.requireAccount() }
}

function quiet(t) {
  const said = []
  const error = console.error
  console.error = (...args) => said.push(args.join(' '))
  t.teardown(() => {
    console.error = error
  })
  return said
}

test('an account whose extension failed to open has no enterprise, and its erase still takes the extension’s data', async (t) => {
  const said = quiet(t)
  const ns = (account) => account.store.namespace('fake')
  const extension = {
    async open(account) {
      const store = ns(account)
      const core = store.get({ name: 'org' })
      await core.append(b4a.from('kept'))
      await store.close()
      throw new Error('broken')
    },
    erasable: (account) => {
      const store = ns(account)
      store.close().catch(() => {})
      return [{ base: null, cores: [], namespaces: [store.ns], autobase: null }]
    }
  }
  const { session, store, account } = await signedIn(t, extension)
  t.is(account.extension, null)
  t.is(session.enterprise, false, 'nothing of it for this account')
  const fake = ns(account).ns
  await session.logout({ erase: true })
  const left = []
  for await (const key of store.list(fake)) left.push(key)
  t.alike(left, [], 'and nothing of it is left')
  t.alike(said, ['extension: broken'])
  t.is(session.enterprise, true, 'signed out: the package is still here')
})

test('Log out and erase goes on when the extension can’t say what it keeps', async (t) => {
  const said = quiet(t)
  const extension = {
    open: () => ({
      erasable: () => Promise.reject(new Error('lost')),
      suspend: () => Promise.resolve(),
      resume: () => Promise.resolve(),
      close: () => Promise.resolve()
    })
  }
  const { session, account } = await signedIn(t, extension)
  t.is(session.enterprise, true)
  await session.logout({ erase: true })
  t.is(session.identity, null, 'logged out')
  t.ok(account.closed)
  t.alike(await session.erasure.pending(), [], 'and erased')
  t.alike(said, ['extension: lost'], 'and says why')
})

test('the extension keeps its files in a folder of the identity’s, gone with Log out and erase', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await storage(t)
  const store = new Corestore(path.join(dir, 'corestore'))
  const extensionDir = path.join(dir, 'extension')
  let opened = null
  const extension = {
    async open(account) {
      opened = account.extensionDir
      await fs.promises.mkdir(opened, { recursive: true })
      await fs.promises.writeFile(path.join(opened, 'kept'), 'kept')
      return {
        erasable: () => Promise.resolve([]),
        suspend: () => Promise.resolve(),
        resume: () => Promise.resolve(),
        close: () => Promise.resolve()
      }
    }
  }
  const session = new Session(store, swarm, memoryWords(), {
    eraseDir: path.join(dir, 'erasing'),
    dataDirs: [extensionDir],
    extensionDir,
    extension
  })
  t.teardown(async () => {
    await session.close()
    await store.close()
  })
  await session.ready()
  session.newWords()
  await session.create({ name: 'lia', look: 1 })
  const key = session.me.key
  t.is(opened, path.join(extensionDir, key), 'one folder for each identity')
  await session.logout({ erase: true })
  t.absent(await exists(opened), 'gone with the identity')
})

test('a session without the package has no enterprise', async (t) => {
  const [swarm] = await createSwarms(t, 1)
  const dir = await storage(t)
  const store = new Corestore(dir)
  const session = new Session(store, swarm, memoryWords(), { eraseDir: dir + '-erasing' })
  t.teardown(async () => {
    await session.close()
    await store.close()
  })
  await session.ready()
  t.is(session.enterprise, false)
})
