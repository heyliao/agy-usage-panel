import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parsePb, pbBytes, pbString, pbTimestamp, pbVarint } from "./proto.js";
import {
  classifyQuotaGroup,
  matchModelPrice,
  normalizeModelFamily,
  type ModelPrice,
  type PricingMap,
  type QuotaGroupKey,
} from "./pricing.js";

export type TimeRange = "today" | "7d" | "30d" | "all";

export type MissReason =
  | "normal_hit"
  | "model_switch_miss"
  | "idle_ttl_miss"
  | "short_gap_full_miss"
  | "short_gap_partial_drop"
  | "cold_start"
  | "model_switch_hit"
  | "compaction";

export interface RawCallRecord {
  cid: string;
  gidx: number;
  model: string;
  uncached: number;
  cached: number;
  totalIn: number;
  output: number;
  thinking: number;
  ts: number; // unix seconds
  doneTs: number; // unix seconds
  gapSec: number | null;
  ttftSec: number | null;
  reason: MissReason;
  switched: boolean;
  prevModel: string;
  dedupKey: string;
  isSubagent: boolean;
  visibleOutput: number;
}

export interface CompactEvent {
  stepIdx: number;
  startTs: number;
  ts: number;
  model: string;
  inputUncached: number;
  output: number;
  durSec: number;
}

export interface AuditLedgerCall {
  cid: string;
  gidx: number;
  model: string;
  modelFamily: string;
  quotaGroup: QuotaGroupKey;
  sourceType: "generation" | "compaction";
  uncached: number;
  cached: number;
  totalIn: number;
  output: number;
  visibleOutput: number;
  thinking: number;
  ts: number;
  doneTs: number;
  dedupKey: string;
  isSubagent: boolean;
}

interface ParsedDbEntry {
  cid: string;
  dbMtimeMs: number;
  dbSize: number;
  walMtimeMs: number;
  walSize: number;
  calls: RawCallRecord[];
  compacts: CompactEvent[];
  firstTs: number;
  lastTs: number;
}

const PARSE_CACHE_SCHEMA_VER = 2;
const ROLLUP_CACHE_SCHEMA_VER = 2;

// [dateStr, model, calls, uncached, cached, output, thinking, visibleOutput]
export type RollupTuple = [string, string, number, number, number, number, number, number];

interface RollupDbEntry {
  cid: string;
  dbMtimeMs: number;
  dbSize: number;
  walMtimeMs: number;
  walSize: number;
  firstTs: number;
  lastTs: number;
  isSubagent: boolean;
  callsCount: number;
  dedupDropped: number;
  tuples: RollupTuple[];
}

export interface FastTokenSummary {
  meta: {
    range: TimeRange;
    includeSubagents: boolean;
    generatedAt: string;
    localLogCapturedAtMs: number;
    timezone: string;
    rollupVersion: number;
  };
  kpi: {
    conversationCount: number;
    totalCalls: number;
    totalInput: number;
    cacheRead: number;
    uncachedInput: number;
    hitRate: number;
    totalOutput: number;
    visibleOutput: number;
    totalThinking: number;
    totalTokens: number;
    avgDailyTokens: number;
    activeDays: number;
    deduplicatedRows: number;
  };
  dailySeries: Array<{
    date: string;
    calls: number;
    cacheRead: number;
    uncachedInput: number;
    totalInput: number;
    output: number;
    thinking: number;
    totalTokens: number;
    hitRate: number;
  }>;
  models: Array<{
    model: string;
    quotaGroup: QuotaGroupKey;
    calls: number;
    totalInput: number;
    cacheRead: number;
    uncachedInput: number;
    output: number;
    thinking: number;
    totalTokens: number;
    hitRate: number;
  }>;
  groupTokens24h: { gemini: number; "3p": number };
  groupTokensCycle7d: { gemini: number; "3p": number };
}

const MISS_REASON_LIST: MissReason[] = [
  "normal_hit",
  "model_switch_miss",
  "idle_ttl_miss",
  "short_gap_full_miss",
  "short_gap_partial_drop",
  "cold_start",
  "model_switch_hit",
  "compaction",
];
const MISS_REASON_IDX = new Map<MissReason, number>(MISS_REASON_LIST.map((r, i) => [r, i]));

interface CompactDbPayload {
  m: string[];
  c: Array<
    [
      number, // gidx
      number, // model idx
      number, // uncached
      number, // cached
      number, // output
      number, // thinking
      number, // ts
      number, // doneTs
      number | null, // gapSec
      number | null, // ttftSec
      number, // reasonIdx
      number, // switched (0/1)
      number, // prevModel idx
      string, // dedupKey
    ]
  >;
  cp: Array<
    [
      number, // stepIdx
      number, // startTs
      number, // ts
      number, // model idx
      number, // inputUncached
      number, // output
      number, // durSec
    ]
  >;
  f: number;
  l: number;
}

function encodeEntryCompact(e: ParsedDbEntry): string {
  const strMap = new Map<string, number>([["", 0]]);
  const m: string[] = [""];
  const intern = (s: string): number => {
    const hit = strMap.get(s);
    if (hit !== undefined) return hit;
    const idx = m.length;
    m.push(s);
    strMap.set(s, idx);
    return idx;
  };
  const c: CompactDbPayload["c"] = e.calls.map((x) => [
    x.gidx,
    intern(x.model),
    x.uncached,
    x.cached,
    x.output,
    x.thinking,
    Math.round(x.ts * 1000) / 1000,
    Math.round(x.doneTs * 1000) / 1000,
    x.gapSec === null ? null : Math.round(x.gapSec * 100) / 100,
    x.ttftSec,
    MISS_REASON_IDX.get(x.reason) ?? 0,
    x.switched ? 1 : 0,
    intern(x.prevModel),
    x.dedupKey,
  ]);
  const cp: CompactDbPayload["cp"] = e.compacts.map((x) => [
    x.stepIdx,
    Math.round(x.startTs * 1000) / 1000,
    Math.round(x.ts * 1000) / 1000,
    intern(x.model),
    x.inputUncached,
    x.output,
    x.durSec,
  ]);
  return JSON.stringify({ m, c, cp, f: e.firstTs, l: e.lastTs } satisfies CompactDbPayload);
}

function decodeEntryCompact(
  cid: string,
  dbInfo: { mtimeMs: number; size: number },
  walInfo: { mtimeMs: number; size: number },
  isSubagent: boolean,
  rawJson: string
): ParsedDbEntry {
  const p = JSON.parse(rawJson) as CompactDbPayload;
  const calls: RawCallRecord[] = p.c.map((t) => {
    const uncached = t[2];
    const cached = t[3];
    const output = t[4];
    const thinking = t[5];
    return {
      cid,
      gidx: t[0],
      model: p.m[t[1]] || "unknown",
      uncached,
      cached,
      totalIn: uncached + cached,
      output,
      visibleOutput: Math.max(0, output - thinking),
      thinking,
      ts: t[6],
      doneTs: t[7],
      gapSec: t[8],
      ttftSec: t[9],
      reason: MISS_REASON_LIST[t[10]] ?? "normal_hit",
      switched: t[11] === 1,
      prevModel: p.m[t[12]] ?? "",
      dedupKey: t[13],
      isSubagent,
    };
  });
  const compacts: CompactEvent[] = p.cp.map((t) => ({
    stepIdx: t[0],
    startTs: t[1],
    ts: t[2],
    model: p.m[t[3]] || "unknown",
    inputUncached: t[4],
    output: t[5],
    durSec: t[6],
  }));
  return {
    cid,
    dbMtimeMs: dbInfo.mtimeMs,
    dbSize: dbInfo.size,
    walMtimeMs: walInfo.mtimeMs,
    walSize: walInfo.size,
    calls,
    compacts,
    firstTs: p.f,
    lastTs: p.l,
  };
}

interface ConvSummaryMeta {
  title: string;
  workspace: string;
  isSubagent: boolean;
}

const ANTIGRAVITY_HOME = path.join(os.homedir(), ".gemini", "antigravity");
const CONVERSATIONS_DIR = path.join(ANTIGRAVITY_HOME, "conversations");
const SUMMARIES_DB_PATH = path.join(ANTIGRAVITY_HOME, "conversation_summaries.db");

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function toLocalDateStr(tsSec: number): string {
  if (tsSec <= 0) return "unknown";
  const d = new Date(tsSec * 1000);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function getLocalMidnightSec(nowSec: number): number {
  const d = new Date(nowSec * 1000);
  return Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 1000);
}

function getLocalTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "Local";
  } catch {
    return "Local";
  }
}

function getRangeCutoffSec(range: TimeRange, nowSec: number): number {
  if (range === "all") return 0;
  const todayMidnight = getLocalMidnightSec(nowSec);
  if (range === "today") return todayMidnight;
  if (range === "7d") return todayMidnight - 6 * 86400;
  return todayMidnight - 29 * 86400;
}

function safeStatInfo(filePath: string): { mtimeMs: number; size: number } {
  try {
    const st = fs.statSync(filePath);
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return { mtimeMs: 0, size: 0 };
  }
}

function safeWalInfo(dbPath: string): { mtimeMs: number; size: number } {
  const info = safeStatInfo(`${dbPath}-wal`);
  // Ignore 0-byte -wal files created by SQLite read-only opens so they never bust cache
  if (info.size <= 0) return { mtimeMs: 0, size: 0 };
  return info;
}

function openSqliteReadOnly(dbPath: string, walSize: number): DatabaseSync {
  if (walSize <= 0) {
    try {
      return new DatabaseSync(`${pathToFileURL(dbPath).href}?immutable=1`, { readOnly: true });
    } catch {
      // Fall back to standard read-only mode if URI open fails
    }
  }
  return new DatabaseSync(dbPath, { readOnly: true });
}

export class AntigravityAnalyzer {
  private readonly dbCache = new Map<string, ParsedDbEntry>();
  private readonly antigravityHome: string;
  private readonly conversationsDir: string;
  private readonly summariesDbPath: string;
  private cacheDb: DatabaseSync | null = null;
  private diskBulkLoaded = false;
  private diskBulkMap: Map<
    string,
    {
      schemaVer: number;
      dbMtimeMs: number;
      dbSize: number;
      walMtimeMs: number;
      walSize: number;
      payloadJson: string;
    }
  > | null = null;
  private summariesCache: {
    dbMtimeMs: number;
    dbSize: number;
    walMtimeMs: number;
    walSize: number;
    map: Map<string, ConvSummaryMeta>;
  } | null = null;
  private rollupLoaded = false;
  private rollupVersion = 0;
  private rollupMap = new Map<string, RollupDbEntry>();
  private dedupOwners = new Map<string, { cid: string; firstTs: number }>();
  private knownDirMtimeMs = -1;
  private knownDbFiles = new Set<string>();
  private lastFullSweepMs = 0;
  private lastSyncCheckMs = 0;
  private groupTokens24hCache: {
    rollupVersion: number;
    minuteBucket: number;
    includeSubagents: boolean;
    value: { gemini: number; "3p": number };
  } | null = null;

  constructor(options?: { antigravityHome?: string; cacheDbPath?: string }) {
    this.antigravityHome = options?.antigravityHome ?? ANTIGRAVITY_HOME;
    this.conversationsDir = path.join(this.antigravityHome, "conversations");
    this.summariesDbPath = path.join(this.antigravityHome, "conversation_summaries.db");
    if (options?.cacheDbPath) {
      this.initParseCacheDb(options.cacheDbPath);
    }
  }

  private initParseCacheDb(cacheDbPath: string): void {
    try {
      fs.mkdirSync(path.dirname(cacheDbPath), { recursive: true });
      const db = new DatabaseSync(cacheDbPath);
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA busy_timeout = 5000;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS conv_parse_cache (
          cid TEXT PRIMARY KEY,
          schema_ver INTEGER NOT NULL,
          db_mtime_ms REAL NOT NULL,
          db_size INTEGER NOT NULL,
          wal_mtime_ms REAL NOT NULL,
          wal_size INTEGER NOT NULL,
          payload_json TEXT NOT NULL
        );
        DELETE FROM conv_parse_cache WHERE schema_ver != ${PARSE_CACHE_SCHEMA_VER};
        CREATE TABLE IF NOT EXISTS conv_rollup_index (
          cid TEXT PRIMARY KEY,
          schema_ver INTEGER NOT NULL,
          db_mtime_ms REAL NOT NULL,
          db_size INTEGER NOT NULL,
          wal_mtime_ms REAL NOT NULL,
          wal_size INTEGER NOT NULL,
          first_ts REAL NOT NULL,
          last_ts REAL NOT NULL,
          is_subagent INTEGER NOT NULL,
          calls_count INTEGER NOT NULL,
          dedup_dropped INTEGER NOT NULL,
          rollup_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS dedup_key_owners (
          dedup_key TEXT PRIMARY KEY,
          owner_cid TEXT NOT NULL,
          first_ts REAL NOT NULL
        );
        CREATE TABLE IF NOT EXISTS rollup_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        DELETE FROM conv_rollup_index WHERE schema_ver != ${ROLLUP_CACHE_SCHEMA_VER};
      `);
      this.cacheDb = db;
    } catch {
      this.cacheDb = null;
    }
  }

  public close(): void {
    try {
      this.cacheDb?.close();
    } catch {
      // ignore
    }
    this.cacheDb = null;
  }

  private ensureDiskBulkLoaded(): void {
    if (this.diskBulkLoaded || !this.cacheDb) return;
    this.diskBulkLoaded = true;
    try {
      const rows = this.cacheDb
        .prepare(
          `SELECT cid, schema_ver, db_mtime_ms, db_size, wal_mtime_ms, wal_size, payload_json
           FROM conv_parse_cache WHERE schema_ver = ?`
        )
        .all(PARSE_CACHE_SCHEMA_VER) as Array<{
        cid: string;
        schema_ver: number;
        db_mtime_ms: number;
        db_size: number;
        wal_mtime_ms: number;
        wal_size: number;
        payload_json: string;
      }>;
      const map = new Map<
        string,
        {
          schemaVer: number;
          dbMtimeMs: number;
          dbSize: number;
          walMtimeMs: number;
          walSize: number;
          payloadJson: string;
        }
      >();
      for (const r of rows) {
        map.set(r.cid, {
          schemaVer: r.schema_ver,
          dbMtimeMs: r.db_mtime_ms,
          dbSize: r.db_size,
          walMtimeMs: r.wal_mtime_ms,
          walSize: r.wal_size,
          payloadJson: r.payload_json,
        });
      }
      this.diskBulkMap = map;
    } catch {
      this.diskBulkMap = null;
    }
  }

  private readDiskCache(
    cid: string,
    dbInfo: { mtimeMs: number; size: number },
    walInfo: { mtimeMs: number; size: number },
    isSubagent: boolean
  ): ParsedDbEntry | null {
    if (!this.cacheDb) return null;
    try {
      const bulkRow = this.diskBulkMap?.get(cid);
      if (bulkRow) {
        if (
          bulkRow.schemaVer !== PARSE_CACHE_SCHEMA_VER ||
          bulkRow.dbMtimeMs !== dbInfo.mtimeMs ||
          bulkRow.dbSize !== dbInfo.size ||
          bulkRow.walMtimeMs !== walInfo.mtimeMs ||
          bulkRow.walSize !== walInfo.size
        ) {
          return null;
        }
        const entry = decodeEntryCompact(cid, dbInfo, walInfo, isSubagent, bulkRow.payloadJson);
        this.dbCache.set(cid, entry);
        return entry;
      }

      const row = this.cacheDb
        .prepare(
          `SELECT schema_ver, db_mtime_ms, db_size, wal_mtime_ms, wal_size, payload_json
           FROM conv_parse_cache WHERE cid = ?`
        )
        .get(cid) as
        | {
            schema_ver: number;
            db_mtime_ms: number;
            db_size: number;
            wal_mtime_ms: number;
            wal_size: number;
            payload_json: string;
          }
        | undefined;
      if (
        !row ||
        row.schema_ver !== PARSE_CACHE_SCHEMA_VER ||
        row.db_mtime_ms !== dbInfo.mtimeMs ||
        row.db_size !== dbInfo.size ||
        row.wal_mtime_ms !== walInfo.mtimeMs ||
        row.wal_size !== walInfo.size
      ) {
        return null;
      }
      const entry = decodeEntryCompact(cid, dbInfo, walInfo, isSubagent, row.payload_json);
      this.dbCache.set(cid, entry);
      return entry;
    } catch {
      return null;
    }
  }

  private flushDiskCache(entries: ParsedDbEntry[]): void {
    if (!this.cacheDb || entries.length === 0) return;
    try {
      this.cacheDb.exec("BEGIN IMMEDIATE");
      const stmt = this.cacheDb.prepare(
        `INSERT INTO conv_parse_cache (
          cid, schema_ver, db_mtime_ms, db_size, wal_mtime_ms, wal_size, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(cid) DO UPDATE SET
          schema_ver = excluded.schema_ver,
          db_mtime_ms = excluded.db_mtime_ms,
          db_size = excluded.db_size,
          wal_mtime_ms = excluded.wal_mtime_ms,
          wal_size = excluded.wal_size,
          payload_json = excluded.payload_json`
      );
      for (const e of entries) {
        const encoded = encodeEntryCompact(e);
        stmt.run(
          e.cid,
          PARSE_CACHE_SCHEMA_VER,
          e.dbMtimeMs,
          e.dbSize,
          e.walMtimeMs,
          e.walSize,
          encoded
        );
        if (this.diskBulkMap) {
          this.diskBulkMap.set(e.cid, {
            schemaVer: PARSE_CACHE_SCHEMA_VER,
            dbMtimeMs: e.dbMtimeMs,
            dbSize: e.dbSize,
            walMtimeMs: e.walMtimeMs,
            walSize: e.walSize,
            payloadJson: encoded,
          });
        }
      }
      this.cacheDb.exec("COMMIT");
    } catch {
      try {
        this.cacheDb.exec("ROLLBACK");
      } catch {
        // ignore
      }
    }
  }

  private loadSummariesMeta(): Map<string, ConvSummaryMeta> {
    const dbInfo = safeStatInfo(this.summariesDbPath);
    if (dbInfo.mtimeMs <= 0) return new Map();
    const walInfo = safeWalInfo(this.summariesDbPath);

    if (
      this.summariesCache &&
      this.summariesCache.dbMtimeMs === dbInfo.mtimeMs &&
      this.summariesCache.dbSize === dbInfo.size &&
      this.summariesCache.walMtimeMs === walInfo.mtimeMs &&
      this.summariesCache.walSize === walInfo.size
    ) {
      return this.summariesCache.map;
    }

    const map = new Map<string, ConvSummaryMeta>();
    let db: DatabaseSync | null = null;
    try {
      db = openSqliteReadOnly(this.summariesDbPath, walInfo.size);
      const rows = db
        .prepare(
          "SELECT conversation_id, title, workspace_uris, parent_conversation_id, nesting_depth FROM conversation_summaries"
        )
        .all() as Array<{
        conversation_id: string;
        title: string | null;
        workspace_uris: string | null;
        parent_conversation_id: string | null;
        nesting_depth: number | null;
      }>;

      for (const r of rows) {
        map.set(r.conversation_id, {
          title: r.title ?? "",
          workspace: r.workspace_uris ?? "",
          isSubagent: Boolean((r.parent_conversation_id ?? "") !== "" || (r.nesting_depth ?? 0) > 0),
        });
      }

      const parents = db
        .prepare("SELECT conversation_id FROM conversation_parents")
        .all() as Array<{ conversation_id: string }>;
      for (const p of parents) {
        const existing = map.get(p.conversation_id);
        if (existing) {
          existing.isSubagent = true;
        } else {
          map.set(p.conversation_id, { title: "", workspace: "", isSubagent: true });
        }
      }
    } catch {
      // ignore if summaries DB is temporarily locked
      return this.summariesCache?.map ?? map;
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
    this.summariesCache = {
      dbMtimeMs: dbInfo.mtimeMs,
      dbSize: dbInfo.size,
      walMtimeMs: walInfo.mtimeMs,
      walSize: walInfo.size,
      map,
    };
    return map;
  }

  private parseConversationDb(
    cid: string,
    dbPath: string,
    isSubagent: boolean,
    pendingDiskWrites?: ParsedDbEntry[]
  ): ParsedDbEntry | null {
    const dbInfo = safeStatInfo(dbPath);
    if (dbInfo.mtimeMs <= 0) return null;
    const walInfo = safeWalInfo(dbPath);

    const cached = this.dbCache.get(cid);
    if (
      cached &&
      cached.dbMtimeMs === dbInfo.mtimeMs &&
      cached.dbSize === dbInfo.size &&
      cached.walMtimeMs === walInfo.mtimeMs &&
      cached.walSize === walInfo.size
    ) {
      for (const c of cached.calls) c.isSubagent = isSubagent;
      return cached;
    }

    const diskHit = this.readDiskCache(cid, dbInfo, walInfo, isSubagent);
    if (diskHit) {
      return diskHit;
    }

    let db: DatabaseSync | null = null;
    try {
      db = openSqliteReadOnly(dbPath, walInfo.size);

      const stepTs = new Map<number, number>();
      const stepByBot = new Map<
        string,
        { ts: number; firstTokenTs: number; doneTs: number }
      >();
      const compacts: CompactEvent[] = [];

      const stepRows = db
        .prepare(
          "SELECT idx, step_type, status, metadata FROM steps WHERE step_type IN (15, 23) ORDER BY idx"
        )
        .all() as Array<{
        idx: number;
        step_type: number;
        status: number;
        metadata: Uint8Array | null;
      }>;

      for (const row of stepRows) {
        if (!row.metadata) continue;
        const sm = parsePb(row.metadata);
        const ts = pbTimestamp(sm, 1);
        if (ts > 0) stepTs.set(row.idx, ts);

        if (row.step_type === 15) {
          const m9Bytes = pbBytes(sm, 9);
          if (m9Bytes) {
            const m9 = parsePb(m9Bytes);
            const botId = pbString(m9, 7);
            if (botId) {
              stepByBot.set(botId, {
                ts,
                firstTokenTs: pbTimestamp(sm, 6),
                doneTs: pbTimestamp(sm, 7) || pbTimestamp(sm, 8),
              });
            }
          }
        } else if (row.step_type === 23 && row.status === 3) {
          const m9Bytes = pbBytes(sm, 9);
          const doneTs = pbTimestamp(sm, 7) || pbTimestamp(sm, 8) || ts;
          let inputUncached = 0;
          let output = 0;
          if (m9Bytes) {
            const m9 = parsePb(m9Bytes);
            inputUncached = pbVarint(m9, 2, 0);
            output = pbVarint(m9, 3, 0);
          }
          compacts.push({
            stepIdx: row.idx,
            startTs: ts || doneTs,
            ts: doneTs || ts,
            model: "unknown",
            inputUncached,
            output,
            durSec: ts > 0 && doneTs > ts ? Math.round(doneTs - ts) : 0,
          });
        }
      }

      const fallbackStepStmt = db.prepare(
        "SELECT metadata FROM steps WHERE idx = ? LIMIT 1"
      );

      const genRows = db
        .prepare("SELECT idx, data FROM gen_metadata ORDER BY idx")
        .all() as Array<{ idx: number; data: Uint8Array | null }>;

      const calls: RawCallRecord[] = [];
      const callStepRefs: Array<{ stepIdx: number | null; ts: number; model: string }> = [];
      let prev: {
        model: string;
        totalIn: number;
        ts: number;
      } | null = null;
      let firstTs = 0;
      let lastTs = 0;

      for (const row of genRows) {
        if (!row.data) continue;
        const top = parsePb(row.data);
        const m1Bytes = pbBytes(top, 1);
        if (!m1Bytes) continue;
        const m1 = parsePb(m1Bytes);

        const model = pbString(m1, 21) || pbString(m1, 19) || "unknown";
        let lastStepIndex: number | null = null;
        const kvEntries = m1.get(20);
        if (kvEntries) {
          for (const [wt, entryVal] of kvEntries) {
            if (wt !== 2 || !(entryVal instanceof Uint8Array)) continue;
            const kv = parsePb(entryVal);
            if (pbString(kv, 1) === "last_step_index") {
              const parsed = Number.parseInt(pbString(kv, 2), 10);
              if (Number.isFinite(parsed)) lastStepIndex = parsed;
              break;
            }
          }
        }

        const m4Bytes = pbBytes(m1, 4);
        if (!m4Bytes) continue;
        const m4 = parsePb(m4Bytes);
        const uncached = pbVarint(m4, 2, 0);
        const output = pbVarint(m4, 3, 0);
        const cached = pbVarint(m4, 5, 0);
        const totalIn = uncached + cached;
        if (totalIn === 0 && output === 0) continue;

        const botId = pbString(m4, 7);
        const thinking = pbVarint(m4, 9, 0);
        const respId = pbString(m4, 11);

        let ts = 0;
        let doneTs = 0;
        let ttftSec: number | null = null;
        const stepTiming = botId ? stepByBot.get(botId) : undefined;
        if (stepTiming) {
          ts = stepTiming.ts;
          doneTs = stepTiming.doneTs > 0 ? stepTiming.doneTs : ts;
          if (ts > 0 && stepTiming.firstTokenTs > ts) {
            const diff = stepTiming.firstTokenTs - ts;
            if (diff < 180) ttftSec = Math.round(diff * 100) / 100;
          }
        } else if (lastStepIndex !== null) {
          const cachedTs = stepTs.get(lastStepIndex);
          if (cachedTs !== undefined) {
            ts = cachedTs;
          } else {
            const stepRow = fallbackStepStmt.get(lastStepIndex) as
              | { metadata: Uint8Array | null }
              | undefined;
            if (stepRow?.metadata) {
              ts = pbTimestamp(parsePb(stepRow.metadata), 1);
            }
            stepTs.set(lastStepIndex, ts);
          }
          doneTs = ts;
        }
        if (ts > 0 && (firstTs === 0 || ts < firstTs)) firstTs = ts;
        if (doneTs > lastTs) lastTs = doneTs;
        if (ts > lastTs) lastTs = ts;

        const gapSec =
          prev && ts > 0 && prev.ts > 0 && ts >= prev.ts ? ts - prev.ts : null;

        let reason: MissReason;
        const switched = Boolean(prev && model !== prev.model);
        if (!prev) {
          reason = "cold_start";
        } else if (model !== prev.model) {
          reason =
            cached === 0 || cached < prev.totalIn * 0.5
              ? "model_switch_miss"
              : "model_switch_hit";
        } else if (cached === 0 && prev.totalIn > 5000) {
          if (totalIn < prev.totalIn * 0.7) {
            reason = "compaction";
          } else if (gapSec !== null && gapSec >= 60) {
            reason = "idle_ttl_miss";
          } else {
            reason = "short_gap_full_miss";
          }
        } else if (prev.totalIn > 10000 && totalIn < prev.totalIn * 0.75) {
          reason = "compaction";
        } else if (prev.totalIn > 10000 && cached < prev.totalIn * 0.85) {
          reason = gapSec !== null && gapSec >= 180 ? "idle_ttl_miss" : "short_gap_partial_drop";
        } else {
          reason = "normal_hit";
        }

        const dedupKey = respId || botId || `${cid}:${row.idx}`;
        const visibleOutput = Math.max(0, output - thinking);
        calls.push({
          cid,
          gidx: row.idx,
          model,
          uncached,
          cached,
          totalIn,
          output,
          visibleOutput,
          thinking,
          ts,
          doneTs: doneTs > 0 ? doneTs : ts,
          gapSec,
          ttftSec,
          reason,
          switched,
          prevModel: prev ? prev.model : "",
          dedupKey,
          isSubagent,
        });
        callStepRefs.push({ stepIdx: lastStepIndex, ts, model });

        prev = { model, totalIn, ts };
      }

      // Inherit model for /compact (step_type = 23) from preceding generation in same DB
      for (const cp of compacts) {
        let inferredModel = "";
        for (const ref of callStepRefs) {
          if (ref.stepIdx !== null && ref.stepIdx <= cp.stepIdx) {
            inferredModel = ref.model;
          } else if (ref.stepIdx === null && ref.ts > 0 && cp.ts > 0 && ref.ts <= cp.ts) {
            inferredModel = ref.model;
          }
        }
        if (!inferredModel && callStepRefs.length > 0) {
          inferredModel = callStepRefs[0].model;
        }
        if (inferredModel) cp.model = inferredModel;
      }

      const entry: ParsedDbEntry = {
        cid,
        dbMtimeMs: dbInfo.mtimeMs,
        dbSize: dbInfo.size,
        walMtimeMs: walInfo.mtimeMs,
        walSize: walInfo.size,
        calls,
        compacts,
        firstTs: firstTs > 0 ? firstTs : Math.floor(dbInfo.mtimeMs / 1000),
        lastTs,
      };
      this.dbCache.set(cid, entry);
      if (pendingDiskWrites) {
        pendingDiskWrites.push(entry);
      } else {
        this.flushDiskCache([entry]);
      }
      return entry;
    } catch {
      return null;
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  private parseConversationDbIfNeeded(
    cid: string,
    dbPath: string,
    isSubagent: boolean,
    minMtimeMs: number,
    pendingDiskWrites: ParsedDbEntry[]
  ): ParsedDbEntry | null {
    const dbInfo = safeStatInfo(dbPath);
    if (dbInfo.mtimeMs <= 0) return null;
    const walInfo = safeWalInfo(dbPath);
    if (minMtimeMs > 0 && Math.max(dbInfo.mtimeMs, walInfo.mtimeMs) < minMtimeMs) {
      return null;
    }
    return this.parseConversationDb(cid, dbPath, isSubagent, pendingDiskWrites);
  }

  private scanAll(minMtimeMs = 0): {
    summaries: Map<string, ConvSummaryMeta>;
    entries: ParsedDbEntry[];
  } {
    const summaries = this.loadSummariesMeta();
    const entries: ParsedDbEntry[] = [];
    if (!fs.existsSync(this.conversationsDir)) return { summaries, entries };

    let files: string[] = [];
    try {
      files = fs.readdirSync(this.conversationsDir).filter((f) => f.endsWith(".db"));
    } catch {
      return { summaries, entries };
    }

    if (minMtimeMs === 0 || files.length > 50) {
      this.ensureDiskBulkLoaded();
    }

    const activeIds = new Set<string>();
    const pendingDiskWrites: ParsedDbEntry[] = [];
    for (const file of files) {
      const cid = file.slice(0, -3);
      activeIds.add(cid);
      const dbPath = path.join(this.conversationsDir, file);
      const isSub = summaries.get(cid)?.isSubagent ?? false;
      const entry = this.parseConversationDbIfNeeded(cid, dbPath, isSub, minMtimeMs, pendingDiskWrites);
      if (entry) entries.push(entry);
    }

    if (pendingDiskWrites.length > 0) {
      this.flushDiskCache(pendingDiskWrites);
    }
    this.diskBulkMap = null; // Free transient bulk JSON map once dbCache is warmed

    // Prune deleted DBs from cache
    for (const cachedCid of this.dbCache.keys()) {
      if (!activeIds.has(cachedCid)) this.dbCache.delete(cachedCid);
    }

    return { summaries, entries };
  }

  public getDashboardData(
    options: { range?: TimeRange; includeSubagents?: boolean },
    prices: PricingMap
  ) {
    const range: TimeRange = options.range ?? "7d";
    const includeSubagents = options.includeSubagents ?? true;
    const nowSec = Math.floor(Date.now() / 1000);
    const cutoffSec = getRangeCutoffSec(range, nowSec);
    const minMtimeMs = cutoffSec > 0 ? Math.max(0, (cutoffSec - 60) * 1000) : 0;

    const { summaries, entries } = this.scanAll(minMtimeMs);

    const priceCache = new Map<string, ModelPrice>();
    const calcCost = (
      modelName: string,
      uncached: number,
      cached: number,
      output: number
    ) => {
      let p = priceCache.get(modelName);
      if (!p) {
        p = matchModelPrice(modelName, prices);
        priceCache.set(modelName, p);
      }
      const M = 1_000_000;
      const estimatedCost =
        (uncached * p.input + cached * p.cacheRead + output * p.output) / M;
      const withoutCacheCost =
        ((uncached + cached) * p.input + output * p.output) / M;
      const cacheSavings = Math.max(0, withoutCacheCost - estimatedCost);
      return { estimatedCost, withoutCacheCost, cacheSavings };
    };

    // Sort entries oldest-first so the original conversation owns the dedupKey
    const sortedEntries = [...entries].sort(
      (a, b) => a.firstTs - b.firstTs || a.cid.localeCompare(b.cid)
    );
    const seenKeys = new Set<string>();
    let deduplicatedRows = 0;

    const filteredCalls: Array<
      RawCallRecord & {
        estimatedCost: number;
        withoutCacheCost: number;
        cacheSavings: number;
      }
    > = [];
    const filteredCompacts: Array<CompactEvent & { cid: string }> = [];
    const compactCountByCid = new Map<string, number>();
    const perConvAgg = new Map<
      string,
      {
        cid: string;
        title: string;
        isSubagent: boolean;
        calls: number;
        totalInput: number;
        cacheRead: number;
        uncachedInput: number;
        output: number;
        cost: number;
        savings: number;
        switches: number;
        ttlDrops: number;
        compacts: number;
        lastTs: number;
      }
    >();

    for (const entry of sortedEntries) {
      if (!includeSubagents && (summaries.get(entry.cid)?.isSubagent ?? false)) {
        continue;
      }

      const meta = summaries.get(entry.cid);
      const isSub = meta?.isSubagent ?? false;
      const title = meta?.title || entry.cid.slice(0, 8);

      let convCompacts = 0;
      for (const cp of entry.compacts) {
        if (cutoffSec === 0 || cp.ts >= cutoffSec) {
          filteredCompacts.push({ ...cp, cid: entry.cid });
          convCompacts += 1;
        }
      }
      if (convCompacts > 0) {
        compactCountByCid.set(entry.cid, convCompacts);
      }

      for (const c of entry.calls) {
        if (seenKeys.has(c.dedupKey)) {
          deduplicatedRows += 1;
          continue;
        }
        seenKeys.add(c.dedupKey);

        if (cutoffSec > 0 && c.ts > 0 && c.ts < cutoffSec) continue;
        if (cutoffSec > 0 && c.ts <= 0) continue;

        const costInfo = calcCost(c.model, c.uncached, c.cached, c.output);
        filteredCalls.push({
          ...c,
          estimatedCost: costInfo.estimatedCost,
          withoutCacheCost: costInfo.withoutCacheCost,
          cacheSavings: costInfo.cacheSavings,
        });

        let agg = perConvAgg.get(c.cid);
        if (!agg) {
          agg = {
            cid: c.cid,
            title,
            isSubagent: isSub,
            calls: 0,
            totalInput: 0,
            cacheRead: 0,
            uncachedInput: 0,
            output: 0,
            cost: 0,
            savings: 0,
            switches: 0,
            ttlDrops: 0,
            compacts: compactCountByCid.get(c.cid) ?? 0,
            lastTs: 0,
          };
          perConvAgg.set(c.cid, agg);
        }
        agg.calls += 1;
        agg.totalInput += c.totalIn;
        agg.cacheRead += c.cached;
        agg.uncachedInput += c.uncached;
        agg.output += c.output;
        agg.cost += costInfo.estimatedCost;
        agg.savings += costInfo.cacheSavings;
        if (c.reason === "model_switch_miss") agg.switches += 1;
        if (c.reason === "idle_ttl_miss") agg.ttlDrops += 1;
        if (c.ts > agg.lastTs) agg.lastTs = c.ts;
      }
    }

    let totalInput = 0;
    let cacheRead = 0;
    let uncachedInput = 0;
    let totalOutput = 0;
    let totalThinking = 0;
    let hitCalls = 0;
    let zeroHitCalls = 0;
    let estimatedCost = 0;
    let withoutCacheCost = 0;
    let cacheSavings = 0;
    const contextSizes: number[] = [];

    const dayMap = new Map<
      string,
      {
        date: string;
        calls: number;
        cacheRead: number;
        uncachedInput: number;
        totalInput: number;
        output: number;
        cost: number;
        savings: number;
      }
    >();

    const modelMap = new Map<
      string,
      {
        model: string;
        calls: number;
        totalInput: number;
        cacheRead: number;
        uncachedInput: number;
        output: number;
        zeroHitCalls: number;
        cost: number;
        savings: number;
      }
    >();

    const reasonMap = new Map<
      MissReason,
      { reason: MissReason; calls: number; uncached: number; totalIn: number }
    >();

    const mainSub = {
      main: { convs: new Set<string>(), calls: 0, totalInput: 0, cacheRead: 0, uncachedInput: 0, cost: 0 },
      subagent: { convs: new Set<string>(), calls: 0, totalInput: 0, cacheRead: 0, uncachedInput: 0, cost: 0 },
    };

    const ttlBuckets = [
      { label: "<10s", min: 0, max: 10, calls: 0, totalInput: 0, cacheRead: 0, zeroHits: 0 },
      { label: "10-30s", min: 10, max: 30, calls: 0, totalInput: 0, cacheRead: 0, zeroHits: 0 },
      { label: "30s-1m", min: 30, max: 60, calls: 0, totalInput: 0, cacheRead: 0, zeroHits: 0 },
      { label: "1-3m", min: 60, max: 180, calls: 0, totalInput: 0, cacheRead: 0, zeroHits: 0 },
      { label: "3-5m", min: 180, max: 300, calls: 0, totalInput: 0, cacheRead: 0, zeroHits: 0 },
      { label: "5-10m", min: 300, max: 600, calls: 0, totalInput: 0, cacheRead: 0, zeroHits: 0 },
      { label: "10-30m", min: 600, max: 1800, calls: 0, totalInput: 0, cacheRead: 0, zeroHits: 0 },
      { label: "30m-1h", min: 1800, max: 3600, calls: 0, totalInput: 0, cacheRead: 0, zeroHits: 0 },
      { label: ">1h", min: 3600, max: Number.POSITIVE_INFINITY, calls: 0, totalInput: 0, cacheRead: 0, zeroHits: 0 },
    ];

    for (const c of filteredCalls) {
      totalInput += c.totalIn;
      cacheRead += c.cached;
      uncachedInput += c.uncached;
      totalOutput += c.output;
      totalThinking += c.thinking;
      if (c.cached > 0) hitCalls += 1;
      else zeroHitCalls += 1;
      estimatedCost += c.estimatedCost;
      withoutCacheCost += c.withoutCacheCost;
      cacheSavings += c.cacheSavings;
      contextSizes.push(c.totalIn);

      // Day bucket
      const dateStr = toLocalDateStr(c.ts);
      if (dateStr !== "unknown") {
        let d = dayMap.get(dateStr);
        if (!d) {
          d = {
            date: dateStr,
            calls: 0,
            cacheRead: 0,
            uncachedInput: 0,
            totalInput: 0,
            output: 0,
            cost: 0,
            savings: 0,
          };
          dayMap.set(dateStr, d);
        }
        d.calls += 1;
        d.cacheRead += c.cached;
        d.uncachedInput += c.uncached;
        d.totalInput += c.totalIn;
        d.output += c.output;
        d.cost += c.estimatedCost;
        d.savings += c.cacheSavings;
      }

      // Model bucket
      let m = modelMap.get(c.model);
      if (!m) {
        m = {
          model: c.model,
          calls: 0,
          totalInput: 0,
          cacheRead: 0,
          uncachedInput: 0,
          output: 0,
          zeroHitCalls: 0,
          cost: 0,
          savings: 0,
        };
        modelMap.set(c.model, m);
      }
      m.calls += 1;
      m.totalInput += c.totalIn;
      m.cacheRead += c.cached;
      m.uncachedInput += c.uncached;
      m.output += c.output;
      if (c.cached === 0) m.zeroHitCalls += 1;
      m.cost += c.estimatedCost;
      m.savings += c.cacheSavings;

      // Miss reason bucket
      let r = reasonMap.get(c.reason);
      if (!r) {
        r = { reason: c.reason, calls: 0, uncached: 0, totalIn: 0 };
        reasonMap.set(c.reason, r);
      }
      r.calls += 1;
      r.uncached += c.uncached;
      r.totalIn += c.totalIn;

      // Main vs Subagent
      const side = c.isSubagent ? mainSub.subagent : mainSub.main;
      side.convs.add(c.cid);
      side.calls += 1;
      side.totalInput += c.totalIn;
      side.cacheRead += c.cached;
      side.uncachedInput += c.uncached;
      side.cost += c.estimatedCost;

      // TTL bucket (same model, non-first call)
      if (c.gidx > 0 && !c.switched && c.prevModel === c.model && c.gapSec !== null) {
        for (const b of ttlBuckets) {
          if (c.gapSec >= b.min && c.gapSec < b.max) {
            b.calls += 1;
            b.totalInput += c.totalIn;
            b.cacheRead += c.cached;
            if (c.cached === 0) b.zeroHits += 1;
            break;
          }
        }
      }
    }

    contextSizes.sort((a, b) => a - b);
    const medianContext =
      contextSizes.length > 0 ? contextSizes[Math.floor(contextSizes.length / 2)] : 0;

    const compactUncachedTokens = filteredCompacts.reduce((acc, x) => acc + x.inputUncached, 0);

    const dailySeries = [...dayMap.values()]
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((d) => ({
        ...d,
        hitRate: d.totalInput > 0 ? d.cacheRead / d.totalInput : 0,
      }));

    const models = [...modelMap.values()]
      .sort((a, b) => b.totalInput - a.totalInput)
      .map((m) => ({
        ...m,
        hitRate: m.totalInput > 0 ? m.cacheRead / m.totalInput : 0,
        zeroHitRate: m.calls > 0 ? m.zeroHitCalls / m.calls : 0,
        avgContext: m.calls > 0 ? Math.round(m.totalInput / m.calls) : 0,
      }));

    const missReasons = [...reasonMap.values()]
      .sort((a, b) => b.uncached - a.uncached)
      .map((r) => ({
        ...r,
        shareOfUncached: uncachedInput > 0 ? r.uncached / uncachedInput : 0,
        avgUncached: r.calls > 0 ? Math.round(r.uncached / r.calls) : 0,
      }));

    const ttlCurve = ttlBuckets.map((b) => ({
      label: b.label,
      calls: b.calls,
      hitRate: b.totalInput > 0 ? b.cacheRead / b.totalInput : null,
      zeroHitRate: b.calls > 0 ? b.zeroHits / b.calls : null,
    }));

    const topSessions = [...perConvAgg.values()]
      .sort((a, b) => b.uncachedInput - a.uncachedInput)
      .slice(0, 80)
      .map((s) => ({
        ...s,
        hitRate: s.totalInput > 0 ? s.cacheRead / s.totalInput : 0,
      }));

    return {
      meta: {
        range,
        includeSubagents,
        generatedAt: new Date(nowSec * 1000).toISOString(),
        timezone: getLocalTimeZone(),
      },
      kpi: {
        conversationCount: perConvAgg.size,
        totalCalls: filteredCalls.length,
        hitCalls,
        zeroHitCalls,
        totalInput,
        cacheRead,
        uncachedInput,
        hitRate: totalInput > 0 ? cacheRead / totalInput : 0,
        totalOutput,
        totalThinking,
        avgContext: filteredCalls.length > 0 ? Math.round(totalInput / filteredCalls.length) : 0,
        medianContext,
        estimatedCost,
        withoutCacheCost,
        cacheSavings,
        compactCount: filteredCompacts.length,
        compactUncachedTokens,
        deduplicatedRows,
      },
      dailySeries,
      models,
      missReasons,
      ttlCurve,
      mainVsSubagent: {
        main: {
          conversations: mainSub.main.convs.size,
          calls: mainSub.main.calls,
          totalInput: mainSub.main.totalInput,
          uncachedInput: mainSub.main.uncachedInput,
          hitRate:
            mainSub.main.totalInput > 0
              ? mainSub.main.cacheRead / mainSub.main.totalInput
              : 0,
          cost: mainSub.main.cost,
        },
        subagent: {
          conversations: mainSub.subagent.convs.size,
          calls: mainSub.subagent.calls,
          totalInput: mainSub.subagent.totalInput,
          uncachedInput: mainSub.subagent.uncachedInput,
          hitRate:
            mainSub.subagent.totalInput > 0
              ? mainSub.subagent.cacheRead / mainSub.subagent.totalInput
              : 0,
          cost: mainSub.subagent.cost,
        },
      },
      topSessions,
    };
  }

  public getConversationDetail(conversationId: string, prices: PricingMap) {
    const cleanId = conversationId.trim();
    if (!/^[A-Za-z0-9_-]+$/.test(cleanId)) {
      return {
        found: false,
        conversationId: cleanId,
        title: cleanId,
        turns: [],
        compacts: [],
      };
    }
    const dbPath = path.join(this.conversationsDir, `${cleanId}.db`);
    const summaries = this.loadSummariesMeta();
    const meta = summaries.get(cleanId);
    const entry = this.parseConversationDb(cleanId, dbPath, meta?.isSubagent ?? false);

    if (!entry) {
      return {
        found: false,
        conversationId: cleanId,
        title: meta?.title || cleanId,
        turns: [],
        compacts: [],
      };
    }

    const priceCache = new Map<string, ModelPrice>();
    let totalInput = 0;
    let cacheRead = 0;
    let uncachedInput = 0;
    let totalOutput = 0;
    let estimatedCost = 0;
    let cacheSavings = 0;

    const turns = entry.calls.map((c) => {
      let p = priceCache.get(c.model);
      if (!p) {
        p = matchModelPrice(c.model, prices);
        priceCache.set(c.model, p);
      }
      const M = 1_000_000;
      const turnCost = (c.uncached * p.input + c.cached * p.cacheRead + c.output * p.output) / M;
      const noCacheCost = ((c.uncached + c.cached) * p.input + c.output * p.output) / M;
      const turnSavings = Math.max(0, noCacheCost - turnCost);

      totalInput += c.totalIn;
      cacheRead += c.cached;
      uncachedInput += c.uncached;
      totalOutput += c.output;
      estimatedCost += turnCost;
      cacheSavings += turnSavings;

      return {
        gidx: c.gidx,
        ts: Math.round(c.ts),
        model: c.model,
        cached: c.cached,
        uncached: c.uncached,
        totalIn: c.totalIn,
        output: c.output,
        hitRate: c.totalIn > 0 ? c.cached / c.totalIn : 0,
        gapSec: c.gapSec !== null ? Math.round(c.gapSec) : null,
        ttftSec: c.ttftSec,
        reason: c.reason,
        switched: c.switched,
        cost: turnCost,
      };
    });

    return {
      found: true,
      conversationId: cleanId,
      title: meta?.title || cleanId.slice(0, 8),
      workspace: meta?.workspace || "",
      isSubagent: meta?.isSubagent ?? false,
      summary: {
        calls: turns.length,
        totalInput,
        cacheRead,
        uncachedInput,
        hitRate: totalInput > 0 ? cacheRead / totalInput : 0,
        totalOutput,
        estimatedCost,
        cacheSavings,
        compacts: entry.compacts.length,
      },
      turns,
      compacts: entry.compacts,
    };
  }

  public getConversationDirFingerprint(): string {
    const sumDb = safeStatInfo(this.summariesDbPath);
    const sumWal = safeWalInfo(this.summariesDbPath);
    let count = 0;
    let maxMtime = Math.max(sumDb.mtimeMs, sumWal.mtimeMs);
    let totalBytes = sumDb.size + sumWal.size;
    if (fs.existsSync(this.conversationsDir)) {
      try {
        const files = fs.readdirSync(this.conversationsDir);
        for (const f of files) {
          if (f.endsWith(".db")) {
            count += 1;
            const info = safeStatInfo(path.join(this.conversationsDir, f));
            if (info.mtimeMs > maxMtime) maxMtime = info.mtimeMs;
            totalBytes += info.size;
          } else if (f.endsWith(".db-wal")) {
            const info = safeStatInfo(path.join(this.conversationsDir, f));
            if (info.size > 0) {
              if (info.mtimeMs > maxMtime) maxMtime = info.mtimeMs;
              totalBytes += info.size;
            }
          }
        }
      } catch {
        // ignore
      }
    }
    return `${count}:${Math.round(maxMtime)}:${totalBytes}`;
  }

  private buildRollupTuplesForEntry(
    entry: ParsedDbEntry,
    seenKeys: Set<string>,
    isSubagent: boolean,
    ownerMap?: Map<string, { cid: string; firstTs: number }>
  ): RollupDbEntry {
    const tupleMap = new Map<string, RollupTuple>();
    let callsCount = 0;
    let dedupDropped = 0;

    for (const c of entry.calls) {
      if (seenKeys.has(c.dedupKey)) {
        dedupDropped += 1;
        continue;
      }
      seenKeys.add(c.dedupKey);
      if (ownerMap) {
        ownerMap.set(c.dedupKey, { cid: entry.cid, firstTs: entry.firstTs });
      }
      const dateStr = c.ts > 0 ? toLocalDateStr(c.ts) : "unknown";
      const key = `${dateStr}\0${c.model}`;
      let t = tupleMap.get(key);
      if (!t) {
        t = [dateStr, c.model, 0, 0, 0, 0, 0, 0];
        tupleMap.set(key, t);
      }
      t[2] += 1;
      t[3] += c.uncached;
      t[4] += c.cached;
      t[5] += c.output;
      t[6] += c.thinking;
      t[7] += c.visibleOutput;
      callsCount += 1;
    }

    return {
      cid: entry.cid,
      dbMtimeMs: entry.dbMtimeMs,
      dbSize: entry.dbSize,
      walMtimeMs: entry.walMtimeMs,
      walSize: entry.walSize,
      firstTs: entry.firstTs,
      lastTs: entry.lastTs,
      isSubagent,
      callsCount,
      dedupDropped,
      tuples: [...tupleMap.values()],
    };
  }

  private rebuildAllRollups(): void {
    const { summaries, entries } = this.scanAll(0);
    const sorted = [...entries].sort((a, b) => {
      const subA = summaries.get(a.cid)?.isSubagent ? 1 : 0;
      const subB = summaries.get(b.cid)?.isSubagent ? 1 : 0;
      return subA - subB || a.firstTs - b.firstTs || a.cid.localeCompare(b.cid);
    });
    const seenKeys = new Set<string>();
    const nextMap = new Map<string, RollupDbEntry>();
    const nextOwners = new Map<string, { cid: string; firstTs: number }>();

    for (const entry of sorted) {
      const isSub = summaries.get(entry.cid)?.isSubagent ?? false;
      const r = this.buildRollupTuplesForEntry(entry, seenKeys, isSub, nextOwners);
      nextMap.set(entry.cid, r);
    }

    this.rollupMap = nextMap;
    this.dedupOwners = nextOwners;
    this.rollupLoaded = true;
    this.rollupVersion += 1;
    this.lastFullSweepMs = Date.now();
    this.knownDbFiles = new Set([...nextMap.keys()].map((cid) => `${cid}.db`));

    if (this.cacheDb) {
      try {
        this.cacheDb.exec("BEGIN IMMEDIATE");
        this.cacheDb.exec("DELETE FROM conv_rollup_index");
        this.cacheDb.exec("DELETE FROM dedup_key_owners");
        const insRollup = this.cacheDb.prepare(
          `INSERT INTO conv_rollup_index (
            cid, schema_ver, db_mtime_ms, db_size, wal_mtime_ms, wal_size,
            first_ts, last_ts, is_subagent, calls_count, dedup_dropped, rollup_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );
        for (const r of nextMap.values()) {
          insRollup.run(
            r.cid,
            ROLLUP_CACHE_SCHEMA_VER,
            r.dbMtimeMs,
            r.dbSize,
            r.walMtimeMs,
            r.walSize,
            r.firstTs,
            r.lastTs,
            r.isSubagent ? 1 : 0,
            r.callsCount,
            r.dedupDropped,
            JSON.stringify(r.tuples)
          );
        }
        const insOwner = this.cacheDb.prepare(
          `INSERT INTO dedup_key_owners (dedup_key, owner_cid, first_ts) VALUES (?, ?, ?)`
        );
        for (const [key, own] of nextOwners.entries()) {
          insOwner.run(key, own.cid, own.firstTs);
        }
        this.cacheDb
          .prepare(
            `INSERT INTO rollup_meta (key, value) VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`
          )
          .run("schema_ver", String(ROLLUP_CACHE_SCHEMA_VER));
        this.cacheDb
          .prepare(
            `INSERT INTO rollup_meta (key, value) VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`
          )
          .run("built", "1");
        this.cacheDb.exec("COMMIT");
      } catch {
        try {
          this.cacheDb.exec("ROLLBACK");
        } catch {
          // ignore
        }
      }
    }
  }

  private loadRollupFromDisk(): boolean {
    if (!this.cacheDb) return false;
    try {
      const builtRow = this.cacheDb
        .prepare("SELECT value FROM rollup_meta WHERE key = 'built'")
        .get() as { value: string } | undefined;
      const verRow = this.cacheDb
        .prepare("SELECT value FROM rollup_meta WHERE key = 'schema_ver'")
        .get() as { value: string } | undefined;
      if (builtRow?.value !== "1" || verRow?.value !== String(ROLLUP_CACHE_SCHEMA_VER)) {
        return false;
      }

      const rows = this.cacheDb
        .prepare(
          `SELECT cid, db_mtime_ms, db_size, wal_mtime_ms, wal_size,
                  first_ts, last_ts, is_subagent, calls_count, dedup_dropped, rollup_json
           FROM conv_rollup_index WHERE schema_ver = ?`
        )
        .all(ROLLUP_CACHE_SCHEMA_VER) as Array<{
        cid: string;
        db_mtime_ms: number;
        db_size: number;
        wal_mtime_ms: number;
        wal_size: number;
        first_ts: number;
        last_ts: number;
        is_subagent: number;
        calls_count: number;
        dedup_dropped: number;
        rollup_json: string;
      }>;

      const map = new Map<string, RollupDbEntry>();
      for (const r of rows) {
        map.set(r.cid, {
          cid: r.cid,
          dbMtimeMs: r.db_mtime_ms,
          dbSize: r.db_size,
          walMtimeMs: r.wal_mtime_ms,
          walSize: r.wal_size,
          firstTs: r.first_ts,
          lastTs: r.last_ts,
          isSubagent: r.is_subagent === 1,
          callsCount: r.calls_count,
          dedupDropped: r.dedup_dropped,
          tuples: JSON.parse(r.rollup_json) as RollupTuple[],
        });
      }
      this.rollupMap = map;
      this.rollupLoaded = true;
      this.rollupVersion += 1;
      const now = Date.now();
      this.lastFullSweepMs = now;
      this.lastSyncCheckMs = now;
      this.knownDbFiles = new Set([...map.keys()].map((cid) => `${cid}.db`));
      return true;
    } catch {
      return false;
    }
  }

  private lookupDedupOwner(dedupKey: string): { cid: string; firstTs: number } | null {
    const mem = this.dedupOwners.get(dedupKey);
    if (mem) return mem;
    if (!this.cacheDb) return null;
    try {
      const row = this.cacheDb
        .prepare("SELECT owner_cid, first_ts FROM dedup_key_owners WHERE dedup_key = ?")
        .get(dedupKey) as { owner_cid: string; first_ts: number } | undefined;
      if (!row) return null;
      const owner = { cid: row.owner_cid, firstTs: row.first_ts };
      this.dedupOwners.set(dedupKey, owner);
      return owner;
    } catch {
      return null;
    }
  }

  private syncRollupIncremental(forceFullSweep: boolean): void {
    const nowMs = Date.now();
    if (!forceFullSweep && this.rollupMap.size > 64 && nowMs - this.lastSyncCheckMs < 3_000) {
      return;
    }
    this.lastSyncCheckMs = nowMs;

    if (!fs.existsSync(this.conversationsDir)) {
      if (this.rollupMap.size > 0) {
        this.rollupMap.clear();
        this.dedupOwners.clear();
        this.rollupVersion += 1;
      }
      return;
    }

    const dirInfo = safeStatInfo(this.conversationsDir);
    const dirChanged = dirInfo.mtimeMs !== this.knownDirMtimeMs;
    const shouldFullSweep = forceFullSweep || nowMs - this.lastFullSweepMs > 60_000;

    let files: string[] = [];
    try {
      files = fs.readdirSync(this.conversationsDir);
    } catch {
      return;
    }

    const dbFiles: string[] = [];
    const walSet = new Set<string>();
    for (const f of files) {
      if (f.endsWith(".db")) {
        dbFiles.push(f);
      } else if (f.endsWith(".db-wal")) {
        walSet.add(f.slice(0, -7));
      }
    }

    // Check if any known DB was deleted
    const currentCids = new Set<string>();
    for (const f of dbFiles) currentCids.add(f.slice(0, -3));
    for (const existingCid of this.rollupMap.keys()) {
      if (!currentCids.has(existingCid)) {
        this.rebuildAllRollups();
        this.knownDirMtimeMs = dirInfo.mtimeMs;
        return;
      }
    }

    const summaries = this.loadSummariesMeta();
    const candidateCids = new Set<string>();

    if (shouldFullSweep || dbFiles.length <= 64) {
      for (const cid of currentCids) candidateCids.add(cid);
      this.lastFullSweepMs = nowMs;
    } else {
      // Check new files, active WAL files, and top 40 most recent sessions
      for (const cid of currentCids) {
        if (!this.rollupMap.has(cid) || walSet.has(cid)) {
          candidateCids.add(cid);
        }
      }
      const sortedByRecency = [...this.rollupMap.values()]
        .sort((a, b) => b.dbMtimeMs - a.dbMtimeMs)
        .slice(0, 15);
      for (const r of sortedByRecency) {
        candidateCids.add(r.cid);
      }
    }

    this.knownDirMtimeMs = dirInfo.mtimeMs;
    this.knownDbFiles = new Set(dbFiles);
    if (dirChanged) {
      // Ensure any newly created file is checked
      for (const cid of currentCids) {
        if (!this.rollupMap.has(cid)) candidateCids.add(cid);
      }
    }

    const changedEntries: Array<{ entry: ParsedDbEntry; isSub: boolean }> = [];
    let subFlagUpdated = false;

    for (const cid of candidateCids) {
      const dbPath = path.join(this.conversationsDir, `${cid}.db`);
      const dbInfo = safeStatInfo(dbPath);
      if (dbInfo.mtimeMs <= 0) continue;
      const walInfo = walSet.has(cid) ? safeWalInfo(dbPath) : { mtimeMs: 0, size: 0 };
      const existing = this.rollupMap.get(cid);
      const isSub = summaries.get(cid)?.isSubagent ?? existing?.isSubagent ?? false;

      if (
        existing &&
        existing.dbMtimeMs === dbInfo.mtimeMs &&
        existing.dbSize === dbInfo.size &&
        existing.walMtimeMs === walInfo.mtimeMs &&
        existing.walSize === walInfo.size
      ) {
        if (existing.isSubagent !== isSub) {
          existing.isSubagent = isSub;
          subFlagUpdated = true;
          if (this.cacheDb) {
            try {
              this.cacheDb
                .prepare("UPDATE conv_rollup_index SET is_subagent = ? WHERE cid = ?")
                .run(isSub ? 1 : 0, cid);
            } catch {
              // ignore
            }
          }
        }
        continue;
      }

      const parsed = this.parseConversationDb(cid, dbPath, isSub);
      if (parsed) {
        changedEntries.push({ entry: parsed, isSub });
      }
    }

    if (changedEntries.length === 0) {
      if (subFlagUpdated) this.rollupVersion += 1;
      return;
    }

    // Apply incremental rollup update; fall back to full rebuild if cross-DB ownership preemption occurs
    changedEntries.sort(
      (a, b) =>
        (a.isSub ? 1 : 0) - (b.isSub ? 1 : 0) ||
        a.entry.firstTs - b.entry.firstTs ||
        a.entry.cid.localeCompare(b.entry.cid)
    );
    const updatedRollups: RollupDbEntry[] = [];
    const newOwnerRows: Array<{ key: string; cid: string; firstTs: number }> = [];

    for (const { entry, isSub } of changedEntries) {
      const tupleMap = new Map<string, RollupTuple>();
      let callsCount = 0;
      let dedupDropped = 0;
      const localSeen = new Set<string>();

      for (const c of entry.calls) {
        if (localSeen.has(c.dedupKey)) {
          dedupDropped += 1;
          continue;
        }
        localSeen.add(c.dedupKey);

        const owner = this.lookupDedupOwner(c.dedupKey);
        if (owner && owner.cid !== entry.cid) {
          const ownerIsSub =
            this.rollupMap.get(owner.cid)?.isSubagent ??
            summaries.get(owner.cid)?.isSubagent ??
            false;
          const mySub = isSub ? 1 : 0;
          const ownSub = ownerIsSub ? 1 : 0;
          const preempts =
            mySub < ownSub ||
            (mySub === ownSub &&
              (entry.firstTs < owner.firstTs ||
                (entry.firstTs === owner.firstTs && entry.cid.localeCompare(owner.cid) < 0)));
          if (preempts) {
            this.rebuildAllRollups();
            return;
          }
          dedupDropped += 1;
          continue;
        }

        if (!owner) {
          const own = { cid: entry.cid, firstTs: entry.firstTs };
          this.dedupOwners.set(c.dedupKey, own);
          newOwnerRows.push({ key: c.dedupKey, cid: entry.cid, firstTs: entry.firstTs });
        }

        const dateStr = c.ts > 0 ? toLocalDateStr(c.ts) : "unknown";
        const key = `${dateStr}\0${c.model}`;
        let t = tupleMap.get(key);
        if (!t) {
          t = [dateStr, c.model, 0, 0, 0, 0, 0, 0];
          tupleMap.set(key, t);
        }
        t[2] += 1;
        t[3] += c.uncached;
        t[4] += c.cached;
        t[5] += c.output;
        t[6] += c.thinking;
        t[7] += c.visibleOutput;
        callsCount += 1;
      }

      const nextRollup: RollupDbEntry = {
        cid: entry.cid,
        dbMtimeMs: entry.dbMtimeMs,
        dbSize: entry.dbSize,
        walMtimeMs: entry.walMtimeMs,
        walSize: entry.walSize,
        firstTs: entry.firstTs,
        lastTs: entry.lastTs,
        isSubagent: isSub,
        callsCount,
        dedupDropped,
        tuples: [...tupleMap.values()],
      };
      this.rollupMap.set(entry.cid, nextRollup);
      updatedRollups.push(nextRollup);
    }

    this.rollupVersion += 1;

    if (this.cacheDb && updatedRollups.length > 0) {
      try {
        this.cacheDb.exec("BEGIN IMMEDIATE");
        const upStmt = this.cacheDb.prepare(
          `INSERT INTO conv_rollup_index (
            cid, schema_ver, db_mtime_ms, db_size, wal_mtime_ms, wal_size,
            first_ts, last_ts, is_subagent, calls_count, dedup_dropped, rollup_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(cid) DO UPDATE SET
            schema_ver = excluded.schema_ver,
            db_mtime_ms = excluded.db_mtime_ms,
            db_size = excluded.db_size,
            wal_mtime_ms = excluded.wal_mtime_ms,
            wal_size = excluded.wal_size,
            first_ts = excluded.first_ts,
            last_ts = excluded.last_ts,
            is_subagent = excluded.is_subagent,
            calls_count = excluded.calls_count,
            dedup_dropped = excluded.dedup_dropped,
            rollup_json = excluded.rollup_json`
        );
        for (const r of updatedRollups) {
          upStmt.run(
            r.cid,
            ROLLUP_CACHE_SCHEMA_VER,
            r.dbMtimeMs,
            r.dbSize,
            r.walMtimeMs,
            r.walSize,
            r.firstTs,
            r.lastTs,
            r.isSubagent ? 1 : 0,
            r.callsCount,
            r.dedupDropped,
            JSON.stringify(r.tuples)
          );
        }
        if (newOwnerRows.length > 0) {
          const owStmt = this.cacheDb.prepare(
            `INSERT OR IGNORE INTO dedup_key_owners (dedup_key, owner_cid, first_ts) VALUES (?, ?, ?)`
          );
          for (const ow of newOwnerRows) {
            owStmt.run(ow.key, ow.cid, ow.firstTs);
          }
        }
        this.cacheDb.exec("COMMIT");
      } catch {
        try {
          this.cacheDb.exec("ROLLBACK");
        } catch {
          // ignore
        }
      }
    }
  }

  private ensureRollupReady(forceFullSweep = false): void {
    if (!this.rollupLoaded) {
      const loaded = this.loadRollupFromDisk();
      if (!loaded) {
        this.rebuildAllRollups();
        return;
      }
    }
    this.syncRollupIncremental(forceFullSweep);
  }

  private computeGroupTokens24h(nowSec: number, includeSubagents: boolean): { gemini: number; "3p": number } {
    const minuteBucket = Math.floor(nowSec / 60);
    if (
      this.groupTokens24hCache &&
      this.groupTokens24hCache.rollupVersion === this.rollupVersion &&
      this.groupTokens24hCache.minuteBucket === minuteBucket &&
      this.groupTokens24hCache.includeSubagents === includeSubagents
    ) {
      return this.groupTokens24hCache.value;
    }

    const start24hSec = nowSec - 86_400;
    const recentEntries: Array<{ entry: ParsedDbEntry; isSub: boolean }> = [];
    for (const r of this.rollupMap.values()) {
      if (!includeSubagents && r.isSubagent) continue;
      if (r.lastTs <= 0 || r.lastTs < start24hSec) continue;
      const dbPath = path.join(this.conversationsDir, `${r.cid}.db`);
      const parsed = this.parseConversationDb(r.cid, dbPath, r.isSubagent);
      if (parsed) recentEntries.push({ entry: parsed, isSub: r.isSubagent });
    }

    recentEntries.sort(
      (a, b) =>
        (a.isSub ? 1 : 0) - (b.isSub ? 1 : 0) ||
        a.entry.firstTs - b.entry.firstTs ||
        a.entry.cid.localeCompare(b.entry.cid)
    );
    const seen = new Set<string>();
    let gemini = 0;
    let thirdParty = 0;
    for (const { entry } of recentEntries) {
      for (const c of entry.calls) {
        if (seen.has(c.dedupKey)) continue;
        seen.add(c.dedupKey);
        if (c.ts < start24hSec) continue;
        const grp = classifyQuotaGroup(c.model);
        const tok = c.totalIn + c.output;
        if (grp === "3p") thirdParty += tok;
        else if (grp === "gemini") gemini += tok;
      }
    }
    const value = { gemini, "3p": thirdParty };
    this.groupTokens24hCache = {
      rollupVersion: this.rollupVersion,
      minuteBucket,
      includeSubagents,
      value,
    };
    return value;
  }

  public getFastTokenSummary(options?: {
    range?: TimeRange;
    includeSubagents?: boolean;
    forceScan?: boolean;
  }): FastTokenSummary {
    this.ensureRollupReady(Boolean(options?.forceScan));

    const range: TimeRange = options?.range ?? "7d";
    const includeSubagents = options?.includeSubagents ?? true;
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const cutoffSec = getRangeCutoffSec(range, nowSec);
    const cutoffDateStr = cutoffSec > 0 ? toLocalDateStr(cutoffSec) : "";
    const cutoff7dDateStr = toLocalDateStr(getRangeCutoffSec("7d", nowSec));

    let conversationCount = 0;
    let totalCalls = 0;
    let totalInput = 0;
    let cacheRead = 0;
    let uncachedInput = 0;
    let totalOutput = 0;
    let visibleOutput = 0;
    let totalThinking = 0;
    let deduplicatedRows = 0;
    let group7dGemini = 0;
    let group7d3p = 0;

    const dayMap = new Map<
      string,
      {
        date: string;
        calls: number;
        cacheRead: number;
        uncachedInput: number;
        totalInput: number;
        output: number;
        thinking: number;
      }
    >();

    const modelMap = new Map<
      string,
      {
        model: string;
        quotaGroup: QuotaGroupKey;
        calls: number;
        totalInput: number;
        cacheRead: number;
        uncachedInput: number;
        output: number;
        thinking: number;
      }
    >();

    for (const entry of this.rollupMap.values()) {
      if (!includeSubagents && entry.isSubagent) continue;

      if (cutoffSec === 0 || entry.lastTs === 0 || entry.lastTs >= cutoffSec) {
        deduplicatedRows += entry.dedupDropped;
      }

      let convMatched = false;
      for (const [dateStr, model, calls, uncached, cached, output, thinking, visOut] of entry.tuples) {
        // Accumulate 7d group tokens for pace conversion
        if (dateStr !== "unknown" && dateStr >= cutoff7dDateStr) {
          const grp = classifyQuotaGroup(model);
          const tok = uncached + cached + output;
          if (grp === "3p") group7d3p += tok;
          else if (grp === "gemini") group7dGemini += tok;
        }

        if (cutoffSec > 0 && (dateStr === "unknown" || dateStr < cutoffDateStr)) {
          continue;
        }

        convMatched = true;
        const totIn = uncached + cached;
        totalCalls += calls;
        totalInput += totIn;
        cacheRead += cached;
        uncachedInput += uncached;
        totalOutput += output;
        visibleOutput += visOut;
        totalThinking += thinking;

        if (dateStr !== "unknown") {
          let d = dayMap.get(dateStr);
          if (!d) {
            d = {
              date: dateStr,
              calls: 0,
              cacheRead: 0,
              uncachedInput: 0,
              totalInput: 0,
              output: 0,
              thinking: 0,
            };
            dayMap.set(dateStr, d);
          }
          d.calls += calls;
          d.cacheRead += cached;
          d.uncachedInput += uncached;
          d.totalInput += totIn;
          d.output += output;
          d.thinking += thinking;
        }

        let m = modelMap.get(model);
        if (!m) {
          m = {
            model,
            quotaGroup: classifyQuotaGroup(model),
            calls: 0,
            totalInput: 0,
            cacheRead: 0,
            uncachedInput: 0,
            output: 0,
            thinking: 0,
          };
          modelMap.set(model, m);
        }
        m.calls += calls;
        m.totalInput += totIn;
        m.cacheRead += cached;
        m.uncachedInput += uncached;
        m.output += output;
        m.thinking += thinking;
      }

      if (convMatched) {
        conversationCount += 1;
      }
    }

    const dailySeries = [...dayMap.values()]
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((d) => ({
        ...d,
        totalTokens: d.totalInput + d.output,
        hitRate: d.totalInput > 0 ? d.cacheRead / d.totalInput : 0,
      }));

    const models = [...modelMap.values()]
      .map((m) => ({
        ...m,
        totalTokens: m.totalInput + m.output,
        hitRate: m.totalInput > 0 ? m.cacheRead / m.totalInput : 0,
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens);

    const totalTokens = totalInput + totalOutput;
    const activeDays = dailySeries.length;
    const groupTokens24h = this.computeGroupTokens24h(nowSec, includeSubagents);

    return {
      meta: {
        range,
        includeSubagents,
        generatedAt: new Date(nowMs).toISOString(),
        localLogCapturedAtMs: nowMs,
        timezone: getLocalTimeZone(),
        rollupVersion: this.rollupVersion,
      },
      kpi: {
        conversationCount,
        totalCalls,
        totalInput,
        cacheRead,
        uncachedInput,
        hitRate: totalInput > 0 ? cacheRead / totalInput : 0,
        totalOutput,
        visibleOutput,
        totalThinking,
        totalTokens,
        avgDailyTokens: activeDays > 0 ? Math.round(totalTokens / activeDays) : totalTokens,
        activeDays,
        deduplicatedRows,
      },
      dailySeries,
      models,
      groupTokens24h,
      groupTokensCycle7d: { gemini: group7dGemini, "3p": group7d3p },
    };
  }

  public getLastActivityMs(): number {
    if (!fs.existsSync(this.conversationsDir)) return 0;
    let maxMs = 0;
    try {
      const files = fs.readdirSync(this.conversationsDir);
      for (const file of files) {
        if (!file.endsWith(".db") && !file.endsWith(".db-wal")) continue;
        const info = safeStatInfo(path.join(this.conversationsDir, file));
        if (file.endsWith(".db-wal") && info.size <= 0) continue;
        if (info.mtimeMs > maxMs) maxMs = info.mtimeMs;
      }
    } catch {
      return 0;
    }
    return maxMs;
  }

  public getAuditLedgerCalls(options: {
    startSec: number;
    endSec: number;
    includeSubagents?: boolean;
  }): AuditLedgerCall[] {
    const includeSubagents = options.includeSubagents ?? true;
    const minMtimeMs = options.startSec > 0 ? Math.max(0, (options.startSec - 3600) * 1000) : 0;
    const { summaries, entries } = this.scanAll(minMtimeMs);

    const sortedEntries = [...entries].sort(
      (a, b) => a.firstTs - b.firstTs || a.cid.localeCompare(b.cid)
    );
    const seenKeys = new Set<string>();
    const ledger: AuditLedgerCall[] = [];

    for (const entry of sortedEntries) {
      const isSub = summaries.get(entry.cid)?.isSubagent ?? false;
      if (!includeSubagents && isSub) continue;

      for (const c of entry.calls) {
        if (seenKeys.has(c.dedupKey)) continue;
        seenKeys.add(c.dedupKey);
        if (c.ts <= 0 && c.doneTs <= 0) continue;
        const doneTs = c.doneTs > 0 ? c.doneTs : c.ts;
        const startTs = c.ts > 0 ? c.ts : doneTs;
        if (options.startSec > 0 && doneTs < options.startSec - 300) continue;
        if (options.endSec > 0 && startTs > options.endSec + 300) continue;

        ledger.push({
          cid: c.cid,
          gidx: c.gidx,
          model: c.model,
          modelFamily: normalizeModelFamily(c.model),
          quotaGroup: classifyQuotaGroup(c.model),
          sourceType: "generation",
          uncached: c.uncached,
          cached: c.cached,
          totalIn: c.totalIn,
          output: c.output,
          visibleOutput: c.visibleOutput,
          thinking: c.thinking,
          ts: startTs,
          doneTs,
          dedupKey: c.dedupKey,
          isSubagent: isSub,
        });
      }

      for (const cp of entry.compacts) {
        const dedupKey = `${entry.cid}:compact:${cp.stepIdx}`;
        if (seenKeys.has(dedupKey)) continue;
        seenKeys.add(dedupKey);
        const doneTs = cp.ts;
        const startTs = cp.startTs > 0 ? cp.startTs : doneTs;
        if (doneTs <= 0 && startTs <= 0) continue;
        if (options.startSec > 0 && doneTs < options.startSec - 300) continue;
        if (options.endSec > 0 && startTs > options.endSec + 300) continue;

        ledger.push({
          cid: entry.cid,
          gidx: cp.stepIdx,
          model: cp.model || "unknown",
          modelFamily: normalizeModelFamily(cp.model || "unknown"),
          quotaGroup: classifyQuotaGroup(cp.model || "unknown"),
          sourceType: "compaction",
          uncached: cp.inputUncached,
          cached: 0,
          totalIn: cp.inputUncached,
          output: cp.output,
          visibleOutput: cp.output,
          thinking: 0,
          ts: startTs,
          doneTs,
          dedupKey,
          isSubagent: isSub,
        });
      }
    }

    ledger.sort((a, b) => a.doneTs - b.doneTs || a.ts - b.ts || a.gidx - b.gidx);
    return ledger;
  }

  public getDiskCacheStats() {
    const targets = buildDiskTargets(process.platform);
    const sizes = computePathSizes(
      targets.map((t) => t.path),
      process.platform
    );
    const items = targets.map((t, i) => {
      const sizeBytes = sizes[i] ?? -1;
      return {
        ...t,
        exists: sizeBytes >= 0,
        sizeBytes: Math.max(0, sizeBytes),
      };
    });

    const pureCacheBytes = items
      .filter((i) => i.category === "pure_cache")
      .reduce((acc, i) => acc + i.sizeBytes, 0);
    const persistentBytes = items
      .filter((i) => i.category === "persistent_data")
      .reduce((acc, i) => acc + i.sizeBytes, 0);

    return {
      generatedAt: new Date().toISOString(),
      platform: process.platform,
      pureCacheBytes,
      persistentBytes,
      totalBytes: pureCacheBytes + persistentBytes,
      items: items.sort((a, b) => b.sizeBytes - a.sizeBytes),
    };
  }
}

export interface DiskTarget {
  name: string;
  path: string;
  category: "pure_cache" | "persistent_data";
  description: string;
}

export function buildDiskTargets(platform: NodeJS.Platform = process.platform): DiskTarget[] {
  const home = os.homedir();
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const agyHome = pathMod.join(home, ".gemini", "antigravity");

  let appDataDir: string;
  const extraPureCaches: DiskTarget[] = [];
  let logsDir: string;

  if (platform === "win32") {
    const appData = process.env.APPDATA || pathMod.join(home, "AppData", "Roaming");
    const localAppData = process.env.LOCALAPPDATA || pathMod.join(home, "AppData", "Local");
    appDataDir = pathMod.join(appData, "Antigravity");
    logsDir = pathMod.join(appDataDir, "logs");
    extraPureCaches.push(
      {
        name: "应用本地缓存 (LocalAppData)",
        path: pathMod.join(localAppData, "Antigravity", "Cache"),
        category: "pure_cache",
        description: "Windows 本机应用临时缓存，可安全清理",
      },
      {
        name: "应用更新包缓存 (Updater)",
        path: pathMod.join(localAppData, "antigravity-updater"),
        category: "pure_cache",
        description: "客户端安装/升级缓存包，可安全清理",
      }
    );
  } else if (platform === "darwin") {
    appDataDir = pathMod.join(home, "Library", "Application Support", "Antigravity");
    const libCaches = pathMod.join(home, "Library", "Caches");
    logsDir = pathMod.join(home, "Library", "Logs", "Antigravity");
    extraPureCaches.push(
      {
        name: "应用缓存 (com.google.antigravity)",
        path: pathMod.join(libCaches, "com.google.antigravity"),
        category: "pure_cache",
        description: "客户端升级包与系统级缓存，可安全清理",
      },
      {
        name: "Antigravity 辅助缓存",
        path: pathMod.join(libCaches, "antigravity"),
        category: "pure_cache",
        description: "临时缓存数据，可安全清理",
      }
    );
  } else {
    const xdgConfig = process.env.XDG_CONFIG_HOME || pathMod.join(home, ".config");
    const xdgCache = process.env.XDG_CACHE_HOME || pathMod.join(home, ".cache");
    appDataDir = pathMod.join(xdgConfig, "Antigravity");
    logsDir = pathMod.join(appDataDir, "logs");
    extraPureCaches.push({
      name: "应用缓存 (XDG Cache)",
      path: pathMod.join(xdgCache, "antigravity"),
      category: "pure_cache",
      description: "客户端临时缓存数据，可安全清理",
    });
  }

  return [
    {
      name: "Chromium HTTP Cache",
      path: pathMod.join(appDataDir, "Cache"),
      category: "pure_cache",
      description: "客户端静态资源/网页缓存，可安全清理（重启自动重建）",
    },
    ...extraPureCaches,
    {
      name: "V8 Code Cache",
      path: pathMod.join(appDataDir, "Code Cache"),
      category: "pure_cache",
      description: "JS 编译字节码缓存，加速界面启动",
    },
    {
      name: "GPU / Dawn Cache",
      path: pathMod.join(appDataDir, "GPUCache"),
      category: "pure_cache",
      description: "GPU 着色器缓存",
    },
    {
      name: "GraphiteDawnCache",
      path: pathMod.join(appDataDir, "GraphiteDawnCache"),
      category: "pure_cache",
      description: "图形渲染管线缓存",
    },
    {
      name: "插件市场索引缓存",
      path: pathMod.join(agyHome, "cache"),
      category: "pure_cache",
      description: "Marketplace 元数据缓存",
    },
    {
      name: "会话数据库 (conversations)",
      path: pathMod.join(agyHome, "conversations"),
      category: "persistent_data",
      description: "所有会话历史与 Token 明细库（删除会丢失聊天记录）",
    },
    {
      name: "产物与上下文日志 (brain)",
      path: pathMod.join(agyHome, "brain"),
      category: "persistent_data",
      description: "计划/产物文件、截图与大输出工具日志",
    },
    {
      name: "Swarm 工作树 (worktrees)",
      path: pathMod.join(agyHome, "worktrees"),
      category: "persistent_data",
      description: "并行分支工作树残留，已完结任务可按需回收",
    },
    {
      name: "Webview 分区存储 (Partitions)",
      path: pathMod.join(appDataDir, "Partitions"),
      category: "persistent_data",
      description: "内置浏览器/Webview 登录态与存储",
    },
    {
      name: "插件持久化数据 (plugin_data)",
      path: pathMod.join(agyHome, "plugin_data"),
      category: "persistent_data",
      description: "已安装插件的配置与状态数据",
    },
    {
      name: "运行日志 (Logs)",
      path: logsDir,
      category: "persistent_data",
      description: "Language Server 与主进程运行日志",
    },
  ];
}

export function computePathSizeJs(targetPath: string, budgetMs = 1500): number {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(targetPath);
  } catch {
    return -1;
  }
  if (st.isSymbolicLink()) return 0;
  if (st.isFile()) return st.size;
  if (!st.isDirectory()) return 0;

  const deadline = Date.now() + budgetMs;
  let total = 0;
  const stack = [targetPath];
  while (stack.length > 0) {
    if (Date.now() > deadline) break;
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (Date.now() > deadline) break;
      const full = path.join(cur, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch {
          // ignore
        }
      }
    }
  }
  return total;
}

export function computePathSizes(
  paths: string[],
  platform: NodeJS.Platform = process.platform
): number[] {
  const existingIdx: number[] = [];
  const existingPaths: string[] = [];
  const results = new Array<number>(paths.length).fill(-1);

  for (let i = 0; i < paths.length; i += 1) {
    if (fs.existsSync(paths[i])) {
      existingIdx.push(i);
      existingPaths.push(paths[i]);
    }
  }
  if (existingPaths.length === 0) return results;

  if (platform !== "win32") {
    try {
      const out = execFileSync("du", ["-sk", "--", ...existingPaths], {
        encoding: "utf-8",
        timeout: 5000,
      });
      const byPath = new Map<string, number>();
      for (const line of out.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const tabIdx = trimmed.indexOf("\t");
        if (tabIdx <= 0) continue;
        const kb = Number.parseInt(trimmed.slice(0, tabIdx), 10);
        const p = trimmed.slice(tabIdx + 1);
        if (Number.isFinite(kb)) {
          byPath.set(p, kb * 1024);
        }
      }
      for (const idx of existingIdx) {
        const p = paths[idx];
        if (byPath.has(p)) {
          results[idx] = byPath.get(p)!;
        }
      }
      return results;
    } catch {
      // Fall through to bounded JS traversal
    }
  }

  for (const idx of existingIdx) {
    results[idx] = computePathSizeJs(paths[idx], 1500);
  }
  return results;
}
