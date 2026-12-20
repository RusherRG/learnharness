/**
 * Personal fork guard: the course-planner plugin creates sessions with the
 * private POST /api/chats ({title} -> {id, title}). If upstream changes that
 * shape, this fails the weekly rebase check instead of breaking lessons.
 * See personal-plugins/course-planner/README.md.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, it } from "node:test";

// The seam, before any config-loading import.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-personal-chat-create-"));
process.env.LH_DATA_DIR = TMP;
process.env.LH_AUTH_FILE = path.join(TMP, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}\n");
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const { POST } = await import("../app/api/chats/route.ts");
const { chatStore } = await import("../src/store/chats.ts");

it("personal: POST /api/chats {title} returns {id, title} and persists the chat", async () => {
	const res = await POST(new Request("http://test/api/chats", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ title: "Course · L01 Primitives" }),
	}));
	assert.equal(res.status, 200);
	const body = (await res.json()) as { id: unknown; title: unknown };
	assert.equal(typeof body.id, "string");
	assert.equal(body.title, "Course · L01 Primitives");
	assert.equal(chatStore.getChat(body.id as string)?.title, "Course · L01 Primitives");
});
