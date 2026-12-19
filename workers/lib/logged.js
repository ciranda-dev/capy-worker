function logged(label, log = null) {
  return (err) => (log || console.error)(label + ':', err?.message ?? String(err))
}

module.exports = logged
