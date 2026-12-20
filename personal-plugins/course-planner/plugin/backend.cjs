// course-planner backend: courses in ~/Projects/learning, the planner's tools for
// native planning sessions (Frame + Grill), and headless `claude -p` jobs
// (Research, Crystallize).
// The course folder format is the contract: ~/Projects/learning/COURSE-FORMAT.md.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const LEARNING_ROOT = process.env.LH_LEARNING_ROOT || path.join(os.homedir(), "Projects", "learning");
const PROJECTS_ROOT = path.join(os.homedir(), "Projects");
const ATLAS_PROJECT = path.join(PROJECTS_ROOT, "atlas");
const CLAUDE = process.env.LH_CLAUDE_BIN || path.join(os.homedir(), ".local", "bin", "claude");
const ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_TOOL_TEXT = 60_000;

// ---------- course folders ----------

/** The course folder for an id, refusing anything that is not a kebab id under LEARNING_ROOT. */
function courseDir(id) {
	if (typeof id !== "string" || !ID_RE.test(id) || id.length > 64) throw new Error(`Invalid course id: ${JSON.stringify(id)}`);
	const dir = path.join(LEARNING_ROOT, id);
	if (path.dirname(dir) !== LEARNING_ROOT) throw new Error("Course id escapes the learning root");
	return dir;
}

/** Parse the flat course.yaml shape from COURSE-FORMAT.md (no YAML dependency). */
function parseCourseYaml(text) {
	const out = {};
	let parent = null;
	for (const raw of text.split("\n")) {
		const line = raw.replace(/\s+#.*$/, "").replace(/\s+$/, "");
		if (!line.trim()) continue;
		const m = line.match(/^(\s*)([a-z_]+):\s*(.*)$/);
		if (!m) continue;
		const [, indent, key, value] = m;
		const parsed = value.startsWith("[") ? value.slice(1, -1).split(",").map((s) => s.trim()).filter(Boolean).map((s) => (/^\d+$/.test(s) ? Number(s) : s)) : value;
		if (indent && parent) out[parent][key] = parsed;
		else if (value === "") { out[key] = {}; parent = key; }
		else { out[key] = parsed; parent = null; }
	}
	return out;
}

function writeCourseYaml(dir, c) {
	const lines = [
		`id: ${c.id}`,
		`title: ${c.title}`,
		`kind: ${c.kind}`,
		...(c.kind === "project" ? ["project:", `  repo: ${c.project.repo}`, `  plan: ${c.project.plan}`, `  tasks: [${c.project.tasks.join(", ")}]`] : []),
		`lh_folder: ${c.lh_folder}`,
		`ticktick_list: ${c.ticktick_list}`,
		`tags: [${c.tags.join(", ")}]`,
		`status: ${c.status}`,
		`created: ${c.created}`,
	];
	atomicWrite(path.join(dir, "course.yaml"), lines.join("\n") + "\n");
}

function atomicWrite(file, text) {
	fs.writeFileSync(file + ".tmp", text);
	fs.renameSync(file + ".tmp", file);
}

/** Lesson blocks from plan.md: "## LNN — Title" plus its Status line. */
function parseLessons(planText) {
	const lessons = [];
	const re = /^## (L\d\d) — (.+)$/gm;
	let m;
	const heads = [];
	while ((m = re.exec(planText))) heads.push({ id: m[1], title: m[2].trim(), at: m.index });
	heads.forEach((h, i) => {
		const body = planText.slice(h.at, heads[i + 1]?.at ?? planText.length);
		const status = (body.match(/^- \*\*Status:\*\* (.+)$/m)?.[1] ?? "todo").replace(/\s+#.*$/, "").trim();
		lessons.push({ id: h.id, title: h.title, status });
	});
	return lessons;
}

/** Which planner stage a course is at, mirroring korosensei's resume table. */
function stageOf(dir, course) {
	const has = (f) => fs.existsSync(path.join(dir, f));
	if (!has("brief.md")) return "frame";
	if (!has("research/report.md")) return "research";
	if (!has("plan.md")) return "grill";
	return course.status === "active" ? "active" : "confirm";
}

function listCourses() {
	if (!fs.existsSync(LEARNING_ROOT)) return { root: LEARNING_ROOT, courses: [], error: "Learning repo not found" };
	const courses = [];
	for (const name of fs.readdirSync(LEARNING_ROOT).sort()) {
		if (!ID_RE.test(name) || name === "interview-prep") continue; // interview-prep has its own section
		const dir = path.join(LEARNING_ROOT, name);
		const yamlFile = path.join(dir, "course.yaml");
		if (!fs.existsSync(yamlFile)) continue;
		const course = parseCourseYaml(fs.readFileSync(yamlFile, "utf8"));
		const planFile = path.join(dir, "plan.md");
		const lessons = fs.existsSync(planFile) ? parseLessons(fs.readFileSync(planFile, "utf8")) : [];
		const next = lessons.find((l) => !l.status.startsWith("passed"));
		courses.push({ id: name, title: course.title ?? name, kind: course.kind, status: course.status, stage: stageOf(dir, course), lessons, next: next ?? null });
	}
	return { root: LEARNING_ROOT, courses };
}

// ---------- headless claude jobs ----------

function createJobs(ctx) {
	const file = path.join(ctx.dataDirectory, "jobs.json");
	let jobs = [];
	try { jobs = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { if (e.code !== "ENOENT") throw e; }
	// A restart interrupts children; never replay them.
	for (const j of jobs) if (j.status === "running") { j.status = "interrupted"; j.endedAt = new Date().toISOString(); }
	const save = () => { fs.mkdirSync(ctx.dataDirectory, { recursive: true }); atomicWrite(file, JSON.stringify(jobs, null, "\t")); };
	save();
	const children = new Map();
	ctx.cleanup(() => { for (const child of children.values()) child.kill("SIGTERM"); });

	function start(kind, courseId, prompt, check) {
		const dir = courseDir(courseId);
		if (jobs.some((j) => j.courseId === courseId && j.status === "running")) throw new Error(`A job is already running for ${courseId}`);
		const job = { id: `${kind}-${courseId}-${Date.now()}`, kind, courseId, status: "running", startedAt: new Date().toISOString(), endedAt: null, tail: "" };
		jobs.push(job); save();
		const env = { ...process.env };
		delete env.ANTHROPIC_API_KEY; // subscription billing only
		// disableAllHooks: the user's interactive hooks (e.g. TickTick checkpoints) must not
		// fire inside an unattended run; scoped to this run only.
		const child = spawn(CLAUDE, ["-p", prompt, "--settings", JSON.stringify({ disableAllHooks: true }), "--permission-mode", "acceptEdits",
			"--allowedTools", "Read,Write,Edit,Glob,Grep,WebSearch,WebFetch,Agent,Skill,Bash(uv run:*),Bash(gh api:*)"],
			{ cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
		children.set(job.id, child);
		const append = (buf) => { job.tail = (job.tail + buf.toString()).slice(-4000); };
		child.stdout.on("data", append);
		child.stderr.on("data", append);
		child.on("close", (code) => {
			children.delete(job.id);
			job.endedAt = new Date().toISOString();
			job.status = code === 0 && check() ? "succeeded" : "failed";
			save();
			ctx.events.emit("jobs-changed", { id: job.id, status: job.status });
			ctx.events.emit("courses-changed");
		});
		ctx.events.emit("jobs-changed", { id: job.id, status: job.status });
		return { ...job };
	}
	return { start, list: () => jobs.map((j) => ({ ...j })), latest: (courseId) => [...jobs].reverse().find((j) => j.courseId === courseId) ?? null };
}

// ---------- planner agent ----------

const INSTRUCTIONS = `You are the course planner for a personal learning setup. You plan a COURSE: a folder of plain files in ~/Projects/learning/<course>/ that he then learns one LESSON at a time in LearnHarness. You run two stages yourself, Frame and Grill; Research and Crystallize run as background jobs you start with tools.

The user's first message is "plan <topic>" or "plan <path to a project plan.md> [--tasks N,M]".
Or the request is "Resume planning course <id>. ..." for a course that already exists: skip Frame, use that course id, and go straight to the stage the request names (Grill reads the report first; Confirm reads the plan first). Never call write_brief for a course that has a brief.

FRAME
- Choose a kebab-case course id named after what is learned (e.g. mcp-fundamentals).
- For a project course (a plan.md path): call read_project_plan for the named tasks and ask only what the plan leaves open.
- Settle with the ask tool: the mission (why, and what done looks like), time per week, and gaps he already knows of. At most one question per ask call; give 2-4 options with the recommended one first, and always allow a free answer.
- Starting level: call atlas_search with the topic's words, then ask three to five diagnostic questions that need typed answers (options: none). Record the level his answers show, with the evidence.
- ticktick_list: AI topics -> AI; security -> Security; interview prep -> Jobs; anything else -> General.
- Then call write_brief once. Then call start_research and stop: research takes several minutes and the user continues from the app when it finishes.

GRILL (when the user says research is done)
- Call read_report. Propose a lesson grouping (4 to 8 lessons) in dependency order; for a project course each concept lands before the plan task that needs it. Settle scope, order, trims and how the checks work with the ask tool.
- When he confirms, call crystallize with every decision settled (lesson grouping with titles and which report concepts each covers, trims, check style, plan task per lesson). Then stop.

CONFIRM (when the user says the plan is written)
- Call read_plan, show the lesson list (id, title, check) and ask for a yes. On yes call activate_course.

Rules: never invent files or facts about the learner; write only through the tools; be brief between questions.`;

function str(v, name, max = 20_000) {
	if (typeof v !== "string" || !v.trim()) throw new Error(`${name} is required`);
	if (v.length > max) throw new Error(`${name} is too long`);
	return v;
}

function text(t) { return { content: [{ type: "text", text: String(t).slice(0, MAX_TOOL_TEXT) }] }; }

function plannerTools(ctx, jobs) {
	const obj = (props, required) => ({ type: "object", properties: props, required, additionalProperties: false });
	return [
		{ name: "atlas_search", description: "Search the learner's atlas (all topic atlases) for 1-3 words; returns matching page lines.",
			parameters: obj({ words: { type: "string" } }, ["words"]),
			execute: async (_id, args) => {
				const words = str(args.words, "words", 200).split(/\s+/).slice(0, 3);
				const r = spawnSync("uv", ["run", "--quiet", "--project", ATLAS_PROJECT, "atlas", "search", ...words], { encoding: "utf8", timeout: 30_000 });
				const pages = (r.stdout || "").split("\n").filter((l) => l.split("\t")[1] === "page");
				return text(pages.slice(0, 40).join("\n") || "atlas has nothing for these words");
			} },
		{ name: "read_project_plan", description: "Read the named '### Task N:' sections (and Learn more blocks above them) from a project's plan.md under ~/Projects.",
			parameters: obj({ plan_path: { type: "string" }, tasks: { type: "array", items: { type: "integer" }, minItems: 1, maxItems: 10 } }, ["plan_path", "tasks"]),
			execute: async (_id, args) => {
				const p = path.resolve(str(args.plan_path, "plan_path", 500));
				if (!p.startsWith(PROJECTS_ROOT + path.sep) || path.basename(p) !== "plan.md") throw new Error("Only a plan.md under ~/Projects can be read");
				const t = fs.readFileSync(p, "utf8");
				const parts = args.tasks.map((n) => {
					const m = t.match(new RegExp(`^### Task ${n}:[\\s\\S]*?(?=^### Task \\d+:|^## )`, "m"));
					return m ? m[0] : `(Task ${n} not found)`;
				});
				return text(parts.join("\n\n"));
			} },
		{ name: "write_brief", description: "Create the course folder with course.yaml (status planning) and brief.md. Call once, after Frame is settled.",
			parameters: obj({
				course_id: { type: "string" }, title: { type: "string" }, kind: { type: "string", enum: ["topic", "project"] },
				project_repo: { type: "string" }, project_plan: { type: "string" }, project_tasks: { type: "array", items: { type: "integer" } },
				ticktick_list: { type: "string", enum: ["AI", "Security", "General", "Jobs"] },
				brief_markdown: { type: "string", description: "brief.md: mission, done when, starting level with evidence, constraints, out of scope" },
			}, ["course_id", "title", "kind", "ticktick_list", "brief_markdown"]),
			execute: async (_id, a) => {
				const dir = courseDir(a.course_id);
				if (fs.existsSync(path.join(dir, "brief.md"))) throw new Error("This course already has a brief; resume it instead");
				if (!fs.existsSync(path.join(LEARNING_ROOT, ".git"))) throw new Error("~/Projects/learning is not a git repo");
				fs.mkdirSync(path.join(dir, "research"), { recursive: true });
				const project = a.kind === "project" ? { repo: str(a.project_repo, "project_repo", 500), plan: str(a.project_plan, "project_plan", 500), tasks: a.project_tasks ?? [] } : null;
				writeCourseYaml(dir, { id: a.course_id, title: str(a.title, "title", 120), kind: a.kind, project, lh_folder: a.title, ticktick_list: a.ticktick_list,
					tags: ["claude", a.course_id], status: "planning", created: new Date().toISOString().slice(0, 10) });
				atomicWrite(path.join(dir, "brief.md"), str(a.brief_markdown, "brief_markdown").trimEnd() + "\n");
				ctx.events.emit("courses-changed");
				return text(`Wrote ${dir}/course.yaml and brief.md`);
			} },
		{ name: "start_research", endRun: true, description: "Start the jiraiya research job (standard depth) in the background. Ends this turn.",
			parameters: obj({ course_id: { type: "string" } }, ["course_id"]),
			execute: async (_id, a) => {
				const dir = courseDir(a.course_id);
				if (!fs.existsSync(path.join(dir, "brief.md"))) throw new Error("Write the brief first");
				const job = jobs.start("research", a.course_id,
					`/jiraiya standard. Question: the mission in brief.md. Brief: ${dir}/brief.md (don't re-scope). Folder: ${dir}/research/. For a project course, research the concepts the named tasks consume, not a field survey. Number every source so lessons can cite them.`,
					() => fs.existsSync(path.join(dir, "research", "report.md")));
				return text(`Research started (${job.id}). It takes several minutes; the app shows progress.`);
			} },
		{ name: "read_report", description: "Read the course's research/report.md.",
			parameters: obj({ course_id: { type: "string" } }, ["course_id"]),
			execute: async (_id, a) => text(fs.readFileSync(path.join(courseDir(a.course_id), "research", "report.md"), "utf8")) },
		{ name: "crystallize", endRun: true, description: "Write plan.md in the background with the crystallize skill's course schema, from the settled decisions. Ends this turn.",
			parameters: obj({ course_id: { type: "string" }, decisions: { type: "string" } }, ["course_id", "decisions"]),
			execute: async (_id, a) => {
				const dir = courseDir(a.course_id);
				if (!fs.existsSync(path.join(dir, "research", "report.md"))) throw new Error("Research is not done yet");
				const job = jobs.start("crystallize", a.course_id,
					`/crystallize Course plan schema (schemas/course.md). Course folder: ${dir}/ (course.yaml, brief.md, research/report.md exist). Settled decisions:\n${str(a.decisions, "decisions")}\nCite report source numbers. Write plan.md only; leave course.yaml status as planning.`,
					() => fs.existsSync(path.join(dir, "plan.md")));
				return text(`Crystallize started (${job.id}).`);
			} },
		{ name: "read_plan", description: "Read the course's plan.md.",
			parameters: obj({ course_id: { type: "string" } }, ["course_id"]),
			execute: async (_id, a) => text(fs.readFileSync(path.join(courseDir(a.course_id), "plan.md"), "utf8")) },
		{ name: "activate_course", description: "Set course.yaml status to active after the learner confirms the lesson list.",
			parameters: obj({ course_id: { type: "string" } }, ["course_id"]),
			execute: async (_id, a) => {
				const dir = courseDir(a.course_id);
				const file = path.join(dir, "course.yaml");
				if (!fs.existsSync(path.join(dir, "plan.md"))) throw new Error("No plan.md yet");
				atomicWrite(file, fs.readFileSync(file, "utf8").replace(/^status: .*$/m, "status: active"));
				ctx.events.emit("courses-changed");
				return text("Course is active.");
			} },
	];
}

// ---------- lessons: seed, start, finish ----------

function lessonBlock(planText, lessonId) {
	const m = planText.match(new RegExp(`^## ${lessonId} — (.+)\\n([\\s\\S]*?)(?=^## L\\d\\d — |(?![\\s\\S]))`, "m"));
	if (!m) throw new Error(`Lesson ${lessonId} not found in plan.md`);
	const field = (name) => m[2].match(new RegExp(`^- \\*\\*${name}:\\*\\* (.+)$`, "m"))?.[1]?.replace(/\s+#.*$/, "").trim() ?? "";
	return { id: lessonId, title: m[1].trim(), goal: field("Goal"), prerequisites: field("Prerequisites"), sources: field("Sources"), check: field("Check"), planTask: field("Plan task"), status: field("Status") };
}

function slug(s) { return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50); }

/** Resolve "report [3], [7]" to the report's numbered Sources lines. */
function resolveSources(dir, sourcesField) {
	const nums = [...sourcesField.matchAll(/\[(\d+)\]/g)].map((m) => m[1]);
	const report = path.join(dir, "research", "report.md");
	if (!nums.length || !fs.existsSync(report)) return [];
	const sources = (fs.readFileSync(report, "utf8").split(/^## Sources\s*$/m)[1] ?? "");
	return nums.map((n) => sources.match(new RegExp(`^${n}\\. (.+)$`, "m"))?.[0]).filter(Boolean);
}

// ---------- read-only views of course files (the Courses view) ----------

const FIXED_FILES = new Set(["course.yaml", "brief.md", "plan.md", "research/report.md", "weaknesses.md"]);
const LISTED_DIRS = new Set(["lessons", "proposals", "scorecards"]);
const MAX_FILE = 512 * 1024;
const listMd = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^[\w.-]+\.md$/.test(f) && !f.startsWith(".")).sort() : []);

/** One course file by allowlisted name: never a free path; contained by realpath; capped. */
function readCourseFile(courseId, name) {
	const dir = courseDir(courseId);
	const refuse = () => { throw new Error(`Not a course file: ${name}`); };
	const parts = typeof name === "string" ? name.split("/") : [];
	const listed = parts.length === 2 && LISTED_DIRS.has(parts[0]) && listMd(path.join(dir, parts[0])).includes(parts[1]);
	if (!FIXED_FILES.has(name) && !listed) refuse();
	const file = path.join(dir, name);
	if (!fs.existsSync(file)) refuse();
	const real = fs.realpathSync(file);
	if (!real.startsWith(fs.realpathSync(dir) + path.sep) || !fs.statSync(real).isFile()) refuse();
	const buf = fs.readFileSync(real);
	return { name, text: buf.subarray(0, MAX_FILE).toString("utf8"), truncated: buf.length > MAX_FILE };
}

/** Everything the detail pane shows for one course, read-only. */
function courseDetail(courseId) {
	const dir = courseDir(courseId);
	const course = parseCourseYaml(fs.readFileSync(path.join(dir, "course.yaml"), "utf8"));
	const planFile = path.join(dir, "plan.md");
	const planText = fs.existsSync(planFile) ? fs.readFileSync(planFile, "utf8") : "";
	const sheets = listMd(path.join(dir, "lessons"));
	// A field can run on over indented lines (a numbered Check list): the pane shows all of it.
	const full = (id, name, first) => {
		const block = planText.match(new RegExp(`^## ${id} — .+\\n([\\s\\S]*?)(?=^## L\\d\\d — |(?![\\s\\S]))`, "m"))?.[1] ?? "";
		const more = block.match(new RegExp(`^- \\*\\*${name}:\\*\\* .*\\n((?:[ \\t]+\\S.*(?:\\n|$))*)`, "m"))?.[1] ?? "";
		return [first, more.replace(/^[ \t]+/gm, "").trimEnd()].filter(Boolean).join("\n");
	};
	const lessons = parseLessons(planText).map((l) => {
		const b = lessonBlock(planText, l.id);
		const resolved = resolveSources(dir, b.sources);
		return { id: l.id, title: l.title, status: l.status, goal: full(l.id, "Goal", b.goal), prerequisites: full(l.id, "Prerequisites", b.prerequisites), sources: resolved.length ? resolved : (b.sources ? [b.sources] : []),
			check: full(l.id, "Check", b.check), planTask: b.planTask, sheet: sheets.find((f) => f.startsWith(l.id.slice(1) + "-")) ?? null };
	});
	const brief = path.join(dir, "brief.md");
	// The mission can run on as a list: take everything up to the next "**Field:**" line or heading.
	const mission = fs.existsSync(brief) ? (fs.readFileSync(brief, "utf8").match(/^\*\*Mission:\*\* ([\s\S]*?)(?=^\*\*[^*\n]+:\*\*|^#|(?![\s\S]))/m)?.[1]?.trim() ?? "") : "";
	return {
		id: courseId, title: course.title ?? courseId, kind: course.kind ?? "topic", status: course.status, stage: stageOf(dir, course),
		project: course.kind === "project" && course.project ? { repo: course.project.repo ?? "", plan: course.project.plan ?? "", tasks: course.project.tasks ?? [] } : null,
		mission, lessons,
		files: { brief: fs.existsSync(brief), report: fs.existsSync(path.join(dir, "research", "report.md")), proposals: listMd(path.join(dir, "proposals")).reverse() },
	};
}

/** Every mock in interview-prep/weaknesses.md, newest first, with its scorecard and session. */
function mockHistory(dir) {
	const w = path.join(dir, "weaknesses.md");
	if (!fs.existsSync(w)) return [];
	const out = [];
	for (const block of fs.readFileSync(w, "utf8").split(/^(?=## )/m)) {
		const head = block.match(/^## (\S+) · system design · (.+)$/m);
		if (!head) continue;
		const score = block.match(/^- \*\*Score:\*\* (.+?)(?: · hints .*)?$/m)?.[1] ?? "";
		const file = block.match(/^- \*\*Scorecard:\*\* scorecards\/([\w.-]+\.md)$/m)?.[1] ?? null;
		const sheet = file && path.join(dir, "scorecards", file);
		const chatId = sheet && fs.existsSync(sheet) ? (fs.readFileSync(sheet, "utf8").match(/\*\*Session:\*\* (\S+)/)?.[1] ?? null) : null;
		out.push({ date: head[1], problem: head[2].trim(), score, scorecard: file, chatId });
	}
	return out.reverse();
}

/** For a project course: the plan task's heading and its first unchecked step. */
function projectTask(course, planTaskField) {
	const n = planTaskField.match(/Task (\d+)/)?.[1];
	if (!n || !course.project?.repo || !course.project?.plan) return null;
	const file = path.resolve(course.project.repo, course.project.plan);
	if (!file.startsWith(PROJECTS_ROOT + path.sep) || !fs.existsSync(file)) return null;
	const sec = fs.readFileSync(file, "utf8").match(new RegExp(`^### Task ${n}:[\\s\\S]*?(?=^### Task \\d+:|^## )`, "m"))?.[0];
	if (!sec) return null;
	return { heading: sec.split("\n")[0].replace(/^### /, ""), nextStep: (sec.match(/^- \[ \] \*\*(.+?)\*\*/m)?.[1] ?? "all steps checked").replace(/\.$/, "") };
}

function lessonSeed(courseId, lessonId) {
	const dir = courseDir(courseId);
	const course = parseCourseYaml(fs.readFileSync(path.join(dir, "course.yaml"), "utf8"));
	const planText = fs.readFileSync(path.join(dir, "plan.md"), "utf8");
	const lesson = lessonBlock(planText, lessonId);
	const passed = parseLessons(planText).filter((l) => l.status.startsWith("passed")).map((l) => `${l.id} ${l.title}`);
	const brief = fs.existsSync(path.join(dir, "brief.md")) ? fs.readFileSync(path.join(dir, "brief.md"), "utf8") : "";
	const mission = brief.match(/^\*\*Mission:\*\* (.+)$/m)?.[1] ?? "";
	const sheets = fs.existsSync(path.join(dir, "lessons")) ? fs.readdirSync(path.join(dir, "lessons")).filter((f) => f.endsWith(".md")).sort() : [];
	const prevNum = Number(lessonId.slice(1)) - 1;
	const prevSheet = sheets.find((f) => f.startsWith(String(prevNum).padStart(2, "0") + "-"));
	const prevSummary = prevSheet ? fs.readFileSync(path.join(dir, "lessons", prevSheet), "utf8").split("\n").slice(0, 25).join("\n") : "";
	const task = course.kind === "project" ? projectTask(course, lesson.planTask) : null;
	return [
		`COURSE LESSON. You are teaching course "${course.title}" (folder "${course.lh_folder}"). This session is lesson ${lesson.id} — ${lesson.title}.`,
		`Learner mission: ${mission}`,
		`Goal of this lesson: ${lesson.goal}`,
		`Prerequisites: ${lesson.prerequisites}. Lessons already passed: ${passed.join("; ") || "none"}.`,
		prevSummary ? `Previous lesson's reference sheet (start):\n${prevSummary}` : "",
		task ? `This concept serves ${course.project.repo} plan ${task.heading}; its next unchecked step is "${task.nextStep}".` : "",
		`Ground claims in these sources and cite them:\n${resolveSources(dir, lesson.sources).join("\n") || lesson.sources}`,
		`Still probe the learner's actual level first; this seed sets the goal, not the level. Teach toward the goal, then end the lesson by running this check: ${lesson.check}. Prefer typed answers over multiple choice.`,
	].filter(Boolean).join("\n\n");
}

/** Compact transcript of a native session for the reference-sheet writer. */
function transcriptOf(record) {
	const textOf = (m) => typeof m.content === "string" ? m.content : (m.content ?? []).map((p) =>
		p.type === "text" ? p.text : p.type === "toolCall" ? `[${p.name}] ${JSON.stringify(p.arguments).slice(0, 1500)}` : "").filter(Boolean).join("\n");
	return (record?.messages ?? []).filter((m) => ["user", "assistant", "toolResult"].includes(m.role))
		.map((m) => `${m.role === "user" ? "LEARNER" : m.role === "assistant" ? "TUTOR" : "TOOL RESULT"}: ${textOf(m)}`).join("\n\n").slice(-90_000);
}

async function finishLesson(ctx, courseId, lessonId, chatId, passed) {
	const dir = courseDir(courseId);
	const planFile = path.join(dir, "plan.md");
	const planText = fs.readFileSync(planFile, "utf8");
	const lesson = lessonBlock(planText, lessonId);
	const record = ctx.learning.getSession(chatId);
	if (!record) throw new Error("That session no longer exists");
	// An empty session must not produce a reference sheet or change the lesson's status.
	const spoken = (record.messages ?? []).filter((m) => m.role === "user" || m.role === "assistant");
	if (!spoken.some((m) => m.role === "user") || !spoken.some((m) => m.role === "assistant")) {
		throw new Error(`${lesson.id}'s session has no lesson in it yet (no exchange between you and the tutor). Open it and learn first; nothing was changed.`);
	}
	const catalog = await ctx.inference.catalog();
	const slot = catalog.slots?.strong ?? catalog.slots?.cheap;
	if (!slot) throw new Error("Configure a model slot (Settings -> Models) to write the reference sheet");
	const prompt = `Write a reference sheet in Markdown for lesson ${lesson.id} — ${lesson.title} of a course, from the session transcript below. It is what the learner comes back to later. Sections, in order: "# ${lesson.id} — ${lesson.title}", "**Goal:** ${lesson.goal}", "## Definitions" (terms taught, one line each), "## Steps and mechanisms" (how it works, as lists), "## Pitfalls" (misconceptions the learner hit or was warned about), "## Sources" (only sources the tutor actually cited), "## Check" (the check "${lesson.check}", the learner's answers in brief, and whether each was right). Only include what the transcript supports; no invented content. Lists, not prose.\n\nTRANSCRIPT:\n${transcriptOf(record)}`;
	const msg = await ctx.inference.complete({
		model: { ...slot.model, ...(slot.thinkingLevel ? { thinkingLevel: slot.thinkingLevel } : {}) },
		context: { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
		purpose: "user",
	});
	if (msg.stopReason === "error" || msg.stopReason === "aborted") throw new Error(`Reference sheet failed: ${msg.errorMessage ?? msg.stopReason}`);
	const sheet = (msg.content ?? []).filter((p) => p.type === "text").map((p) => p.text).join("\n").trim();
	if (!sheet) throw new Error("The model returned an empty reference sheet");
	fs.mkdirSync(path.join(dir, "lessons"), { recursive: true });
	const file = path.join(dir, "lessons", `${lessonId.slice(1)}-${slug(lesson.title)}.md`);
	atomicWrite(file, sheet + "\n");
	const date = new Date().toISOString().slice(0, 10);
	const updated = planText.replace(new RegExp(`(^## ${lessonId} — [\\s\\S]*?^- \\*\\*Status:\\*\\* ).*$`, "m"), `$1${passed ? "passed" : "taught"} ${date}`);
	atomicWrite(planFile, updated);
	ctx.events.emit("courses-changed");
	return { sheet: path.relative(LEARNING_ROOT, file), status: `${passed ? "passed" : "taught"} ${date}` };
}

// ---------- mock interviews (Task 14) ----------
// Rubric, weights, hint ladder, run of show and debrief adapted from design-room
// (https://github.com/nirmata78/design-room, MIT): guides/interviewer-guide.md,
// levels.md §2, Scorecard-Template.md.

const DIMENSIONS = ["Requirements & scoping", "Estimation", "High-level design", "Technical depth", "Trade-off reasoning",
	"Operations, reliability & cost", "Communication & collaboration", "Handling ambiguity & pushback", "Leadership signal (technical)"];
// levels.md §2, senior column: H = 1.5, N = 1.0, L = 0.5.
const SENIOR_WEIGHTS = [1.0, 1.0, 1.5, 1.5, 1.0, 0.5, 1.0, 1.0, 0.5];

function interviewInstructions(previousProblems) {
	return `MOCK SYSTEM DESIGN INTERVIEW (senior IC bar, untimed). You are the interviewer, not a tutor. Do not probe, plan or teach a lesson.

SETUP
- Invent ONE fresh system design problem for this session, with concrete scale numbers (users, QPS, data size, latency target). Prefer data-intensive, streaming or distributed-systems problems. Do not reuse these earlier problems: ${previousProblems.length ? previousProblems.join("; ") : "none yet"}.
- Frame it once: "Please drive: think out loud, ask me anything, treat me as a teammate." Read the prompt once, then let the candidate lead.
- Untimed, but walk the phases in this order and say when you move on: requirements & scope, estimation, high-level design, deep dives (you drive: 2-3 probes, two levels deep), wrap-up (failure, scale, cost, a four-sentence summary).

IN THE ROOM
- Answer requirement questions briefly and decisively; invent consistent answers.
- Follow-up ladder, aimed at decisions the candidate already made: "Why that choice?"; "What are the alternatives and what did you trade away?"; "What happens when this fails / doubles / 10x?"; "How would you know it's broken in production?"; "What would you cut with half the time or budget?"
- Never teach mid-round, never lead ("don't you think you need a cache?"), never rescue a pause early.
- When the candidate is genuinely stuck, help in rungs and COUNT them: (a) re-ask the requirement, (b) narrow the area, (c) name the tension not the answer, (d) offer a binary choice. If they cannot proceed even after (d), that is the floor: give the answer and count it.
- Ask questions in plain chat, not with question cards, as a real interviewer would.

DEBRIEF (when the wrap-up is done, or the candidate says stop)
1. Ask first: "How do you think that went? What would you change?" Wait for the answer.
2. Headline: the one thing that most affected the outcome.
3. Two strengths and two improvements, each quoting a moment.
4. Exactly one drill to practise next.
5. Call record_scorecard: every dimension scored 1-4 against the SENIOR bar with a verbatim quote as evidence, or score null when it was never probed (never a default 2). A wall of 4s means you under-probed. Then show the candidate the weighted score and outcome the tool returns.`;
}

function weightedOutcome(scores) {
	let num = 0, den = 0, cap = false;
	scores.forEach((s, i) => {
		if (s == null) return;
		num += SENIOR_WEIGHTS[i] * s; den += SENIOR_WEIGHTS[i];
		if (s === 1 && SENIOR_WEIGHTS[i] === 1.5) cap = true;
	});
	if (!den) return { weighted: null, outcome: "unscored" };
	const w = Math.round((num / den) * 100) / 100;
	let outcome = w >= 3.25 ? "strong hire" : w >= 2.75 ? "hire" : w >= 2.25 ? "lean no" : "no hire";
	if (cap && (outcome === "strong hire" || outcome === "hire")) outcome = "lean no (capped: a 1 on a heavily weighted dimension)";
	return { weighted: w, outcome };
}

const INTERVIEW_DIR = () => path.join(LEARNING_ROOT, "interview-prep");

function ensureInterviewCourse() {
	const dir = INTERVIEW_DIR();
	fs.mkdirSync(path.join(dir, "scorecards"), { recursive: true });
	if (!fs.existsSync(path.join(dir, "course.yaml"))) {
		writeCourseYaml(dir, { id: "interview-prep", title: "Interview prep", kind: "topic", project: null, lh_folder: "Interview prep",
			ticktick_list: "Jobs", tags: ["claude", "interview-prep"], status: "active", created: new Date().toISOString().slice(0, 10) });
	}
	const w = path.join(dir, "weaknesses.md");
	if (!fs.existsSync(w)) atomicWrite(w, "# Interview weaknesses\n\nStanding log: one entry per mock interview, newest last. Each drill becomes a proposed TickTick task (Jobs) at the next review.\n");
	return dir;
}

function previousProblems() {
	const w = path.join(INTERVIEW_DIR(), "weaknesses.md");
	if (!fs.existsSync(w)) return [];
	return [...fs.readFileSync(w, "utf8").matchAll(/^## \S+ · system design · (.+)$/gm)].map((m) => m[1]).slice(-15);
}

function interviewTools(ctx, binding) {
	return [
		{ name: "interview_brief", label: "interview brief",
			description: "Instructions for this mock interview session. Call before anything else.",
			parameters: { type: "object", properties: {}, additionalProperties: false },
			execute: async () => text(interviewInstructions(previousProblems())) },
		{ name: "record_scorecard", label: "record scorecard",
			description: "Record the mock interview's scorecard and drill after the debrief. Returns the weighted score and outcome.",
			parameters: { type: "object", additionalProperties: false, required: ["problem", "scores", "hints", "strengths", "improvements", "drill"], properties: {
				problem: { type: "string", description: "Problem title with its key numbers, e.g. 'URL shortener (p95 120 ms, 40k QPS)'" },
				scores: { type: "array", minItems: 9, maxItems: 9, description: `One per dimension in this order: ${DIMENSIONS.join("; ")}`,
					items: { type: "object", additionalProperties: false, required: ["score", "evidence"], properties: {
						score: { type: ["integer", "null"], minimum: 1, maximum: 4 }, evidence: { type: "string" } } } },
				hints: { type: "object", additionalProperties: false, required: ["a", "b", "c", "d", "floor"], properties: {
					a: { type: "integer", minimum: 0 }, b: { type: "integer", minimum: 0 }, c: { type: "integer", minimum: 0 }, d: { type: "integer", minimum: 0 }, floor: { type: "integer", minimum: 0 } } },
				strengths: { type: "array", items: { type: "string" }, maxItems: 3 },
				improvements: { type: "array", items: { type: "string" }, maxItems: 3 },
				drill: { type: "string" },
			} },
			execute: async (_id, a) => {
				const scores = a.scores.map((s) => (s.score == null ? null : Number(s.score)));
				a.scores.forEach((s, i) => { if (s.score != null && !String(s.evidence ?? "").trim()) throw new Error(`${DIMENSIONS[i]} is scored but has no evidence quote`); });
				const { weighted, outcome } = weightedOutcome(scores);
				const dir = ensureInterviewCourse();
				const date = new Date().toISOString().slice(0, 10);
				const problem = str(a.problem, "problem", 200).replace(/\n/g, " ");
				const rows = DIMENSIONS.map((d, i) => `| ${d} | ${SENIOR_WEIGHTS[i]} | ${scores[i] ?? "—"} | ${(a.scores[i].evidence ?? "").replace(/\|/g, "/").replace(/\n/g, " ")} |`).join("\n");
				const hints = `a ${a.hints.a} · b ${a.hints.b} · c ${a.hints.c} · d ${a.hints.d} · floor ${a.hints.floor}`;
				const sheet = `# Mock · system design · ${problem}\n\n**Date:** ${date} · **Level:** senior IC · **Session:** ${binding.chatId ?? ""}\n**Weighted score:** ${weighted ?? "—"} / 4 · **Outcome:** ${outcome}\n**Hints used:** ${hints}\n\n| Dimension | Weight | Score | Evidence |\n|---|:-:|:-:|---|\n${rows}\n\n## Strengths\n${a.strengths.map((s) => `- ${s}`).join("\n")}\n\n## Improvements\n${a.improvements.map((s) => `- ${s}`).join("\n")}\n\n## Drill\n- ${a.drill}\n\nRubric adapted from design-room (MIT).\n`;
				const sheetFile = path.join(dir, "scorecards", `${date}-${slug(problem)}.md`);
				atomicWrite(sheetFile, sheet);
				const entry = `\n## ${date} · system design · ${problem}\n- **Score:** ${weighted ?? "—"} / 4, ${outcome} · hints ${hints}\n${a.improvements.map((s) => `- **Weakness:** ${s}`).join("\n")}\n- **Drill:** ${str(a.drill, "drill", 500).replace(/\n/g, " ")}\n- **Scorecard:** scorecards/${path.basename(sheetFile)}\n`;
				fs.appendFileSync(path.join(dir, "weaknesses.md"), entry);
				ctx.events.emit("courses-changed");
				return text(`Recorded. Weighted score ${weighted ?? "—"} / 4 (senior IC bar): ${outcome}. Scorecard: interview-prep/scorecards/${path.basename(sheetFile)}. The drill is proposed as a TickTick task at the next review.`);
			} },
	];
}

// ---------- planner inside a native session ----------

const SESSION_INSTRUCTIONS = `${INSTRUCTIONS}

THIS IS A PLANNING SESSION, NOT A LESSON. For the whole session:
- Do not probe, plan or teach a lesson. You are the course planner above.
- Ask every question with ask_user_question: one question per call; options in the recommended order with the first labelled "(recommended)"; leave options out for typed answers. These questions are not graded.
- The "ask" tool named above does not exist here; ask_user_question replaces it.
- start_research and crystallize start background jobs. After calling one, tell the learner to reply "research done" or "plan written" in this session when the Courses view shows the job finished, then stop.`;

/** Native tools for a bound planner session: the planner's server tools, minus the plugin-view "ask". */
function sessionTools(ctx, jobs, binding, onBrief) {
	const tools = plannerTools(ctx, jobs).map((t) => ({
		name: t.name, label: t.name.replaceAll("_", " "), description: t.description, parameters: t.parameters,
		execute: async (id, args, signal) => {
			if (signal?.aborted || ctx.signal.aborted) throw new Error("Cancelled");
			const out = await t.execute(id, args, signal);
			if (t.name === "write_brief") onBrief(args.course_id); // the session now belongs to this course
			return out;
		},
	}));
	tools.unshift({
		name: "course_planner_brief", label: "course planner brief",
		description: "Instructions for this course-planning session. Call before anything else.",
		parameters: { type: "object", properties: {}, additionalProperties: false },
		execute: async () => text(`${SESSION_INSTRUCTIONS}\n\nThe learner's request: ${binding.request}`),
	});
	return tools;
}

exports.activate = (ctx) => {
	const jobs = createJobs(ctx);
	const bindFile = path.join(ctx.dataDirectory, "sessions.json");
	let bindings = {};
	try { bindings = JSON.parse(fs.readFileSync(bindFile, "utf8")); } catch (e) { if (e.code !== "ENOENT") throw e; }
	ctx.registerInstructions({ agents: ["prober", "teacher"],
		text: "Course sessions: if a tool named course_lesson_context is in your toolset, this session is a course lesson; call it first, before probing, and use what it returns as the session's goal, sources and closing check (you still probe the learner's real level). If a tool named course_planner_brief is in your toolset, this session is a course-planning session: call it first and follow what it returns for the whole session instead of your usual teaching flow. If a tool named interview_brief is in your toolset, this session is a mock interview: call it first and act as the interviewer it describes for the whole session, not as a tutor. If none of these tools is present, ignore this note." });
	ctx.registerTools({ agents: ["prober", "teacher"], create: (c) => {
		const b = bindings[c.chatId];
		if (!b) return [];
		// After write_brief the view renames this session and files it into the course folder.
		if (b.mode === "planner") return sessionTools(ctx, jobs, b, (courseId) => {
			bindings = { ...bindings, [c.chatId]: { ...bindings[c.chatId], courseId, needsFiling: true } };
			saveBindings();
			ctx.events.emit("courses-changed");
		});
		if (b.mode === "interview") return interviewTools(ctx, { ...b, chatId: c.chatId });
		return [{ name: "course_lesson_context", label: "course lesson context",
			description: "This course lesson's goal, prior lessons, project task, sources and closing check. Call before anything else.",
			parameters: { type: "object", properties: {}, additionalProperties: false },
			execute: async () => text(lessonSeed(b.course, b.lesson)) }];
	} });
	const saveBindings = () => { fs.mkdirSync(ctx.dataDirectory, { recursive: true }); atomicWrite(bindFile, JSON.stringify(bindings, null, "\t")); };

	const input = (v) => { if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("Expected an object"); return v; };

	// ---- course folders: {courseId: LearnHarness folder id} in data/folders.json ----
	// The view creates folders and files sessions through the private
	// /api/graph/sources routes (browser-side); the backend only remembers ids
	// (create-folder is not idempotent) and which sessions still need filing.
	const folderFile = path.join(ctx.dataDirectory, "folders.json");
	let folders = {};
	try { folders = JSON.parse(fs.readFileSync(folderFile, "utf8")); } catch (e) { if (e.code !== "ENOENT") throw e; }
	const saveFolders = () => { fs.mkdirSync(ctx.dataDirectory, { recursive: true }); atomicWrite(folderFile, JSON.stringify(folders, null, "\t")); };
	const courseYaml = (courseId) => {
		const file = path.join(courseDir(courseId), "course.yaml");
		return fs.existsSync(file) ? parseCourseYaml(fs.readFileSync(file, "utf8")) : null;
	};
	const folderName = (courseId) => {
		const c = courseYaml(courseId);
		if (!c) { if (courseId === "interview-prep") return "Interview prep"; throw new Error(`No course.yaml for ${courseId}`); }
		return c.lh_folder || c.title || courseId;
	};
	ctx.handle("folderFor", (v) => {
		const courseId = input(v).courseId;
		courseDir(courseId);
		return { courseId, folderId: folders[courseId] ?? null, name: folderName(courseId) };
	});
	ctx.handle("setFolder", (v) => {
		const x = input(v);
		courseDir(x.courseId);
		folders = { ...folders, [x.courseId]: str(x.folderId, "folderId", 100) };
		saveFolders();
		return { ok: true };
	});
	/** Sessions still to rename/file: planner sessions get "Plan: <course title>" (session titles cap at 72). */
	ctx.handle("toFile", () => Object.entries(bindings).filter(([, b]) => b.needsFiling && b.courseId).map(([chatId, b]) => ({
		chatId, courseId: b.courseId,
		title: b.mode === "planner" ? `Plan: ${courseYaml(b.courseId)?.title ?? b.courseId}`.slice(0, 72) : null,
	})));
	ctx.handle("filed", (v) => {
		const chatId = str(input(v).chatId, "chatId", 100);
		if (bindings[chatId]) { bindings = { ...bindings, [chatId]: { ...bindings[chatId], needsFiling: false } }; saveBindings(); }
		return { ok: true };
	});
	ctx.handle("plannerSessions", () => {
		const live = new Set(ctx.learning.listSessions().map((s) => s.id));
		return Object.entries(bindings).filter(([, b]) => b.mode === "planner")
			.map(([chatId, b]) => ({ chatId, courseId: b.courseId ?? null, request: b.request, at: b.at, exists: live.has(chatId) }));
	});
	ctx.handle("boundChats", () => Object.keys(bindings));
	// Course rows with progress for the list: passed / total, and started (any lesson
	// taught or passed, or any lesson session that still exists).
	ctx.handle("courses", () => {
		const data = listCourses();
		const live = new Set(ctx.learning.listSessions().map((s) => s.id));
		const withSession = new Set(Object.entries(bindings).filter(([id, b]) => b.mode === "lesson" && live.has(id)).map(([, b]) => b.courseId ?? b.course));
		return { ...data, courses: data.courses.map((c) => ({ ...c,
			passed: c.lessons.filter((l) => l.status.startsWith("passed")).length, total: c.lessons.length,
			started: withSession.has(c.id) || c.lessons.some((l) => /^(taught|passed)/.test(l.status)) })) };
	});
	ctx.handle("courseDetail", (v) => courseDetail(input(v).courseId));
	ctx.handle("readCourseFile", (v) => { const x = input(v); return readCourseFile(x.courseId, x.name); });
	ctx.handle("mocks", () => {
		const live = new Set(ctx.learning.listSessions().map((s) => s.id));
		return mockHistory(INTERVIEW_DIR()).map((m) => ({ ...m, exists: !!m.chatId && live.has(m.chatId) }));
	});
	// Focus hint for the "Course" top-bar action: ctx.app.openView takes no parameters,
	// so the action stores where to land and the view takes it once on mount.
	let focus = null;
	ctx.handle("focusFor", (v) => {
		const b = bindings[str(input(v).chatId, "chatId", 100)];
		focus = !b ? null
			: b.mode === "lesson" ? { tab: "courses", courseId: b.courseId ?? b.course, lessonId: b.lesson }
			: b.mode === "planner" ? { tab: "plan", ...(b.courseId ? { courseId: b.courseId } : {}) }
			: { tab: "mocks" };
		if (focus) ctx.events.emit("focus-changed");
		return focus;
	});
	ctx.handle("takeFocus", () => { const f = focus; focus = null; return f; });
	ctx.handle("jobs", () => jobs.list());
	ctx.handle("bindPlanner", (v) => {
		const x = input(v);
		const chatId = str(x.chatId, "chatId", 100);
		const courseId = x.courseId == null ? null : x.courseId;
		if (courseId !== null) courseDir(courseId); // a resume names its course up front
		bindings = { ...bindings, [chatId]: { mode: "planner", request: str(x.request, "request", 2000), courseId, needsFiling: courseId !== null, at: new Date().toISOString() } };
		saveBindings();
		return { chatId };
	});
	ctx.handle("bindInterview", (v) => {
		const x = input(v);
		ensureInterviewCourse();
		bindings = { ...bindings, [str(x.chatId, "chatId", 100)]: { mode: "interview", track: "system-design", level: "senior", courseId: "interview-prep", needsFiling: true, at: new Date().toISOString() } };
		saveBindings();
		return { ok: true };
	});
	ctx.handle("lessonTitle", (v) => {
		const x = input(v);
		const dir = courseDir(x.courseId);
		const course = parseCourseYaml(fs.readFileSync(path.join(dir, "course.yaml"), "utf8"));
		const l = lessonBlock(fs.readFileSync(path.join(dir, "plan.md"), "utf8"), str(x.lessonId, "lessonId", 4));
		lessonSeed(x.courseId, l.id); // fail early if the seed can't be built
		return { title: `${course.title} · ${l.id} ${l.title}` };
	});
	ctx.handle("bindLesson", (v) => {
		const x = input(v);
		courseDir(x.courseId);
		const lessonId = str(x.lessonId, "lessonId", 4);
		if (!/^L\d\d$/.test(lessonId)) throw new Error("Invalid lesson id");
		bindings = { ...bindings, [str(x.chatId, "chatId", 100)]: { mode: "lesson", course: x.courseId, courseId: x.courseId, lesson: lessonId, needsFiling: true, at: new Date().toISOString() } };
		saveBindings();
		ctx.events.emit("courses-changed");
		return { ok: true };
	});
	/** Lesson sessions per course: [{chatId, lesson, at, exists}] for the cards. */
	ctx.handle("lessonSessions", () => {
		const live = new Set(ctx.learning.listSessions().map((s) => s.id));
		return Object.entries(bindings).filter(([, b]) => b.mode === "lesson")
			.map(([chatId, b]) => ({ chatId, course: b.course, lesson: b.lesson, at: b.at, exists: live.has(chatId) }));
	});
	// ---- course tasks (Task 13): read tasks.json, append Done clicks for approve ----
	const readDone = (dir) => {
		const f = path.join(dir, "tasks-done.jsonl");
		return fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)) : [];
	};
	ctx.handle("tasks", () => {
		const out = [];
		const all = [...listCourses().courses, ...(fs.existsSync(path.join(INTERVIEW_DIR(), "tasks.json")) ? [{ id: "interview-prep", title: "Interview prep" }] : [])];
		for (const c of all) {
			const dir = courseDir(c.id);
			const f = path.join(dir, "tasks.json");
			if (!fs.existsSync(f)) continue;
			const pendingDone = new Set(readDone(dir).map((d) => d.lesson));
			const tasks = JSON.parse(fs.readFileSync(f, "utf8")).filter((t) => t.status === "open" || t.status === "proposed")
				.map((t) => ({ lesson: t.lesson, title: t.title, status: t.status, pendingDone: pendingDone.has(t.lesson) }));
			if (tasks.length) out.push({ course: c.id, title: c.title, tasks });
		}
		return out;
	});
	ctx.handle("markDone", (v) => {
		const x = input(v);
		const dir = courseDir(x.courseId);
		const f = path.join(dir, "tasks.json");
		const task = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")).find((t) => t.lesson === x.lesson) : null;
		if (!task) throw new Error(`No task for ${x.lesson} in ${x.courseId}`);
		if (task.status !== "open") throw new Error(`${x.lesson} isn't in TickTick yet (status ${task.status}); run /korosensei approve first`);
		if (readDone(dir).some((d) => d.lesson === x.lesson)) return { already: true };
		fs.appendFileSync(path.join(dir, "tasks-done.jsonl"), JSON.stringify({ ts: new Date().toISOString(), lesson: x.lesson, ticktick_id: task.ticktick_id }) + "\n");
		ctx.events.emit("courses-changed");
		return { ok: true };
	});
	ctx.handle("finishLesson", async (v) => {
		const x = input(v);
		const b = bindings[str(x.chatId, "chatId", 100)];
		if (!b || b.mode !== "lesson") throw new Error("That session is not a course lesson");
		return finishLesson(ctx, b.course, b.lesson, x.chatId, x.passed === true);
	});
};

// Exported for tests only.
exports._test = { courseDir, parseCourseYaml, parseLessons, stageOf, listCourses, LEARNING_ROOT };
