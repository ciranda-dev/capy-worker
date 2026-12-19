// Whether a new version of Capy can run on this computer (workers/lib/minos.js). 1.0.18
// moves to Electron 45, which needs macOS 13: a 1.0.17 app on macOS 12 must hold it, never apply it
const test = require('brittle')
const fs = require('fs')
const path = require('path')
const minos = require('../workers/lib/minos')

const INFO = (min) =>
  '<plist><dict><key>CFBundleShortVersionString</key><string>1.0.18</string>' +
  (min === undefined ? '' : `<key>LSMinimumSystemVersion</key>\n  <string>${min}</string>`) +
  '</dict></plist>'
const SYSTEM = (version) =>
  `<plist><dict><key>ProductName</key><string>macOS</string><key>ProductVersion</key><string>${version}</string></dict></plist>`

test('the oldest macOS an app takes, from its Info.plist', (t) => {
  t.is(minos.minimumOf(INFO('13.0')), '13.0')
  t.is(minos.minimumOf(INFO(' 12.3.1 ')), '12.3.1', 'spaces around it')
  t.is(minos.minimumOf(INFO()), null, 'none said')
  t.is(minos.minimumOf(INFO('thirteen')), null, 'no version')
  t.is(minos.minimumOf(INFO('1.2.3.4.5')), null, 'too many parts')
  t.is(minos.minimumOf(null), null)
  t.is(minos.minimumOf(Buffer.from(INFO('14.0'))), '14.0', 'a buffer, as a drive gives it')
})

test('macOS from the kernel: Darwin 20 to 24 is 11 to 15, 25 is 26, before 20 is 10.x', (t) => {
  t.is(minos.macosOfDarwin('21.6.0'), '12')
  t.is(minos.macosOfDarwin('22.1.0'), '13')
  t.is(minos.macosOfDarwin('24.0.0'), '15')
  t.is(minos.macosOfDarwin('25.6.0'), '26')
  t.is(minos.macosOfDarwin('19.6.0'), '10.15')
  t.is(minos.macosOfDarwin('x'), null)
  t.is(minos.macosOfDarwin('4.0'), null, 'older than any macOS')
  t.is(minos.macosOfDarwin('100000'), null)
  t.is(minos.macosOfDarwin(null), null)
})

test('this Mac’s version: SystemVersion.plist first, else the kernel; none elsewhere', async (t) => {
  const dir = await t.tmp()
  const plist = path.join(dir, 'SystemVersion.plist')
  const fsp = fs.promises
  await fsp.writeFile(plist, SYSTEM('12.7.4'))
  t.is(await minos.systemOf({ platform: 'darwin', fsp, release: '25.0.0', plist }), '12.7.4')
  await fsp.writeFile(plist, SYSTEM('10.16'))
  t.is(
    await minos.systemOf({ platform: 'darwin', fsp, release: '22.6.0', plist }),
    '13',
    '10.16 is the answer old builds get: the kernel says better'
  )
  await fsp.writeFile(plist, '<plist/>')
  t.is(await minos.systemOf({ platform: 'darwin', fsp, release: '21.1.0', plist }), '12')
  t.is(
    await minos.systemOf({ platform: 'darwin', fsp, release: null, plist: path.join(dir, 'x') }),
    null,
    'nothing says'
  )
  t.is(await minos.systemOf({ platform: 'linux', fsp, release: '6.8.0', plist }), null)
  t.ok(minos.SYSTEM_PLIST.endsWith('SystemVersion.plist'))
})

test('versions compared part by part, as far as this computer’s is known', (t) => {
  t.is(minos.compare('12.7', '13.0'), -1)
  t.is(minos.compare('13.0', '13'), 0)
  t.is(minos.compare('13.5.1', '13.5'), 1)
  t.is(minos.compare('13', '13.5'), 0, 'known to its major only: never older than 13.x')
  t.is(minos.compare('26.1', '13.0'), 1)
})

test('a version that needs a newer macOS is held, on a Mac only', (t) => {
  t.alike(minos.tooOld({ platform: 'darwin', minimum: '13.0', system: '12.7.4' }), {
    os: 'macOS',
    min: '13.0'
  })
  t.is(minos.tooOld({ platform: 'darwin', minimum: '13.0', system: '13.0' }), null)
  t.is(minos.tooOld({ platform: 'darwin', minimum: '13.0', system: '26.1' }), null)
  t.is(minos.tooOld({ platform: 'darwin', minimum: null, system: '12.7' }), null, 'none said')
  t.is(minos.tooOld({ platform: 'darwin', minimum: '13.0', system: null }), null, 'not known')
  t.is(minos.tooOld({ platform: 'win32', minimum: '13.0', system: '12.0' }), null)
})
