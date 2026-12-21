import { expect, test } from 'bun:test'
import { fakeTimers } from '../../../core/test/first-roster-fixture.ts'
import { until } from '../../../pi/test/harness.ts'
import { row, startServer, table } from './fakes.ts'

const progress = 'Checking the Claustrum vault…'
const timedOut = (command: string) =>
  `The Claustrum vault didn't answer in time. Nothing changed. Run ${command} again.`
// One provider is enough here; every further one adds an account-list file to
// write before the first command can answer.
const oneProvider = table.filter(
  (entry) => entry.hosts.opencode2 === 'fixture-a',
)

async function waitingServer(
  holds: Pick<
    NonNullable<Parameters<typeof startServer>[0]>,
    'beforeList' | 'beforeAuthority'
  > = {},
) {
  const clock = fakeTimers()
  const server = await startServer({
    table: oneProvider,
    rows: [row('first'), row('second')],
    waitClock: clock,
    ...holds,
  })
  const command = server.host.commands.get('claustrum')
  if (!command) throw new Error('OpenCode 2 has no /claustrum command')
  return {
    ...server,
    clock,
    shown: () => server.host.synthetic.map((message) => message.text),
    run: (args: string) =>
      command.execute({
        sessionID: 'session',
        prompt: { text: `/claustrum ${args}` },
      }),
  }
}

test('OpenCode 2 shows progress, stops at the limit, and a second command joins the same vault reading', async () => {
  const list = Promise.withResolvers<void>()
  let running = 0
  let most = 0
  const server = await waitingServer({
    async beforeList() {
      most = Math.max(most, ++running)
      await list.promise
      running--
    },
  })
  try {
    // Nothing is read from the vault until the first command or request.
    expect(server.vault.connects).toBe(0)
    const first = server.run('status')
    await until(() => server.vault.lists === 1)
    server.clock.advance(999)
    expect(server.shown()).toEqual([])
    server.clock.advance(1)
    await until(() => server.shown().length > 0)
    expect(server.shown()).toEqual([progress])
    server.clock.advance(18_999)
    expect(server.clock.pending()).toBe(1)
    server.clock.advance(1)
    await first
    const stopped = [progress, timedOut('/claustrum status')]
    expect(server.shown()).toEqual(stopped)

    const second = server.run('accounts')
    expect(server.vault.lists).toBe(1)
    list.resolve()
    await second
    expect(most).toBe(1)
    expect(server.shown()).toHaveLength(3)
    expect(server.shown().slice(0, 2)).toEqual(stopped)
    expect(server.shown()[2]).toContain('fixture-a: 2 vault account(s)')
    expect(server.clock.pending()).toBe(0)
  } finally {
    list.resolve()
  }
})

test('OpenCode 2 names a command typed without a verb', async () => {
  const list = Promise.withResolvers<void>()
  const server = await waitingServer({ beforeList: () => list.promise })
  try {
    const command = server.run('')
    server.clock.advance(1_000)
    server.clock.advance(19_000)
    await command
    expect(server.shown()).toEqual([progress, timedOut('/claustrum')])
  } finally {
    list.resolve()
  }
})

test('an OpenCode 2 reorder past its limit keeps the order once the vault answers', async () => {
  let authority = Promise.resolve()
  const server = await waitingServer({ beforeAuthority: () => authority })
  // A command the vault answers at once prints only its result.
  await server.run('accounts')
  expect(server.shown()).toHaveLength(1)
  expect(server.clock.pending()).toBe(0)
  const [before] = server.shown()
  const ids = [...(before ?? '').matchAll(/\[(vault:[^\]]+)\]/gu)].map(
    (match) => match[1],
  )
  expect(ids).toHaveLength(2)

  const held = Promise.withResolvers<void>()
  authority = held.promise
  const args = `reorder fixture-a ${ids[1]} ${ids[0]}`
  try {
    const command = server.run(args)
    server.clock.advance(20_000)
    await command
    expect(server.shown().slice(1)).toEqual([
      progress,
      timedOut(`/claustrum ${args}`),
    ])
    held.resolve()
    await server.run('accounts')
    expect(server.shown()).toHaveLength(4)
    expect(server.shown()[3]).toBe(before)
    await server.run(args)
    expect(server.shown()[4]).toContain('order reordered')
  } finally {
    held.resolve()
  }
})

test('OpenCode 2 shutdown clears the timers of a waiting command', async () => {
  const list = Promise.withResolvers<void>()
  const server = await waitingServer({ beforeList: () => list.promise })
  try {
    const command = server.run('status')
    expect(server.clock.pending()).toBe(2)
    const stopped = server.stop()
    expect(server.clock.pending()).toBe(0)
    list.resolve()
    await Promise.all([command, stopped])
    expect(server.shown()).toEqual([])
  } finally {
    list.resolve()
  }
})
