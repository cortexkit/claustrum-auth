import { expect, test } from 'bun:test'
import type {
  ExtensionAPI,
  ExtensionContext,
} from '@earendil-works/pi-coding-agent'
import { setTestEnv } from '../../core/test/env.ts'
import { harness, row } from '../../core/test/fakes.ts'
import { fakeFirstRosterClock } from '../../core/test/first-roster-fixture.ts'
import { installVaultHost } from '../../core/test/host.ts'
import { createTestCore } from '../../core/test-entry.ts'
import { createPiExtension } from '../src/extension.ts'
import { agentDir, until } from './harness.ts'
import { waitForPlaceholder } from './scenario.ts'

const pending = 'cortexkit:claustrum-auth:models-pending:v1'
const ready = 'cortexkit:claustrum-auth:models-ready:v1'
const provider = 'fixture-a'

async function modelsPi(
  options: {
    hosted?: boolean
    rows?: ReturnType<typeof row>[]
    beforeList?: () => Promise<void>
    beforeRefresh?: () => Promise<void>
    notify?: () => void
  } = {},
) {
  const hosted = options.hosted ?? true
  const rows = options.rows ?? []
  const h = await harness(rows)
  const list = h.client.listScoped.bind(h.client)
  const events: string[] = []
  const notices: [string, string][] = []
  h.client.listScoped = async (...args) => {
    events.push('discovery')
    await options.beforeList?.()
    return list(...args)
  }
  if (hosted) installVaultHost(h.client)
  else setTestEnv('CORTEXKIT_VAULT_HOST', undefined)
  const agent = await agentDir({
    enrolled: !hosted,
    auth: {},
    ...(!hosted ? { flags: { [provider]: { consented: true } } } : {}),
  })
  setTestEnv('PI_CODING_AGENT_DIR', agent.agent)
  const handlers: Record<
    string,
    (event: unknown, ctx: unknown) => Promise<void>
  > = {}
  const pi = {
    on(name: string, handler: (event: unknown, ctx: unknown) => Promise<void>) {
      handlers[name] = handler
    },
    registerCommand() {},
    registerProvider(_provider: string, config: { models?: unknown[] }) {
      events.push(config.models ? 'owned registration' : 'registration')
    },
  } as unknown as ExtensionAPI
  const ctx = {
    modelRegistry: {
      getAll: () => [{ provider, id: 'm', api: 'openai-completions' }],
      async refresh() {
        events.push('refresh started')
        await options.beforeRefresh?.()
        events.push('refresh finished')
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
    createCore(built) {
      const core = createTestCore({ ...built, connect: async () => h.client })
      const consumer = core.consumers.get(provider)
      if (!consumer) throw new Error(`Missing ${provider} consumer`)
      const routingRows = consumer.routingRows.bind(consumer)
      consumer.routingRows = () => {
        syncs++
        return routingRows()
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
    async changeRoster() {
      if (!runtimeCore) throw new Error('Pi did not start')
      rows.push(row('added'))
      await runtimeCore.hub.refresh()
    },
    async waitForSyncs(count: number) {
      const target = syncs + count
      await until(() => syncs >= target)
    },
  }
}

test('hosted Pi sends pending before discovery and ready after activation refresh', async () => {
  const gate = Promise.withResolvers<void>()
  const pi = await modelsPi({
    rows: [row('initial')],
    beforeRefresh: () => gate.promise,
  })
  try {
    await pi.start()
    expect(pi.notices).toEqual([[pending, 'info']])
    await until(() => pi.events.includes('refresh started'))
    expect(pi.notices).toEqual([[pending, 'info']])
    gate.resolve()
    await until(() => pi.notices.length >= 2)
    await pi.waitForSyncs(2)
    expect(pi.events).toEqual([
      'registration',
      pending,
      'discovery',
      'owned registration',
      'refresh started',
      'refresh finished',
      ready,
    ])
    expect(pi.notices).toEqual([
      [pending, 'info'],
      [ready, 'info'],
    ])
    await waitForPlaceholder(pi.agent.authPath, provider)
  } finally {
    gate.resolve()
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
    await pi.changeRoster()
    await until(() => pi.notices.length >= 3)
    await pi.waitForSyncs(2)
    expect(pi.notices).toEqual([
      [pending, 'info'],
      [ready, 'info'],
      [ready, 'info'],
    ])
    expect(pi.events.slice(-4)).toEqual([
      'owned registration',
      'refresh started',
      'refresh finished',
      ready,
    ])
  } finally {
    await pi.stop()
  }
})

test('non-hosted Pi sends neither models signal even when a provider activates', async () => {
  const pi = await modelsPi({ hosted: false, rows: [row('initial')] })
  try {
    await pi.start()
    await until(() => pi.events.includes('refresh finished'))
    await pi.waitForSyncs(2)
    expect(pi.notices).toEqual([])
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
