// What a person in Pi reads when the plugin refuses a request, for each pi-ai
// API the plugin serves, through the real pi-ai code of that API.
import { expect, onTestFinished, spyOn, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  ClaustrumConsumerError,
  ClaustrumCredentialError,
  type ClaustrumScopedClient,
} from '@cortexkit/common-auth/claustrum'
import { hasUnsafeWording } from '@cortexkit/common-auth/limits'
import { SIGN_IN_REQUIRED_MESSAGE } from '@cortexkit/common-auth/routing-accessor'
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
import {
  certificateErrors,
  connectionReset,
  untrustedText,
} from '../../core/test/certificate-fixture.ts'
import { setTestEnv } from '../../core/test/env.ts'
import { vaultRowFor } from '../../core/test/fakes.ts'
import { fakeFirstRosterClock } from '../../core/test/first-roster-fixture.ts'
import { installVaultHost } from '../../core/test/host.ts'
import { installRoutingAccessor } from '../../core/test/routing-accessor-fixture.ts'
import { routing } from '../../core/test/routing-fixtures.ts'
import { createTestCore } from '../../core/test-entry.ts'
import { createPiExtension, placeholderKey } from '../src/extension.ts'
import { refusalText } from '../src/messages.ts'
import { mirroredModels } from '../src/models.ts'
import { agentDir, unenroll } from './harness.ts'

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
// that records what would reach the provider. Thalamus started the host unless
// `thalamus` is false.
async function world(
  api: Api,
  provider: string,
  options: {
    thalamus?: boolean
    beforeList?: () => Promise<void>
    beforeStart?: (agent: { agent: string; state: string }) => Promise<unknown>
  } = {},
) {
  const { thalamus = true } = options
  const entry = supportedProviders.find((row) => row.service === provider)
  if (!entry) throw new Error(`missing ${provider}`)
  const model = piModel(entry, api)
  const row = vaultRowFor(entry)
  let rows = [row]
  let reads = 0
  const client: ClaustrumScopedClient = {
    async listScoped() {
      await options.beforeList?.()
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
  }
  if (thalamus) installVaultHost(client)
  else setTestEnv('CORTEXKIT_VAULT_HOST', undefined)
  const trusted = await trustFile({ state: 'verified' })
  const agent = await agentDir({
    enrolled: !thalamus,
    flags: { [provider]: { consented: true } },
  })
  setTestEnv('PI_CODING_AGENT_DIR', agent.agent)
  await options.beforeStart?.(agent)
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
    connect: async () => client,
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
  // A test may make this first list fail; its requests then report that.
  await core?.hub.refresh().catch(() => {})
  const sent: string[] = []
  const turnOptions = (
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
  const turn = async (run: StreamSimple, options: SimpleStreamOptions) => {
    const stream = run(
      model,
      { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] },
      options,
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
    agent,
    trusted,
    core: () => {
      const consumer = core?.consumers.get(provider)
      if (!core || !consumer) throw new Error('missing core')
      return { core, consumer }
    },
    sent,
    reads: () => reads,
    setRows: async (listed: boolean) => {
      rows = listed ? [row] : []
      await core?.hub.refresh()
    },
    options: turnOptions,
    direct: (options: SimpleStreamOptions) => turn(streamSimple, options),
    served: (options: SimpleStreamOptions) => {
      if (!registered) throw new Error('missing registered stream')
      return turn(registered, options)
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
      await refused(run.placeholder, SIGN_IN_REQUIRED_MESSAGE)
      await run.setRows(true)

      installRoutingAccessor()
      const { calls } = routing(async () => ({
        refused: { code: 'account_selection_final' },
      }))
      await refused(run.placeholder, routingDeclinedText)
      // A retry inside pi-ai would have asked routing again.
      expect(calls).toHaveLength(1)
      const dead = routing(async () => ({
        refused: {
          code: 'account_selection_refused',
          routing_code: 'auth_required',
        },
      }))
      await refused(run.placeholder, SIGN_IN_REQUIRED_MESSAGE)
      expect(dead.calls).toHaveLength(1)
      const empty = routing(async () => ({
        refused: { code: 'account_limit_exhausted', limit_window: 'credit' },
      }))
      await refused(
        run.placeholder,
        `The balance of this API key is used up. Top it up with ${provider}, or choose another model.`,
      )
      expect(empty.calls).toHaveLength(1)

      await run.trusted.set({ state: 'withdrawn' })
      for (const key of [run.placeholder, 'user-key'])
        await refused(key, withdrawnText)
      expect(empty.calls).toHaveLength(1)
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

for (const { runtime, code, error } of certificateErrors)
  test.each(apis)(
    `%s shows only the certificate text for ${runtime}'s error, after one send`,
    async (api, provider) => {
      const run = await world(api, provider)
      const fail = () => {
        throw error()
      }
      try {
        const { message, events } = await run.served(
          run.options(run.placeholder, fail),
        )
        expect(events).toEqual(['error'])
        expect(message.errorMessage).toBe(untrustedText('Pi', code))
        expect(isRetryableAssistantError(message)).toBe(false)
        expect(run.sent.map((key) => key.replace('Bearer ', ''))).toEqual([
          'vault-secret',
        ])
        const limits = await run.core().core.limits(provider)
        expect((await limits.marks()).size).toBe(0)
      } finally {
        await run.close()
      }
    },
  )

test("Pi keeps a dropped connection's error, and any error of the person's own key", async () => {
  const run = await world('openai-completions', 'deepseek')
  const failed = async (key: string, error: () => Error) => {
    const options = {
      ...run.options(key, () => {
        throw error()
      }),
      // The provider's SDK waits before each of its retries.
      maxRetries: 0,
    }
    const { message, events } = await (key === run.placeholder
      ? run.served(options)
      : run.direct(options))
    return { text: message.errorMessage, events }
  }
  try {
    expect(await failed(run.placeholder, connectionReset)).toEqual(
      await failed('user-key', connectionReset),
    )
    for (const { error } of certificateErrors) {
      const options = run.options('user-key', () => {
        throw error()
      })
      const { message } = await run.served({ ...options, maxRetries: 0 })
      expect(message.errorMessage).toBe((await failed('user-key', error)).text)
    }
  } finally {
    await run.close()
  }
})

const pendingText =
  "The vault hasn't listed its keys yet. Send the message again in a moment."
const unsavedText =
  "The vault's key list for deepseek couldn't be saved on this computer, so nothing was sent. Send the message again in a moment."
const notReadyText =
  'No deepseek key is ready right now. Send the message again in a moment.'

for (const thalamus of [true, false]) {
  const where = thalamus ? 'under Thalamus' : 'without Thalamus'
  const start = (options: Parameters<typeof world>[2] = {}) =>
    world('openai-completions', 'deepseek', { ...options, thalamus })

  /** Runs one owned turn that must be refused, and closes the session. */
  async function refused(
    run: Awaited<ReturnType<typeof world>>,
    expected: { text: string; logged?: string },
    during?: () => Promise<void>,
  ) {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const turn = run.served(run.options(run.placeholder))
      await during?.()
      const { message, events } = await turn
      expect(events).toEqual(['error'])
      expect(message.errorMessage).toBe(expected.text)
      expect(isRetryableAssistantError(message)).toBe(false)
      expect(warn.mock.calls).toEqual(
        expected.logged === undefined ? [] : [[expected.logged]],
      )
      expect(run.sent).toEqual([])
      expect(run.reads()).toBe(0)
    } finally {
      warn.mockRestore()
      await run.close()
    }
  }
  const missing = (code: string, run: Awaited<ReturnType<typeof world>>) => {
    const text = refusalText(code, 'deepseek', run.entry)
    return thalamus
      ? { text: SIGN_IN_REQUIRED_MESSAGE, logged: text }
      : { text }
  }

  test(`a provider without a key in the vault's list, without asking routing (${where})`, async () => {
    const run = await start()
    await run.setRows(false)
    installRoutingAccessor()
    const { calls } = routing(async () => undefined)
    await refused(run, missing('no-vault-account', run))
    expect(calls).toEqual([])
  })

  test.each([
    ['route-unavailable', 'route-gone'],
    ['route-declined', 'no-vault-account'],
  ] as const)(
    `a key refused as %s at the send (${where})`,
    async (kind, code) => {
      const run = await start()
      run.core().consumer.send = async () => {
        throw new ClaustrumConsumerError(kind, 'private vault text')
      }
      await refused(run, missing(code, run))
    },
  )

  test(`a key that needs a new sign-in (${where})`, async () => {
    const run = await start()
    run.core().consumer.send = async () => {
      throw new ClaustrumCredentialError(
        'needs_reauth',
        'auth_required',
        'reauth',
      )
    }
    await refused(run, missing('key-refused', run))
  })

  test(`a list that failed (${where})`, async () => {
    const run = await start({
      async beforeList() {
        throw Object.assign(new Error('no'), { code: 'grant_denied' })
      },
    })
    await refused(run, { text: pendingText })
  })

  test(`a list that is late (${where})`, async () => {
    const gate = Promise.withResolvers<void>()
    onTestFinished(() => gate.resolve())
    let late = false
    const run = await start({
      async beforeList() {
        if (late) return gate.promise
        throw Object.assign(new Error('no'), { code: 'grant_denied' })
      },
    })
    late = true
    const clock = fakeFirstRosterClock()
    await refused(run, { text: pendingText }, async () => {
      await clock.scheduled
      clock.advance(2_000)
      gate.resolve()
    })
  })

  test(`a list that could not be saved (${where})`, async () => {
    const run = await start({
      async beforeStart({ state }) {
        await mkdir(state, { recursive: true })
        // A file where the plugin keeps its lists makes every save fail.
        await writeFile(path.join(state, 'rosters'), '')
      },
    })
    await refused(run, { text: unsavedText })
  })

  test(`a key the limit records hold back (${where})`, async () => {
    const run = await start()
    const limits = await run.core().core.limits('deepseek')
    limits.beforeDispatch = async () => false
    await refused(run, { text: notReadyText })
  })

  test(`a vault that can't be reached (${where})`, async () => {
    const run = await start({
      async beforeList() {
        throw Object.assign(new Error('offline'), { code: 'ECONNREFUSED' })
      },
    })
    await refused(run, {
      text: refusalText('vault-unreachable', 'deepseek', run.entry),
    })
  })
}

test('vault mode turned off is named instead of a missing key', async () => {
  const run = await world('openai-completions', 'deepseek', { thalamus: false })
  await unenroll(run.agent.agent)
  const { message } = await run.served(run.options(run.placeholder))
  expect(message.errorMessage).toBe(
    refusalText('vault-mode-off', 'deepseek', run.entry),
  )
  expect(run.sent).toEqual([])
  await run.close()
})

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
  'accounts-not-ready': true,
  'roster-pending': true,
  'roster-unsaved': true,
  'vault-unreachable': true,
  'route-gone': true,
  'vault-mode-off': true,
  'consent-required': true,
  'routing-declined': true,
  'routing-no-key': true,
  'routing-no-balance': true,
  'routing-no-answer': true,
} satisfies Record<Refusal, true>)

test('no refusal sentence reads to Pi as a failure to retry or a full context', () => {
  const texts = supportedProviders.flatMap((entry) => {
    const provider = entry.hosts.pi
    return provider
      ? [...codes, 'vault-refused', 'key-refused'].map((code) =>
          refusalText(code, provider, entry),
        )
      : []
  })
  expect(texts.length).toBeGreaterThan(codes.length)
  for (const errorMessage of [
    ...texts,
    SIGN_IN_REQUIRED_MESSAGE,
    withdrawnText,
    uncheckedText,
  ]) {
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
