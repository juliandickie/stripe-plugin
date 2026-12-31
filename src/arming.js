'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {stateDir, sessionId} = require('./session');
const {isFresh} = require('./vetting');

function tokenPath(env) {
  const dir = path.join(stateDir(env), 'arming');
  return {dir: dir, file: path.join(dir, sessionId(env) + '.json')};
}

// Account name to the time it was armed. A file from before arming expired holds
// a list instead, and nothing in a list is a fresh time, so it arms nothing.
function readArmed(env) {
  try {
    return JSON.parse(fs.readFileSync(tokenPath(env).file, 'utf8')).armed || {};
  } catch (e) {
    return {};
  }
}

function isArmed(account, env, now) {
  return isFresh(readArmed(env)[account], env, now);
}

function arm(account, env, now) {
  const t = tokenPath(env);
  fs.mkdirSync(t.dir, {recursive: true});
  const armed = Object.assign({}, readArmed(env), {[account]: typeof now === 'number' ? now : Date.now()});
  const tmp = t.file + '.' + process.pid + '.' + Date.now() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({armed: armed}));
  fs.renameSync(tmp, t.file);
}

module.exports = {isArmed, arm};
