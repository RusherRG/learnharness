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
const node = () => ({
	children: [], dataset: {}, style: {}, classList: { add() {}, remove() {} },
	setAttribute() {}, append(c) { this.children.push(c); }, replaceChildren() { this.children = []; },
	querySelectorAll() { return []; }, scrollIntoView() {},
});
globalThis.document = { createElement: () => node() };

const validate = (name, props) => {
	const fn = validators[`validate${name.replace(/^mount/, "")}`];
	if (fn) { try { fn(props); } catch (e) { throw new Error(`${name}: ${e.message} ${JSON.stringify(props, (k, v) => (typeof v === "function" ? undefined : v))}`); } }
};
const widget = (name, props) => ({ update(next) { props = { ...props, ...next }; validate(name, props); }, dispose() {} });
const buttons = []; // labels of every host button mounted
const views = [];
const course = { id: "c", title: "C", kind: "project", status: "active", stage: "active",
	lessons: [{ id: "L01", title: "t", status: "todo" }], next: { id: "L01", title: "t", status: "todo" } };
const planning = { id: "p", title: "P", kind: "topic", status: "planning", stage: "grill", lessons: [], next: null };
const tasks = [{ course: "c", title: "C", tasks: [{ lesson: "L01", title: "Learn C: L01 t", status: "open", pendingDone: false },
	{ lesson: "L02", title: "Learn C: L02 u", status: "proposed", pendingDone: false }] }];
const replies = { courses: { root: "/x", courses: [course, planning] }, jobs: [], lessonSessions: [], agents: [], tasks, interviews: [{ date: "2026-12-19", problem: "X (1k QPS)", score: "3 / 4, hire" }] };
const panels = [];
const ctx = {
	registerView: (v) => views.push(v), registerAction() {}, placeAction() {},
	registerSidePanel: (panel) => { panels.push(panel); return { open() {}, dispose() {} }; },
	ui: new Proxy({}, { get: (_t, name) => (_box, props) => {
		if (name === "mountButton") buttons.push(props.label);
		validate(name, props);
		return widget(name, props);
	} }),
	call: async (op) => replies[op] ?? null,
	onNotification: () => () => {}, onResync: () => () => {},
	app: { openSession() {}, openView() {} },
};

const mod = await import(pathToFileURL(mainPath).href);
mod.activate(ctx);
if (!views.length) throw new Error("activate() registered no views");
for (const view of views) {
	const ac = new AbortController();
	const cleanup = view.mount(node(), ac.signal);
	await new Promise((r) => setTimeout(r, 50)); // let the initial loads settle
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
for (const want of ["Start L01", "Continue planning in a session", "New planner conversation", "Done", "Start a system design mock"]) {
	if (!buttons.includes(want)) throw new Error(`missing button "${want}"; mounted: ${JSON.stringify(buttons)}`);
}
console.log(`buttons ok: ${buttons.length} mounted`);
