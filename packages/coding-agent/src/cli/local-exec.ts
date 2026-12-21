import { dlopen } from "bun:ffi";
import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { caseSteps, runCase } from "./local-cases";
import { localCommandKind } from "./local-kind";
import { cpuBudget } from "./local-pressure";

// Lane capacity per kind. `db` is per repository (one Colima profile per repo), so
// two repositories' database suites can overlap; `full` takes `build` and its repo's `db`.
const limits = { lint: 4, type: 2, unit: 2, build: 2, e2e: 1, db: 1, visual: 1, full: 1 };
export type Kind = keyof typeof limits;
// Approximate cores each kind keeps busy. Light kinds (lint, type, unit, visual) are
// admitted whenever their lane is free so a typecheck never waits behind a full gate;
// heavy kinds share the CPU budget from local-pressure.
const weights: Record<Kind, number> = { lint: 1, type: 1, unit: 2, visual: 1, build: 2, e2e: 3, db: 4, full: 5 };
const heavy = new Set<Kind>(["build", "e2e", "db", "full"]);
interface Active {
	id: number;
	pid: number;
	kind: Kind;
	state: string;
	repo: string | null;
}
const usage = `gjc exec [--kind ${Object.keys(limits).join("|")}] -- command [args...]
gjc exec status | history   (history: finished jobs of the current repository)
gjc exec [--checkpoint | --resume] --cases bun|vitest <test-file> <full-name>...
gjc exec [--checkpoint | --resume] --kind unit -- command [::: type command ...]
Only explicitly opted-in deterministic development checks share results (15 minutes).
Never checkpoint reviews, release gates, security checks or mutable external inputs.`;

// Repository-scoped lanes: a repo's full gate excludes that repo's other full and DB work
// (same Colima profile, same build outputs). Different repositories only compete for the
// CPU budget, which shrinks under memory pressure.
function resources(kind: Kind, repo: string | null): string[] {
	const scope = repo ?? "";
	if (kind === "full") return [`full:${scope}`, `db:${scope}`];
	return kind === "db" ? [`db:${scope}`] : [kind];
}

function capacity(key: string): number {
	return limits[key.slice(0, key.includes(":") ? key.indexOf(":") : undefined) as Kind];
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

export interface Slot {
	id: number;
	kind: Kind;
	repo: string | null;
	state: "running" | "waiting";
}

// Pure admission rule, exported for tests.
// 1. Every lane the job needs must have capacity, and no older waiter may be queued on that lane.
// 2. Light kinds then start. Under critical memory pressure (budget 0) nothing new starts
//    while anything runs.
// 3. Heavy kinds must fit the remaining CPU budget, except that the first heavy job always
//    runs alone. An older heavy waiter that is blocked only by the budget holds back younger
//    heavy jobs, so a full gate is not starved by a stream of smaller suites; one blocked by
//    a busy lane does not, so another repository's suite can backfill.
export function admit(id: number, kind: Kind, repo: string | null, others: Slot[], budget: number): boolean {
	const needed = resources(kind, repo);
	const occupied = new Map<string, number>();
	let runningAny = false;
	let heavyWeight = 0;
	for (const row of others) {
		if (row.state !== "running") continue;
		runningAny = true;
		if (heavy.has(row.kind)) heavyWeight += weights[row.kind];
		for (const key of resources(row.kind, row.repo)) occupied.set(key, (occupied.get(key) ?? 0) + 1);
	}
	const laneFree = (keys: string[]) => keys.every(key => (occupied.get(key) ?? 0) < capacity(key));
	if (!laneFree(needed)) return false;
	for (const row of others) {
		if (row.state !== "waiting" || row.id > id) continue;
		const theirs = resources(row.kind, row.repo);
		if (theirs.some(key => needed.includes(key))) return false;
		if (heavy.has(kind) && heavy.has(row.kind) && laneFree(theirs)) return false;
	}
	if (budget <= 0) return !runningAny;
	if (!heavy.has(kind)) return true;
	return heavyWeight === 0 || heavyWeight + weights[kind] <= budget;
}

function claim(db: Database, id: number, kind: Kind, repo: string | null, budget: number): boolean {
	const others: Slot[] = [];
	for (const row of db
		.query<Active, []>("SELECT id,pid,kind,state,repo FROM jobs WHERE finished IS NULL ORDER BY id")
		.all()) {
		if (!ownerAlive(db, row)) {
			db.run("UPDATE jobs SET state='abandoned',finished=? WHERE id=?", [Date.now(), row.id]);
			continue;
		}
		if (row.id !== id && Object.hasOwn(limits, row.kind))
			others.push({ id: row.id, kind: row.kind, repo: row.repo, state: row.state as Slot["state"] });
	}
	if (!admit(id, kind, repo, others, budget)) return false;
	db.run("UPDATE jobs SET state='running',started=? WHERE id=?", [Date.now(), id]);
	return true;
}

// Bun leaves the stdout/stderr it touched in O_NONBLOCK, and an inherited descriptor shares that
// flag with the child. Python tools such as ansible refuse to run on non-blocking stdio, so the
// flag is cleared before a check inherits the descriptors.
const F_GETFL = 3;
const F_SETFL = 4;
const libc =
	process.platform === "darwin" || process.platform === "linux"
		? dlopen(process.platform === "darwin" ? "libc.dylib" : "libc.so.6", {
				fcntl: { args: ["i32", "i32", "i32"], returns: "i32" },
			})
		: undefined;
export function blockingStdio(): void {
	if (!libc) return;
	for (const fd of [1, 2]) {
		const flags = libc.symbols.fcntl(fd, F_GETFL, 0);
		if (flags >= 0 && flags & fs.constants.O_NONBLOCK)
			libc.symbols.fcntl(fd, F_SETFL, flags & ~fs.constants.O_NONBLOCK);
	}
}

// Repository identity: the main worktree directory, shared by every linked worktree.
function repoOf(cwd: string): string | null {
	const result = Bun.spawnSync(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], {
		cwd,
		stdout: "pipe",
		stderr: "ignore",
	});
	if (result.exitCode !== 0) return null;
	const common = new TextDecoder().decode(result.stdout).trim();
	return common.endsWith("/.git") ? path.dirname(common) : common;
}

// Recorded for reports only; assignment values and URL credentials can be secrets.
export function redactCommand(command: string): string {
	return command
		.replace(/\b([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S+)/g, "$1=…")
		.replace(/:\/\/[^/@\s]+@/g, "://…@")
		.slice(0, 400);
}

async function openQueue(): Promise<Database> {
	const dir = path.join(os.homedir(), ".local", "state", "gajae-code", "exec");
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	const db = new Database(path.join(dir, "queue.sqlite"), { create: true });
	db.exec(`PRAGMA busy_timeout=5000;
 CREATE TABLE IF NOT EXISTS jobs(id INTEGER PRIMARY KEY,scope TEXT,pid INTEGER,kind TEXT,state TEXT,queued INTEGER,started INTEGER,finished INTEGER,code INTEGER,repo TEXT,cwd TEXT,command TEXT,pane TEXT);
 CREATE INDEX IF NOT EXISTS active_jobs ON jobs(finished,id);
 CREATE TABLE IF NOT EXISTS job_children(job INTEGER PRIMARY KEY, pid INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS checkpoints(signature TEXT PRIMARY KEY, job INTEGER NOT NULL);`);
	// Queues created before origin was recorded gain the columns once. Holding the write lock
	// makes a concurrent opener re-read the schema instead of adding the same column twice.
	db.transaction(() => {
		const columns = new Set(
			db
				.query<{ name: string }, []>("PRAGMA table_info(jobs)")
				.all()
				.map(row => row.name),
		);
		for (const column of ["repo", "cwd", "command", "pane"])
			if (!columns.has(column)) db.exec(`ALTER TABLE jobs ADD COLUMN ${column} TEXT`);
	}).immediate();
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
	command: string,
	kind: Kind,
	signal: AbortSignal | undefined,
	run: (pid: (pid: number) => void) => Promise<T>,
	reuse?: { checkpoint: Checkpoint; result: (code: number) => T },
): Promise<T> {
	const db = await openQueue();
	const queued = Date.now();
	const repo = repoOf(cwd);
	try {
		const id = Number(
			db.run(
				"INSERT INTO jobs(scope,pid,kind,state,queued,repo,cwd,command,pane) VALUES(?,?,?,'waiting',?,?,?,?,?)",
				[
					Bun.hash(cwd).toString(16),
					process.pid,
					kind,
					queued,
					repo,
					cwd,
					redactCommand(command),
					process.env.HERDR_PANE_ID?.trim() || null,
				],
			).lastInsertRowid,
		);
		let code = 1;
		let state = "aborted";
		try {
			const acquire = db.transaction((budget: number) => {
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
				if (!claim(db, id, kind, repo, budget)) return "wait";
				if (reuse)
					db.run("INSERT OR REPLACE INTO checkpoints(signature,job) VALUES(?,?)", [
						reuse.checkpoint.signature,
						id,
					]);
				return "run";
			});
			while (true) {
				signal?.throwIfAborted();
				const admission = acquire.immediate(cpuBudget());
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
	return schedule(cwd, command, kind, cancel, () =>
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
		const condition = history ? "repo=? AND finished IS NOT NULL" : "finished IS NULL";
		const now = Date.now();
		const rows = db
			.query(
				`SELECT id,kind,state,code,repo,cwd,pane,command,coalesce(started,finished,?)-queued AS wait_ms,coalesce(finished,?)-started AS run_ms FROM jobs WHERE ${condition} ORDER BY id DESC LIMIT 50`,
			)
			.all(now, now, ...(history ? [repoOf(process.cwd())] : []));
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
				argv.join(" "),
				kind,
				controller.signal,
				async setPid => {
					const spawn = async (command: string[]) => {
						blockingStdio();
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
