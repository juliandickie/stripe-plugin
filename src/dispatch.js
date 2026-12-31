'use strict';
const crypto = require('node:crypto');

function camelizePath(p) {
  return p.split('.').map((seg) =>
    seg.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase())
  ).join('.');
}

function resolveMethod(client, resourcePath, action) {
  const camel = camelizePath(resourcePath);
  const segs = camel.split('.');
  let node = client;
  for (const s of segs) {
    if (node == null || typeof node[s] === 'undefined') {
      throw new Error('Unknown Stripe resource path "' + resourcePath + '" (failed at "' + s + '").');
    }
    node = node[s];
  }
  if (typeof node[action] !== 'function') {
    throw new Error('Unknown action "' + camel + '.' + action + '". Check `stripe-x help ' + resourcePath + '`.');
  }
  return {fn: node[action].bind(node), resourceSegment: segs[segs.length - 1]};
}

// The SDK refuses a larger autoPagingToArray limit.
const AUTO_PAGE_CAP = 10000;

function genIdempotencyKey() {
  return 'stripex-' + crypto.randomUUID();
}

async function callStripe(client, resourcePath, action, req) {
  const r = resolveMethod(client, resourcePath, action);
  const fn = r.fn;
  // Shallow-copy so injecting expand never mutates the caller's req.params.
  const params = Object.assign({}, req.params || {});
  if (req.expand && req.expand.length) params.expand = req.expand;
  const options = Object.assign({}, req.options || {});
  if (action === 'create' && !options.idempotencyKey) {
    options.idempotencyKey = genIdempotencyKey();
  }

  // stripe-node's argument convention is uniform: collection operations take
  // (params, opts); operations on a specific resource take (id, params, opts).
  // list/search return a pageable. We discriminate instance vs collection by
  // whether the caller supplied an id (via --id). This is correct for the
  // entire surface with no per-action allowlist - including id-first actions
  // like paymentIntents.confirm and singletons like balance.retrieve (no id).
  const hasId = req.id !== undefined && req.id !== null && req.id !== '';
  if (hasId && fn.length <= 2) {
    throw new Error('Operation "' + resourcePath + '.' + action + '" does not take --id. Pass filters or fields as --data key=value.');
  }
  // A child object needs its parent's id as well: (parent, child, params, options).
  const ids = !hasId ? [] : fn.length >= 4 ? String(req.id).split(',') : [req.id];
  if (hasId && fn.length >= 4 && (ids.length !== fn.length - 2 || ids.some((x) => !x))) {
    throw new Error('Operation "' + resourcePath + '.' + action + '" acts on a child object. Pass --id parent,child.');
  }
  let result;
  if (action.startsWith('list') || action === 'search') {
    // With --all the limit is a total, and Stripe takes at most 100 a page.
    if (req.limit != null) params.limit = req.all ? Math.min(req.limit, 100) : req.limit;
    const ret = fn(...ids, params, options);
    result = req.all ? await ret.autoPagingToArray({limit: req.limit != null ? req.limit : AUTO_PAGE_CAP}) : await ret;
    if (req.all && req.limit == null && result.length >= AUTO_PAGE_CAP) {
      throw new Error('--all stops at ' + AUTO_PAGE_CAP + ' records and this list reached it, so the result may be '
        + 'incomplete. Narrow it (for example --data created[gte]=...), or pass --limit ' + AUTO_PAGE_CAP + ' to accept the first '
        + AUTO_PAGE_CAP + '.');
    }
  } else if (hasId) {
    result = await fn(...ids, params, options);
  } else {
    // Instance operations (retrieve/update/del/cancel/capture/...) have a
    // fixed (id, params, options) signature on the pinned stripe-node build,
    // so fn.length >= 3. Collection/factory ops (create) and singletons
    // (balance.retrieve) take (params, options) with fn.length <= 2. Reaching
    // this branch with fn.length >= 3 and no id means an instance op was
    // invoked without --id; a malformed call would otherwise be sent. Fail
    // loud with a clean error instead.
    if (action !== 'create' && fn.length >= 3) {
      throw new Error('Operation "' + resourcePath + '.' + action + '" requires --id (instance operation); none was supplied.');
    }
    result = await fn(params, options);
  }
  return result;
}

function preflight(apiMap, resourcePath, action) {
  const camel = camelizePath(resourcePath);
  const key = camel + '.' + action;
  if (apiMap[key]) return {ok: true, info: apiMap[key]};
  const head = camel.split('.')[0];
  const near = Object.keys(apiMap).filter((k) => k.indexOf(head) === 0).slice(0, 8);
  return {ok: false, message: 'Unknown operation "' + key + '". Did you mean: ' + (near.join(', ') || '(none)') + '. Run `stripe-x help ' + resourcePath + '`.'};
}

module.exports = {camelizePath, resolveMethod, callStripe, genIdempotencyKey, preflight};
