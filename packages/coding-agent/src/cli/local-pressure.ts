import * as os from "node:os";

const SPAWN_TIMEOUT_MS = 250;

export function computePressureLimit(cpuCount: number, load: number, freeRatio: number, pressure: number): number {
	const cpus = Number.isFinite(cpuCount) ? Math.max(1, Math.floor(cpuCount)) : 1;
	const normalizedLoad = Number.isFinite(load) ? Math.max(0, load) : cpus;
	const availableRatio = Number.isFinite(freeRatio) ? Math.min(1, Math.max(0, freeRatio)) : 0;
	const pressureLevel = Number.isFinite(pressure) ? Math.max(0, pressure) : Number.POSITIVE_INFINITY;

	const cpuLimit = Math.max(1, Math.floor(cpus - normalizedLoad));
	const memoryLimit = Math.max(1, Math.floor(cpus * availableRatio));
	const pressureLimit = pressureLevel >= 3 ? 1 : pressureLevel >= 2 ? Math.max(1, Math.floor(cpus / 2)) : cpus;

	return Math.max(1, Math.min(cpuLimit, memoryLimit, pressureLimit));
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

function readMacPressureLevel(): number | undefined {
	const output = readCommand(["/usr/sbin/sysctl", "-n", "kern.memorystatus_vm_pressure_level"]);
	if (!output || !/^\d+$/.test(output)) return undefined;
	const level = Number(output);
	return Number.isSafeInteger(level) && level >= 1 ? level : undefined;
}

function readLinuxAvailableRatio(): number | undefined {
	const output = readCommand(["/bin/cat", "/proc/meminfo"]);
	if (!output) return undefined;
	const totalMatch = output.match(/^MemTotal:\s+(\d+)\s+kB\s*$/m);
	const availableMatch = output.match(/^MemAvailable:\s+(\d+)\s+kB\s*$/m);
	if (!totalMatch || !availableMatch) return undefined;

	const totalKb = Number(totalMatch[1]);
	const availableKb = Number(availableMatch[1]);
	if (!Number.isFinite(totalKb) || totalKb <= 0 || !Number.isFinite(availableKb) || availableKb < 0) return undefined;
	return Math.min(1, availableKb / totalKb);
}

let sampledAt = -Infinity;
let cap = 1;
export function pressureLimit(): number {
	const now = performance.now();
	if (now - sampledAt >= 1000) {
		cap = measurePressure();
		sampledAt = now;
	}
	return cap;
}
function measurePressure(): number {
	const cpuCount = Math.max(1, os.availableParallelism());
	const load = os.loadavg()[0] ?? cpuCount;

	if (process.platform === "darwin") {
		const pressure = readMacPressureLevel();
		return pressure === undefined ? 1 : computePressureLimit(cpuCount, load, 1, pressure);
	}
	if (process.platform === "linux") {
		const freeRatio = readLinuxAvailableRatio();
		return freeRatio === undefined ? 1 : computePressureLimit(cpuCount, load, freeRatio, 0);
	}

	return 1;
}
