// A stand-in for OpenCode's inference service, which answers in five
// protocols. Each reply is one read-tool call until the request carries that
// call's result, then text, so a real host has to replay its own history. The
// event and usage names are those of OpenCode's recorded replies
// (github.com/anomalyco/opencode at v2.6.7,
// packages/ai/test/fixtures/recordings/opencode).
import {
  anthropicStream,
  interactionsStream,
  responsesToolEvents,
  signature,
  toolPath,
} from './platform-wire.ts'

export type ServiceShape =
  | 'chat'
  | 'responses'
  | 'messages'
  | 'generateContent'
  | 'interactions'
export const serviceText = 'service-ok'

export function serviceShape(path: string): ServiceShape | undefined {
  if (path.endsWith('/chat/completions')) return 'chat'
  if (path.endsWith('/responses')) return 'responses'
  if (path.endsWith('/messages')) return 'messages'
  if (path.endsWith('/interactions')) return 'interactions'
  if (/\/models\/[^/]+:(?:streamG|g)enerateContent$/u.test(path))
    return 'generateContent'
  return undefined
}

/** What each protocol's text reply below must be billed as. */
export const serviceUsage: Record<ServiceShape, Record<string, unknown>> = {
  chat: {
    input: 30,
    output: 14,
    cache_read: 7,
    reasoning: 11,
    reasoning_included_in_output: true,
  },
  responses: {
    input: 12,
    output: 5,
    cache_read: 8,
    reasoning: 2,
    reasoning_included_in_output: true,
  },
  // Anthropic counts cached tokens apart from the input, unlike the others.
  messages: { input: 5, output: 2, cache_read: 1, cache_write: 3 },
  generateContent: {
    input: 30,
    output: 3,
    cache_read: 10,
    reasoning: 6,
    reasoning_included_in_output: false,
  },
  interactions: {
    input: 7,
    output: 3,
    cache_read: 4,
    reasoning: 6,
    reasoning_included_in_output: false,
  },
}

type Schema = { properties?: Record<string, unknown> }
type Tool = {
  name?: unknown
  parameters?: Schema
  parametersJsonSchema?: Schema
  input_schema?: Schema
}

// The parameters of the tool named `read`. Every protocol nests its tools in
// another place, and Pi sends some models' tools inside the input.
function readSchema(value: unknown): Schema | undefined {
  if (!value || typeof value !== 'object') return undefined
  const tool = value as Tool
  const schema =
    tool.parameters ?? tool.parametersJsonSchema ?? tool.input_schema
  if (tool.name === 'read' && schema) return schema
  for (const child of Object.values(value)) {
    const found = readSchema(child)
    if (found) return found
  }
  return undefined
}

/** The arguments for the host's own read tool, if the request offers one. */
function readArguments(body: string) {
  if (
    /"(?:tool_result|functionResponse|function_call_output|function_result)"|"role":"tool"/u.test(
      body,
    )
  )
    return undefined
  let schema: Schema | undefined
  try {
    schema = readSchema(JSON.parse(body))
  } catch {}
  if (!schema) return undefined
  return {
    [schema.properties && 'filePath' in schema.properties
      ? 'filePath'
      : 'path']: toolPath,
  }
}

const sse = (events: object[]) =>
  events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')

function chat(args: object | undefined) {
  const chunk = (delta: object, finish_reason: string | null, more = {}) => ({
    id: 'service-chat',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'm',
    choices: [{ index: 0, delta, finish_reason }],
    ...more,
  })
  return `${sse([
    chunk(
      args
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_1',
                type: 'function',
                function: { name: 'read', arguments: JSON.stringify(args) },
              },
            ],
          }
        : { role: 'assistant', content: serviceText },
      null,
    ),
    chunk({}, args ? 'tool_calls' : 'stop', {
      usage: {
        prompt_tokens: 37,
        completion_tokens: 14,
        total_tokens: 51,
        prompt_tokens_details: { cached_tokens: 7 },
        completion_tokens_details: { reasoning_tokens: 11 },
      },
    }),
  ])}data: [DONE]\n\n`
}

function responses(args: object | undefined) {
  if (args) return sse(responsesToolEvents('service', JSON.stringify(args)))
  const item = {
    type: 'message',
    id: 'msg_service',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text: serviceText, annotations: [] }],
  }
  const place = { item_id: item.id, output_index: 0, content_index: 0 }
  return sse([
    {
      type: 'response.created',
      response: { id: 'resp_service', status: 'in_progress', output: [] },
    },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...item, status: 'in_progress', content: [] },
    },
    {
      type: 'response.content_part.added',
      ...place,
      part: { type: 'output_text', text: '', annotations: [] },
    },
    { type: 'response.output_text.delta', ...place, delta: serviceText },
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: {
        id: 'resp_service',
        status: 'completed',
        output: [item],
        usage: {
          input_tokens: 20,
          output_tokens: 5,
          total_tokens: 25,
          input_tokens_details: { cached_tokens: 8 },
          output_tokens_details: { reasoning_tokens: 2 },
        },
      },
    },
  ])
}

const generateContent = (args: object | undefined) =>
  sse([
    {
      responseId: 'service-gemini',
      candidates: [
        {
          index: 0,
          finishReason: 'STOP',
          content: {
            role: 'model',
            parts: args
              ? [
                  {
                    functionCall: { name: 'read', args },
                    thoughtSignature: signature,
                  },
                ]
              : [{ text: serviceText }],
          },
        },
      ],
      usageMetadata: {
        promptTokenCount: 40,
        cachedContentTokenCount: 10,
        candidatesTokenCount: 3,
        thoughtsTokenCount: 6,
        totalTokenCount: 49,
      },
    },
  ])

/** The event stream the service answers `body` with, in the path's protocol. */
export function serviceReply(path: string, body: string): string | undefined {
  const args = readArguments(body)
  switch (serviceShape(path)) {
    case 'chat':
      return chat(args)
    case 'responses':
      return responses(args)
    case 'messages':
      return anthropicStream(
        'service',
        !!args,
        serviceText,
        JSON.stringify(args),
      )
    case 'generateContent':
      return generateContent(args)
    case 'interactions':
      return interactionsStream(
        signature,
        args ? { name: 'read', args } : { text: serviceText },
      )
    default:
      return undefined
  }
}

/** Whether a second request carries the tool result, and the signature if the protocol has one. */
export function replaysHistory(
  shape: ServiceShape,
  body: string,
  toolResult: string,
) {
  return (
    body.includes(toolResult) &&
    (shape === 'chat' ||
      shape === 'responses' ||
      new RegExp(`"(?:thoughtS|s)ignature":"${signature}"`, 'u').test(body))
  )
}
