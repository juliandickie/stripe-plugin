const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {run, EXIT} = require('../src/cli');
const {arm} = require('../src/arming');
const {issue, canonicalKey} = require('../src/vetting');

function setup(accounts) {
  const dir = path.join(os.tmpdir(), 'cli-' + Math.random().toString(16).slice(2));
  fs.mkdirSync(dir, {recursive: true});
  const regPath = path.join(dir, 'accounts.json');
  fs.writeFileSync(regPath, JSON.stringify(accounts));
  return {dir: dir, regPath: regPath};
}

const ACCOUNTS = {
  default_account: 'idd',
  accounts: {
    idd: {type: 'standalone', test_secret_key: 'env:IDD_TEST', live_secret_key: 'op://V/IDD/live'},
    acme: {type: 'connect', platform: 'idd', connected_account: 'acct_ACME'}
  }
};

function fakeFactory(record, opts) {
  const failIds = (opts && opts.failIds) || [];
  return (cfg) => ({
    customers: {
      // Real stripe-node arity: list(params, opts) -> .length 2.
      list: (p, o) => { record.push({apiKey: cfg.apiKey, stripeAccount: cfg.stripeAccount, op: 'list', p: p}); return {autoPagingToArray: async () => [{id: 'cus_1'}]}; },
      create: async (p) => { record.push({apiKey: cfg.apiKey, stripeAccount: cfg.stripeAccount, op: 'create', p: p}); return {id: 'cus_new'}; },
      // Instance ops keep the real (id, params, opts) arity so the dispatch
      // arity guard behaves exactly as against the live SDK.
      del: async (id, p, o) => {
        record.push({apiKey: cfg.apiKey, stripeAccount: cfg.stripeAccount, op: 'del', id: id});
        if (failIds.indexOf(id) >= 0) { const e = new Error('boom for ' + id); e.code = 'resource_missing'; throw e; }
        return {id: id, deleted: true};
      },
      update: async (id, p, o) => {
        record.push({apiKey: cfg.apiKey, stripeAccount: cfg.stripeAccount, op: 'update', id: id, p: p});
        return {id: id};
      }
    },
    paymentIntents: {
      cancel: async (id, p, o) => { record.push({apiKey: cfg.apiKey, op: 'paymentIntents.cancel', id: id}); return {id: id, status: 'canceled'}; }
    },
    balance: {
      retrieve: async (p, o) => { record.push({apiKey: cfg.apiKey, op: 'balance.retrieve'}); return {object: 'balance'}; }
    }
  });
}

// Returns the same string the old literal fixture used, so existing
// assertions on rec[0].apiKey keep their expected values.
const OP = () => ({status: 0, stdout: 'sk_live_idd', stderr: ''});

test('read runs immediately and returns data', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const r = await run(['customers', 'list', '--account', 'idd', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, stripeFactory: fakeFactory(rec)});
  assert.equal(r.exitCode, 0);
  assert.equal(rec[0].apiKey, 'sk_test_idd');
});

test('mutating without --confirm prints preview and exits 10, no SDK call', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const r = await run(['customers', 'create', '--account', 'idd', '--data', 'email=a@b.co', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, stripeFactory: fakeFactory(rec)});
  assert.equal(r.exitCode, 10);
  assert.match(r.stdout, /CONFIRMATION REQUIRED/);
  assert.match(r.stdout, /class: mutating/);
  assert.equal(rec.length, 0);
});

test('mutating with --confirm executes', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const r = await run(['customers', 'create', '--account', 'idd', '--data', 'email=a@b.co', '--confirm', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, stripeFactory: fakeFactory(rec)});
  assert.equal(r.exitCode, 0);
  assert.equal(rec[0].p.email, 'a@b.co');
});

test('live write without --arm-live is refused (exit 12)', async () => {
  const s = setup(ACCOUNTS);
  const r = await run(['customers', 'create', '--account', 'idd', '--data', 'email=a@b.co', '--confirm', '--live', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, stripeFactory: fakeFactory([]), opRunner: OP});
  assert.equal(r.exitCode, 12);
  assert.match(r.stdout, /live mode not armed/i);
});

test('fan-out write is refused (exit 13)', async () => {
  const s = setup(ACCOUNTS);
  const r = await run(['customers', 'create', '--account', 'all', '--data', 'email=a@b.co', '--confirm', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, stripeFactory: fakeFactory([])});
  assert.equal(r.exitCode, 13);
  assert.match(r.stdout, /fan-out refuses/i);
});

test('fan-out read tags results per account', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const r = await run(['customers', 'list', '--account', 'all', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, stripeFactory: fakeFactory(rec)});
  assert.equal(r.exitCode, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.results.length, 2);
  assert.deepEqual(out.results.map((x) => x.account).sort(), ['acme', 'idd']);
});

test('fan-out read in live mode resolves each key through op', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const r = await run(['customers', 'list', '--account', 'all', '--live', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir}, stripeFactory: fakeFactory(rec), opRunner: OP});
  assert.equal(r.exitCode, 0);
  assert.deepEqual(rec.map((x) => x.apiKey), ['sk_live_idd', 'sk_live_idd']);
});

test('bulk write over threshold without --confirm-bulk returns scope review (exit 11)', async () => {
  const s = setup(ACCOUNTS);
  const ids = Array.from({length: 12}, (_, i) => 'cus_' + i).join(',');
  const r = await run(['customers', 'del', '--account', 'idd', '--bulk-ids', ids, '--confirm', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, CLAUDE_PLUGIN_OPTION_BULK_THRESHOLD: '10', IDD_TEST: 'sk_test_idd'}, stripeFactory: fakeFactory([])});
  assert.equal(r.exitCode, 11);
  const out = JSON.parse(r.stdout);
  assert.equal(out.kind, 'scope_review_required');
  assert.equal(out.count, 12);
});

test('buildParams does not pollute Object.prototype via --data', async () => {
  const s = setup(ACCOUNTS);
  const r = await run(['customers', 'create', '--account', 'idd', '--data', '__proto__[polluted]=yes', '--data', 'constructor[bad]=x', '--data', 'email=a@b.co', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, stripeFactory: fakeFactory([])});
  assert.equal(({}).polluted, undefined);
  assert.equal(({}).bad, undefined);
  // still a normal (mutating) op: preview, exit 10
  assert.equal(r.exitCode, 10);
});

// A live command needs a vetting token for exactly that command. In Claude Code the
// PreToolUse guard writes it when it asks the user; from a terminal a human does it.
// This is one approval, and then the command that it approves.
async function approved(args, ctx) {
  const vetted = await run(['vet'].concat(args), {env: ctx.env, isTTY: true});
  assert.equal(vetted.exitCode, 0, vetted.stdout);
  return run(args, ctx);
}

function live(s, name, rec) {
  return {env: {CLAUDE_PLUGIN_DATA: s.dir, CLAUDE_CODE_SESSION_ID: name, IDD_TEST: 'sk_test_idd'},
    stripeFactory: fakeFactory(rec || []), opRunner: OP};
}

const DEL = (s, id) => ['customers', 'del', '--id', id, '--account', 'idd', '--live', '--accounts-file', s.regPath];
const REFUND = (s, charge) => ['refunds', 'create', '--account', 'idd', '--data', 'charge=' + charge, '--live', '--accounts-file', s.regPath];

test('--arm-live arms and exits without executing (exit 14)', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const r = await approved(['customers', 'create', '--account', 'idd', '--data', 'email=a@b.co',
    '--live', '--arm-live', '--accounts-file', s.regPath], live(s, 'sess-arm', rec));
  assert.equal(r.exitCode, 14);
  assert.match(r.stdout, /ARMED.*300 seconds/);
  assert.equal(rec.length, 0);
});

test('REGRESSION: --live --arm-live --confirm must NOT execute in one call', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const r = await approved(REFUND(s, 'ch_1').concat('--arm-live', '--confirm'), live(s, 'sess-oneshot', rec));
  assert.equal(r.exitCode, 14);
  assert.equal(rec.length, 0, 'the one-shot live path must be closed');
});

test('REGRESSION: an unvetted --arm-live cannot arm, so an obfuscated arm gets nowhere', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const ctx = live(s, 'sess-armunvetted', rec);
  const armed = await run(REFUND(s, 'ch_1').concat('--arm-live'), ctx);
  assert.equal(armed.exitCode, 15);
  assert.match(armed.stdout, /no vetting token/i);
  // And because arming failed, the execution behind it is refused for want of
  // arming rather than sailing through on some other warm token.
  const r = await run(REFUND(s, 'ch_1').concat('--confirm'), ctx);
  assert.equal(r.exitCode, 12);
  assert.equal(rec.length, 0);
});

test('an approval covers one exact command: any other account, target, field or step is refused', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const ctx = live(s, 'sess-exact', rec);
  assert.equal((await approved(DEL(s, 'cus_1').concat('--arm-live'), ctx)).exitCode, 14);
  const execute = DEL(s, 'cus_1').concat('--confirm');
  await run(['vet'].concat(execute), {env: ctx.env, isTTY: true});
  for (const other of [
    DEL(s, 'cus_999').concat('--confirm'),
    REFUND(s, 'ch_1').concat('--confirm'),
    execute.concat('--data', 'x=1'),
    execute.concat('--idempotency-key', 'k'),
    DEL(s, 'cus_1'),
  ]) {
    assert.equal((await run(other, ctx)).exitCode, 15, other.join(' '));
  }
  assert.equal(rec.length, 0);
  // None of those used up the approval, and it works once.
  assert.equal((await run(execute, ctx)).exitCode, 0);
  assert.equal((await run(execute, ctx)).exitCode, 15, 'one approval runs once');
  assert.equal(rec.length, 1);
  assert.equal(rec[0].apiKey, 'sk_live_idd');
});

test('a refund approval names its charge, which is in --data', async () => {
  const s = setup(ACCOUNTS);
  const ctx = live(s, 'sess-charge');
  const refunded = [];
  ctx.stripeFactory = () => ({refunds: {create: async (p, o) => { refunded.push(p); return {id: 're_1'}; }}});
  await approved(REFUND(s, 'ch_1').concat('--arm-live'), ctx);
  await run(['vet'].concat(REFUND(s, 'ch_1'), '--confirm'), {env: ctx.env, isTTY: true});
  assert.equal((await run(REFUND(s, 'ch_2').concat('--confirm'), ctx)).exitCode, 15);
  assert.equal((await run(REFUND(s, 'ch_1').concat('--confirm'), ctx)).exitCode, 0);
  assert.deepEqual(refunded, [{charge: 'ch_1'}]);
});

test('a live write needs --account, whatever the default is, and a live read does not', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const ctx = live(s, 'sess-noaccount', rec);
  arm('idd', ctx.env);
  for (const args of [['customers', 'del', '--id', 'cus_1', '--live', '--confirm'], ['customers', 'list', '--live', '--arm-live'], ['cli', 'post', '/v1/refunds', '--live', '--confirm']]) {
    const full = args.concat('--accounts-file', s.regPath);
    issue(ctx.env, canonicalKey(full));
    const r = await run(full, ctx);
    assert.equal(r.exitCode, 2, args.join(' '));
    assert.match(r.stdout, /needs --account/);
  }
  // One account in the registry, so these name it too, but not as the question showed it.
  const one = setup({accounts: {idd: ACCOUNTS.accounts.idd}});
  for (const account of ['all', 'idd,', ' idd ']) {
    const r = await approved(['customers', 'del', '--id', 'cus_1', '--live', '--confirm', '--account', account, '--accounts-file', one.regPath], ctx);
    assert.equal(r.exitCode, 2, account);
    assert.match(r.stdout, /exact name of one account/);
  }
  assert.equal(rec.length, 0);
  assert.equal((await run(['customers', 'list', '--live', '--accounts-file', s.regPath], ctx)).exitCode, 0);
});

test('live arming expires, for the engine and for the bridge', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const ctx = live(s, 'sess-expire', rec);
  arm('idd', ctx.env, Date.now() - 301 * 1000);
  assert.equal((await approved(DEL(s, 'cus_1').concat('--confirm'), ctx)).exitCode, 12);
  assert.equal((await approved(['cli', 'post', '/v1/refunds', '--account', 'idd', '--live', '--confirm', '--accounts-file', s.regPath], ctx)).exitCode, 12);
  arm('idd', ctx.env, Date.now() - 299 * 1000);
  assert.equal((await approved(DEL(s, 'cus_1').concat('--confirm'), ctx)).exitCode, 0);
  assert.equal(rec.length, 1);
});

test('a live preview (no --confirm) returns exit 10 and never touches 1Password, even when armed and vetted', async () => {
  const s = setup(ACCOUNTS);
  const opCalls = [];
  const ctx = Object.assign(live(s, 'sess-preview'), {opRunner: (argv) => { opCalls.push(argv); return OP(); }});
  assert.equal((await approved(DEL(s, 'cus_1').concat('--arm-live'), ctx)).exitCode, 14);
  // Armed and vetted, so neither the ARM nor the UNVETTED refusal can be
  // what stops secret resolution below - only the deferred resolveAccount can.
  const r = await approved(DEL(s, 'cus_1'), ctx);
  assert.equal(r.exitCode, 10);
  assert.match(r.stdout, /CONFIRMATION REQUIRED/);
  assert.match(r.stdout, /account: idd/);
  assert.match(r.stdout, /mode: LIVE/);
  assert.equal(opCalls.length, 0, 'a live preview must never invoke the opRunner stub');
});

test('--arm-live without --live is a usage error', async () => {
  const s = setup(ACCOUNTS);
  const r = await run(['customers', 'create', '--account', 'idd', '--arm-live',
    '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}});
  assert.equal(r.exitCode, 2);
  assert.match(r.stdout, /requires --live/);
});

test('--arm-live across a fan-out is a usage error', async () => {
  const s = setup(ACCOUNTS);
  const r = await run(['customers', 'create', '--account', 'all', '--live', '--arm-live',
    '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}});
  assert.equal(r.exitCode, 2);
  assert.match(r.stdout, /single --account/);
});

test('--arm-live on a read arms and exits uniformly (no read/write distinction)', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const r = await approved(['customers', 'list', '--account', 'idd', '--live', '--arm-live',
    '--accounts-file', s.regPath], live(s, 'sess-armread', rec));
  assert.equal(r.exitCode, 14);
  assert.match(r.stdout, /ARMED/);
  assert.equal(rec.length, 0);
});

// ---- vetting (exit 15): live mutating/destructive ops require a token that
// proves a permission gate saw the call, on top of (not instead of) arming ----

test('stripe-x vet with no TTY is refused (exit 2) and issues no token', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const ctx = live(s, 'sess-vet-notty', rec);
  await approved(DEL(s, 'cus_1').concat('--arm-live'), ctx);
  const r = await run(['vet'].concat(DEL(s, 'cus_1'), '--confirm'), {env: ctx.env, isTTY: false});
  assert.equal(r.exitCode, 2);
  assert.match(r.stdout, /must be run interactively/i);
  assert.equal((await run(DEL(s, 'cus_1').concat('--confirm'), ctx)).exitCode, 15);
  assert.equal(rec.length, 0);
});

test('stripe-x vet refuses a command that it cannot name, and one that is not live', async () => {
  // A blanket token would reintroduce exactly the session-scoped hole that
  // binding closes, so `vet` insists on a whole command.
  const s = setup(ACCOUNTS);
  const tty = {env: live(s, 'sess-vet-bare').env, isTTY: true};
  for (const [args, why] of [
    [[], /exactly one command/i],
    [['customers', 'del', '--account', 'idd'], /requires --live/],
    [['customers', 'del', '--live'], /needs --account/],
    [['customers', 'del', 'cus_1', '--live'], /not recognised: cus_1/],
    [['customers', 'del', '--live', '--amount', '5'], /not recognised: --amount 5/],
  ]) {
    const r = await run(['vet'].concat(args), tty);
    assert.equal(r.exitCode, 2, args.join(' '));
    assert.match(r.stdout, why);
  }
});

test('live destructive call: armed but NOT vetted -> exit 15, zero Stripe calls', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const ctx = live(s, 'sess-armed-unvetted', rec);
  await approved(DEL(s, 'cus_1').concat('--arm-live'), ctx);
  const r = await run(DEL(s, 'cus_1').concat('--confirm'), ctx);
  assert.equal(r.exitCode, 15);
  assert.match(r.stdout, /no vetting token/i);
  assert.equal(rec.length, 0);
});

test('the default_account setting names the account when there is no --account, before the registry', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const env = {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd', CLAUDE_PLUGIN_OPTION_DEFAULT_ACCOUNT: 'acme'};
  const r = await run(['customers', 'create', '--accounts-file', s.regPath], {env: env, stripeFactory: fakeFactory(rec)});
  assert.match(r.stdout, /account: acme/);
});

test('TEST-mode destructive call needs no vetting at all and still works as before', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const r = await run(['customers', 'del', '--id', 'cus_1', '--account', 'idd',
    '--confirm', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, CLAUDE_CODE_SESSION_ID: 'sess-testmode', IDD_TEST: 'sk_test_idd'},
     stripeFactory: fakeFactory(rec)});
  assert.equal(r.exitCode, 0);
  assert.equal(rec.length, 1);
  assert.equal(rec[0].id, 'cus_1');
});

test('neither armed nor vetted: the arming refusal (exit 12) comes back first', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const r = await run(['customers', 'del', '--id', 'cus_1', '--account', 'idd',
    '--live', '--confirm', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, CLAUDE_CODE_SESSION_ID: 'sess-neither', IDD_TEST: 'sk_test_idd'},
     stripeFactory: fakeFactory(rec), opRunner: OP});
  assert.equal(r.exitCode, 12);
  assert.match(r.stdout, /live mode not armed/i);
  assert.equal(rec.length, 0);
});

test('invalid --params JSON returns USAGE (exit 2), not a crash', async () => {
  const s = setup(ACCOUNTS);
  const r = await run(['customers', 'create', '--account', 'idd', '--params', '{not json', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, stripeFactory: fakeFactory([])});
  assert.equal(r.exitCode, 2);
  assert.match(r.stdout, /Usage error/);
});

test('help lists operations for a resource from the api-map (no registry, no network)', async () => {
  const r = await run(['help', 'customers'], {env: {}, stripeFactory: fakeFactory([])});
  assert.equal(r.exitCode, 0);
  assert.match(r.stdout, /customers\.create\s+\[POST\]/);
  assert.match(r.stdout, /customers\.list\s+\[GET\]/);
});

test('bare help prints usage and the discovery hint', async () => {
  const r = await run(['help'], {env: {}, stripeFactory: fakeFactory([])});
  assert.equal(r.exitCode, 0);
  assert.match(r.stdout, /stripe-x help <resource\.path>/);
});

test('help for an unknown resource suggests nearby and does not crash or confirm', async () => {
  const r = await run(['help', 'custmoers'], {env: {}, stripeFactory: fakeFactory([])});
  assert.equal(r.exitCode, 0);
  assert.doesNotMatch(r.stdout, /CONFIRMATION REQUIRED/);
});

test('bulk del under threshold with --confirm --confirm-bulk iterates every id (fail-loud aggregate)', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const r = await run(['customers', 'del', '--account', 'idd', '--bulk-ids', 'cus_1,cus_2,cus_3', '--confirm', '--confirm-bulk', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, CLAUDE_PLUGIN_OPTION_BULK_THRESHOLD: '10', IDD_TEST: 'sk_test_idd'}, stripeFactory: fakeFactory(rec)});
  assert.equal(r.exitCode, 0);
  const dels = rec.filter((x) => x.op === 'del');
  assert.equal(dels.length, 3);
  assert.deepEqual(dels.map((x) => x.id), ['cus_1', 'cus_2', 'cus_3']);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.succeeded, 3);
  assert.equal(out.failed, 0);
  assert.equal(out.results.length, 3);
});

test('bulk del where one id errors -> aggregate ok:false, exit 1, other ids still attempted', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const r = await run(['customers', 'del', '--account', 'idd', '--bulk-ids', 'cus_1,cus_BAD,cus_3', '--confirm', '--confirm-bulk', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, stripeFactory: fakeFactory(rec, {failIds: ['cus_BAD']})});
  assert.equal(r.exitCode, 1);
  const dels = rec.filter((x) => x.op === 'del');
  assert.deepEqual(dels.map((x) => x.id), ['cus_1', 'cus_BAD', 'cus_3']);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, false);
  assert.equal(out.succeeded, 2);
  assert.equal(out.failed, 1);
  assert.match(out.summary, /cus_BAD failed:/);
});

test('bulk over threshold without --confirm-bulk still returns scope review (exit 11), no calls', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const ids = Array.from({length: 12}, (_, i) => 'cus_' + i).join(',');
  const r = await run(['customers', 'del', '--account', 'idd', '--bulk-ids', ids, '--confirm', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, CLAUDE_PLUGIN_OPTION_BULK_THRESHOLD: '10', IDD_TEST: 'sk_test_idd'}, stripeFactory: fakeFactory(rec)});
  assert.equal(r.exitCode, 11);
  const out = JSON.parse(r.stdout);
  assert.equal(out.kind, 'scope_review_required');
  assert.equal(out.count, 12);
  assert.equal(rec.length, 0);
});

test('bulk without --confirm -> CONFIRMATION REQUIRED preview, exit 10, no calls, mentions N targets', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const r = await run(['customers', 'del', '--account', 'idd', '--bulk-ids', 'cus_1,cus_2,cus_3', '--confirm-bulk', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, stripeFactory: fakeFactory(rec)});
  assert.equal(r.exitCode, 10);
  assert.match(r.stdout, /CONFIRMATION REQUIRED/);
  assert.match(r.stdout, /bulk: 3 targets/);
  assert.match(r.stdout, /targets: cus_1,cus_2,cus_3/);
  assert.match(r.stdout, /class: destructive/);
  assert.equal(rec.length, 0);
});

test('preview shows target id for an instance update (no --confirm)', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const r = await run(['customers', 'update', '--id', 'cus_9', '--account', 'idd', '--data', 'name=X', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, stripeFactory: fakeFactory(rec)});
  assert.equal(r.exitCode, 10);
  assert.match(r.stdout, /target id: cus_9/);
  assert.equal(rec.length, 0);
});

test('preview shows target id (none) for a no-id mutating create', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const r = await run(['customers', 'create', '--account', 'idd', '--data', 'email=a@b.co', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, stripeFactory: fakeFactory(rec)});
  assert.equal(r.exitCode, 10);
  assert.match(r.stdout, /target id: \(none\)/);
  assert.equal(rec.length, 0);
});

test('instance op with no --id is rejected with exit 1 and the SDK method is NOT called', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const r = await run(['paymentIntents', 'cancel', '--account', 'idd', '--confirm', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, stripeFactory: fakeFactory(rec)});
  assert.equal(r.exitCode, 1);
  assert.match(r.stdout, /requires --id/);
  assert.equal(rec.filter((x) => x.op === 'paymentIntents.cancel').length, 0);
});

test('singleton balance retrieve with no id still works (guard does not false-positive)', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const r = await run(['balance', 'retrieve', '--account', 'idd', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, stripeFactory: fakeFactory(rec)});
  assert.equal(r.exitCode, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.object, 'balance');
});

test('--limit on a plain (non --all) list is passed to Stripe as params.limit', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const r = await run(['customers', 'list', '--account', 'idd', '--limit', '3', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, stripeFactory: fakeFactory(rec)});
  assert.equal(r.exitCode, 0);
  const listCall = rec.find((x) => x.op === 'list');
  assert.ok(listCall, 'list was called');
  assert.equal(listCall.p.limit, 3);
});

test('--data with no = returns USAGE (exit 2), not a corrupt param', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const r = await run(['customers', 'create', '--account', 'idd', '--data', 'bogusnoeq', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, stripeFactory: fakeFactory(rec)});
  assert.equal(r.exitCode, 2);
  assert.match(r.stdout, /requires key=value/);
  assert.equal(rec.length, 0);
});

// ---- cli wrapper (engine-enforced per-account key + trigger-live block) ----

const CLI_VERSION = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'stripe-cli-version.txt'), 'utf8').trim();

// Materialize the pinned bundled binary so resolveCliBinary's path exists and
// the spawn branch is reached (the handler refuses if the binary is absent).
function provisionBinary(dir) {
  const binDir = path.join(dir, 'stripe-cli', CLI_VERSION);
  fs.mkdirSync(binDir, {recursive: true});
  const bin = path.join(binDir, 'stripe');
  fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(bin, 0o755);
  return bin;
}

// Recording fake spawn: never execs anything; records (bin,args) and returns {status:0}.
function recordingSpawn(calls) {
  return (bin, args, opts) => { calls.push({bin: bin, args: args, opts: opts}); return {status: 0}; };
}

test('cli trigger in live is binary-refused before any spawn (no exec, no key leak)', async () => {
  const s = setup(ACCOUNTS);
  provisionBinary(s.dir);
  const calls = [];
  const r = await run(['cli', 'trigger', 'payment_intent.succeeded', '--account', 'idd', '--live', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, cliSpawn: recordingSpawn(calls), opRunner: OP});
  assert.notEqual(r.exitCode, 0);
  assert.match(r.stdout, /blocked in live/i);
  assert.equal(calls.length, 0);
  assert.ok(r.stdout.indexOf('sk_test_idd') < 0 && r.stdout.indexOf('sk_live_idd') < 0, 'no key in output');
});

test('cli trigger in test mode injects the resolved TEST key and runs once', async () => {
  const s = setup(ACCOUNTS);
  provisionBinary(s.dir);
  const calls = [];
  // `trigger` creates objects, so it is not a read, and the bridge now
  // requires --confirm for a non-read exactly as the dispatch path does.
  const r = await run(['cli', 'trigger', 'payment_intent.succeeded', '--account', 'idd', '--confirm', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, cliSpawn: recordingSpawn(calls)});
  assert.equal(r.exitCode, 0);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].args.indexOf('trigger') >= 0, 'subcommand passed through');
  assert.equal(calls[0].opts.env.STRIPE_API_KEY, 'sk_test_idd', 'resolved TEST key injected');
});

// --- The bridge carries the engine's gates ---
//
// Until these landed, runCliBridge returned before classification, arming and
// vetting were ever reached. The only live restriction was a block on the
// literal subcommand `trigger`, and the bridge resolved the live key and
// handed it to a general-purpose CLI regardless.

test('cli non-read without --confirm previews instead of spawning', async () => {
  const s = setup(ACCOUNTS);
  provisionBinary(s.dir);
  const calls = [];
  const r = await run(['cli', 'post', '/v1/refunds', '--account', 'idd', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, cliSpawn: recordingSpawn(calls)});
  assert.equal(r.exitCode, EXIT.CONFIRM);
  assert.match(r.stdout, /CONFIRMATION REQUIRED/);
  assert.match(r.stdout, /mode: TEST/);
  assert.equal(calls.length, 0);
});

test('cli read needs no confirmation, matching the dispatch path', async () => {
  const s = setup(ACCOUNTS);
  provisionBinary(s.dir);
  const calls = [];
  const r = await run(['cli', 'logs', '--account', 'idd', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, cliSpawn: recordingSpawn(calls)});
  assert.equal(r.exitCode, 0);
  assert.equal(calls.length, 1);
});

test('cli live non-read is refused unarmed (exit 12) and never resolves a key', async () => {
  const s = setup(ACCOUNTS);
  provisionBinary(s.dir);
  const calls = [];
  const opCalls = [];
  const r = await run(['cli', 'post', '/v1/refunds', '--account', 'idd', '--live', '--confirm', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, CLAUDE_CODE_SESSION_ID: 'sess-cli-unarmed', IDD_TEST: 'sk_test_idd'},
      cliSpawn: recordingSpawn(calls), opRunner: (argv) => { opCalls.push(argv); return OP(); }});
  assert.equal(r.exitCode, EXIT.ARM);
  assert.equal(calls.length, 0);
  assert.equal(opCalls.length, 0, 'a refused bridge call must cost no 1Password read');
});

test('a live bridge call runs once per approval, and only the approved call', async () => {
  const s = setup(ACCOUNTS);
  provisionBinary(s.dir);
  const calls = [];
  const ctx = Object.assign(live(s, 'sess-cli'), {cliSpawn: recordingSpawn(calls)});
  const cli = (...args) => ['cli'].concat(args, '--account', 'idd', '--live', '--accounts-file', s.regPath);
  assert.equal((await run(cli('post', '/v1/refunds', '--arm-live'), ctx)).exitCode, EXIT.UNVETTED);
  assert.equal((await approved(cli('post', '/v1/refunds', '--arm-live'), ctx)).exitCode, EXIT.ARMED);
  const one = cli('delete', '/v1/customers/cus_1', '-d', 'x=1', '--confirm');
  await run(['vet'].concat(one), {env: ctx.env, isTTY: true});
  for (const other of [
    cli('delete', '/v1/customers/cus_2', '-d', 'x=1', '--confirm'),
    cli('delete', '/v1/customers/cus_1', '-d', 'x=2', '--confirm'),
    cli('post', '/v1/refunds', '--confirm'),
  ]) {
    const r = await run(other, ctx);
    assert.equal(r.exitCode, EXIT.UNVETTED, other.join(' '));
    assert.match(r.stdout, /no vetting token/i);
  }
  assert.equal(calls.length, 0, 'the live key must never reach the bundled CLI unvetted');
  assert.equal((await run(one, ctx)).exitCode, 0);
  assert.equal((await run(one, ctx)).exitCode, EXIT.UNVETTED);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['delete', '/v1/customers/cus_1', '-d', 'x=1']);
  assert.equal(calls[0].opts.env.STRIPE_API_KEY, 'sk_live_idd', 'resolved LIVE key injected');
});

test('cli listen on a connect account injects platform key AND --stripe-account', async () => {
  const s = setup(ACCOUNTS);
  provisionBinary(s.dir);
  const calls = [];
  const r = await run(['cli', 'listen', '--account', 'acme', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, cliSpawn: recordingSpawn(calls)});
  assert.equal(r.exitCode, 0);
  assert.equal(calls.length, 1);
  const args = calls[0].args;
  assert.equal(calls[0].opts.env.STRIPE_API_KEY, 'sk_test_idd', 'platform key injected');
  assert.ok(args.indexOf('--stripe-account') >= 0 && args.indexOf('acct_ACME') >= 0, 'connected account injected');
});

test('cli with an unknown account is refused (EXIT.ERROR) and never spawns', async () => {
  const s = setup(ACCOUNTS);
  provisionBinary(s.dir);
  const calls = [];
  const r = await run(['cli', 'listen', '--account', 'nope', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, cliSpawn: recordingSpawn(calls)});
  assert.equal(r.exitCode, EXIT.ERROR);
  assert.equal(calls.length, 0);
});

test('cli with no subcommand returns USAGE (exit 2)', async () => {
  const s = setup(ACCOUNTS);
  provisionBinary(s.dir);
  const calls = [];
  const r = await run(['cli', '--account', 'idd', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, cliSpawn: recordingSpawn(calls)});
  assert.equal(r.exitCode, EXIT.USAGE);
  assert.equal(calls.length, 0);
});

test('cli when the resolved binary is absent refuses with /not provisioned/ and never spawns', async () => {
  const s = setup(ACCOUNTS); // note: no provisionBinary -> path is absent
  const r = await run(['cli', 'listen', '--account', 'idd', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'},
      cliSpawn: () => { throw new Error('spawn must not be reached when binary is absent'); }});
  assert.equal(r.exitCode, EXIT.ERROR);
  assert.match(r.stdout, /not provisioned/);
});

test('create + --bulk-ids is refused fail-loud (incoherent combo)', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const r = await run(['customers', 'create', '--account', 'idd', '--bulk-ids', 'cus_1,cus_2', '--confirm', '--confirm-bulk', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, stripeFactory: fakeFactory(rec)});
  assert.equal(r.exitCode, 2);
  assert.match(r.stdout, /bulk-ids cannot be combined with a create/i);
  assert.equal(rec.length, 0); // never executed
});

test('instance-op bulk still works after the create+bulk guard', async () => {
  const s = setup(ACCOUNTS);
  const rec = [];
  const r = await run(['customers', 'del', '--account', 'idd', '--bulk-ids', 'cus_1,cus_2,cus_3', '--confirm', '--confirm-bulk', '--accounts-file', s.regPath],
    {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, stripeFactory: fakeFactory(rec)});
  assert.equal(r.exitCode, 0);
});

test('cli engine output never leaks the resolved api key across paths', async () => {
  const s = setup(ACCOUNTS);
  provisionBinary(s.dir);
  const calls = [];
  const outs = [];
  for (const argv of [
    ['cli', 'trigger', 'pi.succeeded', '--account', 'idd', '--live', '--accounts-file', s.regPath],
    ['cli', 'trigger', 'pi.succeeded', '--account', 'idd', '--accounts-file', s.regPath],
    ['cli', 'listen', '--account', 'acme', '--accounts-file', s.regPath],
    ['cli', '--account', 'idd', '--accounts-file', s.regPath]
  ]) {
    const r = await run(argv, {env: {CLAUDE_PLUGIN_DATA: s.dir, IDD_TEST: 'sk_test_idd'}, cliSpawn: recordingSpawn(calls), opRunner: OP});
    outs.push(r.stdout);
  }
  const joined = outs.join('\n');
  assert.ok(joined.indexOf('sk_test_idd') < 0, 'test key must not leak into engine output');
  assert.ok(joined.indexOf('sk_live_idd') < 0, 'live key must not leak into engine output');
});
