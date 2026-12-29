import { expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { hostEnrollmentPaths } from '@cortexkit/common-auth/claustrum'
import type {
  ExtensionAPI,
  ExtensionContext,
} from '@earendil-works/pi-coding-agent'
import { setTestEnv } from '../../core/test/env.ts'
import { harness, row } from '../../core/test/fakes.ts'
import { fakeFirstRosterClock } from '../../core/test/first-roster-fixture.ts'
import { installVaultHost } from '../../core/test/host.ts'
import { createTestCore, fixtureEntries } from '../../core/test-entry.ts'
import { createPiExtension, placeholderKey } from '../src/extension.ts'
import { emptyRegistry } from './fake-registry.ts'
import { agentDir, until } from './harness.ts'
import { waitForPlaceholder } from './scenario.ts'

const pending = 'cortexkit:claustrum-auth:models-pending:v1'
const ready = 'cortexkit:claustrum-auth:models-ready:v1'
const provider = 'fixture-a'

async function modelsPi(
  options: {
    hosted?: boolean
    saved?: boolean
    rows?: ReturnType<typeof row>[]
    beforeList?: () => Promise<void>
    beforeRefresh?: (allowNetwork: boolean | undefined) => Promise<void>
    notify?: () => void
  } = {},
) {
  const hosted = options.hosted ?? true
  const rows = options.rows ?? []
  const h = await harness(rows)
  const list = h.client.listScoped.bind(h.client)
  const events: string[] = []
  const notices: [string, string][] = []
  if (hosted) installVaultHost(h.client)
  else setTestEnv('CORTEXKIT_VAULT_HOST', undefined)
  const agent = await agentDir({
    enrolled: !hosted,
    auth: {},
    ...(!hosted ? { flags: { [provider]: { consented: true } } } : {}),
  })
  setTestEnv('PI_CODING_AGENT_DIR', agent.agent)
  if (options.saved) {
    const earlier = createTestCore({
      facts: { host: 'pi', catalog: [provider] },
      stateDir: agent.state,
      tokenPath: hostEnrollmentPaths({ stateDir: agent.state, host: 'pi' })
        .tokenPath,
      connect: async () => h.client,
    })
    try {
      await earlier.hub.refresh()
    } finally {
      await earlier.hub.dispose()
    }
  }
  h.client.listScoped = async (...args) => {
    events.push('discovery')
    await options.beforeList?.()
    return list(...args)
  }
  const handlers: Record<
    string,
    (event: unknown, ctx: unknown) => Promise<void>
  > = {}
  let stream:
    | ((
        model: unknown,
        context: unknown,
        options: unknown,
      ) => AsyncIterable<unknown>)
    | undefined
  const pi = {
    on(name: string, handler: (event: unknown, ctx: unknown) => Promise<void>) {
      handlers[name] = handler
    },
    registerCommand() {},
    registerProvider(
      id: string,
      config: { models?: unknown[]; streamSimple?: typeof stream },
    ) {
      events.push(config.models ? 'owned registration' : 'registration')
      if (id === provider) stream = config.streamSimple
    },
  } as unknown as ExtensionAPI
  const ctx = {
    modelRegistry: {
      ...emptyRegistry,
      getAll: () => [{ provider, id: 'm', api: 'openai-completions' }],
      async refresh({ allowNetwork }: { allowNetwork?: boolean } = {}) {
        const refresh = `refresh (allowNetwork: ${allowNetwork})`
        events.push(`${refresh} started`)
        try {
          await options.beforeRefresh?.(allowNetwork)
        } finally {
          events.push(`${refresh} finished`)
        }
      },
    },
    ui: {
      notify(message: string, level: string) {
        events.push(message)
        notices.push([message, level])
        options.notify?.()
      },
    },
  } as unknown as ExtensionContext
  let runtimeCore: ReturnType<typeof createTestCore> | undefined
  let syncs = 0
  createPiExtension({
    ...(options.saved ? { table: [fixtureEntries[0]] } : {}),
    createCore(built) {
      const core = createTestCore({ ...built, connect: async () => h.client })
      const consumer = core.consumers.get(provider)
      if (!consumer) throw new Error(`Missing ${provider} consumer`)
      const snapshot = consumer.snapshot.bind(consumer)
      consumer.snapshot = () => {
        syncs++
        return snapshot()
      }
      runtimeCore = core
      return core
    },
    syncIntervalMs: 20,
  })(pi)
  return {
    agent,
    events,
    notices,
    start: () => handlers.session_start?.({}, ctx),
    stop: () => handlers.session_shutdown?.({}, ctx),
    saved: () => runtimeCore?.consumers.get(provider)?.snapshot()?.saved,
    async send() {
      if (!stream) throw new Error('Pi did not install the provider stream')
      const sent: (string | null)[] = []
      for await (const _event of stream(
        {
          provider,
          id: 'm',
          api: 'openai-completions',
          baseUrl: 'https://fixture.invalid/v1',
          input: ['text'],
          output: ['text'],
        },
        { messages: [] },
        {
          apiKey: placeholderKey(provider),
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            sent.push(new Request(input, init).headers.get('authorization'))
            return new Response('not a stream')
          },
        },
      )) {
      }
      return sent
    },
    async changeRoster(...next: ReturnType<typeof row>[]) {
      if (!runtimeCore) throw new Error('Pi did not start')
      rows.splice(0, rows.length, ...next)
      await runtimeCore.hub.refresh()
    },
    async waitForSyncs(count: number) {
      const target = syncs + count
      await until(() => syncs >= target)
    },
  }
}

test('hosted Pi sends pending before discovery and ready after ordered local refresh', async () => {
  const activation = Promise.withResolvers<void>()
  const local = Promise.withResolvers<void>()
  const pi = await modelsPi({
    rows: [row('initial')],
    beforeRefresh: (allowNetwork) =>
      allowNetwork === false ? local.promise : activation.promise,
  })
  try {
    await pi.start()
    expect(pi.notices).toEqual([[pending, 'info']])
    await until(() =>
      pi.events.includes('refresh (allowNetwork: undefined) started'),
    )
    expect(pi.notices).toEqual([[pending, 'info']])
    activation.resolve()
    await until(
      () =>
        pi.events.includes('refresh (allowNetwork: false) started') ||
        pi.notices.length >= 2,
    )
    expect(pi.events).toEqual([
      'registration',
      pending,
      'discovery',
      'owned registration',
      'refresh (allowNetwork: undefined) started',
      'refresh (allowNetwork: undefined) finished',
      'refresh (allowNetwork: false) started',
    ])
    expect(pi.notices).toEqual([[pending, 'info']])
    local.resolve()
    await until(() => pi.notices.length >= 2)
    await pi.waitForSyncs(2)
    expect(pi.events.slice(-2)).toEqual([
      'refresh (allowNetwork: false) finished',
      ready,
    ])
    expect(pi.notices).toEqual([
      [pending, 'info'],
      [ready, 'info'],
    ])
    await waitForPlaceholder(pi.agent.authPath, provider)
  } finally {
    activation.resolve()
    local.resolve()
    await pi.stop()
  }
})

test('hosted Pi signals an empty roster, then once for an added routable provider', async () => {
  const pi = await modelsPi()
  try {
    await pi.start()
    await until(() => pi.notices.length >= 2)
    await pi.waitForSyncs(2)
    expect(pi.notices).toEqual([
      [pending, 'info'],
      [ready, 'info'],
    ])
    expect(pi.events).not.toContain('owned registration')
    await pi.changeRoster(row('added'))
    await until(() => pi.notices.length >= 3)
    await pi.waitForSyncs(2)
    expect(pi.notices).toEqual([
      [pending, 'info'],
      [ready, 'info'],
      [ready, 'info'],
    ])
    expect(pi.events.slice(-6)).toEqual([
      'owned registration',
      'refresh (allowNetwork: undefined) started',
      'refresh (allowNetwork: undefined) finished',
      'refresh (allowNetwork: false) started',
      'refresh (allowNetwork: false) finished',
      ready,
    ])
  } finally {
    await pi.stop()
  }
})

test('hosted Pi sends ready after a local refresh for a removed routable provider', async () => {
  const pi = await modelsPi({ rows: [row('initial')] })
  try {
    await pi.start()
    await until(() => pi.notices.length >= 2)
    await waitForPlaceholder(pi.agent.authPath, provider)
    const beforeRemoval = pi.events.length
    await pi.changeRoster()
    await pi.waitForSyncs(2)
    expect(pi.events.slice(beforeRemoval)).toEqual([
      'discovery',
      'refresh (allowNetwork: false) started',
      'refresh (allowNetwork: false) finished',
      ready,
    ])
    expect(pi.notices).toEqual([
      [pending, 'info'],
      [ready, 'info'],
      [ready, 'info'],
    ])
  } finally {
    await pi.stop()
  }
})

test('non-hosted Pi sends neither models signal nor an extra refresh on activation', async () => {
  const pi = await modelsPi({ hosted: false, rows: [row('initial')] })
  try {
    await pi.start()
    await until(() =>
      pi.events.includes('refresh (allowNetwork: undefined) finished'),
    )
    await pi.waitForSyncs(2)
    expect(pi.notices).toEqual([])
    expect(pi.events).toEqual([
      'registration',
      'discovery',
      'owned registration',
      'refresh (allowNetwork: undefined) started',
      'refresh (allowNetwork: undefined) finished',
    ])
  } finally {
    await pi.stop()
  }
})

test('hosted Pi sends ready on refresh failure and once more when an unchanged sync recovers', async () => {
  let registryAvailable = false
  let attempts = 0
  const pi = await modelsPi({
    async beforeRefresh(allowNetwork) {
      if (allowNetwork !== false) return
      attempts++
      if (!registryAvailable) throw new Error('registry unavailable')
    },
  })
  try {
    await pi.start()
    await until(() => pi.notices.length >= 2)
    const firstReady = pi.events.indexOf(ready)
    expect(pi.events.slice(firstReady - 2, firstReady + 1)).toEqual([
      'refresh (allowNetwork: false) started',
      'refresh (allowNetwork: false) finished',
      ready,
    ])
    await until(() => attempts >= 3)
    expect(pi.notices).toEqual([
      [pending, 'info'],
      [ready, 'info'],
    ])

    registryAvailable = true
    await until(() => pi.notices.length >= 3)
    const recovered = attempts
    await pi.waitForSyncs(2)
    expect(attempts).toBe(recovered)
    expect(pi.events.slice(-3)).toEqual([
      'refresh (allowNetwork: false) started',
      'refresh (allowNetwork: false) finished',
      ready,
    ])
    expect(pi.notices).toEqual([
      [pending, 'info'],
      [ready, 'info'],
      [ready, 'info'],
    ])
  } finally {
    await pi.stop()
  }
})

test('hosted Pi pairs pending with ready when vault discovery rejects even if notify throws', async () => {
  const list = Promise.withResolvers<void>()
  const pi = await modelsPi({
    beforeList: () => list.promise,
    notify() {
      throw new Error('notification failed')
    },
  })
  try {
    await pi.start()
    expect(pi.notices).toEqual([[pending, 'info']])
    await until(() => pi.events.includes('discovery'))
    list.reject(new Error('vault unavailable'))
    await until(() => pi.notices.length >= 2)
    await pi.waitForSyncs(2)
    expect(pi.notices).toEqual([
      [pending, 'info'],
      [ready, 'info'],
    ])
  } finally {
    list.resolve()
    await pi.stop()
  }
})

test('hosted Pi pairs pending with ready at the first-roster deadline even if discovery hangs', async () => {
  const clock = fakeFirstRosterClock()
  const list = Promise.withResolvers<void>()
  const pi = await modelsPi({ beforeList: () => list.promise })
  try {
    await pi.start()
    await until(() => pi.events.includes('discovery'))
    expect(clock.pending()).toBe(1)
    clock.advance(1_999)
    expect(clock.pending()).toBe(1)
    expect(pi.notices).toEqual([[pending, 'info']])
    clock.advance(1)
    await until(() => pi.notices.length >= 2)
    await pi.waitForSyncs(2)
    expect(pi.notices).toEqual([
      [pending, 'info'],
      [ready, 'info'],
    ])
    list.resolve()
    await pi.waitForSyncs(2)
    expect(pi.notices).toEqual([
      [pending, 'info'],
      [ready, 'info'],
    ])
  } finally {
    list.resolve()
    await pi.stop()
  }
})

test('hosted Pi routes a saved key but the deadline unblocks models independently of the saved list', async () => {
  const clock = fakeFirstRosterClock()
  const entered = Promise.withResolvers<void>()
  const list = Promise.withResolvers<void>()
  const pi = await modelsPi({
    saved: true,
    rows: [row('saved')],
    beforeList: () => {
      entered.resolve()
      return list.promise
    },
  })
  try {
    await pi.start()
    await entered.promise
    expect(pi.saved()).toBe(true)
    expect(await pi.send()).toEqual(['Bearer secret-saved-1'])
    expect(pi.notices).toEqual([[pending, 'info']])
    expect(pi.events).not.toContain('owned registration')
    expect(JSON.parse(await readFile(pi.agent.authPath, 'utf8'))).toEqual({})
    clock.advance(2_000)
    await until(() => pi.notices.length >= 2)
    expect(pi.notices).toEqual([
      [pending, 'info'],
      [ready, 'info'],
    ])
    expect(pi.saved()).toBe(true)
    expect(pi.events).not.toContain('owned registration')
    expect(JSON.parse(await readFile(pi.agent.authPath, 'utf8'))).toEqual({})
    list.resolve()
    await waitForPlaceholder(pi.agent.authPath, provider)
    expect(pi.saved()).not.toBe(true)
    expect(pi.events).toContain('owned registration')
  } finally {
    list.resolve()
    await pi.stop()
  }
})
