import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  claudeCodeFields,
  codexHeaders,
  platformModels,
  signature,
  subscriptionBetas,
  toolPath,
  toolResult,
} from '../../core/test/platform-wire.ts'
import {
  agentDir,
  e2e,
  fakeVault,
  mockProvider,
  placeholderOf,
  row,
  secretOf,
  startPi,
} from './harness.ts'

setDefaultTimeout(120_000)

describe.skipIf(!e2e)('paid platforms on the real Pi host', () => {
  test.each(platformModels)(
    '$provider stays separate from sign-in and replays its tool result',
    async ({ provider, source, model }) => {
      const anthropic = source === 'anthropic'
      const signin = anthropic
        ? 'sk-ant-oat-loopback-only'
        : 'loopback-chatgpt-token'
      const credential = `apikey:${provider}`
      const mock = await mockProvider()
      const vault = await fakeVault([
        row(credential, provider),
        row(`oauth:${source}`, source, {
          credentialType: 'oauth',
          authMethod: anthropic ? 'oauth' : 'chatgpt',
          ...(anthropic ? { refreshAdapter: 'anthropic' } : {}),
        }),
      ])
      const agent = await agentDir({
        models: {
          [source]: {
            baseUrl: `${mock.origin}/signin${anthropic ? '' : '/v1'}`,
          },
        },
        auth: {
          [source]: {
            type: 'oauth',
            access: signin,
            refresh: 'unused',
            expires: Date.now() + 3_600_000,
          },
        },
      })
      await writeFile(path.join(agent.home, toolPath), `${toolResult}\n`)
      const pi = await startPi({
        agent,
        mock,
        vault,
        confirm: true,
        config: { shipped: true },
      })
      expect(await pi.slash(`/claustrum use ${provider}`)).toContain(
        `${provider} now uses keys from the Claustrum vault`,
      )
      const auth = JSON.parse(await readFile(agent.authPath, 'utf8'))
      expect(auth[provider]).toEqual({
        type: 'api_key',
        key: placeholderOf(provider),
      })
      expect(auth[source]).toMatchObject({ type: 'oauth', access: signin })
      expect(await pi.models()).toEqual(
        expect.arrayContaining([`${source}/${model}`, `${provider}/${model}`]),
      )
      expect(
        await pi.turn(provider, model, `Read ${toolPath} and then answer.`),
      ).toMatchObject({ text: 'platform-ok', error: '' })

      expect(mock.seen).toHaveLength(2)
      const secret = secretOf(credential)
      for (const received of mock.seen) {
        expect(received.method).toBe('POST')
        expect(received.path).toBe(
          anthropic
            ? '/platform/v1/messages?beta=true'
            : '/platform/v1/responses',
        )
        expect(
          Object.entries(received.headers).filter(([, value]) =>
            String(value).includes(secret),
          ),
        ).toEqual([
          anthropic
            ? ['x-api-key', secret]
            : ['authorization', `Bearer ${secret}`],
        ])
        expect(JSON.stringify(received)).not.toContain(placeholderOf(provider))
        expect(received.body).not.toContain(secret)
        expect(received.body).not.toContain(signin)
        expect(
          Object.keys(received.headers).filter((name) =>
            codexHeaders.test(name),
          ),
        ).toEqual([])
        if (anthropic) {
          expect(received.headers.authorization).toBeUndefined()
          expect(received.headers['content-encoding']).toBeUndefined()
          expect(received.headers['x-app']).toBeUndefined()
          expect(received.headers['x-anthropic-billing-header']).toBeUndefined()
          expect(String(received.headers['user-agent'])).not.toMatch(
            /claude-cli/iu,
          )
          expect(String(received.headers['anthropic-beta'])).not.toMatch(
            subscriptionBetas,
          )
          expect(received.body).not.toMatch(claudeCodeFields)
        }
      }
      expect(mock.seen[0]?.body).not.toContain(toolResult)
      expect(mock.seen[1]?.body).toContain(toolResult)
      expect(mock.seen[1]?.body).toContain(
        anthropic ? 'tool_result' : 'function_call_output',
      )
      if (anthropic) {
        expect(mock.seen[0]?.body).not.toContain(signature)
        expect(mock.seen[1]?.body).toContain(`"signature":"${signature}"`)
      }

      // Both models run in the same Pi session. The matching built-in model
      // keeps its OAuth slot and never reads the paid provider's vault row.
      expect(
        await pi.turn(source, model, 'Say hello using the sign-in model.'),
      ).toMatchObject({ text: 'signin-ok', error: '' })
      expect(mock.seen).toHaveLength(3)
      expect(mock.seen[2]?.headers.authorization).toBe(`Bearer ${signin}`)
      expect(JSON.stringify(mock.seen[2])).not.toContain(secret)
      expect(vault.reads).toEqual([credential, credential])

      mock.refusePlatform()
      const rejected = await pi.turn(
        provider,
        model,
        'Try the paid model again.',
      )
      expect(rejected.error).toContain('platform key refused')
      expect(mock.seen.slice(3).map((request) => request.path)).toEqual([
        anthropic
          ? '/platform/v1/messages?beta=true'
          : '/platform/v1/responses',
      ])
      expect(mock.second).toEqual([])
      expect(pi.output()).not.toContain(secret)
    },
  )
})
