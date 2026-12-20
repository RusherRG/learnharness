/**
 * Personal fork guard: the course-planner plugin files course sessions into
 * per-course sidebar folders with the private source-organization routes:
 *   GET  /api/graph/sources                      -> {organization: {folders, placements}, sources}
 *   POST /api/graph/sources {action:"create-folder", name, parentId} -> {..., createdFolderId}
 *   POST /api/graph/sources {action:"move", kind:"source", id, parentId}
 * If upstream changes these shapes, this fails the weekly rebase check.
 * See personal-plugins/course-planner/README.md.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, it } from "node:test";

// The seam, before any config-loading import.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-personal-source-org-"));
process.env.LH_DATA_DIR = TMP;
process.env.LH_AUTH_FILE = path.join(TMP, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}\n");
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const sources = await import("../app/api/graph/sources/route.ts");
const chats = await import("../app/api/chats/route.ts");

type Directory = {
	organization: { folders: { id: string; name: string; parentId: string | null }[]; placements: Record<string, { folderId: string | null }> };
	createdFolderId?: string;
};
const post = (body: unknown) => sources.POST(new Request("http://test/api/graph/sources", {
	method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
}));
const createFolder = async (name: string) => {
	const res = await post({ action: "create-folder", name, parentId: null });
	assert.equal(res.status, 200);
	const { createdFolderId } = (await res.json()) as Directory;
	assert.equal(typeof createdFolderId, "string");
	return createdFolderId as string;
};
const newChat = async () => {
	const res = await chats.POST(new Request("http://test/api/chats", {
		method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "t" }),
	}));
	return ((await res.json()) as { id: string }).id;
};

it("personal: create-folder returns createdFolderId, listed by GET as a top-level folder", async () => {
	const id = await createFolder("Course A");
	assert.match(id, /^folder_/);
	const dir = (await (await sources.GET()).json()) as Directory;
	assert.ok(dir.organization.folders.some((f) => f.id === id && f.name === "Course A" && f.parentId === null));
});

it("personal: create-folder is not idempotent (same name, two ids), so the plugin stores ids", async () => {
	assert.notEqual(await createFolder("Dup"), await createFolder("Dup"));
});

it("personal: move files a freshly created chat into a folder", async () => {
	const folder = await createFolder("Course B");
	const id = await newChat();
	const res = await post({ action: "move", kind: "source", id, parentId: folder });
	assert.equal(res.status, 200);
	const dir = (await res.json()) as Directory;
	assert.equal(dir.organization.placements[id]?.folderId, folder);
});

it("personal: a move into a missing folder and an unknown action are 400 {error}", async () => {
	const id = await newChat();
	const bad = await post({ action: "move", kind: "source", id, parentId: "folder_missing" });
	assert.equal(bad.status, 400);
	assert.equal(typeof ((await bad.json()) as { error: unknown }).error, "string");
	assert.equal((await post({ action: "nope" })).status, 400);
});
