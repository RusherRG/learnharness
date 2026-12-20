// Mount test for the course-planner frontend: runs activate() and mounts every
// registered view against a fake DOM and stand-in host widgets. Catches what a
// syntax check can't, e.g. a const used before its definition at mount time
// ("Cannot access 'guarded' before initialization", 2026-12-19).
//
// Widget props go through the host's own validators (components/plugin-ui-controls.tsx)
// at mount and on every update, so a prop the app would reject fails here too
// ("value must identify an option", 2026-12-19). That import needs tsx:
//
//   ../node_modules/.bin/tsx test/mount.test.mjs [path/to/main.js]   exit 0 = every view mounted
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const mainPath = path.resolve(process.argv[2] ?? path.join(here, "..", "plugin", "main.js"));

// Load the host validators before the fake DOM below: the module touches document on import.
const repo = path.resolve(here, "..", "..", "..");
let validators = {};
try { validators = await import(pathToFileURL(path.join(repo, "components", "plugin-ui-controls.tsx")).href); }
catch (e) { if (!process.argv.includes("--no-validate")) throw new Error(`host validators unavailable (run with tsx): ${e.message}`); }
// Badge colours are checked with CSS.supports; disclosure content must be an HTMLElement.
globalThis.CSS = { supports: () => true };
globalThis.HTMLElement = class {};
const badge = await import(pathToFileURL(path.join(repo, "components", "plugin-badge.ts")).href).catch(() => ({}));
validators = { ...validators, validateSegmentedControl: validators.validateSelect, validateBadge: badge.validateBadge };
const node = () => Object.assign(new HTMLElement(), {
	children: [], dataset: {}, style: {}, hidden: false, classList: { add() {}, remove() {} },
	setAttribute() {}, append(c) { this.children.push(c); }, replaceChildren() { this.children = []; },
	querySelectorAll() { return []; }, scrollIntoView() {},
});
globalThis.document = { createElement: () => node() };

const validate = (name, props) => {
	const fn = validators[`validate${name.replace(/^mount/, "")}`];
	if (fn) { try { fn(props); } catch (e) { throw new Error(`${name}: ${e.message} ${JSON.stringify(props, (k, v) => (typeof v === "function" ? undefined : v))}`); } }
};
const latest = new Map(); // widget name -> props after its last update
const widget = (name, props) => ({ update(next) { props = { ...props, ...next }; validate(name, props); latest.set(name, props); }, dispose() {} });
const buttons = []; // labels of every host button mounted
const clicks = new Map(); // label -> onClick of the last button mounted with it
// Private routes the view calls with fetch: record each call, answer like the app.
const fetched = [];
globalThis.fetch = async (url, init = {}) => {
	const method = init.method ?? "GET";
	const body = init.body ? JSON.parse(init.body) : null;
	fetched.push({ url, method, body });
	const json = url === "/api/chats" ? { id: "chat-1", title: body.title }
		: url === "/api/graph/sources" && method === "GET" ? { organization: { version: 1, folders: [], placements: {} }, sources: [] }
		: body?.action === "create-folder" ? { createdFolderId: "folder_x" } : {};
	return { ok: true, status: 200, json: async () => json };
};
const views = [];
const course = { id: "c", title: "C", kind: "project", status: "active", stage: "active", passed: 0, total: 1, started: false,
	lessons: [{ id: "L01", title: "t", status: "todo" }], next: { id: "L01", title: "t", status: "todo" } };
const planning = { id: "p", title: "P", kind: "topic", status: "planning", stage: "grill", passed: 0, total: 0, started: false, lessons: [], next: null };
const detail = { id: "c", title: "C", kind: "project", status: "active", stage: "active", project: { repo: "/r", plan: "/r/plan.md", tasks: [16] }, mission: "m",
	lessons: [{ id: "L01", title: "t", status: "todo", goal: "g", prerequisites: "none", sources: ["1. a"], check: "c", planTask: "none", sheet: null }],
	files: { brief: true, report: true, proposals: ["2026-12-19.md"] } };
const tasks = [{ course: "c", title: "C", tasks: [{ lesson: "L01", title: "Learn C: L01 t", status: "open", pendingDone: false },
	{ lesson: "L02", title: "Learn C: L02 u", status: "proposed", pendingDone: false }] }];
const replies = { courses: { root: "/x", courses: [course, planning] }, jobs: [], lessonSessions: [], tasks, courseDetail: detail, takeFocus: { tab: "plan", courseId: "c" },
	readCourseFile: { name: "brief.md", text: "# B", truncated: false }, boundChats: ["s1"],
	mocks: [{ date: "2026-12-19", problem: "X (1k QPS)", score: "3 / 4, hire", scorecard: "2026-12-19-x.md", chatId: "m1", exists: true }],
	lessonTitle: { title: "C · L01 t" }, plannerSessions: [{ chatId: "pl1", courseId: "p", request: "plan p", at: "2026-12-20", exists: true }], bindLesson: { ok: true }, folderFor: { courseId: "c", folderId: null, name: "C" }, setFolder: { ok: true }, filed: { ok: true }, toFile: [] };
const panels = [];
const segmented = []; // props of every segmented control mounted
const actions = [], placements = [];
const ctx = {
	registerView: (v) => views.push(v), registerAction: (a) => actions.push(a), placeAction: (p) => placements.push(p), refreshActions() {},
	registerSidePanel: (panel) => { panels.push(panel); return { open() {}, dispose() {} }; },
	ui: new Proxy({}, { get: (_t, name) => (_box, props, options) => {
		if (name === "mountButton") { buttons.push(props.label); clicks.set(props.label, props.onClick); }
		if (name === "mountSegmentedControl") segmented.push(props);
		validate(name, props);
		// Mount disclosure content once, open or not, so its inner widgets validate too.
		if (name === "mountDisclosure" && typeof props.content === "function") props.content(node(), options?.signal ?? new AbortController().signal);
		return widget(name, props);
	} }),
	call: async (op) => replies[op] ?? null,
	onNotification: () => () => {}, onResync: () => () => {},
	app: { openSession() {}, openView() {} },
};

const mod = await import(pathToFileURL(mainPath).href);
mod.activate(ctx);
if (!views.length) throw new Error("activate() registered no views");
// The Course top-bar action: enabled only on sessions the plugin bound.
await new Promise((r) => setTimeout(r, 10));
const courseAction = actions.find((a) => a.id === "course");
if (!courseAction || typeof courseAction.disabled !== "function") throw new Error("no Course action with a disabled predicate");
const on = (sessionId) => !courseAction.disabled({ placement: "top-bar", surface: "session", sessionId, kind: "teaching" });
if (on("s2") || !on("s1")) throw new Error(`Course action enabled wrongly: s1=${on("s1")} s2=${on("s2")}`);
if (!placements.some((p) => p.actionId === "course" && p.location === "top-bar")) throw new Error("Course action is not placed in the top bar");
console.log("course action ok");
for (const view of views) {
	const ac = new AbortController();
	const root = node();
	const cleanup = view.mount(root, ac.signal);
	await new Promise((r) => setTimeout(r, 50)); // let the initial loads settle
	// guarded() turns a thrown error (a rejected prop included) into the view's alert line.
	const walk = (n) => [n, ...(n.children ?? []).flatMap(walk)];
	const shown = walk(root).find((n) => n.className === "cp-error" && n.textContent);
	if (shown) throw new Error(`view ${view.id} shows an error: ${shown.textContent}`);
	if (view.id === "courses") {
		// Starting a lesson creates its session, then files it into the course's folder.
		await clicks.get("Start L01")();
		const move = fetched.find((f) => f.body?.action === "move");
		if (!move || move.body.id !== "chat-1" || move.body.parentId !== "folder_x" || move.body.kind !== "source")
			throw new Error(`Start L01 did not file its session: ${JSON.stringify(fetched)}`);
		if (!fetched.some((f) => f.body?.action === "create-folder" && f.body.name === "C" && f.body.parentId === null))
			throw new Error("Start L01 did not create the course folder");
		console.log("filing ok");
		// The Course action's focus hint is taken on the first load and switches the tab.
		if (latest.get("mountSegmentedControl")?.value !== "plan") throw new Error(`focus hint not applied: tab ${latest.get("mountSegmentedControl")?.value}`);
		console.log("focus ok");
		// The Tasks tab counts open tasks only (one open, one proposed in the replies).
		const tasksLabel = latest.get("mountSegmentedControl")?.options.find((o) => o.value === "tasks")?.label;
		if (tasksLabel !== "Tasks (1)") throw new Error(`tasks tab label: ${tasksLabel}`);
	}
	if (typeof cleanup === "function") cleanup();
	ac.abort();
	console.log(`mounted ${view.id}`);
}
for (const panel of panels) {
	const ac = new AbortController();
	const cleanup = panel.mount(node(), { surface: "home", signal: ac.signal, surfaceTarget: {} });
	await new Promise((r) => setTimeout(r, 50));
	if (typeof cleanup === "function") cleanup();
	ac.abort();
	console.log(`mounted panel ${panel.id}`);
}
const tabValues = JSON.stringify(segmented[0]?.options.map((o) => o.value));
if (tabValues !== JSON.stringify(["courses", "plan", "tasks", "mocks"])) throw new Error(`tab options: ${tabValues}`);
for (const want of ["Start L01", "Start planning session", "Continue", "New session", "Done", "Start a system design mock", "Open"]) {
	if (!buttons.includes(want)) throw new Error(`missing button "${want}"; mounted: ${JSON.stringify(buttons)}`);
}
for (const gone of ["New planner conversation", "Continue planning in a session"]) {
	if (buttons.includes(gone)) throw new Error(`removed button "${gone}" is still mounted`);
}
console.log(`buttons ok: ${buttons.length} mounted`);
