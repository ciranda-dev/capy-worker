// From hello-pear-qvac-tui: a bundle has no real __dirname, so ggml finds no CPU backend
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
  if (platform !== 'linux' && platform !== 'android') return

  let pkgDir
  try {
    pkgDir = path.dirname(require.resolve('@qvac/llm-llamacpp'))
  } catch {
    return
  }
  if (fs.existsSync(path.join(pkgDir, 'prebuilds'))) return

  // keep this a literal require.addon.resolve(...): bare-pack reads it at pack time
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
