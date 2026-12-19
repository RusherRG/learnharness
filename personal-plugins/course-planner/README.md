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

The private route `POST /api/chats` creates a session (`title`, `kind`, optional `graphContext` picks; no instructions).

## Decision (2026-12-19): hybrid

- **Start lesson:** the plugin creates the session through the one private route `POST /api/chats` (title `<course title> · LNN`), records `chatId → (course, lesson)` in `ctx.dataDirectory`, and opens it with the public `ctx.app.openSession(id)`.
- **Seeding:** a global instruction for `prober` and `teacher` says to call the `course_lesson_context` tool first. The tool returns the lesson seed for its `chatId` (goal, passed lessons, last session summary, project task and next step, sources, check), or nothing for sessions outside a course.
- **Folder and report import:** done by hand once per course. Create the sidebar folder named `lh_folder`, then use **Extract files…** on `research/report.md`.
- **Guard:** `tests/personal-chat-create.test.ts` in the fork asserts the shape of `POST /api/chats`, so a weekly rebase that changes it fails the rebase check instead of breaking lessons silently.
- **Rejected:** public-API-only (one extra click per lesson) and private routes for everything (several private dependencies; upstream changes hundreds of files a week).
