const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The parts that Claude Code connects, as separate processes, with only what each
// one really gets. Every other test hands both sides one environment, and that is
// how live writes stayed broken from the first version while the tests passed.
const ROOT = path.join(__dirname, '..');
const NO_CLAUDE = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|STRIPE)/.test(k)));

function session(settings) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stripe it's "));
  const envFile = path.join(dir, 'session.sh');
  const registry = path.join(dir, 'my accounts.json');
  fs.writeFileSync(registry, JSON.stringify({accounts: {idd: {type: 'standalone', live_secret_key: 'op://V/I/f'}}}));
  // Hooks get the plugin's folder and settings. Bash commands get neither.
  const shared = Object.assign({}, NO_CLAUDE, {HOME: dir, USERPROFILE: dir, CLAUDE_CODE_SESSION_ID: 'live-flow'});
  const hookEnv = Object.assign({}, shared, {CLAUDE_PLUGIN_DATA: path.join(dir, 'data'), CLAUDE_ENV_FILE: envFile,
    CLAUDE_PLUGIN_OPTION_ACCOUNTS_FILE: registry, CLAUDE_PLUGIN_OPTION_DEFAULT_ACCOUNT: 'idd'}, settings);
  const start = require('../hooks/hooks.json').hooks.SessionStart[0].hooks[1];
  const started = spawnSync(start.command, start.args.map((x) => x.replace('${CLAUDE_PLUGIN_ROOT}', ROOT)), {env: hookEnv, encoding: 'utf8'});
  assert.equal(started.status, 0, started.stderr);
  const [, value] = fs.readFileSync(envFile, 'utf8').match(/^\nexport STRIPE_X_ENV='([^]*)'\n$/);
  const bashEnv = Object.assign({}, shared, {STRIPE_X_ENV: value.replaceAll(`'"'"'`, "'")});
  return {
    dir, envFile,
    guard: (args) => JSON.parse(spawnSync(process.execPath, [path.join(ROOT, 'hooks', 'pretooluse-stripe-guard.js')], {env: hookEnv, encoding: 'utf8',
      input: JSON.stringify({session_id: 'live-flow', hook_event_name: 'PreToolUse', tool_name: 'Bash', permission_mode: 'default',
        tool_input: {command: 'stripe-x ' + args}})}).stdout),
    engine: (args, extra) => spawnSync(process.execPath, [path.join(ROOT, 'bin', 'stripe-x')].concat(args.split(' ')), {env: Object.assign({}, bashEnv, extra), encoding: 'utf8'}),
  };
}

test('a live write goes from the prompt to the engine: arm, preview, and then only what was approved', () => {
  const s = session();
  const step = (args) => {
    assert.equal(s.guard(args).hookSpecificOutput.permissionDecision, 'ask', args);
    return s.engine(args);
  };
  const refund = 'refunds create --account idd --live --data charge=ch_1';
  assert.equal(s.engine(refund + ' --arm-live').status, 15, 'no prompt, no arming');
  const arm = step(refund + ' --arm-live');
  assert.equal(arm.status, 14, arm.stdout);
  const preview = step(refund);
  assert.equal(preview.status, 10, preview.stdout);
  assert.match(preview.stdout, /account: idd\nmode: LIVE/);
  assert.equal(s.engine(refund + ' --confirm').status, 15, 'the preview does not approve the refund');
  // Approved, so the engine goes on to the secret. There is no 1Password here, so it stops there.
  const go = Object.assign({}, {PATH: s.dir});
  assert.equal(s.guard(refund + ' --confirm').hookSpecificOutput.permissionDecision, 'ask');
  const execute = s.engine(refund + ' --confirm', go);
  assert.equal(execute.status, 1);
  assert.match(execute.stdout, /1Password|\bop\b/);
  assert.equal(s.engine(refund + ' --confirm', go).status, 15, 'one approval runs once');
});

test('the bulk_threshold setting reaches the engine', () => {
  const bulk = 'customers del --bulk-ids cus_1,cus_2';
  assert.equal(session().engine(bulk).status, 10);
  assert.equal(session({CLAUDE_PLUGIN_OPTION_BULK_THRESHOLD: '1'}).engine(bulk).status, 11);
});

test('the settings survive a real shell', {skip: process.platform === 'win32'}, () => {
  const s = session();
  fs.writeFileSync(s.envFile, 'export OTHER=1' + fs.readFileSync(s.envFile, 'utf8'));  // another plugin's hook, with no newline at its end
  const r = spawnSync('/bin/sh', ['-c', '. "$F" && "$NODE" "$ENGINE" customers create'], {encoding: 'utf8',
    env: Object.assign({}, NO_CLAUDE, {HOME: s.dir, F: s.envFile, NODE: process.execPath, ENGINE: path.join(ROOT, 'bin', 'stripe-x')})});
  assert.match(r.stdout, /account: idd\nmode: TEST/, r.stderr);
});
