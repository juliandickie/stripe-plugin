---
name: stripe-money-ops
description: Irreversible Stripe money operations - refunds, payouts, transfers, Treasury and money management payments and transfers, Terminal reader payments and refunds, Issuing authorization approvals and dispute submissions, subscription cancels, deletes, charges, new subscriptions and Climate orders, and other one-way calls such as payment method detaches, subscription schedule cancels, V2 account closes, billing mode migrations, Identity session cancels and redactions, and billing alert archives. User-invoked only. This skill is intentionally excluded from automatic model invocation because these operations move or hold real money, or cannot be undone, through the API.
disable-model-invocation: true
user-invocable: true
allowed-tools: Read
---

# Stripe Money Operations

These operations cannot be undone through the API. Stripe Support can withdraw a submitted Issuing dispute, but only within 24 hours of submission. The engine classifies these operations destructive and will require an explicit confirmation preview, and in live mode prior `--arm-live` plus a vetting token (see step 3).

## Procedure

1. State exactly what will happen: account, mode, amount, target id, irreversibility.

2. Run without `--confirm` first and show the engine CONFIRMATION REQUIRED preview to the user verbatim. This preview never resolves the secret, live or test, so it never costs a 1Password prompt.

3. Only after explicit user approval in the same turn, re-run with `--confirm`. A live operation is three separate calls, and Claude Code asks the user before each one: arm with `--live --arm-live` (it arms the account for 5 minutes and exits, exit 14), preview with `--live` alone (step 2 above), then execute with `--live --confirm`.

   - Write the whole command each time, on its own, with `--account` and with nothing before or after it. No `cd`, no pipe, no variable, no `~`. Quotes are fine. An approval covers one exact command, once. Run no other command at the same time, also not in a subagent, because that cancels the approval.

   - Exit 15 means that no approval matched this exact command. Run it again as one plain command. If a plain command is refused twice, ask the user to start a new session.

   - Exit 12 means that the 5 minutes are over. Arm again.

   - In auto, don't-ask and bypass mode, live calls are refused. Ask the user to switch to default mode.

   - In a terminal without Claude Code, the user runs `stripe-x vet` followed by the whole command first, for each of the three.

4. Never batch. For multiple targets use `--bulk-ids` and relay the scope review; proceed only with `--confirm-bulk` after approval.

## Examples

Refund a charge (test): `stripe-x refunds create --account idd --data charge=ch_123 --confirm`
Cancel a subscription (test): `stripe-x subscriptions cancel --id sub_123 --account idd --confirm`
Refund a charge (live, three calls): `stripe-x refunds create --account idd --data charge=ch_123 --live --arm-live`, then the same with `--live` for the preview, then the same with `--live --confirm`.
