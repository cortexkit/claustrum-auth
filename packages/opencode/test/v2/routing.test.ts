import { expect, mock, onTestFinished, test } from 'bun:test'
import {
  installOpenCode2Auth,
  placeholderSecret,
} from '@cortexkit/common-auth/opencode2'
import { SIGN_IN_REQUIRED_MESSAGE } from '@cortexkit/common-auth/routing-accessor'
import { setTestEnv } from '../../../core/test/env.ts'
import { harness, row, withProviderHarness } from '../../../core/test/fakes.ts'
import {
  fakeFirstRosterClock,
  gateFirstDiscovery,
} from '../../../core/test/first-roster-fixture.ts'
import {
  retiredBody,
  retiredChoice,
  retiredReport,
} from '../../../core/test/model-retired-fixture.ts'
import { installRoutingAccessor } from '../../../core/test/routing-accessor-fixture.ts'
import {
  balanceRefusal,
  billingAdmissionId,
  capacityRouting,
  emptyBalance,
  paidKeyChoice,
  routing,
} from '../../../core/test/routing-fixtures.ts'
import { fixtureEntries, supportedProviders } from '../../../core/test-entry.ts'
import {
  createVaultAdapter,
  type VaultAdapterOptions,
} from '../../src/v2/adapter.ts'
import { fakeHost, trigger } from './fakes.ts'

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

async function installedRouting(
  service: string,
  kind: 'primary' | 'title' = 'primary',
  routingWaitTimer?: VaultAdapterOptions['routingWaitTimer'],
  now?: () => number,
) {
  const { adapter } = await world(service, false, routingWaitTimer, now)
  return installRoutingAdapter(adapter, kind)
}

async function installRoutingAdapter(
  adapter: ReturnType<typeof createVaultAdapter>,
  kind: 'primary' | 'title' = 'primary',
) {
  const host = fakeHost([])
  const placeholder = `Bearer ${placeholderSecret(scope.providerID)}`
  const installation = await installOpenCode2Auth(host.ctx, adapter, {
    gateOnPlaceholder: {
      credential: (headers) =>
        headers.get('authorization') === placeholder
          ? placeholderSecret(scope.providerID)
          : undefined,
    },
  })
  onTestFinished(async () => {
    await installation.dispose()
    adapter.dispose()
    host.dispose()
  })
  const draft = {
    ...scope,
    kind,
    model: { id: scope.modelID, providerID: scope.providerID },
  }
  const sends: (string | null)[] = []
  return {
    sends,
    async send(signal?: AbortSignal) {
      const { request } = await trigger(host, 'http.request', {
        ...draft,
        request: new Request('https://fixture.invalid', {
          headers: { authorization: placeholder },
          signal,
        }),
      })
      sends.push(request.headers.get('authorization'))
      return async (response: Response) =>
        (await trigger(host, 'http.response', { ...draft, request, response }))
          .response
    },
    async retry(attempt: number, hostWouldRetry = true) {
      const { decision } = await trigger(host, 'retry', {
        ...draft,
        error: {
          type: 'provider.error',
          message: 'insufficient credits',
          status: 402,
        },
        attempt,
        decision: hostWouldRetry
          ? { retry: true, delay: 500 }
          : { retry: false },
      })
      return decision
    },
  }
}

test('routing OC2 continues an empty paid key with the admission from the real list', async () => {
  const rows = [row('a')]
  const earlier = await harness(rows, 'opencode2')
  rows.push(row('b'))
  const h = await earlier.reopen()
  const gate = await gateFirstDiscovery(h)
  const clock = fakeFirstRosterClock()
  const { calls, reports } = routing(async (call) => {
    if (call === 1) return undefined
    if (call === 2) return paidKeyChoice('account-a', 'a')
    return paidKeyChoice('account-b', 'b')
  }, true)
  const host = await installRoutingAdapter(
    createVaultAdapter({
      entry: { ...fixtureEntries[0], service: 'deepseek' },
      provider: 'fixture-a',
      consumer: async () => h.consumer,
      rateLimitMarks: new Map(),
    }),
  )
  const sending = host.send()
  try {
    await Promise.race([clock.scheduled, sending])
    expect(clock.pending()).toBe(1)
    expect(h.consumer.snapshot()?.saved).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.request).toMatchObject({
      account_continue_billing: true,
      candidates: {
        accounts: [{ account_id: 'account-a', credential_id: 'a' }],
      },
    })
    expect(h.reads).toEqual([])
    expect(host.sends).toEqual([])
    gate.release()
    const answer = await sending
    const refusal = await answer(emptyBalance())
    expect(refusal.status).toBe(402)
    expect(await refusal.text()).toContain('Insufficient Balance')
    expect(await host.retry(2, false)).toEqual({ retry: true, delay: 0 })
    const answerSecond = await host.send()
    expect(await (await answerSecond(new Response('served'))).text()).toBe(
      'served',
    )
    expect(h.reads).toEqual(['a', 'b'])
    expect(host.sends).toEqual(['Bearer secret-a-1', 'Bearer secret-b-1'])
    expect(calls).toHaveLength(3)
    const [saved, listed, continued] = calls.map(({ request }) => request)
    expect(listed?.request_id).not.toBe(saved?.request_id)
    expect(listed?.mode).toBeUndefined()
    expect(listed).toMatchObject({
      account_continue_billing: true,
      candidates: {
        accounts: [
          { account_id: 'account-a', credential_id: 'a' },
          { account_id: 'account-b', credential_id: 'b' },
        ],
      },
    })
    const bill = reports.find(
      (report) => report.kind === 'billing' && report.status === 402,
    )
    expect(bill).toMatchObject({
      billing_exhausted: true,
      attempt_id: expect.any(String),
    })
    expect(continued).toMatchObject({
      mode: 'continue',
      after: listed?.request_id,
      candidates: {
        accounts: [{ account_id: 'account-b', credential_id: 'b' }],
      },
      exhausted: {
        admission_id: billingAdmissionId,
        attempt_id: bill?.attempt_id,
        credential_id: 'a',
        provider_code: 'billing_exhausted',
      },
    })
  } finally {
    gate.release()
    await sending.catch(() => {})
  }
})

test.each([
  'selected',
  'two empty keys',
  'undefined',
  'refused',
  'hold',
  'unmarked',
  'bare 402',
  'openrouter',
  'title',
  'legacy',
  'wait cap',
] as const)('routing OC2 billing continuation: %s', async (scenario) => {
  let now = backoffNow
  const clock = routingClock()
  const service = scenario === 'openrouter' ? 'openrouter' : 'deepseek'
  const capable = scenario !== 'legacy'
  const proved = scenario !== 'bare 402' && scenario !== 'openrouter'
  const success = scenario === 'legacy' || scenario === 'selected'
  const chain = scenario === 'two empty keys'
  const host = await installedRouting(
    service,
    scenario === 'title' ? 'title' : 'primary',
    clock.schedule,
    () => now,
  )
  const { calls, reports } = routing(async (call) => {
    if (call === 1)
      return scenario === 'unmarked'
        ? { account_id: 'a' }
        : paidKeyChoice('a', 'a')
    if (scenario === 'undefined' || call === 3) return undefined
    if (scenario === 'refused')
      return { refused: { code: 'account_selection_final' } }
    if (scenario === 'wait cap') {
      clock.advance(10 * 60 * 1000)
      return {
        refused: {
          code: 'concurrency_full',
          resets_at_ms: Date.now() + 60_000,
        },
      }
    }
    const selection = paidKeyChoice('b', 'b')
    return scenario === 'hold'
      ? { ...selection, hold: { retry_after_ms: 100 } }
      : selection
  }, capable)
  const answer = await host.send()
  now += 10
  const firstRefusal = balanceRefusal(scenario, 'first provider refusal')
  const firstBody = await firstRefusal.clone().text()
  expect(await (await answer(firstRefusal)).text()).toBe(firstBody)
  const decision = await host.retry(2, !success)
  if (success || chain) {
    expect(decision).toEqual({ retry: true, delay: 0 })
    const answerSecond = await host.send()
    now += 10
    if (chain) {
      expect(
        await (
          await answerSecond(emptyBalance('second provider refusal'))
        ).text(),
      ).toBe(firstBody)
      expect(await host.retry(3)).toEqual({ retry: false })
    } else await (await answerSecond(Response.json({ reply: 'served' }))).text()
  } else expect(decision).toEqual({ retry: false })
  expect(host.sends).toEqual(
    success || chain
      ? ['Bearer secret-a-1', 'Bearer secret-b-1']
      : ['Bearer secret-a-1'],
  )
  const first = calls[0]?.request
  const second = calls[1]?.request
  const bills = reports.filter((report) => report.kind === 'billing')
  expect(bills.map((bill) => [bill.status, bill.billing_exhausted])).toEqual([
    [402, capable && proved ? true : undefined],
    ...(success ? [[200, undefined]] : chain ? [[402, true]] : []),
  ])
  expect(new Set(bills.map((bill) => bill.attempt_id)).size).toBe(bills.length)
  expect(first?.account_continue_billing).toBe(
    capable && scenario !== 'title' ? true : undefined,
  )
  if (
    ['unmarked', 'bare 402', 'openrouter', 'title', 'legacy'].includes(scenario)
  ) {
    expect(calls).toHaveLength(capable ? 1 : 2)
    expect(second?.mode).toBeUndefined()
    expect(
      reports.filter((report) => report.outcome === 'credential_refused'),
    ).toHaveLength(proved ? 1 : 0)
  } else {
    expect(calls).toHaveLength(chain ? 3 : 2)
    expect(second).toEqual({
      provider: 'fixture-a',
      modelId: 'model',
      mode: 'continue',
      step: 'main',
      refusals: true,
      waits_for_capacity: true,
      account_continue_billing: true,
      request_id: expect.any(String),
      after: first?.request_id,
      candidates: {
        view_digest: expect.any(String),
        accounts: [{ account_id: 'b', credential_id: 'b' }],
      },
      exhausted: {
        limit_window: 'billing_exhausted',
        admission_id: billingAdmissionId,
        attempt_id: bills[0]?.attempt_id,
        account: 'a',
        credential_id: 'a',
        status: 402,
        provider_code: 'billing_exhausted',
        started_at_ms: backoffNow,
        observed_at_ms: backoffNow + 10,
        uncharged: true,
        before_output: true,
      },
    })
    expect(second?.request_id).not.toBe(first?.request_id)
    if (chain)
      expect(calls[2]?.request).toMatchObject({
        mode: 'continue',
        after: second?.request_id,
        candidates: { accounts: [] },
        exhausted: {
          account: 'b',
          admission_id: billingAdmissionId,
          attempt_id: bills[1]?.attempt_id,
        },
      })
    expect(
      reports.filter((report) => report.outcome === 'credential_refused'),
    ).toEqual([])
  }
  expect(reports.filter((report) => report.outcome === 'served')).toEqual(
    success
      ? [
          {
            outcome: 'served',
            headers: {},
            account_id: 'b',
            credential_id: 'b',
            request_id: second?.request_id,
            started_at_ms: backoffNow + 10,
          },
        ]
      : [],
  )
})

test('routing OC2 billing continuation proof cannot outlive an interrupted request', async () => {
  const { calls } = routing(async () => paidKeyChoice('a', 'a'), true)
  const host = await installedRouting('deepseek')
  const controller = new AbortController()
  await (
    await (
      await host.send(controller.signal)
    )(emptyBalance('interrupted'))
  ).text()
  controller.abort()
  expect(await host.retry(2)).toEqual({ retry: false })
  await (
    await (
      await host.send()
    )(Response.json({ reply: 'new request' }))
  ).text()
  expect(host.sends).toEqual(['Bearer secret-a-1', 'Bearer secret-a-1'])
  expect(calls.map(({ request }) => request.mode)).toEqual([
    undefined,
    undefined,
  ])
  expect(calls[1]?.request.request_id).not.toBe(calls[0]?.request.request_id)
})

test('routing OC2 keeps a pending paid choice while other sessions choose', async () => {
  const { adapter, send } = await world('deepseek')
  const { calls } = routing(
    async (_call, request) =>
      request.mode === 'continue'
        ? paidKeyChoice('b', 'b')
        : paidKeyChoice('a', 'a'),
    true,
  )
  const first = await send()
  const response = emptyBalance('first refusal')
  const limit = await adapter.limitFromResponse?.({
    status: response.status,
    headers: response.headers,
    body: () => response.clone().text(),
    attempt: first.attempt,
  })
  if (!limit) throw new Error('expected a balance limit')
  await (await first.respond(response)).text()
  const accountId = await adapter.chooseAccount({
    ...scope,
    phase: 'retry',
    rerouteFrom: { accountId: first.attempt.accountId, limit },
  })
  if (typeof accountId !== 'string') throw new Error('expected a paid choice')
  await Promise.all(
    Array.from({ length: 256 }, (_, index) =>
      adapter.chooseAccount({
        ...scope,
        phase: 'request',
        sessionID: `other-${index}`,
      }),
    ),
  )
  const second = await adapter.accountHeaders({ ...scope, accountId })
  if (!second.attempt || typeof second.attempt !== 'object')
    throw new Error('expected a vault attempt')
  expect(second.attempt.routed).toMatchObject({
    credentialId: 'b',
    requestId: calls[1]?.request.request_id,
    admissionId: billingAdmissionId,
  })
  adapter.dispose()
})

test.each(['unreadable', 'aborted'] as const)(
  'routing OC2 bills an %s 402 body once without proof',
  async (scenario) => {
    const { calls, reports } = routing(
      async () => paidKeyChoice('a', 'a'),
      true,
    )
    const { adapter, send } = await world('openrouter')
    const { attempt } = await send()
    const controller = new AbortController()
    if (scenario === 'aborted') controller.abort()
    const body = mock(async () => {
      throw new Error('body lost')
    })
    const input = {
      status: 402,
      headers: new Headers(),
      body,
      attempt,
      signal: controller.signal,
    }
    expect(await adapter.limitFromResponse?.(input)).toBeUndefined()
    expect(await adapter.limitFromResponse?.(input)).toBeUndefined()
    if (scenario === 'aborted') expect(body).not.toHaveBeenCalled()
    expect(calls).toHaveLength(1)
    expect(reports).toEqual([
      expect.objectContaining({
        kind: 'billing',
        status: 402,
        outcome: 'failed',
      }),
    ])
    expect(reports[0]).not.toHaveProperty('billing_exhausted')
  },
)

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
