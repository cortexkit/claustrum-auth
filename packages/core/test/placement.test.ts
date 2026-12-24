import { expect, test } from 'bun:test'
import {
  checkHandshakeOrigin,
  checkPlacement,
  createFetch,
  fixtureEntries,
  type ProviderEntry,
  servingCallbacks,
  supportedProviders,
} from '../test-entry.ts'
import {
  bearer,
  harness,
  placeholder,
  row,
  withProviderHarness,
} from './fakes.ts'

test('placement counts every carrier before any vault read or request edit', async () => {
  const h = await harness()
  let sends = 0
  const fetch = createFetch({
    entry: fixtureEntries[0],
    placeholder,
    consumer: h.consumer,
    fetch: async () => {
      sends++
      return new Response()
    },
  })
  for (const name of ['x-api-key', 'x-goog-api-key', 'api-key', 'x-extra']) {
    for (const headers of [
      { [name]: placeholder },
      { ...bearer, [name]: placeholder },
    ]) {
      const request = new Request('https://fixture.invalid/request', {
        method: 'POST',
        headers,
        body: 'unchanged',
      })
      await expect(fetch(request)).rejects.toMatchObject({
        code: 'placement-refused',
      })
      expect(await request.text()).toBe('unchanged')
      expect(request.headers.get(name)).toBe(placeholder)
    }
  }
  for (const authorization of [
    placeholder,
    `Basic ${placeholder}`,
    `Bearer ${placeholder}, Bearer ${placeholder}`,
  ]) {
    await expect(
      fetch('https://fixture.invalid', { headers: { authorization } }),
    ).rejects.toMatchObject({ code: 'placement-refused' })
  }
  for (const query of [
    `?key=${placeholder}`,
    `?${placeholder}=value`,
    `?key=${placeholder}&other=${placeholder}`,
  ]) {
    await expect(
      fetch(`https://fixture.invalid${query}`, { headers: bearer }),
    ).rejects.toMatchObject({ code: 'placement-refused' })
    await expect(
      fetch(`https://fixture.invalid${query}`),
    ).rejects.toMatchObject({ code: 'placement-refused' })
  }
  expect(h.reads).toEqual([])
  expect(sends).toBe(0)
})

test('origin guard refuses scheme host port and credentials before vault reads on HTTP and handshake', async () => {
  const h = await harness()
  const options = {
    entry: fixtureEntries[0],
    placeholder,
    consumer: h.consumer,
  }
  const fetch = createFetch({
    ...options,
    fetch: async () => {
      throw new Error('must not send')
    },
  })
  const callbacks = servingCallbacks(options)
  for (const url of [
    'http://fixture.invalid',
    'https://other.invalid',
    'https://fixture.invalid:444',
    'wss://other.invalid',
    'https://fixture-user@fixture.invalid',
    'https://:fixture-pass@fixture.invalid',
  ]) {
    await expect(fetch(url, { headers: bearer })).rejects.toMatchObject({
      code: 'origin-refused',
    })
    await expect(
      callbacks.request(new URL(url), new Headers(bearer)),
    ).rejects.toMatchObject({ code: 'origin-refused' })
  }
  expect(h.reads).toEqual([])
  expect(
    checkPlacement(
      new URL('https://fixture.invalid:443'),
      new Headers(bearer),
      placeholder,
      fixtureEntries[0],
    ),
  ).toBe('bearer')
  expect(
    checkPlacement(
      new URL('wss://fixture.invalid:443'),
      new Headers(bearer),
      placeholder,
      fixtureEntries[0],
    ),
  ).toBe('bearer')
  expect(
    checkPlacement(
      new URL('http://127.0.0.1:8123'),
      new Headers(bearer),
      placeholder,
      fixtureEntries[0],
    ),
  ).toBe('bearer')
  for (const url of [
    'http://localhost:8123',
    'http://[::1]:8123',
    'http://127.0.0.1:8124',
  ])
    expect(() =>
      checkPlacement(
        new URL(url),
        new Headers(bearer),
        placeholder,
        fixtureEntries[0],
      ),
    ).toThrow('origin-refused')
  // The shipped table names only the providers' own https origins: a loopback
  // mock, a fixture service or a `wss` handshake never reaches the published
  // build, which is what keeps the test harness out of it.
  for (const entry of supportedProviders) {
    expect(entry.service).not.toMatch(/^fixture-/u)
    expect(entry.origins.length).toBeGreaterThan(0)
    for (const origin of entry.origins) {
      const url = new URL(origin)
      expect(url.protocol).toBe('https:')
      expect(url.pathname).toBe('/')
      expect(url.hostname).not.toMatch(
        /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/u,
      )
    }
  }
  expect(fixtureEntries.map((entry) => entry.service)).toEqual([
    'fixture-a',
    'fixture-b',
    'fixture-c',
  ])
})

test('an ordinary origin does not authorize a handshake when the WS allowlist is absent', () => {
  const url = new URL('wss://fixture.invalid')
  expect(fixtureEntries[0].origins).toContain(url.origin)
  expect(() => checkHandshakeOrigin(url, fixtureEntries[0])).toThrow(
    'origin-refused',
  )
})

test('class C and D requests get zero vault reads even with a bearer placeholder', async () => {
  const h = await harness([row('c', { providerIds: ['fixture-c'] })])
  const consumer = h.consumers.get('fixture-c')
  if (!consumer) throw new Error('missing fixture-c member')
  for (const cls of ['C', 'D'] as const) {
    const options = {
      entry: { ...fixtureEntries[2], class: cls },
      placeholder,
      consumer,
    }
    const fetch = createFetch({ ...options, fetch: async () => new Response() })
    await expect(
      fetch('https://fixture.invalid', { headers: bearer }),
    ).rejects.toMatchObject({ code: 'placement-refused' })
    await expect(
      servingCallbacks(options).request(
        new URL('https://fixture.invalid'),
        new Headers(bearer),
      ),
    ).rejects.toMatchObject({ code: 'placement-refused' })
  }
  expect(h.reads).toEqual([])
})

test('foreign fetch inputs and callbacks pass through untouched', async () => {
  const h = await harness()
  const request = new Request('https://unlisted.invalid', {
    method: 'POST',
    headers: { authorization: 'Bearer user-key' },
    body: 'original',
  })
  const init = { headers: { 'x-api-key': 'user-key' } }
  let received: unknown[] = []
  const options = {
    entry: fixtureEntries[0],
    placeholder,
    consumer: h.consumer,
  }
  const fetch = createFetch({
    ...options,
    effectiveCredential: () => {
      throw new Error('foreign must bypass')
    },
    fetch: async (...args) => {
      received = args
      return new Response('foreign')
    },
  })
  expect(await (await fetch(request, init)).text()).toBe('foreign')
  expect(received[0]).toBe(request)
  expect(received[1]).toBe(init)
  expect(await request.text()).toBe('original')
  expect(
    await servingCallbacks(options).request(
      new URL(request.url),
      request.headers,
    ),
  ).toBeUndefined()
  expect(h.reads).toEqual([])
})

test('effective credential is checked afresh per owned request before buffering or reading vault', async () => {
  const h = await harness()
  let shadowed = false
  const fetch = createFetch({
    entry: fixtureEntries[0],
    placeholder,
    consumer: h.consumer,
    effectiveCredential: () => shadowed,
    fetch: async () => new Response('ok'),
  })
  await fetch('https://fixture.invalid', { headers: bearer })
  shadowed = true
  const request = new Request('https://fixture.invalid', {
    method: 'POST',
    body: 'untouched',
    headers: bearer,
  })
  await expect(fetch(request)).rejects.toMatchObject({
    code: 'credential-shadowed',
  })
  expect(h.reads).toEqual(['a'])
  expect(await request.text()).toBe('untouched')
})

test('class B rewrites from the served assertion after authorize and only then places the bearer', async () => {
  const h = await harness([
    row('b', { providerIds: ['fixture-b'], accountId: undefined }),
  ])
  const consumer = h.consumers.get('fixture-b')
  if (!consumer) throw new Error('missing fixture-b member')
  const options = { entry: fixtureEntries[1], placeholder, consumer }
  let observed = ''
  const fetch = createFetch({
    ...options,
    fetch: async (input) => {
      const request = input as Request
      observed = request.url
      expect(request.headers.get('authorization')).toBe('Bearer served-b')
      return new Response('ok')
    },
  })
  h.setGet(async () => ({
    material: 'served-b',
    recordVersion: 1,
    expiresAtMs: null,
    accountId: 'new/account',
  }))
  await fetch('https://fixture.invalid/client/v4/accounts/old/model', {
    headers: bearer,
  })
  expect(observed).toBe(
    'https://fixture.invalid/client/v4/accounts/new%2Faccount/model',
  )
  const holder = await servingCallbacks(options).request(
    new URL('https://fixture.invalid/client/v4/accounts/old/model'),
    new Headers(bearer),
  )
  expect(holder?.url.href).toBe(observed)
  h.setGet(async () => ({
    material: 'served-b',
    recordVersion: 1,
    expiresAtMs: null,
  }))
  await expect(
    fetch('https://fixture.invalid/client/v4/accounts/old/model', {
      headers: bearer,
    }),
  ).rejects.toMatchObject({ code: 'account-missing' })
  expect(h.reads).toHaveLength(3)
  h.setGet(async () => ({
    material: 'served-b',
    recordVersion: 1,
    expiresAtMs: null,
    accountId: 'account',
  }))
  await expect(
    fetch('https://fixture.invalid/other', { headers: bearer }),
  ).rejects.toMatchObject({ code: 'account-path-invalid' })
  await expect(
    fetch('https://fixture.invalid/wrong/v4/accounts/old/model', {
      headers: bearer,
    }),
  ).rejects.toMatchObject({ code: 'account-path-invalid' })
  h.setGet(async () => ({
    material: 'served-b',
    recordVersion: 1,
    expiresAtMs: null,
    accountId: '..',
  }))
  await expect(
    fetch('https://fixture.invalid/client/v4/accounts/old/model', {
      headers: bearer,
    }),
  ).rejects.toMatchObject({ code: 'account-path-invalid' })
})

const google = supportedProviders.find(
  (entry) => entry.service === 'google-platform',
) as ProviderEntry
const gemini =
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse'
const googleKey = { 'x-goog-api-key': placeholder }
const googleRow = row('apikey:google', { providerIds: ['google'] })

test('google-platform refuses every carrier but x-goog-api-key, any key in the query, and other origins, before any vault read', async () => {
  await withProviderHarness([googleRow], 'pi', google, async (h) => {
    let sends = 0
    const options = { entry: google, placeholder, consumer: h.consumer }
    const fetch = createFetch({
      ...options,
      host: 'pi',
      fetch: async () => {
        sends++
        return new Response('ok')
      },
    })
    const callbacks = servingCallbacks(options)
    const refused = async (
      url: string,
      headers: Record<string, string>,
      code: string,
    ) => {
      await expect(fetch(url, { headers })).rejects.toMatchObject({ code })
      await expect(
        callbacks.request(new URL(url), new Headers(headers)),
      ).rejects.toMatchObject({ code })
    }
    for (const headers of [
      bearer,
      { ...bearer, ...googleKey },
      { 'x-goog-api-key': `${placeholder}x` },
      { 'x-goog-api-key': `Bearer ${placeholder}` },
      { 'x-api-key': placeholder },
      { ...googleKey, 'x-extra': placeholder },
    ] as Record<string, string>[])
      await refused(gemini, headers, 'placement-refused')
    for (const query of [
      `&key=${placeholder}`,
      '&key=user-key',
      '&KEY=user-key',
      '&api_key=user-key',
      '&access_token=user-token',
    ]) {
      await refused(`${gemini}${query}`, googleKey, 'placement-refused')
    }
    // The placeholder in the query alone is a misplaced key, not a foreign
    // request.
    await refused(`${gemini}&key=${placeholder}`, {}, 'placement-refused')
    for (const url of [
      'http://generativelanguage.googleapis.com/v1beta/models/m:generateContent',
      'https://generativelanguage.googleapis.com:8443/v1beta/models/m:generateContent',
      'https://aiplatform.googleapis.com/v1/models/m:generateContent',
      'https://user@generativelanguage.googleapis.com/v1beta/models/m:generateContent',
    ])
      await refused(url, googleKey, 'origin-refused')
    // Only Gemini's generateContent API is served: Interactions and every
    // other API of the origin are refused, still before any vault read.
    for (const path of [
      '/v1beta/interactions',
      '/v1beta/interactions/abc',
      '/v1beta/models/m:countTokens',
      '/v1beta/models/m:embedContent',
      '/v1beta/models',
    ])
      await refused(
        `https://generativelanguage.googleapis.com${path}`,
        googleKey,
        'api-refused',
      )
    expect(h.reads).toEqual([])
    expect(sends).toBe(0)
  })
})

test('google-platform sends the vault key only in x-goog-api-key and drops Authorization', async () => {
  await withProviderHarness([googleRow], 'pi', google, async (h) => {
    const sent: Request[] = []
    const fetch = createFetch({
      entry: google,
      placeholder,
      consumer: h.consumer,
      host: 'pi',
      fetch: async (input) => {
        sent.push(input as Request)
        return new Response('ok')
      },
    })
    const secret = h.secretOf('apikey:google')
    const response = await fetch(gemini, {
      method: 'POST',
      headers: {
        ...googleKey,
        authorization: 'Bearer not-for-google',
        'content-type': 'application/json',
      },
      body: '{"contents":[]}',
    })
    expect(await response.text()).toBe('ok')
    expect(sent).toHaveLength(1)
    const request = sent[0] as Request
    expect(request.url).toBe(gemini)
    expect(request.headers.get('x-goog-api-key')).toBe(secret)
    expect(request.headers.get('authorization')).toBeNull()
    expect(
      [...request.headers].filter(([, value]) => value.includes(secret)),
    ).toEqual([['x-goog-api-key', secret]])
    expect(await request.text()).toBe('{"contents":[]}')
    // The OpenCode 2 callbacks place the key the same way.
    const holder = await servingCallbacks({
      entry: google,
      placeholder,
      consumer: h.consumer,
    }).request(
      new URL(gemini),
      new Headers({ ...googleKey, authorization: 'Bearer not-for-google' }),
    )
    expect(holder?.url.href).toBe(gemini)
    expect(holder?.headers.get('x-goog-api-key')).toBe(secret)
    expect(holder?.headers.has('authorization')).toBe(false)
    // A request without the placeholder is the user's own and passes as is.
    let foreign: unknown[] = []
    const passthrough = createFetch({
      entry: google,
      placeholder,
      consumer: h.consumer,
      fetch: async (...args) => {
        foreign = args
        return new Response('foreign')
      },
    })
    const init = { headers: { 'x-goog-api-key': 'user-key' } }
    await passthrough(`${gemini}&key=user-key`, init)
    expect(foreign).toEqual([`${gemini}&key=user-key`, init])
    expect(h.reads).toEqual(['apikey:google', 'apikey:google'])
  })
})

test('a bearer entry still owns only Authorization: Bearer', () => {
  expect(
    checkPlacement(
      new URL('https://fixture.invalid'),
      new Headers(bearer),
      placeholder,
      fixtureEntries[0],
    ),
  ).toBe('bearer')
  expect(
    checkPlacement(
      new URL(gemini),
      new Headers(googleKey),
      placeholder,
      google,
    ),
  ).toBe('x-goog-api-key')
  expect(() =>
    checkPlacement(
      new URL('https://fixture.invalid'),
      new Headers(googleKey),
      placeholder,
      fixtureEntries[0],
    ),
  ).toThrow('placement-refused')
})

const anthropic = supportedProviders.find(
  (entry) => entry.service === 'anthropic-platform',
) as ProviderEntry
const messages = 'https://api.anthropic.com/v1/messages?beta=true'
const anthropicKey = { 'x-api-key': placeholder }

test('anthropic-platform accepts either single carrier and sends only x-api-key without following redirects', async () => {
  const id = 'apikey:anthropic-platform'
  await withProviderHarness(
    [row(id, { providerIds: ['anthropic-platform'] })],
    'pi',
    anthropic,
    async (h) => {
      const sent: Request[] = []
      const options = { entry: anthropic, placeholder, consumer: h.consumer }
      const fetch = createFetch({
        ...options,
        host: 'pi',
        fetch: async (request) => {
          sent.push(request as Request)
          return new Response(null, {
            status: 307,
            headers: { location: '/v1/redirected-messages' },
          })
        },
      })
      const secret = h.secretOf(id)
      for (const inbound of [
        bearer,
        { ...anthropicKey, authorization: 'Bearer not-for-anthropic' },
      ]) {
        const placed = await servingCallbacks(options).request(
          new URL(messages),
          new Headers(inbound),
        )
        expect([...(placed?.headers ?? [])]).toEqual([['x-api-key', secret]])
        expect((await fetch(messages, { headers: inbound })).status).toBe(307)
      }
      expect(
        sent.map((request) => ({
          url: request.url,
          redirect: request.redirect,
          headers: [...request.headers],
        })),
      ).toEqual(
        Array.from({ length: 2 }, () => ({
          url: messages,
          redirect: 'manual',
          headers: [['x-api-key', secret]],
        })),
      )
    },
  )
})

test('anthropic-platform rejects duplicate, misplaced, and query keys and checks its exact origin', () => {
  const place = (url: string, headers: HeadersInit) =>
    checkPlacement(new URL(url), new Headers(headers), placeholder, anthropic)
  for (const headers of [
    { ...bearer, ...anthropicKey },
    { ...anthropicKey, 'x-second': placeholder },
    { 'x-api-key': `${placeholder}, ${placeholder}` },
    { 'x-goog-api-key': placeholder },
  ] as HeadersInit[])
    expect(() => place(messages, headers)).toThrow('placement-refused')
  for (const query of [
    'key=other',
    'api_key=other',
    'access_token=other',
    `other=${placeholder}`,
  ]) {
    expect(() => place(`${messages}&${query}`, bearer)).toThrow(
      'placement-refused',
    )
    expect(() => place(`${messages}&${query}`, anthropicKey)).toThrow(
      'placement-refused',
    )
  }
  expect(() => place(`${messages}&key=${placeholder}`, {})).toThrow(
    'placement-refused',
  )
  for (const url of [
    'http://api.anthropic.com/v1/messages',
    'https://api.anthropic.com:8443/v1/messages',
    'https://api.anthropic.com.example/v1/messages',
  ])
    expect(() => place(url, anthropicKey)).toThrow('origin-refused')
})

const keyHeaders = {
  bearer: ['authorization', '/inference/go/openai/v1/chat/completions'],
  'x-api-key': ['x-api-key', '/inference/go/anthropic/v1/messages'],
  'x-goog-api-key': [
    'x-goog-api-key',
    '/inference/go/google/v1beta/models/m:streamGenerateContent',
  ],
} as const
const keyValue = (kind: keyof typeof keyHeaders, value: string) =>
  kind === 'bearer' ? `Bearer ${value}` : value
const services = supportedProviders.filter((entry) => entry.placements)

test.each(
  services.flatMap((entry) =>
    (entry.placements ?? []).map(
      (kind) => [entry.service, kind, entry] as const,
    ),
  ),
)(
  '%s sends the key in %s, where the driver put the placeholder, and never on a redirect to another origin',
  async (_service, kind, entry) => {
    const [header, path] = keyHeaders[kind]
    const origin = entry.origins[0] as string
    const url = `${origin}${path}`
    const id = `apikey:${entry.service}`
    await withProviderHarness(
      [row(id, { providerIds: entry.ids })],
      'pi',
      entry,
      async (h) => {
        const sent: Request[] = []
        const locations = [
          // An origin that only looks like the service's, and its host over http.
          `${origin}.example/`,
          `${origin.replace('https:', 'http:')}/`,
        ]
        const options = { entry, placeholder, consumer: h.consumer }
        const secret = h.secretOf(id)
        // Headers of the person's own config that name another credential.
        const others = (entry.placements ?? [])
          .filter((other) => other !== kind)
          .map((other) => [keyHeaders[other][0], 'not-the-key'])
        const headers = {
          ...Object.fromEntries(others),
          [header]: keyValue(kind, placeholder),
        }
        for (const location of locations) {
          const response = await createFetch({
            ...options,
            host: 'pi',
            fetch: async (request) => {
              sent.push(request as Request)
              return new Response(null, { status: 307, headers: { location } })
            },
          })(url, { method: 'POST', headers, body: '{}' })
          expect(response.status).toBe(307)
        }
        const placed = await servingCallbacks(options).request(
          new URL(url),
          new Headers(headers),
        )
        expect(placed?.placed).toBe(kind)
        expect(sent.map((request) => request.url)).toEqual([url, url])
        for (const out of [...sent.map((r) => r.headers), placed?.headers])
          expect(
            [...(out ?? [])].filter(([name]) =>
              Object.values(keyHeaders).some(([key]) => key === name),
            ),
          ).toEqual([[header, keyValue(kind, secret)]])
      },
    )
  },
)

test('a service with several key headers refuses two carriers, a misplaced one, a key query, other origins and other Google APIs before the vault is read', () => {
  const go = services.find((entry) => entry.service === 'opencode-go')
  if (!go) throw new Error('missing opencode-go')
  const place = (path: string, headers: HeadersInit) =>
    checkPlacement(
      new URL(path, 'https://opencode.ai'),
      new Headers(headers),
      placeholder,
      go,
    )
  const [, chat] = keyHeaders.bearer
  const [, claude] = keyHeaders['x-api-key']
  const [, gemini] = keyHeaders['x-goog-api-key']
  for (const headers of [
    { ...bearer, 'x-api-key': placeholder },
    { ...bearer, 'x-goog-api-key': placeholder },
    { 'x-api-key': placeholder, 'x-goog-api-key': placeholder },
    { 'x-api-key': placeholder, 'x-second': placeholder },
    { 'api-key': placeholder },
    { authorization: placeholder },
    { 'x-api-key': `Bearer ${placeholder}` },
  ] as HeadersInit[])
    for (const path of [chat, claude, gemini])
      expect(() => place(path, headers)).toThrow('placement-refused')
  for (const header of ['x-api-key', 'x-goog-api-key'])
    expect(() =>
      place(`${gemini}?key=other`, { [header]: placeholder }),
    ).toThrow('placement-refused')
  for (const [header] of Object.values(keyHeaders))
    for (const origin of [
      'http://opencode.ai',
      'https://opencode.ai:8443',
      'https://api.opencode.ai',
    ])
      expect(() =>
        place(`${origin}${gemini}`, {
          [header]:
            header === 'authorization' ? `Bearer ${placeholder}` : placeholder,
        }),
      ).toThrow('origin-refused')
  const google = { 'x-goog-api-key': placeholder }
  expect(place('/inference/go/google/v1beta/interactions', google)).toBe(
    'x-goog-api-key',
  )
  for (const path of [
    '/inference/go/google/v1beta/interactions/some-id',
    '/inference/go/google/v1beta/models/m:countTokens',
    chat,
  ])
    expect(() => place(path, google)).toThrow('api-refused')
  // google-platform itself stays on generateContent.
  expect(() =>
    checkPlacement(
      new URL('https://generativelanguage.googleapis.com/v1beta/interactions'),
      new Headers(google),
      placeholder,
      supportedProviders.find(
        (entry) => entry.service === 'google-platform',
      ) as ProviderEntry,
    ),
  ).toThrow('api-refused')
})
