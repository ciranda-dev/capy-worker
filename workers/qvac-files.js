const fs = require('bare-fs')
const path = require('bare-path')
const storage = require('bare-storage')
const { isBareKit } = require('which-runtime')

// The same positional argv as workers/main.js: argv(4) is the app's directory
const argv = (index) => Bare.argv[index + (isBareKit ? 0 : 2)]
const askDir = path.join(argv(4) || storage.persistent(), 'app-storage', 'ask')
const chaptersDir = path.join(argv(4) || storage.persistent(), 'app-storage', 'chapters')
// Your own minutes, apart from the room's: main.js erases this folder on Log out and erase
const minutesDir = path.join(argv(4) || storage.persistent(), 'app-storage', 'minutes')
const SPACE = /^[0-9a-f]{64}\/[0-9a-f]{32}$/ // '<identity key>/<room id>'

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

// Written whole, to a file beside it first, so a quit halfway leaves the last one
async function writeJson(file, value) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true })
  await fs.promises.writeFile(file + '.tmp', JSON.stringify(value))
  await fs.promises.rename(file + '.tmp', file)
}

module.exports = { askDir, chaptersDir, minutesDir, spaceFile, readJson, writeJson }
