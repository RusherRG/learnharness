// Fake-ctx backend test: require backend.cjs, activate it against a temp data
// dir and a temp learning root, then call its handlers directly.
//
//   node test/backend.test.mjs        exit 0 = "backend ok"
//
// install.sh passes main.js as argv[2]; this test ignores its arguments.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cp-backend-"));
try {
	const root = path.join(tmp, "learning");
	fs.mkdirSync(path.join(root, ".git"), { recursive: true });
	process.env.LH_LEARNING_ROOT = root; // read when backend.cjs is required
	const course = path.join(root, "demo-course");
	fs.mkdirSync(path.join(course, "research"), { recursive: true });
	fs.writeFileSync(path.join(course, "course.yaml"), "id: demo-course\ntitle: Demo course\nkind: topic\nlh_folder: Demo course\nticktick_list: General\ntags: [claude, demo-course]\nstatus: active\ncreated: 2026-12-20\n");
	fs.writeFileSync(path.join(course, "brief.md"), "**Mission:** learn demo\n");
	fs.writeFileSync(path.join(course, "research", "report.md"), "# R\n\n## Sources\n1. a\n");
	fs.writeFileSync(path.join(course, "plan.md"), "## L01 — First\n- **Goal:** g\n- **Prerequisites:** none\n- **Sources:** report [1]\n- **Check:** c\n- **Plan task:** none\n- **Status:** todo\n");

	const handlers = {}, toolSets = [];
	const ctx = {
		dataDirectory: path.join(tmp, "data"), signal: new AbortController().signal,
		handle: (op, fn) => { handlers[op] = fn; }, events: { emit() {} }, cleanup() {},
		registerInstructions() {}, registerTools: (t) => toolSets.push(t),
		agents: { register: () => () => {}, list: () => [] },
		learning: { listSessions: () => [{ id: "chat-lesson" }, { id: "chat-plan" }], getSession: () => null },
		inference: { catalog: async () => ({ models: [], slots: {} }) },
	};
	const require = createRequire(import.meta.url);
	require(path.join(here, "..", "plugin", "backend.cjs")).activate(ctx);
	const call = async (op, v) => {
		if (typeof handlers[op] !== "function") throw new Error(`no handler "${op}"`);
		return handlers[op](v);
	};

	// Folder map: stored ids, names from lh_folder, interview-prep's default.
	assert.deepEqual(await call("folderFor", { courseId: "demo-course" }), { courseId: "demo-course", folderId: null, name: "Demo course" });
	await call("setFolder", { courseId: "demo-course", folderId: "folder_1" });
	assert.equal((await call("folderFor", { courseId: "demo-course" })).folderId, "folder_1");
	assert.equal((await call("folderFor", { courseId: "interview-prep" })).name, "Interview prep");
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ctx.dataDirectory, "folders.json"), "utf8")), { "demo-course": "folder_1" });

	// A lesson binding queues its session for filing until filed() clears it.
	await call("bindLesson", { courseId: "demo-course", lessonId: "L01", chatId: "chat-lesson" });
	assert.deepEqual(await call("toFile"), [{ chatId: "chat-lesson", courseId: "demo-course", title: null }]);
	await call("filed", { chatId: "chat-lesson" });
	assert.deepEqual(await call("toFile"), []);

	// A planner session stays unfiled until its write_brief names the course.
	await call("bindPlanner", { chatId: "chat-plan", request: "plan tiny" });
	assert.deepEqual(await call("toFile"), []);
	const planTools = toolSets[0].create({ chatId: "chat-plan" });
	const writeBrief = planTools.find((t) => t.name === "write_brief");
	await writeBrief.execute("call-1", { course_id: "zz-new", title: "New thing", kind: "topic", ticktick_list: "General", brief_markdown: "**Mission:** m" });
	assert.deepEqual(await call("toFile"), [{ chatId: "chat-plan", courseId: "zz-new", title: "Plan: New thing" }]);
	const planners = await call("plannerSessions");
	assert.equal(planners.length, 1);
	assert.deepEqual({ ...planners[0], at: undefined }, { chatId: "chat-plan", courseId: "zz-new", request: "plan tiny", at: undefined, exists: true });
	assert.deepEqual((await call("boundChats")).sort(), ["chat-lesson", "chat-plan"]);

	// A resume binding names its course up front and is queued at once.
	await call("bindPlanner", { chatId: "chat-resume", request: "Resume planning course demo-course.", courseId: "demo-course" });
	assert.ok((await call("toFile")).some((q) => q.chatId === "chat-resume" && q.courseId === "demo-course" && q.title === "Plan: Demo course"));

	// ---- Phase 2 readers ----
	// Course list rows carry progress: passed / total / started (a live lesson session counts).
	const row = (await call("courses")).courses.find((c) => c.id === "demo-course");
	assert.deepEqual({ passed: row.passed, total: row.total, started: row.started }, { passed: 0, total: 1, started: true });

	// courseDetail: lesson fields, resolved sources, reference sheet, files.
	fs.mkdirSync(path.join(course, "lessons"));
	fs.writeFileSync(path.join(course, "lessons", "01-first.md"), "# L01 — First\n");
	fs.mkdirSync(path.join(course, "proposals"));
	fs.writeFileSync(path.join(course, "proposals", "2026-12-18.md"), "| id |\n");
	fs.writeFileSync(path.join(course, "proposals", "2026-12-19.md"), "| id |\n");
	const d = await call("courseDetail", { courseId: "demo-course" });
	assert.equal(d.title, "Demo course");
	assert.equal(d.mission, "learn demo");
	fs.writeFileSync(path.join(course, "brief.md"), "# Demo brief\n\n**Mission:** Do two things:\n- one;\n- two.\n**Done when:** x\n");
	assert.equal((await call("courseDetail", { courseId: "demo-course" })).mission, "Do two things:\n- one;\n- two.");
	assert.deepEqual(d.lessons[0], { id: "L01", title: "First", status: "todo", goal: "g", prerequisites: "none", sources: ["1. a"], check: "c", planTask: "none", sheet: "01-first.md" });
	const planNow = fs.readFileSync(path.join(course, "plan.md"), "utf8");
	fs.writeFileSync(path.join(course, "plan.md"), planNow.replace("- **Check:** c\n", "- **Check:** c:\n  1. one\n  2. two\n"));
	assert.equal((await call("courseDetail", { courseId: "demo-course" })).lessons[0].check, "c:\n1. one\n2. two");
	// A Check whose first line is empty is its indented list alone.
	fs.writeFileSync(path.join(course, "plan.md"), planNow.replace("- **Check:** c\n", "- **Check:**\n  - **Typed:**\n    - why?\n"));
	assert.equal((await call("courseDetail", { courseId: "demo-course" })).lessons[0].check, "- **Typed:**\n- why?");
	// Lesson sessions are filed into the course folder, so their title skips the course name.
	assert.deepEqual(await call("lessonTitle", { courseId: "demo-course", lessonId: "L01" }), { title: "L01 First" });
	fs.writeFileSync(path.join(course, "plan.md"), planNow.replace("- **Check:** c\n", "- **Check:** c:\n  1. one\n  2. two\n"));
	// The tutor's seed carries the whole Check and the whole mission, not their first lines.
	const lessonTool = toolSets[0].create({ chatId: "chat-lesson" }).find((t) => t.name === "course_lesson_context");
	const seed = JSON.stringify(await lessonTool.execute("t1", {}));
	assert.match(seed, /Learner mission: Do two things:\\n- one;\\n- two\./);
	assert.match(seed, /running this check \(prefer typed answers over multiple choice\):\\nc:\\n1\. one\\n2\. two/);
	fs.writeFileSync(path.join(course, "plan.md"), planNow);
	assert.deepEqual(d.files, { brief: true, report: true, proposals: ["2026-12-19.md", "2026-12-18.md"] });

	// readCourseFile: allowlisted names only, contained by realpath, capped at 512 KiB.
	fs.symlinkSync("/etc/hostname", path.join(course, "lessons", "02-evil.md"));
	fs.writeFileSync(path.join(course, "secrets.md"), "x");
	for (const bad of ["../x", "lessons/../course.yaml", "lessons/02-evil.md", "secrets.md", "lessons/missing.md", "/etc/passwd"]) {
		await assert.rejects(async () => call("readCourseFile", { courseId: "demo-course", name: bad }), /Not a course file/, bad);
	}
	assert.deepEqual(await call("readCourseFile", { courseId: "demo-course", name: "lessons/01-first.md" }), { name: "lessons/01-first.md", text: "# L01 — First\n", truncated: false });
	fs.writeFileSync(path.join(course, "research", "report.md"), "# R\n\n## Sources\n1. a\n" + "x".repeat(600 * 1024));
	const big = await call("readCourseFile", { courseId: "demo-course", name: "research/report.md" });
	assert.equal(big.truncated, true);
	assert.equal(Buffer.byteLength(big.text), 512 * 1024);

	// mocks: every weaknesses.md entry, newest first, with scorecard file and session id.
	assert.deepEqual(await call("mocks"), []);
	const ip = path.join(root, "interview-prep");
	fs.mkdirSync(path.join(ip, "scorecards"), { recursive: true });
	fs.writeFileSync(path.join(ip, "scorecards", "2026-12-20-url-shortener.md"), "# Mock\n\n**Date:** 2026-12-20 · **Level:** senior IC · **Session:** chat-lesson\n");
	fs.writeFileSync(path.join(ip, "weaknesses.md"), "# Interview weaknesses\n\n## 2026-12-19 · system design · Old one\n- **Score:** 2 / 4, lean no · hints a 0\n- **Drill:** d\n\n## 2026-12-20 · system design · URL shortener (40k QPS)\n- **Score:** 3.1 / 4, hire · hints a 1\n- **Drill:** d\n- **Scorecard:** scorecards/2026-12-20-url-shortener.md\n");
	assert.deepEqual(await call("mocks"), [
		{ date: "2026-12-20", problem: "URL shortener (40k QPS)", score: "3.1 / 4, hire", scorecard: "2026-12-20-url-shortener.md", chatId: "chat-lesson", exists: true },
		{ date: "2026-12-19", problem: "Old one", score: "2 / 4, lean no", scorecard: null, chatId: null, exists: false },
	]);
	assert.equal((await call("readCourseFile", { courseId: "interview-prep", name: "scorecards/2026-12-20-url-shortener.md" })).truncated, false);

	// focus hints for the "Course" top-bar action: set by focusFor, taken once.
	assert.deepEqual(await call("focusFor", { chatId: "chat-lesson" }), { tab: "courses", courseId: "demo-course", lessonId: "L01" });
	assert.deepEqual(await call("takeFocus"), { tab: "courses", courseId: "demo-course", lessonId: "L01" });
	assert.equal(await call("takeFocus"), null);
	assert.deepEqual(await call("focusFor", { chatId: "chat-plan" }), { tab: "plan", courseId: "zz-new" });
	assert.equal(await call("focusFor", { chatId: "nope" }), null);
	assert.equal(await call("takeFocus"), null, "an unbound session leaves no hint");

	console.log("backend ok");
} finally {
	fs.rmSync(tmp, { recursive: true, force: true });
}
