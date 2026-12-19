module.exports = function optional(name) {
  try {
    return require(name)
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND' && err.message.includes(`module '${name}'`)) return null
    throw err
  }
}
