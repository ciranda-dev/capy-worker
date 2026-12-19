const SYSTEM_PLIST = '/System/Library/CoreServices/SystemVersion.plist'
const MAX_PART = 9999

function plistString(text, key) {
  const pattern = new RegExp('<key>' + key + '</key>\\s*<string>([^<]{1,40})</string>')
  const match = pattern.exec(String(text ?? ''))
  return match ? match[1].trim() : null
}

function versionOf(value) {
  if (typeof value !== 'string' || !/^\d{1,4}(\.\d{1,4}){0,3}$/.test(value)) return null
  return value
}

function minimumOf(infoPlist) {
  return versionOf(plistString(infoPlist, 'LSMinimumSystemVersion'))
}

function macosOfDarwin(release) {
  const major = Number.parseInt(String(release ?? ''), 10)
  if (!Number.isInteger(major) || major < 5 || major > MAX_PART) return null
  if (major >= 25) return String(major + 1)
  if (major >= 20) return String(major - 9)
  return '10.' + (major - 4)
}

// SystemVersion.plist first: a 10.16 there is a compatibility answer, not the real version
async function systemOf({ platform, fsp, release, plist = SYSTEM_PLIST }) {
  if (platform !== 'darwin') return null
  try {
    const version = versionOf(plistString(await fsp.readFile(plist, 'utf8'), 'ProductVersion'))
    if (version && version !== '10.16') return version
  } catch {}
  return macosOfDarwin(release)
}

// compare only as many parts as a has, so '13' is never older than '13.5'
function compare(a, b) {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let i = 0; i < left.length; i++) {
    const r = right[i] ?? 0
    if (left[i] !== r) return left[i] < r ? -1 : 1
  }
  return 0
}

function tooOld({ platform, minimum, system }) {
  if (platform !== 'darwin' || !versionOf(minimum) || !versionOf(system)) return null
  return compare(system, minimum) < 0 ? { os: 'macOS', min: minimum } : null
}

module.exports = { SYSTEM_PLIST, minimumOf, macosOfDarwin, systemOf, compare, tooOld }
