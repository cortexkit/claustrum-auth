import { expect, test } from 'bun:test'
import { sharedCatalogTrust } from '../src/catalog-trust.ts'
import { createFetch } from '../src/fetch.ts'
import { fixtureEntries } from '../test-entry.ts'
import {
  launchId,
  trustFile,
  uncheckedText,
  withdrawnText,
} from './catalog-trust-fixture.ts'
import { bearer, harness, placeholder, row } from './fakes.ts'
import { routing } from './routing-fixtures.ts'

const url = 'https://fixture.invalid/v1'

test('one check serves the whole process and is off without a trust file in the environment', () => {
  expect(sharedCatalogTrust()).toBe(sharedCatalogTrust())
  expect(sharedCatalogTrust().enabled).toBe(false)
})

test('one line is logged per change of reason, without the path, the ids or the file', async () => {
  const { trust, set, logs, file } = await trustFile({ state: 'withdrawn' })
  await expect(trust.assertTrusted()).rejects.toThrow(withdrawnText)
  await expect(trust.assertTrusted()).rejects.toThrow(withdrawnText)
  await set({ state: 'verified', id: 'other-list' })
  await expect(trust.assertTrusted()).rejects.toThrow(withdrawnText)
  await set({ state: 'verified' })
  await trust.assertTrusted()
  await set(undefined)
  await expect(trust.assertTrusted()).rejects.toThrow(uncheckedText)
  await expect(trust.assertTrusted()).rejects.toThrow(uncheckedText)
  expect(logs).toEqual([
    'claustrum-auth: model requests blocked, model list withdrawn',
    'claustrum-auth: model requests blocked, model list changed',
    'claustrum-auth: model requests blocked, model list unchecked',
  ])
  for (const secret of [file, launchId, 'other-list'])
    expect(logs.join('\n')).not.toContain(secret)
})

// Each case withdraws the list while the first send is answered, so only a
// check before the second send can stop it.
for (const [name, first] of [
  [
    'a move to another account after a 429',
    () =>
      new Response('busy', { status: 429, headers: { 'retry-after': '60' } }),
  ],
  [
    'a followed redirect',
    () =>
      new Response(null, { status: 307, headers: { location: `${url}/2` } }),
  ],
] as const)
  test(`a list withdrawn during a request stops ${name}`, async () => {
    const h = await harness([row('a'), row('b')])
    const { trust, set } = await trustFile({ state: 'verified' })
    const { calls } = routing(async () => ({ account_id: 'account-a' }))
    let sends = 0
    const serve = createFetch({
      entry: fixtureEntries[0],
      placeholder,
      consumer: h.consumer,
      catalogTrust: trust,
      routing: { sessionId: 's', provider: 'fixture-a', modelId: 'm' },
      fetch: async () => {
        if (++sends > 1) return new Response('ok')
        await set({ state: 'withdrawn' })
        return first()
      },
    })
    await expect(
      serve(url, { method: 'POST', headers: bearer, body: '{}' }),
    ).rejects.toMatchObject({
      name: 'CatalogTrustRefusal',
      message: withdrawnText,
    })
    expect(sends).toBe(1)
    expect(calls).toHaveLength(1)
  })

test('a list withdrawn during a request stops the resend after a 401 with a newer key', async () => {
  const h = await harness([row('a')])
  const { trust, set } = await trustFile({ state: 'verified' })
  let sends = 0
  const serve = createFetch({
    entry: fixtureEntries[0],
    placeholder,
    consumer: h.consumer,
    catalogTrust: trust,
    fetch: async () => {
      if (++sends > 1) return new Response('ok')
      h.setVersion(2)
      await set({ state: 'withdrawn' })
      return new Response('denied', { status: 401 })
    },
  })
  await expect(serve(url, { headers: bearer })).rejects.toThrow(withdrawnText)
  expect(sends).toBe(1)
})

test('a list withdrawn while routing holds a request stops its first send', async () => {
  const h = await harness([row('a')])
  const { trust, set } = await trustFile({ state: 'verified' })
  routing(async () => {
    await set({ state: 'withdrawn' })
    return { account_id: 'account-a' }
  })
  let sends = 0
  const serve = createFetch({
    entry: fixtureEntries[0],
    placeholder,
    consumer: h.consumer,
    catalogTrust: trust,
    routing: { sessionId: 's', provider: 'fixture-a', modelId: 'm' },
    fetch: async () => {
      sends++
      return new Response('ok')
    },
  })
  await expect(serve(url, { headers: bearer })).rejects.toThrow(withdrawnText)
  expect(sends).toBe(0)
})
