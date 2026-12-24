export const platformModels = [
  {
    source: 'openai',
    provider: 'openai-platform',
    model: 'gpt-5.2',
    api: 'openai-responses',
  },
  {
    source: 'anthropic',
    provider: 'anthropic-platform',
    model: 'claude-sonnet-4-6',
    api: 'anthropic-messages',
  },
] as const

export const signature = 'platform-loopback-thinking-signature'
export const toolResult = 'platform-loopback-file-contents'
export const toolPath = 'platform-notes.txt'

const toolArgs = JSON.stringify({ path: toolPath })

export function responsesToolEvents(id: string, args = toolArgs) {
  const tool = {
    type: 'function_call',
    id: `fc_${id}`,
    call_id: `call_${id}`,
    name: 'read',
  }
  const done = {
    ...tool,
    arguments: args,
    status: 'completed',
  }
  return [
    {
      type: 'response.created',
      response: { id: `resp_${id}`, status: 'in_progress', output: [] },
    },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...tool, arguments: '', status: 'in_progress' },
    },
    {
      type: 'response.function_call_arguments.delta',
      output_index: 0,
      item_id: tool.id,
      delta: done.arguments,
    },
    {
      type: 'response.function_call_arguments.done',
      output_index: 0,
      item_id: tool.id,
      arguments: done.arguments,
    },
    { type: 'response.output_item.done', output_index: 0, item: done },
    {
      type: 'response.completed',
      response: {
        id: `resp_${id}`,
        status: 'completed',
        output: [done],
        usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
      },
    },
  ]
}

export function anthropicStream(
  id: string,
  tool: boolean,
  text: string,
  args = toolArgs,
) {
  const event = (type: string, fields: object = {}) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`
  const start = (index: number, content_block: object) =>
    event('content_block_start', { index, content_block })
  const delta = (index: number, value: object) =>
    event('content_block_delta', { index, delta: value })
  const stop = (index: number) => event('content_block_stop', { index })
  return [
    event('message_start', {
      message: {
        id: `msg_${id}`,
        type: 'message',
        role: 'assistant',
        content: [],
        model: 'claude-sonnet-4-6',
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 5,
          output_tokens: 0,
          cache_creation_input_tokens: 3,
          cache_read_input_tokens: 1,
        },
      },
    }),
    ...(tool
      ? [
          start(0, { type: 'thinking', thinking: '' }),
          delta(0, { type: 'thinking_delta', thinking: 'loopback thought' }),
          delta(0, { type: 'signature_delta', signature }),
          stop(0),
          start(1, {
            type: 'tool_use',
            id: `toolu_${id}`,
            name: 'read',
            input: {},
          }),
          delta(1, {
            type: 'input_json_delta',
            partial_json: args,
          }),
          stop(1),
        ]
      : [
          start(0, { type: 'text', text: '' }),
          delta(0, { type: 'text_delta', text }),
          stop(0),
        ]),
    event('message_delta', {
      delta: {
        stop_reason: tool ? 'tool_use' : 'end_turn',
        stop_sequence: null,
      },
      usage: { output_tokens: 2 },
    }),
    event('message_stop'),
  ].join('')
}

/**
 * A reply of Google's Interactions API in the event order and with the fields
 * OpenCode's own recordings show (github.com/anomalyco/opencode at v2.6.7,
 * packages/ai/test/fixtures/recordings/{opencode,google-interactions}).
 */
export function interactionsStream(
  signature: string,
  reply: { text: string } | { name: string; args: object },
) {
  const events = [
    {
      event_type: 'interaction.created',
      interaction: { object: 'interaction', model: 'mock-gemini' },
    },
    { event_type: 'step.start', index: 0, step: { type: 'thought' } },
    {
      event_type: 'step.delta',
      index: 0,
      delta: { type: 'thought_signature', signature },
    },
    { event_type: 'step.stop', index: 0 },
    ...('text' in reply
      ? [
          {
            event_type: 'step.start',
            index: 1,
            step: { type: 'model_output' },
          },
          {
            event_type: 'step.delta',
            index: 1,
            delta: { type: 'text', text: reply.text },
          },
        ]
      : [
          {
            event_type: 'step.start',
            index: 1,
            step: {
              type: 'function_call',
              id: 'call_1',
              name: reply.name,
              arguments: {},
              signature,
            },
          },
          {
            event_type: 'step.delta',
            index: 1,
            delta: {
              type: 'arguments_delta',
              arguments: JSON.stringify(reply.args),
            },
          },
        ]),
    { event_type: 'step.stop', index: 1 },
    {
      event_type: 'interaction.completed',
      interaction: {
        object: 'interaction',
        status: 'text' in reply ? 'completed' : 'requires_action',
        usage: {
          total_tokens: 20,
          total_input_tokens: 11,
          total_cached_tokens: 4,
          total_output_tokens: 3,
          total_thought_tokens: 6,
        },
      },
    },
  ]
  return `${events
    .map(
      (event) =>
        `event: ${event.event_type}\ndata: ${JSON.stringify(event)}\n\n`,
    )
    .join('')}event: done\ndata: [DONE]\n\n`
}

// Match only the wire fields, not host logs or the name of the selected model.
export const codexHeaders = /^(?:originator|chatgpt-account-id|x-codex-.+)$/iu
export const claudeCodeFields =
  /you are claude code|x-anthropic-billing-header|cc_version|\bcch\b|"(?:name|tool_name)"\s*:\s*"mcp_|"user_id"|"[^" ]*(?:fallback|credit)[^" ]*"\s*:/iu
export const subscriptionBetas =
  /oauth|claude-code|fallback|prompt-caching-scope|context-1m|effort-|advanced-tool-use/iu
