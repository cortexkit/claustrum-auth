import { expect, test } from 'bun:test'
import {
  certificateErrors,
  connectionReset,
  untrustedText,
} from '../../core/test/certificate-fixture.ts'
import { harness, row } from '../../core/test/fakes.ts'
import { fixtureEntries } from '../../core/test-entry.ts'
import { providerFetch } from '../src/v1/fetch.ts'
import { placeholderFor } from '../src/v1/placeholder.ts'

const provider = 'fixture-a'

async function world(error: () => Error) {
  const h = await harness([row('a'), row('b')])
  const marks = new Map<string, number>()
  const sent: (string | null)[] = []
  let discoveries = 0
  const send = async (input: string | URL | Request, init?: RequestInit) => {
    sent.push(new Request(input, init).headers.get('authorization'))
    throw error()
  }
  const fetch = providerFetch({
    provider,
    entry: fixtureEntries[0],
    consumer: h.consumer,
    envNames: async () => [],
    env: () => ({}),
    rateLimitMarks: marks,
    previous: send,
    transport: send,
    discover: async () => {
      discoveries++
      return 'listed'
    },
  })
  const failure = (key: string) =>
    fetch('https://fixture.invalid/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}` },
      body: '{"model":"m"}',
    }).then(
      () => undefined,
      (error: unknown) => error as Error & { code?: unknown },
    )
  return { h, marks, sent, failure, discoveries: () => discoveries }
}

for (const { runtime, code, error } of certificateErrors)
  test(`OpenCode 1 shows the certificate text for ${runtime}'s error and sends once`, async () => {
    const run = await world(error)
    const shown = await run.failure(placeholderFor(provider))
    expect(shown).toMatchObject({
      name: 'ClaustrumRefusal',
      code: 'certificate',
      message: untrustedText('OpenCode', code),
    })
    expect(shown?.cause).toBeUndefined()
    expect(run.sent).toEqual(['Bearer secret-a-1'])
    expect(run.discoveries()).toBe(0)
    expect(run.h.reports).toEqual([])
    expect(run.marks.size).toBe(0)

    // The person's own key: the host's error stays as it was.
    const own = await run.failure('user-key')
    expect(own?.message).toBe(error().message)
    expect(own?.name).toBe('TypeError')
  })

test('OpenCode 1 keeps the error of a dropped connection, which it may retry', async () => {
  const run = await world(connectionReset)
  const shown = await run.failure(placeholderFor(provider))
  expect(shown).toMatchObject({
    name: 'Error',
    code: 'ECONNRESET',
    message: connectionReset().message,
  })
  expect(run.sent).toHaveLength(1)
})
