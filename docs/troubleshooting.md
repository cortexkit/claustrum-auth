# Troubleshooting

Start with `/claustrum status`, `/claustrum accounts` and
`/claustrum refusals` inside the host. The menu distinguishes vault
reachability, provider ownership, refused vault rows and the latest request
refusal. Pi also lists models hidden by the owned provider form.

Do not paste keys or unredacted provider responses into an issue. The status
and refusal views are more useful than copying credential material.

## Setup or activation did not take effect

- Quit the hosts before running setup unless using `--enroll-only`. Use
  `--dry-run` to inspect the plan and `--help` to see accepted flags.
- `This plugin serves vault keys only.` means setup received
  `--no-claustrum` or `--login`. Remove the flag; the plugin has no local-login
  mode.
- Enrollment alone is not a grant. Run the exact approval and grant commands
  printed by setup for the host you are using, then activate the provider
  inside that host. See [setup and activation](setup.md).
- Use host provider ids, not display names or model ids. For example, Kimi
  Code is `kimi-code-plan-global` on OpenCode and `kimi-coding` on Pi.

## A vault row is refused

`/claustrum refusals` reports classification codes. Common cases:

| Code | Meaning and next step |
| --- | --- |
| `unmapped` | No allowlist mapping matches the row. Check its provider metadata; the special Cline Pass row must be exactly `apikey:cline-pass` with no provider ids. |
| `unsupported-provider` | A provider id is outside the shipped table. Do not substitute a similar-looking host or model id. |
| `mixed-services` | The row names more than one service, or mixes a known id with an unknown one. Correct the row's provider metadata in the vault. |
| `reserved-provider` | The provider belongs to a dedicated plugin. Use openai-auth, anthropic-auth or antigravity-auth as appropriate. |
| `not-on-this-host` | The table does not offer that provider on this host. Check the [availability list](../README.md#supported-providers). |
| `unknown-to-host` | The catalog used for classification does not know the provider. OpenCode 2 reports this for Typesafe; OpenCode 1 uses the allowlist as its catalog stand-in, but the checked host catalog still has no Typesafe models. |
| `integration-mismatch` | OpenCode 2's integration id differs from the provider id. The plugin refuses that mapping rather than guessing. |

Rows also need an explicit auth method and must be enabled and active in the
vault. Do not infer an auth method from a credential id or refresh adapter.
See [the operator's vault rows](providers.md#the-operators-vault-rows).

## A model is missing

Pi hides models outside the APIs the plugin serves while the plugin owns that
provider. For most providers that is one bearer API. For Fireworks it is both of
its APIs, so none of its models are missing. For OpenCode Go and OpenCode Zen it
is all four chat APIs, and only the classifiers are missing. See
[provider details](providers.md#opencode-go-and-opencode-zen).

OpenCode Zen is not offered on OpenCode 2. xAI uses WebSocket by default on
OpenCode 2, with guarded HTTP fallback; see
[xAI on OpenCode 2](providers.md#xai-on-opencode-2) for the transport and voice
limits.

## A request is refused before sending

The wording differs by host. These examples use concrete provider ids; the
message substitutes the provider, header or allowed origins for the request.

### The model list is no longer trusted

This happens only in agents started by Thalamus, which names the model list the
agent was started with. When that list is withdrawn or replaced, every host
stops sending model requests, with your own key too:

> The model list this agent was started with is no longer trusted, so nothing was sent. Start the agent again to use the current list.

When the plugin can't read the list's state, it reports:

> The model list for this agent can't be checked, so nothing was sent.

Both are final; the host does not retry them. The plugin logs one line when the
reason changes. Hosts started without Thalamus never run this check.

On Pi the check covers every model of a provider the plugin serves, whichever
API the model uses. The exception is a provider another Pi extension registers
settings for: those stay in force, and requests with your own key are then
checked on one API at most. Also, while an agent runs under this check,
something you remove from `models.json` stays in effect until you restart Pi;
additions and changes still apply.

### Wrong origin or credential placement

On OpenCode 1, a changed base URL can produce:

> claustrum-auth: the vault key for deepseek is only sent to the provider's own origins; this request goes elsewhere (check provider.deepseek.options.baseURL).

Restore the provider's documented API origin. Another scheme, port, subdomain
or proxy is not admitted just because the provider name matches.

On OpenCode 2, a request whose driver sends the key in a header the provider is
not served in can produce:

> claustrum-auth plugin: this model's driver sends its key for deepseek in x-api-key; the claustrum-auth plugin only serves keys sent in Authorization.

Choose another model of the provider, or remove a `package` override for this
one. If the message says the request carries the key in more than one header,
remove the extra credential carrier; the plugin requires Authorization alone.

OpenCode Go and OpenCode Zen accept three headers, and Fireworks accepts
`Authorization` and `x-api-key`, but only one at a time:

> claustrum-auth plugin: this request does not carry the key for opencode-go in exactly one of the headers Authorization, x-api-key or x-goog-api-key, so it was not sent.

Remove the extra key header or key query parameter from the provider's
configuration. An OpenCode 2 that can't take a response from the plugin in its
request hook also refuses this provider's Google models; update OpenCode.

A wrong-origin xAI handshake on OpenCode 2 reports:

> claustrum-auth plugin: the vault key for xai is only sent over WebSocket to wss://api.x.ai; this connection goes to another origin, so it was not opened.

The host can wrap the refusal in its own stream error. Do not disable the
origin check to make a custom endpoint work.

Pi shows only the plugin's sentence for a refused request, and does not retry
it. For example:

> Request refused locally by the claustrum-auth plugin: this model's request carries the deepseek vault placeholder outside the Authorization header, and vault keys are only sent as Authorization: Bearer. Nothing was sent.

### Vault unavailable, no account or a changed account

OpenCode 2 distinguishes these cases:

> claustrum-auth plugin: no vault account for deepseek. Grant one with ck auth, then try again.

> claustrum-auth plugin: the Claustrum vault could not be reached, so deepseek was not sent. Start the vault, or switch deepseek back to your own key.

> claustrum-auth plugin: the Claustrum vault no longer serves this account for deepseek; it was disabled, removed or changed after the plugin read it. Nothing was sent. Sign in with "Claustrum vault (claustrum-auth plugin)" again to pick up the vault's current accounts, or switch deepseek back to your own key.

The first means the vault listed its keys and none is usable. The last means
the vault no longer serves the selected account. Pi and OpenCode 1 say the
same in their own words. A key that the
vault marks as needing a new sign-in, because the provider refused it, counts as
one more such case. So does a request for which Thalamus routing knows no working
key.

When Thalamus started OpenCode 2 or Pi, these cases end the turn with one fixed
sentence instead, which its apps recognise and answer with a sign-in:

> The account for this agent needs a new sign-in. Sign in again, then send the message again.

The plugin's own text then goes to the host's log, one line for each refused
request. `/claustrum use` and the vault login keep their own texts.

These mean something else, and a new sign-in doesn't help. Every host shows
them, with and without Thalamus:

> The vault hasn't listed its keys yet. Send the message again in a moment.

At startup the plugin can route a request using an enabled key from an earlier
list. The vault still checks that exact key before anything is sent. Sign-in,
activation, and discovery of providers and models still use the real list.

This refusal means the vault's first list took longer than two seconds or was
refused, and the request could not be served from the saved list. If the vault
has removed a saved key, OpenCode 1 and Pi can choose once from the real list
before sending. On OpenCode 2, send the message again: the next request waits
for the real list instead of choosing the withdrawn saved key.

> The vault's key list for deepseek couldn't be saved on this computer, so nothing was sent. Send the message again in a moment.

The list arrived, but the plugin could not write it to its state folder, or
another process held the file. Check the folder's permissions and free space.

> No deepseek key is ready right now. Send the message again in a moment.

The keys are there, but the plugin's record of their limits doesn't allow a send
at this moment, for example because it is still being written.

Check vault reachability first, then the host's enrollment, grant and the
row's current enabled/active state. If the account changed, repeat the host's
activation flow so it picks up the current roster. Do not re-enroll every
time a provider request fails.

### Cloudflare: the vault has no account id for the key

> claustrum-auth plugin: the vault has no account id for this cloudflare-workers-ai key on this computer yet, so the key can't be used here. Nothing was sent.

Cloudflare's address holds the account id, and the vault doesn't know it for
this key on this computer, for example because the key arrived by sync. Setting
`CLOUDFLARE_ACCOUNT_ID` does not help: a vault key is only sent to the account
the vault names for it. Once the vault has the account id, try again, or use
your own Cloudflare login. See
[Cloudflare Workers AI](providers.md#cloudflare-workers-ai-the-account-id-in-the-url).

## Every request fails with a certificate error

Many company networks and some security programs inspect HTTPS traffic with a
certificate authority of their own. When OpenCode or Pi doesn't trust that
authority, every request to a provider fails. For a request that the plugin
sends, it names the way out and the certificate code:

> This computer's network checks HTTPS with a certificate that OpenCode doesn't trust. Set NODE_EXTRA_CA_CERTS to your company's root certificate file and restart OpenCode. (UNABLE_TO_VERIFY_LEAF_SIGNATURE)

On Pi the text names Pi. The error is final: the host doesn't retry it, no other
account is tried, and the account isn't marked. An expired certificate, or one
for another address, has a text of its own.

A request that the host sends itself keeps the host's error. Those are all
requests with your own key and, on OpenCode 2, also vault requests with the key
in `Authorization` and WebSocket connections. The text is then one of these:

- `unable to verify the first certificate`, or the code
  `UNABLE_TO_VERIFY_LEAF_SIGNATURE`
- `self signed certificate in certificate chain`, or the code
  `SELF_SIGNED_CERT_IN_CHAIN`
- Pi run by Node.js shows only `fetch failed`

Your browser can work all the same, because it uses the computer's own list of
certificate authorities. Pi run by Node.js doesn't unless you tell it to.

**The setting that works for every host** is `NODE_EXTRA_CA_CERTS`: the full path
of a PEM file with your company's root certificate. Ask your IT department for
the file. Then set the variable where OpenCode or Pi starts and restart it:

- **Linux and macOS**, in the startup file of your shell (for fish, use
  `set -Ux NODE_EXTRA_CA_CERTS /path/to/company-root.pem` once instead):

  ```sh
  export NODE_EXTRA_CA_CERTS=/path/to/company-root.pem
  ```

- **Windows**, in Command Prompt; then open a new terminal:

  ```bat
  setx NODE_EXTRA_CA_CERTS "C:\path\to\company-root.pem"
  ```

- **OpenCode 2** runs a background service that doesn't see a change in your
  terminal. Set it there, too:

  ```sh
  opencode service set env NODE_EXTRA_CA_CERTS /path/to/company-root.pem
  opencode service restart
  ```

**Pi run by Node.js**, when your computer already trusts the authority:
`NODE_USE_SYSTEM_CA=1` is enough and needs no file. It needs Node.js 24.6 or
newer, or 22.19 or newer in version 22.

The plugin always checks certificates and has no setting to turn that off. The
connection to the vault is local and uses no certificate.

## A provider reports insufficient balance

When Thalamus routing knows that the balance of every key it was offered is used
up, every host shows this, and nothing is sent:

> The balance of this API key is used up. Top it up with deepseek, or choose another model.

A 402 can indicate insufficient balance, a key spending cap or a temporary
in-flight budget limit. Only a confirmed balance failure moves the request
to another account. Only 401 is reported to the vault.

[DeepSeek's error table](https://api-docs.deepseek.com/quick_start/error_codes)
gives 402 one meaning, "Insufficient Balance", without a body field. The
plugin uses that status meaning. For OpenRouter, the plugin requires
`error.metadata.limit_source` to be `openrouter_credits` and excludes
`error.metadata.reason: weight_exceeds_budget`, as described in
[Handling 402 errors](https://openrouter.ai/docs/api-reference/limits#handling-402-errors).
Key caps, in-flight budgets, unknown bodies and other providers' 402s stay
with the user, with credentials removed and no new mark. Check the provider's
balance and spending limits; a new key is not necessarily required.

On OpenCode 1 and Pi, a balance mark lasts five minutes by default. After
expiry, the next request can try the account again. Success clears the expired
mark; another balance 402 renews it. No restart is required after a top-up.
A finite `Retry-After` overrides the default and can delay this retry. A numeric
value that overflows the millisecond deadline uses the default instead.
Concurrent requests can each try an account whose mark has just expired.
Marks and their balance/rate causes survive restarts in the host's local vault
roster. A successful recovery publishes a clear so delayed older evidence cannot
restore that mark; a request to the same account joins that clear before sending.

With a Thalamus runner that supports continuing paid admissions, only a main
request can continue on another key. Routing must have marked the initial
selection as eligible to continue, and the refusal's body must prove that the
key is empty and the attempt was not charged. DeepSeek's exact
`Insufficient Balance` error does. A 402 status alone doesn't, nor does
OpenRouter's credits refusal, which can also mean that this one request costs
more than what is left.
If routing does not choose a replacement that can send now, the request ends
with the first provider refusal, with credentials removed. The plugin does not
ask for a fresh admission. Older runners and standalone requests keep the
existing account retry behavior and return the last provider response when
every attempted account has a confirmed balance 402. If no account is left and the
attempts included both a balance 402 and a 429, the plugin returns
`accounts-rate-limited` with status 429. On OpenCode 1 and Pi, when every eligible
account has an active balance mark, a fresh request instead returns status 402
with `claustrum-auth: insufficient balance` without a provider send. Mixed rate
and balance marks, or old marks with no recorded cause, still return the 429.
OpenCode 2
instead probes the first account on an all-marked fresh request; see
[several accounts](opencode2.md#several-accounts).

## A provider still uses another login

On OpenCode 1, an existing effective key in stored auth, config or the
environment prevents vault activation. The refusal identifies the source and
the action to take. For a stored key:

> claustrum-auth: deepseek uses your own stored key; the vault key is not used until you remove it (opencode auth logout deepseek), then run /claustrum use deepseek again.

Remove the identified key only if you intend to switch owners. Avoid concurrent
OpenCode 1 auth writes: its auth-file rewrite is not an atomic transaction
with another host process.

On Pi, declining the consent prompt reports:

> Your Pi login for deepseek was not removed. Nothing changed.

Run `/claustrum use deepseek` again only if you want the vault to replace that
login. `/claustrum release deepseek` removes the vault placeholder without
restoring a login. Sign in again in Pi unless you have already set a new login.

## Account reordering is refused

> claustrum-auth: order refused; include every route id exactly once, in the desired order.

Copy the full route-id list from `/claustrum accounts`, including inactive
accounts, without omissions or duplicates. If the response is instead
`claustrum-auth: vault mode is off or unreadable; no order was changed.`,
restore vault mode or resolve the enrollment-state read failure before trying
again. See [commands](commands.md#change-account-order).
