// What a person reads on OpenCode 2 when no vault key could serve a request,
// for each cause, with and without Thalamus as the program that started it.
import { expect, onTestFinished, spyOn, test } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  ClaustrumConsumerError,
  ClaustrumCredentialError,
} from '@cortexkit/common-auth/claustrum'
import { hasUnsafeWording } from '@cortexkit/common-auth/limits'
import { placeholderSecret } from '@cortexkit/common-auth/opencode2'
import { SIGN_IN_REQUIRED_MESSAGE } from '@cortexkit/common-auth/routing-accessor'
import { setTestEnv } from '../../../core/test/env.ts'
import { fakeFirstRosterClock } from '../../../core/test/first-roster-fixture.ts'
import {
  noAccountText,
  routeGoneText,
  unreachableText,
  vaultOffText,
  vaultRefusedText,
} from '../../src/v2/messages.ts'
import { origin, row, scope, startServer, table, trigger } from './fakes.ts'

const provider = 'fixture-a'
const socket = 'wss://fixture.invalid'
const entry = { ...table[0], handshakeOrigins: [socket] }
const placeholder = `Bearer ${placeholderSecret(provider)}`
const pendingText =
  "The vault hasn't listed its keys yet. Send the message again in a moment."
const unsavedText =
  "The vault's key list for fixture-a couldn't be saved on this computer, so nothing was sent. Send the message again in a moment."
const notReadyText =
  'No fixture-a key is ready right now. Send the message again in a moment.'

type Transport = 'http' | 'ws'
type Started = Awaited<ReturnType<typeof startServer>>
type Options = NonNullable<Parameters<typeof startServer>[0]>

function start(thalamus: boolean, options: Options = {}) {
  if (!thalamus) setTestEnv('CORTEXKIT_VAULT_HOST', undefined)
  return startServer({
    table: [entry],
    ...options,
    ...(thalamus ? { hosted: 'relay' } : {}),
  })
}

/** Refuses one owned request and returns its text and what was logged. */
async function refused({ host }: Started, transport: Transport) {
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  const http = {
    ...scope(provider),
    request: new Request(`${origin}/v1`, {
      headers: { authorization: placeholder },
    }),
  }
  const ws = {
    ...scope(provider),
    url: `${socket}/v1/responses`,
    headers: { authorization: placeholder },
  }
  try {
    const error = await (transport === 'http'
      ? trigger(host, 'http.request', http)
      : trigger(host, 'experimental.ws.handshake', ws)
    ).then(
      () => undefined,
      (error: unknown) => error,
    )
    if (!(error instanceof Error))
      throw new Error('the request was not refused')
    // The host would send exactly this request, so no key may be in it.
    expect(
      transport === 'http'
        ? http.request.headers.get('authorization')
        : ws.headers.authorization,
    ).toBe(placeholder)
    return { text: error.message, logged: warn.mock.calls }
  } finally {
    warn.mockRestore()
  }
}

/** One request that is served, so the plugin holds the vault's list. */
async function serve({ host, vault, lastCore }: Started) {
  const draft = await trigger(host, 'http.request', {
    ...scope(provider),
    request: new Request(`${origin}/v1`, {
      headers: { authorization: placeholder },
    }),
  })
  expect(draft.request.headers.get('authorization')).toBe('Bearer secret-a1-1')
  vault.reads.length = 0
  const core = lastCore()
  const consumer = core?.consumers.get(provider)
  if (!core || !consumer) throw new Error('missing fixture consumer')
  return { core, consumer }
}

async function send({ host }: Started, transport: Transport, id = provider) {
  const authorization = `Bearer ${placeholderSecret(id)}`
  if (transport === 'ws') {
    const draft = await trigger(host, 'experimental.ws.handshake', {
      ...scope(id),
      url: `${socket}/v1/responses`,
      headers: { authorization },
    })
    return draft.headers.authorization
  }
  const draft = await trigger(host, 'http.request', {
    ...scope(id),
    request: new Request(`${origin}/v1`, { headers: { authorization } }),
  })
  return draft.request.headers.get('authorization')
}

for (const transport of ['http', 'ws'] as const) {
  for (const savedNeighbor of [false, true]) {
    test(`OpenCode 2 keeps waiting for its first list past two seconds (${transport}, ${savedNeighbor ? 'only a neighbor has an enabled saved key' : 'no saved list'})`, async () => {
      const other = 'fixture-b'
      const options = savedNeighbor
        ? {
            table: [
              entry,
              { ...entry, service: other, ids: [other], hosts: table[1].hosts },
            ],
          }
        : {}
      let earlier: Started | undefined
      if (savedNeighbor) {
        earlier = await start(false, {
          ...options,
          rows: [row('a1'), row('b1', { providerIds: [other] })],
        })
        const { core } = await serve(earlier)
        const consumer = core.consumers.get(other)
        const route = consumer?.routingRows()[0]?.id
        if (!consumer || !route) throw new Error('missing second provider')
        await consumer.decline(route)
        await earlier.stop()
      }

      const entered = Promise.withResolvers<void>()
      const gate = Promise.withResolvers<void>()
      const server = await start(false, {
        ...options,
        ...(earlier ? { reuseStateDir: earlier.dir } : {}),
        rows: savedNeighbor
          ? [row('a1'), row('b2', { providerIds: [other] })]
          : [row('a1')],
        beforeList: () => {
          entered.resolve()
          return gate.promise
        },
        beforeDispose: async () => gate.resolve(),
      })
      const clock = fakeFirstRosterClock()
      let finished = false
      const waiting = send(server, transport, savedNeighbor ? other : provider)
        .then(
          (header) => ({ header }),
          (error: unknown) => ({ error }),
        )
        .finally(() => {
          finished = true
        })
      try {
        await entered.promise
        if (savedNeighbor) {
          const member = server.lastCore()?.consumers.get(other)
          expect(member?.snapshot()?.saved).toBe(true)
          expect(member?.routingRows()).toEqual([])
          expect(await send(server, transport)).toBe('Bearer secret-a1-1')
        }
        clock.advance(2_001)
        await new Promise((resolve) => setImmediate(resolve))
        expect(finished).toBe(false)
        expect(server.vault.reads).toEqual(savedNeighbor ? ['a1'] : [])
        gate.resolve()
        expect(await waiting).toEqual({
          header: savedNeighbor ? 'Bearer secret-b2-1' : 'Bearer secret-a1-1',
        })
        expect(server.vault.reads).toEqual(
          savedNeighbor ? ['a1', 'b2'] : ['a1'],
        )
      } finally {
        gate.resolve()
        await waiting
      }
    })
  }

  test(`OpenCode 2 serves a saved key, then waits for the real list on the next choice after it is gone (${transport})`, async () => {
    const previous = await start(false)
    await serve(previous)
    await previous.stop()
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const server = await start(false, {
      reuseStateDir: previous.dir,
      refuseAbsentKeys: true,
      beforeList: () => {
        entered.resolve()
        return gate.promise
      },
      beforeDispose: async () => gate.resolve(),
    })
    try {
      const first = send(server, transport)
      await entered.promise
      expect(await first).toBe('Bearer secret-a1-1')
      expect(
        server.lastCore()?.consumers.get(provider)?.snapshot()?.saved,
      ).toBe(true)
      server.vault.rows = [row('a2')]
      expect(await refused(server, transport)).toEqual({
        text: vaultRefusedText(provider),
        logged: [],
      })
      expect(server.vault.reads).toEqual(['a1', 'a1'])
      const clock = fakeFirstRosterClock()
      const next = send(server, transport).then(
        (header) => ({ header }),
        (error: unknown) => ({ error }),
      )
      await Promise.race([clock.scheduled, next])
      expect(clock.pending()).toBe(1)
      expect(server.vault.reads).toEqual(['a1', 'a1'])
      gate.resolve()
      expect(await next).toEqual({ header: 'Bearer secret-a2-1' })
      expect(server.vault.reads).toEqual(['a1', 'a1', 'a2'])
    } finally {
      gate.resolve()
    }
  })
}

for (const thalamus of [true, false])
  for (const transport of ['http', 'ws'] as const) {
    const where = `${transport}, ${thalamus ? 'under' : 'without'} Thalamus`
    const missing = (text: string) =>
      thalamus
        ? { text: SIGN_IN_REQUIRED_MESSAGE, logged: [[text]] }
        : { text, logged: [] }
    const other = (text: string) => ({ text, logged: [] })

    test(`a provider without a key in the vault's list (${where})`, async () => {
      const server = await start(thalamus, { rows: [] })
      for (let turn = 0; turn < 2; turn++)
        expect(await refused(server, transport)).toEqual(
          missing(noAccountText(provider)),
        )
      expect(server.vault.reads).toEqual([])
    })

    test(`a key that left the vault's list (${where})`, async () => {
      const server = await start(thalamus)
      const { core } = await serve(server)
      server.vault.rows = []
      await core.hub.refresh()
      expect(await refused(server, transport)).toEqual(
        missing(noAccountText(provider)),
      )
      expect(server.vault.reads).toEqual([])
    })

    test.each([
      ['route-unavailable', routeGoneText(provider)],
      ['route-declined', noAccountText(provider)],
    ] as const)(
      `a key refused as %s at the send (${where})`,
      async (kind, text) => {
        const server = await start(thalamus)
        const { consumer } = await serve(server)
        consumer.authorize = async () => {
          throw new ClaustrumConsumerError(kind, 'private vault text')
        }
        expect(await refused(server, transport)).toEqual(missing(text))
        expect(server.vault.reads).toEqual([])
      },
    )

    test(`only a key that needs a new sign-in asks for one (${where})`, async () => {
      const server = await start(thalamus)
      const { consumer } = await serve(server)
      const text = vaultRefusedText(provider)
      consumer.authorize = async () => {
        throw new ClaustrumCredentialError(
          'needs_reauth',
          'auth_required',
          'reauth',
        )
      }
      expect(await refused(server, transport)).toEqual(missing(text))
      consumer.authorize = async () => {
        throw new ClaustrumCredentialError(
          'credential_unavailable',
          'transient',
          'retry',
        )
      }
      expect(await refused(server, transport)).toEqual(other(text))
    })

    test(`a list that failed or is late (${where})`, async () => {
      const gate = Promise.withResolvers<void>()
      onTestFinished(() => gate.resolve())
      let late = false
      const server = await start(thalamus, {
        rows: [],
        async beforeList() {
          if (late) return gate.promise
          throw Object.assign(new Error('no'), { code: 'grant_denied' })
        },
        beforeDispose: async () => gate.resolve(),
      })
      expect(await refused(server, transport)).toEqual(other(pendingText))
      late = true
      const clock = fakeFirstRosterClock()
      const waiting = refused(server, transport)
      await clock.scheduled
      clock.advance(2_000)
      expect(await waiting).toEqual(other(pendingText))
      expect(server.vault.reads).toEqual([])
    })

    test(`a list that could not be saved (${where})`, async () => {
      const server = await start(thalamus)
      // A file where the plugin keeps its lists makes every save fail.
      await writeFile(path.join(server.dir, 'rosters'), '')
      expect(await refused(server, transport)).toEqual(other(unsavedText))
      expect(server.vault.reads).toEqual([])
    })

    test(`a key the limit records hold back (${where})`, async () => {
      const server = await start(thalamus)
      const { core } = await serve(server)
      const limits = await core.limits(provider)
      limits.beforeDispatch = async () => false
      expect(await refused(server, transport)).toEqual(other(notReadyText))
      expect(server.vault.reads).toEqual([])
    })

    test(`a vault that can't be reached (${where})`, async () => {
      const server = await start(thalamus, { rows: [], offline: true })
      expect(await refused(server, transport)).toEqual(
        other(unreachableText(provider)),
      )
      expect(server.vault.reads).toEqual([])
    })
  }

test('vault mode turned off is named instead of a missing key, list or limit', async () => {
  const off = { text: vaultOffText(provider), logged: [] }
  const cold = await start(false, { mode: 'local' })
  expect(await refused(cold, 'http')).toEqual(off)
  const warm = await start(false)
  const { core } = await serve(warm)
  const limits = await core.limits(provider)
  limits.beforeDispatch = async () => false
  warm.vault.mode = 'local'
  expect(await refused(warm, 'http')).toEqual(off)
})

test('no new sentence reads to OpenCode as a failure to retry', () => {
  for (const text of [pendingText, unsavedText, notReadyText])
    expect({ text, unsafe: hasUnsafeWording(text) }).toEqual({
      text,
      unsafe: false,
    })
})

test('a key added after an empty list is served by the next request', async () => {
  const server = await start(true, { rows: [] })
  expect((await refused(server, 'http')).text).toBe(SIGN_IN_REQUIRED_MESSAGE)
  server.vault.rows = [row('a1')]
  await server.lastCore()?.hub.refresh()
  await serve(server)
})
