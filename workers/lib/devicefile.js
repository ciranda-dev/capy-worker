const b4a = require('b4a')
const fs = require('fs')
const { WholeFile } = require('./shred')

// What a device without the words keeps: instead of
// identity-mnemonic.txt, a small file next to it, device-identity.json, readable by this user only
// (mode 0600), with the identity's public key, this device's own key pair, the proof the device
// that keeps the words made for that key when the person accepted it, and the pairing secret.
// Sealed with the system's keychain where there is a real one, through main (seal.js, as 13.2
// seals a secure room's file); plain where there's none (Linux's basic_text), which Settings says.
// A copied file signs as you until the device is removed: then every 1.0.12 device refuses its
// lineage (lineage.js). Written whole (shred.js's WholeFile: a temporary file renamed over it), so
// a crash leaves the old one or the new one
const VERSION = 1 // plain
const SEALED = 2
const MAX_FILE = 64 * 1024
const HEX = /^[0-9a-f]+$/

const FIELDS = { identity: 32, publicKey: 32, secretKey: 64, proof: 0, pairingSecret: 32 }
// and the account it was let into ({ key, encryptionKey }), which it opens with until its own
// writer's core knows it (Autobase keeps the account's keys there from then on)
const ACCOUNT = { account: 32, encryptionKey: 32 }

// The fields as buffers, from their hex, or null when one isn't what it should be
function savedOf(data) {
  if (!data || typeof data !== 'object') return null
  const saved = {}
  for (const [name, bytes] of Object.entries(FIELDS)) {
    const text = data[name]
    if (typeof text !== 'string' || !HEX.test(text) || text.length % 2 !== 0) return null
    if (bytes && text.length !== bytes * 2) return null
    if (!bytes && (text.length === 0 || text.length > 8192)) return null
    saved[name] = b4a.from(text, 'hex')
  }
  for (const [name, bytes] of Object.entries(ACCOUNT)) {
    const text = data[name]
    saved[name] =
      typeof text === 'string' && text.length === bytes * 2 && HEX.test(text)
        ? b4a.from(text, 'hex')
        : null
  }
  return saved
}

function textOf(saved) {
  const data = { v: VERSION }
  for (const name of Object.keys(FIELDS)) data[name] = b4a.toString(saved[name], 'hex')
  for (const name of Object.keys(ACCOUNT)) {
    if (saved[name]) data[name] = b4a.toString(saved[name], 'hex')
  }
  return JSON.stringify(data)
}

function jsonOf(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

// file: where it lives; sealer: seal.js's (null writes it plain). read() resolves with the saved
// fields ({ identity, publicKey, secretKey, proof, pairingSecret }, buffers) or null when there's
// none or it can't be opened here (a keychain reset, another user's); sealed says whether the last
// read or write was sealed
class DeviceFile {
  constructor(file, sealer = null) {
    this.file = file
    this.sealer = sealer
    this.sealed = false
  }

  async read() {
    let text = null
    try {
      text = await fs.promises.readFile(this.file, 'utf8')
    } catch (err) {
      if (err.code === 'ENOENT') return null
      throw err
    }
    if (text.length > MAX_FILE) return null
    const data = jsonOf(text)
    if (data?.v === VERSION) {
      this.sealed = false
      return savedOf(data)
    }
    if (data?.v !== SEALED || typeof data.sealed !== 'string' || !this.sealer) return null
    const opened = await this.sealer.open(data.sealed)
    const saved = savedOf(jsonOf(opened))
    if (!saved || b4a.toString(saved.identity, 'hex') !== data.identity) return null
    this.sealed = true
    return saved
  }

  async write(saved) {
    const plain = textOf(saved)
    const sealed = this.sealer ? await this.sealer.seal(plain) : null
    this.sealed = sealed !== null
    const text = sealed
      ? JSON.stringify({ v: SEALED, identity: b4a.toString(saved.identity, 'hex'), sealed })
      : plain
    await new WholeFile(this.file, () => text).save()
  }

  // The identity (hex) the file is for, without opening a seal, or null
  async identity() {
    const text = await fs.promises.readFile(this.file, 'utf8').catch(() => null)
    const data = text && text.length <= MAX_FILE ? jsonOf(text) : null
    const hex = data?.identity
    return typeof hex === 'string' && /^[0-9a-f]{64}$/.test(hex) ? hex : null
  }

  async remove() {
    await fs.promises.rm(this.file, { force: true })
  }
}

// The same in memory, for a session made without a file (tests)
class MemoryDeviceFile {
  constructor(saved = null) {
    this.saved = saved
    this.sealed = false
  }

  read() {
    return Promise.resolve(this.saved)
  }

  write(saved) {
    this.saved = savedOf(jsonOf(textOf(saved)))
    return Promise.resolve()
  }

  identity() {
    return Promise.resolve(this.saved ? b4a.toString(this.saved.identity, 'hex') : null)
  }

  remove() {
    this.saved = null
    return Promise.resolve()
  }
}

module.exports = { DeviceFile, MemoryDeviceFile, savedOf }
