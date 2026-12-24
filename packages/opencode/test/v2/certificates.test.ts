// The requests the plugin sends itself on OpenCode 2: those with the key in a
// header of its own, which must not follow a redirect.
import { expect, test } from 'bun:test'
import { placeholderSecret } from '@cortexkit/common-auth/opencode2'
import {
  certificateErrors,
  connectionReset,
  selfSignedServer,
  untrustedText,
} from '../../../core/test/certificate-fixture.ts'
import { vaultRowFor } from '../../../core/test/fakes.ts'
import {
  type ProviderEntry,
  supportedProviders,
} from '../../../core/test-entry.ts'
import type { ServerDeps } from '../../src/v2/setup.ts'
import { scope, startServer, trigger } from './fakes.ts'

const shipped = (service: string) => {
  const entry = supportedProviders.find((item) => item.service === service)
  if (!entry) throw new Error(`missing ${service}`)
  return entry
}
const cases = [
  ['anthropic-platform', 'x-api-key', '/v1/messages'],
  [
    'google-platform',
    'x-goog-api-key',
    '/v1beta/models/m:streamGenerateContent',
  ],
] as const

async function world(
  entry: ProviderEntry,
  header: string,
  path: string,
  fetchHeaderKey?: ServerDeps['fetchHeaderKey'],
) {
  const provider = entry.hosts.opencode2 as string
  const { host, vault, errors, lastCore } = await startServer({
    rows: ['first', 'second'].map((id) =>
      vaultRowFor(entry, { id: `apikey:${id}`, accountId: `account-${id}` }),
    ),
    catalog: [{ id: provider }],
    table: [entry],
    fetchHeaderKey,
  })
  const turn = scope(provider)
  const failure = async (key = placeholderSecret(provider)) => {
    const draft = {
      ...turn,
      request: new Request(`${entry.origins[0]}${path}`, {
        method: 'POST',
        headers: { [header]: key },
        body: '{}',
      }),
      response: undefined as Response | undefined,
    }
    const error = await trigger(host, 'http.request', draft).then(
      () => undefined,
      (error: unknown) => error as Error & { code?: unknown },
    )
    return { draft, error }
  }
  const retry = async (message: string) => {
    const draft = await trigger(host, 'retry', {
      ...turn,
      error: { type: 'provider.unknown', message },
      attempt: 1,
      decision: { retry: true, delay: 1 } as
        | { retry: false }
        | { retry: true; delay: number },
    })
    return draft.decision
  }
  /** No login was reported, and both keys can serve the next request. */
  const untouched = async () => {
    expect(vault.reports).toEqual([])
    expect(errors).toEqual([])
    const limits = await lastCore()?.limits(provider)
    expect((await limits?.marks())?.size).toBe(0)
    expect((await limits?.candidates())?.map(({ ready }) => ready)).toEqual([
      true,
      true,
    ])
  }
  return { vault, failure, retry, untouched }
}

for (const [service, header, path] of cases) {
  for (const { runtime, code, error } of certificateErrors)
    test(`OpenCode 2 ends a ${service} request on ${runtime}'s certificate error after one send`, async () => {
      const sent: (string | null)[] = []
      const run = await world(shipped(service), header, path, async (r) => {
        sent.push(r.headers.get(header))
        throw error()
      })
      const { draft, error: shown } = await run.failure()
      const text = untrustedText('OpenCode', code)
      expect(shown?.message).toBe(text)
      expect(Bun.inspect(shown)).not.toContain('private.invalid')
      expect(shown?.cause).toBeUndefined()
      expect(sent).toEqual(['secret-apikey:first-1'])
      // Nothing is left that the host could send with the key.
      expect(draft.response).toBeUndefined()
      expect(draft.request.headers.has(header)).toBe(false)

      expect(await run.retry(text)).toEqual({ retry: false })
      expect(sent).toHaveLength(1)
      expect(run.vault.reads).toEqual(['apikey:first'])
      await run.untouched()
    })

  test(`OpenCode 2 keeps a dropped connection's error for ${service} and leaves its retry to the host`, async () => {
    const run = await world(shipped(service), header, path, async () => {
      throw connectionReset()
    })
    const { error } = await run.failure()
    expect(error).toMatchObject({
      name: 'Error',
      code: 'ECONNRESET',
      message: connectionReset().message,
    })
    expect(await run.retry(connectionReset().message)).toEqual({
      retry: true,
      delay: 1,
    })
  })
}

test("OpenCode 2 names a real HTTPS server's certificate problem and sends nothing for the person's own key", async () => {
  const server = selfSignedServer()
  const [service, header, path] = cases[0]
  const entry = { ...shipped(service), origins: [server.origin] }
  const run = await world(entry, header, path)
  expect((await run.failure()).error?.message).toBe(
    untrustedText('OpenCode', 'DEPTH_ZERO_SELF_SIGNED_CERT'),
  )
  await run.untouched()
  // The host sends this request itself, so its error is the host's as well.
  const own = await run.failure('user-key')
  expect(own.error).toBeUndefined()
  expect(own.draft.request.headers.get(header)).toBe('user-key')
  expect(server.seen()).toBe(0)
})
