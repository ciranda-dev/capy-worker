const ReadyResource = require('ready-resource')
const BlindPairing = require('blind-pairing')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const fs = require('fs')
const path = require('path')
const Account = require('./account')
const logged = require('./logged')
const {
  Identity,
  wordlist,
  generateWords,
  checkWords,
  identityOf,
  bootstrapFor
} = require('./identity')
const { LinkRequest } = require('./link')
const { MemoryDeviceFile } = require('./devicefile')
const { photoUrl, photoFromView } = require('./trust')
const {
  NICK_MAX,
  MAX_STATUS,
  nickProblem,
  isValidLook,
  isValidStatus,
  privacyOf
} = require('./rules')
const { Erasure, run: runErase, tagOf } = require('./erase')
const { Backgrounds } = require('./backgrounds')

// Who uses this device: their 24 words, the identity they derive, and that identity's
// account. There is no server and no password: logging in means this device holds the
// words, logging out means it forgets them. Each identity's rooms live in their own
// namespace (identities/<identity key>), so they stay on disk after a log out and come back
// with the same words. `words` reads, writes and removes the words file (main.js keeps it
// next to the corestore, as in the docs).
// One account on many devices: words new to this device ask your other devices for the
// account, and the session is 'pairing' until one lets it in, or you go on here without them
// (startFresh): the words are the whole identity, no other device is needed.
// Log out and erase (erase.js): the device forgets the identity and removes all it kept of
// it; the same words then start in a namespace of a new generation, and get the rooms back from
// the identity's other devices and the rooms' members. An erase a crash cut short is finished
// when the session opens, before the words are read.
// A device without the words (linked from the device that keeps them) keeps a device file
// instead (devicefile.js), and the session is 'linking' while a new device uses a link.
// Emits 'identity' (me, or null after a log out), 'removed' (another device removed this one),
// 'link-status', 'pin-reset' (main may forget the PIN), and passes on the account's EVENTS.
const EVENTS = [
  'device-link', // the link this words device shows, as it goes
  'watch-link', // and the Apple Watch it links, as it goes (watchlink.js)
  'pin-resets', // your other devices' PIN resets waiting for an answer here
  'big-file', // a big file coming in
  'file-progress', // a chat message's files coming in
  'devices',
  'update',
  'messages',
  'peers',
  'members',
  'reports', // what the room's owner and admins read of its reports
  'typing',
  'receipts',
  'delivered', // who has the room's messages
  'status', // your status
  'pins',
  'reactions',
  'audio',
  'video',
  'keyframe',
  'call',
  'insights',
  'call-ended',
  'call-full', // the call filled up just before you joined it
  'clip',
  'calls',
  'canvas',
  'canvas-live',
  'note', // a call's shared notes changed in the room
  'note-live', // and where someone is typing in them
  'reaction',
  'round',
  'poll', // the call's poll, or null once there is none
  'polls', // and the results of the call's polls kept in the room
  'deck', // the call's presentation, a page somebody wants of it and a page's image
  'deck-want',
  'deck-page',
  'breakout',
  'breakout-line',
  'call-control',
  'call-asks', // who asks to join the room's call (to its owner and admins)
  'call-ask', // and where this device's own ask stands
  'recording-rule', // who may record the room's calls, and whether you may
  'meetings',
  'agenda',
  'tasks',
  'checkins',
  'decisions-changed', // a room's decisions changed
  'room-polls', // a room's polls, its find-a-time proposals and its minutes' approvals
  'proposals',
  'approvals',
  'writer-flooding', // a writer refused here (a flood, or a block that can't link)
  'older-joiner', // a secure room of more than 8 refused someone's older app
  'room-files-changed', // a room's Files changed, this device's downloads of them, and
  'file-transfers', // an upload's progress
  'room-files-progress',
  'erased',
  'messages-changed',
  'contacts',
  'left',
  'existing-room'
]

module.exports = class Session extends ReadyResource {
  // Opts.preview goes to each account: photo and video previews (workers/previews.js);
  // opts.linkPreview too: the page a typed link names, as its card (workers/web.js);
  // opts.mirror too: the blind peers that keep its rooms available (blind.js),
  // opts.secureDir: where secure rooms keep their stores while they last, and
  // opts.unbackup(dir) what keeps each one's directory out of the system's backup, and
  // opts.sealer what seals the file that opens each one again with the keychain (seal.js),
  // opts.keysDir: where each identity keeps its rooms' message keys, in a folder of its
  // own, opts.clearedDir likewise, which files it freed up on this device,
  // opts.device: what this device is ({ platform }, os.platform(); 5.0, and since 1.0.12 your
  // other devices call it by its type and a code from its writer key, never by a name it gives),
  // opts.hostNames: this computer's own names (its host name), which a bug report never says
  // (feedback.secretsOf; nothing else reads them), and for an erase: opts.eraseDir, where
  // erases on their way and the generations are kept,
  // opts.dataDirs, more folders that keep one per identity (the AI's index, chapters, minutes), and
  // opts.purgeRoom(base), what else keeps a room outside the store; opts.peersDir, where
  // each identity keeps the devices its rooms stay connected to (peers.js; in dataDirs too);
  // opts.reclaim (reclaim.js), what gives the disk back after a delete, an erase's too
  constructor(
    store,
    swarm,
    words,
    {
      preview = null,
      linkPreview = null,
      mirror = null,
      secureDir = null,
      unbackup = null,
      sealer = null,
      keysDir = null,
      clearedDir = null,
      device = {},
      relayed = null,
      bigFiles = null,
      eraseDir = null,
      dataDirs = [],
      purgeRoom = null,
      peersDir = null,
      reclaim = null,
      deviceFile = null,
      hostNames = [],
      // Your own pictures for the background in calls (lib/backgrounds.js): a folder per
      // identity under backgroundsDir, made by `background` (workers/backgrounds.js)
      backgroundsDir = null,
      background = null,
      recordingsDir = null, // the calls recorded here, a folder per identity

      // The worker's one protomux-wakeup, which every open room's Autobase sits on
      // (main.js adds every connection to it), so the blind peers' wakeups reach the rooms
      wakeup = null,
      extension = null // the worker's optional package, which each account opens (account.js)
    } = {}
  ) {
    super()
    this.store = store
    // What a linked device keeps instead of the words (devicefile.js; in memory
    // without one), the link a new device is using, and the blind-pairing it asks with
    this.deviceFile = deviceFile || new MemoryDeviceFile()
    this._linking = null
    this._pairing = null
    this.reclaim = reclaim
    this.bigFiles = bigFiles // big files' own store, served on direct connections only
    this.swarm = swarm
    this.words = words
    this.preview = preview
    this.linkPreview = linkPreview
    this.relayed = relayed // tells whether a connection goes through a blind relay
    this.device = device
    this.hostNames = hostNames
    this.mirror = mirror
    this.wakeup = wakeup
    this.extension = extension
    this.secureDir = secureDir
    this.unbackup = unbackup
    this.sealer = sealer
    this.keysDir = keysDir
    this.clearedDir = clearedDir
    this.erasure = new Erasure(eraseDir)
    this.dataDirs = dataDirs
    this.backgroundsDir = backgroundsDir
    this.recordingsDir = recordingsDir
    this.background = background
    this._backgrounds = null // { identity, store } of the identity signed in
    this.purgeRoom = purgeRoom
    this.peersDir = peersDir
    this._erasing = null // a log out that erases, on its way: a login waits for it
    this.identity = null
    this.account = null
    this.privacy = privacyOf()
    this._pending = null // words shown during onboarding, not saved until create()
  }

  async _open() {
    for (const plan of await this.erasure.pending()) await this._finishErase(plan)
    const saved = await this.words.read()
    if (saved) return await this._login(saved.trim().split(/\s+/), { pair: true })
    // Words sealed by a keychain that can't open them here are still this device's words:
    // nobody signs in, and the app offers Recovery (wordsLocked)
    if (this.words.locked) return
    // A device linked from the one that keeps the words opens with its own key. One whose
    // file can't be opened here (a keychain reset, another user's) is nobody's: the welcome shows
    const device = await this.deviceFile.read().catch((err) => {
      console.error('the device file did not open:', err?.message)
      return null
    })
    if (!device) return
    try {
      await this._loginDevice(device)
    } catch (err) {
      console.error('this device did not sign in:', err?.message)
    }
  }

  // (words.js): nobody is signed in because the words here are sealed and this device's
  // keychain didn't open them. The app says so plainly and offers Recovery with the 24 words
  get wordsLocked() {
    return !this.identity && this.words.locked === true
  }

  // Capy Enterprise for the window: its package is here and, for someone signed in, it opened for
  // their account
  get enterprise() {
    if (!this.extension) return false
    return this.identity ? this.account.extension !== null : true
  }

  // Try again (the keychain may answer now): signs in with the words if they open, and says who
  // is here either way
  async openWords() {
    await this.ready()
    await this._erasing?.catch(noop)
    if (this.identity || this._linking) return
    const saved = await this.words.read()
    if (saved) await this._login(saved.trim().split(/\s+/), { pair: true })
    this.emit('identity', this.me)
  }

  // 'none' (nobody here), 'linking' (a new device using a link, or a linked one waiting to
  // be let in), 'pairing' (waiting for another device of yours) or 'ready'
  get state() {
    if (!this.identity) return this._linking ? 'linking' : 'none'
    if (this.account.opened) return 'ready'
    return this.identity.words ? 'pairing' : 'linking'
  }

  // { key, tag, name, look, status, photo, words, wordsSealed }, or null without an identity. name
  // is null after a restore on a device that never saw this identity's profile; photo is a data
  // URL or null
  get me() {
    if (!this.identity) return null
    const profile = this.account.profile
    return {
      key: this.identity.hex,
      tag: this.identity.tag,
      name: profile ? profile.name : null,
      look: profile ? profile.look : 0,
      status: profile ? profile.status : '',
      photo: profile ? photoUrl(profile.photo) : null,
      words: this.identity.words, // whether this device keeps the 24 words
      // (words.js): whether they are sealed by its keychain here, or in the plain file
      wordsSealed: this.identity.words === true && this.words.sealed === true
    }
  }

  // Fresh words for onboarding; asking again replaces them
  newWords() {
    this._pending = generateWords()
    return this._pending
  }

  get wordlist() {
    return wordlist
  }

  async create({ name, look }) {
    if (!this._pending) throw new Error('No words to save yet')
    checkProfile({ name, look, status: '' })
    await this.ready()
    await this._erasing?.catch(noop) // the store it erases may be the one these words open
    if (this.identity) throw new Error('Already logged in')
    const words = this._pending
    await this._login(words, { origin: 'created' })
    await this.account.roomList.setProfile({ name: name.trim(), look, status: '' })
    await this._keepWords(words)
    this._pending = null
    this.emit('identity', this.me)
  }

  // Words new to this device ask your other devices for the account: the session stays
  // 'pairing' until one lets it in, and 'identity' says so again then. The words are saved
  // right away, so a restart goes on asking. Words whose account this device already has (a
  // log out keeps it) open it at once: no asking, no waiting
  async restore(words) {
    checkWords(words)
    await this.ready()
    await this._erasing?.catch(noop) // its generation is known once it's done
    if (this.identity) throw new Error('Already logged in')
    const identity = await Identity.from(words)
    const held = await Account.hasAccount(await this._storeOf(identity))
    await this._login(words, { pair: !held, rejoin: true, identity })
    await this._keepWords(words)
    this.emit('identity', this.me)
  }

  // The words saved once they opened their account. A seal that fails (words.js: they're never
  // written plain where the device seals them) leaves nobody signed in, as before they were
  // typed, and says why; the account's store stays, and the same words open it again
  async _keepWords(words) {
    try {
      await this.words.write(words.join(' '))
    } catch (err) {
      const account = this.account
      this.account = null
      this.identity = null
      await account.close().catch(noop)
      throw err
    }
  }

  // Recovery from the saved words file (S13): the worker reads the file the person picked
  // in main's open dialog, so the words never pass through the window. It takes the file Capy
  // saves (a title and a warning, then "01. word" to "24. word"), or the 24 words alone
  async restoreFromFile(file) {
    if (typeof file !== 'string' || file.length === 0 || file.length > 4096) {
      throw new Error('Type all 24 words')
    }
    let text = null
    try {
      const stat = await fs.promises.stat(file)
      if (stat.size > MAX_WORDS_FILE) throw new Error('too big')
      text = await fs.promises.readFile(file, 'utf8')
    } catch {
      throw new Error('That file could not be read')
    }
    await this.restore(wordsIn(text))
  }

  // Adding this device to an account (link.js) --------------------------------

  // Asks with a device link (capy://device/…) made on the device that keeps the words. The
  // session is 'linking' while it waits; 'link-status' says each step. Once the person accepts it
  // there, this device keeps its own key in its device file and opens the account
  async linkDevice(link) {
    await this.ready()
    await this._erasing?.catch(noop)
    if (this.identity) throw new Error('This computer is already signed in')
    if (this._linking) await this._linking.close().catch(noop)
    if (!this._pairing) this._pairing = new BlindPairing(this.swarm, { poll: LINK_POLL })
    const request = new LinkRequest(this._pairing, this.swarm, link, this.device)
    this._linking = request
    request.on('state', (view) => {
      if (this._linking === request) this.emit('link-status', view)
    })
    request.on('accepted', (asked) => {
      this._linkAccepted(request, asked).catch((err) => {
        console.error('linking:', err?.message)
        request.close().catch(noop)
      })
    })
    request.on('done', (joined) => {
      this._linked(request, joined).catch((err) => {
        console.error('linking:', err?.message)
        if (this._linking === request) {
          this.emit('link-status', { ...request.view(), state: 'failed' })
        }
      })
    })
    request.start()
    this.emit('identity', null)
  }

  // Cancel: the ask leaves the DHT, and nothing of the account comes here
  async stopLinking() {
    const request = this._linking
    this._linking = null
    await request?.close()
    if (!this.identity) this.emit('identity', null)
  }

  // Try again, after "Can't reach", while the link lives
  retryLink() {
    if (!this._linking) throw new Error('Not linking')
    this._linking.retry()
  }

  // Where the link stands, for a window that opens while it waits ('attach')
  linkStatus() {
    return this._linking ? this._linking.view() : null
  }

  // Accepted on the other device: this device's writer goes to it, from a new place of the
  // identity's namespace, now that the identity and its pairing secret (its generation) are known
  async _linkAccepted(request, { identity, pairingSecret }) {
    const hex = b4a.toString(identity, 'hex')
    const store = await this._storeOf({ hex, pairingSecret })
    request.writer(await Account.linkAt(store))
  }

  // In: this device keeps its own key and the account's in its device file, then opens it
  async _linked(request, joined) {
    if (this._linking !== request || this.identity) return
    const saved = {
      identity: joined.identity,
      publicKey: joined.publicKey,
      secretKey: joined.secretKey,
      proof: joined.lineage,
      pairingSecret: joined.pairingSecret,
      account: joined.account,
      encryptionKey: joined.encryptionKey
    }
    await this.deviceFile.write(saved)
    this.linkedFrom = joined.by
    await this._loginDevice(saved)
    this._linking = null
    this.emit('identity', this.me)
  }

  // A linked device signs in with its device file: its own key, its account
  async _loginDevice(saved) {
    const identity = Identity.fromDevice(saved)
    const joined = saved.account ? { key: saved.account, encryptionKey: saved.encryptionKey } : null
    await this._login(null, { identity, joined })
  }

  // Forget the words here (c9): this device becomes a linked one with a lineage of its own,
  // made from the words first, keeps it in its device file and then forgets the words. It stays
  // signed in: the account opens again from there, as after a merge
  async forgetWords() {
    const account = this.requireAccount()
    if (!this.identity.words) throw new Error('The words aren’t on this device')
    const words = await this.getWords()
    const device = crypto.keyPair()
    const avoid = (await account.links.lineages()).concat(this.identity.lineage)
    const lineage = await bootstrapFor(words, device.publicKey, avoid)
    const linked = Identity.fromDevice({
      identity: this.identity.key,
      publicKey: device.publicKey,
      secretKey: device.secretKey,
      proof: lineage,
      pairingSecret: this.identity.pairingSecret
    })
    await account.links.becomeLinked(lineage)
    await this.deviceFile.write({ ...linked.saved(), account: null, encryptionKey: null })
    await this.words.remove()
    this.account = null
    this.identity = null
    await account.close()
    await this._loginDevice(await this.deviceFile.read())
    this.emit('identity', this.me)
  }

  // PIN reset ------------------------------------------------------------------------

  // Asks your other devices to approve a reset of this device's PIN: { expires, devices }
  async askPinReset() {
    return await this.requireAccount().links.askPinReset()
  }

  stopPinReset() {
    this.account?.links.stopPinReset()
  }

  // The 24 words typed for a reset: checked against this account's identity and never kept (on a
  // linked device too). Right, main forgets the PIN ('pin-reset'); wrong, it throws
  async checkPinWords(words) {
    if (!this.identity) throw new Error('Log in first')
    let hex = null
    try {
      hex = await identityOf(words)
    } catch {
      hex = null
    }
    if (hex !== this.identity.hex) throw new Error(WRONG_WORDS)
    this.emit('pin-reset', { why: 'proof', by: null })
  }

  // No other device of yours is around, or there is none: go on on this one, with what it has
  // of the account (nothing on a new device; the rooms and profile of one that was removed, or
  // let in and never made a writer). If one comes online later, this account merges into theirs
  startFresh() {
    if (this.state !== 'pairing') throw new Error('Not waiting for another device')
    this.account.opener.startFresh()
  }

  // A link code from Settings → Devices on another device of yours, while this one waits
  useLinkCode(code) {
    if (this.state !== 'pairing') throw new Error('Not waiting for another device')
    this.account.opener.useLinkCode(code)
  }

  async getWords() {
    const saved = this.identity && this.identity.words && (await this.words.read())
    if (!saved) throw new Error('No identity on this device')
    return saved.trim().split(/\s+/)
  }

  // Forget the words; the rooms' data stays under this identity's namespace, but not its secure
  // rooms, which the account erases. erase: the keys go first, then all this
  // device kept of the identity, then the words (erase.js). The plan is on disk before anything
  // goes, so a crash leaves it to the next start; a step that fails leaves it there too
  // a linked device always erases (c9): it leaves the account first, its lineage revoked,
  // since without the words it could never come back as the same device. removed: another device
  // removed this one, so there's nothing to leave
  async logout({ erase = false, removed = false } = {}) {
    if (!this.identity) return
    if (!this.identity.words) erase = true
    if (erase) this.requireAccount() // what it holds is known once it's open
    const account = this.account
    const identity = this.identity
    this.account = null
    this.identity = null
    if (!identity.words && !removed) {
      try {
        await account.devices.leave() // (its own removal, which it hears, is no removal by another)
      } catch (err) {
        this.account = account
        this.identity = identity
        throw err
      }
    }
    if (!erase) {
      await account.logout()
      await this.words.remove()
      this.emit('identity', null)
      return
    }
    this._erasing = this._erase(account, identity)
    try {
      await this._erasing
    } finally {
      this._erasing = null
    }
  }

  async _erase(account, identity) {
    let plan = null
    try {
      // (read without opening a seal, words.js)
      const words = identity.words ? await this.words.hash() : null
      plan = { v: 1, identity: identity.hex, tag: tagOf(identity), words }
      plan = { ...plan, ...(await account.erasePlan()) }
      await this.erasure.start(plan)
    } catch (err) {
      // Nothing went yet: still logged in
      this.account = account
      this.identity = identity
      throw err
    }
    try {
      await account.logout()
      await this._finishErase(plan)
    } finally {
      this.emit('identity', null)
    }
  }

  // Carries out an erase's plan (erase.run), then the identity's next generation, and the plan
  // goes last
  async _finishErase(plan) {
    // No connection while the store purges. Each one's replication holds sessions of the
    // cores it carries, and opens one a peer asks for, which a purge would take from under it: a
    // core purged while a peer replicates it stays half there in memory, and the same identity
    // signing in again (Link, or Recovery, after a removal) found its account's cores unopenable.
    // Hyperswarm's documented suspend closes every connection (and waits for each to close) and
    // makes no new one until resume, which looks for the peers of every topic again. A swarm
    // suspended already (a phone in the background) is left as it is
    const pause = !this.swarm.suspended
    if (pause) await this.swarm.suspend()
    try {
      await runErase(this.store, plan, {
        keysDir: this.keysDir,
        clearedDir: this.clearedDir,
        dirs: this.dataDirs,
        secureDir: this.secureDir,
        words: this.words,
        purgeRoom: this.purgeRoom
      })
    } finally {
      if (pause) await this.swarm.resume()
    }
    // A linked device's file goes with it, its own key in it
    if ((await this.deviceFile.identity()) === plan.identity) await this.deviceFile.remove()
    await this.erasure.bump(plan.tag)
    await this.erasure.done(plan.identity)
    this.emit('pin-reset', { why: 'erased', by: null }) // this copy's PIN goes with it
    // The purges leave the identity's bytes in the store's database until it
    // compacts, every live blob rewritten so none of them stays (reclaim.js)
    this.reclaim?.soon(0, { full: true })
  }

  // Photo: base64 of a small WebP, null to remove it, or undefined to keep it
  async setProfile({ name, look, status = '', photo }) {
    checkProfile({ name, look, status })
    const account = this.requireAccount()
    await account.roomList.setProfile({
      name: name.trim(),
      look,
      status,
      photo: photoFromView(photo)
    })
    this.emit('identity', this.me)
  }

  // { available, reason }: reason is 'short', 'long' or null. Names aren't unique, as in
  // Keet: with no server nobody could promise that, and the #tag tells two "daniel"s apart
  checkName(name) {
    const problem = nickProblem(name)
    if (problem) return { available: false, reason: problem }
    return { available: true, reason: null }
  }

  setPrivacy(privacy) {
    this.privacy = privacyOf(privacy)
    if (this.account) this.account.readState.setPrivacy(this.privacy)
  }

  // The pictures of the identity signed in (lib/backgrounds.js); throws when nobody is
  backgrounds() {
    if (!this.identity || !this.backgroundsDir) throw new Error('Log in first')
    const identity = b4a.toString(this.identity.key, 'hex')
    if (this._backgrounds?.identity !== identity) {
      const dir = path.join(this.backgroundsDir, identity)
      this._backgrounds = { identity, store: new Backgrounds(dir, { encode: this.background }) }
    }
    return this._backgrounds.store
  }

  requireAccount() {
    if (!this.account) throw new Error('Log in first')
    if (!this.account.opened) throw new Error('Still waiting for your other devices')
    return this.account
  }

  // Resolves once the account is open, or once it waits for another device of yours (then
  // 'identity' comes again when it opens)
  async _login(words, { identity = null, ...opts } = {}) {
    identity ||= await Identity.from(words)
    const account = this._newAccount(identity, await this._storeOf(identity), opts)
    const waiting = new Promise((resolve) => account.once('pairing', resolve))
    await Promise.race([account.ready(), waiting])
    this.identity = identity
    this.account = account
    if (!account.opened) this._whenOpen(account)
    else if (account.removed) await this._removed(account) // while this device was away
  }

  // This identity's namespace of the store, where its account and rooms live; after an erase,
  // one of its next generation, so nothing it makes has a key it had before
  async _storeOf(identity) {
    const generation = await this.erasure.generation(tagOf(identity))
    const name = generation ? identity.hex + '-' + generation : identity.hex
    return this.store.namespace('identities').namespace(name)
  }

  _newAccount(
    identity,
    store,
    { pair = false, rejoin = false, origin = 'started', joined = null } = {}
  ) {
    const account = new Account(store, this.swarm, {
      identity,
      joined, // a linked device's account, until its writer knows it
      extension: this.extension,
      // On a words device, what makes a new device's lineage from the words (Accept)
      bootstrap: identity.words ? (key, avoid) => this._bootstrap(identity, key, avoid) : null,
      privacy: this.privacy,
      preview: this.preview,
      linkPreview: this.linkPreview,
      mirror: this.mirror,
      wakeup: this.wakeup,
      secureDir: this.secureDir,
      unbackup: this.unbackup,
      sealer: this.sealer,
      device: this.device,
      relayed: this.relayed,
      bigFiles: this.bigFiles,
      reclaim: this.reclaim,
      pair,
      rejoin,
      origin,
      keysDir: this.keysDir && path.join(this.keysDir, identity.hex),
      clearedDir: this.clearedDir && path.join(this.clearedDir, identity.hex),
      recordingsDir: this.recordingsDir && path.join(this.recordingsDir, identity.hex),
      // The devices kept connected (peers.js), a folder per identity like the others
      peersFile: this.peersDir && path.join(this.peersDir, identity.hex, 'peers.json')
    })
    for (const name of EVENTS) account.on(name, (...args) => this.emit(name, ...args))
    account.on('profile', () => {
      if (this.account === account) this.emit('identity', this.me) // set on another device
    })
    account.on('removed', () => this._removed(account).catch(noop))
    account.on('moved', () => this._moved(account).catch(noop))
    // Another of your devices approved this one's PIN reset: main forgets the PIN
    account.on('pin-reset-approved', ({ by }) => {
      if (this.account === account) this.emit('pin-reset', { why: 'proof', by })
    })
    return account
  }

  // A new device's lineage, from the words this device keeps (link.js, on Accept), none of
  // `avoid`'s (identity.bootstrapFor)
  async _bootstrap(identity, key, avoid = [identity.lineage]) {
    const saved = await this.words.read()
    if (!saved || this.identity !== identity) throw new Error('The words aren’t on this device')
    return await bootstrapFor(saved.trim().split(/\s+/), key, avoid)
  }

  _whenOpen(account) {
    account
      .ready()
      .then(() => {
        if (this.account === account) this.emit('identity', this.me)
      }, noop) // closed while it waited: a log out
      .catch(logged('identity')) // and what its listeners throw, which nothing else would catch
  }

  // Another device removed this one. Since 1.0.12 it runs Log out and erase: what it
  // kept of the account here goes, its words or its device file too ('removed' says who removed it
  // and when). An erase that can't run here logs out as before (the words go, the data stays)
  async _removed(account) {
    if (this.account !== account) return
    const info = await account.devices.removedInfo().catch(() => ({ by: null, at: Date.now() }))
    let erased = true
    try {
      await this.logout({ erase: true, removed: true })
    } catch (err) {
      console.error('the erase after a removal did not run:', err?.message)
      erased = false
      await this.logout({ removed: true }) // (nothing to do if it got past the start)
    }
    this.emit('removed', { ...info, erased })
  }

  // This device merged into the account your other devices share: it opens from there
  async _moved(account) {
    if (this.account !== account) return
    await account.close() // its rooms close before the new account opens them again
    if (this.account !== account) return // logged out meanwhile
    const store = await this._storeOf(this.identity) // read at the log in: no wait
    this.account = this._newAccount(this.identity, store, { pair: true })
    this._whenOpen(this.account)
  }

  // A phone's app left the screen, and came back (main.js): the account's part of it
  // (account.refresher.suspend). resume() resolves with whether the blob server's origin changed
  async suspend() {
    await this.account?.refresher.suspend()
  }

  async resume() {
    return (await this.account?.refresher.resume()) === true
  }

  async _close() {
    await this._linking?.close().catch(noop)
    if (this.account) await this.account.close()
    await this._pairing?.close()
    await this._erasing?.catch(noop) // or what's left of it is done at the next start
    await this.erasure.close()
  }
}

function noop() {}

const MAX_WORDS_FILE = 64 * 1024 // bytes: Capy's own file is under 1 KB
const LINK_POLL = 10 * 1000 // ms between blind-pairing's looks on the DHT while a link waits
const WRONG_WORDS = 'Those words don’t open this account'

// The 24 words in a saved file: its numbered lines ("01. word", Capy's own file) when there are 24
// of them, else every word of it when that's 24 words; anything else is no recovery words
function wordsIn(text) {
  const numbered = []
  for (const line of String(text).split(/\r?\n/)) {
    const found = /^\s*(\d{1,2})[.):-]?\s+([a-zA-Z]+)\s*$/.exec(line)
    if (found) numbered[Number(found[1]) - 1] = found[2].toLowerCase()
  }
  if (numbered.length === 24 && numbered.every(Boolean)) return numbered
  const words = String(text).trim().toLowerCase().split(/\s+/)
  return words.length === 24 && words.every((word) => /^[a-z]+$/.test(word)) ? words : []
}

function checkProfile({ name, look, status }) {
  const problem = nickProblem(name)
  if (problem === 'short') throw new Error('Nickname must be at least 3 characters')
  if (problem === 'long') throw new Error(`Nickname must be at most ${NICK_MAX} characters`)
  if (!isValidLook(look)) throw new Error('Pick one of the five looks')
  if (!isValidStatus(status)) throw new Error(`Status must be at most ${MAX_STATUS} characters`)
}
