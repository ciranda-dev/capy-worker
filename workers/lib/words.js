const b4a = require('b4a')
const fs = require('fs')
const path = require('path')
const { WholeFile } = require('./shred')
const { wordsHash } = require('./erase')

// The 24 words on this device (the docs keep them in a file next to the corestore). They are the
// whole account, so where the host seals them (a phone's keychain, and a computer's through
// its main's safeStorage, as 13.2 seals a secure room's file, seal.js) they live in
// identity-mnemonic.sealed, which opens only on this device for this user: a copied file or a
// backup opens nothing. Where it doesn't (the host has no keychain) they stay in
// identity-mnemonic.txt, readable by this user only (mode 0600), as before.
// - The plain file of an earlier version is moved into the sealed one at the next start, then
//   overwritten and removed from the disk. One that can't be sealed yet stays where it is, as it
//   was, and is moved at a later start: nothing is lost, and nothing new is written plain.
// - Where the host seals, words are never written plain: a seal that fails throws. Only the host's
//   own 'unavailable' (it has no keychain at all: a phone build without the module, a computer on
//   Linux's basic_text) writes the plain file, as before, and the app says so (me.wordsSealed).
// - A sealed file this device can't open (its keychain item gone: reset, another install) is
//   `locked`: read() answers null, and the app says so and offers Recovery with the 24 words.
// The sealed file says, outside the seal, the hash erase.js keeps of the words (never the words),
// so Log out and erase removes it even when it can't be opened
const PLAIN = 'identity-mnemonic.txt'
const SEALED = 'identity-mnemonic.sealed'
const VERSION = 1
const MAX_FILE = 64 * 1024
const HASH = /^[0-9a-f]{64}$/

class WordsFile {
  // dir: the app's storage; sealer: seal.js's; seal: whether this host seals the words
  constructor(dir, { sealer = null, seal = false } = {}) {
    this.plain = path.join(dir, PLAIN)
    this.file = path.join(dir, SEALED)
    this.sealer = sealer
    this.seal = seal === true && sealer !== null
    this.locked = false // a sealed file that didn't open here at the last read
    this.sealed = false // whether the words are in the sealed file now
  }

  // The words, or null when there are none or they can't be opened here (locked)
  async read() {
    const plain = await readText(this.plain)
    if (plain !== null) {
      this.locked = false
      this.sealed = false
      if (this.seal) await this._move(plain)
      return plain
    }
    const saved = await this._saved()
    if (!saved) {
      this.locked = false
      this.sealed = false
      return null
    }
    const opened = this.sealer ? await this.sealer.tryOpen(saved.sealed) : { reason: 'none' }
    if (!opened.ok || wordsHash(opened.text) !== saved.hash) {
      console.error('the words did not open on this device:', opened.reason || 'not the same words')
      this.locked = true
      this.sealed = true
      return null
    }
    this.locked = false
    this.sealed = true
    return opened.text
  }

  async write(words) {
    if (this.seal) {
      const answer = await this.sealer.trySeal(words)
      if (answer.ok) {
        await this._writeSealed(words, answer.sealed)
        await shred(this.plain)
        return
      }
      if (answer.reason !== 'unavailable') {
        throw new Error(
          'Capy couldn’t seal your words on this device. Nothing was saved: try again.'
        )
      }
    }
    // No keychain to seal with: the plain file, as before
    await fs.promises.mkdir(path.dirname(this.plain), { recursive: true })
    await fs.promises.writeFile(this.plain, words, { mode: 0o600 })
    await fs.promises.rm(this.file, { force: true })
    this.locked = false
    this.sealed = false
  }

  async remove() {
    await shred(this.plain)
    await fs.promises.rm(this.file, { force: true })
    this.locked = false
    this.sealed = false
  }

  // erase.js's hash of the words here, read without opening a seal; null with none
  async hash() {
    const plain = await readText(this.plain)
    if (plain !== null) return wordsHash(plain)
    return (await this._saved())?.hash ?? null
  }

  // An earlier version's plain file, sealed: then gone from the disk. Kept as it is when the
  // seal doesn't take it this time
  async _move(plain) {
    const answer = await this.sealer.trySeal(plain)
    if (!answer.ok) {
      console.error('the words stay in their old file until they can be sealed:', answer.reason)
      return
    }
    await this._writeSealed(plain, answer.sealed)
    await shred(this.plain)
  }

  async _writeSealed(words, sealed) {
    const text = JSON.stringify({ v: VERSION, hash: wordsHash(words), sealed })
    await new WholeFile(this.file, () => text).save()
    this.locked = false
    this.sealed = true
  }

  // The sealed file as { hash, sealed }, or null when there's none (or it isn't one)
  async _saved() {
    const text = await readText(this.file)
    if (text === null || text.length > MAX_FILE) return null
    let data = null
    try {
      data = JSON.parse(text)
    } catch {
      return null
    }
    if (data?.v !== VERSION || typeof data.sealed !== 'string' || !HASH.test(data.hash)) {
      return null
    }
    return { hash: data.hash, sealed: data.sealed }
  }
}

async function readText(file) {
  try {
    return await fs.promises.readFile(file, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
}

// A plain words file overwritten with zeros, synced, then removed: its bytes don't stay where it
// was written. (On flash the system may still write elsewhere; there the file's own encryption key,
// iOS's Data Protection and Android's file-based encryption, goes with it.) No file: nothing to do
async function shred(file) {
  let handle = null
  try {
    handle = await fs.promises.open(file, 'r+')
  } catch (err) {
    if (err.code === 'ENOENT') return
    throw err
  }
  try {
    const { size } = await handle.stat()
    if (size > 0) await handle.write(b4a.alloc(size), 0, size, 0)
    await handle.sync()
  } finally {
    await handle.close()
  }
  await fs.promises.unlink(file)
}

module.exports = { WordsFile, PLAIN, SEALED, shred }
