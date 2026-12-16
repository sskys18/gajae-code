import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { localCommandKind } from "../src/cli/local-kind";
import { computePressureLimit } from "../src/cli/local-pressure";

test("classifies checks across shell segments without recursing into scheduled commands", () => {
	for (const [command, expected] of [
		["pnpm --filter api test:integration", "db"],
		["npm run test:security", "full"],
		["bash scripts/local-check.sh pr 12", "full"],
		["pnpm exec vitest run", "unit"],
		["go test ./...", "unit"],
		["aside repl 'console.log(1)'", "visual"],
		["npm test && npm run build", "build"],
		["cd app && pnpm test:integration | tee out", "db"],
		["NODE_ENV=test pnpm --filter api test >out", "unit"],
		["npm test || gjc exec -- npm test", undefined],
		["npm test $(date)", undefined],
		["bun test --watch", undefined],
		["gjc exec -- npm test", undefined],
	] as const)
		expect(localCommandKind(command)).toBe(expected);
	expect(computePressureLimit(10, 1, 1, 1)).toBeGreaterThan(computePressureLimit(10, 8, 1, 1));
	expect(computePressureLimit(10, 0, 1, 4)).toBe(1);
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
