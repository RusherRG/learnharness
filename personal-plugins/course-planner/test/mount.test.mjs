// Mount test for the course-planner frontend: runs activate() and mounts every
// registered view against a fake DOM and stand-in host widgets. Catches what a
// syntax check can't, e.g. a const used before its definition at mount time
// ("Cannot access 'guarded' before initialization", 2026-12-19).
//
//   node test/mount.test.mjs [path/to/main.js]     exit 0 = every view mounted
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const mainPath = path.resolve(process.argv[2] ?? path.join(here, "..", "plugin", "main.js"));

const node = () => ({
	children: [], dataset: {}, style: {}, classList: { add() {}, remove() {} },
	setAttribute() {}, append(c) { this.children.push(c); }, replaceChildren() { this.children = []; },
	querySelectorAll() { return []; }, scrollIntoView() {},
});
globalThis.document = { createElement: () => node() };

const widget = () => ({ update() {}, dispose() {} });
const buttons = []; // labels of every host button mounted
const views = [];
const course = { id: "c", title: "C", kind: "project", status: "active", stage: "active",
	lessons: [{ id: "L01", title: "t", status: "todo" }], next: { id: "L01", title: "t", status: "todo" } };
const planning = { id: "p", title: "P", kind: "topic", status: "planning", stage: "grill", lessons: [], next: null };
const replies = { courses: { root: "/x", courses: [course, planning] }, jobs: [], lessonSessions: [], agents: [] };
const ctx = {
	registerView: (v) => views.push(v), registerAction() {}, placeAction() {},
	ui: new Proxy({}, { get: (_t, name) => (_box, props) => { if (name === "mountButton") buttons.push(props.label); return widget(); } }),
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
for (const want of ["Start L01", "Continue planning in a session", "New planner conversation"]) {
	if (!buttons.includes(want)) throw new Error(`missing button "${want}"; mounted: ${JSON.stringify(buttons)}`);
}
console.log(`buttons ok: ${buttons.length} mounted`);
