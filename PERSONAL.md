# Personal fork notes

This is a personal, single-user fork of
[amosblomqvist/learnharness](https://github.com/amosblomqvist/learnharness)
(AGPL-3.0). It tracks upstream `main` and adds only a few small server patches
plus personal plugins.

## Single user only

The instance runs for one person, behind Cloudflare Access. Nobody else gets
access. If anyone else ever did, AGPL §13 would apply: the modified source
would have to be offered to them. This repository is public, so that is
already covered, but the intent stays single-user.

## Runtime

- **Node 26** (upstream CI's version). On Node 22, 28 tests fail on missing
  Node APIs (`node:sqlite` `setAuthorizer`, package exports, readline).
- **Data:** `LH_DATA_DIR` points outside the repo, so learning records are never
  committed. Upstream's writes are not atomic, so `LH_DATA_DIR` must not be
  tracked in git.
- **Model calls** go through the Claude Code provider and the signed-in
  `claude`, on the subscription. No `ANTHROPIC_API_KEY` is set in the
  environment.

## Patches

| Patch | Files | Env vars | Unset behaviour |
|---|---|---|---|
| Public-origin pin: also accept a write whose `Origin` equals the public URL, when served behind a TLS-terminating tunnel. Additive, so direct (tailnet) same-origin access keeps working | `src/server/desktop-access.ts` | `LH_PUBLIC_ORIGIN` | upstream |
| Turn-stream heartbeat: `: ping` SSE comments every 20 s while a turn is silent, so idle proxies don't cut long turns | `src/server/pi/ui-stream.ts` (`piTurnResponse`) | none | always on |

Tests: `tests/personal-origin.test.ts` and `tests/personal-heartbeat.test.ts`.

There is no app-side Cloudflare Access JWT check. Access gates the public
hostname; direct access over a private network (the tailnet) is accepted
without login by design.

## Personal plugins

`personal-plugins/` holds plugins built on plugin API v1: `course-planner`
(courses, the course-tasks side panel and mock interviews). `personal-plugins/install.sh` copies each plugin's `plugin/` folder (or builds `dist/` when it has a `package.json`)
into `$LH_DATA_DIR/plugins/`. They hold no personal data; course content lives
in a separate private repository.

## Keeping up with upstream

Weekly: rebase `main` onto `upstream/main` with `ops/rebase-upstream.sh`. It
rebases a scratch branch, runs test, typecheck and build, and only then moves
`main`. Pushing (`--force-with-lease`) is a manual step.

## No secrets or personal identifiers

This repository is public. Access team domains, AUD tags, emails and tokens
come from the runtime environment only, never from tracked files.
