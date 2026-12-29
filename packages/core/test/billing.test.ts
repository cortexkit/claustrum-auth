import { expect, test } from 'bun:test'
import {
  BillingAttempt,
  billingUsage,
  observeBillingResponse,
} from '../src/billing.ts'
import { supportedProviders } from '../src/providers.ts'
import { createFetch, fixtureEntries } from '../test-entry.ts'
import { captureBilling } from './billing-fixtures.ts'
import { bearer, harness, placeholder } from './fakes.ts'
import {
  type ServiceShape,
  serviceReply,
  serviceShape,
  serviceUsage,
} from './opencode-service.ts'
import { anthropicStream, platformModels } from './platform-wire.ts'

test('disabled billing observer preserves response identity without taking a reader or parsing JSON', () => {
  const response = new Response('not JSON')
  Object.defineProperty(response, 'body', {
    get() {
      throw new Error('billing took a reader')
    },
  })
  expect(observeBillingResponse(undefined, response)).toBe(response)
  expect(response.bodyUsed).toBe(false)
})

test.each(supportedProviders)(
  '$service has explicit, provider-true usage semantics',
  (entry) => {
    const result = billingUsage(entry, {
      usage: {
        prompt_tokens: 100,
        input_tokens: 90,
        completion_tokens: 20,
        output_tokens: 15,
        prompt_cache_hit_tokens: 40,
        cached_input_tokens: 30,
        prompt_tokens_details: { cached_tokens: 25, cache_write_tokens: 10 },
        input_tokens_details: { cached_tokens: 20 },
        completion_tokens_details: { reasoning_tokens: 5 },
        reasoning_tokens: 7,
        output_tokens_details: { reasoning_tokens: 4 },
        cache_read_input_tokens: 12,
        cache_creation_input_tokens: 11,
      },
      perf_metrics: { 'cached-prompt-tokens': 35 },
      // Gemini's own counters; every other entry ignores them, except the
      // two services that answer in Gemini's shape too (tested below).
      ...(entry.replyBilling?.generateContent
        ? {}
        : {
            usageMetadata: {
              promptTokenCount: 50,
              candidatesTokenCount: 12,
              cachedContentTokenCount: 20,
              thoughtsTokenCount: 8,
              totalTokenCount: 70,
            },
          }),
    })
    let expected: Record<string, unknown> =
      entry.service === 'typesafe'
        ? { input: 90, output: 15 }
        : entry.service === 'google-platform'
          ? // Gemini counts cached tokens inside the prompt and thoughts
            // apart from the candidates.
            {
              input: 30,
              output: 12,
              cacheRead: 20,
              reasoning: 8,
              reasoningIncludedInOutput: false,
            }
          : {
              input: 75,
              output: 20,
              cacheRead: 25,
              reasoning: 5,
              reasoningIncludedInOutput: true,
            }
    // These values are deliberately independent of the table's extraction code.
    if (entry.service === 'openai-platform')
      expected = {
        input: 70,
        output: 15,
        cacheRead: 20,
        reasoning: 4,
        reasoningIncludedInOutput: true,
      }
    if (entry.service === 'anthropic-platform')
      expected = { input: 90, output: 15, cacheRead: 12, cacheWrite: 11 }
    if (entry.service === 'deepseek')
      Object.assign(expected, { input: 60, cacheRead: 40 })
    if (entry.service === 'fireworks')
      Object.assign(expected, { input: 65, cacheRead: 35 })
    if (entry.service === 'inception')
      Object.assign(expected, { input: 70, cacheRead: 30, reasoning: 7 })
    if (entry.service === 'openrouter' || entry.service === 'kimi-coding')
      Object.assign(expected, { input: 65, cacheWrite: 10 })
    expect(result).toEqual(expected)
    expect(billingUsage(entry, { usage: {} })).toBeUndefined()
  },
)

test('OpenCode token accounting wins over generic totals and preserves write lifetimes and measured zero', () => {
  const entry = supportedProviders.find((row) => row.service === 'opencode-go')
  if (!entry) throw new Error('missing Go')
  expect(
    billingUsage(entry, {
      usage: {
        prompt_tokens: 999,
        completion_tokens: 999,
        opencode: {
          tokens: {
            input: 10,
            cache_read: 20,
            cache_write_5m: 3,
            cache_write_1h: 4,
            output: 8,
            reasoning: 0,
          },
        },
      },
    }),
  ).toEqual({
    input: 10,
    cacheRead: 20,
    cacheWrite: 7,
    cacheWrite5m: 3,
    cacheWrite1h: 4,
    output: 8,
    reasoning: 0,
    reasoningIncludedInOutput: true,
  })
})

test('a prompt total with missing cache metrics remains input, not an invented cache zero', () => {
  const entry = supportedProviders.find((row) => row.service === 'fireworks')
  if (!entry) throw new Error('missing fireworks')
  expect(
    billingUsage(entry, {
      usage: { prompt_tokens: 100, completion_tokens: 0 },
    }),
  ).toEqual({ input: 100, output: 0, reasoningIncludedInOutput: true })
})

test('a Gemini stream reports completed usage under the fleet provider google', async () => {
  const { reports } = captureBilling()
  const entry = supportedProviders.find(
    (row) => row.service === 'google-platform',
  )
  if (!entry) throw new Error('missing google-platform')
  const record = new BillingAttempt(
    entry,
    'google-platform',
    'session',
    'primary',
    'gemini-2.5-pro',
    {
      credentialId: 'apikey:google',
      credentialType: 'api_key',
      accountIdentitySource: 'none',
      accessToken: 'secret',
      recordVersion: 1,
      expiresAtMs: null,
    },
  )
  const chunks = [
    {
      candidates: [{ content: { role: 'model', parts: [{ text: 'hi' }] } }],
      usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 1 },
      responseId: 'gemini-reply',
    },
    {
      candidates: [
        {
          content: { role: 'model', parts: [{ text: '!' }] },
          finishReason: 'STOP',
        },
      ],
      usageMetadata: {
        promptTokenCount: 40,
        candidatesTokenCount: 3,
        cachedContentTokenCount: 10,
        thoughtsTokenCount: 6,
        totalTokenCount: 49,
      },
      responseId: 'gemini-reply',
    },
  ]
  const response = observeBillingResponse(
    record,
    new Response(
      chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`).join(''),
      { headers: { 'content-type': 'text/event-stream' } },
    ),
  )
  await response.text()
  expect(reports).toHaveLength(1)
  expect(reports[0]).toMatchObject({
    provider: 'google',
    model: 'gemini-2.5-pro',
    outcome: 'completed',
    status: 200,
    provider_response_id: 'gemini-reply',
    charge_basis: 'metered_api',
    usage: {
      input: 30,
      output: 3,
      cache_read: 10,
      reasoning: 6,
      reasoning_included_in_output: false,
    },
  })
})

test.each(platformModels)(
  '$provider reports completed metered API usage under its own name and exact credential id',
  async ({ provider, source, model }) => {
    const { reports } = captureBilling()
    const entry = supportedProviders.find((row) => row.service === provider)
    if (!entry) throw new Error(`missing ${provider}`)
    const credentialId = `any-id:${provider}`
    const record = new BillingAttempt(
      entry,
      provider,
      'session',
      'primary',
      model,
      {
        credentialId,
        credentialType: 'api_key',
        accountIdentitySource: 'none',
        accessToken: 'secret',
        recordVersion: 1,
        expiresAtMs: null,
      },
    )
    const anthropic = source === 'anthropic'
    const events = anthropic
      ? anthropicStream('billing', false, 'hello')
      : 'data: {"type":"response.completed","response":{"id":"resp_billing","usage":{"input_tokens":5,"output_tokens":2,"input_tokens_details":{"cached_tokens":1},"output_tokens_details":{"reasoning_tokens":1}}}}\n\n'
    await observeBillingResponse(
      record,
      new Response(events, {
        headers: { 'content-type': 'text/event-stream' },
      }),
    ).text()
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({
      provider,
      model,
      outcome: 'completed',
      credential_id: credentialId,
      charge_basis: 'metered_api',
      provider_response_id: anthropic ? 'msg_billing' : 'resp_billing',
      usage: anthropic
        ? { input: 5, output: 2, cache_read: 1, cache_write: 3 }
        : {
            input: 4,
            output: 2,
            cache_read: 1,
            reasoning: 1,
            reasoning_included_in_output: true,
          },
    })
  },
)

test('TypeSafe non-streaming JSON reports at body end and ignores undocumented counters', async () => {
  const { reports } = captureBilling(true)
  const entry = supportedProviders.find((row) => row.service === 'typesafe')
  if (!entry) throw new Error('missing typesafe')
  const record = new BillingAttempt(
    entry,
    'typesafe',
    'session',
    'generate',
    'system-one',
    {
      credentialId: 'apikey:typesafe',
      credentialType: 'api_key',
      accountIdentitySource: 'none',
      accessToken: 'secret',
      recordVersion: 1,
      expiresAtMs: null,
    },
  )
  const response = observeBillingResponse(
    record,
    Response.json({
      usage: { input_tokens: 12, output_tokens: 3, cached_tokens: 999 },
    }),
    undefined,
    { billAtTerminal: true },
  )
  expect(reports).toEqual([])
  await response.json()
  expect(reports).toHaveLength(1)
  expect(reports[0]).toMatchObject({
    outcome: 'completed',
    request_kind: 'generate',
    usage: { input: 12, output: 3 },
    cache: { warming: { on: false, stop_reason: 'unsupported' } },
  })
})

function streamAttempt(service: string) {
  const entry = supportedProviders.find((row) => row.service === service)
  if (!entry) throw new Error('missing provider')
  return new BillingAttempt(
    entry,
    service,
    'session',
    'primary',
    'sent-model',
    {
      credentialId: `apikey:${service}`,
      credentialType: 'api_key',
      accountIdentitySource: 'none',
      accessToken: 'secret',
      recordVersion: 1,
      expiresAtMs: null,
    },
  )
}

test('split prompt and cached counts derive uncached input once at report time', () => {
  const { reports } = captureBilling()
  const record = streamAttempt('cerebras')
  record.event({ usage: { prompt_tokens: 100, completion_tokens: 20 } })
  record.event({ usage: { prompt_tokens_details: { cached_tokens: 40 } } })
  record.done()
  record.bodyEnd(true, 200)
  expect(reports).toHaveLength(1)
  expect(reports[0]?.usage).toEqual({
    input: 60,
    output: 20,
    cache_read: 40,
    reasoning_included_in_output: true,
  })
})

test('split OpenCode write lifetimes are summed from their latest raw counts', () => {
  const { reports } = captureBilling()
  const record = streamAttempt('opencode-go')
  record.event({
    usage: { opencode: { tokens: { input: 10, cache_write_5m: 3 } } },
  })
  record.event({
    usage: { opencode: { tokens: { cache_write_1h: 4, output: 8 } } },
  })
  record.done()
  record.bodyEnd(true, 200)
  expect(reports).toHaveLength(1)
  expect(reports[0]?.usage).toEqual({
    input: 10,
    output: 8,
    cache_write: 7,
    cache_write_5m: 3,
    cache_write_1h: 4,
    reasoning_included_in_output: true,
  })
})

const sseReply = (...events: object[]) =>
  events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')

test('terminal billing waits for chat usage after finish_reason and leaves the body readable and cancellable', async () => {
  const { reports } = captureBilling()
  const { readable, writable } = new TransformStream<Uint8Array>()
  let routedCompletions = 0
  const reader = observeBillingResponse(
    streamAttempt('cerebras'),
    new Response(readable, {
      headers: { 'content-type': 'text/event-stream' },
    }),
    () => routedCompletions++,
    { billAtTerminal: true },
  ).body?.getReader()
  if (!reader) throw new Error('missing body')
  const writer = writable.getWriter()
  const cancellation = writer.closed.catch((reason: unknown) => reason)
  const forward = async (text: string) => {
    const bytes = new TextEncoder().encode(text)
    const [chunk] = await Promise.all([reader.read(), writer.write(bytes)])
    expect(chunk).toEqual({ value: bytes, done: false })
  }

  await forward(sseReply({ choices: [{ finish_reason: 'stop' }] }))
  expect(reports).toEqual([])
  await forward(
    `${sseReply({ usage: { prompt_tokens: 12, completion_tokens: 3 } })}data: [DO`,
  )
  expect(reports).toEqual([])
  await forward('NE]\n\n')
  expect(reports).toHaveLength(1)
  expect(reports[0]).toMatchObject({
    outcome: 'completed',
    usage: { input: 12, output: 3 },
  })
  expect(routedCompletions).toBe(0)

  await forward(sseReply({ usage: { prompt_tokens: 999 } }))
  await reader.cancel('host canceled')
  expect(await cancellation).toBe('host canceled')
  expect(reports).toHaveLength(1)
  expect(reports[0]?.usage).toMatchObject({ input: 12, output: 3 })
  expect(routedCompletions).toBe(1)
})

test('Gemini is billed at its finish reason only when the counts came with it', async () => {
  const { reports } = captureBilling()
  const { readable, writable } = new TransformStream<Uint8Array>()
  const reader = observeBillingResponse(
    streamAttempt('google-platform'),
    new Response(readable, {
      headers: { 'content-type': 'text/event-stream' },
    }),
    undefined,
    { billAtTerminal: true },
  ).body?.getReader()
  if (!reader) throw new Error('missing body')
  const writer = writable.getWriter()
  const forward = (event: object) =>
    Promise.all([
      reader.read(),
      writer.write(new TextEncoder().encode(sseReply(event))),
    ])
  const candidates = [{ finishReason: 'STOP' }]
  await forward({ candidates })
  expect(reports).toEqual([])
  await forward({
    candidates,
    usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 1 },
  })
  expect(reports).toHaveLength(1)
  expect(reports[0]).toMatchObject({
    outcome: 'completed',
    usage: { input: 8, output: 1 },
  })
  await reader.cancel()
  expect(reports).toHaveLength(1)
})

test.each([
  ['cut', { type: 'response.output_text.delta', delta: 'partial' }],
  ['failed', { type: 'response.failed', response: { id: 'resp_failed' } }],
] as const)(
  'terminal billing preserves a %s response at EOF',
  async (outcome, event) => {
    const { reports } = captureBilling()
    const { readable, writable } = new TransformStream<Uint8Array>()
    const reader = observeBillingResponse(
      streamAttempt('opencode-go'),
      new Response(readable, {
        headers: { 'content-type': 'text/event-stream' },
      }),
      undefined,
      { billAtTerminal: true },
    ).body?.getReader()
    if (!reader) throw new Error('missing body')
    const writer = writable.getWriter()
    const bytes = new TextEncoder().encode(sseReply(event))
    await Promise.all([reader.read(), writer.write(bytes)])
    expect(reports).toEqual([])
    await Promise.all([reader.read(), writer.close()])
    expect(reports).toHaveLength(1)
    expect(reports[0]?.outcome).toBe(outcome)
  },
)

test.each([
  ...['opencode-go', 'opencode-zen'].flatMap((service) =>
    (
      [
        '/inference/openai/v1/chat/completions',
        '/inference/openai/v1/responses',
        '/inference/anthropic/v1/messages',
        '/inference/google/v1beta/models/m:streamGenerateContent',
        '/inference/google/v1beta/interactions',
      ] as const
    ).map((path) => [service, path] as const),
  ),
  ['fireworks', '/inference/v1/chat/completions'],
  ['fireworks', '/inference/v1/messages'],
] as const)(
  '%s bills a reply of %s by the shape of that reply',
  async (service, path) => {
    const { reports } = captureBilling()
    await observeBillingResponse(
      streamAttempt(service),
      new Response(serviceReply(path, '{}'), {
        headers: { 'content-type': 'text/event-stream' },
      }),
    ).text()
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ outcome: 'completed', status: 200 })
    expect(reports[0]?.usage).toEqual(
      serviceUsage[serviceShape(path) as ServiceShape],
    )
  },
)

// Fireworks documents that message_start's usage is always 0 and to be ignored,
// and that the one message_delta carries the real counts.
test('a message_start whose counts are all zero is not billed when the reply is cut before its message_delta', async () => {
  const zeros = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  }
  const start = (usage: object) => [
    {
      type: 'message_start',
      message: { id: 'msg_1', type: 'message', usage },
    },
    { type: 'content_block_start', index: 0 },
  ]
  const end = [
    {
      type: 'message_delta',
      usage: {
        input_tokens: 40,
        output_tokens: 9,
        cache_read_input_tokens: 60,
        cache_creation_input_tokens: 0,
      },
    },
    { type: 'message_stop' },
  ]
  const billed = async (...events: object[]) => {
    const { reports } = captureBilling()
    await observeBillingResponse(
      streamAttempt('fireworks'),
      new Response(sseReply(...events), {
        headers: { 'content-type': 'text/event-stream' },
      }),
    ).text()
    expect(reports).toHaveLength(1)
    return reports[0]
  }
  const cut = await billed(...start(zeros))
  expect(cut).toMatchObject({ outcome: 'cut', provider_response_id: 'msg_1' })
  expect(cut).not.toHaveProperty('usage')
  expect(await billed(...start(zeros), ...end)).toMatchObject({
    outcome: 'completed',
    usage: { input: 40, output: 9, cache_read: 60, cache_write: 0 },
  })
  // Real counts in message_start stay billed.
  expect(await billed(...start({ ...zeros, input_tokens: 7 }))).toMatchObject({
    outcome: 'cut',
    usage: { input: 7, output: 0 },
  })
})

test('OpenCode token accounting also wins inside a messages and an interactions reply', async () => {
  const opencode = {
    tokens: { input: 21, output: 6, reasoning: 1, cache_read: 2 },
  }
  for (const body of [
    sseReply(
      {
        type: 'message_start',
        message: { type: 'message', usage: { input_tokens: 900 } },
      },
      {
        type: 'message_delta',
        usage: { input_tokens: 900, output_tokens: 900, opencode },
      },
      { type: 'message_stop' },
    ),
    sseReply({
      event_type: 'interaction.completed',
      interaction: { usage: { total_input_tokens: 900, opencode } },
    }),
  ]) {
    const { reports } = captureBilling()
    await observeBillingResponse(
      streamAttempt('opencode-go'),
      new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    ).text()
    expect(reports[0]?.usage).toEqual({
      input: 21,
      output: 6,
      cache_read: 2,
      reasoning: 1,
      reasoning_included_in_output: true,
    })
  }
})

test.each(['terminal-redirect', 'transport-error', 'redirect-limit'] as const)(
  'core still reports a send ending in %s',
  async (mode) => {
    const { reports } = captureBilling()
    const h = await harness()
    const entry = fixtureEntries[0]
    if (!entry) throw new Error('missing fixture')
    const fetch = createFetch({
      entry,
      placeholder,
      consumer: h.consumer,
      routing: {
        sessionId: 'session',
        provider: 'fixture-a',
        modelId: 'sent-model',
      },
      billing: (receipt) =>
        new BillingAttempt(
          entry,
          'fixture-a',
          'session',
          'primary',
          'sent-model',
          receipt,
        ),
      fetch: async () => {
        if (mode === 'transport-error') throw new Error('transport failed')
        return new Response('redirect', {
          status: 307,
          headers: {
            location:
              mode === 'terminal-redirect'
                ? 'https://other.invalid/next'
                : '/again',
          },
        })
      },
    })
    const reply = fetch('https://fixture.invalid/start', { headers: bearer })
    if (mode === 'terminal-redirect') await (await reply).text()
    else
      await expect(reply).rejects.toThrow(
        mode === 'transport-error' ? 'transport failed' : 'redirect-limit',
      )
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({
      outcome: 'failed',
      model: 'sent-model',
      ...(mode !== 'transport-error' ? { status: 307 } : {}),
    })
    if (mode === 'transport-error')
      expect(reports[0]).not.toHaveProperty('status')
  },
)
