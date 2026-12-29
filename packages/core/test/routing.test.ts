import { expect, test } from 'bun:test'
import { BillingAttempt } from '../src/billing.ts'
import {
  createFetch,
  fixtureEntries,
  type ProviderEntry,
  supportedProviders,
} from '../test-entry.ts'
import {
  bearer,
  harness,
  placeholder,
  row,
  withProviderHarness,
} from './fakes.ts'
import {
  fakeFirstRosterClock,
  gateFirstDiscovery,
} from './first-roster-fixture.ts'
import {
  retiredBody,
  retiredChoice,
  retiredReport,
} from './model-retired-fixture.ts'
import { testTiming, withTestTiming } from './phase-timing.ts'
import { platformModels } from './platform-wire.ts'
import { installRoutingAccessor } from './routing-accessor-fixture.ts'
import {
  balanceRefusal,
  billingAdmissionId,
  emptyBalance,
  paidKeyChoice,
  routing,
} from './routing-fixtures.ts'

for (const outcome of [
  'new-account',
  'same-accounts',
  'explicit-refusal',
] as const) {
  test(`routing with saved candidates only asks again for a changed real list (${outcome})`, async () => {
    const rows = [row('a')]
    const earlier = await harness(rows)
    if (outcome === 'new-account') rows.push(row('b'))
    const h = await earlier.reopen()
    const gate = await gateFirstDiscovery(h)
    const clock = fakeFirstRosterClock()
    const { calls } = routing(async () =>
      outcome === 'explicit-refusal'
        ? {
            refused: {
              code: 'account_selection_refused',
              routing_code: 'auth_required',
            },
          }
        : { account_id: 'account-b' },
    )
    const sends: (string | null)[] = []
    const fetch = createFetch({
      entry: fixtureEntries[0],
      placeholder,
      consumer: h.consumer,
      routing: {
        sessionId: 'session',
        modelId: 'model',
        provider: 'fixture-a',
      },
      fetch: async (input) => {
        sends.push(new Request(input).headers.get('authorization'))
        return new Response('ok')
      },
    })
    const result = fetch('https://fixture.invalid', { headers: bearer }).then(
      async (reply) => ({ body: await reply.text() }),
      (error: unknown) => ({ error }),
    )
    try {
      await Promise.race([clock.scheduled, result])
      expect(calls).toHaveLength(1)
      expect(calls[0]?.request.candidates).toMatchObject({
        accounts: [{ account_id: 'account-a', credential_id: 'a' }],
      })
      expect(h.reads).toEqual([])
      expect(sends).toEqual([])
      if (outcome === 'explicit-refusal') {
        expect(await result).toMatchObject({
          error: { code: 'routing-no-key' },
        })
      } else {
        expect(clock.pending()).toBe(1)
        gate.release()
        expect(await result).toMatchObject(
          outcome === 'new-account'
            ? { body: 'ok' }
            : { error: { code: 'routing-no-answer' } },
        )
      }
      if (outcome === 'new-account') {
        expect(calls).toHaveLength(2)
        expect(calls[1]?.request.request_id).not.toBe(
          calls[0]?.request.request_id,
        )
        expect(calls[1]?.request.candidates).toMatchObject({
          accounts: [
            { account_id: 'account-a', credential_id: 'a' },
            { account_id: 'account-b', credential_id: 'b' },
          ],
        })
        expect(h.reads).toEqual(['b'])
        expect(sends).toEqual(['Bearer secret-b-1'])
      } else {
        expect(calls).toHaveLength(1)
        expect(h.reads).toEqual([])
        expect(sends).toEqual([])
      }
    } finally {
      gate.release()
      await result
    }
  })
}

const backoffNow = Date.UTC(2026, 0, 1)

test('core continues an empty paid key with the admission from the real list', async () => {
  const rows = [row('a')]
  const earlier = await harness(rows)
  rows.push(row('b'))
  const h = await earlier.reopen()
  const gate = await gateFirstDiscovery(h)
  const clock = fakeFirstRosterClock()
  const { calls, reports } = routing(async (call) => {
    if (call === 1) return undefined
    if (call === 2) return paidKeyChoice('account-a', 'a')
    return paidKeyChoice('account-b', 'b')
  }, true)
  const entry = { ...fixtureEntries[0], service: 'deepseek' }
  const sends: (string | null)[] = []
  const serve = createFetch({
    entry,
    placeholder,
    consumer: h.consumer,
    routing: {
      sessionId: 'session',
      provider: 'deepseek',
      modelId: 'model',
      step: 'main',
    },
    billing: (receipt) =>
      new BillingAttempt(
        entry,
        'deepseek',
        'session',
        'primary',
        'model',
        receipt,
      ),
    fetch: async (input) => {
      sends.push(new Request(input).headers.get('authorization'))
      return sends.length === 1 ? emptyBalance() : new Response('served')
    },
  })
  const outcome = serve('https://fixture.invalid', { headers: bearer }).then(
    async (response) => ({
      status: response.status,
      text: await response.text(),
    }),
  )
  try {
    await Promise.race([clock.scheduled, outcome])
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
    expect(sends).toEqual([])
    gate.release()
    expect(await outcome).toEqual({ status: 200, text: 'served' })
    expect(h.reads).toEqual(['a', 'b'])
    expect(sends).toEqual(['Bearer secret-a-1', 'Bearer secret-b-1'])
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
    await outcome.catch(() => {})
  }
})

test.each([
  'selected',
  'capacity recheck',
  'two empty keys',
  'undefined',
  'refused',
  'hold',
  'unmarked',
  'no bill',
  'bare 402',
  'openrouter',
  'title',
  'legacy',
] as const)('core billing continuation: %s', async (scenario) => {
  const service = scenario === 'openrouter' ? 'openrouter' : 'deepseek'
  const capable = scenario !== 'legacy'
  const proved = scenario !== 'bare 402' && scenario !== 'openrouter'
  const capacityRecheck = scenario === 'capacity recheck'
  const success =
    capacityRecheck || scenario === 'selected' || scenario === 'legacy'
  const canTrySecond = success || scenario === 'two empty keys'
  const h = await harness([
    row('a', { accountId: undefined }),
    row('b', { accountId: undefined }),
  ])
  const { calls, reports } = routing(async (call) => {
    if (call === 1)
      return scenario === 'unmarked'
        ? { account_id: 'a' }
        : paidKeyChoice('a', 'a')
    if (scenario === 'undefined' || (call === 3 && !capacityRecheck))
      return undefined
    if (capacityRecheck && call === 2)
      return {
        refused: { code: 'concurrency_full', resets_at_ms: Date.now() + 10 },
      }
    if (scenario === 'refused')
      return { refused: { code: 'account_selection_final' } }
    const selection = paidKeyChoice('b', 'b')
    return scenario === 'hold'
      ? { ...selection, hold: { retry_after_ms: 100 } }
      : selection
  }, capable)
  let now = backoffNow
  const sends: (string | null)[] = []
  const refusal = balanceRefusal(scenario, 'first provider refusal')
  const firstBody = await refusal.clone().text()
  const entry = { ...fixtureEntries[0], service }
  const serve = createFetch({
    entry,
    placeholder,
    consumer: h.consumer,
    now: () => now,
    routing: {
      sessionId: 'session',
      provider: service,
      modelId: 'model',
      step: scenario === 'title' ? undefined : 'main',
    },
    billing:
      scenario === 'no bill'
        ? undefined
        : (receipt) =>
            new BillingAttempt(
              entry,
              service,
              'session',
              'primary',
              'model',
              receipt,
            ),
    fetch: async (input) => {
      sends.push(new Request(input).headers.get('authorization'))
      now += 10
      return sends.length === 1
        ? refusal
        : scenario === 'two empty keys'
          ? emptyBalance('second provider refusal')
          : Response.json({ reply: 'served' })
    },
  })
  const response = await serve('https://fixture.invalid', { headers: bearer })
  expect(response.status).toBe(success ? 200 : 402)
  expect(await response.text()).toBe(success ? '{"reply":"served"}' : firstBody)
  expect(sends).toEqual(
    canTrySecond
      ? ['Bearer secret-a-1', 'Bearer secret-b-1']
      : ['Bearer secret-a-1'],
  )
  const questions = calls.map(({ request }) => request)
  const ids = questions.map((question) => question.request_id)
  const bills = reports.filter((report) => report.kind === 'billing')
  const terminal = [
    'unmarked',
    'no bill',
    'title',
    'bare 402',
    'openrouter',
    'legacy',
  ].includes(scenario)
  expect(bills.map((bill) => [bill.status, bill.billing_exhausted])).toEqual(
    scenario === 'no bill'
      ? []
      : [
          [402, capable && proved ? true : undefined],
          ...(canTrySecond ? [success ? [200, undefined] : [402, true]] : []),
        ],
  )
  expect(new Set(bills.map((bill) => bill.attempt_id)).size).toBe(bills.length)
  expect(questions[0]?.account_continue_billing).toBe(
    capable && scenario !== 'title' ? true : undefined,
  )
  if (terminal) {
    expect(questions).toHaveLength(scenario === 'legacy' ? 2 : 1)
    expect(questions[1]?.mode).toBeUndefined()
    expect(
      reports.filter((report) => report.outcome === 'credential_refused'),
    ).toEqual(
      // A capable runner hears of a refusal only with proof, and without a
      // bill the body isn't read for one.
      capable && (!proved || scenario === 'no bill')
        ? []
        : [
            {
              account_id: 'a',
              credential_id: 'a',
              outcome: 'credential_refused',
              provider_code: capable ? 'billing_exhausted' : 'http_402',
              request_id: ids[0],
              started_at_ms: backoffNow,
            },
          ],
    )
  } else {
    const twoEmpty = scenario === 'two empty keys'
    expect(questions).toHaveLength(twoEmpty || capacityRecheck ? 3 : 2)
    for (const [index, account] of (twoEmpty ? ['a', 'b'] : ['a']).entries()) {
      expect(questions[index + 1]).toEqual({
        provider: service,
        modelId: 'model',
        mode: 'continue',
        request_id: expect.any(String),
        after: ids[index],
        exhausted: {
          limit_window: 'billing_exhausted',
          admission_id: billingAdmissionId,
          attempt_id: bills[index]?.attempt_id,
          account,
          credential_id: account,
          status: 402,
          provider_code: 'billing_exhausted',
          started_at_ms: backoffNow + index * 10,
          observed_at_ms: backoffNow + (index + 1) * 10,
          uncharged: true,
          before_output: true,
        },
        step: 'main',
        refusals: true,
        account_continue_billing: true,
        waits_for_capacity: true,
        candidates: {
          view_digest: expect.any(String),
          accounts:
            index === 0 ? [{ account_id: 'b', credential_id: 'b' }] : [],
        },
      })
    }
    if (capacityRecheck)
      expect(questions[2]).toEqual({
        ...questions[1],
        request_id: expect.any(String),
      })
    expect(new Set(ids).size).toBe(questions.length)
    expect(
      reports.filter((report) => report.outcome === 'credential_refused'),
    ).toEqual([])
  }
  expect(reports.filter((report) => report.outcome === 'served')).toEqual(
    success
      ? [
          {
            account_id: 'b',
            credential_id: 'b',
            outcome: 'served',
            headers: {},
            request_id: ids.at(-1),
            started_at_ms: backoffNow + 10,
          },
        ]
      : [],
  )
})

test.each(['read error', 'cancelled'] as const)(
  'core billing continuation bills a 402 once if its body is %s',
  async (scenario) => {
    const h = await harness([row('a', { accountId: undefined })])
    const { calls, reports } = routing(
      async () => paidKeyChoice('a', 'a'),
      true,
    )
    const controller = new AbortController()
    const broken = new Error('402 body was lost')
    const entry = { ...fixtureEntries[0], service: 'openrouter' }
    const serve = createFetch({
      entry,
      placeholder,
      consumer: h.consumer,
      routing: {
        sessionId: 'session',
        provider: 'openrouter',
        modelId: 'model',
        step: 'main',
      },
      billing: (receipt) =>
        new BillingAttempt(
          entry,
          'openrouter',
          'session',
          'primary',
          'model',
          receipt,
        ),
      fetch: async () =>
        new Response(
          new ReadableStream(
            {
              pull(stream) {
                if (scenario === 'cancelled') {
                  controller.abort(broken)
                  stream.close()
                } else stream.error(broken)
              },
            },
            { highWaterMark: 0 },
          ),
          { status: 402 },
        ),
    })
    const read = serve('https://fixture.invalid', {
      headers: bearer,
      signal: controller.signal,
    }).then((response) => response.text())
    await expect(read).rejects.toThrow(broken.message)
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

const retirementCases: {
  name: string
  host?: 'pi' | 'opencode1'
  admission?: boolean
  body?: string
  status?: number
  provider?: string
  reported?: boolean
}[] = [
  { name: 'Pi admitted 410', host: 'pi', reported: true },
  { name: 'OpenCode 1 admitted 410', host: 'opencode1', reported: true },
  { name: 'no admission id', admission: false },
  { name: 'another error type', body: '{"error":{"type":"OtherError"}}' },
  {
    name: 'code instead of type',
    body: '{"error":{"code":"ModelDeprecated"}}',
  },
  { name: 'invalid JSON', body: `${retiredBody} trailing text` },
  { name: 'oversized JSON', body: `${retiredBody}${' '.repeat(64 * 1024)}` },
  { name: '404', status: 404 },
  { name: 'another provider', provider: 'deepseek' },
]

test.each(retirementCases)(
  'routing model retirement: $name',
  async (scenario) => {
    const {
      provider = 'opencode-go',
      host = 'pi',
      status = 410,
      body = retiredBody,
      admission = true,
      reported = false,
    } = scenario
    const entry = supportedProviders.find((item) => item.service === provider)
    if (!entry) throw new Error(`missing ${provider} provider`)
    await withProviderHarness(
      [
        row('other', { providerIds: [provider] }),
        row('c', { accountId: 'a', providerIds: [provider] }),
      ],
      host,
      entry,
      async (h) => {
        const { calls, reports } = routing(async () =>
          admission
            ? retiredChoice
            : {
                account_id: retiredChoice.account_id,
                credential_id: retiredChoice.credential_id,
                admissionId: retiredChoice.admission_id,
              },
        )
        const serve = createFetch({
          entry,
          placeholder,
          consumer: h.consumer,
          host,
          routing: {
            sessionId: 'session',
            provider,
            modelId: retiredReport.model,
          },
          fetch: async (input) => {
            expect(new Request(input).headers.get('authorization')).toBe(
              `Bearer ${h.secretOf('c')}`,
            )
            return new Response(body, { status })
          },
        })
        const response = await serve(`${entry.origins[0]}/chat/completions`, {
          headers: bearer,
        })
        expect(response.status).toBe(status)
        expect(await response.text()).toBe(body)
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(reports).toEqual(reported ? [retiredReport] : [])
        expect(calls.map(({ request }) => request.provider)).toEqual([provider])
      },
    )
  },
)

for (const host of ['opencode1', 'pi'] as const) {
  test(`routing ${host}: OAuth-only subscriptions serve without asking routing`, async () => {
    const h = await harness(
      [
        row('oauth', {
          credentialType: 'oauth',
          authMethod: 'oauth',
          refreshAdapter: 'fixture-a',
        }),
      ],
      host,
    )
    const { calls } = routing(async () => {
      throw new Error('OAuth must not ask')
    })
    const serve = createFetch({
      entry: fixtureEntries[0],
      placeholder,
      consumer: h.consumer,
      host,
      fetch: async () => new Response('subscription'),
    })
    expect(
      await (
        await serve('https://fixture.invalid', { headers: bearer })
      ).text(),
    ).toBe('subscription')
    expect(h.reads).toEqual(['oauth'])
    expect(calls).toEqual([])
  })

  test(`routing ${host}: mixed pools ask only when the usual next row is an API key`, async () => {
    const h = await harness(
      [
        row('oauth', {
          credentialType: 'oauth',
          authMethod: 'oauth',
          refreshAdapter: 'fixture-a',
        }),
        row('apikey'),
      ],
      host,
    )
    const sent: string[] = []
    const { calls } = routing(async () => ({ account_id: 'account-apikey' }))
    const order = ['oauth', 'apikey'].map(
      (id) =>
        h.consumer.snapshot()?.rows.find((row) => row.credentialId === id)
          ?.routeId as string,
    )
    await h.consumer.reorder(order)
    const serve = createFetch({
      entry: fixtureEntries[0],
      placeholder,
      consumer: h.consumer,
      host,
      routing: {
        sessionId: 'session',
        provider: 'fixture-a',
        modelId: 'model',
      },
      fetch: async (input) => {
        sent.push(new Request(input).headers.get('authorization') ?? '')
        return sent.length === 1
          ? new Response('limited', { status: 429 })
          : new Response('paid')
      },
    })
    expect(
      await (
        await serve('https://fixture.invalid', { headers: bearer })
      ).text(),
    ).toBe('paid')
    expect(sent).toEqual(['Bearer secret-oauth-1', 'Bearer secret-apikey-1'])
    expect(calls).toHaveLength(1)
  })
}

test('routing asks name google-platform as the fleet provider google with the plain model id', async () => {
  const google = supportedProviders.find(
    (entry) => entry.service === 'google-platform',
  ) as ProviderEntry
  await withProviderHarness(
    [row('apikey:google', { providerIds: ['google'] })],
    'pi',
    google,
    async (h) => {
      const { calls } = routing(async () => ({
        account_id: 'account-apikey:google',
      }))
      const sent: string[] = []
      const serve = createFetch({
        entry: google,
        placeholder,
        consumer: h.consumer,
        host: 'pi',
        routing: {
          sessionId: 'session',
          provider: 'google-platform',
          modelId: 'gemini-2.5-pro',
        },
        fetch: async (input) => {
          sent.push(new Request(input).headers.get('x-goog-api-key') ?? '')
          return new Response('ok')
        },
      })
      await serve(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent',
        { headers: { 'x-goog-api-key': placeholder } },
      )
      expect(sent).toEqual([h.secretOf('apikey:google')])
      expect(calls).toHaveLength(1)
      expect(calls[0]?.request).toMatchObject({ provider: 'google' })
      expect(Object.values(calls[0]?.request ?? {})).toContain('gemini-2.5-pro')
      expect(JSON.stringify(calls[0]?.request)).not.toContain('google-platform')
    },
  )
})

test.each(platformModels)(
  'routing asks name $provider without mapping it to sign-in',
  async ({ provider, source, model }) => {
    const entry = supportedProviders.find(
      (item) => item.service === provider,
    ) as ProviderEntry
    const credentialId = `any-id:${provider}`
    await withProviderHarness(
      [row(credentialId, { providerIds: [provider] })],
      'pi',
      entry,
      async (h) => {
        const { calls } = routing(async () => ({
          account_id: `account-${credentialId}`,
        }))
        const serve = createFetch({
          entry,
          placeholder,
          consumer: h.consumer,
          host: 'pi',
          routing: { sessionId: 'session', provider, modelId: model },
          fetch: async () => new Response('ok'),
        })
        await serve(
          `${entry.origins[0]}/v1/${source === 'openai' ? 'responses' : 'messages'}`,
          {
            headers:
              source === 'openai' ? bearer : { 'x-api-key': placeholder },
          },
        )
        expect(calls).toHaveLength(1)
        expect(calls[0]?.request).toMatchObject({ provider })
        expect(Object.values(calls[0]?.request ?? {})).toContain(model)
        expect(h.reads).toEqual([credentialId])
      },
    )
  },
)

test('routing no-answer stop never sends the plugin first key', async () => {
  const h = await harness()
  routing(async () => undefined)
  let sends = 0
  const serve = createFetch({
    entry: fixtureEntries[0],
    placeholder,
    consumer: h.consumer,
    routing: { sessionId: 'session', provider: 'fixture-a', modelId: 'model' },
    fetch: async () => {
      sends++
      return new Response('not admitted')
    },
  })
  await expect(
    serve('https://fixture.invalid', { headers: bearer }),
  ).rejects.toMatchObject({ code: 'routing-no-answer' })
  expect(sends).toBe(0)
  expect(h.reads).toEqual([])
})

test('routing candidates exclude user-disabled rows OAuth and other providers', async () => {
  const h = await harness([
    row('a'),
    row('b'),
    row('oauth', {
      credentialType: 'oauth',
      authMethod: 'oauth',
      refreshAdapter: 'fixture-a',
    }),
    row('other', { providerIds: ['fixture-b'] }),
  ])
  const a = h.consumer.snapshot()?.rows.find((row) => row.credentialId === 'a')
  if (!a) throw new Error('missing row')
  await h.consumer.decline(a.routeId)
  let sends = 0
  const serve = createFetch({
    entry: fixtureEntries[0],
    placeholder,
    consumer: h.consumer,
    routing: { sessionId: 'session', provider: 'fixture-a', modelId: 'model' },
    fetch: async () => {
      sends++
      return new Response('ok')
    },
  })
  for (const id of ['a', 'oauth', 'other']) {
    routing(async () => ({ account_id: `account-${id}` }))
    await expect(
      serve('https://fixture.invalid', { headers: bearer }),
    ).rejects.toMatchObject({ code: 'routing-no-answer' })
  }
  expect(sends).toBe(0)
})

test('routing keeps one admitted key across same-origin redirect hops', async () => {
  const h = await harness()
  const sent: Request[] = []
  const { calls } = routing(async (call) =>
    call === 1
      ? { account_id: 'account-a' }
      : { refused: { code: 'account_selection_final' } },
  )
  const serve = createFetch({
    entry: fixtureEntries[0],
    placeholder,
    consumer: h.consumer,
    routing: { sessionId: 'session', provider: 'fixture-a', modelId: 'model' },
    fetch: async (input) => {
      sent.push(new Request(input))
      return sent.length === 1
        ? new Response(null, { status: 307, headers: { location: '/next' } })
        : new Response('done')
    },
  })
  expect(
    await (await serve('https://fixture.invalid', { headers: bearer })).text(),
  ).toBe('done')
  expect(sent.map((request) => request.url)).toEqual([
    'https://fixture.invalid/',
    'https://fixture.invalid/next',
  ])
  expect(sent.map((request) => request.headers.get('authorization'))).toEqual([
    'Bearer secret-a-1',
    'Bearer secret-a-1',
  ])
  expect(calls).toHaveLength(1)
})

for (const host of ['opencode1', 'pi'] as const) {
  test(`routing ${host}: 401 rotation retries the same credential without asking again`, async () => {
    const h = await harness([row('a'), row('b')], host)
    const { calls } = routing(async () => ({ account_id: 'account-b' }))
    const sent: string[] = []
    const serve = createFetch({
      entry: fixtureEntries[0],
      placeholder,
      consumer: h.consumer,
      host,
      routing: {
        sessionId: 'session',
        provider: 'fixture-a',
        modelId: 'model',
      },
      fetch: async (input) => {
        sent.push(new Request(input).headers.get('authorization') ?? '')
        if (sent.length === 1) {
          h.setVersion(2)
          return new Response('old key', { status: 401 })
        }
        return new Response('done')
      },
    })
    expect(
      await (
        await serve('https://fixture.invalid', { headers: bearer })
      ).text(),
    ).toBe('done')
    expect(sent).toEqual(['Bearer secret-b-1', 'Bearer secret-b-2'])
    expect(h.reads).toEqual(['b', 'b'])
    expect(h.reports).toEqual([])
    expect(calls).toHaveLength(1)
  })

  test(`routing ${host}: selection overrides roster and local marks; no accessor keeps today's choice`, async () => {
    const h = await harness(
      [row('a', { accountId: undefined }), row('b', { accountId: undefined })],
      host,
    )
    const sent: string[] = []
    const marks = new Map<string, number>()
    const serve = createFetch({
      entry: fixtureEntries[0],
      placeholder,
      consumer: h.consumer,
      host,
      routing: {
        sessionId: 'session',
        provider: 'fixture-a',
        modelId: 'model',
      },
      rateLimitMarks: marks,
      fetch: async (input) => {
        sent.push(new Request(input).headers.get('authorization') ?? '')
        return new Response('ok')
      },
    })
    installRoutingAccessor()
    await serve('https://fixture.invalid', { headers: bearer })
    expect(sent).toEqual(['Bearer secret-a-1'])
    for (const r of h.consumer.routingRows())
      marks.set(r.id, Date.now() + 60000)
    const { calls } = routing(async () => ({
      account_id: 'b',
      credential_id: 'b',
    }))
    await serve('https://fixture.invalid', { headers: bearer })
    expect(sent).toEqual(['Bearer secret-a-1', 'Bearer secret-b-1'])
    expect(calls).toEqual([
      {
        session: 'session',
        request: {
          provider: 'fixture-a',
          modelId: 'model',
          refusals: true,
          waits_for_capacity: true,
          request_id: expect.any(String),
          candidates: {
            accounts: [
              { account_id: 'a', credential_id: 'a' },
              { account_id: 'b', credential_id: 'b' },
            ],
            view_digest: expect.stringMatching(/^[0-9a-f]{64}$/),
          },
        },
        options: { deadlineMs: 1500, signal: expect.any(AbortSignal) },
      },
    ])
  })

  test(`routing ${host}: refusal and no answer send nothing`, async () => {
    const h = await harness(undefined, host)
    let sends = 0
    const serve = createFetch({
      entry: fixtureEntries[0],
      placeholder,
      consumer: h.consumer,
      host,
      routing: {
        sessionId: 'session',
        provider: 'fixture-a',
        modelId: 'model',
      },
      fetch: async () => {
        sends++
        return new Response('ok')
      },
    })
    for (const [answer, code] of [
      [
        {
          refused: {
            code: 'account_selection_refused',
            routing_code: 'private-label',
          },
        },
        'routing-declined',
      ],
      [
        {
          refused: {
            code: 'account_selection_refused',
            routing_code: 'auth_required',
          },
        },
        'routing-no-key',
      ],
      [
        {
          refused: { code: 'account_limit_exhausted', limit_window: 'credit' },
        },
        'routing-no-balance',
      ],
      ...['five_hour', 'seven_day_model', 'unknown', undefined].map(
        (limit_window) =>
          [
            { refused: { code: 'account_limit_exhausted', limit_window } },
            'routing-declined',
          ] as const,
      ),
      [undefined, 'routing-no-answer'],
    ] as const) {
      routing(async () => answer)
      await expect(
        serve('https://fixture.invalid', { headers: bearer }),
      ).rejects.toMatchObject({ code })
    }
    expect(sends).toBe(0)
    expect(h.reads).toEqual([])
  })

  test(`routing ${host}: a used-up balance among the remaining keys isn't said of all`, async () => {
    const h = await harness([row('a'), row('b')], host)
    const { calls } = routing(async (call) =>
      call === 1
        ? { account_id: 'account-a' }
        : {
            refused: {
              code: 'account_limit_exhausted',
              limit_window: 'credit',
            },
          },
    )
    const serve = createFetch({
      entry: fixtureEntries[0],
      placeholder,
      consumer: h.consumer,
      host,
      routing: {
        sessionId: 'session',
        provider: 'fixture-a',
        modelId: 'model',
      },
      fetch: async () => new Response('limited', { status: 429 }),
    })
    await expect(
      serve('https://fixture.invalid', { headers: bearer }),
    ).rejects.toMatchObject({ code: 'routing-declined' })
    expect(calls).toHaveLength(2)
  })

  test(`routing ${host}: retries ask again and exclude every tried key`, async () => {
    const h = await harness([row('a'), row('b'), row('c')], host)
    const serve = createFetch({
      entry: fixtureEntries[0],
      placeholder,
      consumer: h.consumer,
      host,
      routing: {
        sessionId: 'session',
        provider: 'fixture-a',
        modelId: 'model',
      },
      fetch: async () => new Response('limited', { status: 429 }),
    })
    const { calls } = routing(async (call) => ({
      account_id: call === 2 ? 'account-b' : 'account-a',
    }))
    await expect(
      serve('https://fixture.invalid', { headers: bearer }),
    ).rejects.toMatchObject({ code: 'routing-no-answer' })
    const ids = calls.map(({ request }) => request.request_id)
    expect(ids).toEqual([
      expect.any(String),
      expect.any(String),
      expect.any(String),
    ])
    expect(new Set(ids).size).toBe(3)
    expect(h.reads).toEqual(['a', 'b'])
  })
}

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
  [
    'invalid retry-after-ms',
    { 'retry-after-ms': '-1', 'retry-after': '8' },
    8000,
  ],
  ['no retry header', {}, 5000],
  ['unusable retry header', { 'retry-after': 'not a date' }, 5000],
] satisfies [string, Record<string, string>, number][])(
  'routing pi reports a routed 429 once with %s',
  async (_scenario, headers, delay) => {
    const h = await harness([row('a'), row('b')], 'pi')
    const { calls, reports } = routing(async (call) => ({
      account_id: call === 1 ? 'account-a' : 'account-b',
    }))
    const serve = createFetch({
      entry: fixtureEntries[0],
      placeholder,
      consumer: h.consumer,
      host: 'pi',
      now: () => backoffNow,
      routing: {
        sessionId: 'session',
        provider: 'fixture-a',
        modelId: 'model',
      },
      fetch: async (request) =>
        new Request(request).headers.get('authorization') ===
        'Bearer secret-a-1'
          ? new Response('limited', { status: 429, headers })
          : new Response('forbidden', { status: 403, headers }),
    })
    const response = await serve('https://fixture.invalid', { headers: bearer })
    expect(response.status).toBe(403)
    expect(h.reads).toEqual(['a', 'b'])
    expect(reports).toEqual([
      {
        kind: 'transient_backoff',
        account_id: 'account-a',
        credential_id: 'a',
        retry_at_ms: backoffNow + delay,
        request_id: calls[0]?.request.request_id,
        started_at_ms: backoffNow,
      },
    ])
  },
)

test.each([false, true])(
  'routing pi does not report a 429 for a locally selected row (OAuth: %s)',
  async (subscription) => {
    const h = await harness(
      ['a', 'b'].map((id) =>
        row(
          id,
          subscription
            ? {
                credentialType: 'oauth',
                authMethod: 'oauth',
                refreshAdapter: 'fixture-a',
              }
            : {},
        ),
      ),
      'pi',
    )
    const { calls, reports } = routing(async () => ({
      account_id: 'account-a',
    }))
    if (!subscription) installRoutingAccessor(undefined)
    let sends = 0
    const serve = createFetch({
      entry: fixtureEntries[0],
      placeholder,
      consumer: h.consumer,
      host: 'pi',
      now: () => backoffNow,
      routing: {
        sessionId: 'session',
        provider: 'fixture-a',
        modelId: 'model',
      },
      fetch: async () =>
        ++sends === 1
          ? new Response('limited', {
              status: 429,
              headers: { 'retry-after': '900' },
            })
          : new Response('done'),
    })
    const response = await serve('https://fixture.invalid', { headers: bearer })
    expect(await response.text()).toBe('done')
    expect(sends).toBe(2)
    expect(calls).toEqual([])
    expect(reports).toEqual([])
  },
)

for (const [scenario, service, status, body, code] of [
  ['bare 402', 'deepseek', 402, '{}', 'http_402'],
  [
    '402 request_failed',
    'deepseek',
    402,
    '{"error":{"code":"request_failed"}}',
    'http_402',
  ],
  [
    '402 credits exhausted',
    'openrouter',
    402,
    '{"error":{"metadata":{"limit_source":"openrouter_credits"}}}',
    'openrouter_credits',
  ],
  [
    '402 key_limit',
    'openrouter',
    402,
    '{"error":{"metadata":{"limit_source":"key_limit"}}}',
    undefined,
  ],
  [
    '402 weight_exceeds_budget',
    'openrouter',
    402,
    '{"error":{"metadata":{"limit_source":"openrouter_credits","reason":"weight_exceeds_budget"}}}',
    undefined,
  ],
  ['401', 'deepseek', 401, '{}', undefined],
  ['403', 'deepseek', 403, '{}', undefined],
  ['429', 'deepseek', 429, '{}', undefined],
] as const) {
  const name = `routing balance refusals: ${service} ${scenario}`
  test(name, () =>
    withTestTiming(name, async () => {
      const timing = testTiming()
      const h = await timing.phase('fixture setup', () =>
        harness([row('a', { accountId: undefined }), row('b')]),
      )
      const { calls, reports } = routing(async (call) =>
        call === 1
          ? { account_id: 'a' }
          : { refused: { code: 'account_selection_final' } },
      )
      let sends = 0
      const serve = createFetch({
        entry: { ...fixtureEntries[0], service },
        placeholder,
        consumer: h.consumer,
        now: () => backoffNow,
        routing: { sessionId: 'session', provider: service, modelId: 'model' },
        fetch: async () => {
          sends++
          return new Response(body, { status })
        },
      })
      await timing.phase('request', () =>
        serve('https://fixture.invalid', { headers: bearer }).catch(() => {}),
      )
      expect(sends).toBe(1)
      expect(reports).toEqual(
        code
          ? [
              {
                account_id: 'a',
                credential_id: 'a',
                outcome: 'credential_refused',
                provider_code: code,
                request_id: calls[0]?.request.request_id,
                started_at_ms: backoffNow,
              },
            ]
          : status === 429
            ? [
                {
                  kind: 'transient_backoff',
                  account_id: 'a',
                  credential_id: 'a',
                  retry_at_ms: backoffNow + 5000,
                  request_id: calls[0]?.request.request_id,
                  started_at_ms: backoffNow,
                },
              ]
            : [],
      )
    }),
  )
}
