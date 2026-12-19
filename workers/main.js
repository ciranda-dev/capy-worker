// Its structure comes from Holepunch's hello-pear-worker (Apache License 2.0), changed by
// Ciranda: see NOTICE.
// One worker for every Capy: the desktop runs it as Electron's Bare sidecar, and the
// phones (capy-mobile, a copy of this folder) as react-native-bare-kit's worklet, as
// hello-pear-worker is one worker for hello-pear-electron and hello-pear-react-native. The switch is
// the template's own: isBareKit (which-runtime) is true on a phone. There `require('pear-runtime')`
// is pear-mobile (package.json#imports), the worklet lives in the app's own process (no error may
// end it), the app's suspension pauses the swarm, and what is desktop machinery stays off: update
// healing (a phone's updates are pear-mobile's OTA and the store) and big files.
// Previews (bare-media) load on a phone when first needed, if the app links its addons. With
// isBareKit false nothing here changes for the desktop
const FramedStream = require('framed-stream')
const { isBareKit, platform, arch } = require('which-runtime')
const { survive } = require('./lib/survive')

const pipe = new FramedStream(Bare.IPC)
// The worker never dies of an error nobody caught once it booted (lib/survive.js): it goes to
// stderr and to the window's error log ('worker-error'), the same one counted, not repeated.
// Before 'booted' it still ends the worker, and the window shows its failure screen. On a phone
// the worklet is the app's own process, where an exit or an abort closes the app: no error ends
// it, and one before boot says the start failed ('worker-failed') for the app to show. The guard
// goes on before the rest loads, so a module that fails to load is caught too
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

const PearRuntime = require('pear-runtime') // pear-mobile on a phone (package.json#imports)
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
const { Reclaim } = require('./lib/reclaim')
const { Relays } = require('./lib/relays')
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

// mobile doesn't have the executable path (argv[0])
// and the worker entry path (argv[1]) in the workers argv‘s
// ... to reuse the same worker in all platforms this logic is needed
const argv = (index) => Bare.argv[index + (isBareKit ? 0 : 2)]

const updaterConfig = {
  updates: argv(0) !== 'false',
  version: argv(1),
  upgrade: argv(2),
  name: argv(3),
  dir: argv(4) || dir.persistent(), // argv[4] is undefined in mobile
  app: argv(5) // argv[5] is undefined in mobile
}

const storeDir = path.join(updaterConfig.dir, 'pear-runtime', 'corestore')
const store = new Corestore(storeDir)
// Why the store didn't open, when it doesn't. It then closes itself, and the session only
// hears "Corestore is closed"; the window's "Capy couldn't start" card and the log on disk say
// this one (lib/bootfail.js): another Capy holding it, a copied folder, or the error itself
let storeError = null
store.ready().catch((err) => {
  storeError = err
  console.error('the store did not open:', redact(String(err?.message ?? err)))
})
// Blind relays forward a connection two devices can't hole-punch (lib/relays.js); their keys
// come over the pipe from main, and until then (or with none) every connection is direct. The
// network below hands relays.js each connection HyperDHT opens to a relay, so it picks one that
// answers
const relays = new Relays()
// maxPeers so the member devices joined by key (lib/peers.js) don't stop the swarm dialing
// the ones a room's topic finds once it holds 16 connections
const swarm = new Hyperswarm({ relayThrough: relays.through, maxPeers: SWARM_MAX_PEERS })
// A connection whose other side reads nothing of what this device sends is closed once,
// since it last drained, that side sent 8 MB or a minute went by (lib/backlog.js), so no peer
// can make this side hold more and more of its requests
watchBacklog(swarm, {
  onclose: (socket, { received, waited }) =>
    console.error(`closed a connection that read nothing: ${received} bytes in, ${waited} ms`)
})
// The updater draws a random wait of up to this long (1 h by default) before it looks for
// an update whose peer turns up after the first minute; 5 minutes keeps the wait, and spreads
// the rollout, but an update shows up within minutes. Settings → About's next check follows it
const UPDATE_CHECK_WITHIN = 5 * 60 * 1000
const pear = new PearRuntime({
  ...updaterConfig,
  swarm,
  store,
  delay: UPDATE_CHECK_WITHIN,
  // skipUpdate runs at the start of every check: a version that didn't start on this computer, or
  // a place the app can't update from, holds the download (lib/updates.js). A phone holds
  // nothing here (phoneUpdates), and pear-mobile runs its own minver check after it
  skipUpdate: () => updates.skip()
})
const write = (message) => pipe.write(JSON.stringify(message))
// A phone's OTA bundle that needs a newer build from the App Store or Google Play (pear-mobile's
// minver gate), as the template's worker says it; desktop's pear-runtime never emits it
pear.on('minver-required', () => pipe.write('minver-required'))

// What the update is doing, for a window that opens later ('attach'): its legacy string and the
// last progress
const update = { state: null, progress: null, version: null }
let sent = { percent: -1, at: 0 }
// Updates that never need a reinstall: where the app is and whether it can update itself
// there, the apply with its failures and retries, and the previous app kept for the guard in
// main (electron/updates.js). Its status goes to the window whenever it changes. A phone has
// none of that machinery: its OTA bundle is applied as the template does it (phoneUpdates)
const updates = isBareKit
  ? phoneUpdates(pear)
  : new Updates({
      pear,
      platform,
      host: platform + '-' + arch,
      dir: updaterConfig.dir,
      // In dev main passes no app path, which arrives as the word 'null'
      app: ['null', 'undefined', ''].includes(updaterConfig.app) ? null : updaterConfig.app,
      name: updaterConfig.name,
      version: updaterConfig.version,
      // The kernel's release, for this Mac's version where SystemVersion.plist says none
      release: os.release(),
      env: {
        SNAP: os.getEnv('SNAP'),
        FLATPAK_ID: os.getEnv('FLATPAK_ID'),
        APPIMAGE: os.getEnv('APPIMAGE')
      },
      onstatus: (status) => write({ type: 'update-status', ...status }),
      onwatch: follow,
      // A download that stops starts again by itself. Its first step asks the swarm again for
      // the update's peers; time offline doesn't count; each stall goes to the window's error log
      // with numbers only
      refind: async () => {
        if (!updateTopic) return
        await updateTopic.refresh({ client: true, server: false })
        await swarm.flush()
      },
      online: () => swarm.dht.online !== false,
      onstall: (stall) => write({ type: 'update-stall', ...stall }),
      enabled: updaterConfig.updates,
      // The window hears 'updated' only for the newest version the drive has (Updates
      // holds back one a newer version replaces), and 'updating' again when one gives way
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
// Big files (lib/bigfiles.js): a store of their own under the app's storage, which nothing
// replicates by itself. Each of its cores goes, with core.replicate, only on the connections to
// its room's members (the account admits them as their presence proves it) that are direct (not
// through a blind relay, network.relayed) and not to a blind peer (mirror.hasPeer), and never to
// the blind peers' copies (skipCore below). Desktop only (spec: storage, cellular, and a transfer
// dies with a phone's app in the background): a phone has none, and the account says a big file
// can't be shared there
const bigDir = path.join(pear.storage, 'big-files')
const bigStore = isBareKit ? null : new Corestore(bigDir)
// The big files' store gives the disk back after a delete too (lib/reclaim.js, as the
// app's store below), what a quit left kept beside the app's
const bigReclaim = isBareKit
  ? null
  : new Reclaim(bigStore, { dir: bigDir, file: path.join(pear.storage, 'reclaim-big-files.json') })
const bigFiles = isBareKit
  ? null
  : new BigFiles(bigStore, {
      reclaim: bigReclaim,
      dir: bigDir,
      relayed: (socket) => network.relayed(socket),
      blind: (publicKey) => mirror.hasPeer(publicKey)
    })
// The store opens on its own first, and nothing at boot waits for it. One that can't open
// (another Capy holds it, a copied folder) leaves big files unavailable on this device, said in the
// log, and never the account or the start: listing a store that failed to open rejected where
// nothing caught it, and the worker stopped before it booted
bigStore
  ?.ready()
  .then(() => bigFiles.ready())
  .then(() => bigReclaim.ready())
  .catch((err) => console.error('big files unavailable:', redact(String(err?.message ?? err))))
// One protomux-wakeup for the worker, as an Autobase's own would be, which every open
// room's Autobase sits on (its documented `wakeup` option) and the blind peers' client feeds
// (blind-peering's `wakeup`): a blind peer that keeps a room's writer under the room announces its
// new blocks over it, which a light writer (an Apple Watch's), with no device of its own to do it,
// needs. Every connection goes on it next to the store's replication, as Autobase's replicate does
const wakeup = new ProtomuxWakeup()
// One store replicates the updater's drive and every room; Hyperswarm can still hand over a
// connection after it was destroyed, when the store is already closing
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

// Each identity's account and rooms live under identities/<identity key>; the 1.5 account
// under 'account' and the 1.4 room under 'room' are no longer opened
// Blind peers keep the rooms available when everyone is offline, as in the docs' chat
// app, on the swarm's DHT and a namespace of the store. Their keys are the app's: main sends
// package.json#capy.blindPeers and any --blind-peer-key over the pipe, never in the argv
const mirror = new Mirror(swarm.dht, store.namespace('blind-peering'), {
  skipCore: (core) => bigFiles !== null && bigFiles.has(core.discoveryKey),
  wakeup
})
// Settings → Network: what the swarm's DHT knows of this device's network, with the version
// of the hyperdht package that runs it, pushed to the window while the tab is open; and what
// this device's connections did since it opened, which bug and error reports carry. A
// peer it couldn't hole-punch to, and didn't reach through the relay either, goes to the
// window's error log, whose strip offers a report
const network = new Network(swarm, {
  relays,
  version: require('hyperdht/package').version,
  onchange: (status) => write({ type: 'network', ...status }),
  ontrouble: (trouble) => write({ type: 'network-trouble', ...trouble }),
  onroute: () => bigFiles?.reroute() // a relayed stream that went direct carries big files now
})
// Feedback and bug reports to the Capy team: an outbox under the app's storage, sealed
// to the team's inbox and sent to it by key on the swarm's DHT. The key is the app's: main
// sends package.json#capy.feedbackKey (or --feedback-key) over the pipe, never in the argv.
// The report carries the network as it is now, and the call connections this device measures,
// as the network's summary goes
const feedback = new Feedback(swarm.dht, path.join(pear.storage, 'feedback'), {
  env: { bare: Bare.version, pearRuntime: runtimeVersion() },
  network: () => summary()
})
feedback.on('reports', (status) => write({ type: 'feedback-reports', ...status }))
feedback.ready().catch((err) => console.error('feedback:', err.message))
// Photos and videos shared in rooms get their previews here, with bare-media
// Secure rooms keep their stores here while they last, and nothing at all after
const secureDir = path.join(pear.storage, 'secure-rooms')
// Each room's message keys: files of this device's that nothing replicates
const keysDir = path.join(pear.storage, 'message-keys')
// The files each room freed up on this device, which stay cleared after a restart
const clearedDir = path.join(pear.storage, 'cleared-files')
// Log out and erase (lib/erase.js): the erases on their way, finished at the next start
// if Capy stops halfway, and each identity's generation. The AI worker (qvac.js) keeps a folder
// per identity in three more places (the index for Ask, chapters, your own minutes), which go with it
const eraseDir = path.join(pear.storage, 'erasing')
// The devices of each identity's rooms that the swarm stays connected to (lib/peers.js),
// a folder per identity too, which an erase removes with the others
const peersDir = path.join(pear.storage, 'known-peers')
// Your own pictures for the background in calls (lib/backgrounds.js), a folder per
// identity, this device's only, which an erase removes with the others
const backgroundsDir = path.join(pear.storage, 'backgrounds')
// The calls recorded on this device (lib/recordings.js), a folder per identity likewise
const recordingsDir = path.join(pear.storage, 'recordings')
const dataDirs = [
  ...['ask', 'chapters', 'minutes'].map((name) => path.join(pear.storage, name)),
  peersDir,
  backgroundsDir,
  recordingsDir
]
// Voice messages go as they were recorded (the voice filter left Capy for a product of
// its own); the folder an older version filtered them through, and what a crash left there, go
fs.promises
  .rm(path.join(pear.storage, 'voice-filter'), { recursive: true, force: true })
  .catch(noop)
// Main seals a secure room's file with Electron's safeStorage when asked (lib/seal.js)
const sealer = new Sealer(write)
// The 24 words, as in the docs: a file next to the corestore under the app's storage. It is the
// whole account, so since 1.0.15 it is kept sealed by the device's keychain (lib/words.js): a
// phone's lock module answers the seal requests, and a computer's main answers them with Electron's
// safeStorage, as it does for a secure room's file. An earlier version's plain file moves into the
// seal at the next start. Only the host's 'unavailable' (no keychain: Linux's basic_text, a phone
// build without the module) keeps the plain file (mode 0600), as before
const wordsFile = new WordsFile(pear.storage, { sealer, seal: true })
// A device without the words keeps its own key here instead (lib/devicefile.js),
// next to where the words would be, sealed with the keychain the same way where there is one
const deviceFile = new DeviceFile(path.join(pear.storage, 'device-identity.json'), sealer)
// A delete gives the disk back (lib/reclaim.js). The store's database keeps what
// a clear or a purge took until it compacts, so it compacts after one, and the window hears how
// much the store's folder shrank (measured). What a quit left to free is kept next to it
const reclaim = new Reclaim(store, {
  dir: storeDir,
  file: path.join(pear.storage, 'reclaim.json'),
  onfreed: (freed) => write({ type: 'disk-freed', ...freed })
})
store
  .ready()
  .then(() => reclaim.ready())
  .catch(noop) // a store that can't open is said above
// Capy Enterprise, when the app installs it beside this package: every account opens it, and the
// window hears whether it is here and opened for the account (the identity's `enterprise`)
const extension = optional('capy-enterprise')
// Your other devices see this one by its type and a code from its writer key (never by
// its host name, which says whose computer it is); the host name only goes out of bug reports
const session = new Session(store, swarm, wordsFile, {
  preview: isBareKit ? phonePreview : require('./previews'),
  // Link previews: the one place the worker fetches from the web, a typed link's page
  linkPreview: require('./web'),
  mirror,
  wakeup,
  secureDir,
  // And out of the system's backup: main marks each one's directory, on a Mac
  unbackup: (dir) => write({ type: 'backup-exclude', dir }),
  // And the file that opens each one again sealed with the system's keychain: main seals
  sealer,
  keysDir,
  clearedDir,
  eraseDir,
  dataDirs,
  peersDir,
  // A room's big files live in a store of their own, which an erase reaches too
  purgeRoom: bigFiles ? (base) => bigFiles.purgeRoom(base) : null,
  device: { platform: os.platform() },
  // (a phone's host name is only 'localhost', or the Mac's in a simulator: it never named one)
  hostNames: isBareKit ? [] : hostNames(),
  relayed: (socket) => network.relayed(socket),
  bigFiles,
  reclaim,
  deviceFile,
  // A picture of your own, read and encoded again with bare-media (workers/backgrounds.js;
  // a phone has its own pictures, and none here)
  backgroundsDir,
  background: isBareKit ? null : require('./backgrounds'),
  recordingsDir,
  extension
})
// What a report says of the network: the state, the counters, and the call connections this
// device measures, as the network's summary goes
function summary() {
  return {
    ...network.summary(),
    calls: session.account?.callState.qualitySummary() ?? [],
    // A line a second of the call going on or just ended (lib/calllog.js), else none
    callLog: session.account?.callState.callDiagnostics() ?? null
  }
}
// State: 'none', 'linking' (a new device using a device link, or a linked one waiting to
// be let in), 'pairing' (waiting for another device of yours to let this one in) or 'ready'.
// Main reads the state too (electron/lockstate.js): a sign-in opens its lock. wordsLocked:
// nobody is in because the words here are sealed and didn't open (lib/words.js)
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
    // Once: secure rooms this start erased because their file didn't open here
    const count = account.roomList.takeUnreadable()
    if (count) write({ type: 'secure-unreadable', count })
  }
})
// Where the blob server listens: main lets the view load from there and nowhere else
const sayBlobServer = () => {
  const server = session.account?.blobServer
  if (server) write({ type: 'blob-server', origin: server.origin })
}
// A writer this device refused (a flood, or a block it couldn't link): the view says so
// in that room and offers its owner or an admin the remove; no other device is touched.
// Kept (a few) for a window that opens later ('attach'), since the refusal is said once a run
const refusedWriters = new Map() // room id + writer key -> the message
require('./events')(session, {
  write,
  identityMessage,
  pushRooms,
  sayBlobServer,
  refusedWriters
})

console.log('Application storage:', pear.storage)

// The updater pear-runtime made, and one Updates makes again after a bad download or a stall,
// say the same; only the one Updates follows speaks (a stopped one may still say something)
function follow(updater) {
  const current = () => updates.updater === updater
  // A new updater after a stall goes on from the blocks already here, and its mirror counts only
  // the rest: its percents fill what was left, so the bar never goes back (unless the download
  // was dropped and starts over, or a newer version took its place: another download)
  const over = updates.watchdog.status().step === 'restart' || updates.replaced === true
  const base = update.state === 'updating' && !over ? update.progress?.percent || 0 : 0
  updater.on('error', console.error)
  updater.on('updating', () => {
    if (!current()) return
    update.state = 'updating'
    pipe.write('updating')
  })
  // How far along the download is, so a slow one doesn't look stuck: whole percents, the bytes so
  // far and the whole they point to (an estimate: the mirror counts blocks), the speed and how
  // many peers it comes from. On every new percent, and at most twice a second in between
  const updateRate = new Rate() // speed and time left, measured from the bytes that come
  updater.on('updating-progress', (stats) => {
    if (!current()) return
    const download = stats?.download || {}
    const progress = download.progress || 0
    const percent = Math.floor(base + progress * (100 - base))
    const bytes = download.bytes || 0
    const total = progress > 0 && !base ? Math.round(bytes / progress) : 0
    const now = Date.now()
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
  // A phone's update is offered as it lands; a computer's once Updates says it is the newest
  // (onoffer above)
  updater.on('updated', () => {
    if (!current() || !isBareKit) return
    offered(updater.nextVersion)
  })
}

// The version that landed goes first, as JSON, so the card can say "v1.0.2 → v1.0.4"
function offered(version) {
  update.state = 'updated'
  update.version = version || null
  if (update.version) write({ type: 'update-version', version: update.version })
  pipe.write('updated')
}

// A phone in the background: the app suspends the worklet on AppState (react-native-bare-kit's
// Worklet, or capy-mobile's own module, which keeps Bare Kit's IPC unref'd meanwhile), and this does
// what the docs' "Handle app suspension" does: the swarm pauses its connections, server and
// discovery, the store flushes, the account's blob server stops listening (Session#suspend), and
// all come back on resume, in order. The view hears both ('suspended', 'resumed'), and the blob
// server's origin again when it moved. Then, with nothing left to do, the loop goes idle at once
// (Bare.idle): Bare Kit ends its background task on idle, and iOS ends an app whose task outlives
// its time. A handle a library still holds kept the loop from idling by itself, and iOS ended Capy
// about 30 s after it left the screen, so every return was a cold start. A swarm whose DHT
// is still bootstrapping (an app sent away in its first seconds) takes as long to suspend: past
// SUSPEND_WAIT the rest goes on without it, and the resume waits for it. The one exception is a
// call this device is in, which goes on with the phone locked (iOS's audio mode, Android's
// foreground service): its suspension is cancelled (Bare.resume() from the listener, as the Bare
// runtime API allows), and the next one after the call pauses as usual. A computer never suspends
// its worker
const SUSPEND_WAIT = 5000 // ms the swarm's suspend is waited for before the loop goes idle
if (isBareKit) {
  const inCall = new Set() // rooms whose call this device is in
  session.on('call', (roomId, people) => {
    if (people.some((person) => person.me)) inCall.add(roomId)
    else inCall.delete(roomId)
  })
  session.on('identity', (me) => {
    if (!me) inCall.clear() // logged out: no call is this device's any more
  })
  let suspended = false
  let swarmSuspended = Promise.resolve() // the swarm's suspend, which a resume waits for
  let lifecycle = Promise.resolve() // a suspend and the resume after it never overlap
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
      let waited = null
      const wait = new Promise((resolve) => {
        waited = setTimeout(resolve, SUSPEND_WAIT)
      })
      await Promise.race([swarmSuspended, wait])
      clearTimeout(waited)
      await store.suspend()
      if (suspended) Bare.idle()
    }, 'suspend')
  })
  Bare.on('resume', () => {
    if (!suspended) return // a cancelled suspension: nothing was paused
    suspended = false
    then(async () => {
      await swarmSuspended
      await store.resume()
      await swarm.resume()
      if (await session.resume()) sayBlobServer()
      write({ type: 'resumed' })
    }, 'resume')
  })
}

goodbye(async () => {
  updates.close()
  if (pushRooms.running) await pushRooms.running // it reads the account's view
  await mirror.close() // first, as the docs close it before the room, the swarm and the store
  await feedback.close() // before the swarm's DHT goes; what's queued stays on disk
  network.close()
  await session.close()
  wakeup.destroy() // once no room sits on it
  await reclaim.close() // a compaction under way ends first; what's left waits for the next start
  sealer.close()
  await bigFiles?.close()
  await swarm.destroy()
  await pear.close()
  await bigReclaim?.close() // as the app's store's (reclaim above)
  await bigFiles?.store.close()
  await store.close()
  pipe.destroy() // release the IPC handle so the process can exit
})

// The app that started this worker went away without asking it to stop (it crashed, was
// ended in Task Manager, was killed): the worker stops too. Left running, it kept the store
// locked, and every Capy opened after it sat on its splash ("Corestore is closed"). 1.0.16
// (lib/orphan.js): its end of the pipe ending, closing or failing says so, and so does the app's
// process no longer being its parent, looked at every second. A goodbye that hangs with nobody
// left to wait for it is cut off after LEAVE_MS. A phone's worklet lives and dies with its app
const LEAVE_MS = 10000
let stopping = false // asked to stop ('pear:shutdown'), or stopping by itself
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
    feedback,
    sealer,
    write: (data) => pipe.write(data),
    exit: stop,
    announce
  })
)

pipe.write('Hello from worker')

// Right after the hello: who uses this device, then their rooms. Again for a window that opens
// while the worker runs ('attach'), with the update's state, so it doesn't wait for a boot that
// already happened
announce({ boot: true })

function announce({ boot = false } = {}) {
  return session
    .ready()
    .then(() => updates.ready)
    .then(() => {
      // The window hears the update before who uses the device, so a launch right after
      // an update that goes on to the newest version (the chain, lib/updates.js) keeps its splash
      // up, a window loaded again meanwhile too (a phone's says it after, as before)
      if (!isBareKit) write({ type: 'update-status', ...updates.status() })
      write(identityMessage(session.me))
      // The guard in main marks a new version good once its worker got this far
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
      // A new device using a link says where it stands to a window that opens meanwhile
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
      // A start that failed says so, and why, instead of an 'error' the window had no use
      // for (it waited on its splash for ever): the window shows "Capy couldn't start" and main
      // writes it in the log on disk. A window that attaches later hears it again (the session's
      // ready() keeps its rejection)
      if (booted) {
        write({ type: 'error', message: err.message })
        return
      }
      const failure = bootFailure(err, storeError)
      console.error('the worker could not start (' + failure.reason + '):', failure.message)
      write({ type: 'boot-failed', ...failure })
    })
}

// The runtime's version, for a report: pear-runtime's, or pear-mobile's on a phone
function runtimeVersion() {
  return isBareKit
    ? require('pear-mobile/package').version
    : require('pear-runtime/package').version
}

// This computer's host name, as it is and as the Devices list called it before 1.0.12, for a bug
// report to leave out (feedback.secretsOf)
function hostNames() {
  try {
    const name = os.hostname()
    return [name, legacyName(name)]
  } catch {
    return []
  }
}

// A phone's previews: their module loads the first time it's needed, and only works when
// this build of the app links bare-media (bare-pack --linked). Without it a file goes without its
// preview, as when one fails on a computer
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

// Applying a phone's OTA bundle, as the template's worker does (pear.updater.applyUpdate, then
// 'pear:updateApplied' from ipc.js), once the manifest the phone's boot needs is beside it; a
// version the phone's boot guard gave up on is skipped (lib/phone-ota.js). The rest is what main.js
// and ipc.js ask of lib/updates.js, and Settings → About gets what a phone knows of its update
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
      // Not yet there (pear-mobile writes it after 'updated'): nothing is swapped, and Try again
      // applies it once it is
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

function noop() {}
