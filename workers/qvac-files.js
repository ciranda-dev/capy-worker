const fs = require('bare-fs')
const path = require('bare-path')
const storage = require('bare-storage')
const { isBareKit } = require('which-runtime')

const argv = (index) => Bare.argv[index + (isBareKit ? 0 : 2)]
const askDir = path.join(argv(4) || storage.persistent(), 'app-storage', 'ask')
const chaptersDir = path.join(argv(4) || storage.persistent(), 'app-storage', 'chapters')
const minutesDir = path.join(argv(4) || storage.persistent(), 'app-storage', 'minutes')
const SPACE = /^[0-9a-f]{64}\/[0-9a-f]{32}$/

function spaceFile(dir, space) {
  if (typeof space !== 'string' || !SPACE.test(space)) {
    throw new Error('space must be an identity key and a room id')
  }
  return path.join(dir, space + '.json')
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'))
  } catch {
    return null
  }
}

async function writeJson(file, value) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true })
  await fs.promises.writeFile(file + '.tmp', JSON.stringify(value))
  await fs.promises.rename(file + '.tmp', file)
}

module.exports = { askDir, chaptersDir, minutesDir, spaceFile, readJson, writeJson }
