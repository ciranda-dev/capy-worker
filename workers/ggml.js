// ── ggml CPU backend ──────────────────────────────────────────────────────
//
// From hello-pear-qvac-tui, unchanged in what it does: in a bundled Bare build (bare-pack),
// @qvac/llm-llamacpp derives its ggml backends directory from `__dirname`, which isn't a real
// directory there, so no CPU backend registers on linux and android and loading fails with a
// misleading "failed to fit params to free device memory". GGML_BACKEND_PATH names the one
// library to load. Capy packages with electron-forge, whose node_modules are real
// directories, so this finds `prebuilds/` and steps aside; it stays for a bundled build.
//
// It lives in a file of its own, apart from workers/qvac.js, for a phone: a phone's
// bundle of qvac.js has no llama.cpp, and bare-pack can't defer an addon it reads in a literal
// `require.addon.resolve(...)`, so the phone's bundle defers this whole file (`--defer ./ggml`)
// and qvac.js never requires it there
const fs = require('bare-fs')
const os = require('bare-os')
const path = require('bare-path')
const process = require('bare-process')

const CPU_BASELINES = {
  x64: ['x64'],
  arm64: ['armv8.0_1', 'android_armv8.0_1']
}

function selectCpuBackend() {
  if (process.env.GGML_BACKEND_PATH) return
  const platform = os.platform()
  if (platform !== 'linux' && platform !== 'android') return // linked into the addon elsewhere

  let pkgDir
  try {
    pkgDir = path.dirname(require.resolve('@qvac/llm-llamacpp'))
  } catch {
    return
  }
  if (fs.existsSync(path.join(pkgDir, 'prebuilds'))) return // unbundled: ggml finds it

  // IMPORTANT: keep this a literal `require.addon.resolve(...)` call: bare-pack finds addons
  // by reading this expression at pack time
  let addonPath
  try {
    addonPath = require.addon.resolve('@qvac/llm-llamacpp')
  } catch {
    return
  }
  const baselines = CPU_BASELINES[os.arch()]
  if (baselines === undefined) return
  const hostDir = path.dirname(addonPath)
  const so = [path.join(hostDir, path.basename(addonPath).replace(/\.bare$/, '')), hostDir]
    .flatMap((dir) => baselines.map((name) => path.join(dir, `libqvac-ggml-cpu-${name}.so`)))
    .find((candidate) => fs.existsSync(candidate))
  if (so !== undefined) process.env.GGML_BACKEND_PATH = so
}

module.exports = { selectCpuBackend }
