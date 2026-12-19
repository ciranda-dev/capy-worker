const { secretsOf } = require('./feedback')
const { setCallLimit } = require('./seats')

module.exports = function settingsMessages({
  session,
  mirror,
  relays,
  network,
  feedback,
  sealer,
  announce,
  reply,
  endRecordings
}) {
  return {
    privacy: (msg) => {
      session.setPrivacy(msg)
    },
    // The status you picked ('active', 'away', 'busy' or, 1.0.12, 'invisible') and
    // when it ends. Nothing else sets it: since 1.0.11 Capy never makes anyone Away by
    // itself, so the 'set-idle' a view before it sent is no message at all and changes nothing
    'set-status': async (msg) => {
      await session.requireAccount().readState.setStatus({
        status: msg.status,
        until: msg.until === undefined ? 0 : msg.until
      })
    },
    // Blind peers: main sends the app's keys at boot; the answer, and get-blind-peers,
    // say how much each one holds (for logs and tests: nothing shows it)
    // `push`, which of them forward pushes (blind.js setPushKeys); capy-watch:
    // `watch`, which forward a watch's (setWatchPushKeys), none until it names them
    'blind-peers': async (msg) => {
      if (msg.push !== undefined) mirror.setPushKeys(msg.push)
      if (msg.watch !== undefined) mirror.setWatchPushKeys(msg.watch)
      await mirror.setKeys(msg.keys)
      reply({ type: 'blind-peers', peers: mirror.status() })
    },
    'get-blind-peers': () => {
      reply({ type: 'blind-peers', peers: mirror.status() })
    },
    // Push (push.js): this identity's topics in each room that may wake a phone
    'get-push-topics': async () => {
      reply({
        type: 'push-topics',
        topics: await session.requireAccount().roomList.getPushTopics()
      })
    },
    // Where this device stands with its rooms, for a phone's "Catching up"
    'get-sync': () => {
      reply({ type: 'sync', ...session.requireAccount().refresher.syncStatus() })
    },
    // Blind relays: main sends the app's keys at boot; the answer says how many are in use
    'blind-relays': (msg) => {
      reply({ type: 'blind-relays', count: relays ? relays.setKeys(msg.keys) : 0 })
    },
    // Settings → Network: what this device's DHT node knows of its network, a test that
    // pings a few DHT nodes, and the same pushed while the tab is open (watch to unwatch)
    'get-network': () => {
      reply({ type: 'network', ...network.status() })
    },
    'test-network': async () => {
      reply({ type: 'network', ...(await network.test()) })
    },
    // The lobby's "Your connection", its Test and the call's card alone: a test
    // that looks like a call to the room's people online, at the call's rates the window says
    // (`shape`); `fresh: false` takes the last one while it's recent (network.js callTest)
    'test-connection': async (msg) => {
      const account = session.requireAccount()
      const shape = msg.shape && typeof msg.shape === 'object' ? msg.shape : null
      const result = await network.callTest(
        String(msg.roomId),
        () => account.callState.probeRoom(msg.roomId, shape),
        { fresh: msg.fresh !== false }
      )
      reply({ type: 'connection-test', ref: msg.ref, roomId: msg.roomId, ...result })
    },
    'watch-network': () => {
      network.watch()
      reply({ type: 'network', ...network.status() })
    },
    'unwatch-network': () => {
      network.unwatch()
    },
    // Feedback and bug reports to the team: main sends the app's inbox key at boot;
    // the window asks what a report would say (its preview), sends it, and lists yours.
    // The report is redacted again here, with what this device knows, before it's sealed
    'feedback-key': (msg) => {
      feedback.setKey(msg.key)
    },
    // A lower call limit for an e2e scenario (seats.js); main alone sends it, and
    // only when the e2e harness set CAPY_E2E_CALL_LIMIT
    'call-limit': (msg) => {
      setCallLimit(msg.limit, { force: msg.force === true })
    },
    // Main's answer to a seal or an open of a secure room's file; main alone sends it
    sealed: (msg) => {
      sealer?.answer(msg)
    },
    'feedback-preview': async (msg) => {
      const report = feedback.prepare(msg.report, await secretsOf(session))
      reply({ type: 'feedback-preview', ref: msg.ref, report })
    },
    'feedback-send': async (msg) => {
      const auto = msg.auto === true
      const sent = await feedback.send(msg.report, await secretsOf(session), { auto })
      reply({ type: 'feedback-sent', ref: msg.ref, ...sent })
    },
    'get-feedback': () => {
      reply({ type: 'feedback-reports', ...feedback.status() })
    },
    // A window opened while the worker runs (a reload or a crash's too): what the worker
    // said at boot, again, once what the page before it recorded has ended
    attach: async () => {
      await endRecordings('attach')
      if (announce) await announce()
    },
    // Main says the window closed, while the app goes on (macOS)
    'window-closed': async () => {
      await endRecordings('window-closed')
    }
  }
}
