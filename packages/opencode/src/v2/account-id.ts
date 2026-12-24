import {
  cloudflareAccountVariable,
  cloudflareProvider,
} from '@cortexkit/claustrum-auth-core'
import { placeholderSecret } from '@cortexkit/common-auth/opencode2'
import type { ProviderEditor } from '@opencode/plugin/promise/provider'
import type { SetupContext } from './setup.ts'

// OpenCode 2 can't build a Cloudflare request without an account id, taken
// from the provider's settings, the stored key login or the environment. The
// vault's placeholder login has none, so the plugin supplies one the vault
// lists. It only lets the host build the request: the plugin then replaces it
// with the account id of the receipt that serves the request.

type Settings = Readonly<Record<string, unknown>> | undefined

const configured = (settings: Settings) =>
  typeof settings?.accountId === 'string' ||
  typeof settings?.baseURL === 'string'

/**
 * Registers the seeding for Cloudflare Workers AI; returns its disposers.
 * `listed` gives the account ids the vault lists now, and rejects with the
 * refusal the person should see when there is none.
 */
export async function seedAccountId(
  ctx: SetupContext,
  listed: () => Promise<readonly string[]>,
): Promise<(() => Promise<void>)[]> {
  let seed: string | undefined

  const transform = await ctx.provider.transform(
    (editor: Pick<ProviderEditor, 'get' | 'update'>) => {
      if (seed === undefined) return
      const accountId = seed
      const record = editor.get(cloudflareProvider)
      // The host's own plugin runs earlier and has already applied an account
      // id from a stored login or the environment. The configuration's
      // settings are applied later, over whatever is set here.
      if (!record || configured(record.provider.settings)) return
      editor.update(cloudflareProvider, (info) => {
        info.settings = { ...info.settings, accountId }
      })
    },
  )

  const ownsLogin = async () => {
    const active = await ctx.integration.connection.active(cloudflareProvider)
    if (active?.type !== 'credential') return false
    // A login that can't be read is not the plugin's to report on.
    const login = await ctx.integration.connection
      .resolve(active)
      .catch(() => undefined)
    return (
      login?.type === 'oauth' &&
      login.access === placeholderSecret(cloudflareProvider)
    )
  }

  const wanted = async (): Promise<string | undefined> => {
    if (!(await ownsLogin()) || process.env[cloudflareAccountVariable])
      return undefined
    const found = (await ctx.provider.get({
      providerID: cloudflareProvider,
    })) as unknown as { data?: { settings?: Settings }; settings?: Settings }
    const settings = (found.data ?? found).settings
    const ours = seed !== undefined && settings?.accountId === seed
    if (configured(ours ? { ...settings, accountId: undefined } : settings))
      return undefined
    const accounts = await listed()
    return seed !== undefined && accounts.includes(seed) ? seed : accounts[0]
  }

  // One at a time, so a check never reads settings another one is changing.
  let queue: Promise<unknown> = Promise.resolve()
  const update = () => {
    const run = queue.then(async () => {
      const next = await wanted()
      if (next === seed) return
      seed = next
      await ctx.provider.reload()
    })
    queue = run.catch(() => {})
    return run
  }

  // The host resolves a model's settings right after this hook, for every
  // session request. OpenCode has it since 2.2.7; the pinned types predate it.
  const hook = await ctx.session.hook(
    'experimental.model.resolve' as 'model.request',
    update,
    { providerID: cloudflareProvider },
  )
  return [() => transform.dispose(), () => hook.dispose()]
}
