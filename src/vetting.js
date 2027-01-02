'use strict';
// Vetting tokens - proof that THIS live command was seen by a permission gate.
//
// WHY THIS EXISTS
//
// The PreToolUse guard classifies a Bash command by reading its text. That
// works until the shell assembles the command at runtime. `A=stri; B=pe-x;
// $A$B refunds create --live` contains no literal "stripe-x" anywhere, so no
// text classifier can recognise it, and the guard correctly-but-uselessly
// has no opinion. Eight earlier bypasses were shapes that could be patched.
// That one cannot be, short of implementing a shell.
//
// So the engine stops relying on the guard to RECOGNISE danger, and instead
// requires positive proof that a permission gate saw this exact command:
//
//   A live mutating or destructive operation requires a vetting token
//   BOUND TO THE WHOLE COMMAND. No matching token means refusal.
//
// WHAT "BOUND" MEANS
//
// A token is filed under canonicalKey(argv), a digest of every argument in
// order. The guard computes it from the command text, the engine from its own
// argv. So an approval covers the account, the target, every --data field,
// --confirm, and every argument of a `cli` call. Change one and there is no
// token. A command that the guard could not read has no token either.
//
// Two earlier versions bound less. The first stored one timestamp per session,
// so any recent read kept it warm. The second named the operation but not its
// --data or its `cli` arguments, so an approved refund of ch_1 also covered
// ch_2. Do not go back to listing the fields that matter.
//
// Where the two sides disagree about a key, the engine refuses. Divergence
// therefore costs a false refusal, never a false authorisation.
//
// A token works once and expires after TTL_SECONDS.
//
// Tokens come from exactly two places:
//   1. The PreToolUse guard, whenever it reads a stripe-x command that the
//      engine will gate, and does not deny it. It always asks the user then.
//      The token is written before the user answers, because no hook runs
//      after an approval. So the guard first drops the unused tokens of the
//      session, whenever Claude starts a shell command, a skill or a subagent, and a later
//      command cannot use the token of one that the user refused. Two commands
//      at the same moment can therefore cost a false refusal, also when one of
//      them comes from a subagent.
//   2. `stripe-x vet <the whole command>`, which requires a TTY. Claude Code's
//      Bash tool has no controlling terminal, so an agent cannot mint a token
//      this way, while a human at a terminal can. Treat the TTY requirement as
//      a presence heuristic rather than proof of a human: `script`, `expect`
//      and Python's `pty` all defeat it.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {stateDir, sessionId} = require('./session');

// For a token, and for live arming too.
const TTL_SECONDS = 300;

// Bumped if the key's meaning ever changes, so tokens minted by an older build
// can never satisfy a newer one.
const KEY_VERSION = 'v2';

// The one definition of "which command is this", imported by both the guard
// and the engine so the two cannot drift into separate opinions. A digest, so
// that no customer data from the command is left in a file.
function canonicalKey(argv) {
  return KEY_VERSION + '-' + crypto.createHash('sha256').update(JSON.stringify(argv)).digest('hex');
}

function tokenPath(env, key) {
  const dir = path.join(stateDir(env), 'vetting');
  if (typeof key !== 'string' || key.length === 0) {
    throw new Error('vetting: a token path requires a canonical key');
  }
  return {dir: dir, file: path.join(dir, sessionId(env) + '.' + key + '.json')};
}

// `now` is injectable so tests can exercise expiry without sleeping. A time in
// the future is not fresh, so a clock skew or a crafted file cannot mint a
// permanent approval.
function isFresh(stamp, now) {
  const at = typeof now === 'number' ? now : Date.now();
  return Number.isFinite(stamp) && stamp <= at && at - stamp <= TTL_SECONDS * 1000;
}

function issue(env, key, now) {
  const t = tokenPath(env, key);
  fs.mkdirSync(t.dir, {recursive: true});
  const stamp = typeof now === 'number' ? now : Date.now();
  const tmp = t.file + '.' + process.pid + '.' + stamp + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({issued: stamp, key: key, id: crypto.randomUUID()}));
  fs.renameSync(tmp, t.file);
  return stamp;
}

// The token for this command while it is valid, or null.
function readToken(env, key, now) {
  // A caller with no key has not identified a command, so it cannot have been
  // vetted for one. Fail closed rather than throwing into the money path.
  if (typeof key !== 'string' || key.length === 0) return null;
  try {
    const token = JSON.parse(fs.readFileSync(tokenPath(env, key).file, 'utf8'));
    return token.key === key && isFresh(token.issued, now) ? token : null;
  } catch (e) {
    return null;
  }
}

function isVetted(env, key, now) {
  return readToken(env, key, now) !== null;
}

// One approval runs once. Only one process can create a file that must not exist
// yet, so the marker decides between two that race for the same token. Do not take
// the token by deleting or renaming it: on macOS two processes can both be told that
// they deleted a file, and on Windows that they renamed it.
// shortcut: the empty markers stay, one for each live command that ran; sweep them if that is ever many
function useToken(env, key, now) {
  const token = readToken(env, key, now);
  if (!token) return false;
  const file = tokenPath(env, key).file;
  try {
    fs.writeFileSync(file + '.' + token.id + '.used', '', {flag: 'wx'});
  } catch (e) {
    return false;
  }
  try {
    fs.rmSync(file, {force: true});
  } catch (e) {
    // Windows refuses while another process reads it. The marker stops a second use.
  }
  return true;
}

// Drops every token of this session that nothing has used.
function revokeAll(env) {
  const dir = path.join(stateDir(env), 'vetting');
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith(sessionId(env) + '.') || name.endsWith('.used')) continue;
    try {
      fs.rmSync(path.join(dir, name), {force: true});
    } catch (e) {
      // Go on with the rest.
    }
  }
}

module.exports = {issue, isVetted, useToken, revokeAll, isFresh, tokenPath, canonicalKey, TTL_SECONDS, KEY_VERSION};
