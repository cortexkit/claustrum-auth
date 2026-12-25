import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  ExtensionAPI,
  ExtensionContext,
} from '@earendil-works/pi-coding-agent'
import { setTestEnv } from '../../core/test/env.ts'
import { harness, row } from '../../core/test/fakes.ts'
import { fakeTimers } from '../../core/test/first-roster-fixture.ts'
import { createTestCore } from '../../core/test-entry.ts'
import { createPiExtension } from '../src/extension.ts'
import { emptyRegistry } from './fake-registry.ts'
import {
  type AgentOptions,
  agentDir,
  placeholderOf,
  readAuth,
  until,
} from './harness.ts'

const provider = 'fixture-a'
const progress = 'Checking the Claustrum vault…'
const timedOut = (command: string) =>
  `The Claustrum vault didn't answer in time. Nothing changed. Run ${command} again.`
const login = { [provider]: { type: 'api_key', key: 'user-key' } }

// An enrolled Pi whose vault list, consent prompt and model registry each
// wait for the gate a test gives them.
async function waitingPi(
  options: {
    agent?: AgentOptions
    list?: Promise<void>
    consent?: Promise<void>
    registry?: Promise<void>
  } = {},
) {
  const h = await harness([row('a')])
  const list = h.client.listScoped.bind(h.client)
  const lists = { total: 0, running: 0, most: 0 }
  h.client.listScoped = async (...args) => {
    lists.total++
    lists.most = Math.max(lists.most, ++lists.running)
    try {
      await options.list
      return await list(...args)
    } finally {
      lists.running--
    }
  }
  setTestEnv('CORTEXKIT_VAULT_HOST', undefined)
  const agent = await agentDir({
    enrolled: true,
    auth: login,
    ...options.agent,
  })
  setTestEnv('PI_CODING_AGENT_DIR', agent.agent)
  const clock = fakeTimers()
  const notices: string[] = []
  let confirms = 0
  const handlers: Record<
    string,
    (event: unknown, ctx: unknown) => Promise<void>
  > = {}
  let command: ((args: string, ctx: unknown) => Promise<void>) | undefined
  const pi = {
    on(name: string, handler: (event: unknown, ctx: unknown) => Promise<void>) {
      handlers[name] = handler
    },
    registerCommand(_name: string, value: { handler: typeof command }) {
      command = value.handler
    },
    registerProvider() {},
    unregisterProvider() {},
  } as unknown as ExtensionAPI
  const ctx = {
    modelRegistry: {
      ...emptyRegistry,
      getAll: () => [{ provider, id: 'm', api: 'openai-completions' }],
      refresh: () => options.registry ?? Promise.resolve(),
    },
    ui: {
      notify: (message: string) => notices.push(message),
      async confirm() {
        confirms++
        await options.consent
        return true
      },
    },
  } as unknown as ExtensionContext
  createPiExtension({
    createCore: (built) =>
      createTestCore({ ...built, connect: async () => h.client }),
    waitClock: clock,
  })(pi)
  return {
    agent,
    clock,
    lists,
    notices,
    confirms: () => confirms,
    start: () => handlers.session_start?.({}, ctx),
    stop: () => handlers.session_shutdown?.({}, ctx),
    run: async (args: string) => command?.(args, ctx),
    async unchanged() {
      expect(await readAuth(agent.authPath)).toEqual(login)
      expect(existsSync(path.join(agent.state, 'pi-activation.json'))).toBe(
        false,
      )
    },
  }
}

test('Pi use shows progress, stops at the limit, and a second use joins the same vault reading', async () => {
  const list = Promise.withResolvers<void>()
  const pi = await waitingPi({ list: list.promise })
  try {
    await pi.start()
    const first = pi.run(`use ${provider}`)
    await until(() => pi.lists.total === 1)
    pi.clock.advance(999)
    expect(pi.notices).toEqual([])
    pi.clock.advance(1)
    expect(pi.notices).toEqual([progress])
    pi.clock.advance(18_999)
    expect(pi.notices).toEqual([progress])
    pi.clock.advance(1)
    await first
    const stopped = [progress, timedOut(`/claustrum use ${provider}`)]
    expect(pi.notices).toEqual(stopped)
    expect(pi.clock.pending()).toBe(0)
    await pi.unchanged()

    const second = pi.run(`use ${provider}`)
    expect(pi.lists.total).toBe(1)
    list.resolve()
    await second
    expect(pi.lists.most).toBe(1)
    expect(pi.confirms()).toBe(1)
    expect(pi.notices).toHaveLength(3)
    expect(pi.notices[2]).toContain(`${provider} now uses keys from`)
    expect((await readAuth(pi.agent.authPath))[provider]?.key).toBe(
      placeholderOf(provider),
    )
    expect(pi.clock.pending()).toBe(0)
  } finally {
    list.resolve()
    await pi.stop()
  }
})

test('a Pi use past its limit changes nothing and prints nothing once the vault answers', async () => {
  const list = Promise.withResolvers<void>()
  const pi = await waitingPi({ list: list.promise })
  try {
    await pi.start()
    const command = pi.run(`use ${provider}`)
    pi.clock.advance(20_000)
    await command
    const stopped = [progress, timedOut(`/claustrum use ${provider}`)]
    expect(pi.notices).toEqual(stopped)
    list.resolve()
    // The view joins the reading and every queued slot change, so a late
    // activation would have shown itself by the time it is printed.
    await pi.run('status')
    expect(pi.notices).toHaveLength(3)
    expect(pi.notices[2]).toContain(
      `${provider}: available, 1 vault account(s)`,
    )
    expect(pi.notices.slice(0, 2)).toEqual(stopped)
    expect(pi.confirms()).toBe(0)
    await pi.unchanged()
  } finally {
    list.resolve()
    await pi.stop()
  }
})

test('Pi views stop at the limit and name the view to run again', async () => {
  const list = Promise.withResolvers<void>()
  const pi = await waitingPi({ list: list.promise })
  try {
    await pi.start()
    for (const [args, again] of [
      ['status', '/claustrum status'],
      ['', '/claustrum'],
    ] as const) {
      pi.notices.length = 0
      const command = pi.run(args)
      pi.clock.advance(1_000)
      expect(pi.notices).toEqual([progress])
      pi.clock.advance(19_000)
      await command
      expect(pi.notices).toEqual([progress, timedOut(again)])
    }
  } finally {
    list.resolve()
    await pi.stop()
  }
})

test('a Pi release that times out while the session starts releases nothing', async () => {
  // Pi has left the vault, so startup clears the placeholder and then waits
  // for the model registry.
  const registry = Promise.withResolvers<void>()
  const pi = await waitingPi({
    registry: registry.promise,
    agent: {
      enrolled: false,
      auth: { [provider]: { type: 'api_key', key: placeholderOf(provider) } },
      flags: { [provider]: { consented: true, released: false } },
    },
  })
  const flags = async () =>
    JSON.parse(
      await readFile(path.join(pi.agent.state, 'pi-activation.json'), 'utf8'),
    ).providers[provider]
  const started = pi.start()
  try {
    const command = pi.run(`release ${provider}`)
    pi.clock.advance(20_000)
    await command
    const stopped = [progress, timedOut(`/claustrum release ${provider}`)]
    expect(pi.notices).toEqual(stopped)
    registry.resolve()
    await started
    await pi.run('status')
    expect(pi.notices).toHaveLength(3)
    expect(await flags()).toEqual({ consented: true, released: false })
    await pi.run(`release ${provider}`)
    expect(await flags()).toEqual({ consented: true, released: true })
  } finally {
    registry.resolve()
    await started
    await pi.stop()
  }
})

test('a Pi command the vault answers quickly prints only its result, and consent has no limit', async () => {
  const consent = Promise.withResolvers<void>()
  const pi = await waitingPi({ consent: consent.promise })
  try {
    await pi.start()
    await pi.run('status')
    expect(pi.notices).toHaveLength(1)
    expect(pi.notices[0]).toContain('claustrum-auth: vault mode on')
    expect(pi.clock.pending()).toBe(0)

    const command = pi.run(`use ${provider}`)
    await until(() => pi.confirms() === 1)
    expect(pi.clock.pending()).toBe(0)
    pi.clock.advance(60_000)
    expect(pi.notices).toHaveLength(1)
    consent.resolve()
    await command
    expect(pi.notices).toHaveLength(2)
    expect(pi.notices[1]).toContain(`${provider} now uses keys from`)
  } finally {
    consent.resolve()
    await pi.stop()
  }
})

test('Pi shutdown clears the timers of a waiting command', async () => {
  const list = Promise.withResolvers<void>()
  const pi = await waitingPi({ list: list.promise })
  try {
    await pi.start()
    const command = pi.run('status')
    expect(pi.clock.pending()).toBe(2)
    const stopped = pi.stop()
    expect(pi.clock.pending()).toBe(0)
    list.resolve()
    await Promise.all([command, stopped])
    expect(pi.notices).toEqual([])
  } finally {
    list.resolve()
  }
})
