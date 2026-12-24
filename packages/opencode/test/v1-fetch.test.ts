import { expect, test } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { harness, row } from '../../core/test/fakes.ts'
import {
  fakeFirstRosterClock,
  gateFirstDiscovery,
} from '../../core/test/first-roster-fixture.ts'
import { fixtureEntries } from '../../core/test-entry.ts'
import { providerFetch } from '../src/v1/fetch.ts'
import { placeholderFor } from '../src/v1/placeholder.ts'

const provider = 'fixture-a'
const url = 'https://fixture.invalid/v1/chat/completions'

function request(signal?: AbortSignal) {
  return new Request(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${placeholderFor(provider)}` },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('streamed body'))
        controller.close()
      },
    }),
    signal,
    duplex: 'half',
  } as RequestInit)
}

for (const outcome of ['landed', 'deadline', 'aborted'] as const) {
  test(`a cold OpenCode 1 streamed Request joins first discovery (${outcome})`, async () => {
    const h = await harness(
      [row('a')],
      'opencode1',
      undefined,
      fixtureEntries,
      { refresh: false },
    )
    const clock = fakeFirstRosterClock()
    const gate = await gateFirstDiscovery(h)
    const controller = new AbortController()
    let sends = 0
    let rediscoveries = 0
    const fetch = providerFetch({
      provider,
      entry: fixtureEntries[0],
      consumer: h.consumer,
      limits: () => h.limits(provider),
      envNames: async () => [],
      env: () => ({}),
      discover: async () => {
        rediscoveries++
        await h.hub.refresh()
        return 'listed'
      },
      transport: async (input) => {
        sends++
        const sent = input as Request
        expect(sent.headers.get('authorization')).toBe('Bearer secret-a-1')
        expect(await sent.text()).toBe('streamed body')
        return new Response('ok')
      },
    })
    let settled = false
    const response = fetch(request(controller.signal))
      .then(
        (value) => ({ value }),
        (error) => ({ error }),
      )
      .finally(() => {
        settled = true
      })
    try {
      // Flush request continuations without advancing the injected deadline.
      await new Promise((resolve) => setImmediate(resolve))
      expect(settled).toBe(false)
      expect(clock.pending()).toBe(1)
      expect(h.stats().lists).toBe(0)
      if (outcome === 'landed') gate.release()
      if (outcome === 'deadline') {
        clock.advance(1_999)
        await Promise.resolve()
        expect(settled).toBe(false)
        clock.advance(1)
      }
      if (outcome === 'aborted') controller.abort()
      const result = await response
      if (outcome === 'landed') {
        expect('value' in result && (await result.value.text())).toBe('ok')
        expect(sends).toBe(1)
        expect(h.stats().lists).toBe(1)
      } else {
        expect('error' in result && result.error).toMatchObject(
          outcome === 'deadline'
            ? {
                name: 'ClaustrumRefusal',
                code: 'roster-pending',
                message:
                  "The vault hasn't listed its keys yet. Send the message again in a moment.",
              }
            : { name: 'AbortError' },
        )
        expect(sends).toBe(0)
        expect(h.reads).toEqual([])
      }
      expect(rediscoveries).toBe(0)
      expect(clock.pending()).toBe(0)
    } finally {
      gate.release()
      await gate.discovery
      await response
    }
  })
}

test('a warm empty OpenCode 1 roster still discovers an account added after startup', async () => {
  const rows: ReturnType<typeof row>[] = []
  const h = await harness(rows)
  let discoveries = 0
  let sends = 0
  const fetch = providerFetch({
    provider,
    entry: fixtureEntries[0],
    consumer: h.consumer,
    envNames: async () => [],
    env: () => ({}),
    discover: async () => {
      discoveries++
      rows.push(row('new'))
      h.client.listScoped = async () => ({
        rows,
        view: 'view-2',
        grants: undefined,
        grantTuples: undefined,
      })
      await h.hub.refresh()
      return 'listed'
    },
    transport: async (input) => {
      sends++
      expect((input as Request).headers.get('authorization')).toBe(
        'Bearer secret-new-1',
      )
      return new Response('ok')
    },
  })
  const result = await fetch(url, {
    headers: { authorization: `Bearer ${placeholderFor(provider)}` },
  })
  expect(await result.text()).toBe('ok')
  expect(discoveries).toBe(1)
  expect(sends).toBe(1)
})

test.each([
  [
    'resting',
    'accounts-not-ready',
    'No fixture-a key is ready right now. Send the message again in a moment.',
  ],
  [
    'failed',
    'roster-pending',
    "The vault hasn't listed its keys yet. Send the message again in a moment.",
  ],
  [
    'unsaved',
    'roster-unsaved',
    "The vault's key list for fixture-a couldn't be saved on this computer, so nothing was sent. Send the message again in a moment.",
  ],
  [
    'empty',
    'no-vault-account',
    'claustrum-auth: no vault account for fixture-a.',
  ],
] as const)(
  'OpenCode 1 names the cause when no key can serve (%s) and sends nothing',
  async (cause, code, message) => {
    const h = await harness(
      cause === 'empty' ? [] : [row('a')],
      'opencode1',
      undefined,
      fixtureEntries,
      { refresh: false },
    )
    if (cause === 'failed')
      h.client.listScoped = async () => {
        throw Object.assign(new Error('no'), { code: 'grant_denied' })
      }
    // A file where the plugin keeps its lists makes every save fail.
    if (cause === 'unsaved') await writeFile(path.join(h.dir, 'rosters'), '')
    if (cause === 'resting') {
      await h.hub.refresh()
      const limits = await h.limits(provider)
      limits.beforeDispatch = async () => false
    }
    let sends = 0
    const fetch = providerFetch({
      provider,
      entry: fixtureEntries[0],
      consumer: h.consumer,
      limits: () => h.limits(provider),
      envNames: async () => [],
      env: () => ({}),
      discover: async () => {
        await h.hub.refresh().catch(() => {})
        return 'listed'
      },
      transport: async () => {
        sends++
        return new Response('unexpected')
      },
    })
    const refused = fetch(url, {
      headers: { authorization: `Bearer ${placeholderFor(provider)}` },
    })
    await expect(refused).rejects.toMatchObject({
      name: 'ClaustrumRefusal',
      code,
      message,
    })
    expect(sends).toBe(0)
    expect(h.reads).toEqual([])
  },
)
