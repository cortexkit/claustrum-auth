// The published supported-provider table (design section 5.4) against fakes:
// which vault row becomes which provider's account on each host, where an
// owned request may send the key, and that the published build lists the live
// providers while the fixtures stay out of it.
import { expect, test } from 'bun:test'
import type { VaultRowFacts } from '@cortexkit/common-auth/claustrum'
import {
  classifyRow,
  createFetch,
  type Host,
  type RefusalCode,
  servingCallbacks,
} from '../src/index.ts'
import {
  catalogFor,
  fixtureEntries,
  liveFacts,
  publishedFacts,
  supportedProviders,
  tableByService,
} from '../test-entry.ts'
import { bearer, placeholder, row, withProviderHarness } from './fakes.ts'
import { withTestTiming } from './phase-timing.ts'

type Outcome =
  | { kind: 'mine'; member: string }
  | { kind: 'refused'; code: RefusalCode }

// The vault rows the operator holds, as the vault lists them: credential ids,
// fleet provider ids, credential type and categories. Classification routes on
// this metadata only; the one exception is cline-pass, matched by its exact
// credential id because its row deliberately carries no provider id.
const vaultRows: {
  credential: string
  providerIds: readonly string[]
  credentialType?: 'oauth' | 'apikey'
  categories?: readonly string[]
  expected: (host: Host) => Outcome
}[] = [
  {
    credential: 'apikey:cerebras',
    providerIds: ['cerebras'],
    expected: () => ({ kind: 'mine', member: 'cerebras' }),
  },
  {
    credential: 'apikey:deepseek',
    providerIds: ['deepseek'],
    expected: () => ({ kind: 'mine', member: 'deepseek' }),
  },
  {
    // The fleet id `fireworks-ai` is OpenCode's id too; Pi serves it as its
    // own `fireworks`.
    credential: 'apikey:fireworks-ai',
    providerIds: ['fireworks-ai'],
    expected: (host) => ({
      kind: 'mine',
      member: host === 'pi' ? 'fireworks' : 'fireworks-ai',
    }),
  },
  {
    credential: 'apikey:inception',
    providerIds: ['inception'],
    expected: (host) =>
      host === 'pi'
        ? { kind: 'refused', code: 'not-on-this-host' }
        : { kind: 'mine', member: 'inception' },
  },
  {
    credential: 'apikey:ollama-cloud',
    providerIds: ['ollama-cloud'],
    categories: ['llm-provider', 'web-search'],
    expected: (host) =>
      host === 'pi'
        ? { kind: 'refused', code: 'not-on-this-host' }
        : { kind: 'mine', member: 'ollama-cloud' },
  },
  {
    credential: 'apikey:openrouter',
    providerIds: ['openrouter'],
    expected: () => ({ kind: 'mine', member: 'openrouter' }),
  },
  {
    credential: 'apikey:cloudflare-workers-ai',
    providerIds: ['cloudflare-workers-ai'],
    expected: () => ({ kind: 'mine', member: 'cloudflare-workers-ai' }),
  },
  {
    credential: 'apikey:synthetic',
    providerIds: ['synthetic'],
    expected: (host) =>
      host === 'pi'
        ? { kind: 'refused', code: 'not-on-this-host' }
        : { kind: 'mine', member: 'synthetic' },
  },
  {
    credential: 'apikey:minimax-coding-plan',
    providerIds: ['minimax-coding-plan'],
    expected: (host) =>
      host === 'opencode2'
        ? { kind: 'mine', member: 'minimax-coding-plan' }
        : { kind: 'refused', code: 'not-on-this-host' },
  },
  {
    // The fleet id names Kimi's coding plan; each host has its own id for it.
    credential: 'apikey:kimi-for-coding',
    providerIds: ['kimi-code-plan-global'],
    expected: (host) => ({
      kind: 'mine',
      member: host === 'pi' ? 'kimi-coding' : 'kimi-code-plan-global',
    }),
  },
  {
    credential: 'apikey:typesafe',
    providerIds: ['typesafe'],
    expected: (host) =>
      host === 'pi'
        ? { kind: 'refused', code: 'not-on-this-host' }
        : { kind: 'mine', member: 'typesafe' },
  },
  {
    // No provider id on purpose, so fleet routing never picks it.
    credential: 'apikey:cline-pass',
    providerIds: [],
    expected: (host) =>
      host === 'pi'
        ? { kind: 'refused', code: 'not-on-this-host' }
        : { kind: 'mine', member: 'cline-pass' },
  },
  {
    // `meta-native` marks a row a dedicated plugin may own later; no such
    // plugin exists, and the reserved matrix does not name `meta`.
    credential: 'oauth:meta',
    providerIds: ['meta'],
    credentialType: 'oauth',
    categories: ['llm-provider', 'meta-native'],
    expected: () => ({ kind: 'mine', member: 'meta' }),
  },
  {
    credential: 'oauth:xai',
    providerIds: ['xai'],
    credentialType: 'oauth',
    categories: ['llm-provider', 'xai-native'],
    expected: () => ({ kind: 'mine', member: 'xai' }),
  },
  {
    credential: 'apikey:opencode-go',
    providerIds: ['opencode-go'],
    expected: () => ({ kind: 'mine', member: 'opencode-go' }),
  },
  {
    credential: 'apikey:opencode-zen',
    providerIds: ['opencode'],
    expected: (host) =>
      host === 'opencode2'
        ? { kind: 'refused', code: 'not-on-this-host' }
        : { kind: 'mine', member: 'opencode' },
  },
]

const hosts: Host[] = ['opencode1', 'opencode2', 'pi']

function facts(item: (typeof vaultRows)[number]): VaultRowFacts {
  return {
    credentialId: item.credential,
    credentialType: item.credentialType === 'oauth' ? 'oauth' : 'api_key',
    authMethod: item.credentialType === 'oauth' ? 'oauth' : 'apikey',
    categories: item.categories ?? ['llm-provider'],
    providerIds: item.providerIds,
  }
}

test('every live entry maps its fleet ids to a host id on each host it lists', () => {
  expect(supportedProviders.map((entry) => entry.service)).toEqual([
    'cerebras',
    'cline-pass',
    'deepseek',
    'fireworks',
    'inception',
    'kimi-coding',
    'minimax-coding-plan',
    'ollama-cloud',
    'openrouter',
    'cloudflare-workers-ai',
    'synthetic',
    'typesafe',
    'meta',
    'xai',
    'opencode-go',
    'opencode-zen',
    'google-platform',
    'openai-platform',
    'anthropic-platform',
  ])
  for (const entry of supportedProviders) {
    // Only Cloudflare's URL holds an account id the plugin has to fill in.
    expect(entry.class).toBe(
      entry.service === 'cloudflare-workers-ai' ? 'B' : 'A',
    )
    expect(entry.accountPath).toEqual(
      entry.service === 'cloudflare-workers-ai'
        ? ['client', 'v4', 'accounts']
        : undefined,
    )
    expect(entry.ids.length).toBeGreaterThan(0)
    for (const origin of entry.origins)
      expect(new URL(origin).protocol).toBe('https:')
  }
  // OpenCode 2's native Responses drivers may use WebSockets to their own
  // origins over TLS.
  expect(
    Object.fromEntries(
      supportedProviders.flatMap((entry) =>
        entry.handshakeOrigins ? [[entry.service, entry.handshakeOrigins]] : [],
      ),
    ),
  ).toEqual({
    xai: ['wss://api.x.ai'],
    'openai-platform': ['wss://api.openai.com'],
  })
  const hostIds = (host: Host) =>
    Object.fromEntries(
      supportedProviders.flatMap((entry) =>
        entry.hosts[host] ? [[entry.service, entry.hosts[host]]] : [],
      ),
    )
  expect(hostIds('opencode1')).toEqual({
    cerebras: 'cerebras',
    'cline-pass': 'cline-pass',
    deepseek: 'deepseek',
    fireworks: 'fireworks-ai',
    inception: 'inception',
    'kimi-coding': 'kimi-code-plan-global',
    'ollama-cloud': 'ollama-cloud',
    openrouter: 'openrouter',
    'cloudflare-workers-ai': 'cloudflare-workers-ai',
    synthetic: 'synthetic',
    typesafe: 'typesafe',
    meta: 'meta',
    xai: 'xai',
    'opencode-go': 'opencode-go',
    'opencode-zen': 'opencode',
    'google-platform': 'google-platform',
  })
  // OpenCode Zen's stored credential is read by the host's Console plugin
  // outside the request hooks.
  const { 'opencode-zen': _zen, ...opencode2 } = hostIds('opencode1')
  expect(hostIds('opencode2')).toEqual({
    ...opencode2,
    'minimax-coding-plan': 'minimax-coding-plan',
    'openai-platform': 'openai-platform',
    'anthropic-platform': 'anthropic-platform',
  })
  expect(hostIds('pi')).toEqual({
    cerebras: 'cerebras',
    deepseek: 'deepseek',
    fireworks: 'fireworks',
    'kimi-coding': 'kimi-coding',
    openrouter: 'openrouter',
    'cloudflare-workers-ai': 'cloudflare-workers-ai',
    meta: 'meta',
    xai: 'xai',
    'opencode-go': 'opencode-go',
    'opencode-zen': 'opencode',
    'google-platform': 'google-platform',
    'openai-platform': 'openai-platform',
    'anthropic-platform': 'anthropic-platform',
  })
  expect(
    Object.fromEntries(
      supportedProviders.flatMap((entry) =>
        entry.placement ? [[entry.service, entry.placement]] : [],
      ),
    ),
  ).toEqual({
    'google-platform': 'x-goog-api-key',
    'anthropic-platform': 'x-api-key',
  })
  // Only Fireworks and OpenCode's own two services take the key in more than one
  // header.
  expect(
    Object.fromEntries(
      supportedProviders.flatMap((entry) =>
        entry.placements || entry.googleInteractions || entry.replyBilling
          ? [[entry.service, entry.placements]]
          : [],
      ),
    ),
  ).toEqual({
    fireworks: ['bearer', 'x-api-key'],
    'opencode-go': ['bearer', 'x-api-key', 'x-goog-api-key'],
    'opencode-zen': ['bearer', 'x-api-key', 'x-goog-api-key'],
  })
})

test('each shipped origin is the provider API host, and no other host of it is allowed', () => {
  const shipped: Record<string, readonly string[]> = Object.fromEntries(
    supportedProviders.map((entry) => [entry.service, entry.origins]),
  )
  expect(shipped).toEqual({
    cerebras: ['https://api.cerebras.ai'],
    'cline-pass': ['https://api.cline.bot'],
    deepseek: ['https://api.deepseek.com'],
    fireworks: ['https://api.fireworks.ai', 'https://us.api.fireworks.ai'],
    inception: ['https://api.inceptionlabs.ai'],
    'kimi-coding': ['https://api.kimi.com', 'https://api.kimi.ai'],
    'minimax-coding-plan': ['https://api.minimax.io'],
    'ollama-cloud': ['https://ollama.com'],
    openrouter: ['https://openrouter.ai'],
    'cloudflare-workers-ai': ['https://api.cloudflare.com'],
    synthetic: ['https://api.synthetic.new'],
    typesafe: ['https://api.typesafe.ai'],
    meta: ['https://api.meta.ai'],
    xai: ['https://api.x.ai'],
    'opencode-go': ['https://opencode.ai'],
    'opencode-zen': ['https://opencode.ai'],
    'google-platform': ['https://generativelanguage.googleapis.com'],
    'openai-platform': ['https://api.openai.com'],
    'anthropic-platform': ['https://api.anthropic.com'],
  })
})

test('the operator vault rows route to their provider on every host, and nowhere else', () => {
  for (const host of hosts) {
    const hostFacts = liveFacts(host)
    for (const item of vaultRows) {
      expect([
        item.credential,
        host,
        classifyRow(facts(item), hostFacts),
      ]).toEqual([item.credential, host, item.expected(host)])
    }
  }
})

test.each(hosts)(
  'Ollama Cloud on %s serves only its exact origin or refuses the absent host',
  async (host) => {
    const item = vaultRows.find(
      (item) => item.credential === 'apikey:ollama-cloud',
    )
    if (!item) throw new Error('missing Ollama Cloud vault row')
    expect(
      classifyRow(facts(item), publishedFacts(host, ['ollama-cloud'])),
    ).toEqual(item.expected(host))
    if (host === 'pi') return
    const entry = tableByService.get('ollama-cloud')
    if (!entry) throw new Error('missing Ollama Cloud entry')
    const rows = [
      row(item.credential, {
        providerIds: item.providerIds,
        categories: item.categories,
      }),
    ]
    await withProviderHarness(rows, host, entry, async (h, signal) => {
      const consumer = h.consumers.get('ollama-cloud')
      if (!consumer) throw new Error('missing Ollama Cloud member')
      let sends = 0
      const fetch = createFetch({
        entry,
        consumer,
        placeholder,
        fetch: async (input) => {
          const request = input as Request
          expect(request.url).toBe('https://ollama.com/v1/chat/completions')
          expect(request.headers.get('authorization')).toBe(
            `Bearer ${h.secretOf(item.credential)}`,
          )
          sends++
          return new Response('ok')
        },
      })
      expect(
        await (
          await fetch('https://ollama.com/v1/chat/completions', {
            headers: bearer,
            signal,
          })
        ).text(),
      ).toBe('ok')
      const reads = h.reads.length
      for (const origin of [
        'https://ollama.com.evil',
        'https://api.ollama.com',
        'https://ollama.com:8443',
        'http://ollama.com',
      ])
        await expect(
          fetch(`${origin}/v1/chat/completions`, { headers: bearer, signal }),
        ).rejects.toMatchObject({ code: 'origin-refused' })
      expect(h.reads).toHaveLength(reads)
      expect(sends).toBe(1)
    })
  },
)

test.each(hosts)(
  'Synthetic on %s serves only its exact origin or refuses the absent host',
  async (host) => {
    const item = vaultRows.find(
      (item) => item.credential === 'apikey:synthetic',
    )
    if (!item) throw new Error('missing Synthetic vault row')
    expect(
      classifyRow(facts(item), publishedFacts(host, ['synthetic'])),
    ).toEqual(item.expected(host))
    if (host === 'pi') return
    const entry = tableByService.get('synthetic')
    if (!entry) throw new Error('missing Synthetic entry')
    const rows = [row(item.credential, { providerIds: item.providerIds })]
    await withProviderHarness(rows, host, entry, async (h, signal) => {
      const consumer = h.consumers.get('synthetic')
      if (!consumer) throw new Error('missing Synthetic member')
      let sends = 0
      const fetch = createFetch({
        entry,
        consumer,
        placeholder,
        fetch: async (input) => {
          expect((input as Request).headers.get('authorization')).toBe(
            `Bearer ${h.secretOf(item.credential)}`,
          )
          sends++
          return new Response('ok')
        },
      })
      expect(
        await (
          await fetch('https://api.synthetic.new/openai/v1/chat/completions', {
            headers: bearer,
            signal,
          })
        ).text(),
      ).toBe('ok')
      const reads = h.reads.length
      await expect(
        fetch('https://api.synthetic.new.evil/openai/v1/chat/completions', {
          headers: bearer,
          signal,
        }),
      ).rejects.toMatchObject({ code: 'origin-refused' })
      expect(h.reads).toHaveLength(reads)
      expect(sends).toBe(1)
    })
  },
)

test('cline-pass is served by its exact credential id only while the row has no provider id', () => {
  const cline = vaultRows.find(
    (item) => item.credential === 'apikey:cline-pass',
  )
  if (!cline) throw new Error('no cline-pass row')
  for (const host of hosts) {
    const hostFacts = liveFacts(host)
    // Another credential with no provider id is not cline-pass, however
    // close its name: the match is exact, with no prefix or pattern.
    for (const credential of [
      'apikey:cline-pass-2',
      'apikey:cline',
      'APIKEY:CLINE-PASS',
      'apikey:cline-pass ',
    ])
      expect(
        classifyRow({ ...facts(cline), credentialId: credential }, hostFacts),
      ).toEqual({
        kind: 'refused',
        code: 'unmapped',
      })
    // Once the row names a provider, the credential id plays no part: the
    // row is classified by its ids like any other.
    expect(
      classifyRow({ ...facts(cline), providerIds: ['deepseek'] }, hostFacts),
    ).toEqual({ kind: 'mine', member: 'deepseek' })
    expect(
      classifyRow(
        { ...facts(cline), providerIds: ['a-fleet-id-the-table-lacks'] },
        hostFacts,
      ),
    ).toEqual({ kind: 'refused', code: 'unsupported-provider' })
  }
})

test('fleet ids map to each host id: fireworks-ai on Pi is fireworks, kimi-code-plan-global is kimi on both hosts', () => {
  const row = (providerIds: string[]): VaultRowFacts => ({
    credentialId: 'opaque',
    credentialType: 'api_key',
    authMethod: 'apikey',
    categories: ['llm-provider'],
    providerIds,
  })
  for (const host of hosts) {
    const facts = liveFacts(host)
    expect(classifyRow(row(['fireworks-ai']), facts)).toEqual({
      kind: 'mine',
      member: host === 'pi' ? 'fireworks' : 'fireworks-ai',
    })
    expect(classifyRow(row(['kimi-code-plan-global']), facts)).toEqual({
      kind: 'mine',
      member: host === 'pi' ? 'kimi-coding' : 'kimi-code-plan-global',
    })
    // A fleet id the table has no mapping for is refused, never guessed.
    expect(classifyRow(row(['kimi-code-plan-cn']), facts)).toEqual({
      kind: 'refused',
      code: 'unsupported-provider',
    })
    // A host id beside the fleet id is not a fleet id, so the row is refused
    // as naming two things rather than served under either.
    expect(classifyRow(row(['fireworks-ai', 'fireworks']), facts)).toEqual({
      kind: 'refused',
      code: 'mixed-services',
    })
  }
})

test('a row naming this batch beside another service is refused rather than guessing', () => {
  const facts = liveFacts('opencode2')
  expect(
    classifyRow(
      {
        credentialId: 'opaque',
        credentialType: 'api_key',
        authMethod: 'apikey',
        categories: ['llm-provider'],
        providerIds: ['deepseek', 'openrouter'],
      },
      facts,
    ),
  ).toEqual({ kind: 'refused', code: 'mixed-services' })
  expect(
    classifyRow(
      {
        credentialId: 'opaque',
        credentialType: 'api_key',
        authMethod: 'apikey',
        categories: ['llm-provider'],
        providerIds: ['deepseek', 'anthropic'],
      },
      facts,
    ),
  ).toEqual({ kind: 'refused', code: 'reserved-provider' })
  // Google's API key is served on its own, never beside another service.
  expect(
    classifyRow(
      {
        credentialId: 'opaque',
        credentialType: 'api_key',
        authMethod: 'apikey',
        categories: ['llm-provider'],
        providerIds: ['deepseek', 'google'],
      },
      facts,
    ),
  ).toEqual({ kind: 'refused', code: 'mixed-services' })
})

test('a live provider is refused on a host whose catalog no longer knows it', () => {
  expect(
    classifyRow(
      {
        credentialId: 'apikey:openrouter',
        credentialType: 'api_key',
        authMethod: 'apikey',
        categories: ['llm-provider'],
        providerIds: ['openrouter'],
      },
      publishedFacts('opencode2', ['deepseek']),
    ),
  ).toEqual({ kind: 'refused', code: 'unknown-to-host' })
})

test('Kimi global plan is served under the catalog id, not the retired provider id', () => {
  for (const host of ['opencode1', 'opencode2'] as const)
    expect(
      classifyRow(
        {
          credentialId: 'apikey:kimi-for-coding',
          credentialType: 'api_key',
          authMethod: 'apikey',
          categories: ['llm-provider'],
          providerIds: ['kimi-code-plan-global'],
        },
        publishedFacts(host, ['kimi-code-plan-global']),
      ),
    ).toEqual({
      kind: 'mine',
      member: 'kimi-code-plan-global',
    })
})

test('Kimi serves both documented regions but refuses origin and path lookalikes before reading the vault', async () => {
  const entry = tableByService.get('kimi-coding')
  if (!entry) throw new Error('missing Kimi entry')
  const rows = [row('kimi', { providerIds: ['kimi-code-plan-global'] })]
  await withProviderHarness(rows, 'opencode1', entry, async (h, signal) => {
    const consumer = h.consumers.get('kimi-code-plan-global')
    if (!consumer) throw new Error('missing Kimi global-plan member')
    const sent: string[] = []
    const fetch = createFetch({
      entry,
      consumer,
      placeholder,
      fetch: async (input) => {
        const request = input as Request
        expect(request.headers.get('authorization')).toBe(
          `Bearer ${h.secretOf('kimi')}`,
        )
        sent.push(request.url)
        return new Response('OK')
      },
    })
    for (const origin of ['https://api.kimi.com', 'https://api.kimi.ai'])
      expect(
        await (
          await fetch(`${origin}/coding/v1/chat/completions`, {
            headers: bearer,
            signal,
          })
        ).text(),
      ).toBe('OK')
    const reads = h.reads.length
    for (const url of [
      'https://api.kimi.ai.example/coding/v1/chat/completions',
      'https://kimi.ai/coding/v1/chat/completions',
      'https://other.kimi.ai/coding/v1/chat/completions',
      'https://api.kimi.ai:8443/coding/v1/chat/completions',
      'http://api.kimi.ai/coding/v1/chat/completions',
      'https://example.com/https://api.kimi.ai/coding/v1/chat/completions',
      'https://api.kimi.ai@example.com/coding/v1/chat/completions',
    ])
      await expect(
        fetch(url, { headers: bearer, signal }),
      ).rejects.toMatchObject({
        code: 'origin-refused',
      })
    expect(h.reads).toHaveLength(reads)
    expect(sent).toHaveLength(2)
  })
})

test('the catalog a test host is given holds both the live and the fixture providers', () => {
  for (const host of hosts) {
    const catalog = catalogFor(host)
    for (const entry of supportedProviders) {
      const id = entry.hosts[host]
      if (id) expect(catalog).toContain(id)
    }
    for (const entry of fixtureEntries) {
      const id = entry.hosts[host]
      if (id) expect(catalog).toContain(id)
    }
  }
  expect(tableByService.get('fireworks')?.origins).toEqual([
    'https://api.fireworks.ai',
    'https://us.api.fireworks.ai',
  ])
})

for (const host of hosts) {
  for (const item of vaultRows) {
    const outcome = item.expected(host)
    if (outcome.kind !== 'mine') continue
    const name = `a shipped provider serves its vault row only to its documented origin (${host}: ${outcome.member})`
    test(name, () =>
      withTestTiming(name, async () => {
        const rows = [
          row(item.credential, {
            providerIds: item.providerIds,
            credentialType: item.credentialType ?? 'apikey',
            authMethod: item.credentialType === 'oauth' ? 'oauth' : 'apikey',
            ...(item.credentialType === 'oauth'
              ? { refreshAdapter: item.providerIds[0] }
              : {}),
            categories: [...(item.categories ?? ['llm-provider'])],
            accountId: `account-${item.credential}`,
          }),
        ]
        const entry = supportedProviders.find(
          (candidate) => candidate.hosts[host] === outcome.member,
        )
        if (!entry) throw new Error(`no entry for ${outcome.member}`)
        await withProviderHarness(rows, host, entry, async (h, signal) => {
          const consumer = h.consumers.get(outcome.member)
          if (!consumer)
            throw new Error(`no ${outcome.member} member on ${host}`)
          // The provider's own origin is served with the row's key.
          let reached = ''
          const fetch = createFetch({
            entry,
            placeholder,
            consumer,
            fetch: async (input) => {
              reached = (input as Request).headers.get('authorization') ?? ''
              return new Response('ok')
            },
          })
          const allowed = new URL(entry.origins[0] as string)
          const account = entry.accountPath
            ? `/${entry.accountPath.join('/')}/account`
            : ''
          const path = `${account}/v1/chat/completions`
          expect(
            await (
              await fetch(new URL(path, allowed).href, {
                headers: bearer,
                signal,
              })
            ).text(),
          ).toBe('ok')
          expect(reached).toBe(`Bearer ${h.secretOf(item.credential)}`)
          // A lookalike host, or the provider's API host on another port or scheme,
          // is refused before the vault is read and never sees a request.
          const reads = h.reads.length
          for (const lookalike of [
            `${allowed.protocol}//${allowed.hostname}.example`,
            `${allowed.protocol}//${allowed.hostname}:8443`,
            `https://${allowed.hostname.split('.').slice(1).join('.')}`,
          ]) {
            await expect(
              fetch(new URL('/v1/chat/completions', lookalike).href, {
                headers: bearer,
                signal,
              }),
            ).rejects.toMatchObject({ code: 'origin-refused' })
          }
          expect(h.reads).toHaveLength(reads)
          expect(reached).toBe(`Bearer ${h.secretOf(item.credential)}`)
        })
      }),
    )
  }
}

test('a shipped provider refuses a misplaced placeholder with no vault read', async () => {
  const entry = tableByService.get('deepseek')
  if (!entry) throw new Error('missing deepseek entry')
  const rows = [row('apikey:deepseek', { providerIds: ['deepseek'] })]
  await withProviderHarness(rows, 'opencode2', entry, async (h, signal) => {
    const consumer = h.consumers.get('deepseek')
    if (!consumer) throw new Error('missing deepseek member')
    const options = { entry, placeholder, consumer }
    const fetch = createFetch({
      ...options,
      fetch: async () => {
        throw new Error('must not send')
      },
    })
    for (const headers of [
      { 'x-api-key': placeholder },
      { ...bearer, 'x-api-key': placeholder },
      { authorization: placeholder },
    ] as Record<string, string>[]) {
      await expect(
        fetch('https://api.deepseek.com/v1/chat/completions', {
          headers,
          signal,
        }),
      ).rejects.toMatchObject({ code: 'placement-refused' })
      await expect(
        servingCallbacks(options).request(
          new URL('https://api.deepseek.com/v1/chat/completions'),
          new Headers(headers),
        ),
      ).rejects.toMatchObject({ code: 'placement-refused' })
    }
    expect(h.reads).toEqual([])
  })
})
