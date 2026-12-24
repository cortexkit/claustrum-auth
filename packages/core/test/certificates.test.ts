import { expect, test } from 'bun:test'
import { hasUnsafeWording } from '@cortexkit/common-auth/limits'
import {
  createFetch,
  fixtureEntries,
  isCertificateRefusal,
  isCertificateText,
} from '../test-entry.ts'
import {
  certificateErrors,
  connectionReset,
  selfSignedServer,
  untrustedText,
} from './certificate-fixture.ts'
import { bearer, harness, placeholder, row } from './fakes.ts'
import { routing } from './routing-fixtures.ts'

const hosts = [
  ['opencode1', 'OpenCode'],
  ['pi', 'Pi'],
] as const

async function world(
  host: 'opencode1' | 'pi',
  send: (request: Request) => Promise<Response>,
  origin = 'https://fixture.invalid',
) {
  const h = await harness([row('a'), row('b')], host)
  const limits = await h.limits('fixture-a')
  const sent: (string | null)[] = []
  const serve = createFetch({
    entry: { ...fixtureEntries[0], origins: [origin] },
    placeholder,
    consumer: h.consumer,
    host,
    limits: async () => limits,
    routing: { sessionId: 'session', provider: 'fixture-a', modelId: 'model' },
    fetch: async (input, init) => {
      const request = new Request(input, init)
      sent.push(request.headers.get('authorization'))
      return send(request)
    },
  })
  const failure = (headers: Record<string, string> = bearer) =>
    serve(`${origin}/v1`, { headers }).then(
      () => undefined,
      (error: unknown) => error as Error & { code?: unknown },
    )
  /** No login was reported, and both keys can serve the next request. */
  const untouched = async () => {
    expect(h.reports).toEqual([])
    expect((await limits.marks()).size).toBe(0)
    expect(
      (await limits.candidates()).map(({ ready, blockers }) => ({
        ready,
        blockers,
      })),
    ).toEqual([
      { ready: true, blockers: [] },
      { ready: true, blockers: [] },
    ])
  }
  return { h, serve, sent, failure, untouched }
}

for (const [host, program] of hosts) {
  for (const { runtime, code, error } of certificateErrors)
    for (const routed of [false, true])
      test(`${host} ends a request on ${runtime}'s certificate error after one send (${routed ? 'with' : 'without'} routing)`, async () => {
        const { h, sent, failure, untouched } = await world(host, async () => {
          throw error()
        })
        const accessor = routed
          ? routing(async () => ({ account_id: 'account-a' }))
          : undefined
        const shown = await failure()
        expect(isCertificateRefusal(shown)).toBe(true)
        expect(shown?.message).toBe(untrustedText(program, code))
        expect(shown?.cause).toBeUndefined()
        expect(Bun.inspect(shown)).not.toContain('private.invalid')
        expect(sent).toEqual(['Bearer secret-a-1'])
        expect(h.reads).toEqual(['a'])
        await untouched()
        if (accessor) {
          expect(accessor.calls).toHaveLength(1)
          expect(accessor.reports).toEqual([])
        }
      })

  test(`${host} names the certificate problem of a real HTTPS server`, async () => {
    const server = selfSignedServer()
    const { sent, failure, untouched } = await world(
      host,
      (request) => fetch(request),
      server.origin,
    )
    expect((await failure())?.message).toBe(
      untrustedText(program, 'DEPTH_ZERO_SELF_SIGNED_CERT'),
    )
    expect(sent).toHaveLength(1)
    expect(server.seen()).toBe(0)
    await untouched()
  })

  test(`${host} keeps a dropped connection's error and the person's own errors`, async () => {
    const reset = await world(host, async () => {
      throw connectionReset()
    })
    const shown = await reset.failure()
    expect({ ...shown, name: shown?.name, message: shown?.message }).toEqual({
      ...connectionReset(),
      name: 'Error',
      message: connectionReset().message,
    })
    expect(reset.sent).toHaveLength(1)

    for (const { error } of certificateErrors) {
      const original = error()
      const own = await world(host, async () => {
        throw original
      })
      expect(await own.failure({ authorization: 'Bearer user-key' })).toBe(
        original,
      )
      expect(own.h.reads).toEqual([])
    }
  })
}

test('a certificate text is recognised inside a wrapped error, and no other text is', () => {
  for (const { code, error } of certificateErrors) {
    const text = untrustedText('OpenCode', code)
    expect(hasUnsafeWording(text)).toBe(false)
    expect(isCertificateText(text)).toBe(true)
    expect(isCertificateText(`Error (WRAPPED): ${text} at send`)).toBe(true)
    // The host's own errors for requests the plugin didn't send.
    expect(isCertificateText(error().message)).toBe(false)
    expect(isCertificateText(`request failed (${code})`)).toBe(false)
  }
})
