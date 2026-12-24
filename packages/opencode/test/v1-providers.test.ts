// OpenCode 1 gets a member for every shipped provider it lists. Each member
// serves its vault key only to the provider's documented origin.
import { expect, onTestFinished, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { vaultRowFor, withProviderHarness } from '../../core/test/fakes.ts'
import {
  catalogFor,
  createCore,
  supportedProviders,
} from '../../core/test-entry.ts'
import { providerFetch } from '../src/v1/fetch.ts'
import { placeholderFor } from '../src/v1/placeholder.ts'
import { scratchRoot } from './scratch-root.ts'

// Discovery saves one private roster per member, even for empty rosters.
// Use only the member being served to avoid unrelated ACL writes on Windows.
test.each(
  supportedProviders
    .filter((entry) => entry.hosts.opencode1)
    .map((entry) => [entry.hosts.opencode1 as string, entry] as const),
)(
  '%s is served with its vault key to its origin, and a lookalike origin is refused',
  async (provider, entry) => {
    // Cline Pass uses its exact credential id. Other rows carry the fleet id,
    // which need not be the same as the OpenCode 1 provider id.
    const vaultRow = vaultRowFor(entry)
    await withProviderHarness(
      [vaultRow],
      'opencode1',
      entry,
      async (h, signal) => {
        const origin = new URL(entry.origins[0] as string)
        const credential = vaultRow.id
        expect(h.consumer.routingRows()).toHaveLength(1)
        expect(await readdir(path.dirname(h.hub.rosterPath(provider)))).toEqual(
          [`${provider}.json`],
        )
        const calls: { auth: string | null; url: string }[] = []
        const fetch = providerFetch({
          provider,
          entry,
          consumer: h.consumer,
          previous: async () => new Response('foreign'),
          transport: async (input) => {
            const request = input as Request
            calls.push({
              auth:
                entry.placement === 'x-goog-api-key'
                  ? request.headers.get('x-goog-api-key')
                  : request.headers.get('authorization'),
              url: request.url,
            })
            return new Response('ok')
          },
          envNames: async () => [],
          env: () => ({}),
          platform: 'linux',
        })
        const placeholder = placeholderFor(provider)
        // google-platform's driver sends Google's key header to Gemini's
        // generateContent path; every other entry, a bearer to chat completions.
        const google = entry.placement === 'x-goog-api-key'
        const endpoint = google
          ? '/v1beta/models/m:streamGenerateContent'
          : entry.accountPath
            ? `/${entry.accountPath.join('/')}/seed/ai/v1/chat/completions`
            : '/v1/chat/completions'
        const owned: Record<string, string> = google
          ? { 'x-goog-api-key': placeholder }
          : { authorization: `Bearer ${placeholder}` }
        const url = new URL(endpoint, origin).href
        expect(
          await (await fetch(url, { headers: owned, signal })).text(),
        ).toBe('ok')
        expect(calls.at(-1)).toEqual({
          auth: google
            ? `secret-${credential}-1`
            : `Bearer secret-${credential}-1`,
          url: entry.accountPath
            ? url.replace('seed', encodeURIComponent(`account-${credential}`))
            : url,
        })
        for (const lookalike of [
          `${origin.protocol}//${origin.hostname}.example`,
          `${origin.protocol}//${origin.hostname}:8443`,
          `http://${origin.hostname}`,
        ]) {
          await expect(
            fetch(new URL(endpoint, lookalike).href, {
              headers: owned,
              signal,
            }),
          ).rejects.toMatchObject({
            name: 'ClaustrumRefusal',
            code: 'origin-refused',
          })
        }
        // A refusal reads nothing: one row, one read for the served request.
        expect([provider, h.reads]).toEqual([provider, [credential]])
      },
    )
  },
)

test('every live provider OpenCode 1 lists has a member, and no fixture provider has one', () => {
  const scratch = scratchRoot()
  mkdirSync(scratch, { recursive: true })
  const dir = mkdtempSync(path.join(scratch, 'oc1-members-'))
  let core: ReturnType<typeof createCore> | undefined
  onTestFinished(async () => {
    try {
      await core?.hub.dispose()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  // Members are registered at construction. Discovery and its private files
  // are exercised one provider at a time by the serving tests above.
  core = createCore({
    stateDir: dir,
    tokenPath: path.join(dir, 'token.json'),
    facts: { host: 'opencode1', catalog: catalogFor('opencode1') },
  })
  expect([...core.consumers.keys()].sort()).toEqual(
    supportedProviders.flatMap((entry) => entry.hosts.opencode1 ?? []).sort(),
  )
  expect(
    [...core.consumers.keys()].some((id) => id.startsWith('fixture-')),
  ).toBe(false)
  expect(readdirSync(dir)).toEqual([])
})
