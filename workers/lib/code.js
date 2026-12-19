const TICK = 96

function runsOf(text) {
  const runs = []
  for (let i = 0; i < text.length;) {
    if (text.charCodeAt(i) !== TICK) {
      i++
      continue
    }
    let j = i + 1
    while (j < text.length && text.charCodeAt(j) === TICK) j++
    runs.push({ start: i, size: j - i, next: -1 })
    i = j
  }
  const after = new Map()
  for (let k = runs.length - 1; k >= 0; k--) {
    const next = after.get(runs[k].size)
    if (next !== undefined) runs[k].next = next
    after.set(runs[k].size, k)
  }
  return runs
}

const LANG = /^[A-Za-z0-9_+#.-]{1,32}$/

function isCode(inner, block) {
  if (!block) return !inner.includes('\n') && inner.trim() !== ''
  let body = inner
  let lang = ''
  const nl = inner.indexOf('\n')
  if (nl !== -1) {
    const first = inner.slice(0, nl).trim()
    if (first === '' || LANG.test(first)) {
      lang = first
      body = inner.slice(nl + 1)
    }
  }
  body = body.replace(/\n[ \t]*$/, '')
  return (body === '' ? lang : body).trim() !== ''
}

function isOpenBlock(text, run) {
  if (run.size < 3) return false
  for (let i = run.start - 1; i >= 0 && text[i] !== '\n'; i--) {
    if (text[i] !== ' ' && text[i] !== '\t') return false
  }
  const inner = text.slice(run.start + run.size)
  const nl = inner.indexOf('\n')
  if (nl === -1) return false
  const first = inner.slice(0, nl).trim()
  return (first === '' || LANG.test(first)) && inner.slice(nl + 1).trim() !== ''
}

function codeRanges(text) {
  if (typeof text !== 'string' || !text.includes('`')) return []
  const runs = runsOf(text)
  const ranges = []
  const spent = new Set()
  for (let k = 0; k < runs.length;) {
    const open = runs[k]
    if (open.next === -1) {
      if (!spent.has(k) && isOpenBlock(text, open)) {
        ranges.push([open.start, text.length])
        break
      }
      k++
      continue
    }
    const close = runs[open.next]
    if (!isCode(text.slice(open.start + open.size, close.start), open.size >= 3)) {
      spent.add(open.next)
      k++
      continue
    }
    ranges.push([open.start, close.start + close.size])
    k = open.next + 1
  }
  return ranges
}

function inCode(ranges, start, end) {
  return ranges.some(([from, to]) => start < to && from < end)
}

module.exports = { codeRanges, inCode }
