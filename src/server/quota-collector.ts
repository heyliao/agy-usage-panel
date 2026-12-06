import { execFile } from "node:child_process";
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

export async function defaultAgyFetcher(): Promise<{ stdout: string; stderr?: string }> {
  return execFileAsync("agy", ["usage", "--json"], {
    encoding: "utf-8",
    timeout: 20_000,
    maxBuffer: 2 * 1024 * 1024,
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
    this.leaseMs = options?.leaseMs ?? 30_000;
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
