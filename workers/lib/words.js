const b4a = require('b4a')
const fs = require('fs')
const path = require('path')
const { WholeFile } = require('@ciranda/tombstone')
const { wordsHash } = require('./erase')

const PLAIN = 'identity-mnemonic.txt'
const SEALED = 'identity-mnemonic.sealed'
const VERSION = 1
const MAX_FILE = 64 * 1024
const HASH = /^[0-9a-f]{64}$/

class WordsFile {
  constructor(dir, { sealer = null, seal = false } = {}) {
    this.plain = path.join(dir, PLAIN)
    this.file = path.join(dir, SEALED)
    this.sealer = sealer
    this.seal = seal === true && sealer !== null
    this.locked = false
    this.sealed = false
  }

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

  async hash() {
    const plain = await readText(this.plain)
    if (plain !== null) return wordsHash(plain)
    return (await this._saved())?.hash ?? null
  }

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
