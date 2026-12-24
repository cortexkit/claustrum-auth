# Providers the claustrum-auth plugin serves

The plugin serves a provider only through its supported driver credential
header and only to the provider's own API origin. Most providers use
`Authorization: Bearer`; Google Platform uses `x-goog-api-key` and Anthropic
Platform uses `x-api-key`. Fireworks takes either a bearer or `x-api-key`, and
OpenCode Go and OpenCode Zen take any one of the three. The shipped table is `supportedProviders` in
`packages/core/src/providers.ts`; this page records, per entry, where each id and origin comes from and what the operator's
vault row must look like for the provider to be served.

## The table

| service | fleet id (`provider_ids`) | OpenCode 1 id | OpenCode 2 id | Pi id | allowed origin |
| --- | --- | --- | --- | --- | --- |
| cerebras | `cerebras` | `cerebras` | `cerebras` | `cerebras` | `https://api.cerebras.ai` |
| cline-pass | none: credential `apikey:cline-pass` | `cline-pass` | `cline-pass` | — | `https://api.cline.bot` |
| deepseek | `deepseek` | `deepseek` | `deepseek` | `deepseek` | `https://api.deepseek.com` |
| fireworks | `fireworks-ai` | `fireworks-ai` | `fireworks-ai` | `fireworks` | `https://api.fireworks.ai`, `https://us.api.fireworks.ai` |
| inception | `inception` | `inception` | `inception` | — | `https://api.inceptionlabs.ai` |
| kimi-coding | `kimi-code-plan-global` | `kimi-code-plan-global` | `kimi-code-plan-global` | `kimi-coding` | `https://api.kimi.com`, `https://api.kimi.ai` |
| minimax-coding-plan | `minimax-coding-plan` | — | `minimax-coding-plan` | — | `https://api.minimax.io` |
| ollama-cloud | `ollama-cloud` | `ollama-cloud` | `ollama-cloud` | — | `https://ollama.com` |
| openrouter | `openrouter` | `openrouter` | `openrouter` | `openrouter` | `https://openrouter.ai` |
| cloudflare-workers-ai | `cloudflare-workers-ai` | `cloudflare-workers-ai` | `cloudflare-workers-ai` | `cloudflare-workers-ai` | `https://api.cloudflare.com` |
| synthetic | `synthetic` | `synthetic` | `synthetic` | — | `https://api.synthetic.new` |
| typesafe | `typesafe` | `typesafe` | `typesafe` | — | `https://api.typesafe.ai` |
| meta | `meta` | `meta` | `meta` | `meta` | `https://api.meta.ai` |
| xai | `xai` | `xai` | `xai` | `xai` | `https://api.x.ai`; WebSocket handshake on OpenCode 2: `wss://api.x.ai` |
| opencode-go | `opencode-go` | `opencode-go` | `opencode-go` | `opencode-go` | `https://opencode.ai` |
| opencode-zen | `opencode` | `opencode` | — | `opencode` | `https://opencode.ai` |
| google-platform | `google`, API-key rows only | `google-platform` | `google-platform` | `google-platform` | `https://generativelanguage.googleapis.com` (generateContent only) |
| openai-platform | `openai-platform`, API-key rows only | — | `openai-platform` | `openai-platform` | `https://api.openai.com`; WebSocket handshake on OpenCode 2: `wss://api.openai.com` |
| anthropic-platform | `anthropic-platform`, API-key rows only | — | `anthropic-platform` | `anthropic-platform` | `https://api.anthropic.com` |

The key travels in one header only. For Cloudflare Workers AI the URL also
holds the account id (see "Cloudflare Workers AI: the account id in the URL").
An origin is scheme, host and port; a path is
never part of it, so `https://api.deepseek.com` also admits
`/v1/chat/completions`. `—` means the provider is not listed on that host, and
a vault row for it there is refused as `not-on-this-host`.

The table records allowlist mappings, not a promise that the running host's
catalog offers a usable model. Typesafe is absent from the checked OpenCode
catalogs and is therefore unavailable there; OpenCode 2 reports
`unknown-to-host`. It is not offered on Pi either. OpenCode 2 uses a guarded
WebSocket handshake for xAI
by default, with a guarded HTTP fallback, rather than the ordinary HTTP path
used by OpenCode 1 and Pi. OpenCode Zen is not offered on OpenCode 2. See the
host rules below and the [landing-page availability table](../README.md#supported-providers).

### Fleet ids, not host ids

A vault row's `provider_ids` use the fleet's vocabulary: the ids fleet routing
and pricing use. The vault owner does not retag rows to suit this plugin, so
the table maps each fleet id to the running host's own id:

- `fireworks-ai` is `fireworks-ai` on OpenCode and `fireworks` on Pi;
- `kimi-code-plan-global` is also `kimi-code-plan-global` on OpenCode and `kimi-coding`
  on Pi;
- `google` is `google-platform` for the API-key rows this plugin serves;
- every other entry's fleet id is the same as its host ids.

A row is served only when every id it carries is a fleet id of one entry. A
fleet id the table has no mapping for is refused as `unsupported-provider` and
listed by `/claustrum refusals`; the plugin never guesses. A host id that is
not also a fleet id (`fireworks`, `kimi-coding`) is no
exception. A row with ids of two entries, or a known id beside an unknown one,
is refused as `mixed-services`, because a 401 on it would not name one service
(design section 4.3).

### cline-pass: served by its exact credential id

`apikey:cline-pass` carries no provider id on purpose. With one, fleet routing
picked the key and sent fleet workers to it, so the row stays unmapped and
fleet routing never picks it. The plugin serves it through its cline-pass
entry, which names the exact credential id `apikey:cline-pass`. The match is
exact (no prefix, no pattern, no case folding) and is used only when the row
has no provider ids at all: `apikey:cline-pass-2` with no provider id is still
refused as `unmapped`, and a row that does carry provider ids is classified
by those ids alone. This is the only place the plugin looks at a credential
id; everything else routes on row metadata (design section 4.2).

## providers.json

`dist/providers.json`, exported as `./providers.json`, is the table above as
plain data. It is for programs that start OpenCode or Pi and decide which
providers and models to offer there, such as Thalamus, and that cannot run the
plugin. Both npm packages ship the same bytes. The build writes it from
`supportedProviders` and Pi's model catalog
(`packages/pi/providers-json.ts`); it is never edited by hand.

- `schema`: `claustrum-auth-providers/v1`. Members may be added within v1, so
  a reader must ignore the ones it doesn't know.
- `version`: the version of the package that carries the file.
- `providers`: one item per service.
  - `service`: this table's name for it.
  - `provider_ids`: the fleet ids a vault row names it by. `credential_ids`:
    exact credential ids served when the row carries no provider id at all.
  - `api_key_only`: whether only rows with `auth_method: apikey` are served.
  - `origins`: the only API origins (scheme, host and port) a vault key is
    sent to. A model whose base URL is elsewhere is refused. In models.dev that
    URL is the model's own `provider.api`, else the provider's `api`.
  - `hosts`: the host's own provider id (`provider`) and which of its models
    are served (`models`). A host the service isn't served on is absent.

Members of `models`:

- `refused_packages` (OpenCode): models.dev driver packages whose models are
  refused, because the host's driver sends the key in a header the service is
  not served in. A model's package is its own `provider.npm`, else the provider's `npm`. The
  list differs per host, because the same package can lead to another driver
  or credential form there. An empty list means no model is refused for its
  driver.
- `api` (Pi): the main pi-ai api the plugin registers for the provider. Without
  `apis`, Pi offers only the provider's models of that api. The plugin picks it
  at run time as the bearer api most of the provider's models use; the file
  holds the answer for the pi-ai version this repository pins. A newer Pi, or a
  `models.json` that adds models, can count differently and register the other
  bearer api. A mirrored provider's api is fixed.
- `apis` (Pi): present only when the plugin serves the provider on more than
  one pi-ai api, today for Fireworks, OpenCode Go and OpenCode Zen. It lists all
  of them, `api` first and the others by their number of models, and Pi offers
  the provider's models of each. `api` is still the main one, picked as above,
  even when more models use another: a reader that doesn't know `apis` sees too
  few models, never one that isn't served.
- `mirror_of` and `skip_prefixes`: the host has no such provider of its own,
  so the plugin adds it with the models of the host's provider `mirror_of`,
  except ids starting with one of `skip_prefixes`. Only models on that
  provider's native language-model driver are copied. OpenCode 2 therefore
  leaves out models on the provider's other APIs, such as image, speech and
  embedding models.

The file describes the plugin, not the host's catalog: a listed provider still
needs a catalog that has it and a usable model.

## Where each fact comes from

Provider ids, base URLs and apis were taken from the packages this repository
pins, which carry the catalogs the hosts themselves use:

- **Pi** `@earendil-works/pi-ai` 1.3.0, `dist/providers/<id>.js` (the provider
  record with its `baseUrl` and `api`) and `dist/providers/data/<id>.json` (its
  models, grouped by api, each with its `baseUrl`). An extension's provider
  settings name one api, so except for Fireworks and the two OpenCode services a
  provider whose models are not `openai-completions` or `openai-responses` is not listed
  there.
- **OpenCode 2** `@opencode/ai` 2.2.0, `dist/providers/*.js` (the driver
  defaults and the auth option each route uses).
  Ollama Cloud was also checked against the installed `@opencode/cli` 2.2.3
  catalog and `@opencode/core` / `@opencode/ai` 2.2.3 (below); the e2e fixture
  remains pinned to 2.2.0.
- **OpenCode 1** uses the same provider ids as OpenCode 2 where served: the table gives it
  the OpenCode ids, and its entry wraps every listed provider's
  `options.fetch` (`packages/opencode/src/v1/plugin.ts`). Its transport audit
  for v1.19.3 is design section 8.4.
- **models.dev** (`https://models.dev/api.json`), the catalog both OpenCode
  hosts load, for the per-model drivers of opencode-go and opencode-zen.

| service | Pi catalog | OpenCode 2 driver | bearer |
| --- | --- | --- | --- |
| cerebras | `cerebras`, base `https://api.cerebras.ai/v1`, `openai-completions` | `providers/cerebras.js`, base `https://api.cerebras.ai/v1`, OpenAIChat protocol | yes |
| cline-pass | absent from Pi's catalog | `providers/openai-compatible.js` with the catalog's `api.cline.bot` base | yes (OpenAI-compatible bearer) |
| deepseek | `deepseek`, base `https://api.deepseek.com`, `openai-completions` | `providers/deepseek.js`, base `https://api.deepseek.com/v1` | yes |
| fireworks | `fireworks`, base `https://api.fireworks.ai/inference`, 27 `openai-completions` and 46 `anthropic-messages` models (pi-ai 1.11.0) | `providers/fireworks.js`, base `https://api.fireworks.ai/inference/v1` | yes; Pi's `anthropic-messages` models send `x-api-key` (below) |
| inception | absent from Pi's catalog | `providers/openai-compatible.js` with the catalog's `api.inceptionlabs.ai` base | yes (OpenAI-compatible bearer) |
| kimi-coding | `kimi-coding`, base `https://api.kimi.com/coding/v1`, `openai-completions` | `providers/moonshot/chat.js` (the host routes `kimi-code-plan-global` through it); the catalog supplies the regional base | yes |
| minimax-coding-plan | not in Pi 1.3.0's `dist/providers/all.js` | `providers/minimax.js:64-76`, bearer on chat, messages and responses. Catalog bases `https://api.minimax.io/v1` and `https://api.minimax.io/anthropic/v1` | OpenCode 2 yes. OpenCode 1 sends `x-api-key` |
| ollama-cloud | no registration in pi-ai 1.3.0 `dist/providers/all.js` | `@opencode/ai` 2.2.3 `providers/openai-compatible.js:11`, `AuthOptions.bearer`; catalog base `https://ollama.com/v1` | yes (OpenAI-compatible bearer) |
| openrouter | `openrouter`, base `https://openrouter.ai/api/v1` | `providers/openrouter.js`, base `https://openrouter.ai/api/v1` | yes |
| cloudflare-workers-ai | `cloudflare-workers-ai`, base `https://api.cloudflare.com/client/v4/accounts/{CLOUDFLARE_ACCOUNT_ID}/ai/v1`, 14 `openai-completions` models and 6 `cloudflare-workers-ai-system-one` classifiers (pi-ai 1.11.0) | `providers/cloudflare-workers-ai.ts`, base from its `accountId` setting, `AuthOptions.bearer` (OpenCode 2.6.7) | yes |
| synthetic | no registration in pi-ai 1.3.0 `dist/providers/all.js` | `providers/openai-compatible.js:11`, `AuthOptions.bearer`, catalog base `https://api.synthetic.new/openai/v1` | yes |
| typesafe | `typesafe`, base `https://api.typesafe.ai/v1/`, api `typesafe-system-one` | `providers/typesafe-ai.js`, base `https://api.typesafe.ai/v1`, `AuthOptions.bearer` | OpenCode yes; Pi's api does not take a caller `fetch` |
| meta | `meta` (`providers/meta.js`), base `https://api.meta.ai/v1`, `openai-responses`, 6 models | `providers/meta.js`, base `https://api.meta.ai/v1`; responses, chat and messages routes all use `AuthOptions.bearer(input, "META_API_KEY")` | yes |
| xai | `xai` (`providers/xai.js`), base `https://api.x.ai/v1`, `openai-responses`, 4 models | `providers/xai.js`, base `https://api.x.ai/v1`, `AuthOptions.bearer(options, "XAI_API_KEY")`; WebSocket transport by default on OpenCode 2 (below) | yes, over HTTP and in the WebSocket handshake |
| opencode-go | `opencode-go` (`providers/opencode-go.js`), four chat apis, models at `https://opencode.ai/inference/go` (see below) | per model (see below) | per model: any one of the three key headers |
| opencode-zen | `opencode` (`providers/opencode.js`), four chat apis, models at `https://opencode.ai/inference` (see below) | `providers/opencode.js` (TypeSafe System One at `https://opencode.ai/inference/systemone/v1`, bearer) plus per-model drivers | per model: any one of the three key headers |

Host rules that follow:

- **Ollama Cloud is OpenCode only.** The [models.dev catalog](https://models.dev/api.json)
  lists `$.ollama-cloud` with `env: ["OLLAMA_API_KEY"]`,
  `npm: @ai-sdk/openai-compatible` and `api: https://ollama.com/v1`, so
  OpenCode 1 uses the host id `ollama-cloud` with a bearer driver.
  The installed `@opencode/cli` 2.2.3 catalog was queried in an isolated
  profile with model fetching disabled and a non-secret placeholder in
  `OLLAMA_API_KEY`: `GET /api/provider` returns `id` and `integrationID`
  `ollama-cloud`, package `@opencode/ai/providers/openai-compatible`, and
  `settings.baseURL: https://ollama.com/v1`. `GET /api/model` includes the
  enabled model `ollama-cloud/gemma4:31b` with that package and base URL.
  The published [`@opencode/core` 2.2.3 package](https://www.npmjs.com/package/@opencode/core/v/2.2.3)
  contains the same provider and environment key in its bundled snapshot,
  `dist/chunks/usage-limits-jnc77vb7.js:63`.
  [`@opencode/ai` 2.2.3](https://www.npmjs.com/package/@opencode/ai/v/2.2.3)
  `dist/providers/openai-compatible.js:8-16` applies `AuthOptions.bearer`
  to the chat-completions route.
  Pi-ai 1.3.0 has neither `ollama-cloud` nor `ollama` in
  `dist/providers/all.js` or `dist/models.generated.js`; its README's custom
  local `ollama` example is not a built-in Cloud provider. Pi therefore
  refuses the vault row as `not-on-this-host`.
  Ollama's official [base URLs](https://docs.ollama.com/api/introduction#base-urls),
  [OpenAI compatibility](https://docs.ollama.com/api/openai-compatibility#direct-cloud-access)
  and [authentication](https://docs.ollama.com/api/authentication#api-keys)
  docs specify `https://ollama.com/v1` and `Authorization: Bearer` for
  direct cloud inference. Only `https://ollama.com` is allowed: neither the
  checked catalog nor those docs names `https://api.ollama.com` as the
  Cloud OpenAI-compatible endpoint.

- **Synthetic is OpenCode only.** The [models.dev catalog](https://models.dev/api.json),
  read 2026-11-01T09:50:41Z, lists `synthetic` at `$.synthetic` with 12 models.
  Its package is `npm: @ai-sdk/openai-compatible`.
  Its base URL is `https://api.synthetic.new/openai/v1`. OpenCode 2.2.0's
  [snapshot](https://github.com/anomalyco/opencode/blob/1097e2668b1e08ad63bdf0b1c4860b9bc01e420c/packages/core/src/models-dev/snapshot.txt)
  lists the same provider and 12 models. Each model uses
  `api.chat-completions.base_url: https://api.synthetic.new/openai/v1` and
  `sdk.opencodeai: @opencode/ai/providers/openai-compatible`.
  That driver's bearer authentication is recorded below. The
  [built-in provider plugins at v2.2.0](https://github.com/anomalyco/opencode/tree/1097e2668b1e08ad63bdf0b1c4860b9bc01e420c/packages/core/src/plugin/provider)
  contain no Synthetic plugin. Pi-ai 1.3.0's `dist/providers/all.js` has no
  Synthetic registration, so Pi refuses its row as `not-on-this-host`.
  The allowlist contains only `https://api.synthetic.new`.

- **MiniMax Token Plan is OpenCode 2 only.** The
  [`v2.2.0` snapshot](https://github.com/anomalyco/opencode/blob/1097e2668b1e08ad63bdf0b1c4860b9bc01e420c/packages/core/src/models-dev/snapshot.txt)
  lists nine models under `minimax-coding-plan`. Its chat-completions and
  responses routes use `https://api.minimax.io/v1`. Its messages route uses
  `https://api.minimax.io/anthropic/v1`. In `@opencode/ai` 2.2.0,
  `dist/providers/minimax.js:64-76` applies `AuthOptions.bearer` to all three
  routes. `dist/providers/minimax/chat.js:1-8` and
  `dist/providers/minimax/responses.js:1-8` pass `apiKey` to `MiniMax.configure`.
  `dist/providers/minimax/messages.js:1` exports the native model. There is no
  built-in MiniMax provider plugin in `packages/core/src/plugin/provider/`
  at that revision.
  On OpenCode 1, [models.dev](https://models.dev/api.json) (read
  2026-11-01T09:50:41Z) routes this provider's nine models through
  `@ai-sdk/anthropic`, which sends `x-api-key`, not a bearer.
  OpenCode 1 v1.19.3's `packages/opencode/src/provider/provider.ts` has no
  MiniMax loader to change that driver. Pi 1.3.0 does not register
  `minimax-coding-plan` in `dist/providers/all.js`.
  A vault row for this provider is refused as `not-on-this-host` on OpenCode 1
  and Pi. Only the exact HTTPS origin `https://api.minimax.io` is allowed.

- **Kimi Code's provider id is `kimi-code-plan-global`, not its model id.**
  The OpenCode 1 models.dev catalog (`https://models.dev/api.json`, read
  2026-10-29; live capture `opencode1/api-110.json:1`) lists six models under
  that provider, with base `https://api.kimi.ai/coding/v1`. The bundled catalog
  in the pinned `@opencode/cli` 2.2.0 returns the same provider and integration
  id through the plugin's `ctx.provider.get` with model fetching disabled
  (checked 2026-10-29). Its snapshot source is
  [`packages/core/src/models-dev/snapshot.txt` at v2.2.0](https://github.com/anomalyco/opencode/blob/1097e2668b1e08ad63bdf0b1c4860b9bc01e420c/packages/core/src/models-dev/snapshot.txt).
  `kimi-for-coding` is not a provider alias. Kimi's first-party
  [Kimi Code docs](https://www.kimi.com/code/docs/en), **Service Endpoint**
  (read 2026-10-29), document the OpenAI-compatible endpoints as China
  `https://api.kimi.com/coding/v1` and Overseas
  `https://api.kimi.ai/coding/v1`. Only those two exact HTTPS origins are
  allowed; another scheme, port or Kimi subdomain is not.

- **Fireworks AI has a second host for its US-routed models.** Fireworks'
  [US-only serverless page](https://docs.fireworks.ai/serverless/us-only-serverless)
  (read 2026-12-24) says to call `https://us.api.fireworks.ai` with a US
  router id. In models.dev those models (`accounts/fireworks/routers/*-us`
  and `*-us-spot`) carry that base URL themselves. Both exact HTTPS origins
  are allowed.

- **Fireworks is served on two of Pi's apis.** Pi sends `openai-completions`
  requests with `Authorization: Bearer` and `anthropic-messages` requests, to
  `/inference/v1/messages`, with `x-api-key`. Fireworks'
  [Anthropic compatibility page](https://docs.fireworks.ai/tools-sdks/anthropic-compatibility)
  (read 2026-12-24) sets the Anthropic SDK up with its normal `apiKey`, which
  that SDK sends as `x-api-key`, and with base URL
  `https://api.fireworks.ai/inference`. The page's curl example and the
  [API reference](https://docs.fireworks.ai/api-reference/anthropic-messages)
  use a bearer; neither names `x-api-key`, and it has not been checked here with
  a vault key against the real service. The key goes out in the header the driver
  chose, as for the two OpenCode services
  ([below](#opencode-go-and-opencode-zen)). While the vault owns the provider, Pi
  offers the models of both apis. The OpenCode drivers send Fireworks a bearer;
  all of its models in models.dev (read 2026-12-24) use
  `@ai-sdk/openai-compatible`.

- **typesafe is OpenCode only.** Pi registers `typesafe` with its
  `typesafe-system-one` api, which never reaches the caller `fetch`, so the
  plugin's fetch cannot see a typesafe request on Pi (design section 9.2).
  OpenCode support is conditional on the host catalog containing a `typesafe`
  provider and a usable model; the driver package's existence alone is not
  enough. The 2026-10-29 OpenCode 1 capture (`opencode1/api-110.json:1`) has
  no Typesafe provider or models: it is listed by the plugin's support table
  but unservable on that host, not a passed turn. OpenCode 2.2.0's bundled
  catalog also lacks it (`ctx.provider.get`, model fetching disabled, checked
  2026-10-29), so `unknown-to-host` correctly refuses it before activation.
- **xai is served over WebSocket on OpenCode 2.** See "xAI on OpenCode 2"
  below. OpenCode 1 sends xAI over HTTP through `options.fetch` (design
  section 8.4) and Pi through the caller `fetch` of `openai-responses`.
- **opencode-zen is not on OpenCode 2.** OpenCode 2's built-in Console plugin
  reads the stored `opencode` credential and calls the Console with it outside
  the request hooks (design section 5.2, class D). OpenCode 1's `opencode`
  loader only checks that a key is stored (design section 8.4).

## xAI on OpenCode 2

OpenCode 2.2.0 sends xAI turns over a WebSocket. Citations prefixed `oc:` are
the host's source at tag `v2.2.0` (`github.com/anomalyco/opencode`); the
same code is in the minified bundle of the pinned `@opencode/cli` 2.2.0
binary, which is what the real-host tests run.

**Which requests use the socket.** The built-in xAI plugin sets
`settings.transport` to `websocket` for provider id `xai` unless the
configuration sets it (`oc:packages/core/src/plugin/provider/xai.ts:98-105`).
The session opens a socket only for a model whose transport is `websocket`
(`oc:packages/core/src/session/model-request.ts:354-378`); everything else of
the provider, and every session that fell back (below), goes over HTTP
through `http.request`, served as for every other provider. The xAI
Responses route builds the socket URL from the base URL plus `/responses`,
`https:` becoming `wss:` (`@opencode/ai` 2.2.0
`dist/providers/xai.js:12-20`, `dist/route/transport/websocket.js:104-129`),
so the default target is `wss://api.x.ai/v1/responses`. A user sets
`providers.xai.settings.transport` to `http` to turn the socket off.

**Where the key goes, and when.** Route auth writes `authorization: Bearer
<stored credential>` while the transport is prepared, after `model.request`
has run, so a header set in `model.request` loses to it
(`oc:packages/core/src/session/model-request.ts:303-319`,
`oc:packages/ai/src/route/auth.ts:46-71`). The handshake hook then receives
the prepared URL and headers, with the plugin's placeholder in
`authorization`, and whatever it returns is what the socket is opened with
(`oc:packages/core/src/session/model-transport.ts:309-345`). The plugin
therefore writes the vault key there:

1. its own `experimental.ws.handshake` hook, registered before common-auth's
   installer, checks a handshake carrying the placeholder against the
   entry's `handshakeOrigins` (`wss://api.x.ai`, scheme, host and port) and
   refuses any other origin with a fixed message, before an account is
   chosen or the vault read;
2. the installer refuses a placeholder outside `Authorization`, chooses the
   account, and asks `accountHeaders`, which reads the vault only for the
   handshake whose origin step 1 passed;
3. `rewriteHandshakeURL` refuses the handshake if its URL is no longer the one
   step 1 checked (another plugin's hook in between moved it), before the key
   is written; then `Authorization: Bearer <vault key>` replaces the
   placeholder, and the installer's wire guard checks that no placeholder is
   left.

An `http.request` of the same session clears what step 1 left, so an HTTP
request never reads the vault before its own origin check.

**One read per send; the socket follows the key.** The host runs the handshake
hook for every model call, also when the session's socket is already open,
and reuses the socket only while the URL and every header value are
unchanged (`oc:packages/core/src/session/model-transport.ts:116-138,309-345`).
So the vault is read for every turn, the same key keeps the socket, and a
changed key (another account, a rotated key, the user's own key after a
login switch) opens a new one. A login switch or a revoked vault mode reaches
an open socket at the next send: the hook refuses or passes it through
before the host picks the socket. xAI's sockets are also rotated after 24
minutes (`dist/providers/xai.js:13`).

**Failures.** A handshake that does not open (any non-101 answer, a redirect,
a refused connection) moves that session to HTTP for good: the host keeps a
per-session flag and later turns skip the socket
(`oc:packages/core/src/session/model-transport.ts:308-310,343-363`). The
HTTP request is served normally. No hook sees a handshake's status, so a
handshake 401 is not reported; the HTTP request that follows it is, once. A
handshake hook that throws (the plugin's refusals) fails the turn without the
HTTP fallback, and the host shows its own "Failed to read
xai/xai-responses stream" while logging the plugin's fixed refusal as the
cause.

**Redirects.** The host opens sockets with Bun's `WebSocket` (with `ws` and
`followRedirects: false` outside Bun,
`oc:packages/core/src/effect/websocket-constructor.ts:58-79`); the real-host
test shows the pinned binary follows no handshake redirect at all, cross- or
same-origin, and the second origin never sees the key.

**Frames.** Received frames pass the plugin's `experimental.ws.receive` hook,
which removes every key served into that socket from error frames before the
host's driver reads them. A 429 error frame limits the account for 60 seconds
with the `rate-limit` reason. Before output, the retry can move the turn to
another eligible account on a new socket. After output, it cannot reroute.
xAI has no confirmed balance rule, so its 402 frames stay with the user and
do not mark the account. A 401 is reported once for the receipt that socket
was served.

**Voice.** Grok Voice does not use these hooks. The host's voice service
looks for an `env` or `key` connection of the `xai` integration and needs a
resolved API key (`/realtime/client_secrets` over plain HTTP); it never reads
the plugin's OAuth-typed placeholder, so with the vault owning xAI it asks
for an API key and the vault key never reaches it (the `Voice.session` code
in the pinned binary, the host's `Realtime.connect` for `xai-realtime`).

## OpenCode Go and OpenCode Zen

One key serves many models, and each model picks its own protocol. The host's
driver for that protocol decides which header carries the key. The plugin
serves all of them:

| protocol | path on `https://opencode.ai` (Go: `/inference/go/...`) | header |
| --- | --- | --- |
| Chat Completions, Responses | `/inference/openai/v1/...` | `Authorization: Bearer` |
| Anthropic Messages | `/inference/anthropic/v1/messages` | `x-api-key` on OpenCode 1 and Pi, `Authorization: Bearer` on OpenCode 2 |
| Gemini generateContent, Google Interactions | `/inference/google/v1beta/...` | `x-goog-api-key` |

**Placement.** The vault key goes out in the header in which the driver put the
placeholder. A request with the placeholder in two places, in any other header
or in the query is refused before the vault is read, and so is a key-like query
parameter beside `x-api-key` or `x-goog-api-key`. The other key headers are
removed from the request. With `x-goog-api-key` only `:generateContent`,
`:streamGenerateContent` and `/interactions` are served, because billing can
read their usage; other Google paths are refused as `api-refused`. The table
entry says this as data: `placements` and `googleInteractions` in
`packages/core/src/providers.ts`. Fireworks has `placements` too, with a bearer
and `x-api-key` only. No other provider has either.

**Origin and redirects.** The key goes only to `https://opencode.ai`. Unlike
`Authorization`, the two other headers would stay on a request when an HTTP
client follows a redirect to another origin, so such a client never gets to
follow one. OpenCode 2 follows redirects itself, so there the plugin sends
every request with one of the two headers itself, with redirects off, and hands
the host the 3xx. On OpenCode 1 and Pi the plugin's own `fetch` already handles
redirects: it follows none for `x-api-key`, and only same-origin ones to a
served path for the other two.

**Billing** reads the usage by the shape of the reply, not by the header
([billing reports](billing-reports.md)).

OpenCode's documentation accepts `Authorization: Bearer` on every inference
route and lists each route's own protocol
(`https://opencode.ai/docs/go/#endpoints`, `https://opencode.ai/docs/zen/#endpoints`,
`https://opencode.ai/v2/docs/console/api/inference/#authentication`). It does
not name the two other headers. The hosts already use them for a person's own
key, because the service's catalog names the stock Anthropic and Google drivers;
that has not been checked here with a vault key against the real service.

### On Pi

Counts from `dist/providers/data/<id>.json` of pi-ai 1.11.0. An extension's
provider settings in Pi name one api, so for these two services and Fireworks the
plugin registers a whole provider while the vault owns it (`#ownedProvider` in
`packages/pi/src/extension.ts`), with every api whose key goes into one of the
service's key headers. A model on another api, from your `models.json` for example, is
not offered.

| api | header | Go | Zen | served while owned |
| --- | --- | --- | --- | --- |
| `openai-completions` | `Authorization` | 19 | 28 | yes |
| `openai-responses` | `Authorization` | 5 | 37 | yes |
| `anthropic-messages` | `x-api-key` | 7 | 19 | yes |
| `google-generative-ai` | `x-goog-api-key` | 1 (gemini-4-argon) | 10 | yes |
| `typesafe-system-one` (classifiers) | | 5 | 7 | no: the api does not take a caller `fetch` |

Both providers wrap each api with pi-ai's `withOpenCodeSessionHeader`, which
adds an `x-opencode-session` routing header (a session id, not a credential);
the plugin's stream hands owned calls to pi-ai's own `streamSimple`, which
dispatches to that wrapped provider, so the header is kept.

### On OpenCode 1 and OpenCode 2

Both OpenCode hosts take the per-model driver from models.dev: a model's
`provider.npm` when it has one, else the provider's `npm`. Counts from
`https://models.dev/api.json`, read 2026-12-24 (`$["opencode-go"].models[*].provider`
and `$["opencode"].models[*].provider`), without the models marked
`deprecated`, which the hosts don't offer. The hosts load their own copy, so the
model lists can drift; the header rule per driver does not. The header each
driver sends is from `@opencode/ai` 2.2.0 `dist/providers/`: `openai.js:31`,
`openai-compatible.js:11` and `mistral.js:12` use `AuthOptions.bearer`;
`anthropic.js:12` sends `x-api-key` and `google.js:17` sends
`x-goog-api-key`. OpenCode 1's AI SDK packages of the same names send the same
headers for an API key, which is what the vault placeholder is stored as there.

| driver | path below the service's base | Go, OpenCode 1 | Go, OpenCode 2 | Zen, OpenCode 1 | served |
| --- | --- | --- | --- | --- | --- |
| `@ai-sdk/openai-compatible` | `/openai/v1` | 21 | 20 | 27 | yes |
| `@ai-sdk/openai` | `/openai/v1` | 6 | 5 | 37 | yes |
| `@ai-sdk/mistral` | `/openai/v1` | 0 | 0 | 1 (mistral-large-4) | yes |
| `@ai-sdk/anthropic` | `/anthropic/v1` | 6: claude-haiku-5-5, minimax-m3, qwen3.7-plus, qwen3.8-flash, qwen3.8-max, qwen4-max | the same 6 | 19 | yes |
| `@ai-sdk/google` | `/google/v1beta` | 1: gemini-4-argon | the same 1 | 10 | yes |

The OpenCode 2 column counts the chat models of the catalog that its version
2.6.7 ships with (`packages/core/src/models-dev/snapshot.txt` at that tag). Its
embedding and decision models are not covered by the real-host tests.

The Zen Anthropic models are the `claude-*` models, qwen3.5-plus, qwen3.6-plus
and qwen3.8-flash; the Google models are the `gemini-*` models. The same model
name can take a different driver on the two services, so the plugin decides per
request from the header, never from the model name.

On OpenCode 2 the vault login stores its placeholder as an OAuth credential,
and the host hands that to its Anthropic driver as `authToken` rather than
`apiKey` (`tokenSettings` in `packages/core/src/model-resolver.ts` at v2.2.0
and v2.6.7). The driver sends `authToken` as `Authorization: Bearer`.

OpenCode 2's catalog also names each model's apis. It lists two for Go's
gemini-4-argon, `generate-content` and `interactions`, recommends
`interactions`, and the host follows that (`route` in
`packages/core/src/models-dev.ts` at v2.6.7). So this model's requests go to
`/inference/go/google/v1beta/interactions` there, and to generateContent on
OpenCode 1 and Pi. A real-host test sends one model per protocol from the
host's own catalog, and a configured one on generateContent.

A test on each real host sends one request per driver package and checks it
against `refusedPackages` in the table, which is empty for both services.

Every base URL of both services is on `https://opencode.ai`, the one allowed
origin; `opencode.js` on OpenCode 2 also targets
`https://opencode.ai/inference/systemone/v1` for TypeSafe's System One.

## Google: google-platform

Google's Gemini API with an AI Studio key: the vault row `apikey:google`
(`provider_ids: ["google"]`, `auth_method: "apikey"`). antigravity-auth keeps
the host provider `google` and the Google logins; this plugin serves the key
under its own host provider, `google-platform`, on every host.

**Which rows.** `google` is reserved for antigravity-auth unless the row's
`auth_method` is `apikey` (`reservedUnlessApiKey`). Antigravity rows stay
`not-mine`; a Google row with any other non-key method is refused as
`reserved-provider`; an API-key row is served as `google-platform`. Routing
asks and billing reports name the fleet provider `google` with the plain model
id (`routingProviderName`).

**Google's documentation** ([API reference, "Base URL and
authentication"](https://ai.google.dev/api), read 2026-12-17): requests go to
`https://generativelanguage.googleapis.com/{version}/{endpoint}` and the API
key is passed in the `x-goog-api-key` header; the [API key
page](https://ai.google.dev/gemini-api/docs/api-key) shows the same header.
The registered base URL is `https://generativelanguage.googleapis.com/v1beta`;
the allowed origin is exactly `https://generativelanguage.googleapis.com`.
Usage fields are recorded in `docs/billing-reports.md`, from
[`UsageMetadata`](https://ai.google.dev/api/generate-content#UsageMetadata).

**Placement.** An owned request carries the placeholder exactly once, as the
whole value of `x-goog-api-key`. The placeholder in `Authorization`, in
another header or in the query is refused (`placement-refused`), and so is an
owned request with any key-like query parameter (`key`, `api_key`,
`access_token` and spellings), whatever its value: the key is never put in or
left beside a URL. Any `Authorization` header is removed before the send.
The path must be `.../models/<id>:generateContent` or
`:streamGenerateContent`; every other API of the origin, Interactions
(`/v1beta/interactions`) included, is refused as `api-refused` before the
vault is read, so no request goes out whose usage billing cannot read.
Entries with only a bearer keep refusing `x-goog-api-key`.

**No host catalog has `google-platform`**, so the plugin adds it next to the
host's own `google` provider, with that provider's driver and models minus
`antigravity-*`, and the Deep Research agents, which models.dev
(`https://models.opencode.ai/experimental/v2.0/api.json`, `$.google.models`,
read 2026-12-17) offers only through Interactions:

- **OpenCode 2** (`@opencode/cli` 2.6.0): `ctx.provider.transform` with
  `editor.add` (`packages/opencode/src/v2/mirror.ts`), integration id
  `google-platform`, the vault login method registered on that integration
  as for every other provider. The host picks the driver from the model's
  package, not the provider id. Its Google driver (`@opencode/ai` 2.6.0
  `src/providers/google.ts:30-52`) sends the key as `x-goog-api-key`
  (`Provider.apiKey(..., { header: "x-goog-api-key" })`) and serves two
  language APIs: generateContent (`@opencode/ai/providers/google`) and
  Interactions (the same package with `/interactions`), which the catalog
  recommends for most current models. Every mirrored model is pinned to the
  generateContent package. An OAuth-typed credential, which the vault login
  stores, becomes that package's `apiKey` setting
  (`packages/core/src/model-resolver.ts:529-532` and
  `provider-packages.ts:85-92` at v2.6.0), so the placeholder lands in
  `x-goog-api-key`.
- **OpenCode 1** (1.19.3): the config hook declares `provider.google-platform`
  with `api` set to the base URL and an empty model list; the plugin's
  `provider` hook for `google` (the one place a plugin sees catalog models)
  copies the models on the driver most of them use (`@ai-sdk/google`) into it
  and returns Google's own models unchanged. OpenCode 1 builds config
  providers after it runs the `provider` hooks
  (`packages/opencode/src/provider/provider.ts:1491-1533` at v1.19.3).
  `@ai-sdk/google` sends the key as `x-goog-api-key`.
- **Pi** (pi-ai 1.10.0): `pi.registerProvider("google-platform", { api:
  "google-generative-ai", baseUrl, models, streamSimple })` with the models of
  Pi's built-in `google` provider (`dist/providers/google.js`: base
  `https://generativelanguage.googleapis.com/v1beta`, api
  `google-generative-ai`). That api hands the caller's `fetch` and the key to
  `@google/genai` (`dist/api/google-generative-ai.js:270-282`), which sends
  the key as `x-goog-api-key`.

The real-host tests for OpenCode 2 and Pi run a plain Gemini turn and a
two-turn tool call against a stand-in Google origin: the vault key reaches it
only in `x-goog-api-key`, and the second request carries the host's
`thoughtSignature` back.

## Cloudflare Workers AI: the account id in the URL

Cloudflare's OpenAI-compatible API is
`https://api.cloudflare.com/client/v4/accounts/<account id>/ai/v1`, with the
API token as `Authorization: Bearer` ([OpenAI compatible API
endpoints](https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/),
read 2026-12-24). The vault row is `apikey:cloudflare-workers-ai`
(`provider_ids: ["cloudflare-workers-ai"]`, `auth_method: "apikey"`), and the
vault gives its account id as `account_id` in `list_scoped` and `get_scoped`.

**Every request gets the account id of the key that serves it.** After the
origin check and the vault read, the plugin writes the account id of the served
receipt into the path after `/client/v4/accounts/`, whatever the host put there,
and only then the key into `Authorization`. Two keys of two accounts therefore
each reach their own account, also when a 429 moves a turn from one to the
other. A request with your own key keeps your account id and is not touched.

**A key can lack its account id.** One that reached this computer by the
vault's sync may not have it yet. It can't be used here until the vault knows
it: OpenCode refuses the activation, and every host refuses the request, with a
fixed sentence that says so. No address is ever built without an account id. If
the vault serves several Cloudflare keys, a request routed to the one without
an account id is refused rather than moved to the next key.

Each host also wants an account id before it builds a request. The plugin
supplies one only while its own placeholder is the login:

- **OpenCode 2** (2.6.7, `github.com/anomalyco/opencode` at that tag): the
  built-in plugin takes the account id from the provider's settings, a stored
  key login or `CLOUDFLARE_ACCOUNT_ID`
  (`packages/core/src/plugin/provider/cloudflare-workers-ai.ts:45-62`), and the
  driver refuses to build a request without one
  (`packages/ai/src/providers/cloudflare-shared.ts:22-34`). Before a session
  resolves a Cloudflare model, the plugin checks that its placeholder is the
  active login and that you configured neither `settings.accountId`,
  `settings.baseURL` nor `CLOUDFLARE_ACCOUNT_ID`. Only then does it set the
  provider's `accountId` to one the vault lists, and it takes it back once
  another login is active. It uses the `experimental.model.resolve` hook, which
  OpenCode has since 2.2.7. On an older OpenCode 2, set
  `CLOUDFLARE_ACCOUNT_ID` yourself.
- **OpenCode 1** (1.19.3): the host reads the account id from
  `CLOUDFLARE_ACCOUNT_ID` or the stored login's `metadata.accountId`
  (`packages/opencode/src/provider/provider.ts:774-811`). `/claustrum use
  cloudflare-workers-ai` stores a listed account id beside the placeholder,
  unless that variable or `options.baseURL` is set. The variable names an
  account, not a key, so it doesn't block the vault as `CLOUDFLARE_API_KEY`
  does.
- **Pi** (1.11.0): Pi counts Cloudflare as signed in only with an account id
  (`dist/providers/cloudflare-auth.js` of pi-ai). While the vault owns the
  provider, the plugin registers it with a login that accepts the placeholder
  alone; the base URL keeps Pi's `{CLOUDFLARE_ACCOUNT_ID}` until the plugin
  writes the served account id there. Only the `openai-completions` models are
  offered then, not the System One classifiers.

**Billing.** Usage is priced per model, above a free daily allocation
([pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)),
and prefix caching is on by default for select models, with cached tokens in
the reply's `usage` ([prompt
caching](https://developers.cloudflare.com/workers-ai/features/prompt-caching/),
both read 2026-12-24).

## OpenAI and Anthropic: Platform API keys

OpenCode 2 and Pi list `openai-platform/<model>` and `anthropic-platform/<model>`
beside the separate sign-in providers. The models come from the host's built-in
`openai` and `anthropic` catalogs; the plugin does not use another extension's
model registration. A paid credential never falls back to a sign-in credential.
Vault records must be in `llm-provider`, use `auth_method: apikey` with no
refresh adapter, and name exactly one provider id: `openai-platform` or
`anthropic-platform`. Routing and billing use those ids unchanged.

- **OpenAI Platform:** the [OpenAI Responses API](https://platform.openai.com/docs/api-reference/responses)
  uses Bearer authentication at `https://api.openai.com/v1`. OpenCode 2 uses
  its [native OpenAI driver](https://github.com/anomalyco/opencode/blob/v2.6.1/packages/ai/src/providers/openai.ts)
  and retains the catalog's [WebSocket transport](https://github.com/anomalyco/opencode/blob/v2.6.1/packages/core/src/plugin/provider/openai.ts)
  with HTTP fallback. Neither transport belongs to ChatGPT or Codex. Pi uses
  `openai-responses` over HTTP.
- **Anthropic Platform:** the [Anthropic Messages API](https://platform.claude.com/docs/en/api/messages/create)
  uses `x-api-key` at `https://api.anthropic.com/v1/messages`. OpenCode 2 uses
  its [native Anthropic driver](https://github.com/anomalyco/opencode/blob/v2.6.1/packages/ai/src/providers/anthropic.ts);
  Pi uses `anthropic-messages`. The plugin does not send an Authorization header
  with the key, follow redirects, or add Claude Code identity, betas or request
  shaping.

## Meta: the served token's expiry

`oauth:meta` is an OAuth row. The vault serves a minted Meta inference key for
it, and the plugin sends it as the bearer like any other key. Custody, in
`@cortexkit/common-auth` 0.27.0, treats an OAuth read differently from an API
key read (`dist/claustrum/custody.js:542-554`):

- it asks the vault for at least five minutes of validity (`min_ttl_ms`
  300000, `SERVING_MARGIN_MS`);
- it refuses the served credential as `insufficient-validity` when
  `expires_at_ms` is null, or when less than five minutes remain.

The vault serves the minted Meta key with a real `expires_at_ms`, never null
(answered by the vault's owner, 2026-10-27). It holds Meta's identity token
and serves only the key it mints from it. The expiry is the first of these
that exists:

1. the expiry in Meta's mint reply (`expires_at_ms`, `expires_at` as seconds
   or RFC 3339, or `expires_in`);
2. otherwise the key's own JWT `exp`, if the key is a JWT;
3. otherwise mint time plus 24 hours, an assumption the vault states and tests.

A malformed expiry fails the vault's refresh; it is never replaced by the
fallback. Because the row is refreshable, asking with `min_ttl_ms` 300000
makes the vault mint a fresh key once the current one has less than five
minutes left, so custody's check holds as it stands.

If Meta's real key lifetime is shorter than the 24-hour assumption, a key can
stop working early. The plugin then gets a 401, reports it once for the record
version it was served, and the vault mints a new key.

xAI is an OAuth row too, so the same rule applies to `oauth:xai`.

## The operator's vault rows

The plugin routes on row metadata only: the `llm-provider` category,
`authMethod` and `providerIds` (the wire's `provider_ids`),
plus the one exact credential id above. `authMethod` alone determines the
authentication type: `apikey`, `chatgpt`, `antigravity`, or `oauth`. The last
three describe logins; ChatGPT and Antigravity belong to dedicated plugins.
`credentialType` is only a hint parsed from the credential id, never a type
decision. In particular, real API-key rows have `credentialType: "apikey"`
and `authMethod: "apikey"`, with no `refreshAdapter`.

`refreshAdapter` identifies a login's refresher when it has one, not its
authentication type. It is consulted only for dedicated-plugin ownership,
not to discover API keys, select a provider, or infer quota. `serves` names
model families, not credential providers: Cerebras serving `openai` models
does not make its key an OpenAI credential. Plan-tier metadata does not
select the provider either.

| credential | `provider_ids` | category | served as |
| --- | --- | --- | --- |
| `apikey:cerebras` | `cerebras` | `llm-provider` | cerebras on OpenCode 1, OpenCode 2 and Pi |
| `apikey:deepseek` | `deepseek` | `llm-provider` | deepseek on every host |
| `apikey:fireworks-ai` | `fireworks-ai` | `llm-provider` | `fireworks-ai` on OpenCode 1 and 2, `fireworks` on Pi |
| `apikey:inception` | `inception` | `llm-provider` | inception on OpenCode 1 and 2; refused `not-on-this-host` on Pi |
| `apikey:minimax-coding-plan` | `minimax-coding-plan` | `llm-provider` | minimax-coding-plan on OpenCode 2. Refused `not-on-this-host` on OpenCode 1 and Pi |
| `apikey:ollama-cloud` | `ollama-cloud` | `llm-provider,web-search` | ollama-cloud on OpenCode 1 and 2; refused `not-on-this-host` on Pi. The extra `web-search` category does not change classification |
| `apikey:openrouter` | `openrouter` | `llm-provider` | openrouter on every host |
| `apikey:cloudflare-workers-ai` | `cloudflare-workers-ai` | `llm-provider` | cloudflare-workers-ai on every host, once the vault knows its account id |
| `apikey:synthetic` | `synthetic` | `llm-provider` | synthetic on OpenCode 1 and 2. Pi refuses `not-on-this-host` |
| `apikey:typesafe` | `typesafe` | `llm-provider` | allowlisted on OpenCode 1 and 2, but unavailable in the checked catalogs; OpenCode 2 refuses `unknown-to-host`, Pi `not-on-this-host` |
| `apikey:kimi-for-coding` | `kimi-code-plan-global` | `llm-provider` | `kimi-code-plan-global` on OpenCode 1 and 2, `kimi-coding` on Pi |
| `apikey:cline-pass` | none | `llm-provider` | cline-pass on OpenCode 1 and 2, by its exact credential id; refused `not-on-this-host` on Pi |
| `oauth:meta` | `meta` | `llm-provider,meta-native` | meta on every host, once the vault serves its expiry (above) |
| `oauth:xai` | `xai` | `llm-provider,xai-native` | xai on every host; on OpenCode 2 over WebSocket by default, with guarded HTTP fallback |
| `apikey:opencode-go` | `opencode-go` | `llm-provider` | opencode-go on every host, every model the host sends through one of the three key headers |
| `apikey:opencode-zen` | `opencode` | `llm-provider` | opencode on OpenCode 1 and Pi, as opencode-go; refused `not-on-this-host` on OpenCode 2 |
| `apikey:google` | `google` | `llm-provider` | google-platform on every host (auth method `apikey`); a Google row with auth method `antigravity` stays antigravity-auth's (`not-mine`) |

Each row must also carry an auth method and be enabled and active in the
vault; a read row without `authMethod` is unknown and refused as
`unknown-auth-method` by common-auth, even if its id or `credentialType`
looks familiar. The plugin
never guesses a missing auth method from the id or refresher.

**The `*-native` categories.** `meta-native` and `xai-native` mark rows a
dedicated plugin may own later. The design does not reserve them: the plugin
reads one grant on `category:llm-provider` and classifies by auth method and
provider id (design sections 4.1-4.2), and its reserved set is the provider
ids the installed dedicated plugins register (`openai`, `openai-codex`,
`anthropic`, `anthropic-platform`, design section 10), plus `google` for every
row that is not an API key (see "Google: google-platform"). No dedicated
Meta or xAI plugin exists, so these rows are served. When one is added, its
provider id joins the reserved set (design section 10: "reviewed when a
dedicated plugin is added"), and the rows then show as `reserved-provider`.

## Support checks

The table above is the shipped allowlist, and the design's "listing a provider
as supported" rules (section 14.4) still apply per host:

1. the host's catalog knows the id, and on OpenCode 2 the integration id equals
   the provider id — checked at classification, per request;
2. the per-driver transport audit for that host version — the plugin serves
   only through OpenCode 2's `http.request` hook (and, for xAI alone, its
   `experimental.ws.handshake` hook, audited in "xAI on OpenCode 2"),
   OpenCode 1's `options.fetch` and Pi's caller `fetch`. These drivers reach
   the key through the SDK's bearer option, which that seam sees; a per-host
   audit must cover the pinned host version before an entry is called proven;
3. the driver and header match the table above;
4. the origin is recorded and the wrong-origin case passes, on each host;
5. the echoed-credential redaction case passes;
6. one operator-run live smoke completes a turn with a real vault key —
   `docs/live-smoke.md` has the steps per provider and host.

Steps 4 and 5 run in the mock-provider suites; step 6 is the manual smoke.
