import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";
import { AntigravityAnalyzer, type AuditLedgerCall } from "../src/server/analyzer.js";
import { AUDIT_BASELINE_PRICING, classifyQuotaGroup } from "../src/server/pricing.js";
import {
  runQuotaAudit,
  serializeAuditCsv,
  serializeAuditJson,
  solveHuberNNLS,
} from "../src/server/quota-audit-engine.js";
import { computeFastQuotaSummary } from "../src/server/quota-pace.js";
import {
  QuotaCollector,
  buildAgyInvocationCandidates,
  computeBackoffMs,
  parseAgyUsageJson,
  runAgyUsage,
} from "../src/server/quota-collector.js";
import {
  QuotaStore,
  sanitizeText,
  type AuditProfile,
  type BucketSnapshotRow,
} from "../src/server/quota-store.js";

const execFileAsync = promisify(execFile);

function makeRng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s += 0x6d2b79f5;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function encodeVarint(n: number): number[] {
  const out: number[] = [];
  let v = BigInt(n);
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}

function pbFieldVarint(field: number, val: number): Uint8Array {
  return Uint8Array.from([...encodeVarint((field << 3) | 0), ...encodeVarint(val)]);
}

function pbFieldBytes(field: number, bytes: Uint8Array): Uint8Array {
  const head = encodeVarint((field << 3) | 2);
  const len = encodeVarint(bytes.length);
  const out = new Uint8Array(head.length + len.length + bytes.length);
  out.set(head, 0);
  out.set(len, head.length);
  out.set(bytes, head.length + len.length);
  return out;
}

function pbFieldStr(field: number, str: string): Uint8Array {
  return pbFieldBytes(field, new TextEncoder().encode(str));
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function pbTimestampMsg(sec: number): Uint8Array {
  return pbFieldVarint(1, Math.floor(sec));
}

const DEFAULT_PROFILE: AuditProfile = {
  accountLabel: "acct-a",
  planLabel: "pro",
  shrinkAlertPct: 12,
  closureMinPct: 85,
  settlementLagSec: 30,
  updatedAtMs: 1_796_000_000_000,
};

test("sanitizeText strips emails, bearer tokens, and secret keys", () => {
  const raw = JSON.stringify({
    email: "alice@example.com",
    auth: "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc",
    token: "AIzaSyDummyKey1234567890",
    note: "sk-proj-abcdef1234567890 contact bob@corp.org",
  });
  const clean = sanitizeText(raw);
  assert.ok(!clean.includes("alice@example.com"));
  assert.ok(!clean.includes("bob@corp.org"));
  assert.ok(!clean.includes("eyJhbGci"));
  assert.ok(!clean.includes("AIzaSyDummyKey"));
  assert.ok(!clean.includes("sk-proj-abcdef"));
});

test("solveHuberNNLS recovers ground-truth weights despite 10% outlier corruption", () => {
  const rng = makeRng(42);
  const trueW = [0.0025, 0.00025, 0.015];
  const X: number[][] = [];
  const y: number[] = [];
  for (let i = 0; i < 60; i += 1) {
    const row = [rng() * 0.8 + 0.05, rng() * 6 + 0.5, rng() * 0.12 + 0.01];
    let target = row[0] * trueW[0] + row[1] * trueW[1] + row[2] * trueW[2];
    if (i % 10 === 0) target += 0.015; // outlier leakage
    X.push(row);
    y.push(target);
  }
  const fit = solveHuberNNLS(X, y);
  for (let j = 0; j < trueW.length; j += 1) {
    const relErr = Math.abs(fit.weights[j] - trueW[j]) / trueW[j];
    assert.ok(relErr < 0.02, `weight[${j}] relErr=${relErr}`);
  }
});

test("4-week synthetic ground-truth inversion: detects Day 15 18% pool shrink, Day 22 cache weight shift, early reset, rebound, lag=30s", () => {
  const rng = makeRng(20261206);
  const baseStartMs = Date.UTC(2026, 10, 1, 0, 0, 0);
  const hourMs = 3_600_000;
  const lagSec = 30;

  // Ground-truth quota weights per 1M tokens (fraction of weekly pool)
  // Models: Gemini 4 Neon & Gemini 4 Hydrogen
  const trueBase: Record<string, { u: number; c: number; o: number; t: number }> = {
    "Gemini 4 Neon": { u: 0.005, c: 0.0005, o: 0.03, t: 0.03 },
    "Gemini 4 Hydrogen": { u: 0.0025, c: 0.00025, o: 0.02, t: 0.02 },
  };

  const snapshots: BucketSnapshotRow[] = [];
  const calls: AuditLedgerCall[] = [];

  let rem = 1.0;
  let resetMs = baseStartMs + 7 * 24 * hourMs;
  let snapId = 1;
  let callId = 1;

  const pushSnap = (tsMs: number, frac: number, rMs: number) => {
    snapshots.push({
      snapshotId: snapId++,
      capturedAtMs: tsMs,
      latencyMs: 5200,
      status: "ok",
      groupKey: "gemini",
      groupName: "Gemini Models",
      bucketId: "gemini-weekly",
      window: "weekly",
      remainingFraction: Math.max(0, Math.min(1, frac)),
      resetTimeMs: rMs,
      resetTimeIso: new Date(rMs).toISOString(),
      models: ["Gemini 4 Neon", "Gemini 4 Hydrogen"],
      deviceHash: "dev-main",
      accountLabel: "acct-a",
      planLabel: "pro",
    });
  };

  pushSnap(baseStartMs, rem, resetMs);

  let day15Ts = 0;
  let day22Ts = 0;
  let intervalCounter = 0;

  // 28 days, 8 snapshots per day (3h interval < 4h gap threshold) = 224 intervals
  for (let day = 0; day < 28; day += 1) {
    for (let slot = 0; slot < 8; slot += 1) {
      intervalCounter += 1;
      const prevTs = snapshots[snapshots.length - 1].capturedAtMs;
      const currTs = baseStartMs + (day * 24 + (slot + 1) * 3) * hourMs;
      if (day === 14 && slot === 0) day15Ts = currTs;
      if (day === 21 && slot === 0) day22Ts = currTs;

      // Normal weekly reset at day 7 and day 21, plus an early reset at day 11 slot 4
      if ((day === 7 && slot === 0) || (day === 21 && slot === 0)) {
        rem = 1.0;
        resetMs = currTs + 7 * 24 * hourMs;
        pushSnap(currTs, rem, resetMs);
        continue;
      }
      if (day === 11 && slot === 4) {
        rem = 1.0;
        resetMs = currTs + 7 * 24 * hourMs;
        pushSnap(currTs, rem, resetMs);
        continue;
      }
      // Non-reset rebound at day 4 slot 6 (resetMs unchanged!)
      if (day === 4 && slot === 6) {
        rem = Math.min(1.0, rem + 0.015);
        pushSnap(currTs, rem, resetMs);
        continue;
      }

      // Generate 2 calls inside [prevTs/1000 - lagSec, currTs/1000 - lagSec]
      const winStartSec = prevTs / 1000 - lagSec;
      const winEndSec = currTs / 1000 - lagSec;
      let trueDrop = 0;

      const models = ["Gemini 4 Neon", "Gemini 4 Hydrogen"] as const;
      for (let mIdx = 0; mIdx < 2; mIdx += 1) {
        const fam = models[mIdx];
        const model = `${fam} (High)`;
        const uncached = Math.round(30_000 + rng() * 90_000);
        const cached = Math.round(200_000 + rng() * 900_000);
        // Vary visibleOutput and thinking independently so they are non-collinear
        const visibleOutput = Math.round(3_000 + rng() * 14_000);
        const thinking = Math.round(2_000 + rng() * 10_000);

        const doneTs = winStartSec + 15 + rng() * (winEndSec - winStartSec - 30);
        const startTs = doneTs - 12;

        const w = trueBase[fam];
        const poolFactor = day >= 14 ? 1 / 0.82 : 1.0; // Day 15 (day>=14) 18% pool shrink
        const cacheFactor = day >= 21 ? 2.4 : 1.0;     // Day 22 (day>=21) cache weight 2.4x

        const callCost =
          ((uncached * w.u + cached * w.c * cacheFactor + visibleOutput * w.o + thinking * w.t) /
            1_000_000) *
          poolFactor;
        trueDrop += callCost;

        calls.push({
          cid: `conv-${day}`,
          gidx: callId++,
          model,
          modelFamily: fam,
          quotaGroup: classifyQuotaGroup(model),
          sourceType: "generation",
          uncached,
          cached,
          totalIn: uncached + cached,
          output: visibleOutput + thinking,
          visibleOutput,
          thinking,
          ts: startTs,
          doneTs,
          dedupKey: `resp-${callId}`,
          isSubagent: false,
        });
      }

      // Add a straddling call on day 3 slot 1 (should be excluded from clean fit!)
      if (day === 3 && slot === 1) {
        calls.push({
          cid: "conv-straddle",
          gidx: 9999,
          model: "Gemini 4 Neon (High)",
          modelFamily: "Gemini 4 Neon",
          quotaGroup: "gemini",
          sourceType: "generation",
          uncached: 120_000,
          cached: 200_000,
          totalIn: 320_000,
          output: 10_000,
          visibleOutput: 6_000,
          thinking: 4_000,
          ts: winEndSec - 25,
          doneTs: winEndSec + 35,
          dedupKey: "resp-straddle",
          isSubagent: false,
        });
      }

      rem = Math.max(0.01, rem - trueDrop);
      pushSnap(currTs, rem, resetMs);
    }
  }

  const report = runQuotaAudit(snapshots, calls, DEFAULT_PROFILE, [], {
    nowMs: baseStartMs + 28 * 24 * hourMs,
    baselinePricing: AUDIT_BASELINE_PRICING,
  });

  // 1. Check regression solver & baseline weight recovery (<= 5% error on active token features)
  assert.equal(report.verdict.regressionInfo.solver, "huber_nnls_per_family");
  assert.ok(report.verdict.closureRatio >= 0.95, `closureRatio=${report.verdict.closureRatio}`);

  const neonUncached = report.verdict.regressionInfo.featureWeights.find(
    (f) => f.feature === "Gemini 4 Neon::uncached"
  );
  const hydroUncached = report.verdict.regressionInfo.featureWeights.find(
    (f) => f.feature === "Gemini 4 Hydrogen::uncached"
  );
  assert.ok(neonUncached?.baseWeightPerMillion !== null);
  assert.ok(hydroUncached?.baseWeightPerMillion !== null);
  assert.ok(
    Math.abs(neonUncached!.baseWeightPerMillion! - 0.005) / 0.005 <= 0.05,
    `Neon uncached fitted=${neonUncached!.baseWeightPerMillion}`
  );
  assert.ok(
    Math.abs(hydroUncached!.baseWeightPerMillion! - 0.0025) / 0.0025 <= 0.05,
    `Hydro uncached fitted=${hydroUncached!.baseWeightPerMillion}`
  );

  // 2. Check both changepoints detected within +-1 interval (6 hours) and classified properly
  const cps = report.verdict.changepoint.allChangepoints;
  assert.ok(cps.length >= 2, `expected >=2 changepoints, got ${JSON.stringify(cps)}`);
  const shrinkCp = cps.find((c) => c.kind === "pool_shrink");
  const weightCp = cps.find((c) => c.kind === "weight_shift");
  assert.ok(shrinkCp, "expected pool_shrink changepoint");
  assert.ok(weightCp, "expected weight_shift changepoint");
  assert.ok(
    Math.abs(shrinkCp!.tsMs - day15Ts) <= 12 * hourMs,
    `shrinkCp ts diff=${(shrinkCp!.tsMs - day15Ts) / hourMs}h`
  );
  assert.ok(
    Math.abs((shrinkCp!.magnitudePct ?? 0) - 18) <= 4,
    `shrink magnitude=${shrinkCp!.magnitudePct}%`
  );
  assert.ok(
    Math.abs(weightCp!.tsMs - day22Ts) <= 12 * hourMs,
    `weightCp ts diff=${(weightCp!.tsMs - day22Ts) / hourMs}h`
  );

  // 3. Check events & cycle boundaries
  assert.ok(report.events.some((e) => e.kind === "early_reset"), "missing early_reset event");
  assert.ok(report.events.some((e) => e.kind === "normal_reset"), "missing normal_reset event");
  assert.ok(report.events.some((e) => e.kind === "non_reset_rebound"), "missing non_reset_rebound event");
  assert.ok(report.cycles.length >= 4, `expected >=4 cycles across resets, got ${report.cycles.length}`);
  assert.ok(
    report.intervals.some((iv) => iv.flags.includes("straddling_call") && !iv.isClean),
    "straddling interval must be excluded from clean fit"
  );
  assert.equal(report.meta.optimalLagAnalysis.bestLagSec, 30);

  // 4. Verify CSV & JSON export
  const csv = serializeAuditCsv(report);
  assert.ok(csv.startsWith("\uFEFFinterval_id,"));
  assert.ok(csv.includes("+08:00"));
  const parsedJson = JSON.parse(serializeAuditJson(report));
  assert.equal(parsedJson.verdict.code, report.verdict.code);
});

test("Missing cross-device logs (20% unobserved drops) prevents false pool_shrink verdict", () => {
  const rng = makeRng(777);
  const baseMs = Date.UTC(2026, 10, 1, 0, 0, 0);
  const hourMs = 3_600_000;
  const snapshots: BucketSnapshotRow[] = [];
  const calls: AuditLedgerCall[] = [];
  let rem = 1.0;
  const resetMs = baseMs + 7 * 24 * hourMs;

  const push = (tsMs: number, frac: number, dev: string) => {
    snapshots.push({
      snapshotId: snapshots.length + 1,
      capturedAtMs: tsMs,
      latencyMs: 4000,
      status: "ok",
      groupKey: "gemini",
      groupName: "Gemini Models",
      bucketId: "gemini-weekly",
      window: "weekly",
      remainingFraction: frac,
      resetTimeMs: resetMs,
      resetTimeIso: new Date(resetMs).toISOString(),
      models: ["Gemini 4 Neon"],
      deviceHash: dev,
      accountLabel: "acct-a",
      planLabel: "pro",
    });
  };

  push(baseMs, rem, "dev-a");

  for (let i = 1; i <= 30; i += 1) {
    const prevTs = snapshots[snapshots.length - 1].capturedAtMs;
    const currTs = baseMs + i * 4 * hourMs;
    const isUnobservedOnOtherDevice = i >= 18 && i <= 26; // 9 intervals (~30% of drop) missing locally

    const uncached = 80_000 + Math.round(rng() * 40_000);
    const cached = 500_000;
    const visOut = 10_000;
    const drop = (uncached * 0.005 + cached * 0.0005 + visOut * 0.03) / 1_000_000;

    if (!isUnobservedOnOtherDevice) {
      calls.push({
        cid: `c-${i}`,
        gidx: i,
        model: "Gemini 4 Neon (High)",
        modelFamily: "Gemini 4 Neon",
        quotaGroup: "gemini",
        sourceType: "generation",
        uncached,
        cached,
        totalIn: uncached + cached,
        output: visOut,
        visibleOutput: visOut,
        thinking: 0,
        ts: (prevTs + currTs) / 2000 - 10,
        doneTs: (prevTs + currTs) / 2000,
        dedupKey: `k-${i}`,
        isSubagent: false,
      });
    }

    rem = Math.max(0.05, rem - drop);
    push(currTs, rem, isUnobservedOnOtherDevice ? "dev-b" : "dev-a");
  }

  const report = runQuotaAudit(snapshots, calls, { ...DEFAULT_PROFILE, settlementLagSec: 0 }, []);
  assert.equal(report.verdict.code, "incomplete_logs");
  assert.ok(report.verdict.closureRatio < 0.85, `expected closureRatio < 0.85, got ${report.verdict.closureRatio}`);
  assert.ok(report.events.some((e) => e.kind === "unobserved_leakage"));
});

test("Integer-rounded quota source triggers integer_coarse merging mode", () => {
  const baseMs = Date.UTC(2026, 10, 5, 0, 0, 0);
  const hourMs = 3_600_000;
  const resetMs = baseMs + 7 * 24 * hourMs;
  const snapshots: BucketSnapshotRow[] = [];
  const calls: AuditLedgerCall[] = [];

  // 12 intervals with 1% integer drops -> should merge into >=5% chunks
  const fracs = [1.0, 0.99, 0.98, 0.97, 0.96, 0.95, 0.94, 0.93, 0.92, 0.91, 0.90, 0.89, 0.88];
  for (let i = 0; i < fracs.length; i += 1) {
    const tsMs = baseMs + i * hourMs;
    snapshots.push({
      snapshotId: i + 1,
      capturedAtMs: tsMs,
      latencyMs: 3000,
      status: "ok",
      groupKey: "gemini",
      groupName: "Gemini Models",
      bucketId: "gemini-weekly",
      window: "weekly",
      remainingFraction: fracs[i],
      resetTimeMs: resetMs,
      resetTimeIso: new Date(resetMs).toISOString(),
      models: ["Gemini 4 Hydrogen"],
      deviceHash: "dev-int",
      accountLabel: "acct-a",
      planLabel: "pro",
    });
    if (i > 0) {
      calls.push({
        cid: "c-int",
        gidx: i,
        model: "Gemini 4 Hydrogen (High)",
        modelFamily: "Gemini 4 Hydrogen",
        quotaGroup: "gemini",
        sourceType: "generation",
        uncached: 100_000,
        cached: 400_000,
        totalIn: 500_000,
        output: 8_000,
        visibleOutput: 8_000,
        thinking: 0,
        ts: tsMs / 1000 - 100,
        doneTs: tsMs / 1000 - 60,
        dedupKey: `int-${i}`,
        isSubagent: false,
      });
    }
  }

  const report = runQuotaAudit(snapshots, calls, { ...DEFAULT_PROFILE, settlementLagSec: 0 }, []);
  assert.equal(report.meta.dataPrecisionMode, "integer_coarse");
  assert.ok(report.intervals.some((iv) => iv.flags.includes("integer_merged") && iv.deltaFrac >= 0.049));
});

test("AntigravityAnalyzer.getAuditLedgerCalls deduplicates across DBs, separates visibleOutput from thinking, uses doneTs, and assigns model to /compact", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ledger-test-"));
  const convDir = path.join(tmpHome, "conversations");
  fs.mkdirSync(convDir, { recursive: true });

  const makeConvDb = (cid: string, respId: string) => {
    const db = new DatabaseSync(path.join(convDir, `${cid}.db`));
    db.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    `);

    const tStart = 1_796_500_000;
    const tDone = tStart + 45;
    const stepMeta = concatBytes([
      pbFieldBytes(1, pbTimestampMsg(tStart)),
      pbFieldBytes(7, pbTimestampMsg(tDone)),
      pbFieldBytes(9, pbFieldStr(7, "bot-1")),
    ]);
    db.prepare("INSERT INTO steps VALUES (0, 15, 3, ?)").run(stepMeta);

    const compactMeta = concatBytes([
      pbFieldBytes(1, pbTimestampMsg(tDone + 10)),
      pbFieldBytes(7, pbTimestampMsg(tDone + 25)),
      pbFieldBytes(9, concatBytes([pbFieldVarint(2, 50_000), pbFieldVarint(3, 1_500)])),
    ]);
    db.prepare("INSERT INTO steps VALUES (1, 23, 3, ?)").run(compactMeta);

    const m4 = concatBytes([
      pbFieldVarint(2, 20_000),
      pbFieldVarint(3, 5_000), // total output = 5000 (includes 3200 thinking)
      pbFieldVarint(5, 80_000),
      pbFieldStr(7, "bot-1"),
      pbFieldVarint(9, 3_200), // thinking
      pbFieldStr(11, respId),
    ]);
    const kv = concatBytes([pbFieldStr(1, "last_step_index"), pbFieldStr(2, "0")]);
    const m1 = concatBytes([pbFieldStr(21, "Claude Opus 5.5 (High)"), pbFieldBytes(20, kv), pbFieldBytes(4, m4)]);
    const top = pbFieldBytes(1, m1);
    db.prepare("INSERT INTO gen_metadata VALUES (0, ?)").run(top);
    db.close();
  };

  makeConvDb("conv-orig", "shared-resp-123");
  makeConvDb("conv-clone", "shared-resp-123"); // duplicate call across cloned conversation

  try {
    const analyzer = new AntigravityAnalyzer({ antigravityHome: tmpHome });
    const ledger = analyzer.getAuditLedgerCalls({
      startSec: 1_796_499_000,
      endSec: 1_796_501_000,
      includeSubagents: true,
    });

    // 1 deduplicated generation + 2 compactions (unique step keys)
    const gens = ledger.filter((c) => c.sourceType === "generation");
    const compacts = ledger.filter((c) => c.sourceType === "compaction");
    assert.equal(gens.length, 1);
    assert.equal(gens[0].quotaGroup, "3p");
    assert.equal(gens[0].visibleOutput, 1_800);
    assert.equal(gens[0].thinking, 3_200);
    assert.equal(gens[0].doneTs - gens[0].ts, 45);
    assert.equal(compacts.length, 2);
    assert.equal(compacts[0].model, "Claude Opus 5.5 (High)");
    assert.equal(compacts[0].quotaGroup, "3p");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("QuotaCollector enforces rate-limit backoff and parses sentinel 5h bucket accurately", async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "agy-col-test-"));
  try {
    const store = new QuotaStore(tmpData, { deviceHash: "testdev123" });
    let now = 1_796_500_000_000;
    let shouldFail = true;

    const collector = new QuotaCollector(store, {
      nowMs: () => now,
      activeIntervalMs: 60_000,
      warmIntervalMs: 120_000,
      idleIntervalMs: 300_000,
      forceGuardMs: 1_000,
      fetcher: async () => {
        if (shouldFail) {
          throw new Error("HTTP 429 RESOURCE_EXHAUSTED: rate limit exceeded");
        }
        return {
          stdout: JSON.stringify({
            status: "SUCCESS",
            command: {
              data: {
                groups: [
                  {
                    name: "Gemini Models",
                    description: "Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen",
                    buckets: [
                      {
                        id: "gemini-weekly",
                        window: "weekly",
                        remaining_fraction: 0.9123456,
                        reset_time: "2026-12-13T00:00:00Z",
                      },
                      {
                        id: "gemini-5h",
                        window: "5h",
                        remaining_fraction: 1,
                        reset_time: "1970-01-01T00:00:00Z",
                      },
                    ],
                  },
                ],
              },
            },
          }),
        };
      },
    });

    const errRes = await collector.collectNow({ force: false });
    assert.equal(errRes.collected, false);
    assert.equal(errRes.status, "rate_limited");
    assert.equal(computeBackoffMs(1, true), 300_000);

    // Non-forced poll during backoff must be skipped
    now += 10_000;
    const blockedRes = await collector.collectNow({ force: false });
    assert.equal(blockedRes.collected, false);
    assert.equal(blockedRes.reason, "backoff");

    // Forced manual refresh bypasses backoff after guardMs
    shouldFail = false;
    const okRes = await collector.collectNow({ force: true });
    assert.equal(okRes.collected, true);
    assert.equal(okRes.buckets?.length, 2);
    assert.equal(okRes.buckets?.[1].resetTimeMs, 0);

    const rows = store.queryBucketSnapshots();
    assert.equal(rows.length, 2);
    assert.ok(Math.abs(rows[0].remainingFraction - 0.9123456) < 1e-9);
    store.close();
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test("Dual-process SQLite WAL single-writer lease prevents duplicate polls and SQLITE_BUSY", async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "agy-dual-proc-"));
  const store = new QuotaStore(tmpData);
  store.close();

  const workerPath = path.join(tmpData, "dual-worker.mjs");
  const storeDist = path.resolve("dist/server.mjs");
  assert.ok(fs.existsSync(storeDist), "dist/server.mjs must be built before test");

  // Run two independent processes directly using Node + QuotaStore compiled logic via a tiny esbuild helper or inline sqlite lease check against QuotaStore schema
  const workerScript = `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(${JSON.stringify(path.join(tmpData, "quota_audit.db"))});
    db.exec("PRAGMA busy_timeout = 5000;");
    let wins = 0, skips = 0, busy = 0;
    for (let i = 0; i < 8; i++) {
      const now = Date.now();
      try {
        db.exec("BEGIN IMMEDIATE");
        const row = db.prepare("SELECT owner_pid, leased_until_ms, last_poll_ms FROM collector_lease WHERE id = 1").get();
        if ((row.leased_until_ms > now && row.owner_pid !== process.pid) || (row.last_poll_ms > 0 && now - row.last_poll_ms < 250)) {
          db.exec("COMMIT");
          skips++;
        } else {
          db.prepare("UPDATE collector_lease SET owner_pid = ?, leased_until_ms = ? WHERE id = 1").run(process.pid, now + 1000);
          db.exec("COMMIT");
          await new Promise(r => setTimeout(r, 40));
          const done = Date.now();
          db.exec("BEGIN IMMEDIATE");
          db.prepare("INSERT INTO raw_snapshots (captured_at_ms, latency_ms, status, error_code, device_hash, account_label, plan_label, raw_json) VALUES (?, 40, 'ok', '', 'dev', 'a', 'p', '{}')").run(done);
          db.prepare("UPDATE collector_lease SET leased_until_ms = 0, last_poll_ms = ? WHERE id = 1").run(done);
          db.exec("COMMIT");
          wins++;
        }
      } catch (e) {
        try { db.exec("ROLLBACK"); } catch {}
        busy++;
      }
      await new Promise(r => setTimeout(r, 60));
    }
    db.close();
    console.log(JSON.stringify({ wins, skips, busy }));
  `;
  fs.writeFileSync(workerPath, workerScript);

  try {
    const [p1, p2] = await Promise.all([
      execFileAsync(process.execPath, ["--no-warnings", workerPath], { encoding: "utf-8" }),
      execFileAsync(process.execPath, ["--no-warnings", workerPath], { encoding: "utf-8" }),
    ]);
    const r1 = JSON.parse(p1.stdout.trim());
    const r2 = JSON.parse(p2.stdout.trim());
    assert.equal(r1.busy + r2.busy, 0);
    assert.ok(r1.wins + r2.wins >= 1 && r1.wins + r2.wins <= 4);
    const verifyStore = new QuotaStore(tmpData);
    assert.equal(verifyStore.getCollectorStatus().totalSnapshots, r1.wins + r2.wins);
    verifyStore.close();
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test("parseAgyUsageJson validates schema strictly", () => {
  assert.throws(() => parseAgyUsageJson("{not json"), /Invalid JSON/);
  assert.throws(() => parseAgyUsageJson(JSON.stringify({ status: "ERROR" })), /status=ERROR/);
});

test("QuotaStore.queryLatestBuckets returns the newest snapshot after >12 snapshots", () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "agy-latest-test-"));
  try {
    const store = new QuotaStore(tmpData, { deviceHash: "dev-1" });
    for (let i = 1; i <= 15; i += 1) {
      store.recordSnapshotAndRelease({
        capturedAtMs: 1_796_500_000_000 + i * 60_000,
        latencyMs: 1000,
        status: "ok",
        errorCode: "",
        rawJson: "{}",
        buckets: [
          {
            groupKey: "gemini",
            groupName: "Gemini Models",
            bucketId: "gemini-weekly",
            window: "weekly",
            remainingFraction: 1 - i * 0.01,
            resetTimeMs: 1_797_100_000_000,
            resetTimeIso: "2026-12-13T00:00:00Z",
            models: ["Gemini 4 Neon"],
          },
        ],
      });
    }
    const latest = store.queryLatestBuckets();
    assert.equal(latest.length, 1);
    assert.ok(Math.abs(latest[0].remainingFraction - 0.85) < 1e-9);
    store.close();
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test("5h bucket resetting to idle sentinel (resetTimeMs=0) classifies as normal_reset, not non_reset_rebound", () => {
  const baseMs = Date.UTC(2026, 11, 1, 0, 0, 0);
  const hourMs = 3_600_000;
  const resetMs = baseMs + 5 * hourMs;
  const snapshots: BucketSnapshotRow[] = [
    {
      snapshotId: 1,
      capturedAtMs: baseMs - hourMs,
      latencyMs: 3000,
      status: "ok",
      groupKey: "3p",
      groupName: "Claude and GPT models",
      bucketId: "3p-5h",
      window: "5h",
      remainingFraction: 0.90,
      resetTimeMs: resetMs,
      resetTimeIso: new Date(resetMs).toISOString(),
      models: ["Claude Opus 5.5"],
      deviceHash: "dev",
      accountLabel: "acct-a",
      planLabel: "pro",
    },
    {
      snapshotId: 2,
      capturedAtMs: baseMs,
      latencyMs: 3000,
      status: "ok",
      groupKey: "3p",
      groupName: "Claude and GPT models",
      bucketId: "3p-5h",
      window: "5h",
      remainingFraction: 0.72,
      resetTimeMs: resetMs,
      resetTimeIso: new Date(resetMs).toISOString(),
      models: ["Claude Opus 5.5"],
      deviceHash: "dev",
      accountLabel: "acct-a",
      planLabel: "pro",
    },
    {
      snapshotId: 3,
      capturedAtMs: resetMs + 60_000,
      latencyMs: 3000,
      status: "ok",
      groupKey: "3p",
      groupName: "Claude and GPT models",
      bucketId: "3p-5h",
      window: "5h",
      remainingFraction: 1,
      resetTimeMs: 0,
      resetTimeIso: "1970-01-01T00:00:00Z",
      models: ["Claude Opus 5.5"],
      deviceHash: "dev",
      accountLabel: "acct-a",
      planLabel: "pro",
    },
  ];
  const report = runQuotaAudit(snapshots, [], DEFAULT_PROFILE, []);
  assert.ok(report.events.some((e) => e.kind === "normal_reset"));
  assert.ok(!report.events.some((e) => e.kind === "non_reset_rebound"));
  assert.equal(report.cycles.length, 2);
});

test("Switching account/plan splits cycles cleanly even under accountFilter='all'", () => {
  const baseMs = Date.UTC(2026, 11, 1, 0, 0, 0);
  const hourMs = 3_600_000;
  const resetMs = baseMs + 7 * 24 * hourMs;
  const mkSnap = (id: number, ts: number, frac: number, acct: string, plan: string): BucketSnapshotRow => ({
    snapshotId: id,
    capturedAtMs: ts,
    latencyMs: 3000,
    status: "ok",
    groupKey: "gemini",
    groupName: "Gemini Models",
    bucketId: "gemini-weekly",
    window: "weekly",
    remainingFraction: frac,
    resetTimeMs: resetMs,
    resetTimeIso: new Date(resetMs).toISOString(),
    models: ["Gemini 4 Neon"],
    deviceHash: "dev",
    accountLabel: acct,
    planLabel: plan,
  });

  const snapshots = [
    mkSnap(1, baseMs, 0.95, "acct-a", "pro"),
    mkSnap(2, baseMs + hourMs, 0.90, "acct-a", "pro"),
    mkSnap(3, baseMs + 2 * hourMs, 0.80, "acct-b", "ultra"),
    mkSnap(4, baseMs + 3 * hourMs, 0.78, "acct-b", "ultra"),
  ];
  const report = runQuotaAudit(snapshots, [], { ...DEFAULT_PROFILE, accountLabel: "acct-b", planLabel: "ultra" }, [
    { id: 1, tsMs: baseMs + 1.5 * hourMs, prevAccount: "acct-a", nextAccount: "acct-b", prevPlan: "pro", nextPlan: "ultra", note: "" },
  ]);
  assert.equal(report.cycles.length, 2);
  assert.equal(report.cycles[0].accountLabel, "acct-b");
  assert.equal(report.cycles[1].accountLabel, "acct-a");
  assert.ok(report.events.some((e) => e.kind === "profile_switch"));
});

test("AntigravityAnalyzer ignores 0-byte -wal and persists parse cache across restarts", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cache-test-"));
  const convDir = path.join(tmpHome, "conversations");
  const cacheDbPath = path.join(tmpHome, "parse_cache.db");
  fs.mkdirSync(convDir, { recursive: true });

  const dbPath = path.join(convDir, "conv-cache-1.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  const tStart = Math.floor(Date.now() / 1000) - 120;
  const stepMeta = concatBytes([
    pbFieldBytes(1, pbTimestampMsg(tStart)),
    pbFieldBytes(7, pbTimestampMsg(tStart + 5)),
    pbFieldBytes(9, pbFieldStr(7, "bot-cache")),
  ]);
  db.prepare("INSERT INTO steps VALUES (0, 15, 3, ?)").run(stepMeta);
  const m4 = concatBytes([
    pbFieldVarint(2, 1000),
    pbFieldVarint(3, 200),
    pbFieldVarint(5, 5000),
    pbFieldStr(7, "bot-cache"),
    pbFieldStr(11, "resp-cache-1"),
  ]);
  const m1 = concatBytes([pbFieldStr(21, "Gemini 4 Neon (High)"), pbFieldBytes(4, m4)]);
  db.prepare("INSERT INTO gen_metadata VALUES (0, ?)").run(pbFieldBytes(1, m1));
  db.close();

  // Create a 0-byte -wal file to simulate read-only SQLite side-effect
  fs.writeFileSync(`${dbPath}-wal`, Buffer.alloc(0));

  try {
    const a1 = new AntigravityAnalyzer({ antigravityHome: tmpHome, cacheDbPath });
    const d1 = a1.getDashboardData({ range: "today" }, AUDIT_BASELINE_PRICING);
    assert.equal(d1.kpi.totalCalls, 1);
    a1.close();

    // Verify 0-byte -wal remained 0 bytes and parse_cache.db recorded the entry
    assert.equal(fs.statSync(`${dbPath}-wal`).size, 0);
    const cacheCheck = new DatabaseSync(cacheDbPath, { readOnly: true });
    const cachedRow = cacheCheck.prepare("SELECT cid, wal_size FROM conv_parse_cache").get() as { cid: string; wal_size: number };
    assert.equal(cachedRow.cid, "conv-cache-1");
    assert.equal(cachedRow.wal_size, 0);
    cacheCheck.close();

    // Second analyzer instance should read directly from parse_cache.db (schema v2 compact) and compute stable dir fingerprint
    const a2 = new AntigravityAnalyzer({ antigravityHome: tmpHome, cacheDbPath });
    const fp1 = a2.getConversationDirFingerprint();
    const d2 = a2.getDashboardData({ range: "today" }, AUDIT_BASELINE_PRICING);
    const fp2 = a2.getConversationDirFingerprint();
    assert.equal(d2.kpi.totalCalls, 1);
    assert.equal(d2.kpi.totalInput, 6000);
    assert.equal(fp1, fp2);
    assert.ok(fp1.startsWith("1:"));
    a2.close();
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("QuotaStore persists separate official quota and local log timestamps, migrates legacy DB, and collector defaults to 1-minute interval even when idle", async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "agy-dual-ts-"));
  try {
    // 1. Create a legacy schema DB without quota_captured_at_ms / local_log_captured_at_ms
    const legacyDb = new DatabaseSync(path.join(tmpData, "quota_audit.db"));
    legacyDb.exec(`
      CREATE TABLE raw_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        captured_at_ms INTEGER NOT NULL,
        latency_ms INTEGER NOT NULL,
        status TEXT NOT NULL,
        error_code TEXT NOT NULL DEFAULT '',
        device_hash TEXT NOT NULL,
        account_label TEXT NOT NULL DEFAULT 'default',
        plan_label TEXT NOT NULL DEFAULT 'default',
        raw_json TEXT NOT NULL
      );
      INSERT INTO raw_snapshots (captured_at_ms, latency_ms, status, error_code, device_hash, raw_json)
      VALUES (1796500000000, 1200, 'ok', '', 'legacydev', '{}');
    `);
    legacyDb.close();

    // 2. Opening QuotaStore migrates cleanly and backfills quota_captured_at_ms
    const store = new QuotaStore(tmpData, { deviceHash: "newdev" });
    const preRows = store.queryRawSnapshots();
    assert.equal(preRows.length, 1);
    assert.equal(preRows[0].quotaCapturedAtMs, 1796500000000);
    assert.equal(preRows[0].localLogCapturedAtMs, 0);

    // 3. Default collector interval is 60_000ms whether active or long idle
    let now = 1_796_500_060_000;
    const collector = new QuotaCollector(store, {
      nowMs: () => now,
      getLastActivityMs: () => now - 3 * 3_600_000, // 3h idle
      getLocalLogSyncMeta: () => ({
        capturedAtMs: now - 3_500,
        latestCallMs: now - 3 * 3_600_000,
      }),
      fetcher: async () => ({
        stdout: JSON.stringify({
          status: "SUCCESS",
          command: {
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  description: "Models: Gemini 4 Neon",
                  buckets: [
                    {
                      id: "gemini-weekly",
                      window: "weekly",
                      remaining_fraction: 0.94,
                      reset_time: "2026-12-13T00:00:00Z",
                    },
                  ],
                },
              ],
            },
          },
        }),
      }),
    });
    assert.equal(collector.computeAdaptiveIntervalMs(now), 60_000);

    const res = await collector.collectNow({ force: false });
    assert.equal(res.collected, true);
    assert.equal(res.quotaCapturedAtMs, now);
    assert.equal(res.localLogCapturedAtMs, now - 3_500);

    const latestRaw = store.queryRawSnapshots()[0];
    assert.equal(latestRaw.quotaCapturedAtMs, now);
    assert.equal(latestRaw.localLogCapturedAtMs, now - 3_500);
    assert.equal(latestRaw.localLogLatestCallMs, now - 3 * 3_600_000);

    const latestBuckets = store.queryLatestBuckets();
    assert.equal(latestBuckets[0].quotaCapturedAtMs, now);
    assert.equal(latestBuckets[0].localLogCapturedAtMs, now - 3_500);
    store.close();
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test("Rolling 15m/1h/6h/24h capacity enforces strict >=5% net-drop threshold and never crosses resets", () => {
  const baseMs = Date.UTC(2026, 11, 5, 0, 0, 0);
  const resetMs = baseMs + 7 * 24 * 3_600_000;
  const snapshots: BucketSnapshotRow[] = [];
  const calls: AuditLedgerCall[] = [];

  // Timeline anchored at anchorMs = baseMs + 10h:
  // - -24h..0h prior reset at baseMs + 2h (so 24h window only covers inside current cycle after reset!)
  // - 15m drop: 1.2% (< 5% -> insufficient_net_drop, null capacity)
  // - 1h drop: 6.0% (>= 5% -> conclusive, $200/0.06? wait let's match exact baselineUsd!)
  // - 6h drop: 12.0% (>= 5% -> conclusive)
  const addSnap = (tsMs: number, frac: number, rMs = resetMs) => {
    snapshots.push({
      snapshotId: snapshots.length + 1,
      capturedAtMs: tsMs,
      quotaCapturedAtMs: tsMs,
      localLogCapturedAtMs: tsMs + 1500,
      latencyMs: 3000,
      status: "ok",
      groupKey: "gemini",
      groupName: "Gemini Models",
      bucketId: "gemini-weekly",
      window: "weekly",
      remainingFraction: frac,
      resetTimeMs: rMs,
      resetTimeIso: new Date(rMs).toISOString(),
      models: ["Gemini 4 Neon"],
      deviceHash: "dev-roll",
      accountLabel: "acct-a",
      planLabel: "pro",
    });
  };

  // Previous cycle before reset at +2h
  addSnap(baseMs + 30 * 60_000, 0.40, baseMs + 2 * 3_600_000);
  // New cycle starts at +2h with 1.00
  const cStart = baseMs + 2 * 3_600_000;
  addSnap(cStart, 1.00, resetMs);

  // Between +2h and +9h (before anchorMs - 1h), drop 0.06 (6%) with $12 local USD => full pool $200
  const addCall = (doneMs: number, uncachedTokens: number) => {
    // Gemini 4 Hydrogen (High) input = $1.25 / 1M => 800_000 uncached = $1.00
    calls.push({
      cid: "conv-roll",
      gidx: calls.length + 1,
      model: "Gemini 4 Hydrogen (High)",
      modelFamily: "Gemini 4 Hydrogen",
      quotaGroup: "gemini",
      sourceType: "generation",
      uncached: uncachedTokens,
      cached: 0,
      totalIn: uncachedTokens,
      output: 0,
      visibleOutput: 0,
      thinking: 0,
      ts: doneMs / 1000 - 10,
      doneTs: doneMs / 1000,
      dedupKey: `roll-${calls.length + 1}`,
      isSubagent: false,
    });
  };

  // +4h..+8h55m: 6 intervals each dropping 0.01 with $2.00 (1_600_000 uncached) -> total 0.06, $12
  for (let i = 1; i <= 6; i += 1) {
    const tPrev = cStart + (i === 1 ? 0 : (i - 1) * 60 * 60_000);
    const tCurr = cStart + i * 60 * 60_000;
    addCall((tPrev + tCurr) / 2, 1_600_000);
    addSnap(tCurr, 1.0 - i * 0.01, resetMs);
  }
  // Now at cStart + 6h = +8h (remaining 0.94). Let anchor = cStart + 8h (+10h from baseMs)
  const anchorMs = cStart + 8 * 3_600_000;
  // +9h (anchor - 1h): remaining 0.94
  addSnap(anchorMs - 60 * 60_000, 0.94, resetMs);
  // +9h..+9h45m: drop 0.048 with $9.60
  addCall(anchorMs - 30 * 60_000, 7_680_000);
  addSnap(anchorMs - 15 * 60_000, 0.892, resetMs);
  // +9h45m..+10h (15m window): drop 0.012 (< 5%) with $2.40
  addCall(anchorMs - 5 * 60_000, 1_920_000);
  addSnap(anchorMs, 0.880, resetMs);

  const report = runQuotaAudit(snapshots, calls, { ...DEFAULT_PROFILE, settlementLagSec: 0 }, [], {
    nowMs: anchorMs,
    localLogCapturedAtMs: anchorMs + 2000,
  });

  const win15m = report.rollingCapacities.find((r) => r.bucketId === "gemini-weekly" && r.windowKey === "15m");
  const win1h = report.rollingCapacities.find((r) => r.bucketId === "gemini-weekly" && r.windowKey === "1h");
  const win6h = report.rollingCapacities.find((r) => r.bucketId === "gemini-weekly" && r.windowKey === "6h");
  const win24h = report.rollingCapacities.find((r) => r.bucketId === "gemini-weekly" && r.windowKey === "24h");

  assert.ok(win15m && win1h && win6h && win24h);
  // 15m: 1.2% < 5% -> must NOT output deterministic capacity
  assert.equal(win15m.conclusionStatus, "insufficient_net_drop");
  assert.equal(win15m.meetsMinDropThreshold, false);
  assert.equal(win15m.estimatedFullPoolUsd, null);
  assert.equal(win15m.usdPer1Pct, null);

  // 1h: 6.0% >= 5% -> $12.00 / 0.06 = $200.00
  assert.equal(win1h.conclusionStatus, "conclusive");
  assert.ok(Math.abs(win1h.netDropPct - 6.0) < 0.01);
  assert.ok(Math.abs(win1h.estimatedFullPoolUsd! - 200) < 1);

  // 6h and 24h must NOT cross reset at cStart and both give $200
  assert.equal(win6h.conclusionStatus, "conclusive");
  assert.equal(win24h.conclusionStatus, "conclusive");
  assert.ok(Math.abs(win24h.netDropPct - 12.0) < 0.01);
  assert.ok(Math.abs(win24h.estimatedFullPoolUsd! - 200) < 1);
  assert.equal(report.meta.timestamps.officialQuotaCapturedAtMs, anchorMs);
  assert.equal(report.meta.timestamps.localLogCapturedAtMs, anchorMs + 2000);
});

test("Global verdict and cycle suppress deterministic capacity when cumulative net drop is below 5%", () => {
  const baseMs = Date.UTC(2026, 11, 5, 10, 0, 0);
  const resetMs = baseMs + 7 * 24 * 3_600_000;
  const snapshots: BucketSnapshotRow[] = [];
  const calls: AuditLedgerCall[] = [];

  // 6 clean intervals totaling only 3.0% net drop (< 5% threshold)
  for (let i = 0; i <= 6; i += 1) {
    const tsMs = baseMs + i * 600_000;
    snapshots.push({
      snapshotId: i + 1,
      capturedAtMs: tsMs,
      latencyMs: 2500,
      status: "ok",
      groupKey: "gemini",
      groupName: "Gemini Models",
      bucketId: "gemini-weekly",
      window: "weekly",
      remainingFraction: 1.0 - i * 0.005,
      resetTimeMs: resetMs,
      resetTimeIso: new Date(resetMs).toISOString(),
      models: ["Gemini 4 Neon"],
      deviceHash: "dev-small",
      accountLabel: "acct-a",
      planLabel: "pro",
    });
    if (i > 0) {
      calls.push({
        cid: "conv-small",
        gidx: i,
        model: "Gemini 4 Neon (High)",
        modelFamily: "Gemini 4 Neon",
        quotaGroup: "gemini",
        sourceType: "generation",
        uncached: 800_000,
        cached: 0,
        totalIn: 800_000,
        output: 0,
        visibleOutput: 0,
        thinking: 0,
        ts: tsMs / 1000 - 300,
        doneTs: tsMs / 1000 - 200,
        dedupKey: `small-${i}`,
        isSubagent: false,
      });
    }
  }

  const report = runQuotaAudit(snapshots, calls, { ...DEFAULT_PROFILE, settlementLagSec: 0 }, []);
  assert.equal(report.verdict.code, "insufficient_data");
  assert.equal(report.verdict.currentPoolUsd, null);
  assert.equal(report.verdict.baselinePoolUsd, null);
  assert.ok(report.verdict.netDropPct < 5);
  assert.equal(report.verdict.sampleConfidence, "insufficient");
  assert.equal(report.cycles[0].meetsMinDropThreshold, false);
  assert.equal(report.cycles[0].estimatedFullPoolUsd, null);
});

test("Multi-minute time offset (120s) between calls and quota drop is detected", () => {
  const baseMs = Date.UTC(2026, 11, 5, 12, 0, 0);
  const resetMs = baseMs + 7 * 24 * 3_600_000;
  const snapshots: BucketSnapshotRow[] = [];
  const calls: AuditLedgerCall[] = [];
  const rng = makeRng(9191);

  let rem = 1.0;
  snapshots.push({
    snapshotId: 1,
    capturedAtMs: baseMs,
    latencyMs: 2000,
    status: "ok",
    groupKey: "gemini",
    groupName: "Gemini Models",
    bucketId: "gemini-weekly",
    window: "weekly",
    remainingFraction: rem,
    resetTimeMs: resetMs,
    resetTimeIso: new Date(resetMs).toISOString(),
    models: ["Gemini 4 Neon"],
    deviceHash: "dev-lag",
    accountLabel: "acct-a",
    planLabel: "pro",
  });

  // 1-minute snapshots over 16 minutes; call runs at [m-1..m] - 120s (centered at snapMs - 145s)
  for (let m = 1; m <= 16; m += 1) {
    const snapMs = baseMs + m * 60_000;
    const uncached = Math.round(400_000 + rng() * 1_600_000);
    // Drop is attributed 120s later: call inside ((m-1)*60s - 120s, m*60s - 120s] settles in snap at m*60s
    const callDoneMs = snapMs - 145_000;
    if (m >= 3) {
      calls.push({
        cid: "conv-lag120",
        gidx: m,
        model: "Gemini 4 Neon (High)",
        modelFamily: "Gemini 4 Neon",
        quotaGroup: "gemini",
        sourceType: "generation",
        uncached,
        cached: 0,
        totalIn: uncached,
        output: 0,
        visibleOutput: 0,
        thinking: 0,
        ts: callDoneMs / 1000 - 10,
        doneTs: callDoneMs / 1000,
        dedupKey: `lag120-${m}`,
        isSubagent: false,
      });
    }
    const priorCall = calls.find((c) => Math.abs(c.doneTs * 1000 - (snapMs - 145_000)) < 5000);
    const drop = priorCall ? (priorCall.uncached / 800_000) * 0.005 : 0;
    rem = Math.max(0.1, rem - drop);
    snapshots.push({
      snapshotId: m + 1,
      capturedAtMs: snapMs,
      latencyMs: 2000,
      status: "ok",
      groupKey: "gemini",
      groupName: "Gemini Models",
      bucketId: "gemini-weekly",
      window: "weekly",
      remainingFraction: rem,
      resetTimeMs: resetMs,
      resetTimeIso: new Date(resetMs).toISOString(),
      models: ["Gemini 4 Neon"],
      deviceHash: "dev-lag",
      accountLabel: "acct-a",
      planLabel: "pro",
    });
  }

  const report = runQuotaAudit(snapshots, calls, { ...DEFAULT_PROFILE, settlementLagSec: 120 }, []);
  assert.equal(report.timeOffsetAnalysis.bestCorrelationLagSec, 120);
  assert.ok(report.timeOffsetAnalysis.bestCorrelationR !== null && report.timeOffsetAnalysis.bestCorrelationR > 0.95);
  assert.ok(report.timeOffsetAnalysis.sampleCount >= 8);
});

test("Post-stop delayed deduction is detected when 1m snapshots continue after calls stop", () => {
  const baseMs = Date.UTC(2026, 11, 5, 14, 0, 0);
  const resetMs = baseMs + 7 * 24 * 3_600_000;
  const calls: AuditLedgerCall[] = [
    {
      cid: "conv-poststop",
      gidx: 1,
      model: "Gemini 4 Neon (High)",
      modelFamily: "Gemini 4 Neon",
      quotaGroup: "gemini",
      sourceType: "generation",
      uncached: 2_000_000,
      cached: 0,
      totalIn: 2_000_000,
      output: 50_000,
      visibleOutput: 50_000,
      thinking: 0,
      ts: baseMs / 1000 - 30,
      doneTs: baseMs / 1000, // Last call finished at baseMs (t = 0)
      dedupKey: "ps-1",
      isSubagent: false,
    },
  ];

  // Snapshots at +1m (no drop yet), +2m (still flat), +3m (delayed 1.2% drop!), +4m (flat again)
  const fracs = [0.90, 0.90, 0.888, 0.888];
  const snapshots: BucketSnapshotRow[] = fracs.map((f, idx) => {
    const tsMs = baseMs + (idx + 1) * 60_000;
    return {
      snapshotId: idx + 1,
      capturedAtMs: tsMs,
      quotaCapturedAtMs: tsMs,
      localLogCapturedAtMs: tsMs,
      latencyMs: 2000,
      status: "ok",
      groupKey: "gemini",
      groupName: "Gemini Models",
      bucketId: "gemini-weekly",
      window: "weekly",
      remainingFraction: f,
      resetTimeMs: resetMs,
      resetTimeIso: new Date(resetMs).toISOString(),
      models: ["Gemini 4 Neon"],
      deviceHash: "dev-ps",
      accountLabel: "acct-a",
      planLabel: "pro",
    };
  });

  const report = runQuotaAudit(snapshots, calls, { ...DEFAULT_PROFILE, settlementLagSec: 180 }, [], {
    nowMs: baseMs + 5 * 60_000,
    localLogCapturedAtMs: baseMs + 5 * 60_000,
  });

  assert.equal(report.postStopObservation.isCurrentlyIdle, true);
  assert.equal(report.postStopObservation.snapshotsAfterLastCall, 4);
  assert.equal(report.postStopObservation.delayedDeductionDetected, true);
  assert.equal(report.postStopObservation.events.length, 1);
  assert.equal(report.postStopObservation.events[0].delayAfterStopSec, 180);
  assert.ok(Math.abs(report.postStopObservation.totalDelayedDropPct - 1.2) < 0.01);
  assert.ok(report.events.some((e) => e.kind === "post_stop_delayed_deduction"));
});

test("computeFastQuotaSummary computes day-based net burn rate (no bounce inflation or hourly extrapolation), todayUsedPct, runway, suggested daily %, token conversion, and idle 5h sentinel", () => {
  const hourMs = 3_600_000;
  // Use local 14:00 so todayMidnight is cleanly 14h before nowMs
  const nowDate = new Date(2026, 11, 14, 14, 0, 0);
  const nowMs = nowDate.getTime();
  const midnightMs = new Date(2026, 11, 14, 0, 0, 0).getTime();
  const resetWeeklyMs = nowMs + 4 * 24 * hourMs; // 4 days left => 3 days elapsed in 7d cycle

  // 1) Multi-day heavy usage: remaining 40% (used 60% over 3 days => 20%/day), suggested = 40%/4d = 10%/day => will_deplete!
  // At 24h ago: 0.72 -> now: 0.40 (recent24hNetDropPct = 32%). At local midnight: 0.55 -> now: 0.40 (todayUsedPct = 15%).
  const geminiWeeklyPoints = [
    { capturedAtMs: nowMs - 30 * hourMs, remainingFraction: 0.76, resetTimeMs: resetWeeklyMs },
    { capturedAtMs: nowMs - 24 * hourMs, remainingFraction: 0.72, resetTimeMs: resetWeeklyMs },
    { capturedAtMs: midnightMs - 60_000, remainingFraction: 0.55, resetTimeMs: resetWeeklyMs },
    { capturedAtMs: midnightMs + 2 * hourMs, remainingFraction: 0.50, resetTimeMs: resetWeeklyMs },
    // Pre-deduction bounce: 0.50 -> 0.45 -> 0.50 should NOT inflate net consumption
    { capturedAtMs: midnightMs + 3 * hourMs, remainingFraction: 0.45, resetTimeMs: resetWeeklyMs },
    { capturedAtMs: midnightMs + 3 * hourMs + 60_000, remainingFraction: 0.50, resetTimeMs: resetWeeklyMs },
    { capturedAtMs: nowMs, remainingFraction: 0.40, resetTimeMs: resetWeeklyMs },
  ];

  // 2) Day-1 intraday usage (reset 4h ago, used 5% today with bounces) => must report 5%/day (NOT 30%/day!)
  const intradayResetMs = nowMs - 4 * hourMs + 7 * 24 * hourMs;
  const pWeeklyPoints = [
    { capturedAtMs: nowMs - 6 * hourMs, remainingFraction: 0.15, resetTimeMs: nowMs - 4 * hourMs },
    { capturedAtMs: nowMs - 4 * hourMs, remainingFraction: 1.0, resetTimeMs: intradayResetMs },
    { capturedAtMs: nowMs - 3 * hourMs, remainingFraction: 0.99, resetTimeMs: intradayResetMs },
    { capturedAtMs: nowMs - 2 * hourMs, remainingFraction: 0.97, resetTimeMs: intradayResetMs },
    { capturedAtMs: nowMs - 2 * hourMs + 60_000, remainingFraction: 0.985, resetTimeMs: intradayResetMs },
    { capturedAtMs: nowMs, remainingFraction: 0.95, resetTimeMs: intradayResetMs },
  ];

  const summary = computeFastQuotaSummary(
    {
      latestCapturedAtMs: nowMs,
      officialQuotaCapturedAtMs: nowMs,
      lastLatencyMs: 3200,
      lastError: "",
      consecutiveFailures: 0,
      buckets: [
        {
          bucketId: "gemini-weekly",
          groupKey: "gemini",
          groupName: "Gemini Models",
          window: "weekly",
          remainingFraction: 0.4,
          resetTimeMs: resetWeeklyMs,
          resetTimeIso: new Date(resetWeeklyMs).toISOString(),
          capturedAtMs: nowMs,
          points: geminiWeeklyPoints,
        },
        {
          bucketId: "3p-weekly",
          groupKey: "3p",
          groupName: "Claude and GPT",
          window: "weekly",
          remainingFraction: 0.95,
          resetTimeMs: intradayResetMs,
          resetTimeIso: new Date(intradayResetMs).toISOString(),
          capturedAtMs: nowMs,
          points: pWeeklyPoints,
        },
        {
          bucketId: "3p-5h",
          groupKey: "3p",
          groupName: "Claude and GPT",
          window: "5h",
          remainingFraction: 1,
          resetTimeMs: 0,
          resetTimeIso: "1970-01-01T00:00:00Z",
          capturedAtMs: nowMs,
          points: [{ capturedAtMs: nowMs, remainingFraction: 1, resetTimeMs: 0 }],
        },
      ],
    },
    {
      gemini: { tokens24h: 32_000_000, tokensCycle7d: 60_000_000 },
      "3p": { tokens24h: 5_000_000, tokensCycle7d: 5_000_000 },
    },
    nowMs
  );

  const gCard = summary.buckets.find((b) => b.bucketId === "gemini-weekly")!;
  assert.equal(gCard.runwayStatus, "will_deplete");
  assert.equal(gCard.willLastUntilReset, false);
  assert.ok(Math.abs(gCard.effectiveRatePctPerDay - 20) < 0.1);
  assert.ok(Math.abs(gCard.todayUsedPct - 15) < 0.1);
  assert.ok(Math.abs(gCard.recent24hNetDropPct - 32) < 0.1);
  assert.ok(Math.abs(gCard.suggestedDailyPct - 10) < 0.1);
  assert.ok(gCard.estimatedTokensPer1Pct !== null && Math.abs(gCard.estimatedTokensPer1Pct - 1_000_000) < 10_000);
  assert.ok(gCard.suggestedDailyTokens !== null && Math.abs(gCard.suggestedDailyTokens - 10_000_000) < 150_000);

  const pCard = summary.buckets.find((b) => b.bucketId === "3p-weekly")!;
  assert.equal(pCard.runwayStatus, "safe");
  assert.equal(pCard.willLastUntilReset, true);
  assert.equal(pCard.rateSource, "today");
  assert.ok(Math.abs(pCard.effectiveRatePctPerDay - 5) < 0.05);
  assert.ok(Math.abs(pCard.todayUsedPct - 5) < 0.05);

  const p5h = summary.buckets.find((b) => b.bucketId === "3p-5h")!;
  assert.equal(p5h.isIdle5hSentinel, true);
  assert.equal(p5h.runwayStatus, "idle");
});

test("AntigravityAnalyzer.getFastTokenSummary matches getDashboardData 100%, persists rollup across restarts, and updates incrementally on DB edit/delete", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-rollup-test-"));
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "agy-rollup-data-"));
  const convDir = path.join(tmpHome, "conversations");
  fs.mkdirSync(convDir, { recursive: true });

  const nowSec = Math.floor(Date.now() / 1000);

  const writeConvDb = (cid: string, callsSpec: Array<{ respId: string; ts: number; model: string; uncached: number; cached: number; out: number; think: number }>) => {
    const db = new DatabaseSync(path.join(convDir, `${cid}.db`));
    db.exec(`
      CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      DELETE FROM steps;
      DELETE FROM gen_metadata;
    `);
    callsSpec.forEach((spec, idx) => {
      const stepMeta = concatBytes([
        pbFieldBytes(1, pbTimestampMsg(spec.ts)),
        pbFieldBytes(7, pbTimestampMsg(spec.ts + 5)),
        pbFieldBytes(9, pbFieldStr(7, `bot-${cid}-${idx}`)),
      ]);
      db.prepare("INSERT INTO steps VALUES (?, 15, 3, ?)").run(idx, stepMeta);

      const m4 = concatBytes([
        pbFieldVarint(2, spec.uncached),
        pbFieldVarint(3, spec.out),
        pbFieldVarint(5, spec.cached),
        pbFieldStr(7, `bot-${cid}-${idx}`),
        pbFieldVarint(9, spec.think),
        pbFieldStr(11, spec.respId),
      ]);
      const kv = concatBytes([pbFieldStr(1, "last_step_index"), pbFieldStr(2, String(idx))]);
      const m1 = concatBytes([pbFieldStr(21, spec.model), pbFieldBytes(20, kv), pbFieldBytes(4, m4)]);
      db.prepare("INSERT INTO gen_metadata VALUES (?, ?)").run(idx, pbFieldBytes(1, m1));
    });
    db.close();
  };

  // conv-1: original conversation (earlier)
  writeConvDb("conv-1", [
    { respId: "r-1", ts: nowSec - 3600, model: "Gemini 4 Neon (High)", uncached: 10_000, cached: 40_000, out: 2_000, think: 500 },
    { respId: "r-2", ts: nowSec - 1800, model: "Claude Opus 5.5 (High)", uncached: 5_000, cached: 20_000, out: 1_500, think: 300 },
  ]);
  // conv-2: clone containing duplicate r-1 + new r-3
  writeConvDb("conv-2", [
    { respId: "r-1", ts: nowSec - 3600, model: "Gemini 4 Neon (High)", uncached: 10_000, cached: 40_000, out: 2_000, think: 500 },
    { respId: "r-3", ts: nowSec - 600, model: "Gemini 4 Neon (High)", uncached: 8_000, cached: 50_000, out: 1_000, think: 200 },
  ]);

  const cacheDbPath = path.join(tmpData, "parse_cache.db");

  try {
    const a1 = new AntigravityAnalyzer({ antigravityHome: tmpHome, cacheDbPath });
    const fast1 = a1.getFastTokenSummary({ range: "all", includeSubagents: true });
    const dash1 = a1.getDashboardData({ range: "all", includeSubagents: true }, AUDIT_BASELINE_PRICING);

    assert.equal(fast1.kpi.totalCalls, dash1.kpi.totalCalls);
    assert.equal(fast1.kpi.totalInput, dash1.kpi.totalInput);
    assert.equal(fast1.kpi.cacheRead, dash1.kpi.cacheRead);
    assert.equal(fast1.kpi.uncachedInput, dash1.kpi.uncachedInput);
    assert.equal(fast1.kpi.totalOutput, dash1.kpi.totalOutput);
    assert.equal(fast1.kpi.totalThinking, dash1.kpi.totalThinking);
    assert.equal(fast1.kpi.deduplicatedRows, 1);
    assert.equal(fast1.kpi.totalCalls, 3);
    assert.ok(fast1.groupTokens24h.gemini > 0);
    assert.ok(fast1.groupTokens24h["3p"] > 0);
    a1.close();

    // Restart fresh instance: loads directly from conv_rollup_index
    const a2 = new AntigravityAnalyzer({ antigravityHome: tmpHome, cacheDbPath });
    const fast2 = a2.getFastTokenSummary({ range: "today", includeSubagents: true });
    assert.equal(fast2.kpi.totalCalls, 3);
    assert.equal(fast2.kpi.totalInput, dash1.kpi.totalInput);

    // Mutate conv-2 with an extra call -> incremental update should detect without full rebuild
    writeConvDb("conv-2", [
      { respId: "r-1", ts: nowSec - 3600, model: "Gemini 4 Neon (High)", uncached: 10_000, cached: 40_000, out: 2_000, think: 500 },
      { respId: "r-3", ts: nowSec - 600, model: "Gemini 4 Neon (High)", uncached: 8_000, cached: 50_000, out: 1_000, think: 200 },
      { respId: "r-4", ts: nowSec - 120, model: "Gemini 4 Neon (High)", uncached: 4_000, cached: 60_000, out: 1_200, think: 300 },
    ]);
    const fast3 = a2.getFastTokenSummary({ range: "all", includeSubagents: true });
    assert.equal(fast3.kpi.totalCalls, 4);
    assert.equal(fast3.kpi.totalInput, dash1.kpi.totalInput + 64_000);

    // Delete conv-2 -> automatic rebuild removes conv-2's calls
    fs.unlinkSync(path.join(convDir, "conv-2.db"));
    const fast4 = a2.getFastTokenSummary({ range: "all", includeSubagents: true });
    assert.equal(fast4.kpi.totalCalls, 2);
    assert.equal(fast4.kpi.deduplicatedRows, 0);
    a2.close();
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test("QuotaStore.queryFastPaceInputs + computeFastQuotaSummary handles 5,000 snapshots in under 50ms", () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fastpace-bench-"));
  try {
    const store = new QuotaStore(tmpData, { deviceHash: "bench" });
    const baseMs = Date.UTC(2026, 11, 7, 0, 0, 0);
    const resetMs = baseMs + 7 * 86_400_000;
    const db = new DatabaseSync(store.dbPath);
    db.exec("BEGIN IMMEDIATE");
    const insRaw = db.prepare(
      `INSERT INTO raw_snapshots (captured_at_ms, quota_captured_at_ms, local_log_captured_at_ms, local_log_latest_call_ms, latency_ms, status, error_code, device_hash, account_label, plan_label, raw_json)
       VALUES (?, ?, ?, ?, 1000, 'ok', '', 'bench', 'acct', 'pro', '{}')`
    );
    const insBkt = db.prepare(
      `INSERT INTO quota_buckets (snapshot_id, captured_at_ms, group_key, group_name, bucket_id, window, remaining_fraction, reset_time_ms, reset_time_iso, models_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]')`
    );
    for (let i = 0; i < 2500; i += 1) {
      const ts = baseMs + i * 60_000;
      const r = insRaw.run(ts, ts, ts, ts);
      const sid = Number(r.lastInsertRowid);
      insBkt.run(sid, ts, "gemini", "Gemini", "gemini-weekly", "weekly", Math.max(0.1, 1 - i * 0.0002), resetMs, "2026-12-14T00:00:00Z");
      insBkt.run(sid, ts, "3p", "Claude/GPT", "3p-weekly", "weekly", Math.max(0.2, 1 - i * 0.0001), resetMs, "2026-12-14T00:00:00Z");
    }
    db.exec("COMMIT");
    db.close();

    const nowMs = baseMs + 2500 * 60_000;
    const t0 = performance.now();
    const inputs = store.queryFastPaceInputs(nowMs);
    const summary = computeFastQuotaSummary(inputs, undefined, nowMs);
    const elapsedMs = performance.now() - t0;

    assert.equal(summary.buckets.length, 2);
    assert.ok(elapsedMs < 50, `Expected < 50ms, got ${elapsedMs.toFixed(2)}ms`);
    store.close();
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test("buildAgyInvocationCandidates orders Windows exe, quoted cmd, and cmd.exe fallback", () => {
  const localAppData = "C:\\Users\\Alice Smith\\AppData\\Local";
  const exePath = `${localAppData}\\agy\\bin\\agy.exe`;
  const cmdPath = `${localAppData}\\agy\\bin\\agy.cmd`;
  const candidates = buildAgyInvocationCandidates({
    platform: "win32",
    env: { LOCALAPPDATA: localAppData },
    homeDir: "C:\\Users\\Alice Smith",
    existsSync: (p) => p === exePath || p === cmdPath,
  });

  assert.equal(candidates.length, 4);
  assert.deepEqual(candidates[0], { file: "agy", args: ["usage", "--json"] });
  assert.deepEqual(candidates[1], { file: exePath, args: ["usage", "--json"] });
  assert.deepEqual(candidates[2], {
    file: "cmd.exe",
    args: ["/d", "/s", "/c", `""${cmdPath}" usage --json"`],
    windowsVerbatimArguments: true,
  });
  assert.deepEqual(candidates[3], {
    file: "cmd.exe",
    args: ["/d", "/c", "agy", "usage", "--json"],
  });
});

test("runAgyUsage falls back on Windows ENOENT to LOCALAPPDATA agy.exe without reaching cmd.exe", async () => {
  const localAppData = "C:\\Users\\Alice\\AppData\\Local";
  const exePath = `${localAppData}\\agy\\bin\\agy.exe`;
  const calls: string[] = [];

  const res = await runAgyUsage({
    platform: "win32",
    env: { LOCALAPPDATA: localAppData },
    homeDir: "C:\\Users\\Alice",
    existsSync: (p) => p === exePath,
    exec: async (inv) => {
      calls.push(inv.file);
      if (inv.file === "agy") {
        const err = new Error("spawn agy ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      if (inv.file === exePath) {
        return { stdout: '{"status":"SUCCESS"}' };
      }
      throw new Error(`unexpected call: ${inv.file}`);
    },
  });

  assert.equal(res.stdout, '{"status":"SUCCESS"}');
  assert.deepEqual(calls, ["agy", exePath]);
});

test("runAgyUsage falls back to cmd.exe /d /c agy when no known Windows path exists", async () => {
  const calls: Array<{ file: string; args: string[] }> = [];

  const res = await runAgyUsage({
    platform: "win32",
    env: {},
    homeDir: "C:\\Users\\Alice",
    existsSync: () => false,
    exec: async (inv) => {
      calls.push({ file: inv.file, args: inv.args });
      if (inv.file === "agy") {
        const err = new Error("spawn agy ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      return { stdout: '{"status":"SUCCESS"}' };
    },
  });

  assert.equal(res.stdout, '{"status":"SUCCESS"}');
  assert.deepEqual(calls, [
    { file: "agy", args: ["usage", "--json"] },
    { file: "cmd.exe", args: ["/d", "/c", "agy", "usage", "--json"] },
  ]);
});

test("runAgyUsage does not fall back on non-ENOENT runtime errors", async () => {
  let calls = 0;
  await assert.rejects(
    runAgyUsage({
      platform: "win32",
      env: {},
      homeDir: "C:\\Users\\Alice",
      existsSync: () => false,
      exec: async () => {
        calls += 1;
        throw new Error("429 RESOURCE_EXHAUSTED");
      },
    }),
    /429 RESOURCE_EXHAUSTED/
  );
  assert.equal(calls, 1);
});

test("runAgyUsage throws actionable install hint when all Windows candidates are not found", async () => {
  await assert.rejects(
    runAgyUsage({
      platform: "win32",
      env: {},
      homeDir: "C:\\Users\\Alice",
      existsSync: () => false,
      exec: async (inv) => {
        if (inv.file === "agy") {
          const err = new Error("spawn agy ENOENT") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        }
        const err = new Error("Command failed: cmd.exe") as NodeJS.ErrnoException & {
          stderr: string;
        };
        err.stderr = "'agy' 不是内部或外部命令，也不是可运行的程序或批处理文件。";
        throw err;
      },
    }),
    /irm https:\/\/antigravity\.google\/cli\/install\.ps1 \| iex/
  );
});

test("runAgyUsage falls back on macOS/Linux ENOENT to /opt/homebrew/bin/agy", async () => {
  const calls: string[] = [];
  const res = await runAgyUsage({
    platform: "darwin",
    env: {},
    homeDir: "/Users/alice",
    existsSync: (p) => p === "/opt/homebrew/bin/agy",
    exec: async (inv) => {
      calls.push(inv.file);
      if (inv.file === "agy") {
        const err = new Error("spawn agy ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      return { stdout: '{"status":"SUCCESS"}' };
    },
  });
  assert.equal(res.stdout, '{"status":"SUCCESS"}');
  assert.deepEqual(calls, ["agy", "/opt/homebrew/bin/agy"]);
});

test("buildAgyInvocationCandidates puts AGY_CLI_PATH override before bare agy", () => {
  const custom = "D:\\tools\\custom-agy.cmd";
  const candidates = buildAgyInvocationCandidates({
    platform: "win32",
    env: { AGY_CLI_PATH: custom },
    homeDir: "C:\\Users\\Alice",
    existsSync: () => false,
  });
  assert.deepEqual(candidates[0], {
    file: "cmd.exe",
    args: ["/d", "/s", "/c", `""${custom}" usage --json"`],
    windowsVerbatimArguments: true,
  });
  assert.deepEqual(candidates[1], { file: "agy", args: ["usage", "--json"] });
});
