'use strict';
// Where the guard hook and the engine meet. They are separate processes, so
// both must get the same folder and the same session from their environment.
const os = require('node:os');
const path = require('node:path');

function stateDir(env) {
  return path.join(env.CLAUDE_PLUGIN_DATA || path.join(env.HOME || os.homedir(), '.claude'), 'stripe-x');
}

// Claude Code gives hooks and Bash commands the same CLAUDE_CODE_SESSION_ID. A
// plain terminal has none, so there the shell that runs the commands is the session.
// Unsafe filename characters go, so a crafted id cannot leave the folder.
function sessionId(env) {
  return String(env.CLAUDE_CODE_SESSION_ID || 'terminal-' + process.ppid).replace(/[^A-Za-z0-9_-]/g, '_');
}

module.exports = {stateDir, sessionId};
