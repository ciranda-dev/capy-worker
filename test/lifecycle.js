const test = require('brittle')
const { Lifecycle, SUSPEND_WAIT } = require('../workers/lib/lifecycle')

function later() {
  let resolve = null
  let reject = null
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function rig(t, steps = {}, opts = {}) {
  const did = []
  const part = (name) => () => {
    did.push(name)
    return steps[name] ? steps[name]() : Promise.resolve()
  }
  const lifecycle = new Lifecycle({
    session: {
      suspend: part('session suspend'),
      resume: part('session resume'),
      suspendSwarms: part('extension suspend'),
      resumeSwarms: part('extension resume')
    },
    swarm: { suspend: part('swarm suspend'), resume: part('swarm resume') },
    store: { suspend: part('store suspend'), resume: part('store resume') },
    lan: opts.lan === false ? null : { suspend: part('lan suspend'), resume: part('lan resume') },
    nearby: (err) => did.push('nearby: ' + err.message),
    idle: () => did.push('idle'),
    resumed: (moved) => did.push(moved ? 'resumed, blob server moved' : 'resumed'),
    wait: opts.wait
  })
  return { did, lifecycle }
}

const fails = (message) => () => Promise.reject(new Error(message))

test('the app goes to the background and back: each part in its turn', async (t) => {
  const { did, lifecycle } = rig(t, { 'session resume': () => Promise.resolve(true) })
  await lifecycle.suspend()
  t.is(lifecycle.suspend(), null, 'once')
  await lifecycle.resume()
  t.is(lifecycle.resume(), null, 'once')
  t.alike(did, [
    'session suspend',
    'swarm suspend',
    'extension suspend',
    'lan suspend',
    'store suspend',
    'idle',
    'store resume',
    'lan resume',
    'swarm resume',
    'extension resume',
    'session resume',
    'resumed, blob server moved'
  ])
  t.is(SUSPEND_WAIT, 5000)
})

test('a part that fails to resume does not keep the others from coming back', async (t) => {
  const { did, lifecycle } = rig(t, {
    'store resume': fails('the store did not resume'),
    'lan resume': fails('no network'),
    'swarm resume': fails('the swarm did not resume'),
    'session resume': fails('the account did not resume'),
    'extension resume': fails('the extension did not resume')
  })
  await lifecycle.suspend()
  did.length = 0
  await lifecycle.resume()
  t.alike(did, [
    'store resume',
    'lan resume',
    'nearby: no network',
    'swarm resume',
    'extension resume',
    'session resume',
    'resumed'
  ])
})

test('the extension resumes once the app’s swarm is back, so what it looks for again is heard', async (t) => {
  const swarm = later()
  const { did, lifecycle } = rig(t, { 'swarm resume': () => swarm.promise })
  await lifecycle.suspend()
  did.length = 0
  const resuming = lifecycle.resume()
  await new Promise((resolve) => setTimeout(resolve, 20))
  t.alike(did, ['store resume', 'lan resume', 'swarm resume'], 'not while the swarm resumes')
  swarm.resolve()
  await resuming
  t.alike(did.slice(3), ['extension resume', 'session resume', 'resumed'])
})

test('a part that fails to suspend does not keep the others awake', async (t) => {
  const { did, lifecycle } = rig(t, {
    'session suspend': fails('the account did not suspend'),
    'swarm suspend': fails('the swarm did not suspend'),
    'extension suspend': fails('the extension did not suspend'),
    'lan suspend': fails('no network'),
    'store suspend': fails('the store did not suspend')
  })
  await lifecycle.suspend()
  t.alike(did, [
    'session suspend',
    'swarm suspend',
    'extension suspend',
    'lan suspend',
    'nearby: no network',
    'store suspend',
    'idle'
  ])
})

test('the app is back only once the extension is, and the next suspend waits for it', async (t) => {
  const extension = later()
  const { did, lifecycle } = rig(t, { 'extension resume': () => extension.promise }, { wait: 1000 })
  await lifecycle.suspend()
  did.length = 0
  const resuming = lifecycle.resume()
  const suspending = (async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
    return lifecycle.suspend()
  })()
  await new Promise((resolve) => setTimeout(resolve, 50))
  t.alike(did, ['store resume', 'lan resume', 'swarm resume', 'extension resume', 'session resume'])
  extension.resolve()
  await resuming
  await await suspending
  t.alike(did.slice(5), [
    'resumed',
    'session suspend',
    'swarm suspend',
    'extension suspend',
    'lan suspend',
    'store suspend',
    'idle'
  ])
})

test('a suspend that outlives its wait: the store suspends, and the resume waits for the swarm', async (t) => {
  const swarm = later()
  const { did, lifecycle } = rig(
    t,
    { 'swarm suspend': () => swarm.promise },
    { wait: 1, lan: false }
  )
  await lifecycle.suspend()
  t.alike(did, ['session suspend', 'swarm suspend', 'extension suspend', 'store suspend', 'idle'])
  const resuming = lifecycle.resume()
  await new Promise((resolve) => setTimeout(resolve, 20))
  t.is(did.length, 5, 'nothing resumes under a swarm still suspending')
  swarm.resolve()
  await resuming
  t.alike(did.slice(5), [
    'store resume',
    'swarm resume',
    'extension resume',
    'session resume',
    'resumed'
  ])
})

test('an extension that never comes back does not hold the app', async (t) => {
  const { did, lifecycle } = rig(
    t,
    { 'extension resume': () => new Promise(() => {}) },
    { wait: 1 }
  )
  await lifecycle.suspend()
  await lifecycle.resume()
  t.is(did.at(-1), 'resumed', 'back after the wait')
  did.length = 0
  await lifecycle.suspend()
  t.is(did.at(-1), 'idle', 'and it goes to the background again')
})

test('back before the suspend ends: never idle', async (t) => {
  const store = later()
  const { did, lifecycle } = rig(t, { 'store suspend': () => store.promise })
  const suspending = lifecycle.suspend()
  const resuming = lifecycle.resume()
  store.resolve()
  await suspending
  await resuming
  t.absent(did.includes('idle'))
  t.is(did.at(-1), 'resumed')
})
