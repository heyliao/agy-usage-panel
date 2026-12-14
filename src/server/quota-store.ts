import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type QuotaBucketGroup = "gemini" | "3p";
export type QuotaWindow = "weekly" | "5h";
export type SnapshotStatus = "ok" | "error" | "rate_limited";

export interface ParsedBucketInput {
  groupKey: QuotaBucketGroup;
  groupName: string;
  bucketId: string;
  window: QuotaWindow;
  remainingFraction: number;
  resetTimeMs: number;
  resetTimeIso: string;
  models: string[];
}

export interface BucketSnapshotRow {
  snapshotId: number;
  capturedAtMs: number;
  quotaCapturedAtMs?: number;
  localLogCapturedAtMs?: number;
  localLogLatestCallMs?: number;
  latencyMs: number;
  status: SnapshotStatus;
  groupKey: QuotaBucketGroup;
  groupName: string;
  bucketId: string;
  window: QuotaWindow;
  remainingFraction: number;
  resetTimeMs: number;
  resetTimeIso: string;
  models: string[];
  deviceHash: string;
  accountLabel: string;
  planLabel: string;
}

export interface RawSnapshotRow {
  id: number;
  capturedAtMs: number;
  quotaCapturedAtMs: number;
  localLogCapturedAtMs: number;
  localLogLatestCallMs: number;
  latencyMs: number;
  status: SnapshotStatus;
  errorCode: string;
  deviceHash: string;
  accountLabel: string;
  planLabel: string;
  rawJson: string;
}

export interface AuditProfile {
  accountLabel: string;
  planLabel: string;
  shrinkAlertPct: number;
  closureMinPct: number;
  settlementLagSec: number;
  updatedAtMs: number;
}

export interface ProfileEventRow {
  id: number;
  tsMs: number;
  prevAccount: string;
  nextAccount: string;
  prevPlan: string;
  nextPlan: string;
  note: string;
}

export interface CollectorStatus {
  ownerPid: number;
  leasedUntilMs: number;
  lastPollMs: number;
  lastSuccessMs: number;
  consecutiveFailures: number;
  backoffUntilMs: number;
  lastError: string;
  lastLatencyMs: number;
  totalSnapshots: number;
  okSnapshots: number;
  errorSnapshots: number;
  deviceHash: string;
}

export interface FastBucketPoint {
  capturedAtMs: number;
  remainingFraction: number;
  resetTimeMs: number;
}

export interface FastBucketRawSeries {
  bucketId: string;
  groupKey: QuotaBucketGroup;
  groupName: string;
  window: QuotaWindow;
  remainingFraction: number;
  resetTimeMs: number;
  resetTimeIso: string;
  capturedAtMs: number;
  points: FastBucketPoint[];
}

export interface FastPaceInputs {
  latestCapturedAtMs: number | null;
  officialQuotaCapturedAtMs: number | null;
  lastLatencyMs: number;
  lastError: string;
  consecutiveFailures: number;
  buckets: FastBucketRawSeries[];
}

export type LeaseAcquireResult =
  | { acquired: true; consecutiveFailures: number }
  | { acquired: false; reason: "leased" | "interval" | "backoff"; waitMs: number };

export function sanitizeText(input: string): string {
  if (!input) return "";
  return input
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]")
    .replace(/\b(?:sk|AIza|ya29|ghp|gho|xoxb|xoxp|antigravity_)[A-Za-z0-9._-]{10,}/g, "[REDACTED_TOKEN]")
    .replace(/("(?:email|token|access_token|refresh_token|api_key|authorization|cookie)"\s*:\s*)"[^"]*"/gi, '$1"[REDACTED]"');
}

export function computeDeviceHash(antigravityHome?: string): string {
  const homeDir = antigravityHome ?? path.join(os.homedir(), ".gemini", "antigravity");
  let installId = "";
  try {
    const idPath = path.join(homeDir, "installation_id");
    if (fs.existsSync(idPath)) {
      installId = fs.readFileSync(idPath, "utf-8").trim();
    }
  } catch {
    // ignore
  }
  const raw = `${os.hostname()}|${process.platform}|${installId}`;
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 12);
}

export class QuotaStore {
  public readonly dbPath: string;
  public readonly deviceHash: string;
  private readonly db: DatabaseSync;

  constructor(dataDir: string, options?: { antigravityHome?: string; deviceHash?: string }) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.dbPath = path.join(dataDir, "quota_audit.db");
    this.deviceHash = options?.deviceHash ?? computeDeviceHash(options?.antigravityHome);
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS raw_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        captured_at_ms INTEGER NOT NULL,
        quota_captured_at_ms INTEGER NOT NULL DEFAULT 0,
        local_log_captured_at_ms INTEGER NOT NULL DEFAULT 0,
        local_log_latest_call_ms INTEGER NOT NULL DEFAULT 0,
        latency_ms INTEGER NOT NULL,
        status TEXT NOT NULL,
        error_code TEXT NOT NULL DEFAULT '',
        device_hash TEXT NOT NULL,
        account_label TEXT NOT NULL DEFAULT 'default',
        plan_label TEXT NOT NULL DEFAULT 'default',
        raw_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_raw_snapshots_time
        ON raw_snapshots(captured_at_ms);

      CREATE TABLE IF NOT EXISTS quota_buckets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        snapshot_id INTEGER NOT NULL REFERENCES raw_snapshots(id) ON DELETE CASCADE,
        captured_at_ms INTEGER NOT NULL,
        group_key TEXT NOT NULL,
        group_name TEXT NOT NULL,
        bucket_id TEXT NOT NULL,
        window TEXT NOT NULL,
        remaining_fraction REAL NOT NULL,
        reset_time_ms INTEGER NOT NULL,
        reset_time_iso TEXT NOT NULL,
        models_json TEXT NOT NULL DEFAULT '[]'
      );

      CREATE INDEX IF NOT EXISTS idx_quota_buckets_bucket_time
        ON quota_buckets(bucket_id, captured_at_ms);

      CREATE INDEX IF NOT EXISTS idx_quota_buckets_snapshot
        ON quota_buckets(snapshot_id);

      CREATE INDEX IF NOT EXISTS idx_quota_buckets_bucket_time_cov
        ON quota_buckets(bucket_id, captured_at_ms, remaining_fraction, reset_time_ms);

      CREATE INDEX IF NOT EXISTS idx_raw_snapshots_status_time
        ON raw_snapshots(status, captured_at_ms DESC, id DESC);

      CREATE TABLE IF NOT EXISTS collector_lease (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        owner_pid INTEGER NOT NULL DEFAULT 0,
        leased_until_ms INTEGER NOT NULL DEFAULT 0,
        last_poll_ms INTEGER NOT NULL DEFAULT 0,
        last_success_ms INTEGER NOT NULL DEFAULT 0,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        backoff_until_ms INTEGER NOT NULL DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT '',
        last_latency_ms INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS audit_profiles (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        account_label TEXT NOT NULL DEFAULT 'default',
        plan_label TEXT NOT NULL DEFAULT 'default',
        shrink_alert_pct REAL NOT NULL DEFAULT 12,
        closure_min_pct REAL NOT NULL DEFAULT 85,
        settlement_lag_sec REAL NOT NULL DEFAULT 5,
        updated_at_ms INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS profile_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts_ms INTEGER NOT NULL,
        prev_account TEXT NOT NULL,
        next_account TEXT NOT NULL,
        prev_plan TEXT NOT NULL,
        next_plan TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT ''
      );

      INSERT OR IGNORE INTO collector_lease (id) VALUES (1);
      INSERT OR IGNORE INTO audit_profiles (id, updated_at_ms) VALUES (1, ${Date.now()});
    `);
    this.ensureSnapshotTimestampColumns();
  }

  private ensureSnapshotTimestampColumns(): void {
    const cols = this.db.prepare("PRAGMA table_info(raw_snapshots)").all() as Array<{ name: string }>;
    const existing = new Set(cols.map((c) => c.name));
    let addedQuotaTs = false;
    if (!existing.has("quota_captured_at_ms")) {
      this.db.exec("ALTER TABLE raw_snapshots ADD COLUMN quota_captured_at_ms INTEGER NOT NULL DEFAULT 0");
      addedQuotaTs = true;
    }
    if (!existing.has("local_log_captured_at_ms")) {
      this.db.exec("ALTER TABLE raw_snapshots ADD COLUMN local_log_captured_at_ms INTEGER NOT NULL DEFAULT 0");
    }
    if (!existing.has("local_log_latest_call_ms")) {
      this.db.exec("ALTER TABLE raw_snapshots ADD COLUMN local_log_latest_call_ms INTEGER NOT NULL DEFAULT 0");
    }
    if (addedQuotaTs) {
      this.db.exec("UPDATE raw_snapshots SET quota_captured_at_ms = captured_at_ms WHERE quota_captured_at_ms = 0");
    }
  }

  public close(): void {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  public tryAcquireLease(
    nowMs: number,
    minIntervalMs: number,
    leaseMs: number,
    force = false,
    forceGuardMs = 10_000
  ): LeaseAcquireResult {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(
          `SELECT owner_pid, leased_until_ms, last_poll_ms, consecutive_failures, backoff_until_ms
           FROM collector_lease WHERE id = 1`
        )
        .get() as {
        owner_pid: number;
        leased_until_ms: number;
        last_poll_ms: number;
        consecutive_failures: number;
        backoff_until_ms: number;
      };

      if (row.leased_until_ms > nowMs && row.owner_pid !== process.pid) {
        this.db.exec("COMMIT");
        return {
          acquired: false,
          reason: "leased",
          waitMs: Math.max(100, row.leased_until_ms - nowMs),
        };
      }

      if (!force && row.backoff_until_ms > nowMs) {
        this.db.exec("COMMIT");
        return {
          acquired: false,
          reason: "backoff",
          waitMs: Math.max(100, row.backoff_until_ms - nowMs),
        };
      }

      const guardMs = force ? forceGuardMs : minIntervalMs;
      if (row.last_poll_ms > 0 && nowMs - row.last_poll_ms < guardMs) {
        this.db.exec("COMMIT");
        return {
          acquired: false,
          reason: "interval",
          waitMs: Math.max(100, guardMs - (nowMs - row.last_poll_ms)),
        };
      }

      this.db
        .prepare(
          `UPDATE collector_lease
           SET owner_pid = ?, leased_until_ms = ?
           WHERE id = 1`
        )
        .run(process.pid, nowMs + leaseMs);

      this.db.exec("COMMIT");
      return {
        acquired: true,
        consecutiveFailures: row.consecutive_failures,
      };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }
  }

  public recordSnapshotAndRelease(params: {
    capturedAtMs: number;
    quotaCapturedAtMs?: number;
    localLogCapturedAtMs?: number;
    localLogLatestCallMs?: number;
    latencyMs: number;
    status: SnapshotStatus;
    errorCode: string;
    rawJson: string;
    buckets: ParsedBucketInput[];
    backoffUntilMs?: number;
    accountLabelOverride?: string;
    planLabelOverride?: string;
    deviceHashOverride?: string;
  }): number {
    const cleanRaw = sanitizeText(params.rawJson);
    const cleanErr = sanitizeText(params.errorCode);
    const devHash = params.deviceHashOverride ?? this.deviceHash;
    const quotaTs = Math.round(params.quotaCapturedAtMs ?? params.capturedAtMs);
    const localLogTs = Math.round(params.localLogCapturedAtMs ?? 0);
    const latestCallTs = Math.round(params.localLogLatestCallMs ?? 0);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const profile = this.db
        .prepare("SELECT account_label, plan_label FROM audit_profiles WHERE id = 1")
        .get() as { account_label: string; plan_label: string };

      const accountLabel = params.accountLabelOverride ?? profile.account_label;
      const planLabel = params.planLabelOverride ?? profile.plan_label;

      const insertRaw = this.db
        .prepare(
          `INSERT INTO raw_snapshots (
            captured_at_ms, quota_captured_at_ms, local_log_captured_at_ms, local_log_latest_call_ms,
            latency_ms, status, error_code, device_hash, account_label, plan_label, raw_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          quotaTs,
          quotaTs,
          localLogTs,
          latestCallTs,
          Math.max(0, Math.round(params.latencyMs)),
          params.status,
          cleanErr,
          devHash,
          accountLabel,
          planLabel,
          cleanRaw
        );

      const snapshotId = Number(insertRaw.lastInsertRowid);

      const insertBucket = this.db.prepare(
        `INSERT INTO quota_buckets (
          snapshot_id, captured_at_ms, group_key, group_name, bucket_id, window,
          remaining_fraction, reset_time_ms, reset_time_iso, models_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );

      for (const b of params.buckets) {
        insertBucket.run(
          snapshotId,
          Math.round(params.capturedAtMs),
          b.groupKey,
          b.groupName,
          b.bucketId,
          b.window,
          b.remainingFraction,
          Math.round(b.resetTimeMs),
          b.resetTimeIso,
          JSON.stringify(b.models)
        );
      }

      if (params.status === "ok") {
        this.db
          .prepare(
            `UPDATE collector_lease
             SET leased_until_ms = 0,
                 last_poll_ms = ?,
                 last_success_ms = ?,
                 consecutive_failures = 0,
                 backoff_until_ms = 0,
                 last_error = '',
                 last_latency_ms = ?
             WHERE id = 1`
          )
          .run(
            Math.round(params.capturedAtMs),
            Math.round(params.capturedAtMs),
            Math.max(0, Math.round(params.latencyMs))
          );
      } else {
        this.db
          .prepare(
            `UPDATE collector_lease
             SET leased_until_ms = 0,
                 last_poll_ms = ?,
                 consecutive_failures = consecutive_failures + 1,
                 backoff_until_ms = ?,
                 last_error = ?,
                 last_latency_ms = ?
             WHERE id = 1`
          )
          .run(
            Math.round(params.capturedAtMs),
            Math.round(params.backoffUntilMs ?? params.capturedAtMs + 30_000),
            cleanErr,
            Math.max(0, Math.round(params.latencyMs))
          );
      }

      this.db.exec("COMMIT");
      return snapshotId;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }
  }

  public releaseLeaseOnly(): void {
    try {
      this.db
        .prepare("UPDATE collector_lease SET leased_until_ms = 0 WHERE id = 1 AND owner_pid = ?")
        .run(process.pid);
    } catch {
      // ignore
    }
  }

  public queryLatestBuckets(): BucketSnapshotRow[] {
    const latest = this.db
      .prepare(
        `SELECT id FROM raw_snapshots WHERE status = 'ok' ORDER BY captured_at_ms DESC, id DESC LIMIT 1`
      )
      .get() as { id: number } | undefined;
    if (!latest) return [];

    const rows = this.db
      .prepare(
        `SELECT
           b.snapshot_id, b.captured_at_ms,
           r.quota_captured_at_ms, r.local_log_captured_at_ms, r.local_log_latest_call_ms,
           r.latency_ms, r.status,
           b.group_key, b.group_name, b.bucket_id, b.window,
           b.remaining_fraction, b.reset_time_ms, b.reset_time_iso, b.models_json,
           r.device_hash, r.account_label, r.plan_label
         FROM quota_buckets b
         JOIN raw_snapshots r ON r.id = b.snapshot_id
         WHERE b.snapshot_id = ?
         ORDER BY b.id ASC`
      )
      .all(latest.id) as Array<{
      snapshot_id: number;
      captured_at_ms: number;
      quota_captured_at_ms: number;
      local_log_captured_at_ms: number;
      local_log_latest_call_ms: number;
      latency_ms: number;
      status: SnapshotStatus;
      group_key: QuotaBucketGroup;
      group_name: string;
      bucket_id: string;
      window: QuotaWindow;
      remaining_fraction: number;
      reset_time_ms: number;
      reset_time_iso: string;
      models_json: string;
      device_hash: string;
      account_label: string;
      plan_label: string;
    }>;

    return rows.map((r) => {
      let models: string[] = [];
      try {
        const parsed = JSON.parse(r.models_json);
        if (Array.isArray(parsed)) models = parsed.map(String);
      } catch {
        // ignore
      }
      return {
        snapshotId: r.snapshot_id,
        capturedAtMs: r.captured_at_ms,
        quotaCapturedAtMs: r.quota_captured_at_ms || r.captured_at_ms,
        localLogCapturedAtMs: r.local_log_captured_at_ms,
        localLogLatestCallMs: r.local_log_latest_call_ms,
        latencyMs: r.latency_ms,
        status: r.status,
        groupKey: r.group_key,
        groupName: r.group_name,
        bucketId: r.bucket_id,
        window: r.window,
        remainingFraction: r.remaining_fraction,
        resetTimeMs: r.reset_time_ms,
        resetTimeIso: r.reset_time_iso,
        models,
        deviceHash: r.device_hash,
        accountLabel: r.account_label,
        planLabel: r.plan_label,
      };
    });
  }

  public queryBucketSnapshots(options?: {
    startMs?: number;
    endMs?: number;
    limit?: number;
  }): BucketSnapshotRow[] {
    const startMs = options?.startMs ?? 0;
    const endMs = options?.endMs ?? Number.MAX_SAFE_INTEGER;
    const limit = options?.limit ?? 50_000;

    const rows = this.db
      .prepare(
        `SELECT
           b.snapshot_id, b.captured_at_ms,
           r.quota_captured_at_ms, r.local_log_captured_at_ms, r.local_log_latest_call_ms,
           r.latency_ms, r.status,
           b.group_key, b.group_name, b.bucket_id, b.window,
           b.remaining_fraction, b.reset_time_ms, b.reset_time_iso, b.models_json,
           r.device_hash, r.account_label, r.plan_label
         FROM quota_buckets b
         JOIN raw_snapshots r ON r.id = b.snapshot_id
         WHERE b.captured_at_ms >= ? AND b.captured_at_ms <= ?
         ORDER BY b.captured_at_ms DESC, b.id DESC
         LIMIT ?`
      )
      .all(startMs, endMs, limit) as Array<{
      snapshot_id: number;
      captured_at_ms: number;
      quota_captured_at_ms: number;
      local_log_captured_at_ms: number;
      local_log_latest_call_ms: number;
      latency_ms: number;
      status: SnapshotStatus;
      group_key: QuotaBucketGroup;
      group_name: string;
      bucket_id: string;
      window: QuotaWindow;
      remaining_fraction: number;
      reset_time_ms: number;
      reset_time_iso: string;
      models_json: string;
      device_hash: string;
      account_label: string;
      plan_label: string;
    }>;

    rows.reverse();

    return rows.map((r) => {
      let models: string[] = [];
      try {
        const parsed = JSON.parse(r.models_json);
        if (Array.isArray(parsed)) models = parsed.map(String);
      } catch {
        // ignore
      }
      return {
        snapshotId: r.snapshot_id,
        capturedAtMs: r.captured_at_ms,
        quotaCapturedAtMs: r.quota_captured_at_ms || r.captured_at_ms,
        localLogCapturedAtMs: r.local_log_captured_at_ms,
        localLogLatestCallMs: r.local_log_latest_call_ms,
        latencyMs: r.latency_ms,
        status: r.status,
        groupKey: r.group_key,
        groupName: r.group_name,
        bucketId: r.bucket_id,
        window: r.window,
        remainingFraction: r.remaining_fraction,
        resetTimeMs: r.reset_time_ms,
        resetTimeIso: r.reset_time_iso,
        models,
        deviceHash: r.device_hash,
        accountLabel: r.account_label,
        planLabel: r.plan_label,
      };
    });
  }

  public queryRawSnapshots(options?: {
    startMs?: number;
    endMs?: number;
    limit?: number;
  }): RawSnapshotRow[] {
    const startMs = options?.startMs ?? 0;
    const endMs = options?.endMs ?? Number.MAX_SAFE_INTEGER;
    const limit = options?.limit ?? 500;
    const rows = this.db
      .prepare(
        `SELECT id, captured_at_ms, quota_captured_at_ms, local_log_captured_at_ms, local_log_latest_call_ms,
                latency_ms, status, error_code, device_hash, account_label, plan_label, raw_json
         FROM raw_snapshots
         WHERE captured_at_ms >= ? AND captured_at_ms <= ?
         ORDER BY captured_at_ms DESC, id DESC
         LIMIT ?`
      )
      .all(startMs, endMs, limit) as Array<{
      id: number;
      captured_at_ms: number;
      quota_captured_at_ms: number;
      local_log_captured_at_ms: number;
      local_log_latest_call_ms: number;
      latency_ms: number;
      status: SnapshotStatus;
      error_code: string;
      device_hash: string;
      account_label: string;
      plan_label: string;
      raw_json: string;
    }>;

    return rows.map((r) => ({
      id: r.id,
      capturedAtMs: r.captured_at_ms,
      quotaCapturedAtMs: r.quota_captured_at_ms || r.captured_at_ms,
      localLogCapturedAtMs: r.local_log_captured_at_ms,
      localLogLatestCallMs: r.local_log_latest_call_ms,
      latencyMs: r.latency_ms,
      status: r.status,
      errorCode: r.error_code,
      deviceHash: r.device_hash,
      accountLabel: r.account_label,
      planLabel: r.plan_label,
      rawJson: r.raw_json,
    }));
  }

  public getProfile(): AuditProfile {
    const row = this.db
      .prepare(
        `SELECT account_label, plan_label, shrink_alert_pct, closure_min_pct, settlement_lag_sec, updated_at_ms
         FROM audit_profiles WHERE id = 1`
      )
      .get() as {
      account_label: string;
      plan_label: string;
      shrink_alert_pct: number;
      closure_min_pct: number;
      settlement_lag_sec: number;
      updated_at_ms: number;
    };
    return {
      accountLabel: row.account_label,
      planLabel: row.plan_label,
      shrinkAlertPct: row.shrink_alert_pct,
      closureMinPct: row.closure_min_pct,
      settlementLagSec: row.settlement_lag_sec,
      updatedAtMs: row.updated_at_ms,
    };
  }

  public updateProfile(
    patch: Partial<{
      accountLabel: string;
      planLabel: string;
      shrinkAlertPct: number;
      closureMinPct: number;
      settlementLagSec: number;
      note: string;
    }>,
    nowMs = Date.now()
  ): AuditProfile {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const curr = this.getProfile();
      const nextAccount = sanitizeText((patch.accountLabel ?? curr.accountLabel).trim() || "default").slice(0, 64);
      const nextPlan = sanitizeText((patch.planLabel ?? curr.planLabel).trim() || "default").slice(0, 64);
      const shrinkAlertPct = clampNum(patch.shrinkAlertPct ?? curr.shrinkAlertPct, 2, 60);
      const closureMinPct = clampNum(patch.closureMinPct ?? curr.closureMinPct, 50, 99);
      const settlementLagSec = clampNum(patch.settlementLagSec ?? curr.settlementLagSec, 0, 120);

      if (nextAccount !== curr.accountLabel || nextPlan !== curr.planLabel) {
        this.db
          .prepare(
            `INSERT INTO profile_events (ts_ms, prev_account, next_account, prev_plan, next_plan, note)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run(
            Math.round(nowMs),
            curr.accountLabel,
            nextAccount,
            curr.planLabel,
            nextPlan,
            sanitizeText((patch.note ?? "").trim()).slice(0, 200)
          );
      }

      this.db
        .prepare(
          `UPDATE audit_profiles
           SET account_label = ?, plan_label = ?, shrink_alert_pct = ?, closure_min_pct = ?, settlement_lag_sec = ?, updated_at_ms = ?
           WHERE id = 1`
        )
        .run(nextAccount, nextPlan, shrinkAlertPct, closureMinPct, settlementLagSec, Math.round(nowMs));

      this.db.exec("COMMIT");
      return this.getProfile();
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }
  }

  public listProfileEvents(startMs = 0, endMs = Number.MAX_SAFE_INTEGER): ProfileEventRow[] {
    const rows = this.db
      .prepare(
        `SELECT id, ts_ms, prev_account, next_account, prev_plan, next_plan, note
         FROM profile_events
         WHERE ts_ms >= ? AND ts_ms <= ?
         ORDER BY ts_ms ASC, id ASC`
      )
      .all(startMs, endMs) as Array<{
      id: number;
      ts_ms: number;
      prev_account: string;
      next_account: string;
      prev_plan: string;
      next_plan: string;
      note: string;
    }>;

    return rows.map((r) => ({
      id: r.id,
      tsMs: r.ts_ms,
      prevAccount: r.prev_account,
      nextAccount: r.next_account,
      prevPlan: r.prev_plan,
      nextPlan: r.next_plan,
      note: r.note,
    }));
  }

  public getCollectorStatus(): CollectorStatus {
    const lease = this.db
      .prepare(
        `SELECT owner_pid, leased_until_ms, last_poll_ms, last_success_ms,
                consecutive_failures, backoff_until_ms, last_error, last_latency_ms
         FROM collector_lease WHERE id = 1`
      )
      .get() as {
      owner_pid: number;
      leased_until_ms: number;
      last_poll_ms: number;
      last_success_ms: number;
      consecutive_failures: number;
      backoff_until_ms: number;
      last_error: string;
      last_latency_ms: number;
    };

    const counts = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok_cnt,
           SUM(CASE WHEN status != 'ok' THEN 1 ELSE 0 END) AS err_cnt
         FROM raw_snapshots`
      )
      .get() as {
      total: number;
      ok_cnt: number | null;
      err_cnt: number | null;
    };

    return {
      ownerPid: lease.owner_pid,
      leasedUntilMs: lease.leased_until_ms,
      lastPollMs: lease.last_poll_ms,
      lastSuccessMs: lease.last_success_ms,
      consecutiveFailures: lease.consecutive_failures,
      backoffUntilMs: lease.backoff_until_ms,
      lastError: lease.last_error,
      lastLatencyMs: lease.last_latency_ms,
      totalSnapshots: counts.total ?? 0,
      okSnapshots: counts.ok_cnt ?? 0,
      errorSnapshots: counts.err_cnt ?? 0,
      deviceHash: this.deviceHash,
    };
  }

  public queryFastPaceInputs(nowMs = Date.now()): FastPaceInputs {
    const lease = this.db
      .prepare(
        `SELECT consecutive_failures, last_error, last_latency_ms
         FROM collector_lease WHERE id = 1`
      )
      .get() as
      | { consecutive_failures: number; last_error: string; last_latency_ms: number }
      | undefined;

    const latest = this.db
      .prepare(
        `SELECT id, captured_at_ms, quota_captured_at_ms
         FROM raw_snapshots
         WHERE status = 'ok'
         ORDER BY captured_at_ms DESC, id DESC
         LIMIT 1`
      )
      .get() as
      | { id: number; captured_at_ms: number; quota_captured_at_ms: number }
      | undefined;

    if (!latest) {
      return {
        latestCapturedAtMs: null,
        officialQuotaCapturedAtMs: null,
        lastLatencyMs: lease?.last_latency_ms ?? 0,
        lastError: lease?.last_error ?? "",
        consecutiveFailures: lease?.consecutive_failures ?? 0,
        buckets: [],
      };
    }

    const latestRows = this.db
      .prepare(
        `SELECT bucket_id, group_key, group_name, window,
                remaining_fraction, reset_time_ms, reset_time_iso, captured_at_ms
         FROM quota_buckets
         WHERE snapshot_id = ?
         ORDER BY id ASC`
      )
      .all(latest.id) as Array<{
      bucket_id: string;
      group_key: QuotaBucketGroup;
      group_name: string;
      window: QuotaWindow;
      remaining_fraction: number;
      reset_time_ms: number;
      reset_time_iso: string;
      captured_at_ms: number;
    }>;

    const anchorMs = Math.max(latest.captured_at_ms, nowMs);
    const pointStmt = this.db.prepare(
      `SELECT captured_at_ms, remaining_fraction, reset_time_ms
       FROM quota_buckets
       WHERE bucket_id = ? AND captured_at_ms >= ?
       ORDER BY captured_at_ms ASC`
    );

    const buckets: FastBucketRawSeries[] = latestRows.map((r) => {
      const lookbackMs =
        r.window === "weekly" ? 26 * 3_600_000 : 6 * 3_600_000;
      const startMs = Math.max(0, anchorMs - lookbackMs);
      const rawPoints = pointStmt.all(r.bucket_id, startMs) as Array<{
        captured_at_ms: number;
        remaining_fraction: number;
        reset_time_ms: number;
      }>;
      const points: FastBucketPoint[] = rawPoints.map((p) => ({
        capturedAtMs: p.captured_at_ms,
        remainingFraction: p.remaining_fraction,
        resetTimeMs: p.reset_time_ms,
      }));
      return {
        bucketId: r.bucket_id,
        groupKey: r.group_key,
        groupName: r.group_name,
        window: r.window,
        remainingFraction: r.remaining_fraction,
        resetTimeMs: r.reset_time_ms,
        resetTimeIso: r.reset_time_iso,
        capturedAtMs: r.captured_at_ms,
        points,
      };
    });

    return {
      latestCapturedAtMs: latest.captured_at_ms,
      officialQuotaCapturedAtMs: latest.quota_captured_at_ms || latest.captured_at_ms,
      lastLatencyMs: lease?.last_latency_ms ?? 0,
      lastError: lease?.last_error ?? "",
      consecutiveFailures: lease?.consecutive_failures ?? 0,
      buckets,
    };
  }
}

function clampNum(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.min(max, Math.max(min, v));
}
