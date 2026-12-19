const test = require('brittle')
const { lookAgain, AGAIN, Missing, MISSING } = require('../workers/lib/discovery')

// A swarm's discovery that counts its refreshes; the second one fails, as on a closing swarm
function fakeDiscovery() {
  return {
    refreshes: 0,
    refresh() {
      this.refreshes++
      return this.refreshes === 2 ? Promise.reject(new Error('swarm destroyed')) : Promise.resolve()
    }
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('should look a room up again in its first minute', (t) => {
  t.alike(AGAIN, [5000, 20000, 60000], 'after 5 s, 20 s and a minute')
  t.ok(
    AGAIN.every((ms) => ms < 10 * 60 * 1000),
    "all before Hyperswarm's own look again, 10 minutes after joining"
  )
})

test('should refresh the discovery after each delay, a failed refresh included', async (t) => {
  const discovery = fakeDiscovery()
  lookAgain(discovery, [10, 30, 50])
  await sleep(20)
  t.is(discovery.refreshes, 1)
  await sleep(60)
  t.is(discovery.refreshes, 3, 'the one that failed (the second) changed nothing')
})

test('should stop looking once the room closes', async (t) => {
  const discovery = fakeDiscovery()
  const stop = lookAgain(discovery, [10, 60])
  await sleep(30)
  stop()
  await sleep(60)
  t.is(discovery.refreshes, 1, 'the second never ran')
})

test('should look again while someone in the call has no link here (1.0.18)', (t) => {
  t.alike(MISSING, [10000, 20000, 30000], 'after 10 s, 20 s more, then every 30 s')
  t.ok(
    MISSING.every((ms) => ms >= 10000 && ms < 10 * 60 * 1000),
    "never sooner than 10 s apart, and long before Hyperswarm's own 10 minutes"
  )
  let looks = 0
  const missing = new Missing(() => looks++, [10, 20, 30])
  missing.tick(false, 0)
  missing.tick(true, 100) // someone in the call has no link here
  missing.tick(true, 109)
  t.is(looks, 0, 'not at once: the swarm may still be dialing them')
  missing.tick(true, 110)
  t.is(looks, 1, 'the first look')
  missing.tick(true, 129)
  t.is(looks, 1)
  missing.tick(true, 130)
  missing.tick(true, 160)
  missing.tick(true, 190)
  t.is(looks, 4, 'then 20 ms on, then every 30')

  missing.tick(false, 200) // linked now, or gone from the call
  missing.tick(true, 205)
  missing.tick(false, 210)
  missing.tick(true, 300)
  missing.tick(true, 309)
  t.is(looks, 4, 'nobody missing for a while: the steps start again')
  missing.tick(true, 310)
  t.is(looks, 5)

  const now = new Missing(() => looks++)
  t.is(now.delays, MISSING)
  now.tick(true) // the clock's time
  t.ok(now.next > Date.now() + MISSING[0] - 1000, 'the first look is the first delay away')
})
