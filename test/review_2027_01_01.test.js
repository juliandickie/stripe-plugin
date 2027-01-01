// Faults found in the 1 January 2027 review. Each test failed before its fix.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawnSync, spawn} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {run, EXIT} = require('../src/cli');
const {callStripe} = require('../src/dispatch');
const {resolveSecretRef, _resetCache} = require('../src/secrets');

const ROOT = path.join(__dirname, '..');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sx-review-'));
  const reg = path.join(dir, 'accounts.json');
  fs.writeFileSync(reg, JSON.stringify({default_account: 'idd', accounts: {
    idd: {type: 'standalone', test_secret_key: 'env:IDD_TEST', live_secret_key: 'op://V/IDD/live'},
    other: {type: 'standalone', test_secret_key: 'env:OTHER_TEST'}
  }}));
  const calls = [];
  const stripeFactory = (cfg) => ({
    refunds: {create: async (p, o) => { calls.push({key: cfg.apiKey, p, o}); return {id: 're_1'}; }},
    customers: {update: async (id, p, o) => { calls.push({id, p, o}); return {id}; }}
  });
  const env = {CLAUDE_PLUGIN_DATA: dir, IDD_TEST: 'sk_test_idd', OTHER_TEST: 'sk_test_other'};
  const go = (argv, ctx) => run([...argv, '--accounts-file', reg], Object.assign({env, stripeFactory}, ctx));
  return {dir, reg, env, calls, go};
}

function provision(dir) {
  const version = fs.readFileSync(path.join(ROOT, 'scripts', 'stripe-cli-version.txt'), 'utf8').trim();
  const d = path.join(dir, 'stripe-cli', version);
  fs.mkdirSync(d, {recursive: true});
  fs.writeFileSync(path.join(d, 'stripe'), '');
}

test('a live key in the test slot is refused before any call, and is not echoed', async () => {
  const s = setup();
  s.env.IDD_TEST = 'sk_live_WRONGSLOT99';
  const r = await s.go(['refunds', 'create', '--data', 'charge=ch_1', '--confirm']);
  assert.equal(r.exitCode, EXIT.ERROR);
  assert.match(r.stdout, /test_secret_key does not resolve to a test-mode key/);
  assert.doesNotMatch(r.stdout, /WRONGSLOT99/);
  assert.equal(s.calls.length, 0);
});

test('an unrecognised flag is refused, not ignored (a dropped --amount is a full refund)', async () => {
  const s = setup();
  const r = await s.go(['refunds', 'create', '--data', 'charge=ch_1', '--amount', '500', '--confirm']);
  assert.equal(r.exitCode, EXIT.USAGE);
  assert.match(r.stdout, /--amount/);
  assert.equal(s.calls.length, 0);
});

test('a mistyped --account does not fall back to the default account', async () => {
  const s = setup();
  const r = await s.go(['refunds', 'create', '--acount', 'other', '--data', 'charge=ch_1', '--confirm']);
  assert.equal(r.exitCode, EXIT.USAGE);
  assert.equal(s.calls.length, 0);
});

test('a flag with no value is refused, not read as absent', async () => {
  const s = setup();
  const r = await run(['refunds', 'create', '--data', 'charge=ch_1', '--confirm', '--accounts-file', s.reg, '--account'],
    {env: s.env, stripeFactory: () => assert.fail('must not build a client')});
  assert.equal(r.exitCode, EXIT.USAGE);
  assert.match(r.stdout, /--account needs a value/);
});

test('--limit must be a whole number', async () => {
  const s = setup();
  assert.equal((await s.go(['customers', 'list', '--limit', 'ten'])).exitCode, EXIT.USAGE);
});

test('--params with --data is refused, because --data used to be dropped', async () => {
  const s = setup();
  const r = await s.go(['refunds', 'create', '--params', '{"charge":"ch_1"}', '--data', 'amount=500', '--confirm']);
  assert.equal(r.exitCode, EXIT.USAGE);
  assert.equal(s.calls.length, 0);
});

test('repeated --data key[] builds a list, and a repeated plain key is refused', async () => {
  const s = setup();
  await s.go(['refunds', 'create', '--data', 'x[]=a', '--data', 'x[]=b', '--data', 'm[y][]=c', '--data', 'm[y][]=d', '--confirm']);
  assert.deepEqual(s.calls[0].p, {x: ['a', 'b'], 'm[y][0]': 'c', 'm[y][1]': 'd'});
  const r = await s.go(['refunds', 'create', '--data', 'amount=5', '--data', 'amount=500', '--confirm']);
  assert.equal(r.exitCode, EXIT.USAGE);
  assert.equal(s.calls.length, 1);
});

test('a bulk write gives each target its own idempotency key', async () => {
  const s = setup();
  await s.go(['customers', 'update', '--bulk-ids', 'cus_1,cus_2', '--idempotency-key', 'K', '--confirm']);
  assert.deepEqual(s.calls.map((c) => c.o.idempotencyKey), ['K-cus_1', 'K-cus_2']);
});

test('a failed secret read returns an error result instead of throwing out of run()', async () => {
  const s = setup();
  delete s.env.IDD_TEST;
  const r = await s.go(['refunds', 'create', '--data', 'charge=ch_1', '--confirm']);
  assert.equal(r.exitCode, EXIT.ERROR);
  assert.match(r.stdout, /IDD_TEST is not set/);
});

test('the cli bridge passes on every flag it does not own', async () => {
  const s = setup();
  provision(s.dir);
  const spawned = [];
  await s.go(['cli', 'post', '/v1/refunds', '-d', 'charge=ch_1', '--data', 'amount=500', '--limit', '3', '--confirm'],
    {cliSpawn: (bin, args) => { spawned.push(args); return {status: 0}; }});
  assert.deepEqual(spawned, [['post', '/v1/refunds', '-d', 'charge=ch_1', '--data', 'amount=500', '--limit', '3']]);
});

test('the cli bridge key wins over an exported STRIPE_API_KEY and stays out of the process list', async () => {
  const s = setup();
  provision(s.dir);
  s.env.STRIPE_API_KEY = 'sk_live_SOMEONEELSE';
  let got;
  await s.go(['cli', 'get', '/v1/charges'], {cliSpawn: (bin, args, o) => { got = {args, o}; return {status: 0}; }});
  assert.equal(got.o.env.STRIPE_API_KEY, 'sk_test_idd');
  assert.doesNotMatch(got.args.join(' '), /sk_test_idd/);
});

test('a Stripe CLI that cannot start is reported, not returned as an empty failure', async () => {
  const s = setup();
  provision(s.dir);
  const r = await s.go(['cli', 'get', '/v1/charges'], {cliSpawn: () => ({status: null, error: new Error('spawn EACCES')})});
  assert.equal(r.exitCode, EXIT.ERROR);
  assert.match(r.stdout, /EACCES/);
});

test('--limit and --all work on every list action, with a page size Stripe accepts', async () => {
  const seen = [];
  const client = {invoices: {listLineItems: (id, p, o) => {
    seen.push([id, p.limit]);
    return {autoPagingToArray: async (a) => { seen.push(a.limit); return ['li_1']; }};
  }}};
  const out = await callStripe(client, 'invoices', 'listLineItems', {id: 'in_1', params: {}, options: {}, all: true, limit: 500});
  assert.deepEqual(out, ['li_1']);
  assert.deepEqual(seen, [['in_1', 100], 500]);
});

test('--all fails loudly at the 10000 cap instead of returning a short list as the whole', async () => {
  const client = {charges: {list: (p, o) => ({autoPagingToArray: async () => new Array(10000).fill({})})}};
  await assert.rejects(callStripe(client, 'charges', 'list', {params: {}, options: {}, all: true}), /10000/);
  const ok = await callStripe(client, 'charges', 'list', {params: {}, options: {}, all: true, limit: 10000});
  assert.equal(ok.length, 10000);
});

test('an operation on a child object takes --id parent,child', async () => {
  const seen = [];
  const client = {customers: {deleteSource: async (cus, id, p, o) => { seen.push([cus, id]); return {id}; }},
    v2: {core: {accounts: {persons: {list: async (acct, p, o) => { seen.push([acct]); return []; }}}}}};
  await callStripe(client, 'customers', 'deleteSource', {id: 'cus_1,card_1', params: {}, options: {}});
  await callStripe(client, 'v2.core.accounts.persons', 'list', {id: 'acct_1', params: {}, options: {}});
  assert.deepEqual(seen, [['cus_1', 'card_1'], ['acct_1']]);
  await assert.rejects(callStripe(client, 'customers', 'deleteSource', {id: 'cus_1', params: {}, options: {}}), /parent,child/);
  assert.equal(seen.length, 2);
});

test('--id on an operation that takes none is refused, not ignored', async () => {
  const client = {customers: {list: (p, o) => assert.fail('must not be called')}};
  await assert.rejects(callStripe(client, 'customers', 'list', {id: 'cus_1', params: {}, options: {}}), /does not take --id/);
});

test('no skill pre-approves Bash, which would remove the prompt the guard relies on in default mode', () => {
  for (const s of fs.readdirSync(path.join(ROOT, 'skills'))) {
    const front = fs.readFileSync(path.join(ROOT, 'skills', s, 'SKILL.md'), 'utf8').split('\n---')[0];
    assert.doesNotMatch(front, /^allowed-tools:.*\bBash\b/m, s);
  }
});

test('a large result survives a slow pipe whole', () => {
  const s = setup();
  fs.writeFileSync(s.reg, JSON.stringify({accounts: {}, default_account: 'n'.repeat(300000)}));
  const r = spawnSync('bash', ['-c', '"$0" "$1" customers list --accounts-file "$2" | (sleep 1; wc -c)', process.execPath,
    path.join(ROOT, 'bin', 'stripe-x'), s.reg], {encoding: 'utf8', env: Object.assign({}, process.env, {CLAUDE_PLUGIN_DATA: s.dir})});
  assert.ok(Number(r.stdout) > 300000, 'got ' + r.stdout.trim() + ' bytes');
});

test('the SessionStart hook reinstalls when the SDK folder is missing but the saved manifest matches', () => {
  const s = setup();
  const root = path.join(s.dir, 'root');
  const bin = path.join(s.dir, 'bin');
  fs.mkdirSync(path.join(root, 'scripts'), {recursive: true});
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(root, 'package.json'), '{}');
  fs.writeFileSync(path.join(s.dir, 'package.json'), '{}');
  for (const f of [path.join(root, 'scripts', 'install-stripe-cli.sh'), path.join(bin, 'npm')]) {
    fs.writeFileSync(f, '#!/bin/sh\necho ran >> "' + s.dir + '/$(basename "$0")"\n', {mode: 0o755});
  }
  const cmd = require('../hooks/hooks.json').hooks.SessionStart[0].hooks[0].command;
  spawnSync('bash', ['-c', cmd], {env: {PATH: bin + ':' + process.env.PATH, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PLUGIN_DATA: s.dir}});
  assert.ok(fs.existsSync(path.join(s.dir, 'npm')), 'npm install did not run');
});

test('.mcp.json hands the shim its on switch, which Claude Code does not export to MCP servers', () => {
  const env = require('../.mcp.json').mcpServers['stripe-shim'].env;
  assert.equal(env.CLAUDE_PLUGIN_OPTION_ENABLE_MCP_SHIM, '${user_config.enable_mcp_shim}');
});

test('the shim stays silent on notifications, names unknown methods, and refuses the cli bridge', {timeout: 5000}, async () => {
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'mcp_shim_server.js')],
    {env: Object.assign({}, process.env, {CLAUDE_PLUGIN_OPTION_ENABLE_MCP_SHIM: 'true'})});
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const send = (m) => child.stdin.write(JSON.stringify(Object.assign({jsonrpc: '2.0'}, m)) + '\n');
  send({method: 'notifications/initialized'});
  send({id: 1, method: 'resources/list'});
  send({id: 2, method: 'tools/call', params: {name: 'stripe_call', arguments: {resource: 'cli', action: 'get'}}});
  while (out.split('\n').length < 3) await new Promise((r) => child.stdout.once('data', r));
  child.kill();
  const msgs = out.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(msgs.length, 2);
  assert.equal(msgs.find((m) => m.id === 1).error.code, -32601);
  assert.equal(msgs.find((m) => m.id === 2).result.isError, true);
  assert.match(msgs.find((m) => m.id === 2).result.content[0].text, /cli/);
});

test('a whitespace-only 1Password value is refused, and op stderr is scrubbed', () => {
  _resetCache();
  assert.throws(() => resolveSecretRef('op://v/i/blank', {opRunner: () => ({status: 0, stdout: '   \n'})}), /empty value/);
  assert.throws(() => resolveSecretRef('op://v/i/bad', {opRunner: () => ({status: 1, stderr: 'bad sk_live_LEAK123456'})}),
    (e) => /could not read/.test(e.message) && !/LEAK123456/.test(e.message));
});

// --- From the fresh review of the first round of fixes ---

const {handleCall} = require('../src/mcp_shim');
const {resolveAccount} = require('../src/resolver');

test('a list on a parent object, and a create under a parent, still need --id', async () => {
  const never = (id, p, o) => assert.fail('must not be called');
  const client = {invoices: {listLineItems: never}, persons: {create: never}};
  await assert.rejects(callStripe(client, 'invoices', 'listLineItems', {params: {}, options: {}, all: true}), /requires --id/);
  await assert.rejects(callStripe(client, 'persons', 'create', {params: {a: 1}, options: {}}), /requires --id/);
});

test('an empty flag value is refused, because an unset variable would pick the default account', async () => {
  const s = setup();
  const r = await s.go(['refunds', 'create', '--account', '', '--data', 'charge=ch_1', '--confirm']);
  assert.equal(r.exitCode, EXIT.USAGE);
  assert.equal(s.calls.length, 0);
});

test('nothing given twice, or in two ways, is quietly dropped', async () => {
  const s = setup();
  for (const extra of [
    ['--params', '{"charge":"ch_1","amount":500}', '--params', '{"charge":"ch_1"}'],
    ['--bulk-ids', 'a', '--bulk-ids', 'b'],
    ['--bulk-ids', ' , '],
    ['--id', 'a', '--bulk-ids', 'b'],
    ['--expand', 'a', '--data', 'expand[]=b'],
    ['--data', 'x[0]=a', '--data', 'x[]=b'],
    ['--data', 'x=a', '--data', 'x[]=b'],
    ['--data', 'metadata[a]=1', '--data', 'metadata='],
    ['--data', 'metadata=', '--data', 'metadata[a]=1'],
    ['--data', 'a[b][]=x', '--data', 'a[b][0]=y'],
    ['--limit', '5', '--data', 'limit=9'],
    ['--expand', 'a', '--params', '{"expand":["b"]}'],
    ['--params', 'null'], ['--params', '[]'], ['--params', '500'], ['--params', 'false']
  ]) {
    const r = await s.go(['customers', 'update', ...extra, '--confirm']);
    assert.equal(r.exitCode, EXIT.USAGE, extra.join(' '));
    assert.match(r.stdout, /^Usage error/, extra.join(' '));
  }
  for (const extra of [
    ['--data', 'items[0][price]=p', '--data', 'items[0][quantity]=2'],
    ['--data', 'metadata[a]=1', '--data', 'metadata[ab]=2'],
    ['--data', 'name=a', '--data', 'names=b']
  ]) assert.notEqual((await s.go(['customers', 'update', '--id', 'cus_1', ...extra])).exitCode, EXIT.USAGE, extra.join(' '));
  const both = await s.go(['customers', 'list', '--bulk-ids', 'a,b']);
  assert.equal(both.exitCode, EXIT.USAGE);
  assert.equal(s.calls.length, 0);
});

test('a flag the bridge does not own is refused before cli, and a key is never printed back', async () => {
  const s = setup();
  const before = await run(['--data', 'amount=500', 'cli', 'post', '/v1/refunds', '--accounts-file', s.reg, '--confirm'], {env: s.env});
  assert.equal(before.exitCode, EXIT.USAGE);
  const r = await s.go(['balance', 'retrieve', '--api-key', 'sk_live_PRINTEDBACK1']);
  assert.equal(r.exitCode, EXIT.USAGE);
  assert.doesNotMatch(r.stdout, /PRINTEDBACK1/);
  const named = await run(['--account', 'cli', '--data', 'amount=500', 'cli', 'post', '/v1/refunds', '--accounts-file', s.reg, '--confirm'], {env: s.env});
  assert.match(named.stdout, /after cli/);
  const broken = path.join(s.dir, 'broken.json');
  fs.writeFileSync(broken, '{"accounts": sk_live_PRINTEDBACK1}'); // the reason that Node gives quotes the text
  for (const wrong of [['--data', 'sk_live_PRINTEDBACK1'], ['--params', 'sk_live_PRINTEDBACK1'], ['--account', 'sk_live_PRINTEDBACK1']]) {
    const said = await s.go(['balance', 'retrieve', ...wrong]);
    assert.notEqual(said.exitCode, EXIT.OK, wrong.join(' '));
    assert.doesNotMatch(said.stdout, /PRINTEDBACK1/, wrong.join(' '));
  }
  const file = await run(['balance', 'retrieve', '--accounts-file', broken], {env: s.env});
  assert.match(file.stdout, /not valid JSON/);
  assert.doesNotMatch(file.stdout, /PRINTEDBACK1/);
});

test('a key must say the mode it is filed under, for both slots and for Connect', () => {
  const reg = {accounts: {
    a: {type: 'standalone', test_secret_key: 'env:K', live_secret_key: 'op://v/i/live'},
    c: {type: 'connect', platform: 'a', connected_account: 'acct_1'}
  }};
  for (const name of ['a', 'c']) {
    for (const K of ['sk_live_x', 'rk_live_x', 'sk_org_x', 'pk_test_x']) {
      assert.throws(() => resolveAccount(reg, name, {live: false, env: {K}}), /"a": test_secret_key/);
    }
    _resetCache();
    assert.throws(() => resolveAccount(reg, name, {live: true, env: {}, opRunner: () => ({status: 0, stdout: 'sk_test_x'})}), /"a": live_secret_key/);
    assert.equal(resolveAccount(reg, name, {live: false, env: {K: 'rk_test_x'}}).apiKey, 'rk_test_x');
    assert.equal(resolveAccount(reg, name, {live: false, env: {K: 'sk_org_test_x'}}).apiKey, 'sk_org_test_x');
  }
  _resetCache();
});

test('the shim refuses arguments it does not know, and every live call', async () => {
  const s = setup();
  const call = (more) => handleCall(Object.assign({resource: 'refunds', action: 'create', params: {charge: 'ch_1'}, confirm: true, accounts_file: s.reg}, more),
    {env: s.env, stripeFactory: () => assert.fail('must not build a client')});
  for (const more of [{amount: 500}, {acount: 'other'}, {data: {amount: 500}}, {live: true}, {arm_live: true},
    {account: ''}, {account: null}, {account: ['x']}, {idempotency_key: ' '}, {bulk_ids: []}, {bulk_ids: 'a'}, {bulk_ids: ['re_1,re_2']},
    {bulk_ids: [null]}, {resource: '--confirm', action: 'cli'}, {action: '--live'}, {params: 'charge=ch_1'}, {params: null}, {confirm: 'false'}, {limit: '5'}]) {
    const r = await call(more);
    assert.equal(r.exitCode, EXIT.USAGE, JSON.stringify(more));
    assert.match(r.stdout, /Nothing was sent/);
  }
});

test('the shim answers a ping, and lives on after a null line and a call that throws', {timeout: 5000}, async () => {
  const s = setup();
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'mcp_shim_server.js')],
    {env: Object.assign({}, process.env, {CLAUDE_PLUGIN_OPTION_ENABLE_MCP_SHIM: 'true'})});
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const send = (m) => child.stdin.write((m && JSON.stringify(Object.assign({jsonrpc: '2.0'}, m))) + '\n');
  send(null);
  await new Promise((r) => setTimeout(r, 200)); // time enough to crash
  send({id: 1, method: 'tools/call', params: {name: 'stripe_call', arguments: {resource: {}, action: 'list', accounts_file: s.reg}}});
  send({id: 2, method: 'ping'});
  while (out.split('\n').length < 3) await new Promise((r) => child.stdout.once('data', r));
  child.kill();
  const msgs = out.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(msgs.find((m) => m.id === 1).result.isError, true);
  assert.deepEqual(msgs.find((m) => m.id === 2).result, {});
});

test('the bridge scrubs a failed key read and keeps the rest of the environment', async () => {
  const s = setup();
  provision(s.dir);
  s.env.PATH = '/bin';
  let got;
  await s.go(['cli', 'get', '/v1/x'], {cliSpawn: (bin, args, o) => { got = o.env; return {status: 0}; }});
  assert.equal(got.PATH, '/bin');
  const r = await s.go(['cli', 'get', '/v1/x', '--live'], {opRunner: () => ({error: new Error('sk_live_FROMTHEREADER')})});
  assert.equal(r.exitCode, EXIT.ERROR);
  assert.doesNotMatch(r.stdout, /FROMTHEREADER/);
});

test('vet refuses extra words, and a child id needs both halves', async () => {
  const s = setup();
  const r = await run(['vet', 'refunds', 'create', '--live', '--acount', 'other'], {env: s.env, isTTY: true});
  assert.equal(r.exitCode, EXIT.USAGE);
  const client = {customers: {deleteSource: async (a, b, p, o) => assert.fail('must not be called')}};
  for (const id of ['cus_1,', ',card_1', 'a,b,c']) {
    await assert.rejects(callStripe(client, 'customers', 'deleteSource', {id, params: {}, options: {}}), /parent,child/);
  }
});
