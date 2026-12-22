const fs = require('fs')
const path = require('path')

const root = path.resolve(__dirname, '..', '..')
const lib = path.join(root, 'workers', 'lib')
const report = JSON.parse(
  fs.readFileSync(path.join(root, 'coverage', 'coverage-final.json'), 'utf8')
)

const key = (file) => path.relative(root, path.resolve(file)).split(path.sep).join('/')
const covered = new Map(Object.entries(report).map(([file, data]) => [key(file), data]))

function counts(file) {
  const statements = Object.values(file.s || {})
  const functions = Object.values(file.f || {})
  const branches = Object.values(file.b || {}).flat()
  const lines = new Map()
  for (const [id, hits] of Object.entries(file.s || {})) {
    const where = file.statementMap[id]
    if (!where) continue
    lines.set(where.start.line, Math.max(lines.get(where.start.line) || 0, hits))
  }
  const missed = (hits) => hits.filter((n) => n === 0).length
  const branchLines = Object.entries(file.b || {})
    .filter(([, hits]) => hits.includes(0))
    .map(([id]) => file.branchMap[id]?.loc?.start.line)
  return {
    statements: missed(statements),
    branches: missed(branches),
    functions: missed(functions),
    lines: missed([...lines.values()]),
    uncovered: [...lines].filter(([, n]) => n === 0).map(([line]) => line),
    branchLines: [...new Set(branchLines)].sort((a, b) => a - b)
  }
}

const failures = []
const files = fs
  .readdirSync(lib)
  .filter((name) => name.endsWith('.js'))
  .map((name) => 'workers/lib/' + name)
  .sort()

for (const name of files) {
  const file = covered.get(name)
  if (!file) {
    failures.push(name + ': no test loads it')
    continue
  }
  const c = counts(file)
  const short = ['statements', 'branches', 'functions', 'lines'].filter((k) => c[k] > 0)
  if (short.length === 0) continue
  const what = short.map((k) => c[k] + ' ' + k).join(', ')
  const where = c.uncovered.length ? ' (lines ' + c.uncovered.join(', ') + ')' : ''
  const branches = c.branches ? ' (branches at ' + c.branchLines.join(', ') + ')' : ''
  failures.push(name + ': ' + what + ' not covered' + where + branches)
}

if (failures.length) {
  for (const failure of failures) console.log('::error::' + failure)
  console.log(failures.length + ' of ' + files.length + ' files in workers/lib/ are under 100%')
  process.exit(1)
}

console.log('workers/lib/: ' + files.length + ' files at 100%')
