export type LocalCommandKind = "lint" | "type" | "unit" | "build" | "e2e" | "db" | "visual" | "full";

type ShellToken =
	| { kind: "word"; value: string }
	| { kind: "operator"; value: "&&" | "||" | ";" | "|" | "|&" }
	| { kind: "redirect"; value: string; target: boolean };

function shellTokens(command: string): ShellToken[] | undefined {
	const tokens: ShellToken[] = [];
	let word = "";
	let started = false;
	let quote: "'" | '"' | undefined;
	const flushWord = () => {
		if (started) tokens.push({ kind: "word", value: word });
		word = "";
		started = false;
	};

	for (let index = 0; index < command.length; index++) {
		const character = command[index];
		if (quote) {
			if (character === quote) {
				quote = undefined;
			} else if (quote === '"' && character === "\\") {
				const next = command[++index];
				if (next === undefined) return undefined;
				if (next !== "\n") word += next;
				started = true;
			} else {
				if (quote === '"' && (character === "$" || character === "`")) return undefined;
				word += character;
				started = true;
			}
			continue;
		}

		if (character === "'" || character === '"') {
			quote = character;
			started = true;
		} else if (character === "\\") {
			const next = command[++index];
			if (next === undefined) return undefined;
			if (next !== "\n") word += next;
			started = true;
		} else if (character === "\n" || character === "\r") {
			return undefined;
		} else if (character === "$" || character === "`") {
			return undefined;
		} else if ("*?[]~#!(){}".includes(character)) {
			return undefined;
		} else if (/\s/.test(character)) {
			flushWord();
		} else if (character === "|" || character === "&" || character === ";") {
			flushWord();
			if (character === "|") {
				if (command[index + 1] === "|") {
					tokens.push({ kind: "operator", value: "||" });
					index++;
				} else if (command[index + 1] === "&") {
					tokens.push({ kind: "operator", value: "|&" });
					index++;
				} else {
					tokens.push({ kind: "operator", value: "|" });
				}
			} else if (character === "&") {
				if (command[index + 1] === "&") {
					tokens.push({ kind: "operator", value: "&&" });
					index++;
				} else if (command[index + 1] === ">") {
					const append = command[index + 2] === ">";
					tokens.push({ kind: "redirect", value: append ? "&>>" : "&>", target: true });
					index += append ? 2 : 1;
				} else {
					return undefined;
				}
			} else {
				tokens.push({ kind: "operator", value: ";" });
			}
		} else if (character === ">" || character === "<") {
			const descriptor = started && /^\d+$/.test(word) ? word : "";
			if (descriptor) {
				word = "";
				started = false;
			} else {
				flushWord();
			}
			if (character === "<") {
				if (command[index + 1] === "<") return undefined;
				if (command[index + 1] === "&") {
					const destination = command.slice(index + 2).match(/^(?:\d+|-)/)?.[0];
					if (!destination) return undefined;
					tokens.push({ kind: "redirect", value: `${descriptor}<&${destination}`, target: false });
					index += destination.length + 1;
				} else if (command[index + 1] === ">") {
					tokens.push({ kind: "redirect", value: `${descriptor}<>`, target: true });
					index++;
				} else {
					tokens.push({ kind: "redirect", value: `${descriptor}<`, target: true });
				}
			} else {
				let operator = ">";
				if (command[index + 1] === ">" || command[index + 1] === "|") {
					operator += command[++index];
				}
				if (command[index + 1] === "&") {
					const destination = command.slice(index + 2).match(/^(?:\d+|-)/)?.[0];
					if (!destination) return undefined;
					tokens.push({ kind: "redirect", value: `${descriptor}${operator}&${destination}`, target: false });
					index += destination.length + 1;
				} else {
					tokens.push({ kind: "redirect", value: `${descriptor}${operator}`, target: true });
				}
			}
		} else {
			word += character;
			started = true;
		}
	}

	if (quote) return undefined;
	flushWord();
	return tokens.length > 0 ? tokens : undefined;
}

function executableName(word: string): string {
	return word.slice(word.lastIndexOf("/") + 1).toLowerCase();
}

function hasWatchFlag(words: string[]): boolean {
	return words.some(
		word =>
			/^(?:-w|--watch(?:[a-z-]*)?)(?:=.*)?$/i.test(word) ||
			[
				"--help",
				"-h",
				"--version",
				"-V",
				"--fix",
				"--write",
				"--apply",
				"--updateSnapshot",
				"--snapshot-update",
			].includes(word) ||
			word.toLowerCase() === "watch",
	);
}

function isWatchScript(script: string): boolean {
	return script
		.toLowerCase()
		.split(/[:._-]/)
		.includes("watch");
}

function scriptKind(script: string): LocalCommandKind | undefined {
	const name = script.toLowerCase();
	if (!name || isWatchScript(name)) return undefined;
	const parts = name.split(/[:/_-]/);
	if (
		parts.some(part => ["test", "tests", "check", "validate", "verify"].includes(part)) &&
		parts.some(part => ["db", "database", "postgres", "postgresql", "integration"].includes(part))
	) {
		return "db";
	}
	if (
		parts.some(part => ["test", "tests"].includes(part)) &&
		parts.some(part => ["auth", "security", "full", "all"].includes(part))
	) {
		return "full";
	}
	if (parts.some(part => ["e2e", "playwright"].includes(part))) return "e2e";
	if (name === "lint" || name.startsWith("lint:") || /:lint(?::|$)/.test(name)) return "lint";
	if (/^(?:type|types|typecheck|type-check|check:types?)(?::|[-_]|$)/.test(name)) return "type";
	if (name === "build" || name.startsWith("build:") || /:build(?::|$)/.test(name)) return "build";
	if (/^(?:full|ci|check|verify)(?::|[-_]|$)/.test(name)) return "full";
	if (/^(?:test|unit|spec)(?::|[-_]|$)/.test(name)) return "unit";
	return undefined;
}

function directKind(words: string[]): LocalCommandKind | undefined {
	if (words.length === 0 || hasWatchFlag(words)) return undefined;
	const executable = executableName(words[0]);
	const args = words.slice(1);

	if (executable === "bash" || executable === "sh") {
		const script = args[0]?.replace(/^\.\//, "");
		// Repository gates. `fast` is typecheck, lint and DB-free units; every other tier
		// can reach the database suites and takes the full lane.
		if (script === "scripts/local-check.sh") {
			if (args.length === 2 && args[1] === "fast") return "unit";
			const supportedArgs =
				args.length === 1 ||
				(args.length === 2 && ["dev", "main", "full"].includes(args[1])) ||
				(args.length === 3 && args[1] === "pr" && /^\d+$/.test(args[2]));
			return supportedArgs ? "full" : undefined;
		}
		if (script === "scripts/verify-local.sh" && args.length === 1) return "full";
		return undefined;
	}
	if (executable === "playwright" && args[0] === "test") return "e2e";
	if (["tsc", "vue-tsc", "pyright", "mypy"].includes(executable)) return "type";
	if (["eslint", "biome", "prettier", "golangci-lint"].includes(executable)) {
		if (executable === "prettier" && !args.some(argument => argument === "--check")) return undefined;
		if (executable === "biome" && !["check", "lint"].includes(args[0] ?? "")) return undefined;
		return "lint";
	}
	if (executable === "cargo") {
		if (args[0] === "test") return "unit";
		if (args[0] === "build") return "build";
		if (args[0] === "check") return "type";
		if (args[0] === "clippy" || (args[0] === "fmt" && args.includes("--check"))) return "lint";
		return undefined;
	}
	if (executable === "go") {
		if (args[0] === "test") return "unit";
		if (args[0] === "build") return "build";
		if (args[0] === "vet") return "lint";
		return undefined;
	}
	if (executable === "pytest") return "unit";
	if (["python", "python3"].includes(executable) && args[0] === "-m" && args[1] === "pytest") return "unit";
	if (executable === "node" && args[0] === "--test") return "unit";
	if (executable === "vitest")
		return args.some(argument => argument === "run" || argument === "--run") ? "unit" : undefined;
	if (["jest", "mocha", "ava", "bun-test"].includes(executable)) return "unit";
	if (["npx", "bunx"].includes(executable)) return directKind(args);
	if (["vite", "webpack", "esbuild"].includes(executable) && args[0] === "build") return "build";
	if (executable === "prisma" && args[0] === "validate") return "db";
	if (executable === "drizzle-kit" && ["check", "validate"].includes(args[0] ?? "")) return "db";
	return undefined;
}

function managerCommand(command: string, words: string[]): LocalCommandKind | undefined {
	const name = executableName(command);
	const isNpm = name === "npm";
	const isBun = name === "bun";
	const isYarn = name === "yarn";
	const isPnpm = name === "pnpm";
	if (!isNpm && !isBun && !isYarn && !isPnpm) return undefined;

	let index = 1;
	const valueOptions = ["--filter", "-F", "--workspace", "--prefix", "--cwd", "--dir"];
	const flagOptions = new Set(["--recursive", "-r", "--workspace-root", "--if-present", "--silent", "--quiet"]);
	while (index < words.length) {
		const option = words[index];
		if (option === "--") return undefined;
		if (valueOptions.some(value => option.startsWith(`${value}=`))) {
			index++;
			continue;
		}
		if (valueOptions.includes(option)) {
			if (words[index + 1] === undefined || words[index + 1].startsWith("-")) return undefined;
			index += 2;
			continue;
		}
		if (flagOptions.has(option)) {
			index++;
			continue;
		}
		if (option.startsWith("-")) return undefined;
		break;
	}

	const action = words[index];
	if (!action) return undefined;
	if (action === "exec") {
		index++;
		if (words[index] === "--") index++;
		return directKind(words.slice(index));
	}
	if ((isBun || isNpm) && action === "x") {
		return directKind(words.slice(index + 1));
	}
	if (action === "run" || action === "run-script") {
		const script = words[index + 1];
		return scriptKind(script ?? "") ?? directKind(words.slice(index + 1));
	}
	if (isBun && action === "test") return "unit";
	if (isNpm && action === "test") return "unit";
	if (isNpm || isBun) return undefined;
	return scriptKind(action) ?? directKind(words.slice(index));
}

function isAssignment(word: string): boolean {
	return /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);
}

function assignmentIsSafe(word: string): boolean {
	const name = word.slice(0, word.indexOf("=")).toUpperCase();
	return !["BASH_ENV", "ENV", "IFS", "PATH", "SHELL", "SHELLOPTS"].includes(name);
}

function classifySegment(tokens: ShellToken[], pipeConnected: boolean): LocalCommandKind | null | undefined {
	const words: string[] = [];
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (token.kind === "operator") return undefined;
		if (token.kind === "word") {
			words.push(token.value);
			continue;
		}
		if (token.target) {
			if (tokens[index + 1]?.kind !== "word") return undefined;
			index++;
		}
	}

	let index = 0;
	while (isAssignment(words[index] ?? "")) {
		if (!assignmentIsSafe(words[index])) return undefined;
		index++;
	}
	if (index === words.length) return null;

	while (executableName(words[index]) === "env") {
		index++;
		if (words[index] === "--") index++;
		while (isAssignment(words[index] ?? "")) {
			if (!assignmentIsSafe(words[index])) return undefined;
			index++;
		}
		if (index === words.length || words[index].startsWith("-")) return undefined;
	}
	const commandWords = words.slice(index);
	if (commandWords.length === 0) return undefined;

	const executable = executableName(commandWords[0]);
	const args = commandWords.slice(1);
	if (executable === "cd") {
		const pathArgs = args[0] === "--" ? args.slice(1) : args;
		return pathArgs.length <= 1 && (!pathArgs[0]?.startsWith("-") || pathArgs[0] === "-") ? null : undefined;
	}
	if (executable === "export") {
		return args.length > 0 && args.every(isAssignment) && args.every(assignmentIsSafe) ? null : undefined;
	}
	if (["true", "false", ":", "pwd"].includes(executable) && args.length === 0) return null;
	if (["echo", "printf"].includes(executable)) return null;
	if (
		pipeConnected &&
		["cat", "cut", "grep", "head", "jq", "rg", "sort", "tail", "tee", "tr", "uniq", "wc"].includes(executable)
	) {
		return null;
	}

	if (executable === "aside") {
		return ["exec", "repl"].includes(commandWords[1] ?? "") && commandWords.length > 2 && commandWords[2] !== "--help"
			? "visual"
			: undefined;
	}
	const managerResult = managerCommand(commandWords[0], commandWords);
	return managerResult ?? directKind(commandWords);
}

function compoundKind(tokens: ShellToken[]): LocalCommandKind | undefined {
	const segments: ShellToken[][] = [];
	const operators: Extract<ShellToken, { kind: "operator" }>["value"][] = [];
	let segment: ShellToken[] = [];
	for (const token of tokens) {
		if (token.kind === "operator") {
			if (segment.length === 0) return undefined;
			segments.push(segment);
			segment = [];
			operators.push(token.value);
		} else {
			segment.push(token);
		}
	}
	if (segment.length > 0) {
		segments.push(segment);
	} else if (operators.at(-1) === ";") {
		operators.pop();
	} else {
		return undefined;
	}
	if (segments.length !== operators.length + 1) return undefined;

	const kinds: LocalCommandKind[] = [];
	for (let index = 0; index < segments.length; index++) {
		const pipeConnected =
			operators[index - 1] === "|" ||
			operators[index - 1] === "|&" ||
			operators[index] === "|" ||
			operators[index] === "|&";
		const kind = classifySegment(segments[index], pipeConnected);
		if (kind === undefined) return undefined;
		if (kind !== null) kinds.push(kind);
	}
	if (kinds.length === 0) return undefined;
	if (kinds.includes("full") || (kinds.includes("build") && kinds.includes("db"))) return "full";

	const priority: Record<LocalCommandKind, number> = {
		lint: 1,
		type: 2,
		unit: 3,
		visual: 3,
		build: 4,
		e2e: 4,
		db: 4,
		full: 5,
	};
	return kinds.reduce((highest, kind) => (priority[kind] > priority[highest] ? kind : highest));
}

export function localCommandKind(command: string): LocalCommandKind | undefined {
	if (/local-exec\.ts/i.test(command) || /\bgjc\s+exec\b/i.test(command)) return undefined;
	const tokens = shellTokens(command);
	if (!tokens) return undefined;
	const words = tokens.filter((token): token is Extract<ShellToken, { kind: "word" }> => token.kind === "word");
	if (words.some(token => executableName(token.value) === "local-exec.ts")) return undefined;
	if (hasWatchFlag(words.map(token => token.value))) return undefined;
	if (
		words.some(
			(token, index) =>
				executableName(token.value) === "gjc" && executableName(words[index + 1]?.value ?? "") === "exec",
		)
	) {
		return undefined;
	}
	return compoundKind(tokens);
}
