import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

export default function antigravityProbe(pi: ExtensionAPI) {
  // Register on session_start so extension order determines whether Pi's live
  // Google models are replaced before or after claustrum-auth starts.
  pi.on('session_start', () => {
    pi.registerProvider('google', {
      baseUrl: 'https://antigravity.invalid',
      api: 'openai-completions',
      apiKey: 'fixture-key',
      models: [
        {
          id: 'antigravity-fixture',
          name: 'Antigravity fixture',
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 16_384,
          maxTokens: 4096,
        },
      ],
    })
  })
}
