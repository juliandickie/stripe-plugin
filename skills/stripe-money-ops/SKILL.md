---
name: stripe-money-ops
description: Irreversible Stripe money operations - refunds, payouts, transfers, Treasury and money management payments and transfers, Terminal reader payments and refunds, Issuing authorization approvals and dispute submissions, subscription cancels, deletes, charges, new subscriptions and Climate orders, and other one-way calls such as payment method detaches, subscription schedule cancels, V2 account closes, billing mode migrations, Identity session cancels and redactions, and billing alert archives. User-invoked only. This skill is intentionally excluded from automatic model invocation because these operations move or hold real money, or cannot be undone, through the API.
disable-model-invocation: true
user-invocable: true
allowed-tools: Bash Read
---

# Stripe Money Operations

These operations cannot be undone through the API. Stripe Support can withdraw a submitted Issuing dispute, but only within 24 hours of submission. The engine classifies these operations destructive and will require an explicit confirmation preview, and in live mode prior `--arm-live` plus a vetting token (see step 3).

## Procedure

1. State exactly what will happen: account, mode, amount, target id, irreversibility.

2. Run without `--confirm` first and show the engine CONFIRMATION REQUIRED preview to the user verbatim. This preview never resolves the secret, live or test, so it never costs a 1Password prompt.

3. Only after explicit user approval in the same turn, re-run with `--confirm`. For live, this is three separate calls inside Claude Code, each its own approval: arm with `--live --arm-live` first (it arms and exits, exit 14), preview with `--live` alone (step 2 above), then execute with `--live --confirm`. The PreToolUse guard issues the vetting token each of these needs automatically, so no separate vetting step is needed here. If a live call is ever refused with exit 15, it carried no vetting token for that exact operation, because no permission gate parsed it as this engine (most likely an unusual shell construct); the fix is to run the plain operation again, not to retry the same unrecognised form. Working directly in a terminal with no guard active, re-running the same command changes nothing; run `stripe-x vet <resource> <action> --live` first, naming the same account, target id and registry as the call it authorises, and adding `--arm-live` to vet the arming step. It needs a real terminal.

4. Never batch. For multiple targets use `--bulk-ids` and relay the scope review; proceed only with `--confirm-bulk` after approval.

## Examples

Refund a charge (test): `stripe-x refunds create --account idd --data charge=ch_123 --confirm`
Cancel a subscription (test): `stripe-x subscriptions cancel --id sub_123 --account idd --confirm`
Refund a charge (live, three calls): `stripe-x refunds create --account idd --live --arm-live` then show the preview with `--live`, then `--live --confirm`.
