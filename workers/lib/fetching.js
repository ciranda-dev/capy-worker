// What this device fetches of a message's attachments without a click. Pure: the
// account asks it (account-transfers.js _fetches), and enforces the answer where the fetching
// happens: the downloads of a message's blocks (Incoming), the links the view gets for them and
// what the blob server serves. Nothing else fetches a chat attachment by itself.
//
// Settings → Privacy & security → "Download automatically" (privacy.downloads, on by
// default: what Capy always did). Off, the room's text still comes (its log is replicated whole,
// as the messages need), the capybara stickers (the app's own drawings, named by id: nothing to
// fetch), and GIFs (they travel as files) of at most GIF_CAP each, a fixed safety cap that is
// no setting, whose real bytes are counted as they come and whose first bytes must be a GIF's
// before the view draws one; every photo, video, voice message, video message and other file
// waits for its card's Download. Big files always wait for theirs, whatever the switch.
//
// on, a sender's video and voice messages still come by themselves only AUTO_CLIPS a minute
// (PER_MS), so a flood of them from one modified app can't fill this disk: the next ones wait for
// their Download too.

const GIF_CAP = 8 * 1000 * 1000 // bytes of one GIF fetched without a click
const AUTO_CLIPS = 20
const PER_MS = 60 * 1000
const GIF = 'image/gif'

// Whether a message (as the room reads it) is GIFs only, each of at most GIF_CAP as it says
function isGifMessage(message) {
  const files = message?.info?.files
  if (message?.info?.clip === true || !Array.isArray(files) || files.length === 0) return false
  return files.every(
    (file) => file?.type === GIF && Number.isSafeInteger(file.size) && file.size <= GIF_CAP
  )
}

// Whether bytes begin as a GIF does ('GIF87a' or 'GIF89a')
function isGif(bytes) {
  if (!bytes || bytes.byteLength < 6) return false
  const head = String.fromCharCode(...bytes.subarray(0, 6))
  return head === 'GIF87a' || head === 'GIF89a'
}

// How many clips each sender's came by themselves in the last PER_MS: take(sender) says whether
// one more may, and counts it
class Pace {
  constructor({ most = AUTO_CLIPS, per = PER_MS, now = Date.now } = {}) {
    this.most = most
    this.per = per
    this.now = now
    this.taken = new Map() // sender -> the times its clips came by themselves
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
