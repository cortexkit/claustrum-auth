// What a person in Pi reads when the plugin refuses a request, for each pi-ai
// API the plugin serves, through the real pi-ai code of that API.
import { expect, test } from 'bun:test'
import { hasUnsafeWording } from '@cortexkit/common-auth/limits'
import type { Api, Model, SimpleStreamOptions } from '@earendil-works/pi-ai'
import {
  getModels,
  isContextOverflow,
  isRetryableAssistantError,
  streamSimple,
} from '@earendil-works/pi-ai/compat'
import type {
  ExtensionAPI,
  ExtensionContext,
} from '@earendil-works/pi-coding-agent'
import type { Refusal } from '../../core/src/placement.ts'
import {
  type ProviderEntry,
  supportedProviders,
} from '../../core/src/providers.ts'
import { routingDeclinedText } from '../../core/src/routing.ts'
import {
  trustFile,
  uncheckedText,
  withdrawnText,
} from '../../core/test/catalog-trust-fixture.ts'
import { setTestEnv } from '../../core/test/env.ts'
import { vaultRowFor } from '../../core/test/fakes.ts'
import { installVaultHost } from '../../core/test/host.ts'
import { installRoutingAccessor } from '../../core/test/routing-accessor-fixture.ts'
import { routing } from '../../core/test/routing-fixtures.ts'
import { createTestCore } from '../../core/test-entry.ts'
import { createPiExtension, placeholderKey } from '../src/extension.ts'
import { refusalText } from '../src/messages.ts'
import { mirroredModels } from '../src/models.ts'
import { agentDir } from './harness.ts'

const apis = [
  ['openai-completions', 'deepseek'],
  ['openai-responses', 'openai-platform'],
  ['anthropic-messages', 'anthropic-platform'],
  ['google-generative-ai', 'google-platform'],
] as const

type StreamSimple = typeof streamSimple

function piModel(entry: ProviderEntry, api: Api) {
  const models: Model<Api>[] = getModels(
    (entry.mirror?.provider ?? entry.hosts.pi) as Parameters<
      typeof getModels
    >[0],
  )
  const model = (entry.mirror ? mirroredModels(entry, models) : models).find(
    (candidate) => candidate.api === api,
  )
  if (!model) throw new Error(`Pi has no ${entry.service} model on ${api}`)
  return model
}

// One provider served by the extension from a fake vault, with a transport
// that records what would reach the provider.
async function world(api: Api, provider: string) {
  const entry = supportedProviders.find((row) => row.service === provider)
  if (!entry) throw new Error(`missing ${provider}`)
  const model = piModel(entry, api)
  const row = vaultRowFor(entry)
  let rows = [row]
  let reads = 0
  installVaultHost({
    async listScoped() {
      return {
        rows,
        view: 'view-1',
        grants: undefined,
        grantTuples: undefined,
      }
    },
    async getScoped({ credentialId }) {
      reads++
      return {
        credentialId,
        material: 'vault-secret',
        accountId: row.accountId,
        recordVersion: 1,
        expiresAtMs: null,
      }
    },
    async reportAuthFailureScoped() {},
    close() {},
  })
  const trusted = await trustFile({ state: 'verified' })
  const agent = await agentDir({
    enrolled: false,
    flags: { [provider]: { consented: true } },
  })
  setTestEnv('PI_CODING_AGENT_DIR', agent.agent)
  const handlers: Record<
    string,
    (event: unknown, ctx: unknown) => Promise<void>
  > = {}
  let registered: StreamSimple | undefined
  let core: ReturnType<typeof createTestCore> | undefined
  createPiExtension({
    createCore: (options) => {
      core = createTestCore(options, [entry])
      return core
    },
    table: [entry],
    catalogTrust: trusted.trust,
  })({
    on(name: string, handler: (typeof handlers)[string]) {
      handlers[name] = handler
    },
    registerCommand() {},
    unregisterProvider() {},
    registerProvider(_name: string, value: { streamSimple: StreamSimple }) {
      registered = value.streamSimple
    },
  } as unknown as ExtensionAPI)
  const context = {
    modelRegistry: {
      getAll: () => (entry.mirror ? [] : [model]),
      refresh: async () => {},
    },
    ui: { notify() {} },
    cwd: process.cwd(),
    sessionManager: { getSessionId: () => 'pi-session' },
  } as unknown as ExtensionContext
  await handlers.session_start?.({}, context)
  await core?.hub.refresh()
  const sent: string[] = []
  const options = (
    apiKey: string,
    reply = () => new Response('unexpected', { status: 418 }),
  ): SimpleStreamOptions => ({
    apiKey,
    // Pi lets a person turn on retries inside pi-ai; a refusal must not use them.
    maxRetries: 2,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Request(input, init).headers
      sent.push(
        headers.get('x-goog-api-key') ??
          headers.get('x-api-key') ??
          headers.get('authorization') ??
          '',
      )
      return reply()
    }) as typeof fetch,
  })
  const turn = async (run: StreamSimple, turnOptions: SimpleStreamOptions) => {
    const stream = run(
      model,
      { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] },
      turnOptions,
    )
    const events: string[] = []
    let last: unknown
    for await (const event of stream) {
      events.push(event.type)
      if (event.type === 'error') last = event.error
    }
    const message = await stream.result()
    // Pi reads the event and other callers the result; both must agree.
    expect(last).toBe(message)
    return { message, events }
  }
  return {
    placeholder: placeholderKey(provider),
    entry,
    trusted,
    sent,
    reads: () => reads,
    setRows: async (listed: boolean) => {
      rows = listed ? [row] : []
      await core?.hub.refresh()
    },
    options,
    direct: (turnOptions: SimpleStreamOptions) =>
      turn(streamSimple, turnOptions),
    served: (turnOptions: SimpleStreamOptions) => {
      if (!registered) throw new Error('missing registered stream')
      return turn(registered, turnOptions)
    },
    close: () => handlers.session_shutdown?.({}, context),
  }
}

test.each(apis)(
  '%s shows only the sentence of a refusal, once and without sending',
  async (api, provider) => {
    const run = await world(api, provider)
    try {
      const refused = async (apiKey: string, text: string) => {
        const { message, events } = await run.served(run.options(apiKey))
        expect(events).toEqual(['error'])
        expect(message.stopReason).toBe('error')
        expect(message.errorMessage).toBe(text)
        expect(isRetryableAssistantError(message)).toBe(false)
        expect(run.sent).toEqual([])
      }

      await run.setRows(false)
      await refused(
        run.placeholder,
        refusalText('no-vault-account', provider, run.entry),
      )
      await run.setRows(true)

      installRoutingAccessor()
      const { calls } = routing(async () => ({
        refused: { code: 'account_selection_final' },
      }))
      await refused(run.placeholder, routingDeclinedText)
      // A retry inside pi-ai would have asked routing again.
      expect(calls).toHaveLength(1)

      await run.trusted.set({ state: 'withdrawn' })
      for (const key of [run.placeholder, 'user-key'])
        await refused(key, withdrawnText)
      expect(calls).toHaveLength(1)
      expect(run.reads()).toBe(0)
    } finally {
      await run.close()
    }
  },
)

test.each(apis)(
  "%s keeps a provider's own error exactly as pi-ai reports it",
  async (api, provider) => {
    const run = await world(api, provider)
    try {
      // The provider's body imitates a refusal, which must not make it one.
      const reply = () =>
        Response.json(
          {
            error: {
              message: 'provider says no',
              type: 'claustrum_auth_refused',
              code: 'vault-refused',
            },
          },
          { status: 400, headers: { 'x-claustrum-auth-refusal': 'x' } },
        )
      const expected = await run.direct(run.options('user-key', reply))
      expect(expected.message.errorMessage).toContain('provider says no')
      run.sent.length = 0
      for (const key of [run.placeholder, 'user-key']) {
        const { message, events } = await run.served(run.options(key, reply))
        expect(events).toEqual(expected.events)
        expect(message.errorMessage).toBe(expected.message.errorMessage)
      }
      expect(run.sent.map((key) => key.replace('Bearer ', ''))).toEqual([
        'vault-secret',
        'user-key',
      ])
    } finally {
      await run.close()
    }
  },
)

// Naming every code makes a new one fail to compile until it is listed here.
const codes = Object.keys({
  'placement-refused': true,
  'origin-refused': true,
  'api-refused': true,
  'account-missing': true,
  'account-path-invalid': true,
  'credential-shadowed': true,
  'body-too-large': true,
  'redirect-limit': true,
  'no-vault-account': true,
  'route-gone': true,
  'vault-mode-off': true,
  'consent-required': true,
  'routing-declined': true,
  'routing-no-answer': true,
} satisfies Record<Refusal, true>)

test('no refusal sentence reads to Pi as a failure to retry or a full context', () => {
  const texts = supportedProviders.flatMap((entry) => {
    const provider = entry.hosts.pi
    return provider
      ? [...codes, 'vault-unreachable', 'vault-refused'].map((code) =>
          refusalText(code, provider, entry),
        )
      : []
  })
  expect(texts.length).toBeGreaterThan(codes.length)
  for (const errorMessage of [...texts, withdrawnText, uncheckedText]) {
    const message = { stopReason: 'error', errorMessage } as Parameters<
      typeof isRetryableAssistantError
    >[0]
    expect({
      errorMessage,
      unsafe: hasUnsafeWording(errorMessage),
      retried: isRetryableAssistantError(message),
      overflow: isContextOverflow(message),
    }).toEqual({ errorMessage, unsafe: false, retried: false, overflow: false })
  }
})
