// OpenCode 2 builds Cloudflare's URL from an account id. The plugin supplies
// one only while its own placeholder is the login and the person configured
// none, and every owned request then gets the account id of its receipt.
import { expect, test } from 'bun:test'
import { placeholderSecret } from '@cortexkit/common-auth/opencode2'
import { setTestEnv } from '../../../core/test/env.ts'
import { vaultRowFor } from '../../../core/test/fakes.ts'
import { routing } from '../../../core/test/routing-fixtures.ts'
import {
  type ProviderEntry,
  supportedProviders,
} from '../../../core/test-entry.ts'
import { vaultMethodId } from '../../src/v2/setup.ts'
import {
  type CatalogRecord,
  type FakeHost,
  scope,
  startServer,
  trigger,
} from './fakes.ts'

const provider = 'cloudflare-workers-ai'
const entry = supportedProviders.find(
  (item) => item.service === provider,
) as ProviderEntry
const first = '0123456789abcdef0123456789abcdef'
const second = 'fedcba9876543210fedcba9876543210'
const missingText =
  "claustrum-auth plugin: the vault has no account id for this cloudflare-workers-ai key on this computer yet, so the key can't be used here. Nothing was sent."
const endpoint = (account: string) =>
  `https://api.cloudflare.com/client/v4/accounts/${account}/ai/v1/chat/completions`

const rowOf = (id: string, accountId?: string) =>
  vaultRowFor(entry, { id, accountId })

async function start(
  rows = [rowOf('a', first), rowOf('b', second)],
  record: Partial<CatalogRecord> = {},
  options: Parameters<typeof startServer>[0] = {},
) {
  setTestEnv('CLOUDFLARE_ACCOUNT_ID', undefined)
  const server = await startServer({
    rows,
    catalog: [{ id: provider, ...record }],
    table: [entry],
    ...options,
  })
  const { host } = server
  const settings = async () =>
    (
      (await host.ctx.provider.get({
        providerID: provider,
      } as never)) as unknown as { data: { settings?: unknown } }
    ).data.settings
  return { ...server, settings }
}

const ownLogin = (host: FakeHost) =>
  host.selected.set(provider, {
    type: 'oauth',
    access: placeholderSecret(provider),
  })

const resolveModel = (host: FakeHost) =>
  trigger(host, 'experimental.model.resolve', scope(provider))

const send = (host: FakeHost, url: string, key = placeholderSecret(provider)) =>
  trigger(host, 'http.request', {
    ...scope(provider),
    request: new Request(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}` },
      body: '{}',
    }),
  })

test('the vault login gets a listed account id before the first model is resolved, and own logins lose it', async () => {
  const { host, vault, settings } = await start()
  expect(await settings()).toBeUndefined()
  // No login, or the person's own key: nothing is supplied or asked.
  await resolveModel(host)
  host.selected.set(provider, { type: 'key', key: 'user-key' })
  await resolveModel(host)
  const { connection } = host.ctx.integration
  const { resolve } = connection
  Object.assign(connection, { resolve: () => Promise.reject(new Error()) })
  await resolveModel(host)
  Object.assign(connection, { resolve })
  expect([await settings(), host.reloads(), vault.lists]).toEqual([
    undefined,
    0,
    0,
  ])
  ownLogin(host)
  await Promise.all([resolveModel(host), resolveModel(host)])
  expect(await settings()).toEqual({ accountId: first })
  expect(host.reloads()).toBe(1)
  expect(vault.reads).toEqual([])
  host.selected.set(provider, { type: 'key', key: 'user-key' })
  await resolveModel(host)
  expect(await settings()).toBeUndefined()
})

test.each([
  ['settings.accountId', { configured: { accountId: 'own-account' } }],
  ['settings.baseURL', { configured: { baseURL: 'https://proxy.invalid' } }],
  ['a stored key login or variable', { settings: { accountId: 'own' } }],
] as const)(
  "a person's own %s is never overwritten",
  async (_name, record: Partial<CatalogRecord>) => {
    const { host, vault, settings } = await start(undefined, record)
    const before = await settings()
    ownLogin(host)
    await resolveModel(host)
    expect(await settings()).toEqual(before)
    expect([host.reloads(), vault.lists]).toEqual([0, 0])
  },
)

test("the person's CLOUDFLARE_ACCOUNT_ID is used instead of a vault account id", async () => {
  const { host, settings } = await start()
  setTestEnv('CLOUDFLARE_ACCOUNT_ID', 'own-account')
  ownLogin(host)
  await resolveModel(host)
  expect(await settings()).toBeUndefined()
  expect(host.reloads()).toBe(0)
  // The request still goes to the account the vault's key belongs to.
  const sent = await send(host, endpoint('own-account'))
  expect(sent.request.url).toBe(endpoint(first))
})

test('each of two Cloudflare keys is sent to its own account, chosen by routing before the vault is read', async () => {
  const { host, vault } = await start()
  const readsWhenAsked: number[] = []
  routing(async (call) => {
    readsWhenAsked.push(vault.reads.length)
    return { account_id: call === 1 ? second : first }
  })
  const one = await send(host, endpoint(first))
  const two = await send(host, endpoint(first))
  expect([one, two].map(({ request }) => request.url)).toEqual([
    endpoint(second),
    endpoint(first),
  ])
  expect(
    [one, two].map(({ request }) => request.headers.get('authorization')),
  ).toEqual(['Bearer secret-b-1', 'Bearer secret-a-1'])
  expect(readsWhenAsked).toEqual([0, 1])
})

test("a person's own Cloudflare key keeps its request untouched", async () => {
  const { host, vault } = await start()
  const request = new Request(endpoint('own-account'), {
    headers: { authorization: 'Bearer user-key' },
  })
  const sent = await trigger(host, 'http.request', {
    ...scope(provider),
    request,
  })
  expect(sent.request).toBe(request)
  expect(vault.reads).toEqual([])
})

test('a Cloudflare key without an account id is refused at sign-in, at model resolution and at the request', async () => {
  const { host, vault, settings } = await start([rowOf('a')])
  const method = host.methods.get(`${provider}:${vaultMethodId}`)
  const pending = method?.authorize({}).then((login) => login.callback)
  await expect(pending).rejects.toThrow(missingText)
  ownLogin(host)
  await expect(resolveModel(host)).rejects.toThrow(missingText)
  expect(await settings()).toBeUndefined()
  await expect(send(host, endpoint('anything'))).rejects.toThrow(missingText)
  // The vault learns the account id: the next request works.
  vault.rows = [rowOf('a', first)]
  await resolveModel(host)
  expect(await settings()).toEqual({ accountId: first })
})
