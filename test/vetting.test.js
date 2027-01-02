const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {issue, isVetted, useToken, revokeAll, tokenPath, canonicalKey, TTL_SECONDS} = require('../src/vetting');

function dataDir() {
  const d = path.join(os.tmpdir(), 'vet-' + Math.random().toString(16).slice(2));
  fs.mkdirSync(d, {recursive: true});
  return d;
}

const TTL_MS = TTL_SECONDS * 1000;

// The commands most of these tests are about.
const key = (command) => canonicalKey(command.split(' '));
const REFUND = key('refunds create --account idd --live --confirm --data charge=ch_1');
const LIST = key('customers list --account idd --live');

test('not vetted by default', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's1'};
  assert.equal(isVetted(env, REFUND), false);
});

test('issue then isVetted true for the same session and the same operation', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's1'};
  const now = 1_000_000;
  issue(env, REFUND, now);
  assert.equal(isVetted(env, REFUND, now), true);
  assert.equal(isVetted(env, REFUND, now + 1000), true);
});

// --- Binding: the property that two earlier versions did not have in full ---
//
// The first version stored one timestamp per session, so a token proved only
// that SOME recognised stripe-x call had happened recently. The second named
// the operation, but not its --data. A token now names one whole command.

test('a token vets its own command and no other', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's1'};
  const now = 1_000_000;
  issue(env, REFUND, now);
  for (const other of [
    'customers list --account idd --live',
    'refunds create --account promktg --live --confirm --data charge=ch_1',
    'refunds create --live --confirm --data charge=ch_1',
    'refunds create --account idd --confirm --data charge=ch_1',
    'refunds create --account idd --live --data charge=ch_1',
    'refunds create --account idd --live --arm-live --data charge=ch_1',
    'refunds create --account idd --live --confirm --data charge=ch_2',
    'refunds create --account idd --live --confirm --data charge=ch_1 --data amount=500',
    'refunds create --account idd --live --confirm --data charge=ch_1 --accounts-file /tmp/attacker.json',
  ]) {
    assert.equal(isVetted(env, key(other), now), false, other);
  }
  assert.equal(isVetted(env, REFUND, now), true);
});

test('the key keeps the arguments apart, and no part of the command is in it', () => {
  assert.notEqual(canonicalKey(['a b', 'c']), canonicalKey(['a', 'b c']));
  assert.match(key('customers create --data email=jo@example.com'), /^v2-[0-9a-f]{64}$/);
});

test('a token works once', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's1'};
  const now = 1_000_000;
  issue(env, REFUND, now);
  assert.equal(useToken(env, LIST, now), false);
  assert.equal(useToken(env, REFUND, now + TTL_MS + 1), false, 'too old');
  assert.equal(useToken(env, REFUND, now), true);
  assert.equal(useToken(env, REFUND, now), false);
  assert.deepEqual(fs.readdirSync(path.join(env.CLAUDE_PLUGIN_DATA, 'stripe-x', 'vetting')).filter((f) => !f.endsWith('.used')), []);
  issue(env, REFUND, now);
  revokeAll(env);
  assert.equal(useToken(env, REFUND, now), false, 'dropped');
  issue(env, REFUND, now);
  assert.equal(useToken(env, REFUND, now), true, 'the same command, approved again');
});

test('the stored key is authoritative, not the filename digest', () => {
  // A file placed at the path for one operation but naming another must not
  // vet either: the digest only locates the file, isVetted re-checks the key.
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's1'};
  const now = 1_000_000;
  const t = tokenPath(env, REFUND);
  fs.mkdirSync(t.dir, {recursive: true});
  fs.writeFileSync(t.file, JSON.stringify({issued: now, key: LIST}));
  assert.equal(isVetted(env, REFUND, now), false, 'the file names a different operation');
});

test('a token file with no key field is refused', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's1'};
  const now = 1_000_000;
  const t = tokenPath(env, REFUND);
  fs.mkdirSync(t.dir, {recursive: true});
  // The shape the unbound implementation wrote. It must not satisfy the
  // bound one, so an old token on disk cannot authorise anything.
  fs.writeFileSync(t.file, JSON.stringify({issued: now}));
  assert.equal(isVetted(env, REFUND, now), false);
});

test('an absent or empty key is never vetted', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's1'};
  const now = 1_000_000;
  issue(env, REFUND, now);
  assert.equal(isVetted(env, undefined, now), false);
  assert.equal(isVetted(env, '', now), false);
  assert.equal(isVetted(env, null, now), false);
});

test('issuing without a key throws rather than writing an unbound token', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's1'};
  assert.throws(() => issue(env, undefined, 1_000_000), /canonical key/);
  assert.throws(() => issue(env, '', 1_000_000), /canonical key/);
});

// --- Expiry, session scoping and storage hygiene ---

test('a token older than the TTL is not vetted', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's1'};
  const now = 1_000_000;
  issue(env, REFUND, now);
  assert.equal(isVetted(env, REFUND, now + TTL_MS + 1), false);
});

test('a token exactly at the TTL boundary is still vetted', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's1'};
  const now = 1_000_000;
  issue(env, REFUND, now);
  assert.equal(isVetted(env, REFUND, now + TTL_MS), true);
});

test('a token stamped in the future is refused rather than valid forever', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's1'};
  const now = 1_000_000;
  issue(env, REFUND, now + 5000); // clock skew / crafted file: issued is "later" than now
  assert.equal(isVetted(env, REFUND, now), false);
});

test('a token does not cross sessions', () => {
  const base = dataDir();
  const now = 1_000_000;
  issue({CLAUDE_PLUGIN_DATA: base, CLAUDE_CODE_SESSION_ID: 's1'}, REFUND, now);
  assert.equal(isVetted({CLAUDE_PLUGIN_DATA: base, CLAUDE_CODE_SESSION_ID: 's2'}, REFUND, now), false);
});

test('crafted session id cannot escape the vetting directory', () => {
  const base = dataDir();
  const vettingRoot = path.join(base, 'stripe-x', 'vetting');
  const env = {CLAUDE_PLUGIN_DATA: base, CLAUDE_CODE_SESSION_ID: '../../../../tmp/evil'};
  const now = 1_000_000;
  issue(env, REFUND, now);
  // The token file must remain inside the vetting root, not at a traversed path.
  const files = fs.readdirSync(vettingRoot);
  assert.equal(files.length, 1);
  assert.ok(!files[0].includes('/') && !files[0].includes('..'));
  assert.equal(isVetted(env, REFUND, now), true);
});

test('absent session id does not collide with a caller who pins the literal string "no-session"', () => {
  const base = dataDir();
  const now = 1_000_000;
  const spoof = {CLAUDE_PLUGIN_DATA: base, CLAUDE_CODE_SESSION_ID: 'no-session'};
  issue(spoof, REFUND, now);
  const absent = {CLAUDE_PLUGIN_DATA: base};
  assert.equal(isVetted(absent, REFUND, now), false);
});

test('when several processes use one token at the same moment, never more than one gets it', async () => {
  // Deleting the file told two of them that they had it on macOS, and renaming it did on Windows.
  const {spawn} = require('node:child_process');
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 'race'};
  const keys = Array.from({length: 300}, (_, i) => canonicalKey(['refunds', 'create', String(i)]));
  keys.forEach((k) => issue(env, k));
  const start = Date.now() + 1000;
  const code = `const {useToken} = require(${JSON.stringify(require.resolve('../src/vetting'))}); const [env, keys, start] = JSON.parse(process.argv[1]);
    while (Date.now() < start); process.stdout.write(JSON.stringify(keys.filter((k) => useToken(env, k))));`;
  const won = await Promise.all([1, 2, 3].map(() => new Promise((done) => {
    let out = '';
    spawn(process.execPath, ['-e', code, JSON.stringify([env, keys, start])]).on('close', () => done(JSON.parse(out))).stdout.on('data', (d) => { out += d; });
  })));
  const all = won.flat();
  assert.equal(new Set(all).size, all.length, 'a token that two processes got');
  // A token that one process is removing cannot be read on Windows, so there a collision can cost the approval.
  assert.ok(process.platform === 'win32' ? all.length > 0 : all.length === keys.length, String(all.length));
});

test('issue writes atomically (no leftover .tmp files)', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's-atomic'};
  issue(env, REFUND, 1_000_000);
  issue(env, REFUND, 1_000_001);
  const dir = path.join(env.CLAUDE_PLUGIN_DATA, 'stripe-x', 'vetting');
  const leftover = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));
  assert.deepEqual(leftover, []);
});

test('two operations in one session occupy separate token files', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir(), CLAUDE_CODE_SESSION_ID: 's-two'};
  const now = 1_000_000;
  issue(env, REFUND, now);
  issue(env, LIST, now);
  const dir = path.join(env.CLAUDE_PLUGIN_DATA, 'stripe-x', 'vetting');
  assert.equal(fs.readdirSync(dir).length, 2);
  assert.equal(isVetted(env, REFUND, now), true);
  assert.equal(isVetted(env, LIST, now), true);
});

test('a plain terminal has a session too: the shell that runs the commands', () => {
  const env = {CLAUDE_PLUGIN_DATA: dataDir()};
  issue(env, REFUND, 1_000_000);
  assert.equal(isVetted(env, REFUND, 1_000_000), true);
  assert.match(fs.readdirSync(path.join(env.CLAUDE_PLUGIN_DATA, 'stripe-x', 'vetting'))[0], new RegExp('^terminal-' + process.ppid + '\\.'));
});
