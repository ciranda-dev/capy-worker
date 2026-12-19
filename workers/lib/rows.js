async function readRow(view, collection, key) {
  // A key with a field missing would be a prefix range here, where get() finds nothing
  if (Object.values(key).some((value) => value === undefined)) return null
  return await view.findOne(collection, { gte: key, lte: key })
}

module.exports = { readRow }
