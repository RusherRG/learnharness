# course-planner (personal plugin)

Plans and starts courses from `~/Projects/learning/<course>/` inside LearnHarness. The course folder format is the contract shared with the `korosensei` Claude Code skill; see `COURSE-FORMAT.md` in the learning repo.

## What the public plugin API allows (read 2026-12-19, LearnHarness v0.9.2, plugin API v1)

| Need | Public API | Source |
|---|---|---|
| Create a sidebar folder | **No.** Folders belong to the shared source organization, and no plugin method writes it | `src/core/session-folders.ts`, `docs/plugin-api/plugins.md` |
| Import a file into a folder's graph | **No.** `ctx.documents.toMarkdown(file)` converts without saving | `src/core/plugins.ts` (`documents`) |
| Create or start a teaching session | **No.** `ctx.app.openSession(id)` "does not create or run a session" | `src/core/plugins.ts` (`app`) |
| Seed one session with lesson context | **Indirectly.** `registerInstructions` is additive and global per agent kind (`prober`, `teacher`, `practice`), but `registerTools` tools receive `PluginToolContext.chatId` | `docs/plugin-api/plugins.md` |
| Read sessions and the graph | **Yes.** `ctx.learning.listSessions()`, `getSession(id)`, `graph()` | `src/core/plugins.ts` |
| In-app question cards for Frame and Grill | **Yes.** A managed agent (`ctx.agents`) pauses on pending tool input, and the plugin view renders it | `docs/plugin-api/plugin-agents.md` |
| Name, file or delete a managed-agent conversation | **No.** Records have no title, are not sessions and have no delete; so planning uses native sessions | `src/core/plugin-agents.ts` |

Private routes (no public API covers them) used by the view, browser-side only:

| Route | Use | Guard |
|---|---|---|
| `POST /api/chats` `{title}` → `{id, title}` | Create lesson, planning and mock sessions | `tests/personal-chat-create.test.ts` |
| `GET /api/graph/sources` | Check that a stored course folder still exists | `tests/personal-source-organization.test.ts` |
| `POST /api/graph/sources` `{action: "create-folder", name, parentId: null}` → `createdFolderId` | Create a course's sidebar folder (not idempotent: same name, new folder) | `tests/personal-source-organization.test.ts` |
| `POST /api/graph/sources` `{action: "move", kind: "source", id, parentId}` | File a session into its course folder | `tests/personal-source-organization.test.ts` |
| `PUT /api/chats/[id]` `{title}` | Rename a planning session to `Plan: <course title>` | `tests/personal-chat-rename.test.ts` |

## Decision (2026-12-19, revised 2026-12-20): hybrid

- **Start lesson:** the plugin creates the session through `POST /api/chats` (title `<course title> · LNN`), records `chatId → (course, lesson)` in `ctx.dataDirectory`, files it into the course folder, and opens it with the public `ctx.app.openSession(id)`.
- **Seeding:** a global instruction for `prober` and `teacher` says to call the `course_lesson_context` tool first. The tool returns the lesson seed for its `chatId` (goal, passed lessons, last session summary, project task and next step, sources, check), or nothing for sessions outside a course.
- **Planning:** only in native sessions (the host's own question cards), bound in `ctx.dataDirectory` with mode `planner`; `course_planner_brief` and the planner tools are registered for those sessions only. Continue reopens the course's planning session. The plugin-view managed-agent planner was removed on 2026-12-20; its old records in `data/definitions.json` and `data/agents/` are no longer read.
- **Folders (revised 2026-12-20):** automatic. Each course gets one top-level sidebar folder named after `lh_folder` (mocks: `Interview prep`) at its first session; its id is kept in `data/folders.json`. A missing folder (deleted by hand) is replaced by an existing top-level folder of that name, else a new one. Lesson and mock sessions are filed when started; a planning session once its brief names the course.
- **Report import:** still by hand once per course: **Extract files…** on `research/report.md` into the course folder.
- **Guards:** every private route above has a `tests/personal-*.test.ts` guard in the fork, so a weekly rebase that changes a shape fails the rebase check instead of breaking lessons silently.
- **Rejected:** public-API-only (folders and session creation impossible; one extra click per lesson) and private routes for everything (more private dependencies; upstream changes hundreds of files a week).
