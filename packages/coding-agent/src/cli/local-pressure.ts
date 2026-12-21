import * as os from "node:os";

const SPAWN_TIMEOUT_MS = 250;

// Weighted CPU budget for scheduled checks. Load average is not an input: the
// scheduled checks and the agents that start them raise it, so a load-based cap
// collapses to one job exactly when work is queued. Memory pressure is the
// signal that real headroom is gone.
export function computeBudget(cpuCount: number, pressure: number | undefined): number {
	const cpus = Number.isFinite(cpuCount) ? Math.max(1, Math.floor(cpuCount)) : 1;
	if (pressure === undefined || !Number.isFinite(pressure) || pressure >= 4) return 0;
	if (pressure >= 2) return Math.floor(cpus / 2);
	return cpus;
}

function readCommand(command: string[]): string | undefined {
	try {
		const result = Bun.spawnSync(command, {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
			timeout: SPAWN_TIMEOUT_MS,
		});
		if (result.exitCode !== 0) return undefined;
		return new TextDecoder().decode(result.stdout).trim();
	} catch {
		return undefined;
	}
}

// macOS kern.memorystatus_vm_pressure_level: 1 normal, 2 warning, 4 critical.
function readMacPressureLevel(): number | undefined {
	const output = readCommand(["/usr/sbin/sysctl", "-n", "kern.memorystatus_vm_pressure_level"]);
	if (!output || !/^\d+$/.test(output)) return undefined;
	const level = Number(output);
	return Number.isSafeInteger(level) && level >= 1 ? level : undefined;
}

// Linux has no pressure level; map MemAvailable onto the same scale.
function readLinuxPressureLevel(): number | undefined {
	const output = readCommand(["/bin/cat", "/proc/meminfo"]);
	if (!output) return undefined;
	const total = Number(output.match(/^MemTotal:\s+(\d+)\s+kB\s*$/m)?.[1]);
	const available = Number(output.match(/^MemAvailable:\s+(\d+)\s+kB\s*$/m)?.[1]);
	if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(available) || available < 0) return undefined;
	const ratio = available / total;
	return ratio < 0.1 ? 4 : ratio < 0.25 ? 2 : 1;
}

let sampledAt = -Infinity;
let budget = 0;
export function cpuBudget(): number {
	const now = performance.now();
	if (now - sampledAt >= 1000) {
		const level =
			process.platform === "darwin"
				? readMacPressureLevel()
				: process.platform === "linux"
					? readLinuxPressureLevel()
					: undefined;
		budget = computeBudget(os.availableParallelism(), level);
		sampledAt = now;
	}
	return budget;
}
