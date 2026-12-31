'use strict';

// Read actions: never gated.
// Frozen array — genuinely immutable. Module-private Set for O(1) lookup.
const READ_ACTIONS = Object.freeze(['list', 'retrieve', 'search', 'listLineItems', 'listPaymentMethods', 'retrievePaymentMethod', 'listComputedUpfrontLineItems']);
const _read = new Set(READ_ACTIONS);

// Money-moving or otherwise irreversible operations that are POSTs and would
// otherwise read as plain mutating. Keyed by "<resourceSegment>.<action>"
// where resourceSegment is the last namespace element used in dispatch.
// Frozen array — genuinely immutable. Module-private Set for O(1) lookup.
const DESTRUCTIVE = Object.freeze([
  'refunds.create', 'refunds.cancel',
  'payouts.create', 'payouts.cancel', 'payouts.reverse',
  'transfers.create', 'transfers.createReversal',
  'subscriptions.cancel', 'subscriptions.resume',
  'subscriptionItems.del',
  'paymentIntents.cancel',
  'invoices.del', 'invoices.voidInvoice', 'invoices.markUncollectible',
  'disputes.close',
  // 'sources.detach' is a legacy placeholder; the live detach path is
  // customers.deleteSource, already destructive via the delete-prefix rule.
  'sources.detach',
  'accounts.del', 'accounts.reject',
  'applicationFees.createRefund',
  'creditNotes.create', 'creditNotes.voidCreditNote',
  'topups.cancel',
  'reviews.approve',
  'cards.create',
  'readers.cancelAction',
  // Execute or capture a payment, or move funds: cannot be undone.
  'paymentIntents.capture', 'paymentIntents.confirm',
  'charges.capture',
  'invoices.pay',
  'topups.create',
  // Money moved in or out through Treasury (V1) and money management (V2).
  // Keys use the last path segment, so an entry covers every resource with that segment
  // (outboundPayments and inboundTransfers exist in both V1 and V2, the rest in one).
  'outboundPayments.create', 'outboundPayments.cancel',
  'outboundTransfers.create', 'outboundTransfers.cancel',
  'inboundTransfers.create', 'inboundTransfers.cancel',
  'creditReversals.create', 'debitReversals.create',
  'payoutIntents.create', 'payoutIntents.confirm', 'payoutIntents.cancel',
  // confirmation_method defaults to automatic, so a pending payout needs no confirm, and update can still change its destination and date.
  'payoutIntents.update',
  // Cannot be undone, and forwarding_settings can sweep the remaining balance to another bank account.
  'financialAccounts.close',
  // Terminal reader payment and refund steps.
  'readers.refundPayment', 'readers.processPaymentIntent', 'readers.confirmPaymentIntent',
  // Push software to live card readers. The map has a pause but no call that takes a rollout back.
  'deployPlans.activate', 'deployPlans.advance',
  // Issuing: approving an authorization holds funds. A submitted dispute cannot be withdrawn through the API
  // (Stripe Support can, within 24 hours of submission), and on a Treasury account Stripe creates a
  // DebitReversal after submission.
  'authorizations.approve', 'disputes.submit',
  // Takes money in the call. A Climate order is paid from the Stripe balance at once. subscriptions.create tries
  // the first payment by default, so it charges only when one is due, and the key cannot tell that from a trial.
  'charges.create', 'subscriptions.create', 'orders.create',
  // Cannot be undone. Stripe says so for paymentMethods.detach, the two verificationSessions steps, alerts.archive
  // and subscriptions.migrate. subscriptionSchedules.cancel cancels the subscription, like subscriptions.cancel.
  // accounts.close ends all use of a V2 account, and the docs state no undo and the map has no reopen call.
  'paymentMethods.detach', 'subscriptionSchedules.cancel', 'accounts.close',
  'verificationSessions.cancel', 'verificationSessions.redact', 'alerts.archive', 'subscriptions.migrate',
  // Listed on judgement. orders.cancel loses the fees. creditGrants.voidGrant has no un-void call in the map, but
  // the docs do not say it is final. incrementAuthorization raises a hold, like confirm and authorizations.approve.
  'orders.cancel', 'creditGrants.voidGrant', 'paymentIntents.incrementAuthorization',
]);
const _dest = new Set(DESTRUCTIVE);

function classify(resourceSegment, action) {
  if (_read.has(action) || action.startsWith('list') || action.startsWith('retrieve')) {
    return 'read';
  }
  if (action === 'del' || action === 'delete' || action.startsWith('delete')) {
    return 'destructive';
  }
  if (_dest.has(resourceSegment + '.' + action)) {
    return 'destructive';
  }
  // create, update, and any unknown action: safe minimum is mutating.
  return 'mutating';
}

module.exports = {classify, DESTRUCTIVE, READ_ACTIONS};
