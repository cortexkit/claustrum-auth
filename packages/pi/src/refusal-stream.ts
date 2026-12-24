import type { CoreFetch } from '@cortexkit/claustrum-auth-core'
import type {
  Api,
  AssistantMessageEventStream,
  Model,
  SimpleStreamOptions,
  TranscriptContext,
} from '@earendil-works/pi-ai'
import {
  createAssistantMessageEventStream,
  streamSimple,
} from '@earendil-works/pi-ai/compat'

// The sentence of each response this plugin answered itself.
const localRefusals = new WeakMap<Response, string>()

// A refusal is answered with a local HTTP 400 rather than a thrown error: the
// OpenAI and Anthropic SDKs report a thrown fetch error as a connection
// failure, which pi-ai and Pi both retry.
export function refusalResponse(code: string, message: string) {
  const response = Response.json(
    { error: { message, type: 'claustrum_auth_refused', code } },
    { status: 400, headers: { 'x-claustrum-auth-refusal': code } },
  )
  localRefusals.set(response, message)
  return response
}

/**
 * Runs pi-ai's own stream with `fetch` as its transport. Each pi-ai API puts
 * the status and body of a failed response into the error text in its own way,
 * so no response body reads as plain text on all of them. When the request
 * ended in a refusal from this plugin, the error event is rewritten to carry
 * only the refusal's sentence. Any other event, including a provider's error,
 * is passed on untouched.
 */
export function streamWithRefusals(
  model: Model<Api>,
  context: TranscriptContext,
  options: SimpleStreamOptions,
  fetch: CoreFetch,
): AssistantMessageEventStream {
  let refusal: string | undefined
  // pi-ai can send a request more than once, so only the last answer counts.
  const observed: CoreFetch = async (input, init) => {
    refusal = undefined
    const response = await fetch(input, init)
    refusal = localRefusals.get(response)
    return response
  }
  const source = streamSimple(model, context, {
    ...options,
    fetch: observed as typeof globalThis.fetch,
  })
  const shown = createAssistantMessageEventStream()
  void (async () => {
    for await (const event of source)
      shown.push(
        refusal && event.type === 'error' && event.reason === 'error'
          ? { ...event, error: { ...event.error, errorMessage: refusal } }
          : event,
      )
    // The result is already settled if a final event was forwarded.
    shown.end(await source.result())
  })()
  return shown
}
