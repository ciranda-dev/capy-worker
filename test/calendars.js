const test = require('brittle')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
const { Calendars, MAX_CALENDARS, MAX_FILE } = require('../workers/lib/calendars')
const Session = require('../workers/lib/session')

const TZ = 'Europe/Lisbon'
const BUSY = ['2027-01-05T10:00:00Z', '2027-01-05T10:30:00Z'].map(Date.parse)
const MAYBE = ['2027-01-05T12:00:00Z', '2027-01-05T12:30:00Z'].map(Date.parse)
const FREE = ['2027-01-05T14:00:00Z', '2027-01-05T14:30:00Z'].map(Date.parse)

function ics(name = 'Work') {
  return [
    'BEGIN:VCALENDAR',
    name ? 'X-WR-CALNAME:' + name : 'VERSION:2.0',
    'BEGIN:VEVENT',
    'SUMMARY:Board meeting',
    'DTSTART:20270105T100000Z',
    'DURATION:PT1H',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'DTSTART:20270105T120000Z',
    'DURATION:PT1H',
    'STATUS:TENTATIVE',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n')
}

async function icsFile(t, name = 'work.ics', text = ics()) {
  const file = path.join(await t.tmp(), name)
  await fs.promises.writeFile(file, text)
  return file
}

function sealer({ reason = null, opens = true } = {}) {
  return {
    sealed: 0,
    opens,
    trySeal(text) {
      this.sealed++
      return Promise.resolve(
        reason ? { ok: false, reason } : { ok: true, sealed: 'sealed:' + text }
      )
    },
    tryOpen(sealed) {
      const open = this.opens && typeof sealed === 'string' && sealed.startsWith('sealed:')
      return Promise.resolve(
        open ? { ok: true, text: sealed.slice(7) } : { ok: false, reason: 'timeout' }
      )
    }
  }
}

test('import, list, answer, import again and remove, kept across a restart', async (t) => {
  const dir = await t.tmp()
  let now = 5
  const calendars = new Calendars(dir, { now: () => now++ })
  t.alike(await calendars.list(), { locked: false, calendars: [] })
  const work = await calendars.add(await icsFile(t), TZ)
  t.ok(/^[0-9a-f]{16}$/.test(work.id))
  t.alike(work, { id: work.id, name: 'Work', at: 5, events: 2, partial: 0, replaced: false })
  t.alike(await calendars.answers([BUSY, MAYBE, FREE]), ['no', 'if-needed', 'yes'])
  t.alike(
    await Promise.all([BUSY[0], MAYBE[0], FREE[0]].map((time) => calendars.busyAt(time))),
    [true, false, false],
    'busy now only during an event that is not tentative'
  )
  const saved = JSON.parse(await fs.promises.readFile(path.join(dir, 'calendars.json'), 'utf8'))
  t.is(saved.calendars.length, 1, 'no sealer: a plain file')
  t.absent(JSON.stringify(saved).includes('Board meeting'), 'only the times are kept')

  const again = await calendars.add(await icsFile(t), TZ)
  t.not(again.id, work.id)
  t.ok(again.replaced, 'the same calendar imported again replaces it')
  const { replaced, ...kept } = again
  t.alike((await calendars.list()).calendars, [kept])
  const home = await calendars.add(await icsFile(t, 'Home.ICS', ics('')), TZ)
  t.is(home.name, 'Home', 'no name inside: the file’s')
  t.absent(home.replaced)

  const restarted = new Calendars(dir)
  t.alike(
    (await restarted.list()).calendars.map((calendar) => calendar.name),
    ['Work', 'Home']
  )
  t.absent(await restarted.remove('nope'))
  t.ok(await restarted.remove(again.id))
  t.alike(
    (await new Calendars(dir).list()).calendars.map((calendar) => calendar.name),
    ['Home']
  )
})

test('what an import refuses', async (t) => {
  const dir = await t.tmp()
  const calendars = new Calendars(dir)
  const file = await icsFile(t)
  await t.exception(calendars.add('work.ics', TZ), /a path on this device/)
  await t.exception(calendars.add(42, TZ), /a path on this device/)
  await t.exception(calendars.add(file, 'Mars/Base'), /tz must be a time zone/)
  await t.exception(calendars.add(file + '.gone', TZ), /couldn’t read this file/)
  await t.exception(calendars.add(path.dirname(file), TZ), /couldn’t read this file/)
  const shut = await icsFile(t, 'shut.ics')
  await fs.promises.chmod(shut, 0o000)
  await t.exception(calendars.add(shut, TZ), /couldn’t read this file/)
  await t.exception(
    calendars.add(await icsFile(t, 'x.ics', 'not a calendar'), TZ),
    /isn’t a calendar/
  )
  const big = path.join(await t.tmp(), 'big.ics')
  await fs.promises.writeFile(big, '')
  await fs.promises.truncate(big, MAX_FILE + 1)
  await t.exception(calendars.add(big, TZ), /too big/)
  await t.exception(calendars.answers([FREE]), /Import a calendar first/)
  for (let i = 0; i < MAX_CALENDARS; i++) {
    await calendars.add(await icsFile(t, 'c.ics', ics('Calendar ' + i)), TZ)
  }
  await t.exception(calendars.add(await icsFile(t, 'c.ics', ics('One more')), TZ), /up to 10/)
  await calendars.add(await icsFile(t, 'c.ics', ics('Calendar 3')), TZ)
  t.is((await calendars.list()).calendars.length, MAX_CALENDARS, 'one already here can come again')
})

test('a change that cannot be saved changes nothing', async (t) => {
  const dir = await t.tmp()
  const calendars = new Calendars(dir)
  const work = await calendars.add(await icsFile(t), TZ)
  await fs.promises.chmod(dir, 0o500)
  t.teardown(() => fs.promises.chmod(dir, 0o700))
  await t.exception(calendars.add(await icsFile(t, 'home.ics', ics('Home')), TZ))
  await t.exception(calendars.remove(work.id))
  t.alike(
    (await calendars.list()).calendars.map((calendar) => calendar.name),
    ['Work']
  )
})

test('sealed: the key in the system keychain, the calendars under it', async (t) => {
  const dir = await t.tmp()
  const keychain = sealer()
  const calendars = new Calendars(dir, { sealer: keychain })
  const work = await calendars.add(await icsFile(t), TZ)
  await calendars.add(await icsFile(t, 'home.ics', ics('Home')), TZ)
  t.is(keychain.sealed, 1, 'one key for the file')
  const text = await fs.promises.readFile(path.join(dir, 'calendars.json'), 'utf8')
  const saved = JSON.parse(text)
  t.ok(saved.key.startsWith('sealed:'))
  t.absent('calendars' in saved)
  t.absent(text.includes(String(BUSY[0])), 'no time in the clear')

  const reopened = new Calendars(dir, { sealer: sealer() })
  t.alike(
    (await reopened.list()).calendars.map((c) => c.name),
    ['Work', 'Home']
  )
  t.alike(await reopened.answers([BUSY, FREE]), ['no', 'yes'])
  await reopened.remove(work.id)

  const later = sealer({ opens: false })
  const locked = new Calendars(dir, { sealer: later })
  t.alike(await locked.list(), { locked: true, calendars: [] }, 'a key that won’t open now')
  await t.exception(locked.answers([FREE]), /couldn’t open your calendars/)
  later.opens = true
  t.alike(
    (await locked.list()).calendars.map((c) => c.name),
    ['Home'],
    'it asks the keychain again'
  )

  const none = new Calendars(dir)
  t.ok((await none.list()).locked, 'no keychain to open it')
  const restart = new Calendars(dir, { sealer: sealer({ opens: false }) })
  await restart.add(await icsFile(t), TZ)
  t.alike(
    (await restart.list()).calendars.map((c) => c.name),
    ['Work'],
    'an import while locked starts the list again, as the window says'
  )
  t.absent((await restart.list()).locked)
})

test('a keychain that is not there, or fails, and files that are not ours', async (t) => {
  const plain = await t.tmp()
  await new Calendars(plain, { sealer: sealer({ reason: 'unavailable' }) }).add(
    await icsFile(t),
    TZ
  )
  const saved = JSON.parse(await fs.promises.readFile(path.join(plain, 'calendars.json'), 'utf8'))
  t.is(saved.calendars.length, 1, 'no keychain on this system: kept as the other local files')
  const sealing = new Calendars(plain, { sealer: sealer() })
  await sealing.add(await icsFile(t, 'home.ics', ics('Home')), TZ)
  const now = JSON.parse(await fs.promises.readFile(path.join(plain, 'calendars.json'), 'utf8'))
  t.ok(now.key, 'sealed at the next import once it can be')

  const failing = await t.tmp()
  const calendars = new Calendars(failing, { sealer: sealer({ reason: 'failed' }) })
  await t.exception(calendars.add(await icsFile(t), TZ), /couldn’t seal your calendar/)
  t.alike(await calendars.list(), { locked: false, calendars: [] })
  t.absent(fs.existsSync(path.join(failing, 'calendars.json')), 'nothing written')

  const odd = await t.tmp()
  const write = (data) => fs.promises.writeFile(path.join(odd, 'calendars.json'), data)
  for (const data of [
    '{ not json',
    JSON.stringify({ v: 2, calendars: [{}] }),
    JSON.stringify({ v: 1, key: 'sealed:' + 'ab'.repeat(32), box: 'AAAA' }),
    JSON.stringify({ v: 1, key: 'sealed:not a key' })
  ]) {
    await write(data)
    const locked = new Calendars(odd, { sealer: sealer() })
    t.ok((await locked.list()).locked, data.slice(0, 20))
    t.is(await locked.busyAt(Date.now()), false, 'a locked calendar says nothing is busy')
  }
  const folder = await t.tmp()
  await fs.promises.mkdir(path.join(folder, 'calendars.json'))
  await t.exception(
    new Calendars(folder).list(),
    /EISDIR/,
    'a file it cannot read is no empty list'
  )
})

test('the session keeps one calendar store per identity signed in', (t) => {
  const calendars = Session.prototype.calendars
  const keychain = sealer()
  const self = { identity: null, calendarsDir: '/tmp/calendars', sealer: keychain }
  t.exception(() => calendars.call(self), /Log in first/)
  self.identity = { key: b4a.alloc(32, 1) }
  const store = calendars.call(self)
  t.ok(store instanceof Calendars)
  t.is(store.file, path.join('/tmp/calendars', '01'.repeat(32), 'calendars.json'))
  t.is(store.sealer, keychain)
  t.is(calendars.call(self), store, 'the same while the same identity is in')
  self.identity = { key: b4a.alloc(32, 2) }
  t.not(calendars.call(self), store, 'another identity has its own')
  t.exception(() => calendars.call({ identity: self.identity, calendarsDir: null }))
})

test('the session says not busy when the calendar fails, and refuses a status time gone by in the queue', async (t) => {
  const said = []
  const account = { opened: true, readState: { setCalendarBusy: (busy) => said.push(busy) } }
  const self = {
    account,
    calendarsDir: '/tmp/calendars',
    calendars: () => ({ busyAt: () => Promise.reject(new Error('EIO')) })
  }
  const quiet = console.error
  console.error = () => {}
  Session.prototype.checkCalendar.call(self)
  await new Promise((resolve) => setTimeout(resolve, 20))
  console.error = quiet
  t.alike(said, [false], 'a calendar it cannot read marks nothing')

  const slow = {
    requireAccount: () => ({
      roomList: {
        setProfile: (change) =>
          new Promise((resolve) => setTimeout(resolve, 80)).then(() => change(null))
      }
    })
  }
  await t.exception(
    Session.prototype.setProfile.call(slow, {
      name: 'lia',
      look: 0,
      status: 'x',
      clears: Date.now() + 40
    }),
    /time still to come/
  )
})
