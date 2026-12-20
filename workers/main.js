// Based on Holepunch's hello-pear-worker (Apache-2.0), changed by Ciranda: see NOTICE.
const { performance } = require('perf_hooks')
const FramedStream = require('framed-stream')
const { isBareKit, platform, arch } = require('which-runtime')
const { survive } = require('./lib/survive')

const pipe = new FramedStream(Bare.IPC)
let booted = false
survive({
  on: (event, fn) => Bare.on(event, fn),
  report: (entry) => {
    const type = isBareKit && !booted ? 'worker-failed' : 'worker-error'
    if (!pipe.destroyed) pipe.write(JSON.stringify({ type, ...entry }))
  },
  log: (line) => console.error(line),
  exit: (code) => Bare.exit(code),
  booted: () => booted || isBareKit
})

const PearRuntime = require('pear-runtime')
const Hyperswarm = require('hyperswarm')
const ProtomuxWakeup = require('protomux-wakeup')
const Corestore = require('corestore')
const goodbye = require('graceful-goodbye')
const debounce = require('debounceify')
const fs = require('bare-fs')
const path = require('bare-path')
const os = require('bare-os')
const dir = require('bare-storage')
const Session = require('./lib/session')
const Mirror = require('./lib/blind')
const { BigFiles } = require('./lib/bigfiles')
const { Reclaim } = require('@ciranda/tombstone')
const { Relays } = require('./lib/relays')
const { BootstrapNodes } = require('./lib/bootstrap')
const { SWARM_MAX_PEERS } = require('./lib/peers')
const { Rate } = require('./lib/rate')
const Feedback = require('./lib/feedback')
const Network = require('./lib/network')
const createIPCHandler = require('./lib/ipc')
const { Sealer } = require('./lib/seal')
const { DeviceFile } = require('./lib/devicefile')
const { WordsFile } = require('./lib/words')
const { legacyName } = require('./lib/devices')
const { Updates } = require('./lib/updates')
const { manifestReady, skipRejected } = require('./lib/phone-ota')
const logged = require('./lib/logged')
const { watchParent, aliveOf } = require('./lib/orphan')
const { redact } = require('./lib/redact')
const { bootFailure } = require('./lib/bootfail')
const { watchBacklog } = require('./lib/backlog')
const optional = require('./lib/optional')
const McpBridge = require('./lib/mcp-bridge')

const argv = (index) => Bare.argv[index + (isBareKit ? 0 : 2)]

const updaterConfig = {
  updates: argv(0) !== 'false',
  version: argv(1),
  upgrade: argv(2),
  name: argv(3),
  dir: argv(4) || dir.persistent(),
  app: argv(5)
}

const storeDir = path.join(updaterConfig.dir, 'pear-runtime', 'corestore')
const store = new Corestore(storeDir)
let storeError = null
store.ready().catch((err) => {
  storeError = err
  console.error('the store did not open:', redact(String(err?.message ?? err)))
})
const relays = new Relays()
const bootstrapNodes = new BootstrapNodes(path.join(updaterConfig.dir, 'bootstrap-nodes.json'))
const swarm = new Hyperswarm({
  relayThrough: relays.through,
  maxPeers: SWARM_MAX_PEERS,
  bootstrap: bootstrapNodes.bootstrap
})
const write = (message) => pipe.write(JSON.stringify(message))
const nearbySaid = (err) => console.error('nearby network:', redact(String(err?.message ?? err)))
let lan = null
// only here: a phone binary built before nearby has no bare-dgram to load
if (bootstrapNodes.active.mode === 'nearby') {
  const { Lan, feed } = require('./lib/lan')
  lan = new Lan()
  feed(swarm, lan)
} else if (bootstrapNodes.active.mode === 'public' && !isBareKit) {
  // a phone needs the multicast entitlement and lock first
  const { Fallback } = require('./lib/lan')
  lan = new Fallback(swarm, { bootstrap: bootstrapNodes.bootstrap })
}
if (lan) {
  lan.on('warning', nearbySaid)
  lan.on('change', () => write({ type: 'nearby', ...lan.status() }))
  lan.open().catch(nearbySaid)
}
watchBacklog(swarm, {
  onclose: (socket, { received, waited }) =>
    console.error(`closed a connection that read nothing: ${received} bytes in, ${waited} ms`)
})
const UPDATE_CHECK_WITHIN = 5 * 60 * 1000
const pear = new PearRuntime({
  ...updaterConfig,
  swarm,
  store,
  delay: UPDATE_CHECK_WITHIN,
  skipUpdate: () => updates.skip()
})
pear.on('minver-required', () => pipe.write('minver-required'))

const update = { state: null, progress: null, version: null }
let sent = { percent: -1, at: 0 }
const updates = isBareKit
  ? phoneUpdates(pear)
  : new Updates({
      pear,
      platform,
      host: platform + '-' + arch,
      dir: updaterConfig.dir,
      // in dev main passes no app path, which arrives as the word 'null'
      app: ['null', 'undefined', ''].includes(updaterConfig.app) ? null : updaterConfig.app,
      name: updaterConfig.name,
      version: updaterConfig.version,
      release: os.release(),
      env: {
        SNAP: os.getEnv('SNAP'),
        FLATPAK_ID: os.getEnv('FLATPAK_ID'),
        APPIMAGE: os.getEnv('APPIMAGE')
      },
      onstatus: (status) => write({ type: 'update-status', ...status }),
      onwatch: follow,
      refind: async () => {
        if (!updateTopic) return
        await updateTopic.refresh({ client: true, server: false })
        await swarm.flush()
      },
      online: () => swarm.dht.online !== false,
      onstall: (stall) => write({ type: 'update-stall', ...stall }),
      enabled: updaterConfig.updates,
      onoffer: (version) => offered(version),
      onreplace: () => {
        update.state = 'updating'
        update.progress = null
        sent = { percent: -1, at: 0 }
        pipe.write('updating')
      }
    })
updates.watch(pear.updater)
updates.place().catch((err) => console.error('update place:', err.message))
const bigDir = path.join(pear.storage, 'big-files')
const bigStore = isBareKit ? null : new Corestore(bigDir)
const bigReclaim = isBareKit
  ? null
  : new Reclaim(bigStore, {
      dir: bigDir,
      file: path.join(pear.storage, 'reclaim-big-files.json'),
      onerror: reclaimFailed
    })
const bigFiles = isBareKit
  ? null
  : new BigFiles(bigStore, {
      reclaim: bigReclaim,
      dir: bigDir,
      relayed: (socket) => network.relayed(socket),
      blind: (publicKey) => mirror.hasPeer(publicKey)
    })
bigStore
  ?.ready()
  .then(() => bigFiles.ready())
  .then(() => bigReclaim.ready())
  .catch((err) => console.error('big files unavailable:', redact(String(err?.message ?? err))))
const wakeup = new ProtomuxWakeup()
// Hyperswarm can still hand over a connection after destroy, while the store is closing
swarm.on('connection', (connection) => {
  connection.on('error', noop) // a peer that quits resets the socket (ECONNRESET)
  if (store.closing) return
  store.replicate(connection)
  wakeup.addStream(connection)
})
const updateTopic =
  updaterConfig.updates !== false
    ? swarm.join(pear.updater.drive.core.discoveryKey, {
        client: true,
        server: false
      })
    : null

const mirror = new Mirror(swarm.dht, store.namespace('blind-peering'), {
  skipCore: (core) => bigFiles !== null && bigFiles.has(core.discoveryKey),
  wakeup
})
const network = new Network(swarm, {
  relays,
  lan,
  version: require('hyperdht/package').version,
  onchange: (status) => write({ type: 'network', ...status }),
  ontrouble: (trouble) => write({ type: 'network-trouble', ...trouble }),
  onroute: () => bigFiles?.reroute()
})
const feedback = new Feedback(swarm.dht, path.join(pear.storage, 'feedback'), {
  env: { bare: Bare.version, pearRuntime: runtimeVersion() },
  network: () => summary()
})
feedback.on('reports', (status) => write({ type: 'feedback-reports', ...status }))
feedback.ready().catch((err) => console.error('feedback:', err.message))
const secureDir = path.join(pear.storage, 'secure-rooms')
const keysDir = path.join(pear.storage, 'message-keys')
const clearedDir = path.join(pear.storage, 'cleared-files')
const eraseDir = path.join(pear.storage, 'erasing')
const peersDir = path.join(pear.storage, 'known-peers')
const backgroundsDir = path.join(pear.storage, 'backgrounds')
const recordingsDir = path.join(pear.storage, 'recordings')
const calendarsDir = path.join(pear.storage, 'calendars')
const aiToolsDir = path.join(pear.storage, 'ai-tools')
// here, not in the AI worker, which may never run
const myNotesDir = path.join(pear.storage, 'my-notes')
const dataDirs = [
  ...['ask', 'chapters', 'minutes'].map((name) => path.join(pear.storage, name)),
  peersDir,
  backgroundsDir,
  recordingsDir,
  calendarsDir,
  aiToolsDir,
  myNotesDir
]
fs.promises
  .rm(path.join(pear.storage, 'voice-filter'), { recursive: true, force: true })
  .catch(noop)
const sealer = new Sealer(write)
const wordsFile = new WordsFile(pear.storage, { sealer, seal: true })
const deviceFile = new DeviceFile(path.join(pear.storage, 'device-identity.json'), sealer)
const reclaim = new Reclaim(store, {
  dir: storeDir,
  file: path.join(pear.storage, 'reclaim.json'),
  onfreed: (freed) => write({ type: 'disk-freed', ...freed }),
  onerror: reclaimFailed
})
store
  .ready()
  .then(() => reclaim.ready())
  .catch(noop)
const extension = optional('capy-enterprise')
const session = new Session(store, swarm, wordsFile, {
  preview: isBareKit ? phonePreview : require('./previews'),
  linkPreview: require('./web'),
  mirror,
  wakeup,
  secureDir,
  unbackup: (dir) => write({ type: 'backup-exclude', dir }),
  sealer,
  keysDir,
  clearedDir,
  eraseDir,
  dataDirs,
  peersDir,
  purgeRoom: bigFiles ? (base) => bigFiles.purgeRoom(base) : null,
  device: { platform: os.platform() },
  hostNames: isBareKit ? [] : hostNames(),
  relayed: (socket) => network.relayed(socket),
  bigFiles,
  reclaim,
  deviceFile,
  backgroundsDir,
  background: isBareKit ? null : require('./backgrounds'),
  recordingsDir,
  calendarsDir,
  myNotesDir,
  extension,
  relays,
  dhtBootstrap: bootstrapNodes.bootstrap,
  // the worker's own version, the same on desktop and phone, unlike each app's
  release: require('../package').version
})
const mcp = isBareKit
  ? null
  : new McpBridge(session, {
      dir: updaterConfig.dir,
      data: aiToolsDir,
      pipes: platform === 'win32' ? '\\\\.\\pipe' : null
    })
mcp?.on('change', (state) => write({ type: 'ai-tools', ...state }))
mcp?.ready().catch(logged('ai tools'))
function summary() {
  return {
    ...network.summary(),
    calls: session.account?.callState.qualitySummary() ?? [],
    callLog: session.account?.callState.callDiagnostics() ?? null
  }
}
const identityMessage = (me) =>
  me
    ? { type: 'identity', state: session.state, me, enterprise: session.enterprise }
    : {
        type: 'identity',
        state: session.state === 'linking' ? 'linking' : 'none',
        enterprise: session.enterprise,
        ...(session.wordsLocked ? { wordsLocked: true } : {})
      }
const pushRooms = debounce(async () => {
  const account = session.account
  if (account && account.opened && !account.closing) {
    write({ type: 'rooms', rooms: await account.roomList.getRooms() })
    const count = account.roomList.takeUnreadable()
    if (count) write({ type: 'secure-unreadable', count })
  }
})
const sayBlobServer = () => {
  const server = session.account?.blobServer
  if (server) write({ type: 'blob-server', origin: server.origin })
}
const refusedWriters = new Map()
require('./events')(session, {
  write,
  identityMessage,
  pushRooms,
  sayBlobServer,
  refusedWriters
})

console.log('Application storage:', pear.storage)

function follow(updater) {
  const current = () => updates.updater === updater
  const over = updates.watchdog.status().step === 'restart' || updates.replaced === true
  const base = update.state === 'updating' && !over ? update.progress?.percent || 0 : 0
  updater.on('error', console.error)
  updater.on('updating', () => {
    if (!current()) return
    update.state = 'updating'
    pipe.write('updating')
  })
  const updateRate = new Rate()
  updater.on('updating-progress', (stats) => {
    if (!current()) return
    const download = stats?.download || {}
    const progress = download.progress || 0
    const percent = Math.floor(base + progress * (100 - base))
    const bytes = download.bytes || 0
    const total = progress > 0 && !base ? Math.round(bytes / progress) : 0
    const now = performance.now()
    const { speed, left } = updateRate.read(bytes, total, now)
    if (percent === sent.percent && now - sent.at < 500) return
    sent = { percent, at: now }
    update.progress = {
      type: 'update-progress',
      percent,
      bytes,
      total,
      speed: speed || 0,
      left,
      peers: stats?.peers || 0
    }
    write(update.progress)
  })
  updater.on('updated', () => {
    if (!current() || !isBareKit) return
    offered(updater.nextVersion)
  })
}

function offered(version) {
  update.state = 'updated'
  update.version = version || null
  if (update.version) write({ type: 'update-version', version: update.version })
  pipe.write('updated')
}

const SUSPEND_WAIT = 5000
if (isBareKit) {
  const inCall = new Set()
  session.on('call', (roomId, people) => {
    if (people.some((person) => person.me)) inCall.add(roomId)
    else inCall.delete(roomId)
  })
  session.on('identity', (me) => {
    if (!me) inCall.clear()
  })
  let suspended = false
  let swarmSuspended = Promise.resolve()
  let lifecycle = Promise.resolve()
  const then = (step, label) => {
    lifecycle = lifecycle.then(step).catch((err) => console.error(label + ':', err.message))
  }
  Bare.on('suspend', () => {
    if (inCall.size > 0) {
      Bare.resume()
      return
    }
    if (suspended) return
    suspended = true
    write({ type: 'suspended' })
    then(async () => {
      await session.suspend()
      swarmSuspended = swarm.suspend().catch((err) => console.error('swarm suspend:', err.message))
      const extensionSuspended = session
        .suspendSwarms()
        .catch((err) => console.error('extension suspend:', err.message))
      let waited = null
      const wait = new Promise((resolve) => {
        waited = setTimeout(resolve, SUSPEND_WAIT)
      })
      await Promise.race([Promise.all([swarmSuspended, extensionSuspended]), wait])
      clearTimeout(waited)
      await lan?.suspend().catch(nearbySaid)
      await store.suspend()
      if (suspended) Bare.idle()
    }, 'suspend')
  })
  Bare.on('resume', () => {
    if (!suspended) return
    suspended = false
    then(async () => {
      await swarmSuspended
      await store.resume()
      await lan?.resume().catch(nearbySaid)
      // not waited for: the extension orders its own suspend and resume
      session.resumeSwarms().catch((err) => console.error('extension resume:', err.message))
      await swarm.resume()
      if (await session.resume()) sayBlobServer()
      write({ type: 'resumed' })
    }, 'resume')
  })
}

goodbye(async () => {
  updates.close()
  if (pushRooms.running) await pushRooms.running
  await mirror.close()
  await feedback.close()
  network.close()
  await mcp?.close().catch(logged('ai tools'))
  await session.close()
  wakeup.destroy()
  await reclaim.close()
  sealer.close()
  await bigFiles?.close()
  await swarm.destroy()
  await lan?.close().catch(nearbySaid)
  await pear.close()
  await bigReclaim?.close()
  await bigFiles?.store.close()
  await store.close()
  pipe.destroy()
})

const LEAVE_MS = 10000
let stopping = false
function stop() {
  stopping = true
  goodbye.exit()
}
if (!isBareKit) {
  const leave = (why) => {
    if (stopping) return
    stopping = true
    console.error('the app is gone (' + why + '): stopping')
    const cutoff = setTimeout(() => Bare.exit(0), LEAVE_MS)
    cutoff.unref?.()
    goodbye.exit()
  }
  watchParent({ pipe, ppid: () => os.ppid(), alive: aliveOf(os.kill), gone: leave })
}

pipe.on(
  'data',
  createIPCHandler({
    session,
    pear,
    updates,
    mirror,
    relays,
    network,
    bootstrapNodes,
    lan,
    feedback,
    sealer,
    write: (data) => pipe.write(data),
    exit: stop,
    announce,
    mcp
  })
)

pipe.write('Hello from worker')

announce({ boot: true })

function announce({ boot = false } = {}) {
  return session
    .ready()
    .then(() => updates.ready)
    .then(() => {
      if (!isBareKit) write({ type: 'update-status', ...updates.status() })
      write(identityMessage(session.me))
      if (boot) {
        booted = true
        write({ type: 'booted', version: updaterConfig.version })
      }
      if (!boot && isBareKit) write({ type: 'update-status', ...updates.status() })
      if (!boot && update.state) {
        if (update.version) write({ type: 'update-version', version: update.version })
        pipe.write(update.state)
        if (update.state === 'updating' && update.progress) write(update.progress)
      }
      const linking = !boot && session.linkStatus()
      if (linking) write({ type: 'link-status', ...linking })
      if (!session.me) return
      sayBlobServer()
      const account = session.account
      if (!boot && account && account.opened && !account.closing) account.refresher.resend()
      pushRooms()
        .then(() => {
          if (!boot) for (const message of refusedWriters.values()) write(message)
        })
        .catch(logged('rooms after attach'))
    })
    .catch((err) => {
      if (booted) {
        write({ type: 'error', message: err.message })
        return
      }
      const failure = bootFailure(err, storeError)
      console.error('the worker could not start (' + failure.reason + '):', failure.message)
      write({ type: 'boot-failed', ...failure })
    })
}

function runtimeVersion() {
  return isBareKit
    ? require('pear-mobile/package').version
    : require('pear-runtime/package').version
}

function hostNames() {
  try {
    const name = os.hostname()
    return [name, legacyName(name)]
  } catch {
    return []
  }
}

function phonePreview(source, type) {
  let previewOf
  try {
    previewOf = require('./previews')
  } catch (err) {
    console.error('previews:', err.message)
    return Promise.resolve({})
  }
  return previewOf(source, type)
}

function phoneUpdates(pear) {
  return {
    updater: pear.updater,
    watchdog: { status: () => ({ step: null }) },
    status: () => ({
      phone: true,
      version: updaterConfig.version,
      state: update.state,
      next: update.version,
      progress: update.state === 'updating' ? update.progress : null
    }),
    async apply() {
      if (!(await manifestReady(pear.updater, platform + '-' + arch))) {
        return { ok: false, reason: 'not-ready' }
      }
      await pear.updater.applyUpdate()
      return { ok: true }
    },
    watch(updater) {
      follow(updater)
    },
    place: () => Promise.resolve(),
    skip: () => skipRejected(pear.updater, updaterConfig.dir),
    close() {}
  }
}

function reclaimFailed(err, what) {
  logged(what === 'file' ? 'reclaim keep' : 'reclaim')(err)
}

function noop() {}
