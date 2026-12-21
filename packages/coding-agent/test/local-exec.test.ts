import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { admit, type Kind, redactCommand, type Slot } from "../src/cli/local-exec";
import { localCommandKind } from "../src/cli/local-kind";
import { computeBudget } from "../src/cli/local-pressure";

test("classifies checks across shell segments without recursing into scheduled commands", () => {
	for (const [command, expected] of [
		["pnpm --filter api test:integration", "db"],
		["npm run test:security", "full"],
		["bash scripts/local-check.sh pr 12", "full"],
		["pnpm exec vitest run", "unit"],
		["go test ./...", "unit"],
		["aside repl 'console.log(1)'", "visual"],
		["pnpm e2e", "e2e"],
		["pnpm test:e2e", "e2e"],
		["pnpm exec playwright test --shard=1/2", "e2e"],
		["npx playwright test", "e2e"],
		["bash scripts/verify-local.sh", "full"],
		["bash scripts/local-check.sh fast", "unit"],
		["bash scripts/local-check.sh full", "full"],
		["bash scripts/other.sh", undefined],
		["npm test && npm run build", "build"],
		["cd app && pnpm test:integration | tee out", "db"],
		["NODE_ENV=test pnpm --filter api test >out", "unit"],
		["npm test || gjc exec -- npm test", undefined],
		["npm test $(date)", undefined],
		["bun test --watch", undefined],
		["gjc exec -- npm test", undefined],
	] as const)
		expect(localCommandKind(command)).toBe(expected);
});

test("budget follows memory pressure, not load average", () => {
	for (const [pressure, budget] of [
		[1, 10],
		[2, 5],
		[4, 0],
		[undefined, 0],
	] as const)
		expect(computeBudget(10, pressure)).toBe(budget);
});

test("admission: light lanes stay open, repos get their own DB lane, older heavy waiters are not starved", () => {
	const run = (id: number, kind: Kind, repo: string | null = "/custody"): Slot => ({
		id,
		kind,
		repo,
		state: "running",
	});
	const wait = (id: number, kind: Kind, repo: string | null = "/custody"): Slot => ({
		id,
		kind,
		repo,
		state: "waiting",
	});
	const cases: [string, number, Kind, string | null, Slot[], number, boolean][] = [
		["typecheck beside a full gate", 9, "type", "/xvaults", [run(1, "full")], 10, true],
		[
			"typecheck behind older full waiters",
			9,
			"type",
			"/xvaults",
			[run(1, "full"), wait(2, "full", "/xvaults")],
			10,
			true,
		],
		["second full gate in the same repo waits", 9, "full", "/custody", [run(1, "full")], 10, false],
		["full gates in different repos overlap within budget", 9, "full", "/xvaults", [run(1, "full")], 10, true],
		["second full gate past a warning budget waits", 9, "full", "/xvaults", [run(1, "full")], 5, false],
		["same repo DB suite waits for its full gate", 9, "db", "/custody", [run(1, "full")], 10, false],
		["other repo DB suite beside a full gate", 9, "db", "/xvaults", [run(1, "full")], 10, true],
		["other repo DB suite past a warning budget", 9, "db", "/xvaults", [run(1, "full")], 5, false],
		["other repo DB suite beside a DB suite", 9, "db", "/xvaults", [run(1, "db")], 10, true],
		["same repo DB suite waits", 9, "db", "/custody", [run(1, "db")], 10, false],
		["first heavy job runs alone even over budget", 9, "full", "/xvaults", [run(1, "unit")], 5, true],
		["heavy job past the budget waits", 9, "db", "/xvaults", [run(1, "db"), run(2, "e2e", "/biz")], 10, false],
		[
			"younger heavy job yields to an older budget-blocked heavy waiter",
			9,
			"db",
			"/xvaults",
			[run(1, "full"), run(2, "db", "/biz"), wait(3, "e2e", "/a")],
			12,
			false,
		],
		[
			"lane-blocked older waiter does not block backfill",
			9,
			"db",
			"/xvaults",
			[run(1, "full"), wait(2, "full", "/custody")],
			10,
			true,
		],
		["critical pressure holds new work while anything runs", 9, "lint", null, [run(1, "unit")], 0, false],
		["critical pressure still admits one job when idle", 9, "lint", null, [], 0, true],
		["lane capacity", 9, "type", null, [run(1, "type"), run(2, "type")], 10, false],
	];
	for (const [name, id, kind, repo, others, budget, expected] of cases)
		expect([name, admit(id, kind, repo, others, budget)]).toEqual([name, expected]);
});

test.skipIf(process.platform === "win32")(
	"checks inherit blocking stdio even after Bun made it non-blocking",
	async () => {
		// ansible-lint aborted under `gjc exec` with "Non-blocking file handles detected".
		const probe = "import os,sys; sys.stdout.write(str([os.get_blocking(1), os.get_blocking(2)]))";
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`process.stdout.write(""); const { blockingStdio } = await import(${JSON.stringify(path.resolve(import.meta.dir, "../src/cli/local-exec.ts"))}); blockingStdio(); const c = Bun.spawn(["python3", "-c", ${JSON.stringify(probe)}], { stdin: "ignore", stdout: "inherit", stderr: "inherit" }); await c.exited;`,
			],
			{ stdout: "pipe", stderr: "pipe", env: { ...process.env, LOCAL_CHECK_ACTIVE: undefined } },
		);
		const [code, stdout] = await Promise.all([child.exited, child.stdout.text()]);
		expect([code, stdout]).toEqual([0, "[True, True]"]);
	},
);

test("recorded commands drop assignment values and URL credentials", () => {
	expect(redactCommand("DATABASE_URL=postgres://u:p@h/db TOKEN='x y' pnpm test:db")).toBe(
		"DATABASE_URL=… TOKEN=… pnpm test:db",
	);
	expect(redactCommand("psql postgresql://admin:secret@127.0.0.1/x")).toBe("psql postgresql://…@127.0.0.1/x");
});

test("same development step runs once; failure stops the chain, and dirty inputs invalidate resume", async () => {
	const evidence = path.resolve(import.meta.dir, "../../../evidence");
	await fs.mkdir(evidence, { recursive: true });
	const home = await fs.mkdtemp(path.join(evidence, "exec-test-"));
	try {
		const cwd = path.join(home, "checkout");
		await fs.mkdir(cwd);
		const env = { ...process.env, HOME: home, LOCAL_CHECK_ACTIVE: undefined };
		for (const key of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"])
			delete env[key as keyof typeof env];
		const run = async (cmd: string[]) => {
			const child = Bun.spawn(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
			const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
			return { code, stdout, stderr };
		};
		expect((await run(["git", "init", "-q"])).code).toBe(0);
		expect(
			(
				await run([
					"git",
					"-c",
					"user.name=test",
					"-c",
					"user.email=test@example.invalid",
					"commit",
					"-qm",
					"fixture",
					"--allow-empty",
				])
			).code,
		).toBe(0);
		const cli = [process.execPath, path.resolve(import.meta.dir, "../src/cli/local-exec.ts")];
		const step = [
			"--kind",
			"unit",
			"--",
			process.execPath,
			"-e",
			'console.log("run"); await Bun.sleep(500)',
			":::",
			"db",
			process.execPath,
			"-e",
			"process.exit(17)",
			":::",
			"type",
			process.execPath,
			"-e",
			'console.log("unexpected")',
		];
		const check = (mode: string) => run([...cli, mode, ...step]);
		const pair = await Promise.all([check("--checkpoint"), check("--checkpoint")]);
		expect(pair.map(r => r.code)).toEqual([17, 17]);
		expect(pair.map(r => r.stdout).join("")).toBe("run\n");
		expect(await check("--resume")).toMatchObject({ code: 17, stdout: "" });
		await Bun.write(
			path.join(cwd, "cases.test.ts"),
			`import {test,expect} from 'bun:test';test('valid (1)',()=>expect(1).toBe(1)); test('bad',()=>expect(1).toBe(2));`,
		);
		await Bun.write(path.join(cwd, ".gitignore"), "evidence/\n");
		expect((await run(["git", "add", "."])).code).toBe(0);
		expect(
			(await run(["git", "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "cases"]))
				.code,
		).toBe(0);
		const cases = ["--cases", "bun", "cases.test.ts", "valid (1)"];
		expect((await run([...cli, "--checkpoint", ...cases, "bad"])).code).toBe(1);
		const resumed = await run([...cli, "--resume", ...cases]);
		expect(resumed.code).toBe(0);
		expect(resumed.stderr).toContain("shared exit 0");
		expect((await run([...cli, "--resume", "--cases", "bun", "cases.test.ts", "unknown"])).code).toBe(1);
		await Bun.write(path.join(cwd, "change"), "new input");
		expect(await check("--resume")).toMatchObject({ code: 17, stdout: "run\n" });
	} finally {
		await fs.rm(home, { recursive: true, force: true });
	}
}, 15000);
