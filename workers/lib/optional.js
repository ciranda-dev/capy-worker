// the require is written where the package is named: a bundler packs only what it can read
module.exports = function optional(name, load) {
  try {
    return load()
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND' && err.message.includes(`module '${name}'`)) return null
    throw err
  }
}
