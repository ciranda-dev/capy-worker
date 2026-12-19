// The transcription models' side of the AI worker, the part that can be read and tested
// without the SDK. QVAC's registry has two kinds of speech-to-text model that Capy offers, both
// run by @qvac/asr-ggml:
//
//   - Whisper ('whispercpp-transcription'): one .bin file and the Silero voice activity model
//     (VAD, below), a load config with the audio format and the language it is told to expect
//     ('auto' detects), and an answer in timed pieces.
//   - Parakeet ('parakeet-transcription'): one .gguf file. Its TDT 0.6B v3 model detects the
//     language by itself among 25 European ones (QVAC's transcription docs load it with the
//     model alone), so it takes no language and no audio format. On a Mac the SDK also
//     downloads a Core ML encoder next to it, and the two live in one directory under
//     ~/.qvac/models/sets/<key>/ instead of a file of their own.
//
// What the SDK doesn't tell is whether a model is all on this computer without loading it, so
// the cache is read here: a plain file named <hash>_<file> in ~/.qvac/models, or the files of a
// companion set (with `.coreml-companions.json`, which the SDK writes when the whole set has
// come).
const fs = require('fs')
const path = require('path')

const WHISPER = 'whispercpp-transcription'
const PARAKEET = 'parakeet-transcription'
const ENGINES = [WHISPER, PARAKEET]
const MARKER = '.coreml-companions.json'
const SETS = 'sets'

// Whisper writes words where nobody spoke (12). The window's voice detector (renderer
// media/vad.js) only hears that a sound is louder than the room, so a breath, typing or what the
// noise suppressor leaves reaches Whisper as an utterance, and on such a clip Whisper Base writes
// "Thank you.", "고마워요." or a line of Russian or French (measured: 7 of 57 clips of no speech;
// Whisper Small: 18 of 57, mostly "you"). QVAC's transcription docs give Whisper a voice
// activity model, Silero, "optional, recommended": with it whisper.cpp first finds where someone
// speaks and decodes only that, and the same clips come back empty (0 of 57, both models) while
// speech is written as before. So it is part of every Whisper model here: downloaded with it,
// loaded with it, and removed with the last one. Parakeet's strict config takes none (it has its
// own, QVAC's docs say)
const VAD = 'VAD_SILERO_5_1_2'
// Silero's own threshold and shortest speech, and a pad so the edges of a word aren't cut off
const VAD_PARAMS = { threshold: 0.5, minSpeechDurationMs: 250, speechPadMs: 200 }

// 'whisper' or 'parakeet': the engine a registry constant runs on
function engineOf(modelSrc) {
  return modelSrc && modelSrc.engine === PARAKEET ? 'parakeet' : 'whisper'
}

// The models worth the GPU: Whisper large-v3 Turbo takes about 7 s to hear 13 s on this Mac's
// CPU and 1.6 s on its GPU (Metal), the same words; Base and Small are quick enough on the CPU
// they have always run on, and Parakeet needs 50 ms for 13 s there
const GPU = new Set(['WHISPER_LARGE_V3_TURBO'])

// The config loadModel gets for a transcription model. Whisper reads raw s16le at 16 kHz in
// the language it is told, with the voice activity model `vad` (the registry constant, above)
// and, as QVAC's transcription docs show, `contextParams.useGpu`; Parakeet's strict schema takes
// none of it (it listens to what is said)
function loadConfig(modelSrc, language, { gpu = false, vad = null } = {}) {
  if (engineOf(modelSrc) === 'parakeet') return {}
  return {
    audioFormat: 's16le',
    language,
    ...(vad && { vadModelSrc: vad, vadParams: { ...VAD_PARAMS } }),
    ...(gpu && { contextParams: { useGpu: true } })
  }
}

// The language a model was told to expect, as the window's captions use it: '' for Parakeet and
// for a Whisper left to detect it
function spokenOf(modelSrc, language) {
  if (engineOf(modelSrc) === 'parakeet') return ''
  return language && language !== 'auto' ? language : ''
}

// The language an utterance was said in, when the model wasn't told one (a Whisper left to detect
// it, or Parakeet): what QVAC's language detector (@qvac/langdetect-text's detectMultiple, given
// here) reads in the words, kept only when it is at least twice as likely as the next language it
// names. '' when it can't tell, as for "Sim." or "OK": the speaking signals of 10.4 are then
// counted in no language rather than in a wrong one (fluency.js)
function detectedOf(text, detectMultiple) {
  if (typeof text !== 'string' || text.trim() === '') return ''
  const [best, next] = detectMultiple(text, 2)
  if (!best || best.code === 'und' || typeof best.code !== 'string') return ''
  if (next && next.probability * 2 > best.probability) return ''
  return best.code.slice(0, 8)
}

// What is in the models directory: the plain files and, for each companion set, its files
function listing(modelsDir) {
  const names = readdir(modelsDir)
  const sets = readdir(path.join(modelsDir, SETS)).map((key) => ({
    dir: path.join(modelsDir, SETS, key),
    entries: readdir(path.join(modelsDir, SETS, key))
  }))
  return { dir: modelsDir, names, sets }
}

// Where a registry model is on disk: [{ path, whole }], a file or a set's directory. `whole`
// says all of it is here: the file at the size the registry gives, and for a set on a Mac its
// Core ML encoder too (the SDK's own list of what it brought, checked file by file). A part
// that came is listed too, so removing the model takes it away
function entriesOf(modelSrc, list, platform) {
  return placesOf(modelSrc, list, platform).map((place) => ({
    path: place.path,
    whole: place.whole
  }))
}

// The file a registry model loads from, when all of it is on this computer: its plain
// file, or its file in its set's directory; null when it isn't whole here. QVAC's fit check is
// given this file, so it reads the model here and fetches nothing of it (modelfit.js)
function fileOf(modelSrc, list, platform) {
  return placesOf(modelSrc, list, platform).find((place) => place.whole)?.file ?? null
}

// What a model loads beside its own file, in bytes: the Core ML encoder of a Mac's
// Parakeet, the files of its set the SDK listed when they came, each measured on disk. null for a
// model that isn't in a set, a set with no such list, or a listed file that isn't there: nothing
// is guessed. QVAC's fitter never sees these (modelfit.js countEncoder)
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

// entriesOf's places, each with the model's own file in it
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

// A companion set is whole when every file the SDK listed is here at its size. With no list
// the set is whole only where there is no encoder to wait for (a Mac gets one)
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

// A download's progress as one: { percentage, downloaded, total }. A model that comes with
// companions (Parakeet's Core ML encoder on a Mac) is several files, and the SDK reports each
// file from 0 to 100 and, next to it, the whole set (`fileSetInfo`): the whole set is what the
// person waits for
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

// A model that comes as a set of files QVAC's registry lists ({ setKey, files: [{ targetName,
// expectedSize }] }): a Bergamot translation model is its model, its lexicon, its vocabulary and a
// metadata file, which the SDK puts in sets/<setKey>/. null for a model that comes as one file
function companionOf(modelSrc) {
  const set = modelSrc !== null && typeof modelSrc === 'object' ? modelSrc.companionSet : null
  if (!set || typeof set !== 'object' || typeof set.setKey !== 'string' || !set.setKey) return null
  // the key is a directory's name under sets/: nothing that could name another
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

// What a set downloads, in bytes: all its files (null: not a set)
function setSizeOf(modelSrc) {
  const set = companionOf(modelSrc)
  if (!set) return null
  return set.files.reduce((sum, entry) => sum + (Number(entry.expectedSize) || 0), 0)
}

// Whether every file of a set is here at the size the registry gives
function setHere(modelSrc, list) {
  const set = companionOf(modelSrc)
  if (!set) return false
  const dir = path.join(list.dir, SETS, set.setKey)
  return set.files.every((entry) =>
    sizeIs(path.join(dir, entry.targetName), entry.expectedSize ?? null)
  )
}

// What came of a model that isn't whole: the files of it under the size the registry gives
// them, a part-downloaded file at its own name (the SDK writes a download straight into it) or a
// set's file. Never a file that is whole, nor one whose size the registry doesn't say: removed
// after a download that stopped, they give the space back and take nothing that works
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

// Adds a file that is on disk under the size it should have
function short(file, size, found) {
  if (size === null) return
  try {
    if (fs.statSync(file).size !== size) found.add(file)
  } catch {}
}

// Whether a model is all on this computer: a Whisper with its voice activity model `vad` (the
// registry constant, when the SDK has one), since it is loaded with it
function isCached(modelSrc, list, platform, vad = null) {
  const whole = (src) => entriesOf(src, list, platform).some((entry) => entry.whole)
  if (!whole(modelSrc)) return false
  return !vad || modelSrc === vad || engineOf(modelSrc) !== 'whisper' || whole(vad)
}

// What of the voice activity model goes when a Whisper is removed: all of it once no other
// Whisper (`others`, the registry's other Whisper constants) has a file here, nothing before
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
