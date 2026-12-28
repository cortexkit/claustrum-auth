# The /claustrum menu

Run `/claustrum` inside OpenCode or Pi for the text menu. It shows:

- Whether vault mode is on and whether the vault can be reached.
- How credential discovery is watching for changes, and whether retained
  credentials are active for use during a vault outage.
- Provider ownership and accounts in routing order.
- The latest request placement or origin refusal.
- Refused vault rows with their classification codes.
- On Pi, models hidden by the owned provider form.

There are no local account-writing actions, quota display or interactive
terminal user interface. Use the vault to manage credentials; use this menu to
inspect routing and host ownership.

On OpenCode 2 and Pi, a command still waiting for the vault after about a
second says that it is checking the vault. After about 20 seconds it stops,
changes nothing and asks you to run it again; the vault is still being read in
the background, so the next try is usually quick.

`Watch` is the discovery state, not vault reachability: `watching` means a
watch is open, `polling` means no watch is open yet, and `fallback` means a
watch is unavailable and discovery is polling instead. The `Outage receipts`
field is `active` when at least one usable, previously authorized credential
retained in memory is marked for use during a vault outage; `none` means none
is active. It is a host-wide summary, not an account count.

## Focused views

| Command | View |
| --- | --- |
| `/claustrum status` | Vault and provider status |
| `/claustrum accounts` | Accounts in routing order, including route ids |
| `/claustrum refusals` | Refused vault rows and the count left to other plugins |

If the plugin still has accounts from an earlier list, the accounts heading
marks them as saved.

## Change account order

```text
/claustrum reorder <provider> <route-id> ...
```

Copy every route id for that provider from the accounts view exactly once,
including inactive accounts, in the desired order. This changes the vault
roster's routing preference, not the credentials. Do not substitute account
labels or credential ids for route ids.

Requests move to the next account on 401, 429 or a confirmed empty-balance
402 from DeepSeek or OpenRouter. A balance 402 marks the account unavailable
for five minutes unless the provider sends `Retry-After`. After the mark
expires, a request can try that account again without a restart. Key spending
caps, in-flight budgets and other unconfirmed 402s do not move the request to
another account. Only 401 is reported to the vault.
When Thalamus supports continuing paid admissions, [a balance retry requires
proof and a replacement chosen by routing](troubleshooting.md#a-provider-reports-insufficient-balance).

Balance and rate-limit marks are saved in the host's local vault roster and
shared by processes using that same roster. They survive plugin reloads and
restarts; they are not credential-failure reports to the vault. Different host
generations or provider catalogs can have separate roster files and therefore
separate marks.

## Activate or release a provider

On OpenCode 1 and Pi:

```text
/claustrum use <provider>
/claustrum release <provider>
```

Use the host's provider id from the [provider list](../README.md#supported-providers).
Pi asks for consent before replacing an existing Pi login with the vault
placeholder. Release removes only the placeholder and restores no login. Sign
in again in Pi unless you have already added a new login, which release leaves
untouched.

On OpenCode 1, do not run login or logout concurrently with `use` or `release`:
the host rewrites the whole auth file, so a login during that write can be
lost. Ownership checks are not an atomic transaction across host processes.

On OpenCode 2, activate through its auth command instead:

```sh
opencode auth login <provider> --method claustrum-auth
```

See [setup and activation](setup.md) for enrollment and grants, and
[troubleshooting](troubleshooting.md) for refusal messages.
