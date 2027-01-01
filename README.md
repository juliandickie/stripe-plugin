# stripe

Full programmatic access to every Stripe API endpoint the pinned stripe-node SDK exposes, across many accounts, for Claude Code. Replaces the single-account Stripe MCP connector with a multi-account engine (standalone keys and Stripe Connect), a binary-enforced safety tier with live-mode arming, and the bundled official Stripe CLI for webhooks.

## Install

```
/plugin marketplace add juliandickie/stripe-plugin
/plugin install stripe@stripe-plugin
```

Then run `/stripe:stripe-setup` to create the accounts registry and provision the Stripe CLI.

## Accounts

Accounts live in a JSON registry (default `${CLAUDE_PLUGIN_DATA}/stripe-x/accounts.json`, `chmod 600`, gitignored). Each entry is `standalone` (its own test and live keys) or `connect` (a platform profile plus a connected account id). Keys are references, never plaintext: test keys may use `env:VAR_NAME` indirection; live keys must be a 1Password reference (`op://Vault/Item/field`).

## Credentials

Secret-bearing fields hold a reference, never a value. `op://Vault/Item/field` resolves through the 1Password CLI and is accepted for both `test_secret_key` and `live_secret_key`; `env:NAME` reads a process environment variable and is accepted for `test_secret_key` only. Anything else, including a raw `sk_live_...` or `sk_test_...` key, is refused at registry load. A Connect account carries no keys of its own; both fields, plus `op_account`, are read from the `platform` account it names.

1Password resolution needs the `op` CLI installed and the app unlocked. When more than one 1Password account is signed in, set `op_account` on the registry entry to the sign-in address `op` should use, or `op read` fails with "multiple accounts found". `/stripe:stripe-setup` walks through this and scaffolds a starter registry.

## Safety

Three classes enforced inside the engine binary: reads run immediately; mutating and destructive operations print a confirmation preview and do not call Stripe without `--confirm`; destructive ones state irreversibility. Test mode is default; live writes need `--live`. `--arm-live` (live-mode arming) is its own call: it arms the session for one account and exits without executing (exit code 14), so execution always needs a separate, later `--live --confirm` call. Bulk writes over the threshold return a scope review. Multi-account fan-out is read-only.

The engine enforces all of the above, but it cannot defend against a caller that writes its own flags. A `PreToolUse` hook is a required second layer that reads the harness permission mode and denies or escalates stripe-x calls Claude Code would otherwise run unattended (see Security below).

Live mutating and destructive operations, live arming, and live calls through the `stripe-x cli` bridge all require a vetting token, proof that a permission gate saw that specific call, on top of arming. Inside Claude Code the `PreToolUse` guard issues one automatically, so this needs no separate step. Working directly in a terminal, run `stripe-x vet <resource> <action> --live` first, naming the same account, target id and registry as the call it authorises; it requires a real terminal (a TTY) and refuses otherwise. A live call carrying no token for that operation is refused, exit code 15.

The token is bound to the call, not to the session. It is filed under a canonical key covering the account, resource, action, live flag, arm flag, target id and registry path, which the guard and the engine compute independently, so a token for `customers list` cannot authorise `refunds create --live`, an arming token cannot authorise the execution it armed for, and a token approved for one customer id cannot delete another. An invocation assembled at runtime that no text classifier can recognise produces no token at all, and is therefore refused rather than allowed.

Three limits worth stating plainly. In a `stripe-x cli` call the token covers the subcommand only, so a token for `cli delete /v1/customers/cus_1` also covers `cli delete /v1/customers/cus_2`, and a live `cli` call with a flag the guard does not know, such as `-d`, never gets one. The target is bound through `--id` and `--bulk-ids` but not through `--data`, so for an operation whose target lives in `--data` (`refunds create --data charge=ch_1`) a warm token still authorises the same operation against a different charge until it expires. The TTY requirement on `stripe-x vet` is a presence heuristic, not proof of a human, and tools such as `script` and `expect` defeat it.

## Known fault

Live writes are always refused, inside Claude Code (exit 12 or 15) and in a plain terminal. Two causes add up:

- The guard hook stores its vetting token in the plugin's data folder, and commands run through the Bash tool are not told where that folder is.
- The hook and the engine share a token only when `CLAUDE_SESSION_ID` is set. Claude Code sets `CLAUDE_CODE_SESSION_ID` instead, and a plain terminal sets neither, so a token never outlives the command that made it. That includes `stripe-x vet`.

Reads, and writes in test mode, work when you name the registry and the account:

- The `accounts_file` and `bulk_threshold` settings do not reach the engine, so pass `--accounts-file`. Without it the engine looks in `~/.claude/stripe-x/accounts.json`.
- Nothing reads the `default_account` setting. Pass `--account`, or set `default_account` in the registry.
- `stripe-x cli` looks for the Stripe CLI in `~/.claude/plugins/data/stripe`, and the SessionStart hook installs it in the plugin's own data folder. Run `scripts/install-stripe-cli.sh` through the Bash tool to put it where the engine looks.

## What you get

Skills: stripe-setup (user-only), stripe-api, stripe-accounts, stripe-multi-account, stripe-webhooks, stripe-reports, stripe-money-ops (user-only). Agent: stripe-bulk-runner. Optional MCP shim (off by default; set enable_mcp_shim), for test mode only, because the permission guard covers Bash and not MCP tools.

## Pinned versions

stripe-node 23.4.0, Stripe API 2026-12-16.endive, Node 20 or later, Stripe CLI pinned in scripts/stripe-cli-version.txt.

## Testing

`node --test test/*.test.js` runs the full suite with no network and no keys. The plugin never needs live keys to test.

## Security

No secrets in the repo. Two hooks: `SessionStart` installs the npm dependency and provisions the Stripe CLI; `PreToolUse` gates stripe-x Bash calls (see Safety above) whenever Claude Code is in a permission mode that would not otherwise prompt - `auto`, `dontAsk`, `bypassPermissions`, or any unrecognised mode. Review before installing.
