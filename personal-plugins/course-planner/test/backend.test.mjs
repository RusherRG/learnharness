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

	console.log("backend ok");
} finally {
	fs.rmSync(tmp, { recursive: true, force: true });
}
