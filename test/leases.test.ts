/**
 * `src/leases.ts` on its own.
 *
 * The table decides nothing; these tests pin the few facts a caller relies on
 * when it reads a conflict: a claim reports the holder, re-claiming your own
 * keeps the original `since`, a release never removes someone else's claim, and
 * ending a session takes everything it held with it.
 */
import { describe, expect, test } from "bun:test";

import { createLeases } from "../src/leases.ts";

function fixed(ms: number[]): () => number {
	let i = 0;
	return () => ms[Math.min(i++, ms.length - 1)];
}

describe("leases", () => {
	test("a free resource is granted, and the holder is the claimant", () => {
		const l = createLeases(fixed([1000]));
		const r = l.claim("sid-a", "device", "debugging the phone");
		expect(r.granted).toBe(true);
		expect(r.holder).toEqual({ sid: "sid-a", since: 1000, note: "debugging the phone" });
	});

	test("a second session is refused and told who holds it", () => {
		const l = createLeases(fixed([1000, 2000]));
		l.claim("sid-a", "xfer");
		const r = l.claim("sid-b", "xfer");
		expect(r.granted).toBe(false);
		expect(r.holder.sid).toBe("sid-a");
		expect(r.holder.since).toBe(1000);
	});

	test("re-claiming your own keeps the original since and refreshes the note", () => {
		const l = createLeases(fixed([1000, 2000]));
		l.claim("sid-a", "xfer", "first");
		const r = l.claim("sid-a", "xfer", "second");
		expect(r.granted).toBe(true);
		expect(r.holder.since).toBe(1000);
		expect(r.holder.note).toBe("second");
	});

	test("release removes only your own claim", () => {
		const l = createLeases(fixed([1000]));
		l.claim("sid-a", "tunnel");
		const refused = l.release("sid-b", "tunnel");
		expect(refused.released).toBe(false);
		expect(refused.holder?.sid).toBe("sid-a");
		const granted = l.release("sid-a", "tunnel");
		expect(granted.released).toBe(true);
		expect(l.list()).toEqual([]);
	});

	test("releasing something nobody holds says so instead of inventing a holder", () => {
		const l = createLeases();
		expect(l.release("sid-a", "device")).toEqual({ released: false, holder: null });
	});

	test("a session's end releases everything it held and nothing else", () => {
		const l = createLeases(fixed([1000, 1001, 1002]));
		l.claim("sid-a", "device");
		l.claim("sid-a", "file:/data/local/tmp");
		l.claim("sid-b", "xfer");
		const gone = l.releaseSession("sid-a");
		expect(gone.map((g) => g.resource).sort()).toEqual(["device", "file:/data/local/tmp"]);
		expect(l.list().map((c) => c.resource)).toEqual(["xfer"]);
	});

	test("list is ordered by since, so the oldest holder reads first", () => {
		const l = createLeases(fixed([300, 100, 200]));
		l.claim("sid-a", "third");
		l.claim("sid-b", "first");
		l.claim("sid-c", "second");
		expect(l.list().map((c) => c.resource)).toEqual(["first", "second", "third"]);
	});

	test("resource names are trimmed and may not be empty", () => {
		const l = createLeases();
		expect(l.claim("sid-a", "  device  ").holder).toMatchObject({ sid: "sid-a" });
		expect(l.list()[0].resource).toBe("device");
		expect(() => l.claim("sid-a", "   ")).toThrow(/non-empty/);
	});
});
