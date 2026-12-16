import * as fs from "node:fs/promises";
import * as path from "node:path";

// Require explicit independent cases. Never infer coverage from a runner's exit code alone.
export async function caseSteps(args: string[]): Promise<string[][]> {
	const [runner, file, ...names] = args;
	if (
		(runner !== "bun" && runner !== "vitest") ||
		!file ||
		!names.length ||
		names.some(name => !name.trim()) ||
		new Set(names).size !== names.length
	)
		throw new Error("Expected --cases bun|vitest <test-file> <unique full name>...");
	const target = await fs.realpath(file);
	if (!target.startsWith(process.cwd() + path.sep) || !(await fs.stat(target)).isFile())
		throw new Error("Test file must be in the current checkout");
	const cmd = runner === "bun" ? ["bun", "test"] : [await fs.realpath("node_modules/.bin/vitest"), "run"];
	return names.map(name => ["unit", ...cmd, target, "-t", `^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`]);
}

export async function runCase(argv: string[], spawn: (command: string[]) => Promise<number>): Promise<number> {
	const bun = argv[0] === "bun";
	const base = path.join(process.cwd(), "evidence", "local-exec");
	await fs.mkdir(base, { recursive: true });
	const dir = await fs.mkdtemp(path.join(base, "case-"));
	try {
		const file = path.join(dir, bun ? "result.xml" : "result.json");
		const code = await spawn([
			...argv,
			...(bun ? ["--reporter=junit", `--reporter-outfile=${file}`] : ["--reporter=json", `--outputFile=${file}`]),
		]);
		if (code !== 0) return code;
		const text = await Bun.file(file).text();
		if (bun) {
			const summary = text.match(/<testsuites\s[^>]*>/)?.[0];
			const total = Number(summary?.match(/\btests="(\d+)"/)?.[1]);
			const skipped = Number(summary?.match(/\bskipped="(\d+)"/)?.[1]);
			if (total - skipped === 1 && /\bfailures="0"/.test(summary ?? "")) return 0;
		} else {
			const report = JSON.parse(text);
			if (
				report.success === true &&
				report.numPassedTests === 1 &&
				report.numFailedTests === 0 &&
				report.testResults?.length === 1 &&
				(await fs.realpath(report.testResults[0].name)) === argv[2]
			)
				return 0;
		}
		throw new Error("Expected exactly one passing case, refusing checkpoint");
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}
