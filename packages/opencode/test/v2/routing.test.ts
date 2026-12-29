import { expect, mock, test } from 'bun:test'
import { placeholderSecret } from '@cortexkit/common-auth/opencode2'
import { SIGN_IN_REQUIRED_MESSAGE } from '@cortexkit/common-auth/routing-accessor'
import { setTestEnv } from '../../../core/test/env.ts'
import { harness, row, withProviderHarness } from '../../../core/test/fakes.ts'
import {
  retiredBody,
  retiredChoice,
  retiredReport,
} from '../../../core/test/model-retired-fixture.ts'
import { installRoutingAccessor } from '../../../core/test/routing-accessor-fixture.ts'
import {
  capacityRouting,
  routing,
} from '../../../core/test/routing-fixtures.ts'
import { fixtureEntries, supportedProviders } from '../../../core/test-entry.ts'
import {
  createVaultAdapter,
  type VaultAdapterOptions,
} from '../../src/v2/adapter.ts'

const scope = {
  sessionID: 'session',
  providerID: 'fixture-a',
  modelID: 'model',
  kind: 'primary' as const,
  agent: 'build',
}
const backoffNow = Date.UTC(2026, 0, 1)

test('routing OC2 OAuth-only and mixed pools preserve subscription choice until an API-key attempt', async () => {
  for (const mixed of [false, true]) {
    const h = await harness(
      [
        row('oauth', {
          credentialType: 'oauth',
          authMethod: 'oauth',
          refreshAdapter: 'fixture-a',
        }),
        ...(mixed ? [row('key')] : []),
      ],
      'opencode2',
    )
    const adapter = createVaultAdapter({
      entry: fixtureEntries[0],
      provider: 'fixture-a',
      consumer: async () => h.consumer,
      rateLimitMarks: new Map(),
    })
    if (mixed)
      await h.consumer.reorder(
        ['oauth', 'key'].map(
          (id) =>
            h.consumer.snapshot()?.rows.find((row) => row.credentialId === id)
              ?.routeId as string,
        ),
      )
    const { calls } = routing(async () => ({ account_id: 'account-key' }))
    const first = await adapter.chooseAccount({ ...scope, phase: 'request' })
    expect(first).toBe(
      h.consumer.snapshot()?.rows.find((row) => row.credentialId === 'oauth')
        ?.routeId,
    )
    expect(calls).toEqual([])
    if (mixed && typeof first === 'string') {
      const next = await adapter.chooseAccount({
        ...scope,
        phase: 'retry',
        rerouteFrom: {
          accountId: first,
          limit: { status: 429, reason: 'rate-limit' },
        },
        excluded: [first],
      })
      expect(next).toBe(
        h.consumer.snapshot()?.rows.find((row) => row.credentialId === 'key')
          ?.routeId,
      )
      expect(calls).toHaveLength(1)
    }
  }
})
async function world(
  service = 'fixture-a',
  subscription = false,
  routingWaitTimer?: VaultAdapterOptions['routingWaitTimer'],
  now = () => backoffNow,
) {
  const h = await harness(
    subscription
      ? [
          row('oauth', {
            credentialType: 'oauth',
            authMethod: 'oauth',
            refreshAdapter: 'fixture-a',
          }),
        ]
      : [
          row('a', { accountId: undefined }),
          row('b', { accountId: undefined }),
        ],
    'opencode2',
  )
  const adapter = createVaultAdapter({
    entry: { ...fixtureEntries[0], service },
    provider: 'fixture-a',
    consumer: async () => h.consumer,
    rateLimitMarks: new Map(),
    routingWaitTimer,
    now,
  })
  const send = async (
    input: Parameters<typeof adapter.chooseAccount>[0] = {
      ...scope,
      phase: 'request',
    },
  ) => {
    const choice = await adapter.chooseAccount(input)
    if (typeof choice !== 'string') throw new Error('expected account')
    const headers = await adapter.accountHeaders({
      ...scope,
      accountId: choice,
    })
    if (!headers.attempt || typeof headers.attempt !== 'object')
      throw new Error('missing attempt')
    const attempt = {
      ...scope,
      attemptId: 'attempt',
      accountId: choice,
      data: headers.attempt,
      transport: 'http' as const,
    }
    const request = new Request('https://fixture.invalid', {
      headers: { authorization: `Bearer ${placeholderSecret('fixture-a')}` },
    })
    const sent = await adapter.rewriteRequest?.({
      ...scope,
      request,
      accountId: choice,
      attempt,
    })
    const respond = async (response: Response) => {
      const rewritten = await adapter.rewriteResponse?.({
        ...scope,
        accountId: choice,
        request: sent ?? request,
        response,
        attempt,
      })
      if (!rewritten) throw new Error('missing rewritten response')
      return rewritten
    }
    return { sent, attempt, respond }
  }
  return { h, adapter, send }
}

function routingClock() {
  let now = 0
  let deadline = Infinity
  let expire: (() => void) | undefined
  const cancel = mock(() => {
    expire = undefined
  })
  return {
    cancel,
    schedule(ms: number, callback: () => void) {
      deadline = now + ms
      expire = callback
      return cancel
    },
    advance(ms: number) {
      now += ms
      if (now < deadline) return
      const callback = expire
      expire = undefined
      callback?.()
    },
  }
}

test('routing OC2 reports ModelDeprecated exactly once for the admitted attempt', async () => {
  const provider = 'opencode-go'
  const entry = supportedProviders.find((item) => item.service === provider)
  if (!entry) throw new Error('missing OpenCode Go provider')
  await withProviderHarness(
    [
      row('c', { accountId: 'a', providerIds: [provider] }),
      row('other', { providerIds: [provider] }),
    ],
    'opencode2',
    entry,
    async (h) => {
      const { calls, reports } = routing(async (call) => ({
        ...retiredChoice,
        admission_id: call === 1 ? retiredChoice.admission_id : 'later-choice',
      }))
      const adapter = createVaultAdapter({
        entry,
        provider,
        consumer: async () => h.consumer,
        rateLimitMarks: new Map(),
      })
      const requestScope = {
        ...scope,
        providerID: provider,
        modelID: retiredReport.model,
      }
      const pick = { ...requestScope, phase: 'request' as const }
      const accountId = await adapter.chooseAccount(pick)
      if (typeof accountId !== 'string') throw new Error('expected account')
      const { attempt: data } = await adapter.accountHeaders({
        ...requestScope,
        accountId,
      })
      if (!data || typeof data !== 'object') throw new Error('missing attempt')
      const attempt = {
        ...requestScope,
        attemptId: 'retired-attempt',
        transport: 'http' as const,
        accountId,
        data,
      }
      const request = new Request(
        `${entry.origins[0]}/zen/go/v1/chat/completions`,
        {
          headers: { authorization: `Bearer ${placeholderSecret(provider)}` },
        },
      )
      const sent = await adapter.rewriteRequest?.({
        ...requestScope,
        request,
        accountId,
        attempt,
      })
      expect(sent?.headers.get('authorization')).toBe(
        `Bearer ${h.secretOf('c')}`,
      )
      if (!sent) throw new Error('missing rewritten request')

      // Another selection for the same session must not overwrite this admission.
      expect(await adapter.chooseAccount(pick)).toBe(accountId)
      const response = new Response(retiredBody, { status: 410 })
      await adapter.answeredBy?.({ request: sent, response, attempt })
      await adapter.answeredBy?.({ request: sent, response, attempt })
      const refusal = await adapter.rewriteResponse?.({
        ...requestScope,
        request: sent,
        accountId,
        response,
        attempt,
      })
      expect(refusal?.status).toBe(410)
      expect(await refusal?.text()).toBe(retiredBody)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(
        reports.filter(
          (report) => (report as { kind?: string }).kind !== 'billing',
        ),
      ).toEqual([retiredReport])
      expect(calls.map(({ session }) => session)).toEqual([
        requestScope.sessionID,
        requestScope.sessionID,
      ])
    },
  )
})

test('routing OC2 marks only primary asks and preserves roster selection without an accessor', async () => {
  const { send, adapter, h } = await world()
  const first = await send()
  expect(first.sent?.headers.get('authorization')).toBe('Bearer secret-a-1')
  const { calls } = routing(async () => ({ account_id: 'b' }))
  for (const kind of ['primary', 'title', 'compaction', 'generate'] as const)
    expect(
      await adapter.chooseAccount({ ...scope, kind, phase: 'request' }),
    ).toBe(
      h.consumer.snapshot()?.rows.find((r) => r.credentialId === 'b')?.routeId,
    )
  expect((await send()).sent?.headers.get('authorization')).toBe(
    'Bearer secret-b-1',
  )
  expect(calls).toHaveLength(5)
  expect(calls[0]?.request).toHaveProperty('step', 'main')
  for (const { request } of calls.slice(1, 4))
    expect(request).not.toHaveProperty('step')
})

test('routing OC2 waits for capacity and re-asks for the same attempt', async () => {
  const clock = routingClock()
  const { send, h } = await world('fixture-a', false, clock.schedule)
  const { calls, timing } = capacityRouting('b')
  const { sent } = await send()
  expect(sent?.headers.get('authorization')).toBe('Bearer secret-b-1')
  expect(h.reads).toEqual(['b'])
  expect(calls.map(({ request }) => request.request_id)).toEqual([
    expect.any(String),
    calls[0]?.request.request_id,
  ])
  expect(calls.map(({ request }) => request.step)).toEqual(['main', 'main'])
  expect(timing.askedAgainAtMs).toBeGreaterThanOrEqual(timing.resetsAtMs)
  expect(clock.cancel).toHaveBeenCalledTimes(1)
})

test('routing OC2 refuses without sending when the capacity wait cap expires after silence', async () => {
  const clock = routingClock()
  const { send, h } = await world('fixture-a', false, clock.schedule)
  const silent = Promise.withResolvers<void>()
  const { calls } = routing(async (call) => {
    if (call === 1)
      return {
        refused: { code: 'concurrency_full', resets_at_ms: Date.now() + 1 },
      }
    silent.resolve()
    return undefined
  })
  let settled = false
  const result = send().then(
    () => {
      settled = true
      return undefined
    },
    (error: unknown) => {
      settled = true
      return error
    },
  )
  await silent.promise
  await Bun.sleep(0)
  clock.advance(599_999)
  expect(settled).toBe(false)
  expect(calls[1]?.options).toHaveProperty('signal.aborted', false)
  clock.advance(1)
  expect(calls[1]?.options).toHaveProperty('signal.aborted', true)
  expect(await result).toMatchObject({
    code: 'routing-no-answer',
    message:
      'Thalamus routing did not answer, so this API key request was not sent.',
  })
  expect(calls).toHaveLength(2)
  expect(h.reads).toEqual([])
  expect(clock.cancel).toHaveBeenCalledTimes(1)
})

test('routing OC2 clears the capacity wait timer after a fast answer', async () => {
  const clock = routingClock()
  const { send } = await world('fixture-a', false, clock.schedule)
  const { calls } = routing(async () => ({ account_id: 'b' }))
  const { sent } = await send()
  expect(sent?.headers.get('authorization')).toBe('Bearer secret-b-1')
  expect(clock.cancel).toHaveBeenCalledTimes(1)
  clock.advance(600_000)
  expect(calls[0]?.options).toHaveProperty('signal.aborted', false)
})

test('routing OC2 cancels a pending capacity wait on installer abort', async () => {
  const clock = routingClock()
  const { send, h } = await world('fixture-a', false, clock.schedule)
  const controller = new AbortController()
  const pending = Promise.withResolvers<void>()
  const { calls } = routing(async (call) => {
    if (call === 1)
      return {
        refused: { code: 'concurrency_full', resets_at_ms: Date.now() + 1 },
      }
    pending.resolve()
    return undefined
  })
  const result = send({ ...scope, phase: 'request', signal: controller.signal })
  const settled = result.catch((error: unknown) => error)
  await pending.promise
  try {
    expect(calls[1]?.options).toHaveProperty('signal.aborted', false)
    controller.abort()
    expect(calls[1]?.options).toHaveProperty('signal.aborted', true)
    expect(await settled).toBeInstanceOf(Error)
    expect(h.reads).toEqual([])
    expect(clock.cancel).toHaveBeenCalledTimes(1)
  } finally {
    // Even if cancellation was not forwarded, drain the wait before teardown.
    clock.advance(600_000)
    await settled
  }
})

test('routing OC2 refusal and no answer authorize and send nothing', async () => {
  const { send, h, adapter } = await world()
  // Set only now: the fixture's vault isn't Thalamus's.
  setTestEnv('CORTEXKIT_VAULT_HOST', 'thalamus')
  for (const [answer, text] of [
    [
      {
        refused: {
          code: 'account_selection_final',
          routing_code: 'spend_limit',
        },
      },
      'Thalamus routing declined this request, so it was not sent.',
    ],
    [
      {
        refused: {
          code: 'account_selection_refused',
          routing_code: 'auth_required',
        },
      },
      SIGN_IN_REQUIRED_MESSAGE,
    ],
    [
      { refused: { code: 'account_limit_exhausted', limit_window: 'credit' } },
      'The balance of this API key is used up. Top it up with fixture-a, or choose another model.',
    ],
    [
      {
        refused: { code: 'account_limit_exhausted', limit_window: 'five_hour' },
      },
      'Thalamus routing declined this request, so it was not sent.',
    ],
    [
      undefined,
      'Thalamus routing did not answer, so this API key request was not sent.',
    ],
  ] as const) {
    routing(async () => answer)
    await expect(send()).rejects.toThrow(text)
  }
  // With one key left out, routing's answer doesn't speak for all of them.
  const a = h.consumer.snapshot()?.rows[0]?.routeId as string
  for (const refused of [
    { code: 'account_selection_refused', routing_code: 'auth_required' },
    { code: 'account_limit_exhausted', limit_window: 'credit' },
  ]) {
    routing(async () => ({ refused }))
    await expect(
      adapter.chooseAccount({
        ...scope,
        phase: 'retry',
        excluded: [a],
        rerouteFrom: {
          accountId: a,
          limit: { status: 429, reason: 'rate-limit' },
        },
      }),
    ).rejects.toThrow(
      'Thalamus routing declined this request, so it was not sent.',
    )
  }
  expect(h.reads).toEqual([])
})

test('routing OC2 retry excludes earlier keys and asks again', async () => {
  const { adapter, h } = await world()
  const a = h.consumer.snapshot()?.rows.find((r) => r.credentialId === 'a')
    ?.routeId as string
  const b = h.consumer.snapshot()?.rows.find((r) => r.credentialId === 'b')
    ?.routeId as string
  const { calls } = routing(async (call) => ({
    account_id: call === 2 ? 'a' : 'b',
  }))
  const retry = {
    ...scope,
    phase: 'retry' as const,
    excluded: [a],
    rerouteFrom: { accountId: a, limit: { status: 429, reason: 'rate-limit' } },
  }
  expect(await adapter.chooseAccount(retry)).toBe(b)
  await expect(
    adapter.chooseAccount({ ...retry, excluded: [a, b] }),
  ).rejects.toThrow('did not answer')
  const ids = calls.map(({ request }) => request.request_id)
  expect(ids).toEqual([expect.any(String), expect.any(String)])
  expect(ids[0]).not.toBe(ids[1])
  expect(calls.map(({ request }) => request.step)).toEqual(['main', 'main'])
})

test('routing OC2 overlapping sends and a reroute keep their own question and pre-send time', async () => {
  let now = backoffNow
  const { h, send, adapter } = await world(
    'fixture-a',
    false,
    undefined,
    () => now,
  )
  const { calls, reports } = routing(async (call) => ({
    account_id: call === 3 ? 'b' : 'a',
  }))
  h.setGet(async ({ credentialId }) => {
    now += 10
    return {
      credentialId,
      material: `secret-${credentialId}`,
      recordVersion: 1,
      expiresAtMs: null,
    }
  })
  const older = await send()
  const newer = await send()
  now += 100
  await adapter.limitFromResponse?.({
    status: 429,
    headers: new Headers(),
    body: async () => '{}',
    attempt: newer.attempt,
  })
  const retry = await send({
    ...scope,
    phase: 'retry',
    rerouteFrom: {
      accountId: newer.attempt.accountId,
      limit: { status: 429, reason: 'rate-limit' },
    },
  })
  now += 100
  await (await retry.respond(new Response('{}'))).text()
  await (await older.respond(new Response('{}'))).text()

  const ids = calls.map(({ request }) => request.request_id)
  expect(ids).toEqual([
    expect.any(String),
    expect.any(String),
    expect.any(String),
  ])
  expect(new Set(ids).size).toBe(3)
  expect(
    reports.filter(
      (report) => (report as { kind?: string }).kind !== 'billing',
    ),
  ).toEqual([
    {
      kind: 'transient_backoff',
      account_id: 'a',
      credential_id: 'a',
      retry_at_ms: backoffNow + 120 + 5000,
      request_id: ids[1],
      started_at_ms: backoffNow + 20,
    },
    {
      outcome: 'served',
      account_id: 'b',
      credential_id: 'b',
      headers: {},
      request_id: ids[2],
      started_at_ms: backoffNow + 130,
    },
    {
      outcome: 'served',
      account_id: 'a',
      credential_id: 'a',
      headers: {},
      request_id: ids[0],
      started_at_ms: backoffNow + 10,
    },
  ])
})

// Each case writes and loads an on-disk roster. Give those writes a separate
// test deadline per case so teardown doesn't interrupt a later case.
test.each([
  ['deepseek', 402, '{}', 'http_402'],
  ['deepseek', 402, '{"error":{"code":"request_failed"}}', 'http_402'],
  [
    'openrouter',
    402,
    '{"error":{"metadata":{"limit_source":"openrouter_credits"}}}',
    'openrouter_credits',
  ],
  [
    'openrouter',
    402,
    '{"error":{"metadata":{"limit_source":"key_limit"}}}',
    undefined,
  ],
  ['deepseek', 401, '{}', undefined],
] as const)(
  'routing OC2 balance reports once and never for auth failures or self-set caps (%s, HTTP %i, %s)',
  async (service, status, body, code) => {
    const { send, adapter } = await world(service)
    const { calls, reports } = routing(async () => ({ account_id: 'b' }))
    const { attempt } = await send()
    for (let i = 0; i < 2; i++)
      await adapter.limitFromResponse?.({
        status,
        headers: new Headers(),
        body: async () => body,
        attempt,
      })
    expect(reports).toEqual(
      code
        ? [
            {
              account_id: 'b',
              credential_id: 'b',
              outcome: 'credential_refused',
              provider_code: code,
              request_id: calls[0]?.request.request_id,
              started_at_ms: backoffNow,
            },
          ]
        : [],
    )
  },
)

test.each([
  ['retry-after seconds', { 'retry-after': '900' }, 900_000],
  [
    'retry-after date',
    { 'retry-after': 'Thu, 01 Jan 2026 00:01:00 GMT' },
    60_000,
  ],
  [
    'retry-after-ms takes precedence',
    { 'retry-after-ms': '1200', 'retry-after': '900' },
    1200,
  ],
  ['no retry header', {}, 5000],
] satisfies [string, Record<string, string>, number][])(
  'routing OC2 reports a routed 429 once with %s',
  async (_scenario, headers, delay) => {
    const { send, adapter } = await world()
    const reports: unknown[] = []
    let requestId: unknown
    installRoutingAccessor(() => ({
      accountFor: async (request: Record<string, unknown>) => {
        requestId = request.request_id
        return { account_id: 'b' }
      },
      report(payload: unknown) {
        reports.push(payload)
        return new Promise(() => {})
      },
    }))
    const { attempt } = await send()
    const body = mock(async () => 'limited')
    for (let i = 0; i < 2; i++)
      await adapter.limitFromResponse?.({
        status: 429,
        headers: new Headers(headers),
        body,
        attempt,
      })
    expect(body).not.toHaveBeenCalled()
    expect(reports).toEqual([
      {
        kind: 'transient_backoff',
        account_id: 'b',
        credential_id: 'b',
        retry_at_ms: backoffNow + delay,
        request_id: requestId,
        started_at_ms: backoffNow,
      },
    ])
  },
)

test.each([false, true])(
  'routing OC2 does not report a 429 for a locally selected row (OAuth: %s)',
  async (subscription) => {
    const { send, adapter } = await world('fixture-a', subscription)
    installRoutingAccessor(undefined)
    const access = () => routing(async () => ({ account_id: 'b' }))
    const before = subscription ? access() : undefined
    const { attempt } = await send()
    const { calls, reports } = before ?? access()
    await adapter.limitFromResponse?.({
      status: 429,
      headers: new Headers({ 'retry-after': '900' }),
      body: async () => 'limited',
      attempt,
    })
    expect(calls).toEqual([])
    expect(reports).toEqual([])
  },
)

test('routing OC2 completed routed replies report served once with only rate-limit headers', async () => {
  const { send } = await world()
  const { calls, reports } = routing(async () => ({ account_id: 'b' }))
  const { respond } = await send()
  const original = new Response(
    'data: {"choices":[{"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    {
      headers: {
        'content-type': 'text/event-stream',
        'X-RateLimit-Remaining': '001',
        'RateLimit-Reset': '42',
        'Anthropic-RateLimit-Tokens-Limit': '1000',
        'Retry-After': '3',
        authorization: 'must-not-report',
        'set-cookie': 'must-not-report',
        'x-request-id': 'must-not-report',
      },
    },
  )
  const response = await respond(original)
  expect(reports).toEqual([])
  await response.text()
  expect(
    reports.filter(
      (report) => (report as { outcome: string }).outcome === 'served',
    ),
  ).toEqual([
    {
      account_id: 'b',
      credential_id: 'b',
      outcome: 'served',
      request_id: calls[0]?.request.request_id,
      started_at_ms: backoffNow,
      headers: {
        'x-ratelimit-remaining': '001',
        'ratelimit-reset': '42',
        'anthropic-ratelimit-tokens-limit': '1000',
        'retry-after': '3',
      },
    },
  ])
  expect(
    reports.filter(
      (report) => (report as { kind?: string }).kind === 'billing',
    ),
  ).toHaveLength(1)
})

test('routing OC2 JSON EOF reports served with empty headers', async () => {
  const { send } = await world()
  const { calls, reports } = routing(async () => ({ account_id: 'b' }))
  const { respond } = await send()
  const response = await respond(new Response('{"ok":true}'))
  await response.text()
  expect(
    reports.filter(
      (report) => (report as { outcome: string }).outcome === 'served',
    ),
  ).toEqual([
    {
      account_id: 'b',
      credential_id: 'b',
      outcome: 'served',
      headers: {},
      request_id: calls[0]?.request.request_id,
      started_at_ms: backoffNow,
    },
  ])
})

test('routing OC2 cuts send no served; terminal cancellation sends exactly one', async () => {
  for (const terminal of [false, true]) {
    const { send } = await world()
    const { calls, reports } = routing(async () => ({ account_id: 'b' }))
    const { respond } = await send()
    const original = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              terminal
                ? 'data: [DONE]\n\n'
                : 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',
            ),
          )
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    )
    const response = await respond(original)
    if (!response.body) throw new Error('missing response body')
    const reader = response.body.getReader()
    await reader.read()
    const served = () =>
      reports.filter(
        (report) => (report as { outcome: string }).outcome === 'served',
      )
    // The bill is already out at the last frame; routing hears of the end.
    expect(served()).toEqual([])
    await reader.cancel()
    expect(served()).toEqual(
      terminal
        ? [
            {
              account_id: 'b',
              credential_id: 'b',
              outcome: 'served',
              request_id: calls[0]?.request.request_id,
              started_at_ms: backoffNow,
              headers: {},
            },
          ]
        : [],
    )
  }
})

test.each([400, 401, 402, 403, 429, 500])(
  'routing OC2 non-2xx replies never report served (HTTP %i)',
  async (status) => {
    const { send, adapter } = await world('deepseek')
    const { calls, reports } = routing(async () => ({ account_id: 'b' }))
    const { attempt, respond } = await send()
    await adapter.limitFromResponse?.({
      status,
      headers: new Headers(),
      body: async () => '{}',
      attempt,
    })
    const response = await respond(new Response('{}', { status }))
    await response.text()
    expect(
      reports.filter(
        (report) => (report as { kind?: string }).kind !== 'billing',
      ),
    ).toEqual(
      status === 402
        ? [
            {
              account_id: 'b',
              credential_id: 'b',
              outcome: 'credential_refused',
              provider_code: 'http_402',
              request_id: calls[0]?.request.request_id,
              started_at_ms: backoffNow,
            },
          ]
        : status === 429
          ? [
              {
                kind: 'transient_backoff',
                account_id: 'b',
                credential_id: 'b',
                retry_at_ms: backoffNow + 5000,
                request_id: calls[0]?.request.request_id,
                started_at_ms: backoffNow,
              },
            ]
          : [],
    )
  },
)

test('routing OC2 absent accessor and subscription rows add no completion observation', async () => {
  for (const subscription of [false, true]) {
    const { send } = await world('fixture-a', subscription)
    const { reports, calls } = subscription
      ? routing(async () => {
          throw new Error('must not ask routing')
        })
      : { reports: [], calls: [] }
    const { respond } = await send()
    const original = new Response('{"ok":true}')
    const response = await respond(original)
    if (!subscription) {
      expect(response.bodyUsed).toBe(false)
    }
    await response.text()
    expect(calls).toEqual([])
    expect(
      reports.filter(
        (report) => (report as { outcome: string }).outcome === 'served',
      ),
    ).toEqual([])
  }
})
