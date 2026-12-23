import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  type ParsedBucketInput,
  type QuotaBucketGroup,
  type QuotaStore,
  type QuotaWindow,
  type SnapshotStatus,
} from "./quota-store.js";

const execFileAsync = promisify(execFile);

export type QuotaFetcher = () => Promise<{ stdout: string; stderr?: string }>;

export interface LocalLogSyncMeta {
  capturedAtMs: number;
  latestCallMs: number;
}

export interface CollectorOptions {
  fetcher?: QuotaFetcher;
  getLastActivityMs?: () => number;
  getLocalLogSyncMeta?: () => LocalLogSyncMeta;
  onSnapshotRecorded?: () => void;
  nowMs?: () => number;
  activeIntervalMs?: number;
  warmIntervalMs?: number;
  idleIntervalMs?: number;
  leaseMs?: number;
  forceGuardMs?: number;
  initialDelayMs?: number;
}

export interface CollectResult {
  collected: boolean;
  reason?: "leased" | "interval" | "backoff" | "in_flight";
  waitMs?: number;
  snapshotId?: number;
  quotaCapturedAtMs?: number;
  localLogCapturedAtMs?: number;
  status?: SnapshotStatus;
  buckets?: ParsedBucketInput[];
  error?: string;
}

const RATE_LIMIT_RE = /429|RESOURCE_EXHAUSTED|rate[\s_-]?limit|too many requests|quota.*exceeded/i;

export function parseAgyUsageJson(rawStdout: string): ParsedBucketInput[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawStdout);
  } catch (err) {
    throw new Error(`Invalid JSON from agy usage: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!parsed || typeof parsed !== "object") {
    throw new Error("agy usage payload is not an object");
  }

  const root = parsed as Record<string, unknown>;
  if (typeof root.status === "string" && root.status !== "SUCCESS") {
    throw new Error(`agy usage returned status=${root.status}`);
  }

  const cmd = root.command as Record<string, unknown> | undefined;
  const data = cmd?.data as Record<string, unknown> | undefined;
  const groups = data?.groups;
  if (!Array.isArray(groups) || groups.length === 0) {
    throw new Error("agy usage payload missing command.data.groups");
  }

  const buckets: ParsedBucketInput[] = [];
  for (const g of groups) {
    if (!g || typeof g !== "object") continue;
    const gObj = g as Record<string, unknown>;
    const groupName = typeof gObj.name === "string" ? gObj.name.trim() : "Unknown";
    const groupDesc = typeof gObj.description === "string" ? gObj.description : "";
    const models = parseGroupModels(groupDesc);
    const rawBuckets = gObj.buckets;
    if (!Array.isArray(rawBuckets)) continue;

    const lowerGroup = groupName.toLowerCase();
    const defaultGroupKey: QuotaBucketGroup =
      lowerGroup.includes("gemini") ? "gemini" : "3p";

    for (const b of rawBuckets) {
      if (!b || typeof b !== "object") continue;
      const bObj = b as Record<string, unknown>;
      const bucketId = typeof bObj.id === "string" ? bObj.id.trim() : "";
      const windowRaw = typeof bObj.window === "string" ? bObj.window.trim().toLowerCase() : "";
      const frac = Number(bObj.remaining_fraction);
      const resetIso = typeof bObj.reset_time === "string" ? bObj.reset_time.trim() : "";
      if (!bucketId || (windowRaw !== "weekly" && windowRaw !== "5h")) continue;
      if (!Number.isFinite(frac)) continue;

      const parsedMs = resetIso ? Date.parse(resetIso) : 0;
      const resetTimeMs = Number.isFinite(parsedMs) && parsedMs > 86_400_000 ? parsedMs : 0;
      const groupKey: QuotaBucketGroup =
        bucketId.toLowerCase().startsWith("gemini") ? "gemini" :
        bucketId.toLowerCase().startsWith("3p") ? "3p" : defaultGroupKey;

      buckets.push({
        groupKey,
        groupName,
        bucketId,
        window: windowRaw as QuotaWindow,
        remainingFraction: Math.min(1, Math.max(0, frac)),
        resetTimeMs,
        resetTimeIso: resetIso || "1970-01-01T00:00:00Z",
        models,
      });
    }
  }

  if (buckets.length === 0) {
    throw new Error("agy usage payload contained zero valid quota buckets");
  }
  return buckets;
}

function parseGroupModels(description: string): string[] {
  const idx = description.indexOf(":");
  if (idx < 0) return [];
  return description
    .slice(idx + 1)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function computeBackoffMs(consecutiveFailures: number, isRateLimited: boolean): number {
  const step = Math.max(0, consecutiveFailures - 1);
  if (isRateLimited) {
    return Math.min(30 * 60_000, 5 * 60_000 * Math.pow(2, step));
  }
  return Math.min(15 * 60_000, 30_000 * Math.pow(2, step));
}

const AGY_USAGE_ARGS = ["usage", "--json"] as const;
const AGY_NOT_FOUND_RE =
  /\bENOENT\b|is not recognized as an internal or external command|不是内部或外部命令|The system cannot find the (?:file|path) specified|系统找不到指定的(?:文件|路径)/i;

export interface AgyInvocation {
  file: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

export interface ResolveAgyOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  existsSync?: (p: string) => boolean;
}

export type AgyExecFn = (inv: AgyInvocation) => Promise<{ stdout: string; stderr?: string }>;

function getEnvValue(env: NodeJS.ProcessEnv, key: string, platform: NodeJS.Platform): string {
  const direct = env[key];
  if (typeof direct === "string" && direct.length > 0) return direct;
  if (platform === "win32") {
    const target = key.toLowerCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === target && typeof v === "string" && v.length > 0) {
        return v;
      }
    }
  }
  return "";
}

function toInvocation(binPath: string, platform: NodeJS.Platform, comspec: string): AgyInvocation {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(binPath)) {
    return {
      file: comspec,
      args: ["/d", "/s", "/c", `""${binPath}" usage --json"`],
      windowsVerbatimArguments: true,
    };
  }
  return { file: binPath, args: [...AGY_USAGE_ARGS] };
}

export function buildAgyInvocationCandidates(options?: ResolveAgyOptions): AgyInvocation[] {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? os.homedir();
  const existsSync = options?.existsSync ?? fs.existsSync;
  const comspec = getEnvValue(env, "ComSpec", platform) || "cmd.exe";

  const seen = new Set<string>();
  const candidates: AgyInvocation[] = [];
  const pushUnique = (inv: AgyInvocation): void => {
    const key = `${inv.file}\0${inv.args.join("\0")}\0${Boolean(inv.windowsVerbatimArguments)}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(inv);
  };

  // Step A: explicit override
  const customPath = (
    getEnvValue(env, "AGY_CLI_PATH", platform) || getEnvValue(env, "AGY_BIN", platform)
  ).trim();
  if (customPath) {
    pushUnique(toInvocation(customPath, platform, comspec));
  }

  // Step B: fast path
  pushUnique({ file: "agy", args: [...AGY_USAGE_ARGS] });

  // Step C: known install paths (filtered by existsSync)
  const knownPaths: string[] = [];
  if (platform === "win32") {
    const localAppData =
      getEnvValue(env, "LOCALAPPDATA", platform) ||
      (homeDir ? path.win32.join(homeDir, "AppData", "Local") : "");
    const appData =
      getEnvValue(env, "APPDATA", platform) ||
      (homeDir ? path.win32.join(homeDir, "AppData", "Roaming") : "");
    const programFiles = getEnvValue(env, "ProgramFiles", platform);

    if (localAppData) {
      knownPaths.push(
        path.win32.join(localAppData, "agy", "bin", "agy.exe"),
        path.win32.join(localAppData, "agy", "bin", "agy.cmd"),
        path.win32.join(localAppData, "Programs", "Antigravity", "bin", "agy.exe"),
        path.win32.join(localAppData, "Programs", "Antigravity", "bin", "agy.cmd"),
        path.win32.join(localAppData, "Programs", "Antigravity", "resources", "app", "bin", "agy.exe"),
        path.win32.join(localAppData, "Programs", "Antigravity", "resources", "app", "bin", "agy.cmd"),
        path.win32.join(localAppData, "Microsoft", "WinGet", "Links", "agy.exe")
      );
    }
    if (homeDir) {
      knownPaths.push(
        path.win32.join(homeDir, ".local", "bin", "agy.exe"),
        path.win32.join(homeDir, ".local", "bin", "agy.cmd"),
        path.win32.join(homeDir, "scoop", "shims", "agy.exe"),
        path.win32.join(homeDir, "scoop", "shims", "agy.cmd")
      );
    }
    if (appData) {
      knownPaths.push(path.win32.join(appData, "npm", "agy.cmd"));
    }
    if (programFiles) {
      knownPaths.push(
        path.win32.join(programFiles, "Antigravity", "bin", "agy.exe"),
        path.win32.join(programFiles, "Antigravity", "bin", "agy.cmd")
      );
    }
  } else {
    if (homeDir) {
      knownPaths.push(path.posix.join(homeDir, ".local", "bin", "agy"));
    }
    knownPaths.push("/opt/homebrew/bin/agy", "/usr/local/bin/agy");
  }

  for (const p of knownPaths) {
    if (existsSync(p)) {
      pushUnique(toInvocation(p, platform, comspec));
    }
  }

  // Step D: Windows cmd.exe PATH+PATHEXT fallback
  if (platform === "win32") {
    pushUnique({
      file: comspec,
      args: ["/d", "/c", "agy", ...AGY_USAGE_ARGS],
    });
  }

  return candidates;
}

function isAgyNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown; stderr?: unknown };
  if (e.code === "ENOENT" || e.code === "EINVAL") return true;
  const combined = [
    typeof e.message === "string" ? e.message : "",
    typeof e.stderr === "string" ? e.stderr : "",
  ].join("\n");
  return AGY_NOT_FOUND_RE.test(combined);
}

const defaultExecAgy: AgyExecFn = async (inv) => {
  return execFileAsync(inv.file, inv.args, {
    encoding: "utf-8",
    timeout: 60_000,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
    env: {
      ...process.env,
      AGY_CLI_DISABLE_AUTO_UPDATE: "1",
    },
    ...(inv.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
};

export async function runAgyUsage(
  options?: ResolveAgyOptions & {
    exec?: AgyExecFn;
    onResolved?: (inv: AgyInvocation) => void;
  }
): Promise<{ stdout: string; stderr?: string }> {
  const platform = options?.platform ?? process.platform;
  const execFn = options?.exec ?? defaultExecAgy;
  const candidates = buildAgyInvocationCandidates(options);
  let lastNotFoundErr: unknown = null;

  for (const inv of candidates) {
    try {
      const res = await execFn(inv);
      options?.onResolved?.(inv);
      return res;
    } catch (err) {
      if (isAgyNotFoundError(err)) {
        lastNotFoundErr = err;
        continue;
      }
      throw err;
    }
  }

  const hint =
    platform === "win32"
      ? "agy CLI not found (ENOENT). Install via PowerShell: irm https://antigravity.google/cli/install.ps1 | iex (or set AGY_CLI_PATH)"
      : "agy CLI not found (ENOENT). Install via: curl -fsSL https://antigravity.google/cli/install.sh | bash (or set AGY_CLI_PATH)";
  const error = new Error(
    hint,
    lastNotFoundErr !== null ? { cause: lastNotFoundErr } : undefined
  ) as NodeJS.ErrnoException;
  error.code = "ENOENT";
  throw error;
}

let cachedInvocation: AgyInvocation | null = null;

export async function defaultAgyFetcher(): Promise<{ stdout: string; stderr?: string }> {
  if (cachedInvocation) {
    try {
      return await defaultExecAgy(cachedInvocation);
    } catch (err) {
      if (!isAgyNotFoundError(err)) throw err;
      cachedInvocation = null;
    }
  }
  return runAgyUsage({
    onResolved: (inv) => {
      cachedInvocation = inv;
    },
  });
}

export class QuotaCollector {
  private readonly store: QuotaStore;
  private readonly fetcher: QuotaFetcher;
  private readonly getLastActivityMs: () => number;
  private readonly getLocalLogSyncMeta?: () => LocalLogSyncMeta;
  private readonly onSnapshotRecorded?: () => void;
  private readonly nowMs: () => number;
  private readonly activeIntervalMs: number;
  private readonly warmIntervalMs: number;
  private readonly idleIntervalMs: number;
  private readonly leaseMs: number;
  private readonly forceGuardMs: number;
  private readonly initialDelayMs: number;

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inFlight: Promise<CollectResult> | null = null;

  constructor(store: QuotaStore, options?: CollectorOptions) {
    this.store = store;
    this.fetcher = options?.fetcher ?? defaultAgyFetcher;
    this.getLastActivityMs = options?.getLastActivityMs ?? (() => 0);
    this.getLocalLogSyncMeta = options?.getLocalLogSyncMeta;
    this.onSnapshotRecorded = options?.onSnapshotRecorded;
    this.nowMs = options?.nowMs ?? (() => Date.now());
    this.activeIntervalMs = options?.activeIntervalMs ?? 60_000;
    this.warmIntervalMs = options?.warmIntervalMs ?? 60_000;
    this.idleIntervalMs = options?.idleIntervalMs ?? 60_000;
    this.leaseMs = options?.leaseMs ?? 75_000;
    this.forceGuardMs = options?.forceGuardMs ?? 10_000;
    this.initialDelayMs = options?.initialDelayMs ?? 2_000;
  }

  public computeAdaptiveIntervalMs(nowMs = this.nowMs()): number {
    const lastAct = this.getLastActivityMs();
    if (lastAct > 0) {
      const idleMs = nowMs - lastAct;
      if (idleMs <= 10 * 60_000) return this.activeIntervalMs;
      if (idleMs <= 30 * 60_000) return this.warmIntervalMs;
    }
    return this.idleIntervalMs;
  }

  public start(): void {
    if (this.running) return;
    this.running = true;
    this.scheduleNext(this.initialDelayMs);
  }

  public stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNext(delayMs: number): void {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    const bounded = Math.max(500, Math.min(30 * 60_000, delayMs));
    this.timer = setTimeout(() => {
      void this.tick();
    }, bounded);
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    if (!this.running) return;
    const res = await this.collectNow({ force: false });
    if (!this.running) return;
    if (!res.collected && res.waitMs) {
      this.scheduleNext(res.waitMs + 250);
    } else {
      const status = this.store.getCollectorStatus();
      const now = this.nowMs();
      const nextDelay =
        status.backoffUntilMs > now
          ? status.backoffUntilMs - now
          : this.computeAdaptiveIntervalMs(now);
      this.scheduleNext(nextDelay);
    }
  }

  public async collectNow(options?: { force?: boolean }): Promise<CollectResult> {
    if (this.inFlight) {
      return this.inFlight;
    }

    this.inFlight = this.doCollect(Boolean(options?.force)).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async doCollect(force: boolean): Promise<CollectResult> {
    const startMs = this.nowMs();
    const minIntervalMs = this.computeAdaptiveIntervalMs(startMs);
    const lease = this.store.tryAcquireLease(
      startMs,
      minIntervalMs,
      this.leaseMs,
      force,
      this.forceGuardMs
    );

    if (!lease.acquired) {
      return {
        collected: false,
        reason: lease.reason,
        waitMs: lease.waitMs,
      };
    }

    try {
      const { stdout } = await this.fetcher();
      const endMs = this.nowMs();
      const latencyMs = Math.max(0, endMs - startMs);
      const localLogMeta = this.getLocalLogSyncMeta
        ? this.getLocalLogSyncMeta()
        : { capturedAtMs: endMs, latestCallMs: this.getLastActivityMs() };
      const buckets = parseAgyUsageJson(stdout);
      const snapshotId = this.store.recordSnapshotAndRelease({
        capturedAtMs: endMs,
        quotaCapturedAtMs: endMs,
        localLogCapturedAtMs: localLogMeta.capturedAtMs,
        localLogLatestCallMs: localLogMeta.latestCallMs,
        latencyMs,
        status: "ok",
        errorCode: "",
        rawJson: stdout,
        buckets,
      });
      this.onSnapshotRecorded?.();
      return {
        collected: true,
        snapshotId,
        quotaCapturedAtMs: endMs,
        localLogCapturedAtMs: localLogMeta.capturedAtMs,
        status: "ok",
        buckets,
      };
    } catch (err) {
      const endMs = this.nowMs();
      const latencyMs = Math.max(0, endMs - startMs);
      const localLogMeta = this.getLocalLogSyncMeta
        ? this.getLocalLogSyncMeta()
        : { capturedAtMs: endMs, latestCallMs: this.getLastActivityMs() };
      const msg = err instanceof Error ? err.message : String(err);
      const isRateLimited = RATE_LIMIT_RE.test(msg);
      const status: SnapshotStatus = isRateLimited ? "rate_limited" : "error";
      const nextFailures = lease.consecutiveFailures + 1;
      const backoffMs = computeBackoffMs(nextFailures, isRateLimited);
      try {
        const snapshotId = this.store.recordSnapshotAndRelease({
          capturedAtMs: endMs,
          quotaCapturedAtMs: endMs,
          localLogCapturedAtMs: localLogMeta.capturedAtMs,
          localLogLatestCallMs: localLogMeta.latestCallMs,
          latencyMs,
          status,
          errorCode: msg.slice(0, 500),
          rawJson: "",
          buckets: [],
          backoffUntilMs: endMs + backoffMs,
        });
        return {
          collected: false,
          snapshotId,
          quotaCapturedAtMs: endMs,
          localLogCapturedAtMs: localLogMeta.capturedAtMs,
          status,
          error: msg,
          waitMs: backoffMs,
        };
      } catch (storeErr) {
        this.store.releaseLeaseOnly();
        return {
          collected: false,
          status: "error",
          error: storeErr instanceof Error ? storeErr.message : String(storeErr),
          waitMs: backoffMs,
        };
      }
    }
  }
}
