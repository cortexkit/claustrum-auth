import { expect, onTestFinished, spyOn, test } from 'bun:test'
import type {
  AssistantMessageEventStream,
  SimpleStreamOptions,
} from '@earendil-works/pi-ai'
import type {
  ExtensionAPI,
  ExtensionContext,
} from '@earendil-works/pi-coding-agent'
import { supportedProviders } from '../../core/src/providers.ts'
import {
  captureBilling,
  chatResponse,
  expectedUsage,
} from '../../core/test/billing-fixtures.ts'
import { setTestEnv } from '../../core/test/env.ts'
import { vaultRowFor } from '../../core/test/fakes.ts'
import { installVaultHost } from '../../core/test/host.ts'
import { serviceReply, serviceUsage } from '../../core/test/opencode-service.ts'
import { installRoutingAccessor } from '../../core/test/routing-accessor-fixture.ts'
import { capacityRouting, routing } from '../../core/test/routing-fixtures.ts'
import { createTestCore } from '../../core/test-entry.ts'
import { createPiExtension, placeholderKey } from '../src/extension.ts'
import { emptyRegistry } from './fake-registry.ts'
import { agentDir } from './harness.ts'

async function turn(
  provider: 'deepseek' | 'cerebras' | 'opencode-go' | 'fireworks',
  ownKey = false,
  retry: false | 402 | 429 = false,
  redirect = false,
  onSemantics?: () => void,
  onReady?: () => void,
  routingExpectation: {
    second?: boolean
    refusal?: string
    signal?: AbortSignal
    cacheRetention?: SimpleStreamOptions['cacheRetention']
    onRead?: () => void
    onSend?: () => void
    /** Answer as OpenCode's service does, on this pi-ai api. */
    api?: string
  } = {},
) {
  const base = supportedProviders.find((row) => row.service === provider)
  if (!base?.billing) throw new Error('missing provider')
  const entry = onSemantics
    ? {
        ...base,
        billing: new Proxy(base.billing, {
          get(target, key, receiver) {
            onSemantics()
            return Reflect.get(target, key, receiver)
          },
        }),
      }
    : base
  const rows = [
    vaultRowFor(entry, { accountId: 'account-1' }),
    ...(retry || routingExpectation.second
      ? [
          vaultRowFor(entry, {
            id: `apikey:${provider}:second`,
            accountId: 'account-2',
          }),
        ]
      : []),
  ]
  // The extension creates the core under test. An in-memory vault client avoids
  // a second, unused core's token write and roster refresh during fixture setup.
  installVaultHost({
    async listScoped() {
      return { rows, view: 'view-1', grants: undefined, grantTuples: undefined }
    },
    async getScoped({ credentialId }) {
      routingExpectation.onRead?.()
      const listed = rows.find((row) => row.id === credentialId)
      if (!listed)
        throw new Error(`unknown fixture credential: ${credentialId}`)
      return {
        credentialId,
        material: `secret-${credentialId}-1`,
        accountId: listed.accountId,
        recordVersion: 1,
        expiresAtMs: null,
      }
    },
    async reportAuthFailureScoped() {},
    close() {},
  })
  const agent = await agentDir({
    enrolled: false,
    flags: { [provider]: { consented: true } },
  })
  setTestEnv('PI_CODING_AGENT_DIR', agent.agent)
  let registered: Record<string, unknown> | undefined
  const handlers: Record<
    string,
    (event: unknown, ctx: unknown) => Promise<void>
  > = {}
  const pi = {
    on(name: string, handler: (event: unknown, ctx: unknown) => Promise<void>) {
      handlers[name] = handler
    },
    registerCommand() {},
    unregisterProvider() {},
    registerProvider(_name: string, value: Record<string, unknown>) {
      registered = value
    },
  } as unknown as ExtensionAPI
  const context = {
    modelRegistry: {
      ...emptyRegistry,
      getAll: () => [{ provider, id: 'sent-model', api: 'openai-completions' }],
      refresh: async () => {},
    },
    ui: { notify() {} },
    cwd: process.cwd(),
    sessionManager: { getSessionId: () => 'pi-session' },
  } as unknown as ExtensionContext
  let core: ReturnType<typeof createTestCore> | undefined
  createPiExtension({
    createCore: (built) => {
      core = createTestCore(built, [entry])
      return core
    },
  })(pi)
  try {
    await handlers.session_start?.({}, context)
    if (!ownKey) {
      // Session start launches discovery in the background. Billing cases need
      // discovery to finish loading the fixture rows before any request starts.
      if (!core) throw new Error('missing Pi billing core')
      await core.hub.refresh()
      expect(core.consumers.get(provider)?.routingRows()).toHaveLength(
        rows.length,
      )
    }
    onReady?.()
    const stream = registered?.streamSimple as (
      ...args: unknown[]
    ) => AssistantMessageEventStream
    if (!stream) throw new Error('missing registered stream')
    let sends = 0
    let requests = 0
    let includeUsage: unknown
    const reply = stream(
      {
        provider,
        id: 'sent-model',
        api: routingExpectation.api ?? 'openai-completions',
        baseUrl: `${entry.origins[0]}/v1`,
        input: ['text'],
        output: ['text'],
        reasoning: false,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 100,
      },
      {
        messages: routingExpectation.api
          ? [{ role: 'user', content: 'hello', timestamp: 1 }]
          : [],
      },
      {
        sessionId: 'pi-session',
        signal: routingExpectation.signal,
        cacheRetention: routingExpectation.cacheRetention,
        apiKey: ownKey ? 'user-key' : placeholderKey(provider),
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          routingExpectation.onSend?.()
          requests++
          const request = new Request(input, init)
          if (provider === 'opencode-go' || provider === 'fireworks') {
            const reply = serviceReply(new URL(request.url).pathname, '{}')
            return new Response(reply, {
              headers: { 'content-type': 'text/event-stream' },
            })
          }
          includeUsage = (await request.json()).stream_options
          expect(request.headers.get('authorization')).toBe(
            ownKey
              ? 'Bearer user-key'
              : `Bearer secret-apikey:${provider}${routingExpectation.second || (retry && sends > 0) ? ':second' : ''}-1`,
          )
          if (retry && ++sends === 1)
            return new Response('{}', {
              status: retry,
              headers: { 'retry-after': '120' },
            })
          if (redirect && ++sends === 1)
            return new Response(null, {
              status: 307,
              headers: { location: `${entry.origins[0]}/v1/redirected` },
            })
          return chatResponse(provider)
        },
      },
    )
    for await (const _event of reply) {
    }
    const message = await reply.result()
    if (routingExpectation.signal?.aborted) {
      expect(message.stopReason).toBe('aborted')
      expect(requests).toBe(0)
      return message
    }
    if (routingExpectation.refusal) {
      expect(message.stopReason).toBe('error')
      expect(message.errorMessage).toContain(routingExpectation.refusal)
      expect(requests).toBe(0)
      return message
    }
    expect(
      message.stopReason,
      `Pi ended after ${requests} provider request(s): ${message.errorMessage ?? 'no error message'}`,
    ).toBe('stop')
    if (!routingExpectation.api)
      expect(includeUsage).toEqual({ include_usage: true })
    return message
  } finally {
    await handlers.session_shutdown?.({}, context)
  }
}

function servedReport(provider = 'deepseek') {
  return {
    account_id: 'account-1',
    credential_id: `apikey:${provider}`,
    outcome: 'served',
    request_id: expect.any(String),
    started_at_ms: expect.any(Number),
    headers: {},
  }
}

for (const provider of ['deepseek', 'cerebras'] as const) {
  test(`Pi ${provider} bills provider-true usage once with Pi's final responseId`, async () => {
    const { reports, sessions } = captureBilling()
    let parsed = 0
    const message = await turn(
      provider,
      false,
      false,
      false,
      () => {
        parsed++
      },
      () => {
        parsed = 0
      },
    )
    expect(parsed).toBeGreaterThan(0)
    expect(message.responseId).toBe('reply-1')
    expect(reports).toEqual([
      servedReport(provider),
      {
        kind: 'billing',
        attempt_id: expect.any(String),
        attempt: 1,
        request_kind: 'primary',
        credential_id: `apikey:${provider}`,
        account_id: 'account-1',
        provider,
        sign_in: { provider, auth_method: 'apikey' },
        model: 'sent-model',
        outcome: 'completed',
        status: 200,
        provider_response_id: message.responseId,
        ...(provider === 'deepseek' ? { charge_basis: 'metered_api' } : {}),
        usage: expectedUsage,
        cache: { implicit: true },
      },
    ])
    expect(sessions.every((session) => session === 'pi-session')).toBe(true)
  })
}

test.each([
  ['opencode-go', 'openai-completions', 'chat'],
  ['opencode-go', 'openai-responses', 'responses'],
  ['opencode-go', 'anthropic-messages', 'messages'],
  ['opencode-go', 'google-generative-ai', 'generateContent'],
  ['fireworks', 'anthropic-messages', 'messages'],
] as const)(
  'Pi bills a reply of %s on %s by its own shape',
  async (provider, api, shape) => {
    const { reports } = captureBilling()
    await turn(provider, false, false, false, undefined, undefined, {
      api,
    })
    const billing = reports.filter((report) => report.kind === 'billing')
    expect(billing).toHaveLength(1)
    expect(billing[0]).toMatchObject({
      provider,
      outcome: 'completed',
    })
    expect(billing[0]?.usage).toEqual(serviceUsage[shape])
  },
)

test('Pi leaves a user key unbilled even when the routing accessor is installed', async () => {
  const { reports } = captureBilling()
  await turn('deepseek', true)
  expect(reports).toEqual([])
})

test('Pi routing selection serves the second vault key rather than roster first', async () => {
  captureBilling(false, async () => ({ account_id: 'account-2' }))
  await turn('deepseek', false, false, false, undefined, undefined, {
    second: true,
  })
})

test('Pi routing marks main asks but omits the step when cache retention is none', async () => {
  const { calls } = routing(async () => ({ account_id: 'account-1' }))
  for (const cacheRetention of ['short', 'none'] as const)
    await turn('deepseek', false, false, false, undefined, undefined, {
      cacheRetention,
    })
  expect(calls).toHaveLength(2)
  expect(calls[0]?.request).toHaveProperty('step', 'main')
  expect(calls[1]?.request).not.toHaveProperty('step')
})

test('Pi routing waits for capacity and re-asks for the same attempt', async () => {
  const { calls, timing } = capacityRouting('account-2')
  await turn('deepseek', false, false, false, undefined, undefined, {
    second: true,
  })
  expect(calls.map(({ request }) => request.request_id)).toEqual([
    expect.any(String),
    calls[0]?.request.request_id,
  ])
  expect(timing.askedAgainAtMs).toBeGreaterThanOrEqual(timing.resetsAtMs)
})

test('Pi routing abort stops the capacity wait without re-asking or sending', async () => {
  const controller = new AbortController()
  const { calls } = capacityRouting('account-1', () => controller.abort())
  await turn('deepseek', false, false, false, undefined, undefined, {
    signal: controller.signal,
  })
  expect(calls).toHaveLength(1)
})

test('Pi routing refusal and no answer stop before the transport', async () => {
  for (const [answer, refusal] of [
    [
      { refused: { code: 'account_selection_final' } },
      'Thalamus routing declined this request, so it was not sent.',
    ],
    [
      undefined,
      'Thalamus routing did not answer, so this API key request was not sent.',
    ],
  ] as const) {
    routing(async () => answer)
    await turn('deepseek', false, false, false, undefined, undefined, {
      refusal,
    })
  }
})

test.each([402, 429] as const)(
  'Pi reroutes HTTP %i with separately correlated and billed sends',
  async (status) => {
    const asks: { provider: string; step?: unknown; request_id?: unknown }[] =
      []
    const { reports } = captureBilling(
      false,
      async (request: (typeof asks)[number]) => {
        asks.push(request)
        return { account_id: `account-${asks.length}` }
      },
    )
    const epoch = Date.now()
    let now = epoch
    const clock = spyOn(Date, 'now').mockImplementation(() => now)
    onTestFinished(() => clock.mockRestore())
    await turn('deepseek', false, status, false, undefined, undefined, {
      onRead: () => {
        now += 10
      },
      onSend: () => {
        now += 100
      },
    })
    expect(asks.map(({ step }) => step)).toEqual(['main', 'main'])
    expect(asks.map(({ request_id }) => request_id)).toEqual([
      expect.any(String),
      expect.any(String),
    ])
    expect(asks[0]?.request_id).not.toBe(asks[1]?.request_id)
    expect(reports.filter((report) => report.kind !== 'billing')).toEqual([
      {
        account_id: 'account-1',
        credential_id: 'apikey:deepseek',
        request_id: asks[0]?.request_id,
        started_at_ms: epoch + 10,
        ...(status === 402
          ? { outcome: 'credential_refused', provider_code: 'http_402' }
          : { kind: 'transient_backoff', retry_at_ms: epoch + 110 + 120_000 }),
      },
      {
        ...servedReport(),
        account_id: 'account-2',
        credential_id: 'apikey:deepseek:second',
        request_id: asks[1]?.request_id,
        started_at_ms: epoch + 120,
      },
    ])
    const billing = reports.filter((report) => report.kind === 'billing')
    expect(
      billing.map((report) => [report.attempt, report.status, report.outcome]),
    ).toEqual([
      [1, status, 'failed'],
      [2, 200, 'completed'],
    ])
    expect(billing[0]?.attempt_id).not.toBe(billing[1]?.attempt_id)
  },
)

test('Pi followed same-origin redirect bills only the completed model call', async () => {
  const { reports } = captureBilling()
  await turn('deepseek', false, false, true)
  expect(reports).toHaveLength(2)
  expect(reports[0]).toEqual(servedReport())
  expect(reports[1]).toMatchObject({
    status: 200,
    outcome: 'completed',
    usage: expectedUsage,
  })
})

test('Pi without an accessor never looks up usage semantics for a served request', async () => {
  installRoutingAccessor()
  let parsed = 0
  await turn(
    'deepseek',
    false,
    false,
    false,
    () => {
      parsed++
    },
    () => {
      parsed = 0
    },
  )
  expect(parsed).toBe(0)
})
