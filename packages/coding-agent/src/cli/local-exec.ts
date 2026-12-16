import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { caseSteps, runCase } from "./local-cases";
import { localCommandKind } from "./local-kind";
import { pressureLimit } from "./local-pressure";

const limits = { lint: 4, type: 2, unit: 2, build: 1, db: 1, visual: 1, full: 1 };
export type Kind = keyof typeof limits;
interface Active {
	id: number;
	pid: number;
	kind: Kind;
	state: string;
}
const usage = `gjc exec [--kind ${Object.keys(limits).join("|")}] -- command [args...]
gjc exec status | history
gjc exec [--checkpoint | --resume] --cases bun|vitest <test-file> <full-name>...
gjc exec [--checkpoint | --resume] --kind unit -- command [::: type command ...]
Only explicitly opted-in deterministic development checks share results (15 minutes).
Never checkpoint reviews, release gates, security checks or mutable external inputs.`;

function resources(kind: Kind): Kind[] {
	return kind === "full" ? ["build", "db"] : [kind];
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
		throw error;
	}
}

// Claim every required resource in one transaction. Older conflicting waiters go first.
function ownerAlive(db: Database, row: { id: number; pid: number }): boolean {
	if (alive(row.pid)) return true;
	const child = db.query<{ pid: number }, [number]>("SELECT pid FROM job_children WHERE job=?").get(row.id);
	return Boolean(child && alive(child.pid));
}

function claim(db: Database, id: number, kind: Kind, cap: number): boolean {
	const needed = resources(kind);
	const active = db.query<Active, []>("SELECT id,pid,kind,state FROM jobs WHERE finished IS NULL ORDER BY id").all();
	let running = 0;
	const occupied = new Map<Kind, number>();
	for (const row of active) {
		if (!ownerAlive(db, row)) {
			db.run("UPDATE jobs SET state='abandoned',finished=? WHERE id=?", [Date.now(), row.id]);
			continue;
		}
		if (row.id === id) continue;
		if (row.state === "running") running++;
		for (const key of resources(row.kind)) {
			if (row.state === "waiting") {
				if (row.id < id && needed.includes(key)) return false;
			} else occupied.set(key, (occupied.get(key) ?? 0) + 1);
		}
	}
	if (running >= cap || needed.some(key => (occupied.get(key) ?? 0) >= limits[key])) return false;
	db.run("UPDATE jobs SET state='running',started=? WHERE id=?", [Date.now(), id]);
	return true;
}

async function openQueue(): Promise<Database> {
	const dir = path.join(os.homedir(), ".local", "state", "gajae-code", "exec");
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	const db = new Database(path.join(dir, "queue.sqlite"), { create: true });
	db.exec(`PRAGMA busy_timeout=5000;
 CREATE TABLE IF NOT EXISTS jobs(id INTEGER PRIMARY KEY,scope TEXT,pid INTEGER,kind TEXT,state TEXT,queued INTEGER,started INTEGER,finished INTEGER,code INTEGER);
 CREATE INDEX IF NOT EXISTS active_jobs ON jobs(finished,id);
 CREATE TABLE IF NOT EXISTS job_children(job INTEGER PRIMARY KEY, pid INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS checkpoints(signature TEXT PRIMARY KEY, job INTEGER NOT NULL);`);
	return db;
}

interface Result {
	exitCode: number | undefined;
	cancelled: boolean;
}
interface Checkpoint {
	signature: string;
	resume: boolean;
	current: () => Promise<string | undefined>;
}

async function schedule<T extends Result>(
	cwd: string,
	kind: Kind,
	signal: AbortSignal | undefined,
	run: (pid: (pid: number) => void) => Promise<T>,
	reuse?: { checkpoint: Checkpoint; result: (code: number) => T },
): Promise<T> {
	const db = await openQueue();
	const queued = Date.now();
	try {
		const id = Number(
			db.run("INSERT INTO jobs(scope,pid,kind,state,queued) VALUES(?,?,?,'waiting',?)", [
				Bun.hash(cwd).toString(16),
				process.pid,
				kind,
				queued,
			]).lastInsertRowid,
		);
		let code = 1;
		let state = "aborted";
		try {
			const acquire = db.transaction((cap: number) => {
				if (reuse) {
					const prev = db
						.query<{ state: string; finished: number; code: number; pid: number; id: number }, [string]>(
							"SELECT state,finished,code,pid,id FROM jobs JOIN checkpoints ON jobs.id=checkpoints.job WHERE signature=?",
						)
						.get(reuse.checkpoint.signature);
					if (prev?.state === "running" && ownerAlive(db, prev)) return "wait";
					if (
						prev &&
						(prev.state === "passed" || prev.state === "failed") &&
						prev.finished <= Date.now() &&
						(prev.finished >= queued ||
							(reuse.checkpoint.resume && prev.code === 0 && Date.now() - prev.finished < 900000))
					)
						return prev.code;
				}
				if (!claim(db, id, kind, cap)) return "wait";
				if (reuse)
					db.run("INSERT OR REPLACE INTO checkpoints(signature,job) VALUES(?,?)", [
						reuse.checkpoint.signature,
						id,
					]);
				return "run";
			});
			while (true) {
				signal?.throwIfAborted();
				const admission = acquire.immediate(pressureLimit());
				if (admission === "wait") {
					await Bun.sleep(160);
					continue;
				}
				if (reuse && (await reuse.checkpoint.current()) !== reuse.checkpoint.signature)
					throw new Error("Inputs changed while queued");
				if (typeof admission === "number" && reuse) {
					code = admission;
					state = "shared";
					console.error(`gjc exec: ${kind} shared exit ${code}`);
					return reuse.result(code);
				}
				break;
			}
			signal?.throwIfAborted();
			const result = await run(pid => {
				db.run("INSERT INTO job_children(pid,job) VALUES(?,?)", [pid, id]);
			});
			if (reuse && (await reuse.checkpoint.current()) !== reuse.checkpoint.signature)
				throw new Error("Inputs changed during development check");
			code = result.exitCode ?? 1;
			state = result.cancelled ? "cancelled" : code ? "failed" : "passed";
			return result;
		} finally {
			db.run("DELETE FROM job_children WHERE job=?", [id]);
			if (signal?.aborted) state = "cancelled";
			if (reuse && state !== "passed" && state !== "failed") db.run("DELETE FROM checkpoints WHERE job=?", [id]);
			db.run("UPDATE jobs SET finished=?,state=?,code=? WHERE id=?", [Date.now(), state, code, id]);
		}
	} finally {
		db.close();
	}
}

export async function scheduledBash<T extends Result>(
	command: string,
	cwd: string,
	signal: AbortSignal | undefined,
	timeout: number | null,
	run: (left: number | null, scheduled: boolean) => Promise<T>,
): Promise<T> {
	const kind = localCommandKind(command);
	if (!kind || process.env.LOCAL_CHECK_ACTIVE) return run(timeout, false);
	const start = performance.now();
	const cancel =
		timeout === null
			? signal
			: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(Math.max(0, Math.ceil(timeout)))]);
	return schedule(cwd, kind, cancel, () =>
		run(timeout === null ? null : Math.max(1, Math.ceil(timeout - (performance.now() - start))), true),
	);
}
async function fingerprint(kind: Kind, argv: string[]): Promise<string | undefined> {
	const git = async (...args: string[]) => {
		const result = await Bun.$`git ${args}`.quiet().nothrow();
		if (result.exitCode !== 0) throw new Error("Checkpoint requires a Git worktree");
		return result.text().trim();
	};
	if (await git("status", "--porcelain", "--ignore-submodules=none")) return undefined;
	const root = await git("rev-parse", "--show-toplevel");
	const head = await git("rev-parse", "HEAD");
	const tool = Bun.which(argv[0] ?? "");
	if (!tool) throw new Error("Command not found");
	const hash = new Bun.CryptoHasher("sha256");
	hash.update(
		JSON.stringify([
			root,
			process.cwd(),
			head,
			kind,
			argv,
			tool,
			(await fs.stat(tool)).mtimeMs,
			Object.entries(process.env).sort(([a], [b]) => a.localeCompare(b)),
		]),
	);
	for (const dir of new Set([root, process.cwd()])) {
		for (const name of [
			".env",
			".env.test",
			"node_modules/.modules.yaml",
			"node_modules/.package-lock.json",
			".venv/pyvenv.cfg",
		]) {
			const file = Bun.file(path.join(dir, name));
			if (await file.exists()) hash.update(name).update(await file.arrayBuffer());
		}
	}
	return hash.digest("hex");
}

async function report(history: boolean) {
	const db = await openQueue();
	try {
		for (const row of db.query<Active, []>("SELECT id,pid,kind,state FROM jobs WHERE finished IS NULL").all()) {
			if (!ownerAlive(db, row))
				db.run("UPDATE jobs SET state='abandoned',finished=? WHERE id=? AND pid=? AND finished IS NULL", [
					Date.now(),
					row.id,
					row.pid,
				]);
		}
		const condition = history ? "scope=? AND finished IS NOT NULL" : "finished IS NULL";
		const now = Date.now();
		const rows = db
			.query(
				`SELECT id,kind,state,code,coalesce(started,finished,?)-queued AS wait_ms,coalesce(finished,?)-started AS run_ms FROM jobs WHERE ${condition} ORDER BY id DESC LIMIT 50`,
			)
			.all(now, now, ...(history ? [Bun.hash(process.cwd()).toString(16)] : []));
		console.log(JSON.stringify(rows));
		return 0;
	} finally {
		db.close();
	}
}

export async function runLocalExec(args: string[]): Promise<number> {
	if (args[0] === "--help" || args[0] === "-h") {
		console.log(usage);
		return 0;
	}
	if (args.length === 1 && (args[0] === "history" || args[0] === "status")) return report(args[0] === "history");
	const mode = args[0];
	const checkpoints = mode === "--checkpoint" || mode === "--resume";
	if (checkpoints) args = args.slice(1);
	const cases = args[0] === "--cases";
	let steps: string[][];
	if (cases) {
		steps = await caseSteps(args.slice(1));
	} else {
		const explicit = args[0] === "--kind";
		const kind = explicit ? args[1] : "full";
		if (!kind || args[explicit ? 2 : 0] !== "--") {
			console.error(usage);
			return 2;
		}
		steps = [[kind]];
		for (const word of args.slice(explicit ? 3 : 1)) {
			if (word === ":::" && checkpoints) steps.push([]);
			else steps.at(-1)?.push(word);
		}
	}
	for (const [name, exe, sub] of steps) {
		if (
			!name ||
			!Object.hasOwn(limits, name) ||
			!exe ||
			(name === "visual" && (exe !== "aside" || !["exec", "repl"].includes(sub ?? "")))
		) {
			console.error(usage);
			return 2;
		}
	}
	if (process.env.LOCAL_CHECK_ACTIVE)
		throw new Error("Nested gjc exec would deadlock; run the child command directly");
	const controller = new AbortController();
	let child: Bun.Subprocess | undefined;
	let cancelled = 0;
	const stop = (sig: "SIGINT" | "SIGTERM") => {
		cancelled = sig === "SIGINT" ? 130 : 143;
		controller.abort();
		child?.kill(sig);
	};
	const interrupt = () => stop("SIGINT");
	const terminate = () => stop("SIGTERM");
	process.on("SIGINT", interrupt);
	process.on("SIGTERM", terminate);
	try {
		for (const [name, ...argv] of steps) {
			const kind = name as Kind;
			const current = () => fingerprint(kind, cases ? [...argv, "case-v1"] : argv);
			const signature = checkpoints && ["lint", "type", "unit"].includes(kind) ? await current() : undefined;
			const result = await schedule(
				process.cwd(),
				kind,
				controller.signal,
				async setPid => {
					const spawn = async (command: string[]) => {
						child = Bun.spawn(command, {
							stdin: "inherit",
							stdout: "inherit",
							stderr: "inherit",
							env: { ...process.env, LOCAL_CHECK_ACTIVE: "1" },
						});
						setPid(child.pid);
						const exitCode = await child.exited;
						child = undefined;
						return exitCode;
					};
					const exitCode = cases ? await runCase(argv, spawn) : await spawn(argv);
					return { exitCode, cancelled: Boolean(cancelled) };
				},
				signature
					? {
							checkpoint: { signature, current, resume: mode === "--resume" },
							result: exitCode => ({ exitCode, cancelled: false }),
						}
					: undefined,
			);
			if (cancelled || result.exitCode !== 0) return cancelled || result.exitCode || 1;
		}
		return 0;
	} catch (error) {
		if (cancelled) return cancelled;
		throw error;
	} finally {
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", terminate);
	}
}
if (import.meta.main) process.exitCode = await runLocalExec(process.argv.slice(2));
