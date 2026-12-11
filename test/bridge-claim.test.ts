/**
 * `bridge_claim` and the session identity, over a real bridge server.
 *
 * The point of the feature is two clients on one bridge: the second one has to
 * learn that the first holds a resource, not be silently replaced. These tests
 * drive two real MCP sessions against one server and check what each is told.
 */
import { afterAll, describe, expect, test } from "bun:test";

import type { BridgeDeps } from "../src/server.ts";
import { startServer } from "../src/server.ts";

const TOKEN = "bridge-claim-test-token";
const AUTH = { authorization: `Bearer ${TOKEN}` };

const bridge = await startServer(
	{ port: 0, host: "127.0.0.1", token: TOKEN, host_llm: "allow", xfer: { dufs: "dufs", cloudflared: "cloudflared" } },
	{
		async getTools() {
			return [{ name: "read", description: "stub", inputSchema: { type: "object" } }];
		},
		async callTool() {
			return { content: [{ type: "text", text: "stub" }], isError: false };
		},
		serverInfo: () => ({ name: "stub-server", version: "9.9.9" }),
	} satisfies BridgeDeps,
);
afterAll(() => bridge.stop());
const base = `http://127.0.0.1:${bridge.port}/`;

interface RpcReply {
	status: number;
	sid: string | null;
	body: Record<string, unknown>;
}

async function rpc(method: string, params: unknown, sid?: string): Promise<RpcReply> {
	const r = await fetch(base, {
		method: "POST",
		headers: { "content-type": "application/json", ...AUTH, ...(sid ? { "mcp-session-id": sid } : {}) },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
	return { status: r.status, sid: r.headers.get("mcp-session-id"), body: (await r.json()) as Record<string, unknown> };
}

async function open(clientName: string, claims?: string[]): Promise<string> {
	const r = await rpc("initialize", {
		protocolVersion: "2025-11-25",
		capabilities: {},
		clientInfo: { name: clientName, version: "1.0" },
		...(claims ? { _meta: { a2mcp: { claims } } } : {}),
	});
	expect(r.status).toBe(200);
	return r.sid as string;
}

interface ToolResult {
	isError?: boolean;
	content: Array<{ type: string; text: string }>;
}
async function claim(sid: string, args: unknown): Promise<{ isError: boolean; reply: Record<string, unknown> }> {
	const r = await rpc("tools/call", { name: "bridge_claim", arguments: args }, sid);
	const result = (r.body.result ?? {}) as ToolResult;
	const text = result.content[0]?.text ?? "{}";
	let reply: Record<string, unknown>;
	try {
		reply = JSON.parse(text) as Record<string, unknown>;
	} catch {
		// Argument errors are plain text, not JSON: keep them readable in the assertion.
		reply = { error: text };
	}
	return { isError: result.isError === true, reply };
}

describe("bridge_claim", () => {
	test("the bridge's own tool is listed after the host's", async () => {
		const sid = await open("lister");
		const r = await rpc("tools/list", {}, sid);
		const tools = ((r.body.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
		expect(tools).toContain("read");
		expect(tools).toContain("bridge_claim");
		// The bridge's own tool goes last: the host registry first, verbatim.
		expect(tools[tools.length - 1]).toBe("bridge_claim");
	});

	test("initialize records the client and echoes the session identity", async () => {
		const r = await rpc("initialize", {
			protocolVersion: "2025-11-25",
			capabilities: {},
			clientInfo: { name: "phone-debugger", version: "2.1" },
		});
		const meta = (r.body.result as { _meta: Record<string, unknown> })._meta as {
			"a2mcp/session": { sid: string; client: { name: string; version: string } };
		};
		expect(meta["a2mcp/session"].sid).toBe(r.sid as string);
		expect(meta["a2mcp/session"].client).toEqual({ name: "phone-debugger", version: "2.1" });
	});

	test("a declaration on initialize is reported, and a conflict names the first holder", async () => {
		const first = await open("first-client", ["device"]);
		const r = await rpc("initialize", {
			protocolVersion: "2025-11-25",
			capabilities: {},
			clientInfo: { name: "second-client" },
			_meta: { a2mcp: { claims: ["device"] } },
		});
		const meta = (r.body.result as { _meta: Record<string, unknown> })._meta as {
			"a2mcp/claims": Array<{
				resource: string;
				granted: boolean;
				holder: { sid: string; client: { name: string } };
			}>;
		};
		const claims = meta["a2mcp/claims"];
		expect(claims).toHaveLength(1);
		expect(claims[0].granted).toBe(false);
		expect(claims[0].holder.sid).toBe(first);
		expect(claims[0].holder.client.name).toBe("first-client");
	});

	test("a second client's claim is refused with the holder's identity, not silently granted", async () => {
		const a = await open("holder-a");
		const b = await open("holder-b");
		const first = await claim(a, { action: "claim", resource: "xfer", note: "uploading" });
		expect(first.reply.granted).toBe(true);
		const second = await claim(b, { action: "claim", resource: "xfer" });
		expect(second.isError).toBe(false);
		expect(second.reply.granted).toBe(false);
		expect(second.reply.holder).toMatchObject({ sid: a, client: { name: "holder-a" }, note: "uploading" });
	});

	test("after the holder releases, the waiter's next claim is granted", async () => {
		const a = await open("releaser");
		const b = await open("waiter");
		await claim(a, { action: "claim", resource: "tunnel" });
		expect((await claim(b, { action: "claim", resource: "tunnel" })).reply.granted).toBe(false);
		await claim(a, { action: "release", resource: "tunnel" });
		expect((await claim(b, { action: "claim", resource: "tunnel" })).reply.granted).toBe(true);
	});

	test("ending the session releases what it held", async () => {
		const a = await open("short-lived");
		const b = await open("survivor");
		await claim(a, { action: "claim", resource: "file:/data/local/tmp" });
		expect((await claim(b, { action: "claim", resource: "file:/data/local/tmp" })).reply.granted).toBe(false);
		const del = await fetch(base, { method: "DELETE", headers: { ...AUTH, "mcp-session-id": a } });
		expect(del.status).toBe(204);
		expect((await claim(b, { action: "claim", resource: "file:/data/local/tmp" })).reply.granted).toBe(true);
	});

	test("a release with no resource drops everything the session holds", async () => {
		const a = await open("cleaner");
		const b = await open("next-in-line");
		// Names unique to this test: one bridge serves the whole file, so a
		// claim left by an earlier test would otherwise hold the same resource.
		const r1 = "device#release-all";
		const r2 = "file:/tmp/release-all";
		await claim(a, { action: "claim", resource: r1 });
		await claim(a, { action: "claim", resource: r2 });
		const r = await claim(a, { action: "release" });
		expect(r.reply.released).toBe(2);
		expect((r.reply.resources as string[]).sort()).toEqual([r1, r2]);
		expect((await claim(b, { action: "claim", resource: r1 })).reply.granted).toBe(true);
	});

	test("claims live only in memory: a restarted bridge starts with none", async () => {
		// Nothing here reads a file: the table is a Map inside the process
		// (src/leases.ts), so the only way a claim survives a restart is if
		// something persisted it -- and nothing does.
		const a = await open("ephemeral");
		await claim(a, { action: "claim", resource: "incognito#ephemeral" });
		const other = await startServer(
			{
				port: 0,
				host: "127.0.0.1",
				token: TOKEN,
				host_llm: "allow",
				xfer: { dufs: "dufs", cloudflared: "cloudflared" },
			},
			{
				async getTools() {
					return [];
				},
				async callTool() {
					return { content: [{ type: "text", text: "stub" }], isError: false };
				},
				serverInfo: () => ({ name: "stub-server", version: "9.9.9" }),
			} satisfies BridgeDeps,
		);
		try {
			const init = await fetch(`http://127.0.0.1:${other.port}/`, {
				method: "POST",
				headers: { "content-type": "application/json", ...AUTH },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
			});
			const sid = init.headers.get("mcp-session-id") as string;
			const list = await fetch(`http://127.0.0.1:${other.port}/`, {
				method: "POST",
				headers: { "content-type": "application/json", ...AUTH, "mcp-session-id": sid },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 2,
					method: "tools/call",
					params: { name: "bridge_claim", arguments: { action: "list" } },
				}),
			});
			const result = ((await list.json()) as { result: ToolResult }).result;
			expect(JSON.parse(result.content[0].text).claims).toEqual([]);
		} finally {
			other.stop();
		}
	});

	test("list shows every claim with its holder", async () => {
		const a = await open("listed");
		await claim(a, { action: "claim", resource: "incognito#listed" });
		const r = await claim(a, { action: "list" });
		const claims = r.reply.claims as Array<{ resource: string; sid: string; client: { name: string } }>;
		expect(claims.some((c) => c.resource === "incognito#listed" && c.sid === a && c.client.name === "listed")).toBe(
			true,
		);
	});

	test("a claim without a session is an error, not a silent grant", async () => {
		const r = await fetch(base, {
			method: "POST",
			headers: { "content-type": "application/json", ...AUTH },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "bridge_claim", arguments: { action: "claim", resource: "device" } },
			}),
		});
		// Post-initialize messages need the session header at all; the bridge
		// refuses them before bridge_claim is reached.
		expect(r.status).toBe(400);
	});

	test("bad arguments are isError with a reason, not a thrown call", async () => {
		const sid = await open("bad-args");
		expect((await claim(sid, { action: "claim" })).isError).toBe(true);
		expect((await claim(sid, { action: "nope", resource: "x" })).isError).toBe(true);
	});
});
