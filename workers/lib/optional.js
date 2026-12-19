// A package the worker runs with only when the app installs it beside this one (main.js), or
// null. One that is there and fails to load throws
module.exports = function optional(name) {
  try {
    return require(name)
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND' && err.message.includes(`module '${name}'`)) return null
    throw err
  }
}
