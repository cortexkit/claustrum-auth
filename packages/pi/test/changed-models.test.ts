// The model list of a provider the vault serves follows what Pi learns while it
// runs from newer pi.dev catalogs (a local server here).
import { expect, onTestFinished, setDefaultTimeout, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { Api, Model, SimpleStreamOptions } from '@earendil-works/pi-ai'
import {
  type ExtensionAPI,
  type ExtensionContext,
  ModelRegistry,
  ModelRuntime,
} from '@earendil-works/pi-coding-agent'
import { supportedProviders } from '../../core/src/providers.ts'
import { setTestEnv } from '../../core/test/env.ts'
import { liveHarness, vaultRowFor } from '../../core/test/fakes.ts'
import { installVaultHost } from '../../core/test/host.ts'
import { createTestCore } from '../../core/test-entry.ts'
import { createPiExtension, placeholderKey } from '../src/extension.ts'
import { agentDir, scratch, until } from './harness.ts'

// Every wait below ends on a condition, so only a computer much slower than any
// in use gets near this.
setDefaultTimeout(120_000)

const ready = 'cortexkit:claustrum-auth:models-ready:v1'

const model = (id: string, api: Api, baseUrl: string) => ({
  id,
  name: id,
  api,
  baseUrl,
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1000,
  maxTokens: 100,
})
// The first is registered through Pi's provider settings, the second, which
// serves several apis, as a whole provider.
const cerebras = {
  provider: 'cerebras',
  added: model('added', 'openai-completions', 'https://api.cerebras.ai/v1'),
}
const go = {
  provider: 'opencode-go',
  added: model('added', 'anthropic-messages', 'https://opencode.ai/zen/go'),
}

async function world(provider: string) {
  const entry = supportedProviders.find(({ hosts }) => hosts.pi === provider)
  if (!entry) throw new Error(`no entry for ${provider}`)
  const vaultRow = vaultRowFor(entry)
  const h = await liveHarness([vaultRow], 'pi')
  installVaultHost(h.client)
  const agent = await agentDir({ enrolled: false, auth: {} })
  setTestEnv('PI_CODING_AGENT_DIR', agent.agent)

  // Pi takes a pi.dev catalog only if it is newer than the one it ships.
  let catalog: unknown[] = []
  let modified = Date.now()
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () =>
      Response.json(catalog, {
        headers: { 'last-modified': new Date(modified).toUTCString() },
      }),
  })
  const runtime = await ModelRuntime.create({
    authPath: agent.authPath,
    modelsPath: path.join(agent.agent, 'models.json'),
    catalogBaseUrl: server.url.origin,
  })
  const registry = new ModelRegistry(runtime)

  const registration = () =>
    registry.getRegisteredNativeProvider(provider) ??
    registry.getRegisteredProviderConfig(provider)
  let changes = 0
  let failing = false
  const handlers: Record<
    string,
    (event: unknown, ctx: unknown) => Promise<void>
  > = {}
  let command: ((args: string, ctx: unknown) => Promise<void>) | undefined
  const pi = {
    on(name: string, handler: (typeof handlers)[string]) {
      handlers[name] = handler
    },
    registerCommand(_name: string, value: { handler: typeof command }) {
      command = value.handler
    },
    registerProvider(...args: unknown[]) {
      if (failing) throw new Error('Pi refused the registration')
      changes++
      registry.registerProvider(
        ...(args as Parameters<typeof registry.registerProvider>),
      )
    },
    unregisterProvider: registry.unregisterProvider.bind(registry),
  } as unknown as ExtensionAPI
  const ids = () =>
    registry
      .getAll()
      .filter((model) => model.provider === provider)
      .map(({ id }) => id)
  // The list a reader gets that asks Pi at each "models ready" notice.
  const announced: string[][] = []
  const context = {
    modelRegistry: registry,
    ui: {
      notify(message: string) {
        if (message === ready) announced.push(ids())
      },
    },
    cwd: process.cwd(),
    sessionManager: { getSessionId: () => 'pi-session' },
  } as unknown as ExtensionContext
  let checks = 0
  const extension = createPiExtension({
    createCore: (options) => {
      const core = createTestCore(options, supportedProviders)
      const consumer = core.consumers.get(provider)
      if (!consumer) throw new Error(`no consumer for ${provider}`)
      const rows = consumer.routingRows.bind(consumer)
      consumer.routingRows = () => {
        checks++
        return rows()
      }
      return core
    },
    table: supportedProviders,
    catalogTrust: {
      enabled: false,
      assertTrusted: () => Promise.reject(new Error()),
    },
    syncIntervalMs: 20,
  })
  const stop = async () => handlers.session_shutdown?.({}, context)
  // A check reads the vault's rows before it looks at the models, so the second
  // read from now on follows a whole check.
  const wholeCheck = async () => {
    const target = checks + 2
    await until(() => checks >= target)
  }
  const start = async () => {
    const before = announced.length
    extension(pi)
    await handlers.session_start?.({}, context)
    await until(() => announced.length > before)
    await wholeCheck()
  }
  onTestFinished(async () => {
    await stop()
    await runtime.dispose()
    await server.stop(true)
  })
  await start()

  return {
    registry,
    runtime,
    registration,
    announced,
    ids,
    wholeCheck,
    changes: () => changes,
    fail(value: boolean) {
      failing = value
    },
    /** Pi loads this catalog from pi.dev for the provider. */
    async publish(...models: unknown[]) {
      catalog = models
      modified += 60_000
      const lastModified = Math.floor(modified / 1000) * 1000
      // Pi drops a download when another refresh starts, as each registration
      // does, so this asks again until Pi has stored the catalog.
      await until(async () => {
        const { errors } = await runtime.refresh({
          allowNetwork: true,
          force: true,
          providers: [provider],
        })
        expect([...errors]).toEqual([])
        const stored = await readFile(
          path.join(agent.agent, 'models-store.json'),
          'utf8',
        ).catch(() => '{}')
        return JSON.parse(stored)[provider]?.lastModified === lastModified
      }, 60_000)
    },
    reload: async () => {
      await stop()
      await start()
    },
    release: () => command?.(`release ${provider}`, context),
    /** Sends a turn, and expects it to carry the vault's key only. */
    async expectServed(id: string) {
      const found = registry.find(provider, id) as Model<Api>
      expect(found).toBeDefined()
      const sent: string[] = []
      const stream = registry.streamSimple(
        found,
        { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] },
        {
          maxRetries: 0,
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            const request = new Request(input, init)
            sent.push(
              JSON.stringify([
                request.url,
                ...Object.entries(Object.fromEntries(request.headers)),
              ]),
            )
            return new Response('{"error":{"message":"teapot"}}', {
              status: 418,
            })
          },
        } as SimpleStreamOptions,
      )
      await stream.result()
      expect(sent).toHaveLength(1)
      expect(sent[0]).toContain(h.secretOf(vaultRow.id))
      expect(sent[0]).not.toContain(placeholderKey(provider))
    },
  }
}

test.each([cerebras, go])(
  'a model Pi learns while the vault serves $provider is offered and served',
  async ({ provider, added }) => {
    const run = await world(provider)
    const before = run.ids()
    const notices = run.announced.length
    expect(before).not.toContain('added')
    await run.publish(added)
    await until(() => run.ids().includes('added'))
    expect(run.ids().sort()).toEqual([...before, 'added'].sort())
    await run.expectServed('added')
    await run.expectServed(before[0] as string)
    // Thalamus reads the list at the notice, once per change.
    await until(() => run.announced.length > notices)
    await run.wholeCheck()
    expect(run.announced.slice(notices)).toEqual([run.ids()])

    // Pi's next catalog no longer has the model.
    await run.publish()
    await until(() => !run.ids().includes('added'))
    expect(run.ids().sort()).toEqual(before.sort())
    await until(() => run.announced.length > notices + 1)
    await run.wholeCheck()
    expect(run.announced.slice(notices + 1)).toEqual([run.ids()])
  },
)

test('a service gets its first model on another api it takes the key for, and none on others', async () => {
  const provider = 'fireworks'
  const run = await world(provider)
  const apis = () =>
    new Set(
      run.registry
        .getAll()
        .filter((model) => model.provider === provider)
        .map(({ api }) => api),
    )
  expect(apis()).not.toContain('openai-responses')
  const base = 'https://api.fireworks.ai/inference/v1'
  await run.publish(
    model('first', 'openai-responses', base),
    model('elsewhere', 'google-generative-ai', base),
  )
  await until(() => run.ids().includes('first'))
  expect(run.ids()).not.toContain('elsewhere')
  await run.expectServed('first')
  await run.publish()
  await until(() => !run.ids().includes('first'))
  expect(apis()).not.toContain('openai-responses')
})

test.each([cerebras, go])(
  'an unchanged list of $provider is not registered again',
  async ({ provider, added }) => {
    const run = await world(provider)
    await run.publish(added)
    await until(() => run.ids().includes('added'))
    await run.wholeCheck()
    const registration = run.registration()
    const changes = run.changes()
    const notices = run.announced.length
    await run.publish(added)
    await run.registry.refresh({ allowNetwork: false })
    await run.wholeCheck()
    await run.wholeCheck()
    expect(run.registration()).toBe(registration)
    expect(run.changes()).toBe(changes)
    expect(run.announced).toHaveLength(notices)
  },
)

test.each([cerebras, go])(
  'a refused registration leaves the last one of $provider in place',
  async ({ provider, added }) => {
    const run = await world(provider)
    const before = run.ids()
    run.fail(true)
    await run.publish(added)
    await run.wholeCheck()
    expect(run.ids()).toEqual(before)
    await run.expectServed(before[0] as string)
    run.fail(false)
    await until(() => run.announced.at(-1)?.includes('added') === true)
    await run.expectServed('added')
  },
)

test.each([cerebras, go])(
  'a registration of $provider by another extension is left alone',
  async ({ provider, added }) => {
    const run = await world(provider)
    run.registry.registerProvider(provider, {
      baseUrl: 'https://other.invalid/v1',
    })
    const registration = run.registration()
    await run.publish(added)
    await run.wholeCheck()
    expect(run.registration()).toBe(registration)
  },
)

test.each([cerebras, go])(
  'the list of $provider still follows Pi after a reload, and is its own again after a release',
  async ({ provider, added }) => {
    const run = await world(provider)
    await run.reload()
    await run.publish(added)
    await until(() => run.ids().includes('added'))
    await run.expectServed('added')

    await run.release()
    const plain = await ModelRuntime.create({
      modelsPath: null,
      authPath: path.join(await scratch('pi-plain'), 'auth.json'),
    })
    const listed = plain.getModels(provider).map(({ id }) => id)
    await plain.dispose()
    expect(run.ids().sort()).toEqual([...listed, 'added'].sort())
  },
)
