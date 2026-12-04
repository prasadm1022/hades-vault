/**
 * Box telemetry for the console's machine panel. One cheap read of the OS; no probes, no daemons,
 * no GPU guesses. Anything this platform cannot answer is omitted rather than made up.
 */
import { statfsSync } from "node:fs";
import os from "node:os";
import type { HostMetricsEvent } from "./events";

type Metrics = Omit<HostMetricsEvent, "id" | "ts" | "source" | "t">;

const ratio = (n: number): number => (Number.isFinite(n) ? Math.min(Math.max(n, 0), 1) : 0);

export const hostMetrics = (): Metrics => {
  const cpus = os.cpus();
  const cores = cpus.map((c) => {
    const total = Object.values(c.times).reduce((n, t) => n + t, 0);
    return ratio(total > 0 ? 1 - c.times.idle / total : 0);
  });
  const cpu = cores.length ? cores.reduce((n, v) => n + v, 0) / cores.length : undefined;
  const memTotal = os.totalmem();
  const memUsed = memTotal - os.freemem();
  let disk: { used: number; total: number } | null = null;
  try {
    const s = statfsSync(os.homedir());
    const total = Number(s.blocks) * Number(s.bsize);
    const free = Number(s.bfree) * Number(s.bsize);
    if (Number.isFinite(total) && total > 0) disk = { used: total - free, total };
  } catch {
    // A platform without statfs: the panel shows nothing rather than a fabricated disk.
  }
  const load = os.loadavg();
  return {
    reachable: true,
    observedAt: Date.now(),
    ...(cpu !== undefined ? { cpu } : {}),
    ...(cores.length ? { cores } : {}),
    memUsed,
    memTotal,
    gpu: null,
    disk,
    ...(load.length === 3
      ? { loadAvg: [load[0] ?? 0, load[1] ?? 0, load[2] ?? 0] as [number, number, number] }
      : {}),
    uptime: os.uptime(),
    selfRss: process.memoryUsage().rss,
    hostname: os.hostname(),
    platform: `${os.platform()} ${os.release()}`,
  };
};
