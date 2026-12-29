// The Pi test build: the real extension with fixture providers, loopback
// origins and a fake vault reached over HTTP. It lives outside src, so neither the published bundle nor npm pack
// can contain it.
import '../core/test/routing-preload.ts'
import { subscribe } from 'node:diagnostics_channel'
import { appendFileSync, mkdirSync, rmSync } from 'node:fs'
import {
  ClaustrumCredentialError,
  type ClaustrumScopedClient,
} from '@cortexkit/common-auth/claustrum'
import { createLogger, initLogger } from '@cortexkit/common-auth/logger'
import type { Provider } from '@earendil-works/pi-ai'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import {
  createTestCore,
  type ProviderEntry,
  supportedProviders,
} from '../core/test-entry.ts'
import { createPiExtension } from './src/extension.ts'

export interface PiTestConfig {
  /** The mock provider's loopback origin, the only one fixtures may reach. */
  origin: string
  /** Base URL of the fake vault. */
  vault: string
  syncMs?: number
  /** Send redacted logs to Pi's stderr so a failure shows where discovery stalled. */
  diagnostics?: boolean
  /** Emit this notice once the hub has committed a complete discovery. */
  discoveryNotice?: string
  /** A file that receives one line per provider registration. */
  registrations?: string
  /**
   * A file that receives one line naming the runtime Pi loaded the extension
   * in: its executable and `process.versions`.
   */
  runtime?: string
  /**
   * Serve the shipped supported-provider table instead of the fixtures, with
   * the mock's loopback origin added to each entry so a models.json override
   * can point a live provider at the mock. Every other origin stays refused.
   */
  shipped?: boolean
  /** Fail a hosted test if the plugin attempts its native connection. */
  forbidNativeConnect?: boolean
  /**
   * Make one provider's roster commits fail: a folder stands at its roster
   * file's path, so the hub can neither read nor write that file, until the
   * plugin has asked the hub for `refreshes` refreshes. The next refresh it
   * asks for removes the folder first and commits normally.
   */
  blockRoster?: { provider: string; refreshes: number }
}

const config = JSON.parse(
  process.env.CLAUSTRUM_AUTH_PI_TEST ?? '{}',
) as PiTestConfig

const diagnostics = config.diagnostics
  ? createLogger('vault phases')
  : undefined
if (diagnostics) {
  initLogger({
    level: 'trace',
    captureSink: (record) => {
      console.error(`[${new Date().toISOString()}] ${JSON.stringify(record)}`)
    },
  })
  subscribe('common-auth.claustrum.phases', (event) => {
    const { phase } = event as { phase?: unknown }
    if (typeof phase === 'string') diagnostics.trace(phase)
  })
}

const entry = (
  id: string,
  extra: Partial<ProviderEntry> = {},
): ProviderEntry => ({
  service: id,
  ids: [id],
  hosts: { opencode1: id, opencode2: id, pi: id },
  class: 'A',
  origins: [config.origin],
  ...extra,
})

export const piFixtureEntries: readonly ProviderEntry[] = [
  entry('fixture-a'),
  entry('fixture-b', {
    class: 'B',
    accountPath: ['client', 'v4', 'accounts'],
  }),
  entry('fixture-c', { class: 'C' }),
  entry('fixture-p'),
  ...Array.from({ length: 9 }, (_, index) => entry(`fixture-n${index + 1}`)),
]

// The shipped table as the test build serves it: ids, host mapping and the
// documented origins unchanged, plus the mock's origin standing in for the
// provider's API host. A provider the plugin adds to Pi itself is registered
// with the mock as its base URL, since no models.json can point it there.
const shippedEntries: readonly ProviderEntry[] = supportedProviders.map(
  (shipped) => ({
    ...shipped,
    origins: [...shipped.origins, config.origin],
    ...(shipped.mirror
      ? {
          mirror: {
            ...shipped.mirror,
            piBaseURL: `${config.origin}${
              shipped.mirror.piApi === 'google-generative-ai'
                ? '/v1beta'
                : shipped.mirror.piApi === 'openai-responses'
                  ? '/platform/v1'
                  : '/platform'
            }`,
          },
        }
      : {}),
  }),
)

class VaultDown extends Error {
  readonly code = 'ECONNREFUSED'
}

async function call(op: string, body?: unknown) {
  let response: Response
  try {
    response = await fetch(`${config.vault}/${op}`, {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    })
  } catch {
    throw new VaultDown('fake vault offline')
  }
  if (response.status === 503) throw new VaultDown('fake vault offline')
  if (!response.ok) {
    const { code } = (await response.json()) as { code: string }
    if (code === 'not_found')
      throw new ClaustrumCredentialError(code, 'permanent', 'gone')
    throw Object.assign(new Error(`fake vault refused: ${code}`), { code })
  }
  return response.json()
}

const client: ClaustrumScopedClient = {
  listScoped: () => call('list'),
  getScoped: (input) => call('get', input),
  async reportAuthFailureScoped(input) {
    await call('report', input)
  },
  close() {},
}

const table = config.shipped ? shippedEntries : piFixtureEntries
let notifyDiscovery: (() => void) | undefined
const extension = createPiExtension({
  table,
  createCore: (options) => {
    const core = createTestCore(options, table)
    if (diagnostics) {
      const refresh = core.hub.refresh.bind(core.hub)
      core.hub.refresh = async () => {
        const started = performance.now()
        diagnostics.trace('roster refresh begin')
        try {
          await refresh()
        } finally {
          diagnostics.trace('roster refresh end', {
            elapsedMs: Math.round(performance.now() - started),
          })
        }
      }
    }
    const notify = notifyDiscovery
    if (notify) {
      const refresh = core.hub.refresh.bind(core.hub)
      let reported = false
      core.hub.refresh = async () => {
        await refresh()
        if (!reported && core.hub.refusals()) {
          reported = true
          notify()
        }
      }
    }
    const block = config.blockRoster
    if (!block) return core
    const target = core.hub.rosterPath(block.provider)
    mkdirSync(target, { recursive: true, mode: 0o700 })
    const refresh = core.hub.refresh.bind(core.hub)
    let calls = 0
    core.hub.refresh = () => {
      if (++calls > block.refreshes)
        rmSync(target, { recursive: true, force: true })
      return refresh()
    }
    return core
  },
  connect: async () => {
    if (config.forbidNativeConnect)
      throw new Error('native connector was called')
    return client
  },
  syncIntervalMs: config.syncMs ?? 200,
})

export default function claustrumAuthTest(pi: ExtensionAPI) {
  const notice = config.discoveryNotice
  if (notice) {
    pi.on('session_start', (_event, ctx) => {
      notifyDiscovery = () => ctx.ui.notify(notice, 'info')
    })
  }
  if (config.runtime)
    appendFileSync(
      config.runtime,
      `${JSON.stringify({ execPath: process.execPath, versions: process.versions })}\n`,
    )
  const log = config.registrations
  if (!log) return extension(pi)
  const registerProvider = (name: string | Provider, provider: never) => {
    const [id, models] =
      typeof name === 'string'
        ? [name, (provider as { models?: unknown[] }).models]
        : [name.id, name.getModels()]
    appendFileSync(
      log,
      `${JSON.stringify({ name: id, models: models?.length ?? null })}\n`,
    )
    return typeof name === 'string'
      ? pi.registerProvider(name, provider)
      : pi.registerProvider(name)
  }
  const recorded = new Proxy(pi, {
    get(target, key) {
      if (key === 'registerProvider') return registerProvider
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return extension(recorded)
}
