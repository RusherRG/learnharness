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

## Patches (planned)

| Patch | Files | Env vars | Unset behaviour |
|---|---|---|---|
| Public-origin pin: compare a POST's `Origin` with the public URL when served behind a TLS-terminating proxy | `src/server/desktop-access.ts` | `LH_PUBLIC_ORIGIN` | upstream |
| Cloudflare Access JWT check on `/api/*` | `src/server/access-jwt.ts` (new), `proxy.ts` | `LH_ACCESS_TEAM_DOMAIN`, `LH_ACCESS_AUD` | upstream |
| Turn-stream heartbeat, so idle proxies don't cut long silent turns | `src/server/pi/ui-stream.ts` | none | always on |

Each patch has its own test file: `tests/personal-*.test.ts`.

## Personal plugins

`personal-plugins/` holds plugins built on plugin API v1: `course-planner`,
`course-tasks` and `interview-mode`. `personal-plugins/install.sh` builds them
into `$LH_DATA_DIR/plugins/`. They hold no personal data; course content lives
in a separate private repository.

## Keeping up with upstream

Weekly: rebase `main` onto `upstream/main` with `ops/rebase-upstream.sh`. It
rebases a scratch branch, runs test, typecheck and build, and only then moves
`main`. Pushing (`--force-with-lease`) is a manual step.

## No secrets or personal identifiers

This repository is public. Access team domains, AUD tags, emails and tokens
come from the runtime environment only, never from tracked files.
