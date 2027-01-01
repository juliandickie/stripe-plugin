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

Three classes enforced inside the engine binary: reads run immediately; mutating and destructive operations print a confirmation preview and do not call Stripe without `--confirm`; destructive ones state irreversibility. Test mode is default; live writes need `--live`. `--arm-live` (live-mode arming) is its own call: it arms one account for 5 minutes and exits without executing (exit code 14), so execution always needs a separate, later `--live --confirm` call. Bulk writes over the threshold return a scope review. Multi-account fan-out is read-only.

The engine enforces all of the above, but it cannot defend against a caller that writes its own flags. A `PreToolUse` hook is a required second layer that reads the harness permission mode and denies or escalates stripe-x calls Claude Code would otherwise run unattended (see Security below).

A live write is three commands, and Claude Code asks you before each one: arm, preview, run. The guard hook asks even when your settings allow Bash without a prompt.

```
stripe-x refunds create --account idd --data charge=ch_1 --live --arm-live
stripe-x refunds create --account idd --data charge=ch_1 --live
stripe-x refunds create --account idd --data charge=ch_1 --live --confirm
```

- **An approval covers one exact command, once.** Every argument counts: the account, the target, each `--data` field, `--confirm`, and everything after `cli`. An approved refund of `ch_1` cannot refund `ch_2`, and it cannot run twice.
- **A live write must name its account** with `--account`, so that the question shows it.
- **An approval and an arming both last 5 minutes.** For an approval, that starts when the question appears.
- **Live writes work in default, plan and accept-edits mode only.** In auto, don't-ask and bypass mode the guard refuses them.
- **Write the command on its own.** Quotes, several lines and a closing `2>&1` are fine. With anything else before or after it, such as `cd folder &&` or a pipe, or with a variable, `~` or a long blank stretch in it, there is no approval and the engine refuses (exit code 15). The same goes for a live write in PowerShell.
- **Run nothing else at that moment.** Any other shell command, also one from a subagent, cancels an approval that is waiting. Run the live command again then.

In a terminal there is no guard, so approve each command yourself: run `stripe-x vet` followed by the whole command, and then the command. `vet` needs a real terminal. The plugin settings do not reach a terminal, so add `--accounts-file`.

How it works: the guard writes a vetting token for the command that it read, and the engine looks for a token for the arguments that it received. Neither tells the other anything, so a command that the shell puts together at run time has no token.

Two limits worth stating plainly. The guard writes the token before you answer, because no hook runs after an approval. A token that nothing used is dropped as soon as Claude starts another shell command, a skill or a subagent, so a later command cannot use the approval of one that you refused. A program that is already running could use it before then, and so could a shell command inside a skill that you type by name. And the terminal check in `stripe-x vet` shows that a terminal is there, not that a person is: tools such as `script` and `expect` defeat it.

## Settings

The plugin settings `accounts_file`, `default_account` and `bulk_threshold` reach the engine through a `SessionStart` hook. Start a new session after you change one, or after you install the plugin. `default_account` in the settings comes before `default_account` in the registry. The optional MCP shim does not get these settings.

## What you get

Skills: stripe-setup (user-only), stripe-api, stripe-accounts, stripe-multi-account, stripe-webhooks, stripe-reports, stripe-money-ops (user-only). Agent: stripe-bulk-runner. Optional MCP shim (off by default; set enable_mcp_shim), for test mode only, because the permission guard covers Bash and not MCP tools.

## Pinned versions

stripe-node 23.4.0, Stripe API 2026-12-16.endive, Node 20 or later, Stripe CLI pinned in scripts/stripe-cli-version.txt.

## Testing

`node --test test/*.test.js` runs the full suite with no network and no keys. The plugin never needs live keys to test.

## Security

No secrets in the repo. Two hooks: `SessionStart` installs the npm dependency, provisions the Stripe CLI, and passes the plugin's folder and settings to Bash commands in the variable `STRIPE_X_ENV`; `PreToolUse` runs before every Bash, PowerShell, skill and subagent call. In Bash it asks before every live stripe-x write (see Safety above), and gates all stripe-x calls whenever Claude Code is in a permission mode that would not otherwise prompt - `auto`, `dontAsk`, `bypassPermissions`, or any unrecognised mode. Review before installing.
