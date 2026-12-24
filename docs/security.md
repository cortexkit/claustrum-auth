# Security boundaries

The plugin serves keys from Claustrum; it does not provide a local login or
API-key store. Enrollment and grants are managed through `ck auth`, separately
for OpenCode and Pi. A grant does not activate a provider: the host must also
choose the plugin as that provider's credential owner.

Vault-only does not mean every request requires a new vault round trip. If a
usable, previously authorized credential receipt is already held in memory,
the shared custody layer can reuse it while the vault is unreachable. The
menu's `Outage receipts` field reports that state; it is not a local sign-in
or a persistent API-key store.

## Providers and origins are allowlisted

The shipped [provider table](../packages/core/src/providers.ts) maps vault
provider ids to host ids and exact API origins. An origin includes the scheme,
host and port, not a path. A provider's HTTPS origin does not admit another
scheme, port, subdomain or custom proxy. The documented Kimi regional origins
are separate entries, not a wildcard.

On OpenCode 2, classification also requires the host catalog to know the
provider and its integration id to equal the provider id. OpenCode 1 uses the
allowlist as its catalog stand-in, so an allowlisted id alone does not prove
that OpenCode has a usable model. Unknown, mixed-service and dedicated-plugin
rows are not a way to add arbitrary endpoints. OpenAI/ChatGPT, Anthropic and
Google are reserved for their dedicated plugins.

## One key header per request

Keys are placed only in the provider's allowed header after the destination
and placement checks pass. The default is `Authorization: Bearer`. The
restriction is about the actual driver, not the model name or whether a service
could accept a different header.

For `google-platform`, Google's Gemini API key, its drivers
send the key in `x-goog-api-key`, so that header, and only that header, is
where it goes. Any `Authorization` header is removed, a key-like query
parameter (`?key=` and the like) refuses the request, and only Gemini's
generateContent paths on `https://generativelanguage.googleapis.com` are
served. See [provider details](providers.md#google-google-platform).

For `anthropic-platform`, OpenCode 2 may present the placeholder as a Bearer
value and Pi may present it in `x-api-key`. The plugin accepts exactly one of
those carriers, rejects key-like query parameters, and sends the vault key in
`x-api-key` only, with `Authorization` removed. The only allowed origin is
`https://api.anthropic.com`. The plugin adds no Claude Code headers or betas.

OpenCode Go and Zen pick a driver per model, and the drivers use different key
headers. For these two services the key goes out in the header the driver chose:
`Authorization: Bearer`, `x-api-key` or `x-goog-api-key`. Exactly one may carry
the placeholder; the others are removed. The only allowed origin is
`https://opencode.ai`, and with `x-goog-api-key` only Google's generateContent
and Interactions paths are served. Fireworks works the same way with two
headers, `Authorization: Bearer` and `x-api-key`, at `https://api.fireworks.ai`
and `https://us.api.fireworks.ai`. For every other provider, Pi registers one
eligible OpenAI-completions or OpenAI-responses API and hides models using other
APIs while the provider is vault-owned. See
[provider details](providers.md#opencode-go-and-opencode-zen).

## Redirects

- **OpenCode 1 and Pi HTTP:** the plugin sends with manual redirect handling.
  It follows only same-origin redirects, rechecking the destination before
  each send, and limits the redirect chain. It does not follow a cross-origin
  redirect or a redirect URL containing the served key. Pi does not follow any
  redirect on a vault-served `anthropic-platform` request, and neither host
  follows one when the key of Fireworks, OpenCode Go or Zen is in `x-api-key`.
- **OpenCode 2 HTTP with a dedicated key header (`x-goog-api-key` or `x-api-key`):** the
  plugin checks placement, origin and API path before reading the vault, then
  sends the request once using `globalThis.fetch` with manual redirects. The
  host receives the response, including a 3xx, without following a redirect.
  A host that cannot accept a response in its request hook is refused before
  the vault is read.
- **OpenCode 2 HTTP with Bearer authentication:** the plugin checks the
  request's origin before replacing the key, then uses the host's HTTP
  transport, which follows redirects. A cross-origin redirect reaches the other
  origin without the `Authorization` header, and a same-origin redirect keeps
  it. If the provider puts the served key in the redirect address itself, that
  address carries the key to the other origin. Only an allowlisted provider
  can send such a redirect, and it already holds the key.
- **OpenCode 2 WebSocket (xAI and OpenAI Platform):** the plugin checks the handshake against the
  provider's separate allowlist (`wss://api.x.ai` or `wss://api.openai.com`) before reading the vault, and checks that
  the URL has not changed before writing the key. The pinned host follows no
  handshake redirects, including same-origin ones. A failed handshake can
  move the session to HTTP, where the HTTP origin checks apply; a plugin
  refusal fails the turn without that fallback.

The host-specific redirect checks are recorded in
[OpenCode 1](opencode1.md), [OpenCode 2](opencode2.md) and
[provider details](providers.md#xai-on-opencode-2). A custom proxy is not a way
around the origin allowlist.

## Scrubbing served keys

The shared HTTP path scrubs served keys from response bodies, including event
streams, response headers and thrown errors before returning them to the
host. OpenCode 2 also redacts HTTP responses and transport errors. Its xAI
socket path remembers the keys served into each socket and scrubs received
frames before the provider driver reads them.

These are safeguards for provider echoes, not permission to put keys in logs
or issue reports. Keep vault credentials out of manually collected diagnostics.
The plugin does not claim to scrub unrelated secrets that it was never served.
