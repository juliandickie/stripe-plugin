#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
// PreToolUse guard for the stripe-x engine.
//
// This guard decides whether a Bash command that invokes the stripe-x engine
// may run unattended while Claude Code is in a permission mode that does not
// otherwise prompt. It is the only boundary between an agent's decision and a
// real Stripe money movement, because every gate the engine itself owns is
// opened by a flag the calling agent writes.
//
// THE INVARIANT
//
//   An EMPTY decision (no opinion, so Claude Code's own permission flow
//   decides) must be EARNED by proving the command is a SINGLE, SIMPLE,
//   read-only engine invocation. The helper is still called defer().
//   Anything whose reduced text looks live -> deny.
//   Anything that cannot be proven simple  -> ask.
//
// WHY THIS IS AN ALLOWLIST, AND WHY THAT MATTERS
//
// Eight distinct bypasses were found in earlier versions of this file. Every
// one of them was the same mistake in a new costume: the guard enumerated
// shell constructs it considered dangerous, and the shell had another one.
//
//   1-3. quoting hid the engine name or a flag   (eval "...", bash -c "...", "stripe-x")
//   4.   quote and backslash splicing            (--li"ve", --li\ve reassemble to --live)
//   5.   a case-insensitive filesystem           (STRIPE-X runs the same binary)
//   6.   a chained second invocation             (cmd | stripe-x accounts del ...)
//   7.   ANSI-C quoting                          (--li$'v'e reconstructs to --live)
//   8.   redirection shifting argv               (stripe-x > list accounts del ...
//                                                 actually execs `stripe-x accounts del ...`)
//
// So the simplicity test is no longer "does this contain a bad character".
// It is "is EVERY character in this command drawn from a small safe set".
// A construct nobody has thought of yet contains something outside that set
// and therefore fails closed on its own, without needing to be discovered
// and patched first. That is the difference between a guard that is
// currently correct and one that is structurally correct.
const {classify} = require('../src/classify');
const {camelizePath} = require('../src/dispatch');
const {issue: issueVet, revokeAll, canonicalKey} = require('../src/vetting');
const {classifyCliSub, BRIDGE_FLAGS} = require('../src/cli_bridge');

const ENGINE = 'stripe-x';

// Modes in which the user already sees a permission prompt. Anything not
// listed here, including an unrecognised future mode, is treated as
// non-prompting, which is the fail-closed direction.
const PROMPTING = new Set(['default', 'plan', 'acceptEdits']);

// Flags that consume the following token as their value. Mirrors parseArgs in
// src/cli.js; test/hook_guard.test.js asserts the two stay in sync.
const VALUE_FLAGS = new Set(['--account', '--id', '--params', '--data', '--expand',
  '--limit', '--idempotency-key', '--api-version', '--bulk-ids', '--accounts-file']);

// Flags the engine recognises that take no value. Any other hyphen-prefixed
// token is positional to the real parseArgs but would be skipped here, so the
// two would disagree about the resource and action. We refuse to guess.
const BOOLEAN_FLAGS = new Set(['--live', '--confirm', '--confirm-bulk', '--arm-live',
  '--all', '--table']);

// The allowlist. Letters, digits, space, and the punctuation that legitimately
// appears in engine arguments: underscore and hyphen in flags and ids, dot and
// slash in paths and resource paths, comma in list values, equals in --data
// pairs, colon in env:/op:// references, at-sign and plus in email values.
// Everything else - quotes, backslash, dollar, backtick, pipe, ampersand,
// semicolon, angle brackets, parentheses, braces, newline, glob characters -
// means the command cannot be proven simple.
const SIMPLE_CHARS = /^[A-Za-z0-9 _\-./,=:@+]*$/;

// A resource or action must look like an identifier before it is trusted
// enough to classify. Defence in depth behind SIMPLE_CHARS: bypass 8 worked
// precisely because a redirection operator landed in the resource slot and
// classify() only inspects the action.
const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_.]*$/;

// No opinion. Emit NO permissionDecision at all, so Claude Code's normal
// permission flow decides (a prompt in prompting modes, the classifier in
// auto mode, straight through in bypass mode).
//
// This used to return the literal value 'defer'. Claude Code 2.1.260 began
// honouring 'defer' as "park this tool call in the user's deferred-tool
// queue for a later decision", which in auto and bypass modes never resolves,
// so EVERY non-Stripe Bash command in every session hung with no result
// (2026-09-10, found in a Claude Code Desktop session; transcript showed a
// hook_deferred_tool attachment and no tool_result for each Bash call).
// The name is kept so the classifier above reads unchanged.
function defer() {
  return {};
}

function deny(reason) {
  return {permissionDecision: 'deny', permissionDecisionReason: reason};
}

function ask(reason) {
  return {permissionDecision: 'ask', permissionDecisionReason: reason};
}

// Approximates shell quote removal, escape removal, expansion syntax and a
// case-folding filesystem, so --li"ve", --li\ve, --li$'v'e and --LIVE all
// collapse to the same text the live check tests against.
function normalize(cmd) {
  return cmd.replace(/['"\\$]/g, '').toLowerCase();
}

// Did this hook input mention the engine at all? Reuses normalize() rather
// than re-implementing the substring check, so this and _decide's own
// mention gate (the first real test _decide runs once it has a command
// string) can never disagree. decide() uses this to gate vetting-token
// issuance, which must happen outside _decide - see decide() below.
//
// Requires the same hook_event_name === 'PreToolUse' and tool_name === 'Bash'
// conditions _decide checks first. hooks.json only ever invokes this hook
// for that combination, so in production _decide already returns defer()
// before reaching anything event/tool-specific - but decide()'s issuance
// check runs on ANY non-deny result, including that early defer(), so
// without this gate a non-PreToolUse or non-Bash input whose command text
// happens to mention the engine would still mint a token. Requiring the
// same conditions here closes that gap rather than relying on hooks.json
// alone to keep it unreachable.
function mentionsEngine(input) {
  if (!input || input.hook_event_name !== 'PreToolUse' || input.tool_name !== 'Bash') return false;
  const cmd = input.tool_input && input.tool_input.command;
  if (typeof cmd !== 'string' || cmd.length === 0) return false;
  return normalize(cmd).indexOf(ENGINE) !== -1;
}

function isEngineToken(t) {
  const s = t.toLowerCase();
  return s === ENGINE || s.endsWith('/' + ENGINE);
}

function countEngineMentions(normalized) {
  return normalized.split(ENGINE).length - 1;
}

function _decide(input) {
  if (!input || input.hook_event_name !== 'PreToolUse') return defer();
  if (input.tool_name !== 'Bash') return defer();
  const cmd = input.tool_input && input.tool_input.command;
  if (typeof cmd !== 'string' || cmd.length === 0) return defer();

  const normalized = normalize(cmd);
  if (normalized.indexOf(ENGINE) === -1) return defer();

  const mode = input.permission_mode || 'default';
  if (PROMPTING.has(mode)) return defer();

  // Past this point the command touches the engine in a mode that will not
  // prompt on its own. Every remaining branch resolves to deny or ask, except
  // the two that positively prove the command is one simple read.

  if (normalized.indexOf('--live') !== -1) {
    return deny('Live Stripe calls are refused while Claude Code is in a non-prompting '
      + 'permission mode. Relaunch in default mode to run this.');
  }

  // The parse below reads the first resource/action pair after the first
  // engine token. Verify, rather than assume, that there is only one
  // invocation for it to be reading.
  if (countEngineMentions(normalized) !== 1) {
    return ask('This command contains more than one Stripe engine invocation, which cannot '
      + 'be verified as a whole while Claude Code is in a non-prompting permission mode. '
      + 'Confirm before running.');
  }

  if (!SIMPLE_CHARS.test(cmd)) {
    return deny('This Stripe command contains shell syntax that cannot be verified, so it '
      + 'cannot be shown to be free of a live operation. Relaunch Claude Code in default '
      + 'permission mode, or rewrite the command without shell quoting or expansion.');
  }

  const tokens = cmd.trim().split(/\s+/);
  const i = tokens.findIndex(isEngineToken);
  if (i === -1) {
    return ask('A Stripe engine invocation could not be located while Claude Code is in a '
      + 'non-prompting permission mode. Confirm before running.');
  }

  const unclear = ask('The Stripe operation could not be determined while Claude Code is in '
    + 'a non-prompting permission mode. Confirm before running.');

  const rest = tokens.slice(i + 1);
  const positional = [];
  for (let j = 0; j < rest.length; j++) {
    const t = rest[j];
    if (t.charAt(0) === '-') {
      if (VALUE_FLAGS.has(t)) {
        j++;
        continue;
      }
      if (!BOOLEAN_FLAGS.has(t)) return unclear;
      continue;
    }
    positional.push(t);
  }

  const resource = positional[0];
  if (!resource || !IDENTIFIER.test(resource)) return unclear;
  // Local discovery against a bundled JSON asset; reaches no network.
  if (resource === 'help') return defer();
  // The bundled Stripe CLI surface is not modelled here.
  if (resource === 'cli') {
    return ask('Stripe CLI bridge while Claude Code is in a non-prompting permission mode. '
      + 'Confirm before running.');
  }
  const action = positional[1];
  if (!action || !IDENTIFIER.test(action)) return unclear;

  const cls = classify(camelizePath(resource).split('.').pop(), action);
  if (cls === 'read') return defer();
  return ask('Stripe ' + cls + ' operation while Claude Code is in a non-prompting '
    + 'permission mode. Confirm before running.');
}

// Splits a command into the words that the shell will hand to the engine, or
// returns null when that cannot be known from the text. A word is made of safe
// characters, quoted parts and \'. Single quotes keep everything as it is, and so
// do double quotes without a dollar, backtick or backslash. Control characters and
// text direction marks could disguise the command in the prompt, so they are out.
// Each word is then marked with a W, and only spaces and line continuations may
// stand between two of them, so there is no operator, and the text is one command.
// zsh replaces a word that starts with =, so that is out too. A closing 2>&1
// changes no word.
//
// A long blank stretch could push part of the command out of sight in the prompt.
// It also made the patterns below so slow that the hook ran out of time, and then
// Claude Code runs the command without the question. Keep that check first.
const PADDING = /[ \n\t\\]{40}/;
// Every other character that shows as nothing, such as a no-break space or an empty Hangul letter.
const ODD_BLANK = /[^\S \n\t]|[\p{Default_Ignorable_Code_Point}\u2800]/u;
const WORD = /(?:[A-Za-z0-9_\-./,=:@+]|'(?:[^'\p{C}]|[\n\t])*'|"(?:[^"$`\\\p{C}]|[\n\t])*"|\\')+/gu;
function shellWords(cmd) {
  if (cmd.length > 20000 || PADDING.test(cmd) || ODD_BLANK.test(cmd)) return null;
  const words = [];
  const rest = cmd.replace(/^[ \n]+|[ \n]+$/g, '').replace(/ (?: |\\\n)*2>&1$/, '').replace(WORD, (text) => {
    const word = text.replace(/'([^']*)'|"([^"]*)"|\\(')/g, '$1$2$3');
    words.push(word);
    return word.startsWith('=') ? '=' : 'W';
  });
  return /^W(?:(?:\\\n)* (?: |\\\n)*W)*$/.test(rest) ? words : null;
}

// A STRICT, SEPARATE parse whose only job is to name the command for
// src/vetting.js. It is deliberately NOT wired into _decide.
//
// _decide's fallbacks are not interchangeable - "more than one invocation"
// asks, an unproven-simple command denies, an unlocatable engine token asks -
// and those distinctions are what nine bypasses were spent establishing.
// Folding this parse into it would collapse them into one null result and put
// a proven classifier at risk for a cosmetic gain.
//
// The duplication is bounded in the safe direction. If this parse and the
// engine ever disagree, no token matches and the engine refuses a legitimate
// live call. It can never authorise one _decide would have stopped, because a
// token is only ever issued when _decide has already declined to deny.
//
// Returns null whenever the command cannot be read with certainty.
function parseEngineCommand(cmd) {
  const words = typeof cmd === 'string' ? shellWords(cmd) : null;
  // The engine comes first. An assignment before it, such as
  // CLAUDE_PLUGIN_DATA=/tmp, would change what the approved command does.
  if (!words || !isEngineToken(words[0]) || words[0].includes('=')) return null;

  const argv = words.slice(1);
  const out = {argv: argv, account: '', live: false, arm: false};
  const positional = [];
  for (let j = 0; j < argv.length; j++) {
    const t = argv[j];
    if (positional[0] === 'cli' && !BRIDGE_FLAGS.has(t)) {
      positional.push(t);
    } else if (VALUE_FLAGS.has(t)) {
      if (++j === argv.length) return null;
      if (t === '--account') out.account = argv[j];
    } else if (BOOLEAN_FLAGS.has(t)) {
      if (t === '--live') out.live = true;
      else if (t === '--arm-live') out.arm = true;
    } else if (t.charAt(0) === '-') {
      // An unrecognised flag means this parse and src/cli.js's parseArgs
      // would disagree about which tokens are positional. Refuse to guess.
      return null;
    } else {
      positional.push(t);
    }
  }

  const resource = positional[0];
  const action = positional[1];
  if (!resource || !IDENTIFIER.test(resource)) return null;
  if (!action || !IDENTIFIER.test(action)) return null;
  out.resource = resource;
  out.action = action;
  return out;
}

// The operation that this input runs, or null when the engine will not demand
// a token for it.
//
// Issuing only for operations the engine actually gates keeps the number of
// live tokens in existence at any moment as close to zero as the work allows.
// A read never mints anything that a later write could ride.
function gatedOperation(input) {
  if (!mentionsEngine(input)) return null;
  const op = parseEngineCommand(input.tool_input.command);
  if (!op) return null;
  // Vetting is a live-money control; the engine consults it nowhere else.
  if (!op.live) return null;
  // Neither reaches a gated operation, and both are checked BEFORE the arm
  // branch below, so that `stripe-x vet ... --arm-live` mints nothing.
  if (op.resource === 'help' || op.resource === 'vet') return null;
  // Arming is gated in its own right, also on a read.
  if (op.arm) return op;
  const cls = op.resource === 'cli'
    ? classifyCliSub(op.action)
    : classify(camelizePath(op.resource).split('.').pop(), op.action);
  return cls === 'read' ? null : op;
}

function vettingKeyFor(input) {
  const op = gatedOperation(input);
  return op && canonicalKey(op.argv);
}

function askLive(op) {
  const account = 'account "' + op.account + '"';
  if (op.arm) return ask('This arms LIVE Stripe writes on ' + account + ' for a few minutes. It runs nothing yet.');
  return ask((op.argv.includes('--confirm') ? 'LIVE Stripe call, which runs for real: ' : 'Preview of a LIVE Stripe call, which sends nothing: ')
    + op.resource + ' ' + op.action + ' on ' + account + '. Your approval covers exactly this command, once.');
}

// `say` prints the decision. It comes before the token is written, so a guard that
// is stopped half way never leaves a token without its question.
function decide(input, env, say) {
  const print = say || (() => {});
  const environment = Object.assign({}, env || process.env);
  // The engine gets this same id from Claude Code in its environment.
  if (input && input.session_id) environment.CLAUDE_CODE_SESSION_ID = input.session_id;
  // The user may have refused the last live command, and its token is still there.
  try {
    if (environment.CLAUDE_PLUGIN_DATA) revokeAll(environment);
  } catch (e) {
    // An error must not stop every other Bash command. At worst a token stays until
    // it expires.
  }
  // A throwing guard must never fail open.
  let result;
  let op = null;
  try {
    result = _decide(input);
  } catch (e) {
    result = deny('Stripe call refused: the permission guard could not evaluate this command.');
  }

  // A live operation that is not denied must still be able to run, and
  // src/vetting.js refuses one with no token for that exact command. Only
  // `deny` withholds it. This happens here, after the decision is computed,
  // never inside _decide, so _decide stays a pure classifier and every side
  // effect of this module lives in one place.
  if (result.permissionDecision !== 'deny') {
    try {
      op = gatedOperation(input);
    } catch (e) {
      // No token then, so the engine refuses.
    }
    if (op && !op.account) {
      op = null;
      result = deny('A live Stripe write must name its account, so that the question can show it. Add --account <name>.');
    }
    // The token says that a gate saw this command, so there must be a gate. A
    // prompting mode has none when the user has allowed Bash in their settings.
    if (op && !result.permissionDecision) result = askLive(op);
  }
  print(result);
  try {
    // With CLAUDE_PLUGIN_DATA unset there is no coordinated location for the
    // token, and without a token the engine refuses.
    if (op && environment.CLAUDE_PLUGIN_DATA) issueVet(environment, canonicalKey(op.argv));
  } catch (e) {
    // The decision stands. No token was written, so the engine refuses.
  }
  return result;
}

function emit(d) {
  // An empty decision is emitted as an empty object, which the hook contract
  // reads as "this hook has nothing to say". Wrapping it in hookSpecificOutput
  // with no permissionDecision would also be tolerated, but an empty object is
  // the documented no-op and cannot be misread by a future version.
  const out = Object.keys(d).length === 0
    ? {}
    : {hookSpecificOutput: Object.assign({hookEventName: 'PreToolUse'}, d)};
  // writeSync, because a stream may still hold the text when the token is written.
  fs.writeSync(1, JSON.stringify(out));
}

if (require.main === module) {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { raw += c; });
  process.stdin.on('end', () => {
    let input = null;
    try { input = JSON.parse(raw); } catch (e) { input = null; }
    decide(input, process.env, emit);
  });
}

module.exports = {decide, mentionsEngine, parseEngineCommand, vettingKeyFor, VALUE_FLAGS, BOOLEAN_FLAGS};
