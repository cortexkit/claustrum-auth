import { expect, test } from 'bun:test'
import type { AssistantMessageEventStream } from '@earendil-works/pi-ai'
import { isRetryableAssistantError } from '@earendil-works/pi-ai/compat'
import type {
  ExtensionAPI,
  ExtensionContext,
} from '@earendil-works/pi-coding-agent'
import {
  trustCases,
  trustFile,
  uncheckedText,
  withdrawnText,
} from '../../core/test/catalog-trust-fixture.ts'
import { setTestEnv } from '../../core/test/env.ts'
import { harness, row } from '../../core/test/fakes.ts'
import { installVaultHost } from '../../core/test/host.ts'
import { routing } from '../../core/test/routing-fixtures.ts'
import { createTestCore } from '../../core/test-entry.ts'
import { createPiExtension, placeholderKey } from '../src/extension.ts'
import { agentDir } from './harness.ts'

const provider = 'fixture-a'

// Turns through the provider stream the extension registers with Pi, with
// `fetch` standing in for the transport to the provider.
async function piWorld(file: Parameters<typeof trustFile>[0], launch?: string) {
  const h = await harness([row('a')], 'pi')
  installVaultHost(h.client)
  const trusted = await trustFile(file, launch)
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
  let core: ReturnType<typeof createTestCore> | undefined
  createPiExtension({
    createCore: (options) => {
      core = createTestCore(options)
      return core
    },
    catalogTrust: trusted.trust,
  })({
    on(name: string, handler: (typeof handlers)[string]) {
      handlers[name] = handler
    },
    registerCommand() {},
    unregisterProvider() {},
    registerProvider(_name: string, value: Record<string, unknown>) {
      registered = value
    },
  } as unknown as ExtensionAPI)
  const context = {
    modelRegistry: {
      getAll: () => [{ provider, id: 'm', api: 'openai-completions' }],
      refresh: async () => {},
    },
    ui: { notify() {} },
    cwd: process.cwd(),
    sessionManager: { getSessionId: () => 'pi-session' },
  } as unknown as ExtensionContext
  await handlers.session_start?.({}, context)
  await core?.hub.refresh()
  const { calls } = routing(async () => ({ account_id: 'account-a' }))
  h.reads.length = 0
  const sent: string[] = []
  const turn = async (
    apiKey: string,
    options: { cacheRetention?: 'none'; reply?: () => Promise<Response> } = {},
  ) => {
    const start = registered?.streamSimple as
      | ((...args: unknown[]) => AssistantMessageEventStream)
      | undefined
    if (!start) throw new Error('missing registered stream')
    const stream = start(
      {
        provider,
        id: 'm',
        api: 'openai-completions',
        baseUrl: 'https://fixture.invalid/v1',
        input: ['text'],
        output: ['text'],
        reasoning: false,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 100,
      },
      { messages: [] },
      {
        apiKey,
        cacheRetention: options.cacheRetention,
        maxRetries: 2,
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          sent.push(new Request(input, init).headers.get('authorization') ?? '')
          return options.reply?.() ?? new Response('data: [DONE]\n\n')
        },
      },
    )
    return stream.result()
  }
  const close = () => handlers.session_shutdown?.({}, context)
  return { h, turn, sent, calls, close, ...trusted }
}

for (const { name, file, launch, refusal } of trustCases)
  test(`Pi ${refusal ? 'refuses' : 'sends'} with ${name}`, async () => {
    const run = await piWorld(file, launch)
    try {
      if (!refusal) {
        await run.turn(placeholderKey(provider))
        await run.turn('user-key')
        expect(run.sent).toEqual(['Bearer secret-a-1', 'Bearer user-key'])
        expect(run.calls).toHaveLength(1)
        return
      }
      for (const [key, cacheRetention] of [
        [placeholderKey(provider), undefined],
        // Pi's compaction, summaries and helper calls.
        [placeholderKey(provider), 'none'],
        ['user-key', undefined],
      ] as const) {
        const message = await run.turn(key, { cacheRetention })
        expect(message.stopReason).toBe('error')
        expect(message.errorMessage).toContain(refusal)
        expect(isRetryableAssistantError(message)).toBe(false)
      }
      expect(run.sent).toEqual([])
      expect(run.calls).toEqual([])
      expect(run.h.reads).toEqual([])
    } finally {
      await run.close()
    }
  })

test('Pi stops the retry its provider SDK makes once the list is withdrawn', async () => {
  const run = await piWorld({ state: 'verified' })
  try {
    for (const key of [placeholderKey(provider), 'user-key']) {
      await run.set({ state: 'verified' })
      run.sent.length = 0
      const message = await run.turn(key, {
        reply: async () => {
          await run.set({ state: 'withdrawn' })
          return new Response('unavailable', {
            status: 503,
            headers: { 'retry-after-ms': '1' },
          })
        },
      })
      expect(run.sent).toHaveLength(1)
      expect(message.errorMessage).toContain(withdrawnText)
    }
  } finally {
    await run.close()
  }
})

test('neither fixed text is one Pi retries', () => {
  for (const errorMessage of [withdrawnText, uncheckedText])
    expect(
      isRetryableAssistantError({
        stopReason: 'error',
        errorMessage,
      } as Parameters<typeof isRetryableAssistantError>[0]),
    ).toBe(false)
})
