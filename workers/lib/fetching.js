const { performance } = require('perf_hooks')

const GIF_CAP = 8 * 1000 * 1000
const AUTO_CLIPS = 20
const PER_MS = 60 * 1000
const GIF = 'image/gif'

function isGifMessage(message) {
  const files = message?.info?.files
  if (message?.info?.clip === true || !Array.isArray(files) || files.length === 0) return false
  return files.every(
    (file) => file?.type === GIF && Number.isSafeInteger(file.size) && file.size <= GIF_CAP
  )
}

function isGif(bytes) {
  if (!bytes || bytes.byteLength < 6) return false
  const head = String.fromCharCode(...bytes.subarray(0, 6))
  return head === 'GIF87a' || head === 'GIF89a'
}

class Pace {
  constructor({ most = AUTO_CLIPS, per = PER_MS, now = () => performance.now() } = {}) {
    this.most = most
    this.per = per
    this.now = now
    this.taken = new Map()
  }

  take(sender) {
    const now = this.now()
    const times = (this.taken.get(sender) || []).filter((at) => now - at < this.per)
    const ok = times.length < this.most
    if (ok) times.push(now)
    if (times.length > 0) this.taken.set(sender, times)
    else this.taken.delete(sender)
    return ok
  }
}

module.exports = { isGifMessage, isGif, Pace, GIF_CAP, AUTO_CLIPS, PER_MS }
