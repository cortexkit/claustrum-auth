// The shipped supported-provider table on the OpenCode 2 entry: a vault row
// for a live provider is served by that provider's own login method and its
// key goes only to the provider's documented origin.
import { expect, test } from 'bun:test'
import { placeholderSecret } from '@cortexkit/common-auth/opencode2'
import { vaultRowFor } from '../../../core/test/fakes.ts'
import {
  type ProviderEntry,
  supportedProviders,
} from '../../../core/test-entry.ts'
import { vaultMethodId } from '../../src/v2/setup.ts'
import { phaseClock } from '../phase-clock.ts'
import { type FakeHost, row, scope, startServer, trigger } from './fakes.ts'

const bearer = (provider: string) => ({
  authorization: `Bearer ${placeholderSecret(provider)}`,
})

async function login(host: FakeHost, provider: string) {
  const method = host.methods.get(`${provider}:${vaultMethodId}`)
  if (!method) throw new Error(`no vault method for ${provider}`)
  const pending = await method.authorize({})
  return pending.callback
}

async function send(host: FakeHost, provider: string, request: Request) {
  return trigger(host, 'http.request', {
    ...scope(provider),
    request,
    response: undefined as Response | undefined,
  })
}

// The catalog records a host reports for a table: one provider per entry it
// lists on OpenCode 2.
function opencode2Catalog(entries: readonly ProviderEntry[]) {
  return entries.flatMap((entry) => {
    const id = entry.hosts.opencode2
    return id ? [{ id }] : []
  })
}

test('the published entry registers the shipped providers, and no fixture provider', async () => {
  const { host } = await startServer({
    rows: [row('apikey:cerebras', { providerIds: ['cerebras'] })],
    catalog: opencode2Catalog(supportedProviders),
    table: supportedProviders,
  })
  const expected = supportedProviders.flatMap((entry) =>
    entry.hosts.opencode2 ? [entry.hosts.opencode2] : [],
  )
  expect([...host.methods.keys()].sort()).toEqual(
    expected.map((id) => `${id}:${vaultMethodId}`).sort(),
  )
  expect([
    ...new Set(
      (host.hooks.get('http.request') ?? []).map((hook) => hook.providerID),
    ),
  ]).toEqual(expected)
  expect(expected.some((id) => id.startsWith('fixture-'))).toBe(false)
  expect(host.methods.has(`ollama-cloud:${vaultMethodId}`)).toBe(true)
})

test('opencode-zen gets no login method on OpenCode 2 even when the host knows it; xai does', async () => {
  // OpenCode 2's Console plugin reads the stored `opencode` credential
  // outside the request hooks, so OpenCode Zen is not served here although
  // the vault holds its row. xAI is served, over HTTP and over its WebSocket
  // handshake.
  const xai = supportedProviders.find((entry) => entry.service === 'xai')
  const zen = supportedProviders.find(
    (entry) => entry.service === 'opencode-zen',
  )
  if (!xai || !zen) throw new Error('missing batch 2 entries')
  const { host } = await startServer({
    rows: [vaultRowFor(xai), vaultRowFor(zen)],
    catalog: [...opencode2Catalog(supportedProviders), { id: 'opencode' }],
    table: supportedProviders,
  })
  expect(host.methods.has(`opencode:${vaultMethodId}`)).toBe(false)
  expect(
    (host.hooks.get('http.request') ?? []).map((hook) => hook.providerID),
  ).not.toContain('opencode')
  // Meta, OpenCode Go and xAI do register login methods on OpenCode 2.
  for (const id of ['meta', 'opencode-go', 'xai'])
    expect(host.methods.has(`${id}:${vaultMethodId}`)).toBe(true)
})

// First sign-in saves one private roster file per listed provider (about
// 80 ms per roster commit on Windows). Use only the shipped entry under test
// and check the hub's member count rather than elapsed time.
// The phase clock reports progress for runs that take longer than 4 s.
test('xai is served into its WebSocket handshake to wss://api.x.ai only, and a lookalike handshake origin is refused before the read', async () => {
  const clock = phaseClock('xai WebSocket handshake test')
  const xai = supportedProviders.find((entry) => entry.service === 'xai')
  if (!xai) throw new Error('missing xai entry')
  const table = [xai]
  const vaultRow = vaultRowFor(xai)
  const { host, vault, lastCore } = await startServer({
    rows: [vaultRow],
    catalog: opencode2Catalog(table),
    table,
    clock,
  })
  await login(host, 'xai')
  clock.mark('login')
  expect(lastCore()?.consumers.size).toBe(1)
  const handshake = (url: string) =>
    trigger(host, 'experimental.ws.handshake', {
      ...scope('xai'),
      url,
      headers: { ...bearer('xai') },
    })
  const served = await handshake('wss://api.x.ai/v1/responses')
  clock.mark('served handshake')
  expect(served.headers.authorization).toBe(`Bearer secret-${vaultRow.id}-1`)
  expect(vault.reads).toEqual([vaultRow.id])
  for (const lookalike of [
    'wss://api.x.ai.example/v1/responses',
    'wss://api.x.ai:8443/v1/responses',
    'ws://api.x.ai/v1/responses',
    'https://api.x.ai/v1/responses',
  ])
    await expect(handshake(lookalike)).rejects.toThrow(
      'is only sent over WebSocket to wss://api.x.ai',
    )
  clock.mark('lookalike handshakes')
  expect(vault.reads).toEqual([vaultRow.id])
  clock.done()
})

// Separate tests keep Bun's time budget per provider and name the provider
// if an assertion fails.
test.each(
  supportedProviders
    .filter((entry) => entry.hosts.opencode2)
    .map((entry) => [entry.hosts.opencode2 as string, entry] as const),
)(
  '%s is served with its vault key, and a lookalike origin is refused before the read',
  async (provider, entry) => {
    const clock = phaseClock(`${provider} served-key test`)
    {
      const origin = new URL(entry.origins[0] as string)
      // The operator's row: the fleet id (cline-pass: its exact credential id
      // and no provider id), which the plugin maps to OpenCode's id.
      const vaultRow = vaultRowFor(entry, {
        accountId: `account-${entry.service}`,
      })
      const credential = vaultRow.id
      const table = [entry]
      const google = entry.placement === 'x-goog-api-key'
      const keyHeader =
        entry.placement === 'bearer' ? undefined : entry.placement
      const seen: {
        request: Request
        headers: Headers
        redirect?: RequestRedirect
      }[] = []
      const { host, vault, lastCore } = await startServer({
        rows: [vaultRow],
        catalog: opencode2Catalog(table),
        table,
        clock,
        fetchHeaderKey: async (request, init) => {
          seen.push({
            request,
            headers: new Headers(request.headers),
            redirect: init.redirect,
          })
          expect(await request.text()).toBe('{}')
          return new Response('mock')
        },
      })
      expect(await login(host, provider)).toMatchObject({
        type: 'oauth',
        access: placeholderSecret(provider),
      })
      clock.mark('login')
      expect(lastCore()?.consumers.size).toBe(1)
      // The OAuth slot reaches Google as x-goog-api-key and Anthropic as a
      // bearer. Anthropic must still receive only its dedicated key header.
      const path = google
        ? '/v1beta/models/m:streamGenerateContent'
        : keyHeader === 'x-api-key'
          ? '/v1/messages'
          : entry.service === 'openai-platform'
            ? '/v1/responses'
            : entry.accountPath
              ? `/${entry.accountPath.join('/')}/seed/ai/v1/chat/completions`
              : '/v1/chat/completions'
      const owned: Record<string, string> = google
        ? { 'x-goog-api-key': placeholderSecret(provider) }
        : bearer(provider)
      const request = new Request(new URL(path, origin), {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...owned },
        body: '{}',
      })
      const sent = await send(host, provider, request)
      clock.mark('served request')
      expect([
        provider,
        keyHeader
          ? seen[0]?.headers.get(keyHeader)
          : sent.request.headers.get('authorization'),
      ]).toEqual([
        provider,
        keyHeader ? `secret-${credential}-1` : `Bearer secret-${credential}-1`,
      ])
      if (keyHeader) {
        expect(seen).toHaveLength(1)
        expect(seen[0]?.request).toBe(sent.request)
        expect(seen[0]?.redirect).toBe('manual')
        expect(seen[0]?.headers.has('authorization')).toBe(false)
        expect(sent.request.headers.has(keyHeader)).toBe(false)
        expect(await sent.response?.text()).toBe('mock')
      } else {
        expect(seen).toEqual([])
        expect(sent.response).toBeUndefined()
      }
      expect(new URL(sent.request.url).pathname).toBe(
        path.replace('/seed/', `/account-${entry.service}/`),
      )
      expect(vault.reads).toEqual([credential])
      for (const lookalike of [
        `${origin.protocol}//${origin.hostname}.example`,
        `${origin.protocol}//${origin.hostname}:8443`,
        `http://${origin.hostname}`,
      ]) {
        await expect(
          send(
            host,
            provider,
            new Request(new URL(path, lookalike), {
              method: 'POST',
              headers: owned,
              body: '{}',
            }),
          ),
        ).rejects.toThrow('is only sent to')
      }
      clock.mark('lookalike requests')
      expect(vault.reads).toEqual([credential])
    }
    clock.done()
  },
  20_000,
)

test('Google header dispatch preserves the body stream and abort signal and refuses hosts without the response field', async () => {
  const provider = 'google-platform'
  const entry = supportedProviders.find((item) => item.service === provider)
  if (!entry) throw new Error('missing google-platform')
  const account = vaultRowFor(entry)
  const abort = new AbortController()
  const chunks = 128
  const chunk = new TextEncoder().encode('stream body')
  let pulls = 0
  const { host, vault } = await startServer({
    rows: [account],
    catalog: [{ id: provider }],
    table: [entry],
    fetchHeaderKey: async (request) => {
      // The runtime may prefetch a chunk when it transfers the body through
      // a Request constructor, but dispatch must not wait for the full body.
      expect(pulls).toBeLessThan(chunks)
      expect(await request.text()).toBe('stream body'.repeat(chunks))
      abort.abort()
      expect(request.signal.aborted).toBe(true)
      return new Response('ok')
    },
  })
  const url = `${entry.origins[0]}/v1beta/models/m:streamGenerateContent`
  const headers = { 'x-goog-api-key': placeholderSecret(provider) }
  await expect(
    trigger(host, 'http.request', {
      ...scope(provider),
      request: new Request(url, { headers }),
    }),
  ).rejects.toMatchObject({ code: 'placement-refused' })
  expect(vault.reads).toEqual([])
  const init = {
    method: 'POST',
    headers,
    signal: abort.signal,
    duplex: 'half',
    body: new ReadableStream(
      {
        pull(controller) {
          pulls++
          controller.enqueue(chunk)
          if (pulls === chunks) controller.close()
        },
      },
      { highWaterMark: 0 },
    ),
  }
  expect(
    await (await send(host, provider, new Request(url, init))).response?.text(),
  ).toBe('ok')
  expect(pulls).toBe(chunks)
  expect(vault.reads).toEqual([account.id])
})

test('opencode-go keeps the header its driver chose, and the plugin itself sends every key outside Authorization', async () => {
  const provider = 'opencode-go'
  const entry = supportedProviders.find((item) => item.service === provider)
  if (!entry) throw new Error('missing opencode-go')
  const account = vaultRowFor(entry)
  const own: { headers: [string, string][]; redirect?: string }[] = []
  const { host, vault } = await startServer({
    rows: [account],
    catalog: [{ id: provider }],
    table: [entry],
    fetchHeaderKey: async (request, init) => {
      own.push({ headers: [...request.headers], redirect: init.redirect })
      return new Response('own send', { status: 307 })
    },
  })
  const base = 'https://opencode.ai/inference/go'
  const placeholder = placeholderSecret(provider)
  const key = `secret-${account.id}-1`
  const post = (path: string, headers: Record<string, string>) =>
    send(
      host,
      provider,
      new Request(`${base}${path}`, { method: 'POST', headers, body: '{}' }),
    )
  // The Anthropic driver presents this login as a bearer, which the host sends.
  const messages = await post('/anthropic/v1/messages', bearer(provider))
  expect(messages.request.headers.get('authorization')).toBe(`Bearer ${key}`)
  expect(messages.response).toBeUndefined()
  expect(own).toEqual([])
  const generate = '/google/v1beta/models/m:streamGenerateContent?alt=sse'
  for (const [header, path] of [
    ['x-goog-api-key', generate],
    ['x-goog-api-key', '/google/v1beta/interactions'],
    ['x-api-key', '/anthropic/v1/messages'],
  ] as const) {
    const sent = await post(path, { [header]: placeholder })
    expect(own.pop()).toEqual({
      headers: expect.arrayContaining([[header, key]]),
      redirect: 'manual',
    })
    // The host gets the 307 itself, and no request that still holds the key.
    expect(sent.response?.status).toBe(307)
    expect(JSON.stringify([...sent.request.headers])).not.toContain(key)
  }
  expect(own).toEqual([])
  const reads = vault.reads.length
  for (const [path, headers] of [
    [generate, { ...bearer(provider), 'x-goog-api-key': placeholder }],
    [generate, { 'x-other': placeholder }],
  ] as const)
    await expect(post(path, headers)).rejects.toThrow(
      'does not carry the key for opencode-go in exactly one of the headers Authorization, x-api-key or x-goog-api-key',
    )
  await expect(
    post('/google/v1beta/models/m:countTokens', {
      'x-goog-api-key': placeholder,
    }),
  ).rejects.toThrow("Gemini's generateContent API or Interactions API")
  // A person's own key in the same header is the host's to send.
  const foreign = await post(generate, { 'x-goog-api-key': 'user-key' })
  expect(foreign.request.headers.get('x-goog-api-key')).toBe('user-key')
  expect(foreign.response).toBeUndefined()
  expect(vault.reads).toHaveLength(reads)
  expect(own).toEqual([])

  // Another plugin moves the placeholder after this plugin's first look. The
  // key still never reaches the host's own transport.
  host.hooks.get('http.request')?.splice(1, 0, {
    providerID: provider,
    callback: (draft: { request: Request }) => {
      draft.request = new Request(draft.request, {
        headers: { 'x-goog-api-key': placeholder },
      })
    },
  })
  const moved = await post(generate, bearer(provider))
  expect(own).toHaveLength(1)
  expect(moved.response?.status).toBe(307)
  expect(JSON.stringify([...moved.request.headers])).not.toContain(key)
})

test('a fireworks key in x-api-key goes out through the plugin with redirects off, and x-goog-api-key is refused', async () => {
  const provider = 'fireworks-ai'
  const entry = supportedProviders.find((item) => item.service === 'fireworks')
  if (!entry) throw new Error('missing fireworks')
  const account = vaultRowFor(entry)
  const own: { headers: [string, string][]; redirect?: string }[] = []
  const { host, vault } = await startServer({
    rows: [account],
    catalog: [{ id: provider }],
    table: [entry],
    fetchHeaderKey: async (request, init) => {
      own.push({ headers: [...request.headers], redirect: init.redirect })
      return new Response('own send', { status: 307 })
    },
  })
  const post = (header: string) =>
    send(
      host,
      provider,
      new Request('https://api.fireworks.ai/inference/v1/messages', {
        method: 'POST',
        headers: { [header]: placeholderSecret(provider) },
        body: '{}',
      }),
    )
  const key = `secret-${account.id}-1`
  const sent = await post('x-api-key')
  expect(own).toEqual([
    {
      headers: expect.arrayContaining([['x-api-key', key]]),
      redirect: 'manual',
    },
  ])
  expect(sent.response?.status).toBe(307)
  expect(JSON.stringify([...sent.request.headers])).not.toContain(key)
  await expect(post('x-goog-api-key')).rejects.toThrow(
    'does not carry the key for fireworks-ai in exactly one of the headers Authorization or x-api-key',
  )
  expect(own).toHaveLength(1)
  expect(vault.reads).toEqual([account.id])
})

test('a provider the host catalog does not hold gets no login method account', async () => {
  const { host } = await startServer({
    rows: [row('apikey:openrouter', { providerIds: ['openrouter'] })],
    catalog: [{ id: 'cerebras' }, { id: 'deepseek' }],
  })
  // The catalog holds cerebras and deepseek only, so neither a login method
  // nor a gated installation exists for openrouter, and activation refuses.
  expect(host.methods.has(`openrouter:${vaultMethodId}`)).toBe(false)
  expect(
    (host.hooks.get('http.request') ?? []).map((hook) => hook.providerID),
  ).not.toContain('openrouter')
})
