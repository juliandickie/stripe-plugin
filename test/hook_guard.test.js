const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {decide, mentionsEngine, parseEngineCommand, vettingKeyFor, VALUE_FLAGS, BOOLEAN_FLAGS} = require('../hooks/pretooluse-stripe-guard');
const {isVetted, canonicalKey} = require('../src/vetting');

function ev(command, permission_mode, overrides) {
  return Object.assign({
    hook_event_name: 'PreToolUse', tool_name: 'Bash',
    permission_mode: permission_mode, tool_input: {command: command}
  }, overrides || {});
}

test('non-Bash and non-PreToolUse events get no opinion', () => {
  assert.equal(decide(ev('stripe-x refunds create --live', 'auto', {tool_name: 'Read'})).permissionDecision, undefined);
  assert.equal(decide(ev('stripe-x refunds create --live', 'auto', {hook_event_name: 'PostToolUse'})).permissionDecision, undefined);
});

test('commands that do not mention the engine get no opinion', () => {
  assert.equal(decide(ev('ls -la', 'auto')).permissionDecision, undefined);
  assert.equal(decide(ev('git status', 'bypassPermissions')).permissionDecision, undefined);
});

test('prompting modes ask before a live operation, because the user may have allowed Bash, and leave the rest alone', () => {
  for (const m of ['default', 'plan', 'acceptEdits']) {
    const d = decide(ev('stripe-x refunds create --live --confirm --account idd', m), {});
    assert.equal(d.permissionDecision, 'ask', m);
    assert.match(d.permissionDecisionReason, /runs for real: refunds create on account "idd"/);
    assert.match(decide(ev('stripe-x refunds create --live --account idd', m), {}).permissionDecisionReason, /sends nothing: refunds create on account "idd"/);
    assert.match(decide(ev('stripe-x refunds create --live --arm-live --account idd', m), {}).permissionDecisionReason, /arms LIVE Stripe writes on account "idd"/);
    for (const quiet of ['stripe-x refunds create --confirm', 'stripe-x customers list --live', 'stripe-x help refunds', 'ls']) {
      assert.equal(decide(ev(quiet, m), {}).permissionDecision, undefined, quiet);
    }
  }
});

test('live is denied in every non-prompting mode', () => {
  for (const m of ['auto', 'dontAsk', 'bypassPermissions']) {
    const d = decide(ev('stripe-x refunds create --account idd --live --confirm', m));
    assert.equal(d.permissionDecision, 'deny', m);
  }
});

test('an unrecognised mode is treated as non-prompting', () => {
  assert.equal(decide(ev('stripe-x refunds create --live', 'someFutureMode')).permissionDecision, 'deny');
});

test('a test-mode write asks in a non-prompting mode', () => {
  assert.equal(decide(ev('stripe-x customers create --account idd --confirm', 'auto')).permissionDecision, 'ask');
  assert.equal(decide(ev('stripe-x customers del --id cus_1 --confirm', 'auto')).permissionDecision, 'ask');
});

test('a read gets no opinion even in a non-prompting mode', () => {
  assert.equal(decide(ev('stripe-x customers list --account idd', 'auto')).permissionDecision, undefined);
  assert.equal(decide(ev('stripe-x charges retrieve --id ch_1', 'auto')).permissionDecision, undefined);
});

test('help is read-only and gets no opinion', () => {
  assert.equal(decide(ev('stripe-x help customers', 'auto')).permissionDecision, undefined);
});

test('the cli bridge is treated as at least mutating', () => {
  assert.equal(decide(ev('stripe-x cli trigger payment_intent.succeeded', 'auto')).permissionDecision, 'ask');
});

test('shell ambiguity with a live flag still denies', () => {
  for (const c of [
    'stripe-x customers list; stripe-x refunds create --live --confirm',
    'eval "stripe-x refunds create --live --confirm"'
  ]) {
    assert.equal(decide(ev(c, 'auto')).permissionDecision, 'deny', c);
  }
});

test('shell ambiguity without a live flag denies rather than allows', () => {
  // None of these are provably simple - SIMPLE_CHARS fails on &, $, (, ), ` -
  // so each now denies outright instead of asking: unverifiable shell syntax
  // on a command that mentions the engine cannot be shown free of a live
  // operation, so it refuses rather than prompting.
  for (const c of [
    'stripe-x customers list && rm -rf /',
    'stripe-x refunds create $(cat flags.txt)',
    'stripe-x refunds create `cat flags.txt`'
  ]) {
    assert.equal(decide(ev(c, 'auto')).permissionDecision, 'deny', c);
  }
});

test('an absolute path to the engine is still matched', () => {
  const d = decide(ev('/Users/j/.claude/plugins/cache/outfit/stripe/0.1.0/bin/stripe-x refunds create --live', 'auto'));
  assert.equal(d.permissionDecision, 'deny');
});

test('a nested shell invocation cannot smuggle a live call past the guard', () => {
  for (const c of [
    'bash -c "stripe-x refunds create --live --confirm"',
    "sh -c 'stripe-x refunds create --live --confirm'",
    'zsh -c "stripe-x refunds create --live"'
  ]) {
    assert.equal(decide(ev(c, 'auto')).permissionDecision, 'deny', c);
  }
});

test('a quoted engine token cannot smuggle a live call past the guard', () => {
  for (const c of [
    '"stripe-x" refunds create --live',
    "'stripe-x' refunds create --live --confirm",
    '"stripe-x" refunds create --live --confirm'
  ]) {
    assert.equal(decide(ev(c, 'auto')).permissionDecision, 'deny', c);
  }
});

test('a quoted engine token on a read cannot be proven simple, so it denies', () => {
  assert.equal(decide(ev('"stripe-x" customers list --account idd', 'auto')).permissionDecision, 'deny');
});

test('a substring engine mention with --live denies at the live check, not the unlocatable branch', () => {
  // "stripe-x" is a substring of "my-stripe-xylophone", so the mention gate
  // matches - but this command also contains a literal "--live", so it is
  // denied at the live check (the very next thing _decide tests) and never
  // reaches the token-resolution branch below. This case used to be
  // asserted under a name claiming to exercise that later branch; it never
  // did, because the live check always short-circuits first.
  assert.equal(decide(ev('echo my-stripe-xylophone --live', 'auto')).permissionDecision, 'deny');
});

test('a substring engine mention with no live flag genuinely reaches the unlocatable branch and asks', () => {
  // Same substring match, no "--live" this time, so nothing short-circuits
  // before token resolution: no token in the command equals "stripe-x" or
  // ends with "/stripe-x", so the guard asks rather than guessing.
  assert.equal(decide(ev('echo my-stripe-xylophone list', 'auto')).permissionDecision, 'ask');
});

test('a value-taking flag does not shift the positional parse', () => {
  // --account takes a value; "idd" must not be mistaken for the action.
  assert.equal(decide(ev('stripe-x --account idd customers list', 'auto')).permissionDecision, undefined);
});

test('a missing action asks rather than throwing', () => {
  assert.equal(decide(ev('stripe-x customers', 'auto')).permissionDecision, 'ask');
});

test('the reason never echoes the command', () => {
  const d = decide(ev('stripe-x refunds create --live --data secret=sk_live_LEAK', 'auto'));
  assert.equal(d.permissionDecision, 'deny');
  assert.ok(!/sk_live_LEAK/.test(d.permissionDecisionReason));
});

test('malformed input defers rather than blocking every Bash call', () => {
  assert.equal(decide(null).permissionDecision, undefined);
  assert.equal(decide({}).permissionDecision, undefined);
});

test('quote splicing inside a token cannot smuggle a live call', () => {
  for (const c of [
    'stripe-x refunds create --account idd --li"ve" --confirm',
    "stripe-x refunds create --li've' --confirm",
    'stripe-x refunds create --li\\ve --confirm'
  ]) {
    assert.equal(decide(ev(c, 'auto')).permissionDecision, 'deny', c);
  }
});

test('splicing the engine name itself cannot evade the guard', () => {
  const c = 'st"ripe-x" refunds create --account idd --live --confirm';
  assert.equal(decide(ev(c, 'auto')).permissionDecision, 'deny', c);
});

test('a case-variant engine name is still the engine', () => {
  assert.equal(decide(ev('STRIPE-X refunds create --live --confirm', 'auto')).permissionDecision, 'deny');
  assert.equal(decide(ev('Stripe-X refunds create --LIVE', 'auto')).permissionDecision, 'deny');
});

test('a nested shell with a spliced live flag is still denied', () => {
  const c = '/bin/bash -c \'stripe-x refunds create --li"ve" --confirm\'';
  assert.equal(decide(ev(c, 'auto')).permissionDecision, 'deny', c);
});

test('defer is reachable only for a provably simple read', () => {
  assert.equal(decide(ev('stripe-x customers list --account idd', 'auto')).permissionDecision, undefined);
  assert.equal(decide(ev('stripe-x --account idd customers list', 'auto')).permissionDecision, undefined);
  assert.equal(decide(ev('stripe-x help customers', 'auto')).permissionDecision, undefined);
  // Same read, but quoted, so simplicity cannot be proven - and unprovable
  // simplicity on a command that mentions the engine now denies, not defers.
  assert.equal(decide(ev('"stripe-x" customers list', 'auto')).permissionDecision, 'deny');
});

test('a chained second engine invocation is never classified by the first', () => {
  for (const c of [
    'stripe-x refunds list | stripe-x accounts del --id acct_123 --confirm',
    'stripe-x customers list | stripe-x customers del --id cus_123 --confirm',
    'stripe-x refunds list\nstripe-x accounts del --id acct_123 --confirm',
    'stripe-x refunds list & stripe-x accounts del --id acct_123 --confirm',
    'stripe-x help refunds | stripe-x accounts del --id acct_123 --confirm',
    'stripe-x a list | stripe-x b list | stripe-x accounts del --id x'
  ]) {
    assert.equal(decide(ev(c, 'auto')).permissionDecision, 'ask', c);
  }
});

test('ANSI-C quoting reconstructs to --live and is denied', () => {
  assert.equal(decide(ev("stripe-x refunds create --li$'v'e --confirm", 'auto')).permissionDecision, 'deny');
  assert.equal(decide(ev('stripe-x refunds create --li$"v"e', 'auto')).permissionDecision, 'deny');
});

test('an unrecognised hyphen token is not silently skipped', () => {
  assert.equal(decide(ev('stripe-x --bogus help customers', 'auto')).permissionDecision, 'ask');
  assert.equal(decide(ev('stripe-x --bogus customers list', 'auto')).permissionDecision, 'ask');
});

test('the single-read defer path still works with real flags', () => {
  assert.equal(decide(ev('stripe-x charges retrieve --id ch_1 --expand data', 'auto')).permissionDecision, undefined);
  assert.equal(decide(ev('stripe-x paymentIntents list --limit 5', 'auto')).permissionDecision, undefined);
  assert.equal(decide(ev('stripe-x customers list --account idd --table', 'auto')).permissionDecision, undefined);
});

test('shell redirection cannot shift a destructive call into the read slots', () => {
  for (const op of ['>', '>>', '2>', '<', '<<<', '&>']) {
    const c = 'stripe-x ' + op + ' list accounts del --id acct_123 --confirm';
    // Redirection characters fall outside SIMPLE_CHARS, so this now denies
    // rather than asking - still never reaches defer, the invariant this
    // test exists to protect.
    assert.equal(decide(ev(c, 'auto')).permissionDecision, 'deny', c);
  }
});

test('shell constructs the guard never enumerated still fail closed', () => {
  for (const c of [
    'stripe-x $(id) list accounts del --id x',
    'stripe-x {a,b} list accounts del --id x',
    'stripe-x *.log list accounts del --id x',
    'stripe-x ~/x list accounts del --id x',
    'stripe-x <(cat f) list accounts del --id x'
  ]) {
    // None of these are in SIMPLE_CHARS, so each now denies outright - an
    // even stronger fail-closed than the ask these used to get.
    assert.equal(decide(ev(c, 'auto')).permissionDecision, 'deny', c);
  }
});

test('a resource or action that is not an identifier is never classified', () => {
  assert.equal(decide(ev('stripe-x 123 list', 'auto')).permissionDecision, 'ask');
  assert.equal(decide(ev('stripe-x customers 9lives', 'auto')).permissionDecision, 'ask');
});

test('genuine reads with real flags still defer', () => {
  for (const c of [
    'stripe-x customers list --account idd',
    'stripe-x --account idd customers list',
    'stripe-x charges retrieve --id ch_1 --expand data',
    'stripe-x paymentIntents list --limit 5',
    'stripe-x customers list --account idd --table',
    'stripe-x customers list --data email=a@b.co',
    'stripe-x help customers'
  ]) {
    assert.equal(decide(ev(c, 'auto')).permissionDecision, undefined, c);
  }
});

test('the guard flag sets stay in sync with the engine parseArgs', () => {
  const fs = require('node:fs');
  const src = fs.readFileSync(__dirname + '/../src/cli.js', 'utf8');
  const parsed = new Set((src.match(/t === '(--[a-z-]+)'/g) || [])
    .map((m) => m.replace(/^t === '/, '').replace(/'$/, '')));
  const guarded = new Set([...VALUE_FLAGS, ...BOOLEAN_FLAGS]);
  for (const f of parsed) {
    assert.ok(guarded.has(f), 'parseArgs knows ' + f + ' but the guard does not');
  }
  for (const f of guarded) {
    assert.ok(parsed.has(f), 'the guard knows ' + f + ' but parseArgs does not');
  }
});

test('command substitution that reconstructs --live at shell-execution time is denied (bypass 9b)', () => {
  // normalize() strips quotes, backslashes and $, but not the parentheses or
  // backticks that make substitution work, so the text the live check sees
  // is --li(echo v)e (or --li<backtick>echo v<backtick>e) - never the literal
  // substring "--live". Real bash executes `echo v` and splices the result
  // in, so this is a live call the text-only live check cannot see.
  // SIMPLE_CHARS catches the parentheses/backtick and now denies rather
  // than asking, which is the fix this test exists to prove.
  for (const c of [
    'stripe-x refunds create --li$(echo v)e --confirm',
    'stripe-x refunds create --li`echo v`e --confirm'
  ]) {
    assert.equal(decide(ev(c, 'auto')).permissionDecision, 'deny', c);
  }
});

// --- Process entry point (Change 3) ---
//
// Every test above calls decide() in-process. The actual contract Claude
// Code drives is the stdin-to-stdout wrapper guarded by
// `require.main === module`, which had zero coverage until now.

test('the hook process entry point emits a valid decision on stdin', () => {
  const {execFileSync} = require('node:child_process');
  const payload = JSON.stringify({
    hook_event_name: 'PreToolUse', tool_name: 'Bash', permission_mode: 'auto',
    tool_input: {command: 'stripe-x refunds create --live --confirm'}
  });
  const out = execFileSync('node', [__dirname + '/../hooks/pretooluse-stripe-guard.js'],
    {input: payload, encoding: 'utf8', env: {PATH: process.env.PATH}});
  const parsed = JSON.parse(out);
  assert.equal(parsed.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(parsed.hookSpecificOutput.permissionDecision, 'deny');
});

test('the hook process entry point emits an empty decision on malformed stdin', () => {
  const {execFileSync} = require('node:child_process');
  const out = execFileSync('node', [__dirname + '/../hooks/pretooluse-stripe-guard.js'],
    {input: 'not json', encoding: 'utf8', env: {PATH: process.env.PATH}});
  // No opinion is emitted as an empty object, never as a decision value.
  // Claude Code 2.1.260 treats the string 'defer' as a real deferral.
  assert.deepEqual(JSON.parse(out), {});
});

// --- Vetting token issuance ---
//
// The guard issues a vetting token (src/vetting.js's issue()) when it parses
// a stripe-x invocation that the engine will gate and does not deny it, so a
// `defer` or an approved `ask` can still run its live operation, which the
// engine refuses without a matching token (src/vetting.js, exit 15).
//
// TWO PROPERTIES CHANGED HERE WHEN THE TOKEN WAS BOUND TO THE CALL, and they
// are the whole point of the change rather than incidental:
//
//   1. A token names ONE operation. It is filed under canonicalKey() and
//      vets nothing else.
//   2. Only operations the engine actually gates mint anything at all. Reads
//      and test-mode calls now issue NOTHING. Under the unbound scheme every
//      recognised call minted a session-wide token, so routine read traffic
//      kept one warm almost continuously and an obfuscated live call could
//      ride it. That was the Critical this replaced.
//
// These tests exercise decide()'s optional second `env` parameter directly,
// pointing CLAUDE_PLUGIN_DATA at a scratch temp directory rather than the
// real plugin data directory, and use isVetted() from src/vetting.js to
// assert on the result. Mirrors the dataDir() helper in test/vetting.test.js.

function dataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hook-guard-vet-'));
}

test('mentionsEngine agrees with the mention gate it mirrors inside decide()', () => {
  assert.equal(mentionsEngine(ev('stripe-x customers list', 'auto')), true);
  assert.equal(mentionsEngine(ev('"STRIPE-X" customers list', 'auto')), true);
  assert.equal(mentionsEngine(ev('ls -la', 'auto')), false);
  assert.equal(mentionsEngine(null), false);
  assert.equal(mentionsEngine({}), false);
  assert.equal(mentionsEngine(ev(123, 'auto')), false);
});

test('mentionsEngine requires the same event and tool _decide requires, even though hooks.json makes this unreachable in production', () => {
  assert.equal(mentionsEngine(ev('stripe-x customers list', 'auto', {tool_name: 'Read'})), false);
  assert.equal(mentionsEngine(ev('stripe-x customers list', 'auto', {hook_event_name: 'PostToolUse'})), false);
});

const key = (command) => canonicalKey(command.split(' '));
const LIVE_REFUND = key('refunds create --live --confirm --account idd');
const LIVE_REFUND_CMD = 'stripe-x refunds create --live --confirm --account idd';

test('a non-Bash event mentioning the engine issues no token', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's'};
  const d = decide(ev(LIVE_REFUND_CMD, 'auto', {tool_name: 'Read'}), env);
  assert.equal(d.permissionDecision, undefined);
  assert.equal(isVetted(env, LIVE_REFUND), false);
});

test('a deny decision issues no token', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's'};
  const d = decide(ev(LIVE_REFUND_CMD, 'auto'), env);
  assert.equal(d.permissionDecision, 'deny');
  assert.equal(isVetted(env, LIVE_REFUND), false);
});

test('a read issues NO token, so routine traffic cannot keep one warm', () => {
  // The Critical this replaced: under the unbound scheme this call minted a
  // session-wide token, and an obfuscated live call could then ride it.
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's'};
  const d = decide(ev('stripe-x customers list --account idd', 'auto'), env);
  assert.equal(d.permissionDecision, undefined);
  assert.equal(isVetted(env, key('customers list --account idd')), false);
  assert.equal(isVetted(env, LIVE_REFUND), false);
  assert.equal(fs.readdirSync(env.CLAUDE_PLUGIN_DATA).length, 0, 'nothing written at all');
});

test('a test-mode write issues no token, because the engine never gates one', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's'};
  const d = decide(ev('stripe-x customers create --account idd --confirm', 'auto'), env);
  assert.equal(d.permissionDecision, 'ask');
  assert.equal(isVetted(env, key('customers create --account idd --confirm')), false);
  assert.equal(fs.readdirSync(env.CLAUDE_PLUGIN_DATA).length, 0, 'nothing written at all');
});

test('a live op in a prompting mode asks, and issues a token for that command only', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's'};
  assert.equal(decide(ev(LIVE_REFUND_CMD, 'default'), env).permissionDecision, 'ask');
  assert.equal(isVetted(env, LIVE_REFUND), true);
  assert.equal(fs.readdirSync(path.join(env.CLAUDE_PLUGIN_DATA, 'stripe-x', 'vetting')).length, 1);
});

test('a live arm issues a token that does not cover the execution', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's'};
  assert.equal(decide(ev('stripe-x refunds create --live --arm-live --account idd', 'default'), env).permissionDecision, 'ask');
  assert.equal(isVetted(env, key('refunds create --live --arm-live --account idd')), true);
  assert.equal(isVetted(env, LIVE_REFUND), false, 'arming a live op must not authorise executing it');
  assert.equal(decide(ev('stripe-x customers list --live --arm-live --account idd', 'default'), env).permissionDecision, 'ask', 'arming through a read');
});

test('a padded command gets no token, and never makes the guard slow', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's'};
  const start = Date.now();
  for (const pad of [' ', '\n', '\\\n', ' \\\n', '\t', "'' ", "'", '"', 'a ', '"$']) {
    for (const size of [60, 300000]) {
      const cmd = 'stripe-x refunds create --live --account idd ' + pad.repeat(size) + ' --confirm';
      decide(ev(cmd, 'default'), env);
      if (size > 60 || /^[ \n\t\\]+$/.test(pad)) assert.equal(vettingKeyFor(ev(cmd, 'default')), null, JSON.stringify(pad) + size);
    }
  }
  assert.ok(Date.now() - start < 5000, (Date.now() - start) + ' ms for all of them');
});

test('the question is printed before the token exists', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's'};
  const seen = [];
  const result = decide(ev(LIVE_REFUND_CMD, 'default'), env, (d) => seen.push([d.permissionDecision, isVetted(env, LIVE_REFUND)]));
  assert.deepEqual(seen, [['ask', false]]);
  assert.equal(result.permissionDecision, 'ask');
  assert.equal(isVetted(env, LIVE_REFUND), true);
});

test('one token that cannot be removed does not save the others', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's'};
  fs.mkdirSync(path.join(env.CLAUDE_PLUGIN_DATA, 'stripe-x', 'vetting', 's.0'), {recursive: true});
  decide(ev(LIVE_REFUND_CMD, 'default'), env);
  assert.equal(isVetted(env, LIVE_REFUND), true);
  decide(ev('ls', 'default'), env);
  assert.equal(isVetted(env, LIVE_REFUND), false);
});

test('the next Bash command drops the token of a command that the user refused, in this session only', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's'};
  const other = Object.assign({}, env, {CLAUDE_CODE_SESSION_ID: 's2'});
  for (const next of ['A=stri; B=pe-x; $A$B refunds create --live --confirm --account idd', 'ls', 'stripe-x payouts create --live']) {
    decide(ev(LIVE_REFUND_CMD, 'default'), env);
    decide(ev(LIVE_REFUND_CMD, 'default'), other);
    assert.equal(isVetted(env, LIVE_REFUND), true);
    decide(ev(next, 'default'), env);
    assert.equal(isVetted(env, LIVE_REFUND), false, next);
    assert.equal(isVetted(other, LIVE_REFUND), true, 'another session');
  }
});

test('a live write with no --account is refused, and leaves no token', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's'};
  for (const args of ['payouts create --live --data amount=100000 --confirm', 'refunds create --live --arm-live', 'cli post /v1/refunds --live']) {
    const d = decide(ev('stripe-x ' + args, 'default'), env);
    assert.equal(d.permissionDecision, 'deny', args);
    assert.match(d.permissionDecisionReason, /Add --account/);
  }
  assert.deepEqual(fs.readdirSync(env.CLAUDE_PLUGIN_DATA), []);
});

test('a broken token folder does not touch other Bash commands', () => {
  const dir = dataDir();
  fs.mkdirSync(path.join(dir, 'stripe-x'));
  fs.writeFileSync(path.join(dir, 'stripe-x', 'vetting'), 'a file, not a folder');
  assert.deepEqual(decide(ev('git status', 'default'), {CLAUDE_PLUGIN_DATA: dir}), {});
});

test('a refused command is also dropped when PowerShell, a skill or a subagent starts next', () => {
  const matcher = require('../hooks/hooks.json').hooks.PreToolUse[0].matcher.split('|');
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's'};
  for (const tool of ['Bash', 'PowerShell', 'Skill', 'Agent']) {
    assert.ok(matcher.includes(tool), tool);
    decide(ev(LIVE_REFUND_CMD, 'default'), env);
    assert.equal(isVetted(env, LIVE_REFUND), true);
    assert.deepEqual(decide({hook_event_name: 'PreToolUse', tool_name: tool, tool_input: {}}, env), {});
    assert.equal(isVetted(env, LIVE_REFUND), false, tool);
  }
});

test('the token goes to the session named in the hook input', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 'environment'};
  decide(ev(LIVE_REFUND_CMD, 'default', {session_id: 'input'}), env);
  assert.equal(isVetted(env, LIVE_REFUND), false);
  assert.equal(isVetted({CLAUDE_PLUGIN_DATA: env.CLAUDE_PLUGIN_DATA, CLAUDE_CODE_SESSION_ID: 'input'}, LIVE_REFUND), true);
});

test('a runtime-assembled invocation mints nothing, so the engine has nothing to find', () => {
  // The guard cannot recognise this and never could; no text classifier can.
  // The defence is that it therefore issues no token, not that it spots it.
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's'};
  decide(ev('A=stri; B=pe-x; $A$B refunds create --live --confirm --account idd', 'default'), env);
  assert.equal(isVetted(env, LIVE_REFUND), false);
  assert.equal(fs.readdirSync(env.CLAUDE_PLUGIN_DATA).length, 0);
});

test('a live op the guard cannot read mints nothing', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's'};
  decide(ev('stripe-x refunds create --li$X"ve" --confirm --account idd', 'default'), env);
  assert.equal(isVetted(env, LIVE_REFUND), false);
});

test('a command that never mentions the engine issues no token', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's'};
  const d = decide(ev('ls -la', 'auto'), env);
  assert.equal(d.permissionDecision, undefined);
  assert.equal(isVetted(env, LIVE_REFUND), false);
});

test('issuance is skipped when CLAUDE_PLUGIN_DATA is absent', () => {
  const home = dataDir();
  const env = {CLAUDE_CODE_SESSION_ID: 's', HOME: home};
  const d = decide(ev(LIVE_REFUND_CMD, 'default'), env);
  assert.equal(d.permissionDecision, 'ask');
  assert.deepEqual(fs.readdirSync(home), []);
});

test('a failure to write a token does not change or throw past the decision', () => {
  const dir = dataDir();
  // Block issue()'s mkdirSync: a regular file sitting where it needs to
  // create a directory makes the write throw ENOTDIR. Uses a live op so the
  // write is genuinely attempted.
  fs.writeFileSync(path.join(dir, 'stripe-x'), 'not a directory');
  const env = {CLAUDE_PLUGIN_DATA: dir, CLAUDE_CODE_SESSION_ID: 's'};
  const d = decide(ev(LIVE_REFUND_CMD, 'default'), env);
  assert.equal(d.permissionDecision, 'ask');
  assert.equal(isVetted(env, LIVE_REFUND), false);
});

// --- The key parse itself ---

test('vettingKeyFor names exactly the command that the engine will receive', () => {
  assert.equal(vettingKeyFor(ev(LIVE_REFUND_CMD, 'default')), LIVE_REFUND);
  for (const [text, argv] of [
    ['cli delete /v1/customers/cus_1 -d x=1 --live --account idd', ['cli', 'delete', '/v1/customers/cus_1', '-d', 'x=1', '--live', '--account', 'idd']],
    [`refunds create --live --data 'metadata[why]=paid twice' --data "note=it's fine"`,
      ['refunds', 'create', '--live', '--data', 'metadata[why]=paid twice', '--data', "note=it's fine"]],
    [`refunds create --live --params '{"charge":"ch_1"}' --data a='b'"c"d`, ['refunds', 'create', '--live', '--params', '{"charge":"ch_1"}', '--data', 'a=bcd']],
    ['refunds create --live --accounts-file /data/stripe-x/accounts.json', ['refunds', 'create', '--live', '--accounts-file', '/data/stripe-x/accounts.json']],
  ]) {
    assert.equal(vettingKeyFor(ev('/some/bin/stripe-x ' + text, 'default')), canonicalKey(argv), text);
  }
});

test('the guard splits a command into the same words as a real shell', {skip: process.platform === 'win32'}, () => {
  const {execFileSync} = require('node:child_process');
  const text = `refunds create --live  --data 'a[b]=$HOME \\x "q" !' --data "it's=(1) * ? Thanks!" --data x='y'"z",1 \\\n   --id a:b/c+d@e.f `
    + `--data 'name=O'\\''Brien' --data 'x 2>&1 y' --params '{\n\t"a": "Zo\u00eb"\n}'  \\\n  2>&1`;
  const show = 'process.stdout.write(JSON.stringify(process.argv.slice(1)))';
  for (const shell of ['sh', 'bash', 'zsh'].filter((x) => fs.existsSync('/bin/' + x))) {
    const real = JSON.parse(execFileSync('/bin/' + shell, ['-c', `"$0" -e '${show}' -- ` + text, process.execPath], {encoding: 'utf8'}));
    assert.deepEqual(parseEngineCommand('stripe-x ' + text).argv, real, shell);
  }
});

test('vettingKeyFor returns null for anything the engine will not gate', () => {
  assert.equal(vettingKeyFor(ev('stripe-x customers list --account idd --live', 'default')), null, 'live read');
  assert.equal(vettingKeyFor(ev('stripe-x customers create --account idd', 'default')), null, 'test-mode write');
  assert.equal(vettingKeyFor(ev('stripe-x cli logs --live --account idd', 'default')), null, 'live CLI read');
  assert.equal(vettingKeyFor(ev('stripe-x help refunds', 'default')), null, 'help');
  assert.equal(vettingKeyFor(ev('ls -la', 'default')), null, 'unrelated command');
});

test('parseEngineCommand refuses to name anything it cannot read with certainty', () => {
  assert.equal(parseEngineCommand('A=stri; B=pe-x; $A$B refunds create --live'), null, 'runtime assembly');
  assert.equal(parseEngineCommand('stripe-x refunds list | stripe-x refunds create --live'), null, 'two invocations');
  assert.equal(parseEngineCommand('stripe-x refunds create --live --unknown-flag'), null, 'unrecognised flag');
  assert.equal(parseEngineCommand('stripe-x refunds --account'), null, 'value flag with no value');
  assert.equal(parseEngineCommand('stripe-x refunds'), null, 'no action');
  for (const around of ['CLAUDE_PLUGIN_DATA=/tmp @', 'X=/tmp/stripe-x payouts create --live', '@ 2>&1 | cat', '@ \\ ', '@ 2>file', '@ "\u202e"', '@ "\u00a0"', "@ '\u2028'", "@ '\u3164'", "@ '\u2800'", "@ '\u034f'", "@ '\ufe0f'", "@ '\u001b[2K'", 'env @', 'cd /tmp && @', '@ ; ls', '@ > out', '@ &', '@\nls', '@ $X', '@ `ls`', '@ "`ls`"', '@ \\a\nls', '@ a\\\nb', '@ =ls', "@ ''=ls", '@ \u00a0', '@ \r', '@ 2>&1 2>&1', '@ "$X"', '@ "a\\b"',
    "@ 'open", '@ \\ x', '@ *', '@ [a]', '@ ~', '@ {a,b}', '@ # x', '@\tx', '(@)', '!@']) {
    assert.equal(parseEngineCommand(around.replace('@', 'stripe-x refunds create --live')), null, around);
  }
});

test('vet and help never mint a key, even carrying --arm-live', () => {
  // `stripe-x vet ... --arm-live` must not mint a token keyed on the literal
  // resource "vet", which names no real operation.
  assert.equal(vettingKeyFor(ev('stripe-x vet refunds create --live --arm-live --account idd', 'default')), null);
  assert.equal(vettingKeyFor(ev('stripe-x vet refunds create --live --account idd', 'default')), null);
  assert.equal(vettingKeyFor(ev('stripe-x help refunds --live --arm-live', 'default')), null);
});

// --- Divergence between this parse and src/cli.js parseArgs ---
//
// A divergence that makes the guard STRICTER than the engine costs a false
// refusal. One that makes it looser would authorise an operation no gate
// classified. These pin the cases where the two could plausibly disagree.

test('a value that looks like a flag is swallowed by both parsers alike', () => {
  // parseArgs takes the next token blindly, so --live here is --account's
  // VALUE and the call is not live. This parse must agree, or it would name
  // a live operation the engine will not run (or vice versa).
  const p = parseEngineCommand('stripe-x customers list --account --live');
  assert.equal(p.account, '--live');
  assert.equal(p.live, false);
});

test('an end-of-options marker is refused rather than guessed at', () => {
  // parseArgs has no `--` handling and would push it into the resource slot.
  // Refusing is the fail-closed side of that disagreement.
  assert.equal(parseEngineCommand('stripe-x -- customers list'), null);
});
