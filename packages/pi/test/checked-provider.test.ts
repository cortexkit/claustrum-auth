// The model list's trust check in front of Pi's own provider registry: every
// provider as Pi composes it with the check has to match the one without it,
// except that a withdrawn list stops each request.
import { expect, onTestFinished, test } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Api, Model, SimpleStreamOptions } from '@earendil-works/pi-ai'
import {
  createAssistantMessageEventStream,
  registerApiProvider,
  resetApiProviders,
} from '@earendil-works/pi-ai/compat'
import {
  type ExtensionAPI,
  type ExtensionContext,
  ModelRegistry,
  ModelRuntime,
  type ProviderConfig,
} from '@earendil-works/pi-coding-agent'
import { supportedProviders } from '../../core/src/providers.ts'
import {
  trustFile,
  withdrawnText,
} from '../../core/test/catalog-trust-fixture.ts'
import { setTestEnv } from '../../core/test/env.ts'
import { harness, row } from '../../core/test/fakes.ts'
import { installVaultHost } from '../../core/test/host.ts'
import { createTestCore } from '../../core/test-entry.ts'
import { createPiExtension, placeholderKey } from '../src/extension.ts'
import { agentDir, until } from './harness.ts'

type Settings = Record<string, unknown>
const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

interface WorldOptions {
  /** Whether Thalamus names a trust file. */
  checked?: boolean
  models?: Record<string, Settings>
  auth?: Record<string, unknown>
  /** Runs like another extension, before claustrum-auth starts. */
  before?: (registry: ModelRegistry) => void
}

// Pi's real registry with the extension started on it, and a transport that
// records what would reach the provider.
async function world(options: WorldOptions = {}) {
  const { checked = true } = options
  const h = await harness([row('a')], 'pi')
  installVaultHost(h.client)
  const trusted = await trustFile({ state: 'verified' }, 'launch-list')
  const agent = await agentDir({
    enrolled: false,
    models: options.models,
    auth: options.auth,
  })
  setTestEnv('PI_CODING_AGENT_DIR', agent.agent)
  setTestEnv('PI_OFFLINE', '1')
  const modelsPath = path.join(agent.agent, 'models.json')
  const runtime = await ModelRuntime.create({
    authPath: agent.authPath,
    modelsPath,
  })
  const registry = new ModelRegistry(runtime)
  options.before?.(registry)
  const handlers: Record<
    string,
    (event: unknown, ctx: unknown) => Promise<void>
  > = {}
  const extension = createPiExtension({
    createCore: (options) => createTestCore(options, supportedProviders),
    table: supportedProviders,
    catalogTrust: checked
      ? trusted.trust
      : { enabled: false, assertTrusted: () => Promise.reject(new Error()) },
    syncIntervalMs: 20,
  })
  const pi = {
    on(name: string, handler: (typeof handlers)[string]) {
      handlers[name] = handler
    },
    registerCommand() {},
    registerProvider: registry.registerProvider.bind(registry),
    unregisterProvider: registry.unregisterProvider.bind(registry),
  } as unknown as ExtensionAPI
  const context = {
    modelRegistry: registry,
    ui: { notify() {} },
    cwd: process.cwd(),
    sessionManager: { getSessionId: () => 'pi-session' },
  } as unknown as ExtensionContext
  const stop = async () => handlers.session_shutdown?.({}, context)
  const start = async () => {
    extension(pi)
    await handlers.session_start?.({}, context)
    await registry.refresh({ allowNetwork: false })
  }
  onTestFinished(async () => {
    await stop()
    await runtime.dispose()
  })
  await start()

  const sent: { url: string; headers: Settings; body: string }[] = []
  const send = async (
    model: Model<Api>,
    options: Record<string, unknown> = {},
    how: 'stream' | 'streamSimple' = 'streamSimple',
  ) => {
    const from = sent.length
    const stream = registry[how](
      model,
      { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] },
      {
        sessionId: 'pi-session',
        maxRetries: 0,
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init)
          sent.push({
            url: request.url,
            headers: Object.fromEntries(request.headers),
            body: await request.text(),
          })
          // Not retried by pi-ai, and shown by every api as an error.
          return new Response('{"error":{"message":"teapot"}}', { status: 418 })
        },
        ...options,
      } as SimpleStreamOptions,
    )
    const events: string[] = []
    for await (const event of stream) events.push(event.type)
    const { stopReason, errorMessage } = await stream.result()
    return { events, stopReason, errorMessage, sent: sent.slice(from) }
  }
  const modelsOf = (provider: string) =>
    registry.getAll().filter((model) => model.provider === provider)
  return {
    registry,
    runtime,
    modelsPath,
    sent,
    send,
    modelsOf,
    /** One model of each api the provider has. */
    perApi: (provider: string) => [
      ...new Map(
        modelsOf(provider).map((model) => [model.api, model]),
      ).values(),
    ],
    /** As Pi's /reload does: the extension starts anew on the same registry. */
    reload: async () => {
      await stop()
      await start()
    },
    withdraw: () => trusted.set({ state: 'withdrawn' }),
  }
}
type World = Awaited<ReturnType<typeof world>>

/** What Pi knows about a provider: its models, and how it is signed in. */
async function known({ registry, perApi }: World, provider: string) {
  const whole = registry.getProvider(provider)
  return {
    error: registry.getError(),
    name: registry.getProviderDisplayName(provider),
    baseUrl: whole?.baseUrl,
    logins: Object.entries(whole?.auth ?? {}).map(([kind, login]) => [
      kind,
      login.name,
    ]),
    status: registry.getProviderAuthStatus(provider),
    all: (['chat', 'image', 'classifier'] as const).map((type) =>
      registry.getModelsOfType(type, provider),
    ),
    available: registry
      .getAvailable()
      .filter((model) => model.provider === provider),
    oauth: perApi(provider).map((model) => registry.isUsingOAuth(model)),
    requests: await Promise.all(
      perApi(provider).map((model) => registry.getApiKeyAndHeaders(model)),
    ),
  }
}

const expectRefused = async (run: World, model: Model<Api>) => {
  for (const how of ['streamSimple', 'stream'] as const) {
    const before = run.sent.length
    expect({
      api: model.api,
      how,
      ...(await run.send(model, {}, how)),
    }).toEqual({
      api: model.api,
      how,
      events: ['error'],
      stopReason: 'error',
      errorMessage: withdrawnText,
      sent: [],
    })
    expect(run.sent).toHaveLength(before)
  }
}

const richModels: Settings = {
  baseUrl: 'https://person.invalid/v1',
  headers: { 'x-person': 'header' },
  compat: { supportsStore: false },
  models: [
    {
      id: 'elsewhere',
      api: 'mistral-conversations',
      headers: { 'x-model': 'model-header' },
    },
  ],
}

const signIns: {
  name: string
  provider: string
  auth?: Record<string, unknown>
  models?: Record<string, Settings>
  env?: boolean
}[] = [
  {
    name: 'a stored key',
    provider: 'opencode-go',
    auth: { 'opencode-go': { type: 'api_key', key: 'own-key' } },
  },
  { name: 'an environment key', provider: 'opencode-go', env: true },
  {
    name: 'a stored key with a models.json base URL, headers and model',
    provider: 'opencode-go',
    auth: { 'opencode-go': { type: 'api_key', key: 'own-key' } },
    models: { 'opencode-go': richModels },
  },
  {
    name: 'a models.json key',
    provider: 'fireworks',
    models: { fireworks: { ...richModels, apiKey: 'own-key' } },
  },
  {
    name: 'an OAuth sign-in',
    provider: 'openrouter',
    auth: {
      openrouter: {
        type: 'oauth',
        access: 'own-key',
        refresh: 'own-refresh',
        expires: 4_000_000_000_000,
      },
    },
  },
]

test.each(signIns)(
  'the check changes nothing for $name, and a withdrawn list stops every api',
  async ({ provider, auth, models, env }) => {
    if (env) setTestEnv('OPENCODE_API_KEY', 'own-key')
    const plain = await world({ checked: false, auth, models })
    const checked = await world({ auth, models })
    expect(await known(checked, provider)).toEqual(await known(plain, provider))
    const apis = checked.perApi(provider)
    expect(apis.length).toBeGreaterThan(1)
    for (const model of apis)
      for (const how of ['streamSimple', 'stream'] as const) {
        const turn = await checked.send(model, {}, how)
        expect(turn).toEqual(await plain.send(model, {}, how))
        expect(turn.sent).toHaveLength(1)
        expect(JSON.stringify(turn.sent[0]?.headers)).toContain('own-key')
      }
    await checked.withdraw()
    for (const model of apis) await expectRefused(checked, model)
  },
)

test('a model added to models.json later is checked on its own api', async () => {
  const provider = 'opencode-go'
  const run = await world({
    auth: { [provider]: { type: 'api_key', key: 'own-key' } },
  })
  await writeFile(
    run.modelsPath,
    JSON.stringify({ providers: { [provider]: richModels } }),
  )
  await run.registry.refresh({ allowNetwork: false })
  const added = run.registry.find(provider, 'elsewhere') as Model<Api>
  const { sent } = await run.send(added)
  expect(sent).toMatchObject([
    { headers: { 'x-person': 'header', 'x-model': 'model-header' } },
  ])
  await run.withdraw()
  await expectRefused(run, added)
})

test('a reload of the extension keeps the provider and the check on every api', async () => {
  const provider = 'opencode-go'
  const auth = { [provider]: { type: 'api_key', key: 'own-key' } }
  const models = { [provider]: richModels }
  const plain = await world({ checked: false, auth, models })
  const run = await world({ auth, models })
  const first = run.registry.getRegisteredNativeProvider(provider)
  await run.reload()
  expect(run.registry.getRegisteredNativeProvider(provider)).not.toBe(first)
  expect(await known(run, provider)).toEqual(await known(plain, provider))
  await run.withdraw()
  for (const model of run.perApi(provider)) await expectRefused(run, model)
})

test('a retry inside pi-ai is stopped on an api outside the main one', async () => {
  const provider = 'opencode-go'
  const run = await world({
    auth: { [provider]: { type: 'api_key', key: 'own-key' } },
  })
  const model = run
    .perApi(provider)
    .find(({ api }) => api === 'anthropic-messages') as Model<Api>
  let requests = 0
  const turn = await run.send(model, {
    maxRetries: 2,
    fetch: async () => {
      requests++
      await run.withdraw()
      return new Response('unavailable', {
        status: 503,
        headers: { 'retry-after-ms': '1' },
      })
    },
  })
  expect(requests).toBe(1)
  expect(turn.errorMessage).toBe(withdrawnText)
})

test('an api that accepts no fetch gets none, and is checked before it starts', async () => {
  const provider = 'fireworks'
  const api = 'bedrock-converse-stream'
  const fetches: unknown[] = []
  const start = (model: Model<Api>, _: unknown, options?: object) => {
    fetches.push((options as SimpleStreamOptions | undefined)?.fetch)
    const stream = createAssistantMessageEventStream()
    stream.end({
      role: 'assistant',
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
      stopReason: 'stop',
      timestamp: 1,
    })
    return stream
  }
  registerApiProvider({ api, stream: start, streamSimple: start })
  onTestFinished(resetApiProviders)
  const run = await world({
    auth: { [provider]: { type: 'api_key', key: 'own-key' } },
    models: { [provider]: { models: [{ id: 'elsewhere', api }] } },
  })
  const model = run.registry.find(provider, 'elsewhere') as Model<Api>
  await run.send(model, { fetch: undefined })
  expect(fetches).toEqual([undefined])
  await run.withdraw()
  await expectRefused(run, model)
  expect(fetches).toHaveLength(1)
})

test('while the vault owns a provider, a key given for one run is checked on every api', async () => {
  const provider = 'opencode-go'
  const run = async (checked: boolean) => {
    const opened = await world({
      checked,
      models: { [provider]: richModels },
      auth: {
        [provider]: { type: 'api_key', key: placeholderKey(provider) },
      },
    })
    await opened.runtime.setRuntimeApiKey(provider, 'own-key')
    return opened
  }
  const plain = await run(false)
  const checked = await run(true)
  expect(await known(checked, provider)).toEqual(await known(plain, provider))
  const apis = checked.perApi(provider)
  expect(apis.map(({ api }) => api)).toContain('mistral-conversations')
  for (const model of apis)
    for (const how of ['streamSimple', 'stream'] as const) {
      const turn = await checked.send(model, {}, how)
      expect(turn).toEqual(await plain.send(model, {}, how))
      expect(turn.sent).toHaveLength(1)
    }
  await checked.withdraw()
  for (const model of apis) await expectRefused(checked, model)
})

// What another extension that replaces a provider registers.
const others: ProviderConfig = {
  baseUrl: 'https://other.invalid/v1',
  headers: { 'x-other': 'provider-header' },
  models: (['openai-completions', 'anthropic-messages'] as const).map(
    (api) => ({
      id: api,
      name: api,
      api,
      reasoning: false,
      input: ['text'],
      cost: zero,
      contextWindow: 1000,
      maxTokens: 100,
      headers: { 'x-other-model': 'model-header' },
    }),
  ),
}

test.each(['before', 'after'] as const)(
  'a provider another extension registers %s the plugin keeps its settings, with the check on the main api only',
  async (when) => {
    const provider = 'opencode-go'
    const run = async (checked: boolean) => {
      const register = (registry: ModelRegistry) =>
        registry.registerProvider(provider, others)
      const opened = await world({
        checked,
        auth: { [provider]: { type: 'api_key', key: 'own-key' } },
        // Pi puts a models.json entry below another extension's settings.
        models: { [provider]: richModels },
        ...(when === 'before' ? { before: register } : {}),
      })
      if (when === 'after') {
        const { registry } = opened
        register(registry)
        await until(
          () => !!registry.getRegisteredProviderConfig(provider)?.streamSimple,
        )
        await registry.refresh({ allowNetwork: false })
      }
      return opened
    }
    const plain = await run(false)
    const checked = await run(true)
    expect(await known(checked, provider)).toEqual(await known(plain, provider))
    const [main, other] = checked.modelsOf(provider) as [Model<Api>, Model<Api>]
    for (const model of [main, other]) {
      const turn = await checked.send(model)
      expect(turn).toEqual(await plain.send(model))
      expect(turn.sent).toMatchObject([
        {
          headers: {
            'x-other': 'provider-header',
            'x-other-model': 'model-header',
          },
        },
      ])
      expect(turn.sent[0]?.url).toStartWith('https://other.invalid/')
    }
    await checked.withdraw()
    await expectRefused(checked, main)
    expect((await checked.send(other)).sent).toHaveLength(1)
  },
)

test("a later extension's own stream and whole provider are left alone", async () => {
  const run = await world()
  const { registry } = run
  const streamSimple = () => createAssistantMessageEventStream()
  registry.registerProvider('openrouter', {
    ...others,
    api: 'openai-completions',
    streamSimple,
  })
  const whole = { ...registry.getProvider('fireworks'), name: 'Other' }
  registry.registerProvider(
    whole as Parameters<typeof registry.registerProvider>[0] & object,
  )
  // The plugin adds its stream here, which shows that it has looked.
  registry.registerProvider('opencode-go', others)
  await until(
    () => !!registry.getRegisteredProviderConfig('opencode-go')?.streamSimple,
  )
  await Bun.sleep(100)
  expect(registry.getRegisteredProviderConfig('openrouter')?.streamSimple).toBe(
    streamSimple,
  )
  expect(registry.getRegisteredNativeProvider('fireworks')).toBe(whole as never)
})

test('the check returns on every api once another extension unregisters the provider', async () => {
  const provider = 'opencode-go'
  const run = await world({
    auth: { [provider]: { type: 'api_key', key: 'own-key' } },
  })
  const { registry } = run
  const first = registry.getRegisteredNativeProvider(provider)
  expect(first).toBeDefined()
  registry.unregisterProvider(provider)
  await until(() => !!registry.getRegisteredNativeProvider(provider))
  expect(registry.getRegisteredNativeProvider(provider)).not.toBe(first)
  await run.withdraw()
  for (const model of run.perApi(provider)) await expectRefused(run, model)
})
