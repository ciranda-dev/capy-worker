// Whether a new version of Capy can run on this computer. Capy 1.0.18 runs on Electron 45,
// which needs macOS 13: a 1.0.17 app on macOS 12 would download it, swap it in and never open
// again. So before an update is offered, and again before it is applied, the new app's own
// Info.plist says the oldest macOS it takes (LSMinimumSystemVersion, Apple's key for it), and
// this computer's version is read where macOS itself keeps it (/System/Library/CoreServices/
// SystemVersion.plist, ProductVersion, what `sw_vers` says), or else worked out from the kernel's
// release (os.release(): Darwin 20 is macOS 11, …, 24 is macOS 15, 25 is macOS 26). An update
// this computer can't run is held, with a reason the update card says ("Capy {version} needs
// macOS {min} or later"), and never applied. Windows and Linux declare no minimum in their
// builds: nothing is held there. Pure but for systemOf's one read, so Node and Bare test it.
const SYSTEM_PLIST = '/System/Library/CoreServices/SystemVersion.plist'
const MAX_PART = 9999

// A plist's <string> under a key, or null
function plistString(text, key) {
  const pattern = new RegExp('<key>' + key + '</key>\\s*<string>([^<]{1,40})</string>')
  const match = pattern.exec(String(text ?? ''))
  return match ? match[1].trim() : null
}

// A version as dotted numbers ('13', '13.0', '13.5.1'), or null for anything else
function versionOf(value) {
  if (typeof value !== 'string' || !/^\d{1,4}(\.\d{1,4}){0,3}$/.test(value)) return null
  return value
}

// The oldest macOS an app's Info.plist says it takes, or null when it says none
function minimumOf(infoPlist) {
  return versionOf(plistString(infoPlist, 'LSMinimumSystemVersion'))
}

// macOS's version from the kernel's release, its major number only: Darwin 20 is macOS 11 up to
// 24, macOS 15; Apple then numbered macOS by the year, so Darwin 25 is macOS 26; before 20, 10.x
function macosOfDarwin(release) {
  const major = Number.parseInt(String(release ?? ''), 10)
  if (!Number.isInteger(major) || major < 5 || major > MAX_PART) return null
  if (major >= 25) return String(major + 1)
  if (major >= 20) return String(major - 9)
  return '10.' + (major - 4)
}

// This computer's macOS, or null where it isn't a Mac or nothing says. SystemVersion.plist first;
// a 10.16 there is the compatibility answer macOS gives old builds, not this Mac's version
async function systemOf({ platform, fsp, release, plist = SYSTEM_PLIST }) {
  if (platform !== 'darwin') return null
  try {
    const version = versionOf(plistString(await fsp.readFile(plist, 'utf8'), 'ProductVersion'))
    if (version && version !== '10.16') return version
  } catch {}
  return macosOfDarwin(release)
}

// a against b, part by part: -1, 0 or 1. Only as many parts as `a` has are compared, so a version
// known to its major number only ('13', from the kernel) is never older than '13.5'
function compare(a, b) {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let i = 0; i < left.length; i++) {
    const r = right[i] ?? 0
    if (left[i] !== r) return left[i] < r ? -1 : 1
  }
  return 0
}

// Why the new version can't run here: { os, min } when this computer is older than its minimum,
// else null (not a Mac, no minimum said, or this computer's version not known)
function tooOld({ platform, minimum, system }) {
  if (platform !== 'darwin' || !versionOf(minimum) || !versionOf(system)) return null
  return compare(system, minimum) < 0 ? { os: 'macOS', min: minimum } : null
}

module.exports = { SYSTEM_PLIST, minimumOf, macosOfDarwin, systemOf, compare, tooOld }
