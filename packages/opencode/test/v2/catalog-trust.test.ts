import { expect, test } from 'bun:test'
import { placeholderSecret } from '@cortexkit/common-auth/opencode2'
import {
  trustCases,
  trustFile,
  withdrawnText,
} from '../../../core/test/catalog-trust-fixture.ts'
import { vaultRowFor } from '../../../core/test/fakes.ts'
import { routing } from '../../../core/test/routing-fixtures.ts'
import {
  type ProviderEntry,
  supportedProviders,
} from '../../../core/test-entry.ts'
import { vaultMethodId } from '../../src/v2/setup.ts'
import { scope, startServer, trigger } from './fakes.ts'

const shipped = (service: string) => {
  const entry = supportedProviders.find((item) => item.service === service)
  if (!entry) throw new Error(`missing ${service}`)
  return entry
}

async function world(
  entry: ProviderEntry,
  file: Parameters<typeof trustFile>[0],
  launch?: string,
  second = false,
) {
  const provider = entry.hosts.opencode2 as string
  const trusted = await trustFile(file, launch)
  const manual: string[] = []
  const rows = [
    vaultRowFor(entry, { accountId: 'account-1' }),
    ...(second
      ? [
          vaultRowFor(entry, {
            id: 'apikey:second',
            accountId: 'account-2',
          }),
        ]
      : []),
  ]
  const { host, vault } = await startServer({
    rows,
    catalog: [{ id: provider }],
    table: [entry],
    catalogTrust: trusted.trust,
    fetchHeaderKey: async (request) => {
      manual.push(request.url)
      return new Response('ok')
    },
  })
  const login = await host.methods
    .get(`${provider}:${vaultMethodId}`)
    ?.authorize({})
  await login?.callback
  const { calls } = routing(async () => ({ account_id: 'account-1' }))
  const headers = (key: string): Record<string, string> =>
    entry.placement === 'x-goog-api-key'
      ? { 'x-goog-api-key': key }
      : { authorization: `Bearer ${key}` }
  const path =
    entry.placement === 'x-goog-api-key'
      ? '/v1beta/models/m:streamGenerateContent'
      : '/v1/messages'
  const request = (kind = 'primary', key = placeholderSecret(provider)) =>
    trigger(host, 'http.request', {
      ...scope(provider, kind),
      request: new Request(`${entry.origins[0]}${path}`, {
        method: 'POST',
        headers: headers(key),
        body: '{}',
      }),
      response: undefined as Response | undefined,
    })
  const retry = (sessionID: string, message: string) =>
    trigger(host, 'retry', {
      ...scope(provider),
      sessionID,
      error: { type: 'provider.unknown', message },
      attempt: 1,
      decision: { retry: true, delay: 1 } as
        | { retry: false }
        | { retry: true; delay: number },
    })
  return { host, vault, calls, manual, request, retry, provider, ...trusted }
}

// DeepSeek goes out through the host's own transport; the plugin itself sends
// Google and Anthropic requests.
for (const service of ['deepseek', 'google-platform', 'anthropic-platform'])
  for (const { name, file, launch, refusal } of trustCases)
    test(`OpenCode 2 ${refusal ? 'refuses' : 'sends'} ${service} requests with ${name}`, async () => {
      const run = await world(shipped(service), file, launch)
      const direct = service !== 'deepseek'
      if (!refusal) {
        const sent = await run.request()
        if (direct) expect(run.manual).toEqual([sent.request.url])
        else
          expect(sent.request.headers.get('authorization')).toBe(
            'Bearer secret-apikey:deepseek-1',
          )
        expect(run.calls).toHaveLength(1)
        const own = await run.request('title', 'user-key')
        expect(
          own.request.headers.get('x-goog-api-key') ??
            own.request.headers.get('authorization'),
        ).toMatch(/^(?:Bearer )?user-key$/u)
        return
      }
      for (const kind of ['primary', 'title', 'compaction', 'generate'])
        await expect(run.request(kind)).rejects.toMatchObject({
          name: 'CatalogTrustRefusal',
          message: refusal,
        })
      await expect(run.request('primary', 'user-key')).rejects.toThrow(refusal)
      expect(run.manual).toEqual([])
      expect(run.calls).toEqual([])
      expect(run.vault.reads).toEqual([])
      expect((await run.retry('session', refusal)).decision).toEqual({
        retry: false,
      })
      expect((await run.retry('session', 'socket closed')).decision).toEqual({
        retry: true,
        delay: 1,
      })
    })

for (const { name, file, launch, refusal } of trustCases)
  test(`OpenCode 2 ${refusal ? 'refuses' : 'sends'} WebSocket requests with ${name}`, async () => {
    const run = await world(shipped('xai'), file, launch)
    const open = () =>
      trigger(run.host, 'experimental.ws.handshake', {
        ...scope(run.provider),
        url: 'wss://api.x.ai/v1/responses',
        headers: { authorization: `Bearer ${placeholderSecret(run.provider)}` },
      })
    const frame = () =>
      trigger(run.host, 'experimental.ws.send', {
        ...scope(run.provider),
        frame: '{"type":"response.create"}',
      })
    if (!refusal) {
      expect((await open()).headers.authorization).toMatch(/^Bearer secret-/)
      expect((await frame()).frame).toBe('{"type":"response.create"}')
      return
    }
    await expect(open()).rejects.toMatchObject({
      name: 'CatalogTrustRefusal',
      message: refusal,
    })
    await expect(frame()).rejects.toThrow(refusal)
    expect(run.calls).toEqual([])
    expect(run.vault.reads).toEqual([])
  })

test('OpenCode 2 asks routing nothing for a retry after the list is withdrawn, and the retried request ends the turn', async () => {
  const run = await world(
    shipped('deepseek'),
    { state: 'verified' },
    undefined,
    true,
  )
  const sent = await run.request()
  await trigger(run.host, 'http.response', {
    ...sent,
    response: new Response('busy', {
      status: 429,
      headers: { 'retry-after': '60' },
    }),
  })
  expect(run.calls).toHaveLength(1)
  const reads = [...run.vault.reads]
  await run.set({ state: 'withdrawn' })
  // The host's own decision stands, so its next request shows the refusal.
  expect((await run.retry(sent.sessionID, 'busy')).decision).toEqual({
    retry: true,
    delay: 1,
  })
  await expect(run.request()).rejects.toThrow(withdrawnText)
  expect((await run.retry(sent.sessionID, withdrawnText)).decision).toEqual({
    retry: false,
  })
  expect(run.calls).toHaveLength(1)
  expect(run.vault.reads).toEqual(reads)
})

test('OpenCode 2 reads no key when the list is withdrawn while routing holds the request', async () => {
  const run = await world(shipped('deepseek'), { state: 'verified' })
  routing(async () => {
    await run.set({ state: 'withdrawn' })
    return { account_id: 'account-1' }
  })
  await expect(run.request()).rejects.toMatchObject({
    name: 'CatalogTrustRefusal',
    message: withdrawnText,
  })
  expect(run.vault.reads).toEqual([])
})
