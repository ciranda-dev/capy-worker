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
const { Calendars } = require('./calendars')
const { statusOf } = require('./room-people')
const { MAX_AT } = require('./tasks')
const EVENTS = require('./session-events')

const CALENDAR_EVERY = 60 * 1000

module.exports = class Session extends ReadyResource {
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
      backgroundsDir = null,
      background = null,
      recordingsDir = null,
      calendarsDir = null,
      myNotesDir = null,
      extensionDir = null,

      wakeup = null,
      extension = null,
      relays = null,
      dhtBootstrap,
      release = null
    } = {}
  ) {
    super()
    this.store = store
    this.deviceFile = deviceFile || new MemoryDeviceFile()
    this._linking = null
    this._pairing = null
    this.reclaim = reclaim
    this.bigFiles = bigFiles
    this.swarm = swarm
    this.words = words
    this.preview = preview
    this.linkPreview = linkPreview
    this.relayed = relayed
    this.device = device
    this.hostNames = hostNames
    this.mirror = mirror
    this.wakeup = wakeup
    this.extension = extension
    this.relays = relays
    this.dhtBootstrap = dhtBootstrap
    this.release = release
    this._swarmsSuspended = false
    this._swarmSteps = new WeakMap()
    this._aside = null
    this.secureDir = secureDir
    this.unbackup = unbackup
    this.sealer = sealer
    this.keysDir = keysDir
    this.clearedDir = clearedDir
    this.erasure = new Erasure(eraseDir)
    this.dataDirs = dataDirs
    this.backgroundsDir = backgroundsDir
    this.calendarsDir = calendarsDir
    this.recordingsDir = recordingsDir
    this.myNotesDir = myNotesDir
    this.extensionDir = extensionDir
    this.background = background
    this._backgrounds = null
    this._calendars = null
    this.purgeRoom = purgeRoom
    this.peersDir = peersDir
    this._erasing = null
    this.identity = null
    this.account = null
    this.privacy = privacyOf()
    this._pending = null
  }

  async _open() {
    this._calendarTimer = setInterval(() => this.checkCalendar(), CALENDAR_EVERY)
    this._calendarTimer.unref()
    for (const plan of await this.erasure.pending()) await this._finishErase(plan)
    const saved = await this.words.read()
    if (saved) return await this._login(saved.trim().split(/\s+/), { pair: true })
    if (this.words.locked) return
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

  get wordsLocked() {
    return !this.identity && this.words.locked === true
  }

  get enterprise() {
    if (!this.extension) return false
    return this.identity ? this.account.extension !== null : true
  }

  async openWords() {
    await this.ready()
    await this._erasing?.catch(noop)
    if (this.identity || this._linking) return
    const saved = await this.words.read()
    if (saved) await this._login(saved.trim().split(/\s+/), { pair: true })
    this.emit('identity', this.me)
  }

  get state() {
    if (!this.identity) return this._linking ? 'linking' : 'none'
    if (this.account.opened) return 'ready'
    return this.identity.words ? 'pairing' : 'linking'
  }

  get me() {
    if (!this.identity) return null
    const profile = this.account.profile
    return {
      key: this.identity.hex,
      tag: this.identity.tag,
      name: profile ? profile.name : null,
      look: profile ? profile.look : 0,
      status: profile ? statusOf(profile) : '',
      clears: profile && statusOf(profile) ? profile.clears : 0,
      photo: profile ? photoUrl(profile.photo) : null,
      words: this.identity.words,
      wordsSealed: this.identity.words === true && this.words.sealed === true
    }
  }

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
    await this._erasing?.catch(noop)
    if (this.identity) throw new Error('Already logged in')
    const words = this._pending
    await this._login(words, { origin: 'created' })
    await this.account.roomList.setProfile({ name: name.trim(), look, status: '' })
    await this._keepWords(words)
    this._pending = null
    this.emit('identity', this.me)
  }

  async restore(words) {
    checkWords(words)
    await this.ready()
    await this._erasing?.catch(noop)
    if (this.identity) throw new Error('Already logged in')
    const identity = await Identity.from(words)
    const held = await Account.hasAccount(await this._storeOf(identity))
    await this._login(words, { pair: !held, rejoin: true, identity })
    await this._keepWords(words)
    this.emit('identity', this.me)
  }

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

  async stopLinking() {
    const request = this._linking
    this._linking = null
    await request?.close()
    if (!this.identity) this.emit('identity', null)
  }

  retryLink() {
    if (!this._linking) throw new Error('Not linking')
    this._linking.retry()
  }

  linkStatus() {
    return this._linking ? this._linking.view() : null
  }

  async _linkAccepted(request, { identity, pairingSecret }) {
    const hex = b4a.toString(identity, 'hex')
    const store = await this._storeOf({ hex, pairingSecret })
    request.writer(await Account.linkAt(store))
  }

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

  async _loginDevice(saved) {
    const identity = Identity.fromDevice(saved)
    const joined = saved.account ? { key: saved.account, encryptionKey: saved.encryptionKey } : null
    await this._login(null, { identity, joined })
  }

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

  async askPinReset() {
    return await this.requireAccount().links.askPinReset()
  }

  stopPinReset() {
    this.account?.links.stopPinReset()
  }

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

  startFresh() {
    if (this.state !== 'pairing') throw new Error('Not waiting for another device')
    this.account.opener.startFresh()
  }

  useLinkCode(code) {
    if (this.state !== 'pairing') throw new Error('Not waiting for another device')
    this.account.opener.useLinkCode(code)
  }

  async getWords() {
    const saved = this.identity && this.identity.words && (await this.words.read())
    if (!saved) throw new Error('No identity on this device')
    return saved.trim().split(/\s+/)
  }

  async logout({ erase = false, removed = false } = {}) {
    if (!this.identity) return
    if (!this.identity.words) erase = true
    if (erase) this.requireAccount()
    const account = this.account
    const identity = this.identity
    this.account = null
    this.identity = null
    this._aside = account
    if (!identity.words && !removed) {
      try {
        await account.devices.leave()
      } catch (err) {
        this._back(account, identity)
        throw err
      }
    }
    if (!erase) {
      try {
        await account.logout()
      } finally {
        this._aside = null
      }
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
      // a linked device that took the words keeps them before it signs in with them
      const words = await this.words.hash()
      plan = { v: 1, identity: identity.hex, tag: tagOf(identity), words }
      plan = { ...plan, ...(await account.erasePlan()) }
      await this.erasure.start(plan)
    } catch (err) {
      this._back(account, identity)
      throw err
    }
    try {
      try {
        await account.logout()
      } finally {
        this._aside = null
      }
      await this._finishErase(plan)
    } finally {
      this.emit('identity', null)
    }
  }

  async _finishErase(plan) {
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
    if ((await this.deviceFile.identity()) === plan.identity) await this.deviceFile.remove()
    this._calendars = null
    await this.erasure.bump(plan.tag)
    await this.erasure.done(plan.identity)
    this.emit('pin-reset', { why: 'erased', by: null })
    this.reclaim?.soon(0, { full: true })
  }

  async setProfile({ name, look, status = '', clears, photo }) {
    const account = this.requireAccount()
    checkProfile({ name, look, status, clears: status ? (clears ?? 0) : 0 })
    await account.roomList.setProfile((kept) => {
      const keep = clears === undefined && kept?.clears > Date.now() && status === statusOf(kept)
      if (status && clears && clears <= Date.now()) {
        throw new Error('A status clears at a time still to come')
      }
      return {
        name: name.trim(),
        look,
        status,
        clears: status ? (keep ? kept.clears : (clears ?? 0)) : 0,
        photo: photoFromView(photo)
      }
    })
    this.emit('identity', this.me)
  }

  checkName(name) {
    const problem = nickProblem(name)
    if (problem) return { available: false, reason: problem }
    return { available: true, reason: null }
  }

  setPrivacy(privacy) {
    this.privacy = privacyOf(privacy)
    if (this.account) this.account.readState.setPrivacy(this.privacy)
  }

  backgrounds() {
    if (!this.identity || !this.backgroundsDir) throw new Error('Log in first')
    const identity = b4a.toString(this.identity.key, 'hex')
    if (this._backgrounds?.identity !== identity) {
      const dir = path.join(this.backgroundsDir, identity)
      this._backgrounds = { identity, store: new Backgrounds(dir, { encode: this.background }) }
    }
    return this._backgrounds.store
  }

  calendars() {
    if (!this.identity || !this.calendarsDir) throw new Error('Log in first')
    const identity = b4a.toString(this.identity.key, 'hex')
    if (this._calendars?.identity !== identity) {
      const dir = path.join(this.calendarsDir, identity)
      this._calendars = { identity, store: new Calendars(dir, { sealer: this.sealer }) }
    }
    return this._calendars.store
  }

  requireAccount() {
    if (!this.account) throw new Error('Log in first')
    if (!this.account.opened) throw new Error('Still waiting for your other devices')
    return this.account
  }

  async _login(words, { identity = null, ...opts } = {}) {
    identity ||= await Identity.from(words)
    if (words && (await this.deviceFile.identity()) === identity.hex) {
      await this.deviceFile.remove().catch(logged('the linked key the words replace'))
    }
    const account = this._newAccount(identity, await this._storeOf(identity), opts)
    const waiting = new Promise((resolve) => account.once('pairing', resolve))
    await Promise.race([account.ready(), waiting])
    this.identity = identity
    this.account = account
    if (account.opened) this._followSwarms(account)
    this.checkCalendar()
    if (!account.opened) this._whenOpen(account)
    else if (account.removed) await this._removed(account)
  }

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
      joined,
      extension: this.extension,
      relays: this.relays,
      dhtBootstrap: this.dhtBootstrap,
      release: this.release,
      bootstrap: identity.words ? (key, avoid) => this._bootstrap(identity, key, avoid) : null,
      readWords: identity.words ? () => this._readWords(identity) : null,
      takeWords: identity.words ? null : (words) => this._takeWords(identity, words),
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
      myNotesDir: this.myNotesDir && path.join(this.myNotesDir, identity.hex),
      extensionDir: this.extensionDir && path.join(this.extensionDir, identity.hex),
      peersFile: this.peersDir && path.join(this.peersDir, identity.hex, 'peers.json')
    })
    for (const name of EVENTS) account.on(name, (...args) => this.emit(name, ...args))
    account.on('profile', () => {
      if (this.account === account) this.emit('identity', this.me)
    })
    account.on('removed', () => this._removed(account).catch(noop))
    account.on('moved', () => this._moved(account).catch(noop))
    account.on('words-kept', (words) => {
      this._becomeWords(account, words).catch(logged('signing in with the words'))
    })
    account.on('pin-reset-approved', ({ by }) => {
      if (this.account === account) this.emit('pin-reset', { why: 'proof', by })
    })
    // dropped until this is the signed-in account: the window asks again when it hears the identity
    account.on('extension', (message) => {
      if (this.account === account) this.emit('extension', message)
    })
    return account
  }

  async _bootstrap(identity, key, avoid = [identity.lineage]) {
    return await bootstrapFor(await this._readWords(identity), key, avoid)
  }

  async _readWords(identity) {
    const saved = await this.words.read()
    if (!saved || this.identity !== identity) throw new Error('The words aren’t on this device')
    return saved.trim().split(/\s+/)
  }

  // the linked key stays until the words sign in (_login), so a failure here leaves it working
  async _takeWords(identity, words) {
    if (this.identity !== identity || identity.words) throw new Error('Not this device’s account')
    checkWords(words)
    if ((await identityOf(words)) !== identity.hex) throw new Error(WRONG_WORDS)
    if (this.identity !== identity) throw new Error('Not this device’s account')
    await this.words.write(words.join(' '))
  }

  async _becomeWords(account, words) {
    const identity = await Identity.from(words)
    if (this.account !== account) {
      console.error('the words came to an account that closed')
      return
    }
    this.account = null
    this.identity = null
    try {
      await account.close().catch(logged('closing the linked account'))
      await this._login(words, { identity })
    } finally {
      this.emit('identity', this.me)
    }
  }

  _whenOpen(account) {
    account
      .ready()
      .then(() => {
        if (this.account === account) {
          this._followSwarms(account)
          this.checkCalendar()
          this.emit('identity', this.me)
        }
      }, noop)
      .catch(logged('identity'))
  }

  async _removed(account) {
    if (this.account !== account) return
    const info = await account.devices.removedInfo().catch(() => ({ by: null, at: Date.now() }))
    let erased = true
    try {
      await this.logout({ erase: true, removed: true })
    } catch (err) {
      console.error('the erase after a removal did not run:', err?.message)
      erased = false
      await this.logout({ removed: true })
    }
    this.emit('removed', { ...info, erased })
  }

  async _moved(account) {
    if (this.account !== account) return
    await account.close()
    if (this.account !== account) return
    const store = await this._storeOf(this.identity)
    this.account = this._newAccount(this.identity, store, { pair: true })
    this._whenOpen(this.account)
  }

  async suspend() {
    await this.account?.refresher.suspend()
  }

  async resume() {
    return (await this.account?.refresher.resume()) === true
  }

  async suspendSwarms() {
    this._swarmsSuspended = true
    await this._swarmsFollow()
  }

  async resumeSwarms() {
    this._swarmsSuspended = false
    await this._swarmsFollow()
  }

  // an account a log out has set aside keeps its extension running until it closes
  _swarmsFollow() {
    return Promise.all([this.account, this._aside].map((account) => this._swarmStep(account)))
  }

  // an account that opens, or is back after a log out that failed, takes the app's current state
  _followSwarms(account) {
    this._swarmStep(account).catch(logged('extension'))
  }

  // one step at a time, each once: a resume never starts before the suspend it follows has settled
  _swarmStep(account) {
    const extension = account?.extension
    if (!extension) return Promise.resolve()
    const step = this._swarmsSuspended ? 'suspend' : 'resume'
    const last = this._swarmSteps.get(extension) ?? { step: null, done: Promise.resolve() }
    if (last.step === step) return last.done
    const done = last.done.then(() => (account.closed ? undefined : extension[step]()))
    this._swarmSteps.set(extension, { step, done: done.catch(noop) })
    return done
  }

  _back(account, identity) {
    this.account = account
    this.identity = identity
    this._aside = null
    this._followSwarms(account)
  }

  checkCalendar() {
    const account = this.account
    if (!account?.opened || !this.calendarsDir) return
    const set = (busy) => this.account === account && account.readState.setCalendarBusy(busy)
    this.calendars()
      .busyAt(Date.now())
      .then(set, (err) => {
        set(false)
        logged('calendar')(err)
      })
  }

  async _close() {
    clearInterval(this._calendarTimer)
    await this._linking?.close().catch(noop)
    if (this.account) await this.account.close()
    await this._pairing?.close()
    await this._erasing?.catch(noop)
    await this.erasure.close()
  }
}

function noop() {}

const MAX_WORDS_FILE = 64 * 1024
const LINK_POLL = 10 * 1000
const WRONG_WORDS = 'Those words don’t open this account'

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

function checkProfile({ name, look, status, clears = 0 }) {
  const problem = nickProblem(name)
  if (problem === 'short') throw new Error('Nickname must be at least 3 characters')
  if (problem === 'long') throw new Error(`Nickname must be at most ${NICK_MAX} characters`)
  if (!isValidLook(look)) throw new Error('Pick one of the five looks')
  if (!isValidStatus(status)) throw new Error(`Status must be at most ${MAX_STATUS} characters`)
  if (clears !== 0 && !(Number.isSafeInteger(clears) && clears > Date.now() && clears <= MAX_AT)) {
    throw new Error('A status clears at a time still to come')
  }
}
