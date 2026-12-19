const fs = require('fs')
const path = require('path')

const WHISPER = 'whispercpp-transcription'
const PARAKEET = 'parakeet-transcription'
const ENGINES = [WHISPER, PARAKEET]
const MARKER = '.coreml-companions.json'
const SETS = 'sets'

const VAD = 'VAD_SILERO_5_1_2'
const VAD_PARAMS = { threshold: 0.5, minSpeechDurationMs: 250, speechPadMs: 200 }

function engineOf(modelSrc) {
  return modelSrc && modelSrc.engine === PARAKEET ? 'parakeet' : 'whisper'
}

const GPU = new Set(['WHISPER_LARGE_V3_TURBO'])

function loadConfig(modelSrc, language, { gpu = false, vad = null } = {}) {
  if (engineOf(modelSrc) === 'parakeet') return {}
  return {
    audioFormat: 's16le',
    language,
    ...(vad && { vadModelSrc: vad, vadParams: { ...VAD_PARAMS } }),
    ...(gpu && { contextParams: { useGpu: true } })
  }
}

function spokenOf(modelSrc, language) {
  if (engineOf(modelSrc) === 'parakeet') return ''
  return language && language !== 'auto' ? language : ''
}

function detectedOf(text, detectMultiple) {
  if (typeof text !== 'string' || text.trim() === '') return ''
  const [best, next] = detectMultiple(text, 2)
  if (!best || best.code === 'und' || typeof best.code !== 'string') return ''
  if (next && next.probability * 2 > best.probability) return ''
  return best.code.slice(0, 8)
}

function listing(modelsDir) {
  const names = readdir(modelsDir)
  const sets = readdir(path.join(modelsDir, SETS)).map((key) => ({
    dir: path.join(modelsDir, SETS, key),
    entries: readdir(path.join(modelsDir, SETS, key))
  }))
  return { dir: modelsDir, names, sets }
}

function entriesOf(modelSrc, list, platform) {
  return placesOf(modelSrc, list, platform).map((place) => ({
    path: place.path,
    whole: place.whole
  }))
}

function fileOf(modelSrc, list, platform) {
  return placesOf(modelSrc, list, platform).find((place) => place.whole)?.file ?? null
}

function companionBytesOf(modelSrc, list, platform) {
  const place = placesOf(modelSrc, list, platform).find((one) => one.path !== one.file)
  if (!place) return null
  let files
  try {
    files = JSON.parse(fs.readFileSync(path.join(place.path, MARKER), 'utf8')).files
  } catch {
    return null
  }
  if (!Array.isArray(files)) return null
  let bytes = 0
  for (const entry of files) {
    if (!entry || typeof entry.targetName !== 'string') return null
    const where = path.join(place.path, entry.targetName)
    if (where === place.file) continue
    try {
      bytes += fs.statSync(where).size
    } catch {
      return null
    }
  }
  return bytes
}

function placesOf(modelSrc, list, platform) {
  if (!modelSrc || typeof modelSrc !== 'object') return []
  const file = String(modelSrc.registryPath || modelSrc.src || '')
    .split('/')
    .pop()
  if (!file) return []
  const size = modelSrc.expectedSize ?? null
  const found = []
  for (const name of list.names) {
    if (!name.endsWith('_' + file)) continue
    const where = path.join(list.dir, name)
    found.push({ path: where, whole: sizeIs(where, size), file: where })
  }
  for (const set of list.sets) {
    if (!set.entries.includes(file)) continue
    const where = path.join(set.dir, file)
    found.push({
      path: set.dir,
      whole: sizeIs(where, size) && companionsHere(set, platform),
      file: where
    })
  }
  return found
}

function companionsHere(set, platform) {
  if (!set.entries.includes(MARKER)) return platform !== 'darwin'
  let files
  try {
    files = JSON.parse(fs.readFileSync(path.join(set.dir, MARKER), 'utf8')).files
  } catch {
    return false
  }
  if (!Array.isArray(files) || files.length === 0) return false
  return files.every(
    (entry) =>
      entry !== null &&
      typeof entry === 'object' &&
      typeof entry.targetName === 'string' &&
      sizeIs(path.join(set.dir, entry.targetName), entry.expectedSize ?? null)
  )
}

function sizeIs(file, size) {
  try {
    const stat = fs.statSync(file)
    return size === null || stat.size === size
  } catch {
    return false
  }
}

function readdir(dir) {
  try {
    return fs.readdirSync(dir)
  } catch {
    return []
  }
}

function progressOf(progress) {
  const set = progress && progress.fileSetInfo
  if (set && Number(set.overallTotal) > 0) {
    return {
      percentage: Number(set.overallPercentage) || 0,
      downloaded: Number(set.overallDownloaded) || 0,
      total: Number(set.overallTotal)
    }
  }
  return {
    percentage: Number(progress && progress.percentage) || 0,
    downloaded: Number(progress && progress.downloaded) || 0,
    total: Number(progress && progress.total) || 0
  }
}

function companionOf(modelSrc) {
  const set = modelSrc !== null && typeof modelSrc === 'object' ? modelSrc.companionSet : null
  if (!set || typeof set !== 'object' || typeof set.setKey !== 'string' || !set.setKey) return null
  if (!/^[\w.-]+$/.test(set.setKey) || set.setKey.startsWith('.')) return null
  const files = (Array.isArray(set.files) ? set.files : []).filter(
    (entry) =>
      entry !== null &&
      typeof entry === 'object' &&
      typeof entry.targetName === 'string' &&
      entry.targetName !== '' &&
      !entry.targetName.split('/').includes('..')
  )
  return files.length > 0 ? { setKey: set.setKey, files } : null
}

function setSizeOf(modelSrc) {
  const set = companionOf(modelSrc)
  if (!set) return null
  return set.files.reduce((sum, entry) => sum + (Number(entry.expectedSize) || 0), 0)
}

function setHere(modelSrc, list) {
  const set = companionOf(modelSrc)
  if (!set) return false
  const dir = path.join(list.dir, SETS, set.setKey)
  return set.files.every((entry) =>
    sizeIs(path.join(dir, entry.targetName), entry.expectedSize ?? null)
  )
}

function partialOf(modelSrc, list) {
  if (!modelSrc || typeof modelSrc !== 'object') return []
  const found = new Set()
  const file = String(modelSrc.registryPath || modelSrc.src || '')
    .split('/')
    .pop()
  const size = modelSrc.expectedSize ?? null
  if (file) {
    for (const name of list.names) {
      if (name.endsWith('_' + file)) short(path.join(list.dir, name), size, found)
    }
    for (const set of list.sets) {
      if (set.entries.includes(file)) short(path.join(set.dir, file), size, found)
    }
  }
  const set = companionOf(modelSrc)
  if (set) {
    for (const entry of set.files) {
      const where = path.join(list.dir, SETS, set.setKey, entry.targetName)
      short(where, entry.expectedSize ?? null, found)
    }
  }
  return [...found]
}

function short(file, size, found) {
  if (size === null) return
  try {
    if (fs.statSync(file).size !== size) found.add(file)
  } catch {}
}

function isCached(modelSrc, list, platform, vad = null) {
  const whole = (src) => entriesOf(src, list, platform).some((entry) => entry.whole)
  if (!whole(modelSrc)) return false
  return !vad || modelSrc === vad || engineOf(modelSrc) !== 'whisper' || whole(vad)
}

function vadLeft(vad, others, list, platform) {
  if (!vad) return []
  const kept = others.some(
    (src) => src !== vad && engineOf(src) === 'whisper' && entriesOf(src, list, platform).length
  )
  return kept ? [] : entriesOf(vad, list, platform)
}

module.exports = {
  ENGINES,
  GPU,
  WHISPER,
  PARAKEET,
  VAD,
  VAD_PARAMS,
  engineOf,
  loadConfig,
  spokenOf,
  detectedOf,
  listing,
  entriesOf,
  fileOf,
  companionBytesOf,
  isCached,
  vadLeft,
  progressOf,
  companionOf,
  setSizeOf,
  setHere,
  partialOf
}
