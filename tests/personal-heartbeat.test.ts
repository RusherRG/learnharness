/**
 * Personal fork: the turn SSE response sends `: ping` comment frames while a
 * turn is silent, so idle-timeout proxies (Cloudflare Tunnel) don't cut long
 * thinking turns. The client skips frames without a `data:` line.
 * See PERSONAL.md.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { piTurnResponse, type PiTurnHandle } from "../src/server/pi/ui-stream.ts";

/** A turn handle whose stream the test drives by hand. */
function fakeTurn() {
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	let cancelled = false;
	const handle: PiTurnHandle = {
		subscribe: () => new ReadableStream<Uint8Array>({
			start(c) { controller = c; },
			cancel() { cancelled = true; },
		}),
		abort() {},
	};
	const enc = new TextEncoder();
	return {
		handle,
		send: (text: string) => controller.enqueue(enc.encode(text)),
		end: () => controller.close(),
		wasCancelled: () => cancelled,
	};
}

async function readAll(body: ReadableStream<Uint8Array>): Promise<string> {
	const dec = new TextDecoder();
	const reader = body.getReader();
	let out = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return out;
		out += dec.decode(value, { stream: true });
	}
}

describe("personal: turn-stream heartbeat", () => {
	it("sends `: ping` comment frames while the turn is silent", async () => {
		const turn = fakeTurn();
		const res = piTurnResponse(turn.handle, { heartbeatMs: 10 });
		const text = readAll(res.body!);
		await sleep(55);
		turn.end();
		const pings = (await text).split(": ping\n\n").length - 1;
		assert.ok(pings >= 3, `expected at least 3 pings, got ${pings}`);
	});

	it("passes turn events and [DONE] through unchanged and in order", async () => {
		const turn = fakeTurn();
		const res = piTurnResponse(turn.handle, { heartbeatMs: 5 });
		const text = readAll(res.body!);
		turn.send('data: {"type":"agent_start"}\n\n');
		await sleep(20);
		turn.send('data: {"type":"message_update","message":{"id":"m1"}}\n\n');
		turn.send("data: [DONE]\n\n");
		turn.end();
		assert.equal(
			(await text).replaceAll(": ping\n\n", ""),
			'data: {"type":"agent_start"}\n\ndata: {"type":"message_update","message":{"id":"m1"}}\n\ndata: [DONE]\n\n',
		);
	});

	it("keeps the SSE headers", () => {
		const res = piTurnResponse(fakeTurn().handle, { heartbeatMs: 5 });
		assert.equal(res.headers.get("content-type"), "text/event-stream");
		assert.equal(res.headers.get("x-accel-buffering"), "no");
		void res.body!.cancel();
	});

	it("a client disconnect cancels the turn subscription and stops the pings", async () => {
		const turn = fakeTurn();
		const res = piTurnResponse(turn.handle, { heartbeatMs: 5 });
		const reader = res.body!.getReader();
		await reader.read(); // first ping
		await reader.cancel();
		assert.equal(turn.wasCancelled(), true);
		// A leaked interval would keep enqueuing into a cancelled stream and
		// keep this test process alive; reaching the end proves it stopped.
		await sleep(20);
	});
});
