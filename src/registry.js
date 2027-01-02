'use strict';
const {scrubSecrets} = require('./errors');
const fs = require('node:fs');
const path = require('node:path');
const {assertRefAcceptable} = require('./secrets');
const {stateDir} = require('./session');

function resolveRegistryPath(opts, env) {
  if (opts && opts.flag) return opts.flag;
  if (env.STRIPE_X_ACCOUNTS_FILE) return env.STRIPE_X_ACCOUNTS_FILE;
  if (env.CLAUDE_PLUGIN_OPTION_ACCOUNTS_FILE) return env.CLAUDE_PLUGIN_OPTION_ACCOUNTS_FILE;
  return path.join(stateDir(env), 'accounts.json');
}

function loadRegistry(p, env) {
  let raw;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') {
      throw new Error('Accounts registry not found at ' + p + '. Run /stripe:stripe-setup.');
    }
    throw new Error('Cannot read accounts registry at ' + p + ': ' + e.message);
  }
  let reg;
  try {
    reg = JSON.parse(raw);
  } catch (e) {
    throw new Error('Accounts registry at ' + p + ' is not valid JSON: ' + scrubSecrets(e.message));
  }
  if (!reg || typeof reg.accounts !== 'object' || reg.accounts === null || Array.isArray(reg.accounts)) {
    throw new Error('Accounts registry must contain an "accounts" object.');
  }
  for (const name of Object.keys(reg.accounts)) {
    const acct = reg.accounts[name];
    if (!acct || typeof acct !== 'object') {
      throw new Error('Account "' + name + '" must be an object.');
    }
    // Connect accounts carry no keys of their own; their platform is
    // validated on its own pass through this loop.
    if (acct.type === 'connect') continue;
    if (acct.test_secret_key !== undefined) {
      assertRefAcceptable(acct.test_secret_key,
        {field: 'test_secret_key', account: name, live: false});
    }
    if (acct.live_secret_key !== undefined) {
      assertRefAcceptable(acct.live_secret_key,
        {field: 'live_secret_key', account: name, live: true});
    }
  }
  if (env && env.CLAUDE_PLUGIN_OPTION_DEFAULT_ACCOUNT) reg.default_account = env.CLAUDE_PLUGIN_OPTION_DEFAULT_ACCOUNT;
  return reg;
}

module.exports = {resolveRegistryPath, loadRegistry};
