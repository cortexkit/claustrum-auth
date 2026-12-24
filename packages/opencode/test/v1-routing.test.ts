import { expect, onTestFinished, spyOn, test } from 'bun:test'
import { harness, row, withProviderHarness } from '../../core/test/fakes.ts'
import { capacityRouting, routing } from '../../core/test/routing-fixtures.ts'
import {
  fixtureEntries,
  type ProviderEntry,
  supportedProviders,
} from '../../core/test-entry.ts'
import { providerFetch } from '../src/v1/fetch.ts'
import { placeholderFor } from '../src/v1/placeholder.ts'

async function world() {
  const h = await harness([row('a'), row('b')])
  const sent: Request[] = []
  const serve = providerFetch({
    provider: 'fixture-a',
    entry: fixtureEntries[0],
    consumer: h.consumer,
    envNames: async () => [],
    env: () => ({}),
    transport: async (input, init) => {
      sent.push(new Request(input, init))
      return new Response('{"ok":true}')
    },
  })
  const init = {
    method: 'POST',
    headers: {
      authorization: `Bearer ${placeholderFor('fixture-a')}`,
      'session-id': 'host-session',
    },
    body: '{"model":"requested-model"}',
  }
  return { h, sent, serve, init }
}

test('routing OC1 asks for google-platform as google with the model id from the Gemini path', async () => {
  const google = supportedProviders.find(
    (entry) => entry.service === 'google-platform',
  ) as ProviderEntry
  await withProviderHarness(
    [row('apikey:google', { providerIds: ['google'] })],
    'opencode1',
    google,
    async (h) => {
      const sent: Request[] = []
      const serve = providerFetch({
        provider: 'google-platform',
        entry: google,
        consumer: h.consumer,
        envNames: async () => [],
        env: () => ({}),
        transport: async (input, init) => {
          sent.push(new Request(input, init))
          return new Response('{"ok":true}')
        },
      })
      const { calls } = routing(async () => ({
        account_id: 'account-apikey:google',
      }))
      await serve(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
        {
          method: 'POST',
          headers: {
            'x-goog-api-key': placeholderFor('google-platform'),
            'session-id': 'host-session',
          },
          body: '{"contents":[]}',
        },
      )
      expect(calls[0]?.request).toMatchObject({
        provider: 'google',
        modelId: 'gemini-2.5-pro',
      })
      expect(sent.map((r) => r.headers.get('x-goog-api-key'))).toEqual([
        'secret-apikey:google-1',
      ])
      expect(sent[0]?.headers.has('authorization')).toBe(false)
    },
  )
})

test.each([
  [
    'x-api-key',
    '/inference/go/anthropic/v1/messages',
    '{"model":"claude-haiku-5-5"}',
    'claude-haiku-5-5',
  ],
  [
    'x-goog-api-key',
    '/inference/go/google/v1beta/models/gemini-4-argon:streamGenerateContent',
    '{"contents":[]}',
    'gemini-4-argon',
  ],
])(
  'routing OC1 is asked for the opencode-go model of a request with its key in %s before the vault is read',
  async (header, path, body, modelId) => {
    const go = supportedProviders.find(
      (entry) => entry.service === 'opencode-go',
    ) as ProviderEntry
    await withProviderHarness(
      [row('apikey:opencode-go', { providerIds: ['opencode-go'] })],
      'opencode1',
      go,
      async (h) => {
        const sent: Request[] = []
        const serve = providerFetch({
          provider: 'opencode-go',
          entry: go,
          consumer: h.consumer,
          envNames: async () => [],
          env: () => ({}),
          transport: async (input, init) => {
            sent.push(new Request(input, init))
            return new Response('{"ok":true}')
          },
        })
        const readsWhenAsked: number[] = []
        const { calls } = routing(async () => {
          readsWhenAsked.push(h.reads.length)
          return { account_id: 'account-apikey:opencode-go' }
        })
        await serve(`https://opencode.ai${path}`, {
          method: 'POST',
          headers: {
            [header]: placeholderFor('opencode-go'),
            'session-id': 'host-session',
          },
          body,
        })
        expect(calls[0]?.request).toMatchObject({
          provider: 'opencode-go',
          modelId,
        })
        expect(readsWhenAsked).toEqual([0])
        expect(sent.map((request) => request.headers.get(header))).toEqual([
          'secret-apikey:opencode-go-1',
        ])
      },
    )
  },
)

test('routing OC1 uses stamped session and routing key, strips private header, fails closed without session', async () => {
  const { sent, serve, init } = await world()
  const { calls, reports } = routing(async () => ({ account_id: 'account-b' }))
  const response = await serve('https://fixture.invalid', init)
  expect(await response.json()).toEqual({ ok: true })
  expect(reports).toEqual([
    {
      account_id: 'account-b',
      credential_id: 'b',
      outcome: 'served',
      request_id: calls[0]?.request.request_id,
      started_at_ms: expect.any(Number),
      headers: {},
    },
  ])
  expect(sent.map((r) => r.headers.get('authorization'))).toEqual([
    'Bearer secret-b-1',
  ])
  expect(sent[0]?.headers.has('session-id')).toBe(false)
  expect(calls).toEqual([
    {
      session: 'host-session',
      request: {
        provider: 'fixture-a',
        modelId: 'requested-model',
        refusals: true,
        waits_for_capacity: true,
        request_id: expect.any(String),
        candidates: {
          accounts: [
            { account_id: 'account-a', credential_id: 'a' },
            { account_id: 'account-b', credential_id: 'b' },
          ],
          view_digest: expect.stringMatching(/^[0-9a-f]{64}$/),
        },
      },
      options: { deadlineMs: 1500, signal: expect.any(AbortSignal) },
    },
  ])
  await expect(
    serve('https://fixture.invalid', {
      ...init,
      headers: { authorization: init.headers.authorization },
    }),
  ).rejects.toThrow(
    'Thalamus routing did not answer, so this API key request was not sent.',
  )
  expect(sent).toHaveLength(1)
})

test.each([402, 429])(
  'routing OC1 correlates HTTP %i and a successful reroute with their own sends',
  async (status) => {
    const h = await harness([row('a'), row('b')])
    const epoch = Date.now()
    let now = epoch
    const clock = spyOn(Date, 'now').mockImplementation(() => now)
    onTestFinished(() => clock.mockRestore())
    const { calls, reports } = routing(async (call) => ({
      account_id: call === 1 ? 'account-a' : 'account-b',
    }))
    h.setGet(async ({ credentialId }) => {
      now += 10
      return {
        credentialId,
        accountId: `account-${credentialId}`,
        material: `secret-${credentialId}`,
        recordVersion: 1,
        expiresAtMs: null,
      }
    })
    const serve = providerFetch({
      provider: 'fixture-a',
      entry: { ...fixtureEntries[0], service: 'deepseek' },
      consumer: h.consumer,
      envNames: async () => [],
      env: () => ({}),
      transport: async (req) => {
        now += 100
        return new Response('{}', {
          status:
            new Request(req).headers.get('authorization') === 'Bearer secret-a'
              ? status
              : 200,
        })
      },
    })
    const response = await serve('https://fixture.invalid', {
      headers: {
        authorization: `Bearer ${placeholderFor('fixture-a')}`,
        'session-id': 'host-session',
      },
    })
    expect(response.status).toBe(200)
    await response.text()
    expect(calls.map(({ request }) => request.request_id)).toEqual([
      expect.any(String),
      expect.any(String),
    ])
    const first = calls[0]?.request.request_id
    const second = calls[1]?.request.request_id
    expect(first).not.toBe(second)
    expect(reports).toEqual([
      {
        account_id: 'account-a',
        credential_id: 'a',
        request_id: first,
        started_at_ms: epoch + 10,
        ...(status === 402
          ? { outcome: 'credential_refused', provider_code: 'http_402' }
          : { kind: 'transient_backoff', retry_at_ms: epoch + 110 + 5000 }),
      },
      {
        account_id: 'account-b',
        credential_id: 'b',
        outcome: 'served',
        headers: {},
        request_id: second,
        started_at_ms: epoch + 120,
      },
    ])
  },
)

test('routing OC1 waits for capacity and re-asks for the same attempt', async () => {
  const { sent, serve, init } = await world()
  const { calls, timing } = capacityRouting('account-b')
  const response = await serve('https://fixture.invalid', init)
  expect(response.ok).toBe(true)
  expect(sent.map((r) => r.headers.get('authorization'))).toEqual([
    'Bearer secret-b-1',
  ])
  expect(calls.map(({ request }) => request.request_id)).toEqual([
    expect.any(String),
    calls[0]?.request.request_id,
  ])
  expect(timing.askedAgainAtMs).toBeGreaterThanOrEqual(timing.resetsAtMs)
})

test('routing OC1 abort stops the capacity wait without re-asking or sending', async () => {
  const { h, sent, serve, init } = await world()
  const controller = new AbortController()
  const reason = new Error('turn cancelled')
  const { calls } = capacityRouting('account-b', () => controller.abort(reason))
  await expect(
    serve('https://fixture.invalid', { ...init, signal: controller.signal }),
  ).rejects.toThrow('turn cancelled')
  expect(calls).toHaveLength(1)
  expect(h.reads).toEqual([])
  expect(sent).toEqual([])
})
