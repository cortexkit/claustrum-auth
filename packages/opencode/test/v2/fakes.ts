// A fake OpenCode 2 host context and a fake vault for the server entry's
// unit tests. The host fake only does what the installer and the login
// registration call: hook registration, transforms, the catalog read and an
// event stream that stays open until disposal.
import { onTestFinished } from 'bun:test'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import type { ScopedInventoryRow } from '@cortexkit/claustrum-client'
import {
  ClaustrumCredentialError,
  type ClaustrumScopedClient,
  hostEnrollmentPaths,
  vaultAuthority,
} from '@cortexkit/common-auth/claustrum'
import { writeJsonAtomic } from '@cortexkit/common-auth/fs'
import { installVaultHost } from '../../../core/test/host.ts'
import { deferTestTiming, testTiming } from '../../../core/test/phase-timing.ts'
import { apiKeyRow } from '../../../core/test/vault-rows.ts'
import {
  createTestCore,
  fixtureEntries,
  type ProviderEntry,
} from '../../../core/test-entry.ts'
import { type ServerDeps, setupServer } from '../../src/v2/setup.ts'
import { scratchRoot } from '../scratch-root.ts'

const cleanup: (() => Promise<unknown>)[] = []
// Every scratch folder this helper created that has not been removed yet.
const liveDirs = new Set<string>()
let armed = false

/**
 * Runs `close` when the current test finishes, pass or fail.
 *
 * `bun test` loads this module once for all the test files of a run, so an
 * `afterEach` at the top of this file would be attached only to the first
 * file that imported it, and every later file would leave its scratch
 * folders behind with its servers undisposed. `onTestFinished` attaches to
 * whichever test is running, in any file.
 */
function afterThisTest(close: () => Promise<unknown>) {
  if (!armed) {
    const finishTiming = deferTestTiming()
    onTestFinished(async () => {
      armed = false
      for (const close of cleanup.splice(0).reverse()) await close()
      const left = [...liveDirs]
      if (left.length)
        throw new Error(`scratch folder left behind (${left.join(', ')})`)
      finishTiming()
    })
    armed = true
    // A scratch folder still present when a test starts outlived the test
    // that created it: remove it with this test's cleanup, and fail this
    // test.
    const leaked = [...liveDirs]
    if (leaked.length) {
      cleanup.push(...leaked.map((dir) => () => removeScratch(dir)), close)
      throw new Error(
        `scratch folder from an earlier test is still present (${leaked.join(', ')})`,
      )
    }
  }
  cleanup.push(close)
}

async function removeScratch(dir: string) {
  await rm(dir, { recursive: true, force: true })
  liveDirs.delete(dir)
}

export const origin = 'https://fixture.invalid'

export const table: readonly ProviderEntry[] = fixtureEntries.map((entry) => ({
  ...entry,
  origins: [origin],
}))

export function row(
  id: string,
  overrides: Partial<ScopedInventoryRow> = {},
): ScopedInventoryRow {
  return apiKeyRow(id, ['fixture-a'], {
    accountId: `listed-${id}`,
    ...overrides,
  })
}

type Hook = (draft: never) => unknown
interface Registered {
  callback: Hook
  providerID?: string
}

export interface FakeHost {
  ctx: Parameters<typeof setupServer>[0]
  hooks: Map<string, Registered[]>
  eventSubscriptions: (readonly string[] | undefined)[]
  commands: Map<
    string,
    {
      execute(input: {
        sessionID: string
        prompt: { text: string }
      }): Promise<void>
    }
  >
  synthetic: { sessionID: string; text: string; resume: boolean }[]
  selected: Map<
    string,
    { type: 'oauth'; access: string } | { type: 'key'; key: string }
  >
  /** OAuth methods registered per integration, by method id. */
  methods: Map<
    string,
    {
      integrationID: string
      method: { id: string }
      authorize: (answer: unknown) => Promise<{ callback: Promise<unknown> }>
    }
  >
  /** How often the plugin asked the host to rebuild its providers. */
  reloads: () => number
  dispose(): void
}

export interface CatalogRecord {
  id: string
  integrationID?: string
  /** Settings the host's own plugins set, before this plugin's transform. */
  settings?: Record<string, unknown>
  /** The person's configured settings, which the host applies last. */
  configured?: Record<string, unknown>
}

export function fakeHost(catalog: readonly CatalogRecord[]): FakeHost {
  const hooks = new Map<string, Registered[]>()
  const eventSubscriptions: FakeHost['eventSubscriptions'] = []
  const commands: FakeHost['commands'] = new Map()
  const synthetic: FakeHost['synthetic'] = []
  const selected: FakeHost['selected'] = new Map()
  const methods: FakeHost['methods'] = new Map()
  const providerTransforms = new Set<(editor: unknown) => void>()
  let reloads = 0
  // The host rebuilds its providers from the catalog on every read.
  const settingsOf = (record: CatalogRecord) => {
    const info = { id: record.id, settings: record.settings }
    const editor = {
      list: () => [{ provider: info, models: new Map() }],
      get: (id: string) =>
        id === record.id ? { provider: info, models: new Map() } : undefined,
      add: () => {},
      update: (_id: string, update: (value: typeof info) => void) =>
        update(info),
    }
    for (const transform of providerTransforms) transform(editor)
    return info.settings || record.configured
      ? { ...info.settings, ...record.configured }
      : undefined
  }
  const abort = new AbortController()
  const registration = (remove: () => void) => ({
    dispose: async () => remove(),
  })
  const ctx = {
    command: {
      transform: async (callback: (editor: unknown) => void) => {
        const names: string[] = []
        callback({
          add(definition: { name: string; execute: never }) {
            names.push(definition.name)
            commands.set(definition.name, definition)
          },
        })
        return registration(() => {
          for (const name of names) commands.delete(name)
        })
      },
    },
    session: {
      synthetic: async (input: FakeHost['synthetic'][number]) => {
        synthetic.push(input)
      },
      hook: async (
        name: string,
        callback: Hook,
        options?: { providerID?: string },
      ) => {
        const entry = { callback, providerID: options?.providerID }
        const list = hooks.get(name) ?? []
        list.push(entry)
        hooks.set(name, list)
        return registration(() => list.splice(list.indexOf(entry), 1))
      },
    },
    event: {
      subscribe: (options?: { types?: readonly string[] }) => {
        eventSubscriptions.push(options?.types)
        return {
          async *[Symbol.asyncIterator]() {
            await new Promise<void>((resolve) =>
              abort.signal.addEventListener('abort', () => resolve(), {
                once: true,
              }),
            )
          },
        }
      },
    },
    integration: {
      connection: {
        active: async (provider: string) =>
          selected.has(provider)
            ? { type: 'credential', label: 'renamed login', id: provider }
            : undefined,
        resolve: async (connection: { id: string }) =>
          selected.get(connection.id),
      },
      transform: async (callback: (editor: unknown) => void) => {
        const added: string[] = []
        callback({
          method: {
            update: (implementation: {
              integrationID: string
              method: { id: string; type: string }
              authorize: never
            }) => {
              if (implementation.method.type !== 'oauth') return
              const key = `${implementation.integrationID}:${implementation.method.id}`
              methods.set(key, implementation as never)
              added.push(key)
            },
          },
        })
        return registration(() => {
          for (const key of added) methods.delete(key)
        })
      },
    },
    provider: {
      transform: async (callback: (editor: unknown) => void) => {
        providerTransforms.add(callback)
        return registration(() => providerTransforms.delete(callback))
      },
      get: async ({ providerID }: { providerID: string }) => {
        const record = catalog.find((entry) => entry.id === providerID)
        if (!record) throw new Error(`Provider not found: ${providerID}`)
        const settings = settingsOf(record)
        return {
          location: {},
          data: {
            id: record.id,
            ...(settings ? { settings } : {}),
            ...(record.integrationID
              ? { integrationID: record.integrationID }
              : {}),
          },
        }
      },
      reload: async () => {
        reloads++
      },
      list: async () => {
        const editor = {
          list: () =>
            catalog.map((record) => ({
              provider: {
                id: record.id,
                ...(record.integrationID
                  ? { integrationID: record.integrationID }
                  : {}),
              },
              models: new Map(),
            })),
        }
        for (const transform of providerTransforms) transform(editor)
        return []
      },
    },
  } as unknown as FakeHost['ctx']
  return {
    ctx,
    hooks,
    eventSubscriptions,
    methods,
    commands,
    synthetic,
    selected,
    reloads: () => reloads,
    dispose: () => abort.abort(),
  }
}

/** Runs every callback of a hook for a provider, as the host does. */
export async function trigger<T extends object>(
  host: FakeHost,
  name: string,
  draft: T & { model: { providerID: string } },
): Promise<T> {
  for (const hook of host.hooks.get(name) ?? []) {
    if (hook.providerID && hook.providerID !== draft.model.providerID) continue
    await testTiming().phase(`host/provider ${name}`, () =>
      (hook.callback as (draft: T) => unknown)(draft),
    )
  }
  return draft
}

export interface FakeVault {
  rows: ScopedInventoryRow[]
  reads: string[]
  reports: Parameters<ClaustrumScopedClient['reportAuthFailureScoped']>[0][]
  lists: number
  connects: number
  mode: 'vault' | 'local'
  offline: boolean
  refreshFailures: number
  /** Served account ids that differ from the listing (for class B). */
  served: Map<string, string | undefined>
  version: number
}

export async function startServer(
  options: {
    rows?: ScopedInventoryRow[]
    reuseStateDir?: string
    refuseAbsentKeys?: boolean
    catalog?: readonly CatalogRecord[]
    offline?: boolean
    mode?: 'vault' | 'local'
    hosted?: 'missing' | 'relay'
    table?: readonly ProviderEntry[]
    now?: () => number
    fetchHeaderKey?: ServerDeps['fetchHeaderKey']
    observe?: ServerDeps['observe']
    catalogTrust?: ServerDeps['catalogTrust']
    waitClock?: ServerDeps['waitClock']
    /** Holds the vault's list, or the account-mode read, until it resolves. */
    beforeList?: () => Promise<void>
    beforeAuthority?: () => Promise<void>
    beforeDispose?: () => Promise<unknown>
    /**
     * Receives a mark as each setup phase ends, for a test's phase clock. The
     * token write is one owner-only private write, so its mark carries that
     * write's own time and rename attempts.
     */
    clock?: { mark(label: string): void }
  } = {},
) {
  const scratch = scratchRoot()
  await mkdir(scratch, { recursive: true })
  const dir =
    options.reuseStateDir ?? (await mkdtemp(path.join(scratch, 'opencode2-')))
  // Arm this test's cleanup before tracking the folder: the leak check
  // above must not see the folder this test just created.
  let closeServer: (() => void | Promise<void>) | undefined
  afterThisTest(async () => {
    // Bun can time out an async body without stopping its pending hook work.
    // Drain that work before closing the server or removing its state.
    try {
      await options.beforeDispose?.()
    } finally {
      try {
        await closeServer?.()
      } finally {
        if (!options.reuseStateDir) await removeScratch(dir)
      }
    }
  })
  if (!options.reuseStateDir) liveDirs.add(dir)
  options.clock?.mark('scratch folder')
  const tokenPath = path.join(dir, 'token.json')
  const writeStarted = performance.now()
  let renameAttempts: number | undefined
  if (!options.hosted)
    await testTiming().phase('token private write', () =>
      writeJsonAtomic(
        tokenPath,
        {
          token: '01'.repeat(32),
          token_generation: 1,
        },
        {
          onOutcome: (outcome) => {
            renameAttempts = outcome.attempts
          },
        },
      ),
    )
  options.clock?.mark(
    `token write ${Math.round(performance.now() - writeStarted)}ms` +
      (renameAttempts === undefined
        ? ''
        : ` (rename attempts ${renameAttempts})`),
  )
  const vault: FakeVault = {
    rows: options.rows ?? [row('a1')],
    reads: [],
    reports: [],
    lists: 0,
    connects: 0,
    mode: options.mode ?? 'vault',
    offline: options.offline ?? false,
    refreshFailures: 0,
    served: new Map(),
    version: 1,
  }
  const unreachable = () =>
    Object.assign(new Error('offline'), { code: 'ECONNREFUSED' })
  const client: ClaustrumScopedClient = {
    async listScoped() {
      vault.lists++
      await options.beforeList?.()
      if (vault.offline) throw unreachable()
      return {
        rows: vault.rows,
        view: `view-${vault.rows.map((r) => r.id).join(',')}`,
        grants: undefined,
        grantTuples: undefined,
      }
    },
    async getScoped({ credentialId }) {
      vault.reads.push(credentialId)
      if (vault.offline) throw unreachable()
      if (
        options.refuseAbsentKeys &&
        !vault.rows.some((row) => row.id === credentialId)
      )
        throw new ClaustrumCredentialError('not_found', 'permanent', 'gone')
      if (vault.refreshFailures > 0) {
        vault.refreshFailures--
        throw new ClaustrumCredentialError(
          'refresh_failed',
          'transient',
          'retry',
        )
      }
      return {
        credentialId,
        material: `secret-${credentialId}-${vault.version}`,
        accountId: vault.served.has(credentialId)
          ? vault.served.get(credentialId)
          : vault.rows.find((r) => r.id === credentialId)?.accountId,
        recordVersion: vault.version,
        // Custody refuses an OAuth read with no expiry, so an OAuth row is
        // served with an hour left, as the vault serves a minted token.
        expiresAtMs:
          vault.rows.find((r) => r.id === credentialId)?.authMethod === 'oauth'
            ? Date.now() + 3_600_000
            : null,
      }
    },
    async reportAuthFailureScoped(input) {
      vault.reports.push(input)
    },
    close() {},
  }
  const host = fakeHost(
    options.catalog ??
      table.map((entry) => ({ id: entry.hosts.opencode2 as string })),
  )
  closeServer = () => host.dispose()
  const relay = options.hosted
    ? installVaultHost(options.hosted === 'relay' ? client : undefined)
    : undefined
  const errors: unknown[] = []
  // The core setup builds, for a test that withdraws a route on the consumer
  // the plugin holds.
  let core: ReturnType<typeof createTestCore> | undefined
  const deps: ServerDeps = {
    now: options.now,
    fetchHeaderKey: options.fetchHeaderKey,
    observe: options.observe,
    catalogTrust: options.catalogTrust,
    table: options.table ?? table,
    authority: options.hosted
      ? () =>
          vaultAuthority(
            hostEnrollmentPaths({ stateDir: dir, host: 'opencode' }),
            'claustrum-auth-opencode',
          )
      : async () => {
          await options.beforeAuthority?.()
          return vault.mode
        },
    waitClock: options.waitClock,
    createCore: (facts) => {
      core = createTestCore(
        {
          facts,
          stateDir: dir,
          tokenPath,
          now: options.now,
          isCustodyActive: () => vault.mode === 'vault',
          connect: async () => {
            vault.connects++
            if (vault.offline) throw unreachable()
            return client
          },
        },
        options.table ?? table,
      )
      return core
    },
    onError: (error) => errors.push(error),
  }
  const dispose = await setupServer(host.ctx, deps)
  const stop = async () => {
    host.dispose()
    await dispose()
  }
  closeServer = stop
  options.clock?.mark('plugin setup')
  return { host, vault, errors, dir, lastCore: () => core, relay, stop }
}

let sessions = 0
export function scope(providerID: string, kind = 'primary') {
  return {
    sessionID: `ses_${++sessions}`,
    agent: 'build',
    model: { providerID, id: 'model' },
    kind,
  }
}
