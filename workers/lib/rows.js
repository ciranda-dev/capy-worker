// hyperbee 2.16.0 to 2.27.3 can return a row from get() after it was deleted (a shortcut in its
// Batch._get); iteration can't. Back to plain view.get() once hyperbee ships the fix
async function readRow(view, collection, key) {
  // a key with a field missing would be a prefix range here, where get() finds nothing
  if (Object.values(key).some((value) => value === undefined)) return null
  return await view.findOne(collection, { gte: key, lte: key })
}

module.exports = { readRow }
