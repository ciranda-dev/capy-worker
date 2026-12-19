const test = require('brittle')
const fs = require('fs')
const path = require('path')
const {
  REJECTED,
  manifestPath,
  manifestReady,
  rejectedVersion,
  skipRejected
} = require('../workers/lib/phone-ota')

const HOST = 'android-arm64'

test('the manifest is looked for beside the downloaded bundle', (t) => {
  const updater = { next: '/data/pear-runtime/next/12.0', name: 'Capy' }
  t.is(
    manifestPath(updater, HOST),
    path.join('/data/pear-runtime/next/12.0', 'by-arch', HOST, 'app', 'Capy', 'package.json')
  )
  t.is(manifestPath({ next: null, name: 'Capy' }, HOST), null, 'nothing downloaded')
})

test('an apply waits for the manifest pear-mobile writes after updated', async (t) => {
  const next = await t.tmp()
  const updater = { next, name: 'Capy' }
  const file = manifestPath(updater, HOST)
  await fs.promises.mkdir(path.dirname(file), { recursive: true })
  setTimeout(() => fs.writeFileSync(file, '{"version":"0.0.3"}'), 50)
  t.is(await manifestReady(updater, HOST, { timeout: 2000, interval: 10 }), true)
  t.is(await manifestReady(updater, HOST, { timeout: 0 }), true, 'there already')
})

test('a manifest that never comes, or nothing downloaded, is not ready', async (t) => {
  const next = await t.tmp()
  t.is(await manifestReady({ next, name: 'Capy' }, HOST, { timeout: 30, interval: 10 }), false)
  t.is(await manifestReady({ next: null, name: 'Capy' }, HOST), false)
})

test('the version the boot guard gave up on is read from the OTA folder', async (t) => {
  const dir = await t.tmp()
  t.is(await rejectedVersion(dir), null, 'none')
  const ota = path.join(dir, 'pear-runtime', 'ota')
  await fs.promises.mkdir(ota, { recursive: true })
  await fs.promises.writeFile(path.join(ota, REJECTED), '0.0.3\n')
  t.is(await rejectedVersion(dir), '0.0.3')
  await fs.promises.writeFile(path.join(ota, REJECTED), '  ')
  t.is(await rejectedVersion(dir), null, 'empty')
  await fs.promises.writeFile(path.join(ota, REJECTED), 'x'.repeat(65))
  t.is(await rejectedVersion(dir), null, 'too long to be a version')
})

test('the updater skips the rejected version and only that one', async (t) => {
  const dir = await t.tmp()
  let remote = '0.0.3'
  let updates = 0
  const updater = {
    drive: {
      update: () => {
        updates++
        return Promise.resolve()
      },
      get: (name) =>
        Promise.resolve(
          name === '/package.json' && remote ? JSON.stringify({ version: remote }) : null
        )
    }
  }
  t.is(await skipRejected(updater, dir), false, 'nothing rejected')
  t.is(updates, 0, 'the drive is not even asked')

  const ota = path.join(dir, 'pear-runtime', 'ota')
  await fs.promises.mkdir(ota, { recursive: true })
  await fs.promises.writeFile(path.join(ota, REJECTED), '0.0.3')
  t.is(await skipRejected(updater, dir), true, 'the same version again')
  remote = '0.0.4'
  t.is(await skipRejected(updater, dir), false, 'the next version comes')
  remote = null
  t.is(await skipRejected(updater, dir), false, 'a drive with no manifest')

  updater.drive.get = () => Promise.resolve(Buffer.from('not json'))
  t.is(await skipRejected(updater, dir), false, 'a manifest that is not JSON')
  updater.drive.update = () => Promise.reject(new Error('closed'))
  t.is(await skipRejected(updater, dir), false, 'a drive that fails now is asked again later')
})
