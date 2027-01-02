# stripe plugin - AI agent context

## What this plugin does

Full programmatic access to every Stripe API endpoint the pinned stripe-node SDK exposes, across many accounts (standalone keys and Connect), replacing the single-account MCP connector. The engine binary owns operation-level enforcement (classification, confirmation, arming, fan-out refusal, bulk scope review). It cannot defend against a caller that writes its own flags, so a PreToolUse hook in `hooks/` owns the permission-mode boundary; the engine additionally requires a live operation to carry a vetting token for that exact operation (`src/vetting.js`, exit code 15) that only that hook (or a human running `stripe-x vet` and the whole command from a real terminal) can issue. Both share `src/classify.js`, and the CLI bridge's own read list lives in `src/cli_bridge.js`, so a new money-mover added to either frozen list teaches both gates at once.

The vetting token is bound to the exact command, not to the session. `canonicalKey(argv)` in src/vetting.js is a digest of every argument in order, computed independently by the guard from the command text and by the engine from its argv. Do not go back to listing the fields that matter: two earlier versions did, and each left something out. A token works once. Live arming and the `stripe-x cli` bridge are gated on it too, so there is no path to a live key that skips it. Where the two sides disagree the engine refuses, so divergence costs a false refusal and never a false authorisation.

The guard and the engine are separate processes, and Claude Code gives the plugin's folder and settings to the first one only. `hooks/session-env.js` passes them on in `STRIPE_X_ENV`, and `bin/stripe-x` reads that. `src/session.js` holds the folder and the session id for both. `test/live_flow.test.js` runs the real processes with only what each one really gets. Keep it that way: every other test hands both sides one environment, and live writes were broken from the first version while those tests passed.

RESIDUALS, do not describe this layer as stronger than it is. The guard writes the token before the user answers, because no hook runs after an approval. It prints the question before it writes the token, and it must stay fast: past the time limit of the hook, Claude Code runs the command without the question. It drops unused tokens whenever Claude starts Bash, PowerShell, a skill or a subagent. Until then, a program that is already running can use the token of a refused command, and so can a shell command inside a skill that the user types by name, because PreToolUse does not run for that. The same rule cancels a waiting approval when another shell command starts, also one from a subagent. That fails safe, so it stays simple. A token is taken by creating a marker file that must not exist yet. Do not take it with a delete or a rename: two processes can both be told that a delete worked on macOS, and that a rename worked on Windows. Any program that runs as the user can write a token file itself. The `stripe-x vet` TTY check is a presence heuristic, not proof of a human. See docs/SESSION-HANDOFF-2026-08-02b.md (local-only, `docs/` is gitignored) for older state and open work.

## Layout rules

Component dirs at plugin root. Only the manifest in .claude-plugin/. All internal references use ${CLAUDE_PLUGIN_ROOT} or ${CLAUDE_PLUGIN_DATA}. docs/ is local-only and gitignored.

## When extending

The dispatcher is reflective; never add per-endpoint code. To track new Stripe endpoints, bump the stripe dependency, re-run npm run gen-api-map, update CHANGELOG with the new pinned API version from node_modules/stripe/cjs/apiVersion.js. When bumping the stripe dependency, also re-probe method arities (instance ops should be fn.length>=3, collection/singleton<=2) since src/dispatch.js's missing-id guard depends on that; it fails safe (clean error, never a silent malformed call) but a silent arity change should be caught at bump time.

Safety classification is action-name plus the frozen DESTRUCTIVE override list in src/classify.js. Adding a money-mover means adding it there with a test.

A bump that adds a mutating operation fails test/classify.test.js until a person reviews it. Add its key to DESTRUCTIVE if it takes money or cannot be undone, otherwise add its full path to test/fixtures/reviewed-mutating.json, in sorted order, with a reason only if the call is borderline.

## Releasing

A version lives in exactly two files, `.claude-plugin/plugin.json` and `package.json`, and they must match. Nothing else may hold a copy: `src/mcp_shim_server.js` reads the manifest, and `test/manifest.test.js` fails if a quoted version literal reappears or the two manifests diverge. Move the CHANGELOG's `## Unreleased` content under a `## <version> - <date>` heading in the same commit; a released version with no CHANGELOG section fails the same test file.

Tag only after a bump. Version bumps, tags and deploys are separate, individually gated acts, and a tag without a bump is a meaningless ref.

## Validation

node --test test/*.test.js and claude plugin validate . must both pass before any tag.
