import { expect, test } from 'bun:test'
import {
  trustCases,
  trustFile,
  withdrawnText,
} from '../../core/test/catalog-trust-fixture.ts'
import { harness, row } from '../../core/test/fakes.ts'
import { routing } from '../../core/test/routing-fixtures.ts'
import { fixtureEntries } from '../../core/test-entry.ts'
import { providerFetch } from '../src/v1/fetch.ts'
import { placeholderFor } from '../src/v1/placeholder.ts'

const provider = 'fixture-a'

async function world(
  file: Parameters<typeof trustFile>[0],
  launch?: string,
  rows = [row('a')],
) {
  const h = await harness(rows)
  const trusted = await trustFile(file, launch)
  const { calls } = routing(async () => ({ account_id: 'account-a' }))
  const sent: string[] = []
  const send = async (request: string | URL | Request, init?: RequestInit) => {
    sent.push(new Request(request, init).headers.get('authorization') ?? '')
    return new Response('ok')
  }
  let discoveries = 0
  const fetch = providerFetch({
    provider,
    entry: fixtureEntries[0],
    consumer: h.consumer,
    envNames: async () => [],
    env: () => ({}),
    previous: send,
    transport: send,
    discover: async () => {
      discoveries++
      return 'listed'
    },
    catalogTrust: trusted.trust,
  })
  const turn = (key: string) =>
    fetch('https://fixture.invalid/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'session-id': 'session' },
      body: '{"model":"m"}',
    })
  return { h, turn, calls, sent, ...trusted, discoveries: () => discoveries }
}

for (const { name, file, launch, refusal } of trustCases)
  test(`OpenCode 1 ${refusal ? 'refuses' : 'sends'} with ${name}`, async () => {
    const { h, turn, calls, sent } = await world(file, launch)
    if (!refusal) {
      expect(await (await turn(placeholderFor(provider))).text()).toBe('ok')
      expect(await (await turn('user-key')).text()).toBe('ok')
      expect(sent).toEqual(['Bearer secret-a-1', 'Bearer user-key'])
      expect(calls).toHaveLength(1)
      return
    }
    for (const key of [placeholderFor(provider), 'user-key'])
      await expect(turn(key)).rejects.toMatchObject({
        name: 'ClaustrumRefusal',
        code: 'catalog-trust',
        message: refusal,
      })
    expect(sent).toEqual([])
    expect(calls).toEqual([])
    expect(h.reads).toEqual([])
  })

test('OpenCode 1 refuses before looking for an account when the vault lists none', async () => {
  const { turn, sent, discoveries } = await world(
    { state: 'withdrawn' },
    undefined,
    [],
  )
  await expect(turn(placeholderFor(provider))).rejects.toThrow(withdrawnText)
  expect(discoveries()).toBe(0)
  expect(sent).toEqual([])
})
