const test = require('brittle')
const createIPCHandler = require('../workers/lib/ipc')
const { worker } = require('./helpers/updates')
const { STALL_MS } = require('../workers/lib/stall')

test('the pipe applies, skips the chain and says the status of a real Updates', async (t) => {
  const w = await worker(t)
  const written = []
  const handle = createIPCHandler({
    session: {},
    pear: { ready: () => Promise.resolve() },
    updates: w.updates,
    write: (message) => written.push(message),
    exit: () => {},
    log: () => {},
    warn: () => {}
  })
  const replies = () =>
    written.filter((m) => typeof m === 'string' && m.startsWith('{')).map(JSON.parse)

  await handle(JSON.stringify({ type: 'get-update-status' }))
  t.alike(replies().pop(), { type: 'update-status', ...w.updates.status() })

  await handle('pear:applyUpdate')
  const failed = replies().pop()
  t.is(failed.type, 'update-failed')
  t.is(failed.reason, 'not-ready', 'nothing downloaded yet, said in words')

  await handle(JSON.stringify({ type: 'update-chain-skip' }))
  t.absent(
    replies().some((m) => m.type === 'error'),
    'the chain is skipped without an error'
  )

  w.updater.emit('updating')
  const quiet = async (ms) => {
    for (let i = 0; i < ms; i += 10000) await w.advance(10000)
  }
  await quiet(STALL_MS - 10000)
  await handle(JSON.stringify({ type: 'system-resume' }))
  await quiet(STALL_MS - 10000)
  t.is(w.updates.status().stall.stalled, false, 'a wake starts the quiet wait again')
  await quiet(10000)
  t.is(w.updates.status().stall.stalled, true)

  await w.stage('1.0.8')
  await handle('pear:applyUpdate')
  t.ok(written.includes('pear:updateApplied'), 'the new version is in place')
})
