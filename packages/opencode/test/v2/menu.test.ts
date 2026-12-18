import { expect, test } from 'bun:test'
import type { ScopedInventoryRow } from '@cortexkit/claustrum-client'
import { placeholderSecret } from '@cortexkit/common-auth/opencode2'
import { phaseClock } from '../phase-clock.ts'
import { type FakeHost, row, startServer, table } from './fakes.ts'

// First discovery writes each registered provider's vault routing roster to a
// private file, which can be slow on Windows. These tests need only fixture-a;
// splitting the menus also gives each its own first-discovery time budget.
const menuTable = table.filter((entry) => entry.hosts.opencode2 === 'fixture-a')

function startMenuServer(rows: ScopedInventoryRow[]) {
  return startServer({ table: menuTable, rows })
}

function menuRunner(host: FakeHost, mark: (label: string) => void) {
  const command = host.commands.get('claustrum')
  expect(command).toBeDefined()
  return async (text: string) => {
    await command?.execute({ sessionID: 'invoking-session', prompt: { text } })
    mark(text.split(' ').slice(0, 2).join(' '))
    expect(host.synthetic.at(-1)).toMatchObject({
      sessionID: 'invoking-session',
      resume: false,
    })
    return host.synthetic.at(-1)?.text ?? ''
  }
}

test('OpenCode 2 claustrum status renders vault and provider state', async () => {
  const clock = phaseClock('OpenCode 2 claustrum status test', 4_500)
  const { host, vault } = await startMenuServer([])
  clock.mark('server')
  const run = menuRunner(host, clock.mark)
  expect(await run('/claustrum status')).toContain('Vault mode: on')
  host.selected.set('fixture-a', {
    type: 'oauth',
    access: placeholderSecret('fixture-a'),
  })
  expect(await run('status')).toContain('fixture-a: owned')
  host.selected.set('fixture-a', { type: 'key', key: 'user key' })
  expect(await run('status')).toContain('fixture-a: available')
  vault.mode = 'local'
  expect(await run('status')).toContain('Vault mode: off')
  expect(vault.reads).toEqual([])
  clock.done()
})

test('OpenCode 2 claustrum accounts renders the vault routing order', async () => {
  const clock = phaseClock('OpenCode 2 claustrum accounts test', 4_500)
  const { host, vault } = await startMenuServer([row('first'), row('second')])
  clock.mark('server')
  const run = menuRunner(host, clock.mark)
  const accounts = await run('accounts')
  const ids = [...accounts.matchAll(/\[(vault:[^\]]+)\]/gu)].map(
    (match) => match[1],
  )
  expect(ids).toHaveLength(2)
  expect(vault.reads).toEqual([])
  clock.done()
})

test('OpenCode 2 claustrum refusals renders reserved rows', async () => {
  const clock = phaseClock('OpenCode 2 claustrum refusals test', 4_500)
  const { host, vault } = await startMenuServer([
    row('reserved', { providerIds: ['openai'] }),
  ])
  clock.mark('server')
  const run = menuRunner(host, clock.mark)
  expect(await run('refusals')).toContain('reserved: reserved-provider')
  expect(vault.reads).toEqual([])
  clock.done()
})

test('OpenCode 2 claustrum reorder applies the requested vault order', async () => {
  const clock = phaseClock('OpenCode 2 claustrum reorder test', 4_500)
  const { host, vault } = await startMenuServer([row('first'), row('second')])
  clock.mark('server')
  const run = menuRunner(host, clock.mark)
  const accounts = await run('accounts')
  const ids = [...accounts.matchAll(/\[(vault:[^\]]+)\]/gu)].map(
    (match) => match[1],
  )
  expect(ids).toHaveLength(2)
  expect(await run(`reorder fixture-a ${ids[1]} ${ids[0]}`)).toContain(
    'order reordered',
  )
  const after = await run('accounts')
  expect(after.indexOf(ids[1] as string)).toBeLessThan(
    after.indexOf(ids[0] as string),
  )
  vault.mode = 'local'
  expect(await run(`reorder fixture-a ${ids[0]} ${ids[1]}`)).toContain(
    'no order was changed',
  )
  expect(vault.reads).toEqual([])
  clock.done()
})
