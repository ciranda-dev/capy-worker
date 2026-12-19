const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Protomux = require('protomux')
const createTestnet = require('hyperdht/testnet')
const Feedback = require('../../workers/lib/feedback')
const Inbox = require('../../workers/lib/inbox')
const { PROTOCOL, LIMITS, reportEncoding, jsonUpTo } = Feedback

// Short waits, so a test sees several retries in a second
const FAST = { retry: 50, maxRetry: 200, connectTimeout: 5000, ackTimeout: 400 }

const SHOT = { type: 'image/png', data: b4a.toString(crypto.randomBytes(300), 'base64') }

// A socket that only says 'open' and 'close', for a DHT the test makes up
function fakeSocket() {
  const handlers = new Map()
  const add = (name, fn) => handlers.set(name, [...(handlers.get(name) || []), fn])
  return {
    on: add,
    once: add,
    emit(name) {
      for (const fn of handlers.get(name) || []) fn()
    }
  }
}

async function network(t) {
  const testnet = await createTestnet(3, t.teardown)
  return () => {
    const dht = testnet.createNode()
    t.teardown(() => dht.destroy({ force: true }), { order: 1 })
    return dht
  }
}

async function startInbox(t, node, { dir, limits } = {}) {
  dir = dir || (await t.tmp())
  const inbox = new Inbox(node(), dir, { limits })
  await inbox.listen()
  t.teardown(() => inbox.close(), { order: 0 })
  return inbox
}

// A hand-made peer on the inbox's protocol: a modified client, or a fake inbox
function channelOn(
  socket,
  { onreport = () => {}, onack = () => {}, ack = jsonUpTo(LIMITS.ack) } = {}
) {
  const mux = Protomux.from(socket)
  const channel = mux.createChannel({
    protocol: PROTOCOL,
    messages: [
      { encoding: reportEncoding, onmessage: (report) => onreport(report, channel) },
      { encoding: ack, onmessage: (answer) => onack(answer, channel) }
    ]
  })
  channel.open()
  return channel
}

const newId = () => b4a.toString(crypto.randomBytes(16), 'hex')

// What network.js summary() says, as a report takes it
function aSummary(extra = {}) {
  return {
    status: 'limited',
    reason: 'nat',
    relay: true,
    nat: 'random',
    firewalled: true,
    randomized: true,
    version: '6.34.1',
    port: 49737,
    peers: 3,
    connections: {
      direct: 2,
      relayed: 1,
      failed: 2,
      punches: { consistent: 0, random: 4, open: 1, tryLater: 2 },
      relaying: { attempts: 1, successes: 1, aborts: 0 },
      connects: { attempted: 6, opened: 3, accepted: 1 },
      failures: [
        { code: 'RELAY_ABORTED', at: 20, relay: true, retry: null },
        {
          code: 'HOLEPUNCH_DOUBLE_RANDOMIZED_NATS',
          at: 10,
          relay: false,
          retry: { relay: true, opened: true }
        }
      ]
    },
    calls: [
      { level: 'good', rtt: 42, lost: 0, jitter: 3, relayed: false },
      { level: 'poor', rtt: 500, lost: 12.5, jitter: 60, relayed: true }
    ],
    callLog: null,
    ...extra
  }
}

module.exports = { FAST, SHOT, fakeSocket, network, startInbox, channelOn, newId, aSummary }
