/** Per-project evidence for Dream writes. Only the worker holding the dream lock saves candidates. */
import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "./store.ts";

export const BASES = ["preference", "correction", "decision", "risk", "experience", "forget"] as const;
export interface Evidence {
	basis?: (typeof BASES)[number];
	sources?: string[];
	claim?: string;
}

const TTL_MS = 30 * 24 * 60 * 60 * 1000;
const digest = (key: string) => createHash("sha256").update(key).digest("hex");
type Candidate = { fingerprint: string; session: string; expires: number };

export async function openAdmission(dir: string, sessions: readonly string[], now: number) {
	const file = join(dir, "candidates.json");
	const pending = new Map<string, Candidate>();
	try {
		const rows = JSON.parse(await readFile(file, "utf8")) as Candidate[];
		for (const row of rows) {
			if (/^[a-f0-9]{64}$/.test(row.fingerprint) && typeof row.session === "string" && row.expires > now) {
				pending.set(row.fingerprint, row);
			}
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}

	const batch = new Set(sessions);
	return {
		check({ basis, sources, claim }: Evidence, deleting: boolean) {
			if (!basis || !BASES.includes(basis) || !sources?.length || sources.some((id) => !batch.has(id))) {
				return { error: "Supply a basis and sources containing only session IDs from this batch." };
			}
			if (deleting && basis !== "forget" && basis !== "correction") {
				return { error: "Only explicit forgetting or a verified correction can delete a note." };
			}
			if (!deleting && basis === "forget") return { error: "Use forget only for delete." };
			if (basis !== "experience") return {};
			if (!claim || !/^[a-z0-9]+(?:-[a-z0-9]+){2,}$/.test(claim) || claim.length > 120) {
				return { error: "Supply a stable kebab-case claim: subject-condition-outcome." };
			}
			const fingerprint = digest(claim);
			const prior = pending.get(fingerprint);
			const independent = new Set(sources);
			if (prior) independent.add(prior.session);
			if (independent.size < 2) {
				// Resuming one session cannot renew the expiry or count as confirmation.
				if (!prior) pending.set(fingerprint, { fingerprint, session: sources[0], expires: now + TTL_MS });
				return { deferred: true };
			}
			return { accepted: () => pending.delete(fingerprint) };
		},
		async save() {
			if (!pending.size) await rm(file, { force: true });
			else await writeFileAtomic(file, JSON.stringify([...pending.values()]) + "\n");
		},
	};
}

export type Admission = Awaited<ReturnType<typeof openAdmission>>;

// Keep deletion markers outside the notes tree. Each path has its own marker so independent
// Pi sessions can forget different notes without racing over a shared JSON file.
function marker(dir: string, path: string) {
	return join(dir, "forgotten", digest(path.normalize("NFC").toLowerCase()));
}

export async function markForgotten(dir: string, path: string) {
	await writeFileAtomic(marker(dir, path), "deleted\n");
}

export async function allowRestore(dir: string, path: string) {
	await rm(marker(dir, path), { force: true });
}

export async function isForgotten(dir: string, path: string) {
	try {
		await readFile(marker(dir, path));
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}
