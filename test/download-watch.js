// A model download's patience: when it says it's still looking for a source, and when
// it gives up. The clock is passed in, so nothing here waits; the SDK is not involved
const test = require('brittle')
const { DownloadWatch, LOOKING_FOR, GIVE_UP, NO_SOURCE } = require('../workers/lib/download-watch')

test('should say it is still looking after 20 s without a byte', (t) => {
  const watch = new DownloadWatch()
  watch.start(0)
  t.is(LOOKING_FOR, 20000)
  t.is(watch.tick(19999), null, 'not yet')
  t.is(watch.tick(20000), 'waiting')
  t.is(watch.tick(40000), null, 'said once')
  t.is(watch.any, false, 'nothing came')
})

test('should give up after two minutes without a byte, once', (t) => {
  const watch = new DownloadWatch()
  watch.start(0)
  t.is(watch.tick(LOOKING_FOR), 'waiting', 'first it says it is looking')
  t.is(watch.tick(GIVE_UP - 1), null)
  t.is(watch.tick(GIVE_UP), 'giveup')
  t.is(watch.tick(GIVE_UP + 5000), null, 'said once')
  t.is(watch.progress(GIVE_UP + 6000), false, 'given up is given up')
})

test('should lift "still looking" when a byte arrives', (t) => {
  const watch = new DownloadWatch()
  watch.start(0)
  t.is(watch.tick(LOOKING_FOR), 'waiting')
  t.is(watch.progress(LOOKING_FOR + 1000), true, 'a byte came: stop saying it')
  t.is(watch.progress(LOOKING_FOR + 2000), false, 'not looking any more')
  t.is(watch.any, true)
  t.is(watch.tick(LOOKING_FOR + 2000), null)
  t.is(watch.tick(LOOKING_FOR * 2 + 2000), 'waiting', 'quiet again: looking again')
})

test('should count from the limits it is given, and start over', (t) => {
  const watch = new DownloadWatch({ lookingFor: 100, giveUp: 300 })
  watch.start(0)
  t.is(watch.tick(100), 'waiting')
  t.is(watch.tick(300), 'giveup')
  t.is(watch.progress(301), false)
  watch.start(1000)
  t.is(watch.gaveUp, false, 'a new download gets its own patience')
  t.is(watch.any, false)
  t.is(watch.tick(1100), 'waiting')
})

test('should carry the words the window shows when it gives up', (t) => {
  t.ok(NO_SOURCE.startsWith("Couldn't reach QVAC's network from here."))
  t.ok(NO_SOURCE.includes('firewall'))
})
