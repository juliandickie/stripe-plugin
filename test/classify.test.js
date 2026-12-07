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

test('Treasury (V1) and money management (V2) money movement is destructive, and each path exists in the API map', () => {
  const map = require('../assets/stripe-api-map.json');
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
  for (const p of moneyMovers) {
    assert.ok(map[p], 'not in the API map (renamed or removed upstream?): ' + p);
    assert.equal(classify(map[p].resource.split('.').pop(), map[p].action), 'destructive', p);
  }
});

test('reads, test helpers and quote refreshes in those families stay below destructive', () => {
  assert.equal(classify('outboundPayments', 'list'), 'read');
  assert.equal(classify('payoutIntents', 'retrieve'), 'read');
  assert.equal(classify('payoutIntents', 'refreshFxQuote'), 'mutating');
  assert.equal(classify('outboundPayments', 'post'), 'mutating');
  assert.equal(classify('financialAddresses', 'credit'), 'mutating');
});

// A bump can add operations that move money, and the list above is typed by hand. Every non-read
// operation in these two families must be destructive, or be named here as checked and not money movement.
// `initialize` is an internal SDK helper on every resource, so it is skipped.
test('no unreviewed mutating operation in Treasury (V1) or money management (V2)', () => {
  const map = require('../assets/stripe-api-map.json');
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
  const unreviewed = Object.entries(map)
    .filter(([p, o]) => /^(treasury|v2\.moneyManagement)\./.test(p) && o.action !== 'initialize')
    .filter(([, o]) => classify(o.resource.split('.').pop(), o.action) === 'mutating')
    .map(([p]) => p)
    .filter((p) => !checkedNotMoneyMovement.has(p));
  assert.deepEqual(unreviewed, [], 'add to DESTRUCTIVE if it moves money, otherwise to checkedNotMoneyMovement: ' + unreviewed.join(', '));
});
