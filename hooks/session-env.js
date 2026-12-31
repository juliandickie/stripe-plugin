#!/usr/bin/env node
'use strict';
// Claude Code gives a plugin's folder and settings to its hooks, and not to the
// commands in the Bash tool, which is where the engine runs. This passes them on,
// under one name of our own, because the Bash tool serves every other plugin too.
const fs = require('node:fs');
const NAMES = ['CLAUDE_PLUGIN_DATA', 'CLAUDE_PLUGIN_OPTION_ACCOUNTS_FILE',
  'CLAUDE_PLUGIN_OPTION_DEFAULT_ACCOUNT', 'CLAUDE_PLUGIN_OPTION_BULK_THRESHOLD'];

if (process.env.CLAUDE_ENV_FILE) {
  const value = JSON.stringify(Object.fromEntries(NAMES.map((n) => [n, process.env[n] || undefined])));
  fs.appendFileSync(process.env.CLAUDE_ENV_FILE, "export STRIPE_X_ENV='" + value.replace(/'/g, "'\\''") + "'\n");
}
