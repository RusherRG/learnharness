/**
 * Personal fork: LH_PUBLIC_ORIGIN adds one accepted Origin for writes, for a
 * server reached through a TLS-terminating tunnel (browser Origin is https,
 * the server sees http). The computed same-origin check keeps working, so
 * direct (e.g. tailnet) access is unaffected. See PERSONAL.md.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { browserAPIRefusal } from "../src/server/desktop-access.ts";

const PUBLIC = "https://learn.example.com";
const HOSTS = "learn.example.com,devbox";

function post(url: string, origin: string, host: string): Request {
	return new Request(url, { method: "POST", headers: { origin, host, "sec-fetch-site": "same-origin" } });
}

// What cloudflared delivers: the public Host, an https Origin, an http URL.
const tunnelled = () => post("http://learn.example.com/api/chats", PUBLIC, "learn.example.com");

describe("personal: public-origin pin", () => {
	it("refuses the tunnelled https Origin when LH_PUBLIC_ORIGIN is unset (upstream behaviour)", () => {
		assert.match(browserAPIRefusal(tunnelled(), { LH_ALLOWED_HOSTS: HOSTS }) ?? "", /Cross-site/);
	});

	it("accepts the tunnelled https Origin when it equals LH_PUBLIC_ORIGIN", () => {
		assert.equal(browserAPIRefusal(tunnelled(), { LH_ALLOWED_HOSTS: HOSTS, LH_PUBLIC_ORIGIN: PUBLIC }), undefined);
	});

	it("keeps direct same-origin access working when the pin is set (tailnet)", () => {
		const direct = post("http://devbox:3300/api/chats", "http://devbox:3300", "devbox:3300");
		assert.equal(browserAPIRefusal(direct, { LH_ALLOWED_HOSTS: HOSTS, LH_PUBLIC_ORIGIN: PUBLIC }), undefined);
	});

	it("still refuses any other Origin when the pin is set", () => {
		// (http://learn.example.com is upstream's computed same-origin here, so it is not listed.)
		for (const origin of ["https://evil.example", "https://learn.example.com.evil.example", "https://learn.example.com:8443"]) {
			const req = post("http://learn.example.com/api/chats", origin, "learn.example.com");
			assert.match(browserAPIRefusal(req, { LH_ALLOWED_HOSTS: HOSTS, LH_PUBLIC_ORIGIN: PUBLIC }) ?? "", /Cross-site/, origin);
		}
	});

	it("ignores a trailing slash in LH_PUBLIC_ORIGIN", () => {
		assert.equal(browserAPIRefusal(tunnelled(), { LH_ALLOWED_HOSTS: HOSTS, LH_PUBLIC_ORIGIN: `${PUBLIC}/` }), undefined);
	});
});
