/**
 * Who declared what, for the resources one bridge shares between sessions.
 *
 * Two clients debugging the same device through one bridge step on each other
 * in ways the bridge can see: one replaces the share the other is using, one
 * flips the tunnel or the host-llm switch, one changes a file the other is
 * reading. This table is the bridge's memory of those declarations. It does not
 * enforce anything -- `claim` reports the holder and leaves the decision to the
 * caller, which can wait and retry. That is on purpose: the operations belong to
 * the host, and a second lock over them would be a second authority.
 *
 * A claim is keyed by resource string. The bridge names a few (`device`, `xfer`,
 * `tunnel`, `host-llm`, `incognito`) and `file:<path>` covers a path, but the
 * string is opaque here -- this module knows nothing about what it names.
 */
export interface Lease {
	/** Session that declared it. */
	sid: string;
	resource: string;
	/** When the claim was first granted, in ms. */
	since: number;
	/** Free text the holder attached: what it is doing with the resource. */
	note?: string;
}

export interface LeaseHolder {
	sid: string;
	since: number;
	note?: string;
}

export interface ClaimResult {
	granted: boolean;
	/** The claim as it stands after this call: yours when granted, theirs when not. */
	holder: LeaseHolder;
}

export interface ReleaseResult {
	released: boolean;
	/** The claim that was removed, or the one still held by someone else. */
	holder: LeaseHolder | null;
}

export interface Leases {
	claim(sid: string, resource: string, note?: string): ClaimResult;
	release(sid: string, resource: string): ReleaseResult;
	list(): Lease[];
	/** Drop every claim a session held; called when its session ends. */
	releaseSession(sid: string): Lease[];
}

/** Long enough for `file:<path>`, short enough that a log line stays one line. */
const MAX_RESOURCE = 400;

function checkResource(resource: string): string {
	const r = resource.trim();
	if (r === "") throw new Error("resource must be a non-empty string");
	if (r.length > MAX_RESOURCE) throw new Error(`resource must be at most ${MAX_RESOURCE} characters`);
	return r;
}

function holderOf(l: Lease): LeaseHolder {
	return l.note === undefined ? { sid: l.sid, since: l.since } : { sid: l.sid, since: l.since, note: l.note };
}

export function createLeases(now: () => number = Date.now): Leases {
	const table = new Map<string, Lease>();
	return {
		claim(sid, resource, note) {
			const r = checkResource(resource);
			const existing = table.get(r);
			if (existing !== undefined && existing.sid !== sid) {
				return { granted: false, holder: holderOf(existing) };
			}
			if (existing !== undefined) {
				// Re-claiming your own resource refreshes the note but not `since`:
				// the question "how long has this been held" keeps its first answer.
				existing.note = note ?? existing.note;
				return { granted: true, holder: holderOf(existing) };
			}
			const lease: Lease = { sid, resource: r, since: now(), ...(note === undefined ? {} : { note }) };
			table.set(r, lease);
			return { granted: true, holder: holderOf(lease) };
		},
		release(sid, resource) {
			const r = checkResource(resource);
			const existing = table.get(r);
			if (existing === undefined) return { released: false, holder: null };
			if (existing.sid !== sid) return { released: false, holder: holderOf(existing) };
			table.delete(r);
			return { released: true, holder: holderOf(existing) };
		},
		list() {
			return [...table.values()].sort((a, b) => a.since - b.since || a.resource.localeCompare(b.resource));
		},
		releaseSession(sid) {
			const out: Lease[] = [];
			for (const [r, l] of table) {
				if (l.sid !== sid) continue;
				table.delete(r);
				out.push(l);
			}
			return out;
		},
	};
}
