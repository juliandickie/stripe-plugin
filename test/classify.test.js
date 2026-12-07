const {test} = require('node:test');
const assert = require('node:assert/strict');
const {classify, DESTRUCTIVE, READ_ACTIONS} = require('../src/classify');

test('reads are read class', () => {
  assert.equal(classify('customers', 'list'), 'read');
  assert.equal(classify('customers', 'retrieve'), 'read');
  assert.equal(classify('charges', 'search'), 'read');
  assert.equal(classify('balance', 'retrieve'), 'read');
});

test('plain create and update are mutating', () => {
  assert.equal(classify('customers', 'create'), 'mutating');
  assert.equal(classify('products', 'update'), 'mutating');
});

test('del and money-movers are destructive', () => {
  assert.equal(classify('customers', 'del'), 'destructive');
  assert.equal(classify('refunds', 'create'), 'destructive');
  assert.equal(classify('payouts', 'create'), 'destructive');
  assert.equal(classify('payouts', 'cancel'), 'destructive');
  assert.equal(classify('transfers', 'create'), 'destructive');
  assert.equal(classify('subscriptions', 'cancel'), 'destructive');
  assert.equal(classify('paymentIntents', 'cancel'), 'destructive');
  assert.equal(classify('disputes', 'close'), 'destructive');
  assert.equal(classify('sources', 'detach'), 'destructive');
  assert.equal(classify('accounts', 'del'), 'destructive');
});

test('unknown action defaults to mutating (safe minimum)', () => {
  assert.equal(classify('widgets', 'frobnicate'), 'mutating');
});

test('DESTRUCTIVE override list is frozen and contains money movers', () => {
  assert.ok(Object.isFrozen(DESTRUCTIVE));
  assert.throws(() => { 'use strict'; DESTRUCTIVE.push('x.y'); });
  assert.ok(DESTRUCTIVE.includes('refunds.create'));
  assert.ok(DESTRUCTIVE.includes('transfers.createReversal'));
});

test('READ_ACTIONS is frozen and genuinely immutable', () => {
  assert.ok(Object.isFrozen(READ_ACTIONS));
  assert.throws(() => { 'use strict'; READ_ACTIONS.push('x'); });
});

test('payment-execution ops are destructive (capture/confirm/pay settle real money irreversibly)', () => {
  assert.equal(classify('paymentIntents', 'capture'), 'destructive');
  assert.equal(classify('paymentIntents', 'confirm'), 'destructive');
  assert.equal(classify('charges', 'capture'), 'destructive');
  assert.equal(classify('invoices', 'pay'), 'destructive');
  assert.equal(classify('topups', 'create'), 'destructive');
});

// Classify by full API map path, and fail if the path was renamed or removed upstream.
const pathClass = (p) => {
  const o = require('../assets/stripe-api-map.json')[p];
  assert.ok(o, 'not in the API map (renamed or removed upstream?): ' + p);
  return classify(o.resource.split('.').pop(), o.action);
};

// A bump can add operations that move money, and DESTRUCTIVE is typed by hand. Every non-read
// operation in a family must be destructive, or be named in `checked` as reviewed and not money movement.
// `initialize` is an internal SDK helper on every resource, so it is skipped.
// `testHelpers.*` and `v2.testHelpers.*` paths are outside the sweeps on purpose (test mode only).
// `v2.moneyManagement.testHelpers.*` is inside the money management sweep.
// Not covered: a POST named list* or retrieve*, which classify() reads as a read. The map's httpMethod
// is derived from the action name, so it cannot catch that.
const assertNoUnreviewedMutating = (family, checked) => {
  const map = require('../assets/stripe-api-map.json');
  const unreviewed = Object.keys(map)
    .filter((p) => family.test(p) && map[p].action !== 'initialize' && pathClass(p) === 'mutating')
    .filter((p) => !checked.has(p));
  assert.deepEqual(unreviewed, [], 'add to DESTRUCTIVE if it moves money, otherwise name it as checked: ' + unreviewed.join(', '));
  const stale = [...checked].filter((p) => pathClass(p) !== 'mutating');
  assert.deepEqual(stale, [], 'named as checked but no longer mutating, so remove it from the checked set: ' + stale.join(', '));
};

test('Treasury (V1) and money management (V2) money movement is destructive, and each path exists in the API map', () => {
  const moneyMovers = [
    'treasury.outboundPayments.create', 'treasury.outboundPayments.cancel',
    'treasury.outboundTransfers.create', 'treasury.outboundTransfers.cancel',
    'treasury.inboundTransfers.create', 'treasury.inboundTransfers.cancel',
    'treasury.creditReversals.create', 'treasury.debitReversals.create',
    'treasury.financialAccounts.close', // cannot be undone, and forwarding_settings can sweep the balance out
    'v2.moneyManagement.outboundPayments.create', 'v2.moneyManagement.outboundPayments.cancel',
    'v2.moneyManagement.payoutIntents.create', 'v2.moneyManagement.payoutIntents.confirm',
    'v2.moneyManagement.payoutIntents.cancel',
    'v2.moneyManagement.payoutIntents.update', // pending payouts need no confirm, and update can change where and when they go
    'v2.moneyManagement.inboundTransfers.create',
  ];
  for (const p of moneyMovers) assert.equal(pathClass(p), 'destructive', p);
});

test('reads, test helpers and quote refreshes in those families stay below destructive', () => {
  assert.equal(classify('outboundPayments', 'list'), 'read');
  assert.equal(classify('payoutIntents', 'retrieve'), 'read');
  assert.equal(classify('payoutIntents', 'refreshFxQuote'), 'mutating');
  assert.equal(classify('outboundPayments', 'post'), 'mutating');
  assert.equal(classify('financialAddresses', 'credit'), 'mutating');
});

test('no unreviewed mutating operation in Treasury (V1) or money management (V2)', () => {
  const checkedNotMoneyMovement = new Set([
    'treasury.financialAccounts.create',
    // forwarding_settings on update should only stage a sweep destination, with the money moving at close, which
    // is destructive. The SDK type docs say so, and this is not confirmed against Stripe.
    'treasury.financialAccounts.update',
    'treasury.financialAccounts.updateFeatures',
    'v2.moneyManagement.financialAccounts.update', 'v2.moneyManagement.financialAddresses.create',
    // Registers a payout destination, and the payout that uses it is still a destructive call. The update docs
    // limit an existing payout method to card expiry changes. The create docs are silent on that limit. SDK type
    // docs only, not confirmed against Stripe. Move create and update to DESTRUCTIVE if Stripe allows more.
    'v2.moneyManagement.outboundSetupIntents.create', 'v2.moneyManagement.outboundSetupIntents.update',
    'v2.moneyManagement.outboundSetupIntents.cancel',
    'v2.moneyManagement.payoutIntents.refreshFxQuote',
    'v2.moneyManagement.payoutIntents.refreshRecipientVerification',
    'v2.moneyManagement.payoutMethods.archive', 'v2.moneyManagement.payoutMethods.unarchive',
    'v2.moneyManagement.recipientVerifications.create',
    // Acknowledges a verification result, including a no_match. It moves no money: the payout that uses it is
    // still a destructive create, update or confirm.
    'v2.moneyManagement.recipientVerifications.acknowledge',
    'v2.moneyManagement.transactions.update', 'v2.moneyManagement.transactions.refreshRegulatoryReceipt',
    'v2.moneyManagement.testHelpers.financialAddresses.credit', // test mode only
  ]);
  assertNoUnreviewedMutating(/^(treasury|v2\.moneyManagement)\./, checkedNotMoneyMovement);
});

test('Terminal reader payment and refund steps, Issuing authorization approve and dispute submit are destructive', () => {
  for (const p of [
    'terminal.readers.refundPayment', 'terminal.readers.processPaymentIntent',
    'terminal.readers.confirmPaymentIntent', 'issuing.authorizations.approve', 'issuing.disputes.submit',
  ]) assert.equal(pathClass(p), 'destructive', p);
});

test('test helpers in Terminal and Issuing stay mutating', () => {
  for (const p of [
    'testHelpers.terminal.readers.presentPaymentMethod', 'testHelpers.issuing.authorizations.capture',
  ]) assert.equal(pathClass(p), 'mutating', p);
});

test('no unreviewed mutating operation in Terminal or Issuing', () => {
  assertNoUnreviewedMutating(/^(terminal|issuing)\./, new Set([
    'terminal.configurations.create', 'terminal.configurations.update',
    'terminal.connectionTokens.create', 'terminal.locations.create', 'terminal.locations.update',
    'terminal.onboardingLinks.create', 'terminal.readers.create', 'terminal.readers.update',
    'terminal.readers.collectInputs',
    'terminal.readers.collectPaymentMethod', // reads the card and stops before confirmation, the charge is confirmPaymentIntent
    'terminal.readers.processSetupIntent', 'terminal.readers.setReaderDisplay',
    'issuing.authorizations.update',
    'issuing.authorizations.decline', // deprecated like approve, but it blocks a spend rather than moving money
    // No money moves in these two, so they stay mutating: listing `cards.update` would flag every metadata
    // edit as IRREVERSIBLE. A plain update that moves or redirects money still goes on DESTRUCTIVE, as
    // `payoutIntents.update` does.
    'issuing.cards.update', // can cancel a card for good, no money moves
    'issuing.tokens.update', // can set the status to deleted, no money moves
    'issuing.cardholders.create', 'issuing.cardholders.update',
    'issuing.disputes.create', // makes an unsubmitted dispute, the Treasury DebitReversal comes at submit
    'issuing.disputes.update',
    'issuing.personalizationDesigns.create', 'issuing.personalizationDesigns.update',
    'issuing.transactions.update',
  ]));
});

// Operations outside the family sweeps that take money or cannot be undone. Each full path names the one
// operation its key was checked against. Removing a key from DESTRUCTIVE fails the first test below.
const moneyOrOneWay = [
  'charges.create', 'subscriptions.create', 'climate.orders.create',
  'paymentMethods.detach', 'subscriptionSchedules.cancel', 'v2.core.accounts.close',
  'identity.verificationSessions.cancel', 'identity.verificationSessions.redact', 'billing.alerts.archive',
  'subscriptions.migrate',
  // Judgement calls, see the comment in src/classify.js.
  'climate.orders.cancel', 'billing.creditGrants.voidGrant', 'paymentIntents.incrementAuthorization',
];

test('operations that take money or cannot be undone, outside the family sweeps, are destructive', () => {
  for (const p of moneyOrOneWay) assert.equal(pathClass(p), 'destructive', p);
});

test('each of those keys matches exactly one operation in the API map', () => {
  // A key is the last path segment plus the action, so a second resource with the same pair would be caught
  // by the entry too. A bump that adds one fails here, so a person decides whether it belongs on the list.
  // If it does, add its full path to moneyOrOneWay. If it does not, the key cannot stay on the list.
  const map = require('../assets/stripe-api-map.json');
  const keyOf = (p) => map[p].resource.split('.').pop() + '.' + map[p].action;
  for (const p of moneyOrOneWay) {
    const hits = Object.keys(map).filter((q) => map[q].action !== 'initialize' && keyOf(q) === keyOf(p));
    const unlisted = hits.filter((q) => !moneyOrOneWay.includes(q));
    assert.deepEqual(unlisted, [], 'the key ' + keyOf(p) + ' also reaches an operation nobody has reviewed: ' + unlisted.join(', '));
  }
});
