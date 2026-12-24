# Live smoke: a real vault key through each served provider

The design (section 14.4, step 6) asks for one operator-run smoke per provider
and host: a real turn against the provider, with a key served from the real
vault, on Windows and on macOS or Linux. CI cannot do this, because it needs a
vault key and an enrolled host, so this page is the script for the run.

Record the result in the provider batch's slice report: host, OS, provider,
the turn's output and the `/claustrum` status line.

For the operator-only headless equivalent, see
`.cortexkit/scripts/live-smoke/README.md` and run its `run.ts` with `--dry`
first. The local driver uses an already-enrolled scratch home, writes one
Markdown table per host, and leaves the personal-key checks below manual.
The entry and README there are local, git-ignored operator artifacts; the
shared driver is tracked at `scripts/live-smoke/run.ts` and can also be run
directly with the same arguments.

Without `--billing`, for each served row with an eligible catalog model, the headless driver attempts
at most one provider request, with a 16-token output cap for non-reasoning
models. Models without a reasoning-off control get 1024 tokens so hidden
reasoning does not consume the entire answer budget. Meta always gets that
budget, as do Cerebras and Go on Pi: the 2026-10-29 operator captures
(`pi/child-5.stdout:16`, `pi/child-12.stdout:16`) returned only thinking at
16 tokens despite advertising no reasoning. It excludes non-text and
explicitly non-tool-capable models, for OpenCode Go, OpenCode Zen and Fireworks
also models on the Anthropic and Google APIs (check those by hand, below),
prefers an advertised reasoning-off variant or a non-reasoning model, and
otherwise selects the lowest advertised effort. Within those groups it chooses the lowest catalog input-plus-output price.
Pi's Zen smoke prefers `gpt-5.4-mini` when offered, rather than the legacy
`gpt-5` entry that returned “Model access is disabled” in the 2026-10-29
operator capture (`pi/child-13.stdout:13`).
Pi caps use `modelOverrides`, not replacement model definitions, so prices,
reasoning flags and thinking-level maps survive. The driver removes only old
smoke-generated `id`/`maxTokens` definitions before discovering the catalog.
It also removes empty provider objects left by those caps: Pi rejects a
provider whose only setting is an empty `models` list during registration.
OpenCode 2 selects variants with `provider/model#variant`; OpenCode 1 uses the
message's `variant` field, and Pi sets thinking level `off` after selecting
the model so a saved per-model level cannot override it. The guards block
both retries and automatic output-limit continuations before another physical
send. If the first response is still truncated, `RequestBudgetExhausted` is a
driver-budget failure, not an account refusal; it is not retried. The second
xAI turn and Anthropic refusal probes below remain manual checks, not extra
headless requests. Raw API captures keep their sequence across host restarts.

## Billing semantics probe (OpenCode 2 only)

Use the already-enrolled **scratch** home and test enrollment, never a personal
OpenCode profile. Preview first, then remove `--dry` to spend real provider tokens:

```sh
LIVE_HOME=<enrolled-scratch-home> CLAUSTRUM_SUBC_CONNECTION=<test-connection.json> \
  bun scripts/live-smoke/run.ts --billing --provider deepseek --dry
# --provider all checks the runner's usual OpenCode 2 provider matrix.
```

`--billing` selects OpenCode 2 by default; an explicit `--host` must be
`opencode2`. It does not enable live smoke in CI. Activation, logout of only the
scratch credential activated by the runner, scratch isolation and the leak scan
remain in place. The server imports
a preload before plugin setup that installs `Symbol.for('cortexkit.routing')`
and appends **only billing report payloads** to
`$LIVE_HOME/.live-smoke/opencode2/billing.jsonl` (reset on each run). No headers,
requests or vault replies are recorded by the preload. The capture is inside
the existing scratch-home leak scan.

For each served provider with an eligible text/tool model, the mode sends the
same fixed roughly 3,000-token prose prompt twice, ending in
“Reply with the single word OK”. Both use the same model/variant, default agent,
host and working directory. Each uses a **fresh session**: retaining the first
turn in conversation history would double the second prompt and invalidate the
cache comparison. Per-session system-prompt
differences are not observable from billing reports; compare the printed stored
agent and host context totals before interpreting a mismatch. If the catalog
advertises a reasoning-capable model, a third fresh session sends a short
arithmetic prompt with reasoning enabled at a low non-off variant when offered
and a 1,024-token output cap. No model ids are invented, retries and automatic
continuations remain blocked, and no request fields are added to obtain usage.

The per-provider tables print every report's `outcome`, `chargeBasis`, `cache`
and usage, then verdicts from the reports (plus OpenCode's stored visible output
or visible reply length for the reasoning check):

- **Prompt includes cache:** with a positive second-turn `cache_read`, compare
  first input with second input + cache read + cache write within 2%. Reports
  already subtract cache; if the first turn also hits/writes cache, restore its
  cache counts before comparing too. A second total near first minus cache read
  suggests the table wrongly subtracted an already cache-exclusive prompt count.
  No hit, missing inputs, or no single completed primary report is **UNTESTED**.
- **Reasoning in output:** **FAIL** if reasoning exceeds output; otherwise
  compare output minus reasoning with OpenCode's stored visible output within
  **±1 token** when a single stored assistant output count is available. OpenCode's
  AI SDK splits reasoning out of that stored output. Otherwise, **PASS** if the
  difference is between half and twice visible reply characters/4, or within
  **±8 tokens** of that estimate to avoid short-reply rounding failures. An empty
  reply cannot pass the character fallback. Missing reasoning is **UNTESTED**.
  The character fallback is heuristic, not a tokenizer or provider-contract proof.
- **Usage present:** every completed report must contain measured input and
  output (including explicit zero). Missing fields are **FAIL**; no completed
  reports is **UNTESTED**. The summary lists providers with missing usage.

Beside each turn's report counts, the mode prints OpenCode's stored assistant
token counters and context size (stored input + cache.read + cache.write),
session id and model/variant. Stored visible output is used **only for the
reasoning verdict**; all other host-normalized totals remain diagnostic.
Missing reports or unavailable stored tokens are
also flagged in the ordinary smoke summary. Tables go to stdout and the usual
`results-opencode2-<timestamp>.md` next to the scratch home.

**Rough cost per provider:** two long prompts contribute about **6,000 user
input tokens**, plus the host's system/tool prefix on each of two or three
requests; the reasoning prompt itself is short. Ordinary long replies have a
16-token cap, or 1,024 when the selected model needs reasoning room or is also
selected for the reasoning probe. With the
optional reasoning probe the total output ceiling is therefore usually
**1,056 tokens**, at worst **3,072**. Cache hits can reduce billed input, not
request count. Dollar cost depends on the catalog-selected models/provider
plan; all-provider mode multiplies this budget by the served providers. There
are at most three physical sends per provider, not three successful retries.

## 0. Once, before the first provider

1. Install the published packages, or a packed build of this branch:
   `@cortexkit/opencode-claustrum-auth` and `@cortexkit/pi-claustrum-auth`.
   The setup command is the `claustrum-auth` bin of the OpenCode package.
2. Run setup and approve the enrollment, then grant the category:

   ```sh
   npx @cortexkit/opencode-claustrum-auth setup --claustrum
   # approve with the `ck auth enroll approve` command setup prints
   ck auth grant --principal enrolled:claustrum-auth-opencode \
     --selector-kind category --selector llm-provider --operation read
   ck auth grant --principal enrolled:claustrum-auth-pi \
     --selector-kind category --selector llm-provider --operation read
   ```

   A dry run first shows the enrollment, the grant command and the activation
   lines without writing anything: add `--dry-run`.

3. Check that the vault serves the row you are about to use, and what the
   plugin makes of it, with the menu inside the host (step 1 of each provider
   below). `docs/providers.md` lists the rows each provider needs; rows carry
   the fleet's provider ids, which the plugin maps to each host's id.

## OpenCode 2

Command per provider (the method id is `claustrum-auth`):

| provider | activation |
| --- | --- |
| cerebras | `opencode auth login cerebras --method claustrum-auth` |
| deepseek | `opencode auth login deepseek --method claustrum-auth` |
| fireworks | `opencode auth login fireworks-ai --method claustrum-auth` |
| inception | `opencode auth login inception --method claustrum-auth` |
| cline-pass | `opencode auth login cline-pass --method claustrum-auth` |
| kimi-coding | `opencode auth login kimi-code-plan-global --method claustrum-auth` |
| minimax-coding-plan | `opencode auth login minimax-coding-plan --method claustrum-auth` |
| ollama-cloud | `opencode auth login ollama-cloud --method claustrum-auth` |
| openrouter | `opencode auth login openrouter --method claustrum-auth` |
| cloudflare-workers-ai | `opencode auth login cloudflare-workers-ai --method claustrum-auth` |
| synthetic | `opencode auth login synthetic --method claustrum-auth` |
| typesafe | `opencode auth login typesafe --method claustrum-auth` |
| meta | `opencode auth login meta --method claustrum-auth` |
| xai | `opencode auth login xai --method claustrum-auth` |
| opencode-go | `opencode auth login opencode-go --method claustrum-auth` |

opencode-zen is not served on OpenCode 2 (`docs/providers.md`): check in
step 1 that `/claustrum refusals` lists `apikey:opencode-zen` as
`not-on-this-host`, and that `opencode` does not offer the claustrum-auth
login method.

Typesafe requires a host catalog entry with a usable model. The pinned
OpenCode 2.2.0 catalog lacks it, so `unknown-to-host` is the correct refusal,
not a successful provider smoke. The captured OpenCode 1 catalog also has no
Typesafe models; its plugin may list support, but no turn can be sent. At capture
time the old driver reported `NoBearerModel` even when the catalog model list was
empty. The corrected driver uses `NoCatalogModels` for that case, distinct from
a catalog containing only excluded transports. Do not
invent a model or override the host's catalog to pass.

Steps, per provider:

1. Start OpenCode 2. Run `/claustrum status`: the provider appears with its
   state, and `/claustrum refusals` does not list its credential. A refusal
   there names the fix (`not-on-this-host`, `unsupported-provider`,
   `unmapped`).
2. Run the provider's activation command above. **Pass:** the login succeeds
   and stores nothing but the plugin's placeholder.
3. Start a new session, choose a model of that provider, and send one short
   prompt. **Pass:** a normal answer arrives.
4. Run `/claustrum accounts`. **Pass:** the provider shows one vault account,
   `active, enabled`.
5. Ask for something the provider will reject, if it has a cheap failure path
   (a too-large `max_tokens`, say) and check that the error OpenCode shows
   contains no part of the key. **Pass:** no key material on screen or in
   OpenCode's log.
6. Switch the provider back to your own credential with
   `opencode auth login <provider>` and your key, send another prompt, and
   **pass** when it answers with your key and `/claustrum accounts` no longer
   counts a vault account for it.

## OpenCode 1

The plugin is the same package; OpenCode 1 loads its root entry. Activation is
a slash command, because OpenCode 1 has one auth hook per provider:

| provider | activation |
| --- | --- |
| cerebras | `/claustrum use cerebras` |
| deepseek | `/claustrum use deepseek` |
| fireworks | `/claustrum use fireworks-ai` |
| inception | `/claustrum use inception` |
| cline-pass | `/claustrum use cline-pass` |
| kimi-coding | `/claustrum use kimi-code-plan-global` |
| minimax-coding-plan | Not served: `not-on-this-host` (driver sends `x-api-key`) |
| ollama-cloud | `/claustrum use ollama-cloud` |
| openrouter | `/claustrum use openrouter` |
| cloudflare-workers-ai | `/claustrum use cloudflare-workers-ai` |
| synthetic | `/claustrum use synthetic` |
| typesafe | `/claustrum use typesafe` |
| meta | `/claustrum use meta` |
| xai | `/claustrum use xai` |
| opencode-go | `/claustrum use opencode-go` |
| opencode-zen | `/claustrum use opencode` |

Steps, per provider:

1. Make sure you have no key of your own for the provider in the shell
   OpenCode runs in: no stored login (`opencode auth logout <provider>`), none
   of the provider's environment variables set, and no
   `provider.<provider>.options.apiKey` in your `opencode.json`. `/claustrum
   use` refuses otherwise and names what to remove.
2. Run the activation command above. **Pass:** it confirms the provider now
   uses vault keys.
3. Restart OpenCode 1 (both commands take effect at the next start), pick a
   model of the provider, send one short prompt. **Pass:** a normal answer.
4. Run `/claustrum accounts`. **Pass:** one vault account, `active, enabled`.
5. Re-run a prompt with one of the provider's environment variables set in the
   shell. **Pass:** the request is refused locally with the "your key is
   shadowed" text and nothing is sent.
6. Run `/claustrum release <provider>`. **Pass:** your own login (or its
   absence) is back, and a prompt with your own key works again.

## Pi

Command per provider (Pi's own ids):

| provider | activation |
| --- | --- |
| cerebras | `/claustrum use cerebras` |
| deepseek | `/claustrum use deepseek` |
| fireworks | `/claustrum use fireworks` |
| kimi-coding | `/claustrum use kimi-coding` |
| openrouter | `/claustrum use openrouter` |
| cloudflare-workers-ai | `/claustrum use cloudflare-workers-ai` |
| meta | `/claustrum use meta` |
| xai | `/claustrum use xai` |
| opencode-go | `/claustrum use opencode-go` |
| opencode-zen | `/claustrum use opencode` |

typesafe, inception, cline-pass, ollama-cloud, synthetic and minimax-coding-plan are not
listed on Pi: Pi's catalog has no inception, cline-pass, ollama-cloud or synthetic provider
at all, and it registers typesafe with an api that does not go through the
plugin's fetch (`docs/providers.md`). For MiniMax, it registers only `minimax`
and `minimax-cn`, not `minimax-coding-plan`.

Steps, per provider:

1. Run `/claustrum` and check the provider's state. `/claustrum refusals`
   should not list its credential. `apikey:fireworks-ai` (fleet id
   `fireworks-ai`) is served here as `fireworks`, and `apikey:kimi-for-coding`
   (fleet id `kimi-code-plan-global`) as `kimi-coding`.
2. Run the activation command above. **Pass:** Pi asks for consent to delete the
   existing login (when there is one), you accept, and the provider is reported
   as owned.
3. Choose a model of that provider and send one short prompt. **Pass:** a
   normal answer arrives. The owned form offers only the models of the one
   bearer api the plugin registers and hides the rest; the count is in
   `/claustrum`'s provider line. fireworks offers the models of both its apis,
   and opencode-go and opencode-zen those of all four chat apis; they hide none.
4. Run `/claustrum` again. **Pass:** the provider line says owned with one
   vault account.
5. Run `/claustrum release <provider>`. **Pass:** the provider has no Pi login.
   Sign in again in Pi and check that a prompt answers with the new login.

## Batch 2 checks, on every host that lists the provider

Run these on top of the host's steps above:

- **meta**: **Pass:** the turn answers. A local `insufficient-validity`
  refusal with nothing sent to Meta means the vault served no usable expiry,
  which it should never do (`docs/providers.md`, "Meta: the served token's
  expiry"): record it for the vault's owner as a vault defect. A 401 on a
  later turn is the short-lifetime case: one report, then the next turn
  answers on a freshly minted key.
- **xai**: **Pass:** a turn answers. On OpenCode 2 the turn goes over a
  WebSocket to `wss://api.x.ai` (`docs/providers.md`, "xAI on OpenCode 2"):
  send a second prompt in the same session and **pass** when it answers too
  (the open socket is reused, with a fresh vault read). If the host logs
  "session websocket connect failed; using http", record it: the session
  then runs over HTTP, which is also served.
- **fireworks**, Pi only: send one prompt per api and **pass** when each answers:
  `accounts/fireworks/models/glm-5p3-flash` (`openai-completions`) and
  `accounts/fireworks/models/minimax-m3` (`anthropic-messages`). Ask the second
  one to read a file, so a second request has to carry the tool result back.
  This is the first check with a real vault key that Fireworks accepts it in
  `x-api-key`.
- **opencode-go**: send one prompt per protocol and **pass** when each answers:
  `glm-5.3` (Chat Completions), `gpt-6-luna` (Responses), `claude-haiku-5-5`
  (Messages) and `gemini-4-argon` (Google; the Interactions API on OpenCode 2,
  generateContent on OpenCode 1 and Pi). Ask the Google model to read a file, so
  a second request has to carry its thought signature back. This is the first
  check with a real vault key that the service accepts it in `x-api-key` and
  `x-goog-api-key`.
- **opencode-zen**: OpenCode 1 and Pi only, as opencode-go, for example with
  `glm-5.3`, `gpt-5.4-mini`, `claude-haiku-5-5` and `gemini-3.8-flash`. On
  OpenCode 2, **pass** when the row is listed as `not-on-this-host`.
- **cline-pass** (batch 1, served by credential id): **pass** when
  `/claustrum refusals` does not list `apikey:cline-pass` and a cline-pass
  turn answers, with the vault row still carrying no provider id.

## What "pass" proves, per design 14.4

- the key the provider accepted came from the vault, not from the host's login
  slot: step 1 of each host shows the slot state, step 3 the served turn;
- the request went to the provider's own origin: a misconfigured `baseURL` is
  refused instead (see the models.json case in
  `packages/pi/test/providers.e2e.test.ts` and OpenCode's wrong-origin case);
- nothing leaked back: step 5 of each host looks for the key in errors and
  output.

If a provider fails at step 3 with the provider's own 401, the vault row's key
is not valid for that API; that is a vault data problem, not a plugin one.
