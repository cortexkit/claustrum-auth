// Cloudflare Workers AI's URL holds the account id. Every request gets the one
// of the vault receipt that serves it, and the key goes nowhere without it.
import { expect, test } from 'bun:test'
import {
  createFetch,
  listedAccountIds,
  type ProviderEntry,
  supportedProviders,
} from '../test-entry.ts'
import {
  bearer,
  placeholder,
  vaultRowFor,
  withProviderHarness,
} from './fakes.ts'
import { routing } from './routing-fixtures.ts'

const entry = supportedProviders.find(
  (item) => item.service === 'cloudflare-workers-ai',
) as ProviderEntry
const first = '0123456789abcdef0123456789abcdef'
const second = 'fedcba9876543210fedcba9876543210'
const api = 'https://api.cloudflare.com/client/v4/accounts'
// What Pi's base URL looks like while no account id is configured.
const url = `${api}/{CLOUDFLARE_ACCOUNT_ID}/ai/v1/chat/completions`
const a = vaultRowFor(entry, { id: 'a', accountId: first })
const b = vaultRowFor(entry, { id: 'b', accountId: second })

type World = Parameters<Parameters<typeof withProviderHarness>[3]>[0]

function serving(
  h: World,
  reply: (request: Request) => Response,
  options: Partial<Parameters<typeof createFetch>[0]> = {},
) {
  const sent: { url: string; key: string | null }[] = []
  const send = createFetch({
    entry,
    placeholder,
    consumer: h.consumer,
    host: 'pi',
    fetch: async (input) => {
      const request = new Request(input)
      sent.push({ url: request.url, key: request.headers.get('authorization') })
      return reply(request)
    },
    ...options,
  })
  return { sent, send }
}

test('two Cloudflare keys of two accounts each go to their own account', async () => {
  await withProviderHarness([a, b], 'pi', entry, async (h) => {
    expect(listedAccountIds(h.consumer)).toEqual([first, second])
    const { sent, send } = serving(h, (request) =>
      request.url.includes(first)
        ? new Response('limited', { status: 429 })
        : new Response('ok'),
    )
    expect(await (await send(url, { headers: bearer })).text()).toBe('ok')
    expect(sent).toEqual([
      {
        url: `${api}/${first}/ai/v1/chat/completions`,
        key: `Bearer ${h.secretOf('a')}`,
      },
      {
        url: `${api}/${second}/ai/v1/chat/completions`,
        key: `Bearer ${h.secretOf('b')}`,
      },
    ])
  })
})

test('a Cloudflare key without an account id is refused and sent nowhere', async () => {
  const missing = { ...a, accountId: undefined }
  await withProviderHarness([missing], 'pi', entry, async (h) => {
    expect(h.consumer.routingRows()).toHaveLength(1)
    expect(listedAccountIds(h.consumer)).toEqual([])
    const { sent, send } = serving(h, () => new Response('ok'))
    await expect(send(url, { headers: bearer })).rejects.toMatchObject({
      code: 'account-missing',
    })
    expect(sent).toEqual([])
  })
})

test("a redirect never carries Cloudflare's key to another origin, nor to another account", async () => {
  await withProviderHarness([a], 'pi', entry, async (h) => {
    const cross = serving(h, () =>
      Response.redirect('https://elsewhere.invalid/landing', 307),
    )
    const answered = await cross.send(url, { headers: bearer })
    expect(answered.status).toBe(307)
    expect(cross.sent.map((request) => new URL(request.url).origin)).toEqual([
      'https://api.cloudflare.com',
    ])
    const same = serving(h, (request) =>
      request.url.endsWith('/moved')
        ? new Response('ok')
        : new Response(null, {
            status: 307,
            headers: { location: `${api}/${second}/ai/v1/moved` },
          }),
    )
    expect(await (await same.send(url, { headers: bearer })).text()).toBe('ok')
    expect(same.sent.at(-1)?.url).toBe(`${api}/${first}/ai/v1/moved`)
  })
})

test('routing chooses the Cloudflare key before the vault is read', async () => {
  await withProviderHarness([a, b], 'pi', entry, async (h) => {
    const readsWhenAsked: number[] = []
    routing(async () => {
      readsWhenAsked.push(h.reads.length)
      return { account_id: second }
    })
    const { sent, send } = serving(h, () => new Response('ok'), {
      routing: {
        sessionId: 'session',
        provider: 'cloudflare-workers-ai',
        modelId: 'model',
      },
    })
    await send(url, { headers: bearer })
    expect(readsWhenAsked).toEqual([0])
    expect(h.reads).toEqual(['b'])
    expect(sent.map((request) => request.url)).toEqual([
      `${api}/${second}/ai/v1/chat/completions`,
    ])
  })
})
