import { expect, test } from 'bun:test'
import { VaultCommands, vaultTimeoutText } from '../src/vault-wait.ts'
import { fakeTimers } from './first-roster-fixture.ts'

const progress = 'Checking the Claustrum vault…'

function setup() {
  const clock = fakeTimers()
  const shown: string[] = []
  return {
    clock,
    shown,
    commands: new VaultCommands(clock),
    show: (text: string) => {
      shown.push(text)
    },
  }
}

test('the timeout text repeats the command as typed', () => {
  expect(vaultTimeoutText(' use fixture-a ')).toBe(
    "The Claustrum vault didn't answer in time. Nothing changed. Run /claustrum use fixture-a again.",
  )
  expect(vaultTimeoutText('')).toBe(
    "The Claustrum vault didn't answer in time. Nothing changed. Run /claustrum again.",
  )
})

test('both delays count from the start of the command, across several waits', async () => {
  const { clock, commands, show, shown } = setup()
  const first = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  const reached = Promise.withResolvers<void>()
  let after = false
  const command = commands.run('status', show, async (wait) => {
    await wait.for(first.promise)
    reached.resolve()
    await wait.for(second.promise)
    after = true
  })
  clock.advance(999)
  expect(shown).toEqual([])
  clock.advance(1)
  expect(shown).toEqual([progress])
  clock.advance(14_000)
  first.resolve()
  await reached.promise
  clock.advance(4_999)
  expect(shown).toEqual([progress])
  clock.advance(1)
  await command
  expect(shown).toEqual([progress, vaultTimeoutText('status')])
  second.resolve()
  await second.promise
  expect(after).toBe(false)
  expect(clock.pending()).toBe(0)
})

test('a limit that passes just after a wait settles still stops the command before its work', async () => {
  const { clock, commands, show, shown } = setup()
  let wrote = false
  await commands.run('use fixture-a', show, async (wait) => {
    await wait.for(Promise.resolve())
    clock.advance(20_000)
    wait.begin()
    wrote = true
  })
  expect(wrote).toBe(false)
  expect(shown).toEqual([progress, vaultTimeoutText('use fixture-a')])
})

test('neither delay touches a command that has begun its own work', async () => {
  const { clock, commands, show, shown } = setup()
  const write = Promise.withResolvers<void>()
  const command = commands.run('use fixture-a', show, async (wait) => {
    wait.begin()
    await write.promise
    show('done')
  })
  expect(clock.pending()).toBe(0)
  clock.advance(60_000)
  commands.stop()
  write.resolve()
  await command
  expect(shown).toEqual(['done'])
})

test('a failing command clears both timers and keeps its error', async () => {
  const { clock, commands, show, shown } = setup()
  const failure = new Error('failed')
  await expect(
    commands.run('', show, (wait) => wait.for(Promise.reject(failure))),
  ).rejects.toBe(failure)
  expect(clock.pending()).toBe(0)
  expect(shown).toEqual([])
})

test('shutdown clears both timers and ends a waiting command without a message', async () => {
  const { clock, commands, show, shown } = setup()
  const command = commands.run('', show, (wait) =>
    wait.for(new Promise<void>(() => {})),
  )
  commands.stop()
  expect(clock.pending()).toBe(0)
  await command
  expect(shown).toEqual([])
})

test('a host that cannot show the progress text still gets the result', async () => {
  const { clock, commands } = setup()
  const reading = Promise.withResolvers<void>()
  const shown: string[] = []
  const command = commands.run(
    '',
    async (text) => {
      if (text === progress) throw new Error('not shown')
      shown.push(text)
    },
    async (wait) => {
      await wait.for(reading.promise)
      wait.begin()
      shown.push('result')
    },
  )
  clock.advance(1_000)
  reading.resolve()
  await command
  expect(shown).toEqual(['result'])
})
