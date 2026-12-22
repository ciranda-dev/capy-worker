const { secretsOf } = require('./feedback')
const { setCallLimit } = require('./seats')

module.exports = function settingsMessages({
  session,
  mirror,
  relays,
  network,
  bootstrapNodes,
  lan,
  feedback,
  sealer,
  announce,
  reply,
  endRecordings
}) {
  const bootstrapStatus = () => ({
    type: 'bootstrap',
    ...bootstrapNodes.status(),
    nearby: lan?.status() ?? null
  })
  return {
    privacy: (msg) => {
      session.setPrivacy(msg)
    },
    'set-status': async (msg) => {
      await session.requireAccount().readState.setStatus({
        status: msg.status,
        until: msg.until === undefined ? 0 : msg.until
      })
    },
    'blind-peers': async (msg) => {
      if (msg.push !== undefined) mirror.setPushKeys(msg.push)
      if (msg.watch !== undefined) mirror.setWatchPushKeys(msg.watch)
      if (msg.voip !== undefined) mirror.setVoipPushKeys(msg.voip)
      await mirror.setKeys(msg.keys)
      reply({ type: 'blind-peers', peers: mirror.status() })
    },
    'get-blind-peers': () => {
      reply({ type: 'blind-peers', peers: mirror.status() })
    },
    'get-push-topics': async () => {
      reply({
        type: 'push-topics',
        topics: await session.requireAccount().roomList.getPushTopics()
      })
    },
    'get-sync': () => {
      reply({ type: 'sync', ...session.requireAccount().refresher.syncStatus() })
    },
    'blind-relays': (msg) => {
      reply({ type: 'blind-relays', count: relays ? relays.setKeys(msg.keys) : 0 })
    },
    'get-network': () => {
      reply({ type: 'network', ...network.status() })
    },
    'test-network': async () => {
      reply({ type: 'network', ...(await network.test()) })
    },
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
    'get-bootstrap': () => {
      reply(bootstrapStatus())
    },
    'add-bootstrap': async (msg) => {
      await bootstrapNodes.add(msg.text)
      reply(bootstrapStatus())
    },
    'remove-bootstrap': async (msg) => {
      await bootstrapNodes.remove(msg.node)
      reply(bootstrapStatus())
    },
    'set-bootstrap-mode': async (msg) => {
      await bootstrapNodes.setMode(msg.mode)
      reply(bootstrapStatus())
    },
    'test-bootstrap-node': async (msg) => {
      reply({ type: 'bootstrap-node', ...(await bootstrapNodes.test(msg.node)) })
    },
    'feedback-key': (msg) => {
      feedback.setKey(msg.key)
    },
    'call-limit': (msg) => {
      setCallLimit(msg.limit, { force: msg.force === true })
    },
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
    attach: async () => {
      await endRecordings('attach')
      if (announce) await announce()
    },
    'window-closed': async () => {
      await endRecordings('window-closed')
    }
  }
}
