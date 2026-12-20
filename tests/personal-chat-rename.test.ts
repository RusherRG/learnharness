/**
 * Personal fork guard: the course-planner plugin renames a planning session to
 * "Plan: <course title>" with the private PUT /api/chats/[id] ({title} ->
 * {title}), which must not bump updatedAt (no sidebar reorder). If upstream
 * changes that, this fails the weekly rebase check.
 * See personal-plugins/course-planner/README.md.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, it } from "node:test";

// The seam, before any config-loading import.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-personal-chat-rename-"));
process.env.LH_DATA_DIR = TMP;
process.env.LH_AUTH_FILE = path.join(TMP, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}\n");
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const { POST } = await import("../app/api/chats/route.ts");
const { PUT } = await import("../app/api/chats/[id]/route.ts");
const { chatStore } = await import("../src/store/chats.ts");

it("personal: PUT /api/chats/[id] {title} renames without touching updatedAt", async () => {
	const created = await POST(new Request("http://test/api/chats", {
		method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "Plan: tiny topic" }),
	}));
	const { id } = (await created.json()) as { id: string };
	const before = chatStore.getChat(id)?.updatedAt;
	const res = await PUT(new Request(`http://test/api/chats/${id}`, {
		method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "Plan: Tiny course" }),
	}), { params: Promise.resolve({ id }) });
	assert.equal(res.status, 200);
	assert.deepEqual(await res.json(), { title: "Plan: Tiny course" });
	assert.equal(chatStore.getChat(id)?.title, "Plan: Tiny course");
	assert.equal(chatStore.getChat(id)?.updatedAt, before);
});

it("personal: PUT /api/chats/[id] refuses a blank title with 400", async () => {
	const created = await POST(new Request("http://test/api/chats", {
		method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "x" }),
	}));
	const { id } = (await created.json()) as { id: string };
	const res = await PUT(new Request(`http://test/api/chats/${id}`, {
		method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "  " }),
	}), { params: Promise.resolve({ id }) });
	assert.equal(res.status, 400);
});
