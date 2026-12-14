import type { AuditLedgerCall } from "./analyzer.js";
import {
  AUDIT_BASELINE_PRICING,
  AUDIT_PRICING_VERSION,
  matchModelPrice,
  type ModelPrice,
  type PricingMap,
} from "./pricing.js";
import type {
  AuditProfile,
  BucketSnapshotRow,
  ProfileEventRow,
  QuotaBucketGroup,
  QuotaWindow,
  RawSnapshotRow,
} from "./quota-store.js";

export type IntervalFlag =
  | "normal_reset"
  | "early_reset"
  | "non_reset_rebound"
  | "profile_switch"
  | "collection_gap"
  | "straddling_call"
  | "abnormal_burst"
  | "unobserved_consumption"
  | "integer_merged"
  | "idle_sentinel";

export type AuditVerdictCode =
  | "normal"
  | "pool_shrink"
  | "weight_shift"
  | "incomplete_logs"
  | "insufficient_data";

export type AuditEventKind =
  | "normal_reset"
  | "early_reset"
  | "non_reset_rebound"
  | "abnormal_burst_deduction"
  | "collection_gap"
  | "profile_switch"
  | "changepoint_pool_shrink"
  | "changepoint_weight_shift"
  | "unobserved_leakage"
  | "post_stop_delayed_deduction";

export const MIN_CONCLUSIVE_NET_DROP_FRAC = 0.05;

export type RollingWindowKey = "15m" | "1h" | "6h" | "24h";

export interface RollingCapacityWindow {
  bucketId: string;
  groupKey: QuotaBucketGroup;
  windowKey: RollingWindowKey;
  windowMinutes: number;
  startMs: number | null;
  endMs: number | null;
  snapshotCount: number;
  intervalCount: number;
  netDropFrac: number;
  netDropPct: number;
  meetsMinDropThreshold: boolean;
  localCalls: number;
  localTotalTokens: number;
  localBaselineUsd: number;
  closureRatio: number;
  estimatedFullPoolUsd: number | null;
  estimatedPoolCiLow: number | null;
  estimatedPoolCiHigh: number | null;
  estimatedFullPoolTokens: number | null;
  usdPer1Pct: number | null;
  tokensPer1Pct: number | null;
  conclusionStatus: "conclusive" | "insufficient_net_drop" | "incomplete_logs" | "no_data";
  reason: string;
}

export interface TimeOffsetAnalysis {
  bestCorrelationLagSec: number;
  bestCorrelationR: number | null;
  candidates: Array<{ lagSec: number; r: number | null; sampleCount: number }>;
  medianObservedOffsetSec: number | null;
  p90ObservedOffsetSec: number | null;
  maxObservedOffsetSec: number | null;
  delayedEpisodeCount: number;
  sampleCount: number;
  summary: string;
}

export interface PostStopDelayedDeductionEvent {
  id: string;
  bucketId: string;
  groupKey: QuotaBucketGroup;
  lastCallDoneMs: number;
  intervalStartMs: number;
  intervalEndMs: number;
  delayAfterStopSec: number;
  deltaFrac: number;
  deltaPct: number;
}

export interface PostStopObservation {
  isCurrentlyIdle: boolean;
  lastLocalCallMs: number | null;
  idleDurationSec: number;
  snapshotsAfterLastCall: number;
  latestSnapshotMs: number | null;
  delayedDeductionDetected: boolean;
  totalDelayedDropPct: number;
  maxDelayAfterStopSec: number | null;
  events: PostStopDelayedDeductionEvent[];
  summary: string;
}

export type ConfidenceLevel = "high" | "medium" | "low" | "insufficient";

export interface ModelTokenBreakdown {
  model: string;
  modelFamily: string;
  calls: number;
  uncached: number;
  cached: number;
  visibleOutput: number;
  thinking: number;
  baselineUsd: number;
}

export interface AuditedInterval {
  id: string;
  cycleId: string;
  bucketId: string;
  groupKey: QuotaBucketGroup;
  window: QuotaWindow;
  accountLabel: string;
  planLabel: string;
  startMs: number;
  endMs: number;
  startFrac: number;
  endFrac: number;
  deltaFrac: number;
  predictedFrac: number | null;
  residualFrac: number | null;
  callsCount: number;
  straddlingCount: number;
  uncachedTokens: number;
  cachedTokens: number;
  visibleOutputTokens: number;
  thinkingTokens: number;
  hitRate: number;
  baselineUsd: number;
  modelBreakdown: ModelTokenBreakdown[];
  flags: IntervalFlag[];
  isClean: boolean;
  deviceHashes: string[];
}

export interface AuditedCycle {
  cycleId: string;
  cycleIndex: number;
  bucketId: string;
  groupKey: QuotaBucketGroup;
  window: QuotaWindow;
  accountLabel: string;
  planLabel: string;
  startMs: number;
  endMs: number;
  resetReason: string;
  isActive: boolean;
  snapshotCount: number;
  intervalCount: number;
  cleanIntervalCount: number;
  excludedIntervalCount: number;
  observedDropFrac: number;
  netDropFrac: number;
  meetsMinDropThreshold: boolean;
  localCalls: number;
  localUncachedTokens: number;
  localCachedTokens: number;
  localVisibleOutputTokens: number;
  localThinkingTokens: number;
  localBaselineUsd: number;
  hitRate: number;
  dominantModels: Array<{ modelFamily: string; shareUsd: number }>;
  modelMixShifted: boolean;
  estimatedFullPoolUsd: number | null;
  estimatedPoolCiLow: number | null;
  estimatedPoolCiHigh: number | null;
  workPer1Pct: {
    calls: number | null;
    totalTokens: number | null;
    baselineUsd: number | null;
  };
  closureRatio: number;
  confidence: ConfidenceLevel;
}

export interface AuditEvent {
  id: string;
  tsMs: number;
  endMs: number;
  kind: AuditEventKind;
  severity: "info" | "warn" | "critical";
  bucketId: string;
  groupKey: QuotaBucketGroup;
  window: QuotaWindow;
  title: string;
  detail: string;
  intervalId?: string;
  deltaFrac?: number;
}

export interface DepletionPrediction {
  bucketId: string;
  remainingFraction: number;
  resetTimeMs: number;
  remainingHoursBeforeReset: number;
  ratePerHour: number;
  rateLowPerHour: number;
  rateHighPerHour: number;
  estimatedDepleteInHours: number | null;
  estimatedDepleteAtMs: number | null;
  willDepleteBeforeReset: boolean;
  safeHourlyPct: number;
  safeDailyPct: number;
  sampleHours: number;
}

export interface LiveBucketSummary {
  bucketId: string;
  groupKey: QuotaBucketGroup;
  groupName: string;
  window: QuotaWindow;
  remainingFraction: number;
  resetTimeMs: number;
  resetTimeIso: string;
  isIdle5hSentinel: boolean;
  capturedAtMs: number;
  models: string[];
  accountLabel: string;
  planLabel: string;
  deviceHash: string;
  prediction: DepletionPrediction | null;
  fiveHourToWeeklyRatio: {
    median: number | null;
    latest: number | null;
    sampleCount: number;
  } | null;
}

export interface FeatureWeightSummary {
  feature: string;
  label: string;
  baseWeightPerMillion: number | null;
  postWeightPerMillion: number | null;
  ratio: number | null;
}

export interface ChangepointSummary {
  detected: boolean;
  tsMs: number | null;
  intervalIndex: number | null;
  bucketId: string;
  kind: "pool_shrink" | "weight_shift" | "unobserved_leakage" | null;
  magnitudePct: number | null;
  affectedFeatures: string[];
  detail: string;
  allChangepoints: Array<{
    tsMs: number;
    intervalIndex: number;
    kind: "pool_shrink" | "weight_shift" | "unobserved_leakage";
    magnitudePct: number | null;
    affectedFeatures: string[];
    detail: string;
  }>;
}

export interface AuditVerdict {
  code: AuditVerdictCode;
  focusBucketId: string;
  headline: string;
  explanation: string;
  baselinePoolUsd: number | null;
  currentPoolUsd: number | null;
  poolChangePct: number | null;
  poolCiLow: number | null;
  poolCiHigh: number | null;
  closureRatio: number;
  cleanIntervals: number;
  totalIntervals: number;
  netDropPct: number;
  minNetDropThresholdPct: number;
  sampleConfidence: ConfidenceLevel;
  changepoint: ChangepointSummary;
  regressionInfo: {
    solver: "huber_nnls_per_family" | "huber_nnls_token_tiers" | "huber_scalar" | "none";
    featuresCount: number;
    featureWeights: FeatureWeightSummary[];
    outOfSampleR2: number | null;
  };
}

export interface ModelConsumptionRow {
  modelFamily: string;
  groupKey: QuotaBucketGroup;
  calls: number;
  uncached: number;
  cached: number;
  visibleOutput: number;
  thinking: number;
  hitRate: number;
  baselineUsd: number;
  attributedQuotaPct: number | null;
  usdPer1Pct: number | null;
}

export interface CacheTierRow {
  tier: string;
  label: string;
  intervals: number;
  calls: number;
  hitRate: number;
  baselineUsd: number;
  observedDropPct: number;
  usdPer1Pct: number | null;
}

export interface QuotaAuditReport {
  meta: {
    generatedAt: string;
    nowMs: number;
    timestamps: {
      officialQuotaCapturedAtMs: number | null;
      localLogCapturedAtMs: number;
      localLogLatestCallMs: number | null;
      snapshotLocalLogCapturedAtMs: number | null;
      captureTimeGapMs: number | null;
    };
    pricingVersion: string;
    dataPrecisionMode: "float" | "integer_coarse" | "unknown";
    settlementLagAppliedSec: number;
    optimalLagAnalysis: {
      bestLagSec: number;
      correlationR: number | null;
      candidates: Array<{ lagSec: number; r: number | null; sampleCount: number }>;
    };
    filters: {
      group: "all" | "gemini" | "3p";
      window: "all" | "weekly" | "5h";
      accountLabel: string;
      planLabel: string;
    };
    availableAccounts: string[];
    availablePlans: string[];
    availableDevices: string[];
  };
  profile: AuditProfile;
  liveStatus: LiveBucketSummary[];
  verdict: AuditVerdict;
  rollingCapacities: RollingCapacityWindow[];
  timeOffsetAnalysis: TimeOffsetAnalysis;
  postStopObservation: PostStopObservation;
  cycles: AuditedCycle[];
  intervals: AuditedInterval[];
  events: AuditEvent[];
  modelBreakdown: ModelConsumptionRow[];
  cacheTierBreakdown: CacheTierRow[];
}

export interface AuditRunOptions {
  groupFilter?: "all" | "gemini" | "3p";
  windowFilter?: "all" | "weekly" | "5h";
  accountFilter?: string;
  planFilter?: string;
  nowMs?: number;
  localLogCapturedAtMs?: number;
  baselinePricing?: PricingMap;
}

interface RawInterval {
  id: string;
  bucketId: string;
  groupKey: QuotaBucketGroup;
  window: QuotaWindow;
  accountLabel: string;
  planLabel: string;
  prev: BucketSnapshotRow;
  curr: BucketSnapshotRow;
  deltaFrac: number;
  flags: Set<IntervalFlag>;
  calls: AuditLedgerCall[];
  straddlingCount: number;
  uncachedTokens: number;
  cachedTokens: number;
  visibleOutputTokens: number;
  thinkingTokens: number;
  baselineUsd: number;
  modelBreakdown: ModelTokenBreakdown[];
  deviceHashes: string[];
  startsNewCycle: boolean;
  resetReason: string;
}

interface FeatureSpec {
  id: string;
  label: string;
  extract: (iv: {
    uncachedTokens: number;
    cachedTokens: number;
    visibleOutputTokens: number;
    thinkingTokens: number;
    baselineUsd: number;
    modelBreakdown: ModelTokenBreakdown[];
  }) => number;
}

export function calcCallBaselineUsd(
  model: string,
  uncached: number,
  cached: number,
  visibleOutput: number,
  thinking: number,
  pricing: PricingMap
): number {
  const p: ModelPrice = matchModelPrice(model, pricing);
  return (uncached * p.input + cached * p.cacheRead + (visibleOutput + thinking) * p.output) / 1_000_000;
}

function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function quantile(vals: number[], q: number): number {
  if (vals.length === 0) return 0;
  const sorted = [...vals].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function madScale(vals: number[], med = median(vals)): number {
  if (vals.length === 0) return 0;
  const devs = vals.map((v) => Math.abs(v - med));
  return 1.4826 * median(devs);
}

function pearsonR(xs: number[], ys: number[]): number | null {
  if (xs.length < 3 || xs.length !== ys.length) return null;
  const n = xs.length;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i += 1) {
    sx += xs[i];
    sy += ys[i];
  }
  const mx = sx / n;
  const my = sy / n;
  let num = 0;
  let dx2 = 0;
  let dy2 = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    num += dx * dy;
    dx2 += dx * dx;
    dy2 += dy * dy;
  }
  const den = Math.sqrt(dx2 * dy2);
  if (den <= 1e-18) return null;
  return Math.max(-1, Math.min(1, num / den));
}

/**
 * Deterministic coordinate-descent Huber-NNLS (IRLS with non-negativity constraint w >= 0).
 */
export function solveHuberNNLS(
  X: number[][],
  y: number[],
  options?: { ridge?: number; huberDelta?: number; maxOuter?: number; maxInner?: number }
): { weights: number[]; sampleWeights: number[]; residuals: number[] } {
  const n = X.length;
  const p = n > 0 ? X[0].length : 0;
  if (n === 0 || p === 0) {
    return { weights: new Array(p).fill(0), sampleWeights: new Array(n).fill(1), residuals: [...y] };
  }

  const ridge = options?.ridge ?? 1e-7;
  const huberDelta = options?.huberDelta ?? 1.345;
  const maxOuter = options?.maxOuter ?? 10;
  const maxInner = options?.maxInner ?? 350;

  const scales = new Array<number>(p);
  for (let j = 0; j < p; j += 1) {
    let ss = 0;
    for (let i = 0; i < n; i += 1) ss += X[i][j] * X[i][j];
    scales[j] = Math.max(1e-12, Math.sqrt(ss / n));
  }

  // Column-major standardized matrix + running residual vector for O(n*p) coordinate descent
  const cols: Float64Array[] = new Array(p);
  for (let j = 0; j < p; j += 1) {
    const col = new Float64Array(n);
    const invS = 1 / scales[j];
    for (let i = 0; i < n; i += 1) col[i] = X[i][j] * invS;
    cols[j] = col;
  }

  const w = new Float64Array(p);
  const sw = new Float64Array(n).fill(1);
  const res = Float64Array.from(y); // res[i] = y[i] - sum_k cols[k][i] * w[k]

  for (let outer = 0; outer < maxOuter; outer += 1) {
    for (let it = 0; it < maxInner; it += 1) {
      let maxDiff = 0;
      for (let j = 0; j < p; j += 1) {
        const col = cols[j];
        const wOld = w[j];
        let num = 0;
        let den = ridge;
        for (let i = 0; i < n; i += 1) {
          const xij = col[i];
          if (xij === 0) continue;
          const swx = sw[i] * xij;
          num += swx * (res[i] + xij * wOld);
          den += swx * xij;
        }
        const nextW = den > 0 ? Math.max(0, num / den) : 0;
        const deltaW = nextW - wOld;
        if (deltaW !== 0) {
          const absDiff = Math.abs(deltaW);
          if (absDiff > maxDiff) maxDiff = absDiff;
          w[j] = nextW;
          for (let i = 0; i < n; i += 1) {
            const xij = col[i];
            if (xij !== 0) res[i] -= xij * deltaW;
          }
        }
      }
      if (maxDiff < 1e-10) break;
    }

    const resAbs = new Array<number>(n);
    for (let i = 0; i < n; i += 1) resAbs[i] = Math.abs(res[i]);
    const medAbs = median(resAbs);
    const scale = Math.max(1e-7, 1.4826 * medAbs);
    const cutoff = huberDelta * scale;
    for (let i = 0; i < n; i += 1) {
      sw[i] = resAbs[i] <= cutoff ? 1 : cutoff / resAbs[i];
    }
  }

  const unscaled = Array.from(w, (v, j) => v / scales[j]);
  const residuals = Array.from(res);
  return { weights: unscaled, sampleWeights: Array.from(sw), residuals };
}

function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s += 0x6d2b79f5;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function isIdle5hBucket(b: BucketSnapshotRow): boolean {
  return b.window === "5h" && b.resetTimeMs === 0 && b.remainingFraction >= 0.9999;
}

function detectDataPrecision(snapshots: BucketSnapshotRow[]): "float" | "integer_coarse" | "unknown" {
  const byBucket = new Map<string, BucketSnapshotRow[]>();
  for (const s of snapshots) {
    if (s.status !== "ok") continue;
    const list = byBucket.get(s.bucketId) ?? [];
    list.push(s);
    byBucket.set(s.bucketId, list);
  }
  const nonZeroDrops: number[] = [];
  for (const list of byBucket.values()) {
    list.sort((a, b) => a.capturedAtMs - b.capturedAtMs);
    for (let i = 1; i < list.length; i += 1) {
      const d = list[i - 1].remainingFraction - list[i].remainingFraction;
      if (d > 1e-6) nonZeroDrops.push(d);
    }
  }
  if (nonZeroDrops.length < 3) return "unknown";
  let intLike = 0;
  for (const d of nonZeroDrops) {
    const pct = d * 100;
    if (Math.abs(pct - Math.round(pct)) < 1e-4) intLike += 1;
  }
  return intLike / nonZeroDrops.length >= 0.9 ? "integer_coarse" : "float";
}

interface IndexedCall {
  call: AuditLedgerCall;
  usd: number;
}

interface GroupCallIndex {
  sorted: IndexedCall[];
  longIndices: number[];
}

type CallIndex = Map<QuotaBucketGroup, GroupCallIndex>;

const SHORT_CALL_MAX_DUR_SEC = 300;

function buildCallIndex(calls: AuditLedgerCall[], pricing: PricingMap): CallIndex {
  const priceCache = new Map<string, ModelPrice>();
  const grouped = new Map<QuotaBucketGroup, IndexedCall[]>();

  for (const c of calls) {
    if (c.quotaGroup !== "gemini" && c.quotaGroup !== "3p") continue;
    let p = priceCache.get(c.model);
    if (!p) {
      p = matchModelPrice(c.model, pricing);
      priceCache.set(c.model, p);
    }
    const usd =
      (c.uncached * p.input + c.cached * p.cacheRead + (c.visibleOutput + c.thinking) * p.output) /
      1_000_000;
    let arr = grouped.get(c.quotaGroup);
    if (!arr) {
      arr = [];
      grouped.set(c.quotaGroup, arr);
    }
    arr.push({ call: c, usd });
  }

  const index: CallIndex = new Map();
  for (const [grp, arr] of grouped.entries()) {
    arr.sort((a, b) => a.call.doneTs - b.call.doneTs || a.call.ts - b.call.ts);
    const longIndices: number[] = [];
    for (let i = 0; i < arr.length; i += 1) {
      if (arr[i].call.doneTs - arr[i].call.ts > SHORT_CALL_MAX_DUR_SEC) {
        longIndices.push(i);
      }
    }
    index.set(grp, { sorted: arr, longIndices });
  }
  return index;
}

function lowerBoundDoneTs(arr: IndexedCall[], targetExclusive: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid].call.doneTs <= targetExclusive) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBoundDoneTs(arr: IndexedCall[], targetInclusive: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid].call.doneTs <= targetInclusive) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function lowerBoundRawMs(arr: RawSnapshotRow[], targetExclusive: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid].capturedAtMs <= targetExclusive) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function hasConsecutiveFailuresBetween(
  sortedRawSnapshots: RawSnapshotRow[],
  startMs: number,
  endMs: number
): boolean {
  let streak = 0;
  let idx = lowerBoundRawMs(sortedRawSnapshots, startMs);
  while (idx < sortedRawSnapshots.length) {
    const r = sortedRawSnapshots[idx];
    if (r.capturedAtMs >= endMs) break;
    if (r.status === "ok") {
      streak = 0;
    } else {
      streak += 1;
      if (streak >= 3) return true;
    }
    idx += 1;
  }
  return false;
}

function buildFeatureSpecs(
  intervals: RawInterval[],
  mode: "per_family" | "token_tiers" | "scalar"
): FeatureSpec[] {
  if (mode === "scalar") {
    return [
      {
        id: "total::baseline_usd",
        label: "固定口径等效费用 ($)",
        extract: (iv) => iv.baselineUsd,
      },
    ];
  }

  if (mode === "token_tiers") {
    const specs: FeatureSpec[] = [
      {
        id: "tier::uncached_tokens",
        label: "未命中输入 (M tokens)",
        extract: (iv) => iv.uncachedTokens / 1_000_000,
      },
      {
        id: "tier::cached_tokens",
        label: "缓存命中读取 (M tokens)",
        extract: (iv) => iv.cachedTokens / 1_000_000,
      },
      {
        id: "tier::visible_output_tokens",
        label: "可见输出 (M tokens)",
        extract: (iv) => iv.visibleOutputTokens / 1_000_000,
      },
    ];
    const hasThinking = intervals.some((iv) => iv.thinkingTokens > 0);
    if (hasThinking) {
      specs.push({
        id: "tier::thinking_tokens",
        label: "思考输出 (M tokens)",
        extract: (iv) => iv.thinkingTokens / 1_000_000,
      });
    }
    return specs.filter((sp) => intervals.some((iv) => sp.extract(iv) > 0));
  }

  // Per-family token breakdown
  const famStats = new Map<
    string,
    { intervals: number; uncached: number; cached: number; visibleOut: number; thinking: number }
  >();
  for (const iv of intervals) {
    const seenInIv = new Set<string>();
    for (const mb of iv.modelBreakdown) {
      const st = famStats.get(mb.modelFamily) ?? {
        intervals: 0,
        uncached: 0,
        cached: 0,
        visibleOut: 0,
        thinking: 0,
      };
      if (!seenInIv.has(mb.modelFamily)) {
        st.intervals += 1;
        seenInIv.add(mb.modelFamily);
      }
      st.uncached += mb.uncached;
      st.cached += mb.cached;
      st.visibleOut += mb.visibleOutput;
      st.thinking += mb.thinking;
      famStats.set(mb.modelFamily, st);
    }
  }

  const specs: FeatureSpec[] = [];
  const majorFamilies = new Set<string>();
  for (const [fam, st] of [...famStats.entries()].sort((a, b) => b[1].intervals - a[1].intervals)) {
    if (st.intervals < 2) continue;
    majorFamilies.add(fam);
    if (st.uncached > 0) {
      specs.push({
        id: `${fam}::uncached`,
        label: `${fam} 未命中输入`,
        extract: (iv) =>
          iv.modelBreakdown.filter((m) => m.modelFamily === fam).reduce((s, m) => s + m.uncached, 0) /
          1_000_000,
      });
    }
    if (st.cached > 0) {
      specs.push({
        id: `${fam}::cached`,
        label: `${fam} 缓存读取`,
        extract: (iv) =>
          iv.modelBreakdown.filter((m) => m.modelFamily === fam).reduce((s, m) => s + m.cached, 0) /
          1_000_000,
      });
    }
    if (st.visibleOut > 0) {
      specs.push({
        id: `${fam}::visible_output`,
        label: `${fam} 可见输出`,
        extract: (iv) =>
          iv.modelBreakdown
            .filter((m) => m.modelFamily === fam)
            .reduce((s, m) => s + m.visibleOutput, 0) / 1_000_000,
      });
    }
    if (st.thinking > 0) {
      specs.push({
        id: `${fam}::thinking`,
        label: `${fam} 思考输出`,
        extract: (iv) =>
          iv.modelBreakdown.filter((m) => m.modelFamily === fam).reduce((s, m) => s + m.thinking, 0) /
          1_000_000,
      });
    }
  }

  const hasMinor = intervals.some((iv) =>
    iv.modelBreakdown.some((m) => !majorFamilies.has(m.modelFamily))
  );
  if (hasMinor && specs.length > 0) {
    specs.push({
      id: "minor::baseline_usd",
      label: "其他长尾模型等效费用 ($)",
      extract: (iv) =>
        iv.modelBreakdown
          .filter((m) => !majorFamilies.has(m.modelFamily))
          .reduce((s, m) => s + m.baselineUsd, 0),
    });
  }

  return specs;
}

function chooseSolverAndFit(intervals: RawInterval[]): {
  solver: "huber_nnls_per_family" | "huber_nnls_token_tiers" | "huber_scalar" | "none";
  specs: FeatureSpec[];
  weights: number[];
  X: number[][];
  y: number[];
} {
  if (intervals.length < 3) {
    return { solver: "none", specs: [], weights: [], X: [], y: [] };
  }
  const y = intervals.map((iv) => iv.deltaFrac);
  const sumY = y.reduce((a, b) => a + b, 0);
  if (sumY < 1e-4) {
    return { solver: "none", specs: [], weights: [], X: [], y: [] };
  }

  const perFamilySpecs = buildFeatureSpecs(intervals, "per_family");
  let mode: "per_family" | "token_tiers" | "scalar" = "scalar";
  let specs: FeatureSpec[] = [];

  if (perFamilySpecs.length > 0 && intervals.length >= Math.max(10, perFamilySpecs.length * 2)) {
    mode = "per_family";
    specs = perFamilySpecs;
  } else {
    const tierSpecs = buildFeatureSpecs(intervals, "token_tiers");
    if (tierSpecs.length > 0 && intervals.length >= Math.max(6, tierSpecs.length * 2)) {
      mode = "token_tiers";
      specs = tierSpecs;
    } else {
      mode = "scalar";
      specs = buildFeatureSpecs(intervals, "scalar");
    }
  }

  const X = intervals.map((iv) => specs.map((sp) => sp.extract(iv)));
  const fit = solveHuberNNLS(X, y);
  const solver =
    mode === "per_family"
      ? "huber_nnls_per_family"
      : mode === "token_tiers"
      ? "huber_nnls_token_tiers"
      : "huber_scalar";
  return { solver, specs, weights: fit.weights, X, y };
}

function estimatePoolCapacityWithBootstrap(
  intervals: RawInterval[],
  specs: FeatureSpec[],
  weights: number[],
  refWorkVector: number[],
  refBaselineUsd: number
): { poolUsd: number | null; ciLow: number | null; ciHigh: number | null } {
  if (intervals.length < 3 || specs.length === 0 || refBaselineUsd <= 0) {
    return { poolUsd: null, ciLow: null, ciHigh: null };
  }

  const predRef = refWorkVector.reduce((s, v, j) => s + v * weights[j], 0);
  if (predRef <= 1e-9) {
    return { poolUsd: null, ciLow: null, ciHigh: null };
  }
  const poolUsd = refBaselineUsd / predRef;

  const X = intervals.map((iv) => specs.map((sp) => sp.extract(iv)));
  const y = intervals.map((iv) => iv.deltaFrac);
  const n = intervals.length;
  const B = 80;
  const rng = mulberry32(20261206 + n * 31);
  const bootVals: number[] = [];

  for (let b = 0; b < B; b += 1) {
    const Xb: number[][] = [];
    const yb: number[] = [];
    for (let i = 0; i < n; i += 1) {
      const idx = Math.floor(rng() * n);
      Xb.push(X[idx]);
      yb.push(y[idx]);
    }
    const fitB = solveHuberNNLS(Xb, yb, { maxOuter: 6, maxInner: 200 });
    const pRefB = refWorkVector.reduce((s, v, j) => s + v * fitB.weights[j], 0);
    if (pRefB > 1e-9) {
      const val = refBaselineUsd / pRefB;
      if (Number.isFinite(val) && val > 0 && val < poolUsd * 5) {
        bootVals.push(val);
      }
    }
  }

  if (bootVals.length < 10) {
    return { poolUsd, ciLow: null, ciHigh: null };
  }
  return {
    poolUsd,
    ciLow: quantile(bootVals, 0.025),
    ciHigh: quantile(bootVals, 0.975),
  };
}

function alignCallsToInterval(
  callIndex: CallIndex,
  groupKey: QuotaBucketGroup,
  winStartSec: number,
  winEndSec: number
): {
  matched: AuditLedgerCall[];
  straddlingCount: number;
  uncachedTokens: number;
  cachedTokens: number;
  visibleOutputTokens: number;
  thinkingTokens: number;
  baselineUsd: number;
  modelBreakdown: ModelTokenBreakdown[];
} {
  const matched: AuditLedgerCall[] = [];
  let straddlingCount = 0;
  let uncachedTokens = 0;
  let cachedTokens = 0;
  let visibleOutputTokens = 0;
  let thinkingTokens = 0;
  let baselineUsd = 0;
  const byModel = new Map<string, ModelTokenBreakdown>();

  const grp = callIndex.get(groupKey);
  if (grp) {
    const { sorted, longIndices } = grp;
    const lo = lowerBoundDoneTs(sorted, winStartSec);
    const hi = upperBoundDoneTs(sorted, winEndSec + SHORT_CALL_MAX_DUR_SEC);

    const visit = (item: IndexedCall) => {
      const c = item.call;
      const startSec = c.ts;
      const doneSec = c.doneTs;
      if (doneSec <= winStartSec || startSec >= winEndSec) return;

      if ((startSec < winStartSec && doneSec > winStartSec) || (startSec < winEndSec && doneSec > winEndSec)) {
        straddlingCount += 1;
      }

      if (doneSec > winStartSec && doneSec <= winEndSec) {
        matched.push(c);
        uncachedTokens += c.uncached;
        cachedTokens += c.cached;
        visibleOutputTokens += c.visibleOutput;
        thinkingTokens += c.thinking;
        baselineUsd += item.usd;

        let existing = byModel.get(c.model);
        if (!existing) {
          existing = {
            model: c.model,
            modelFamily: c.modelFamily,
            calls: 0,
            uncached: 0,
            cached: 0,
            visibleOutput: 0,
            thinking: 0,
            baselineUsd: 0,
          };
          byModel.set(c.model, existing);
        }
        existing.calls += 1;
        existing.uncached += c.uncached;
        existing.cached += c.cached;
        existing.visibleOutput += c.visibleOutput;
        existing.thinking += c.thinking;
        existing.baselineUsd += item.usd;
      }
    };

    for (let i = lo; i < hi; i += 1) {
      visit(sorted[i]);
    }
    for (let k = 0; k < longIndices.length; k += 1) {
      const idx = longIndices[k];
      if (idx >= lo && idx < hi) continue;
      if (idx < lo) continue; // doneTs <= winStartSec
      visit(sorted[idx]);
    }
  }

  return {
    matched,
    straddlingCount,
    uncachedTokens,
    cachedTokens,
    visibleOutputTokens,
    thinkingTokens,
    baselineUsd,
    modelBreakdown: [...byModel.values()],
  };
}

function sumBaselineUsdIfNoStraddle(
  callIndex: CallIndex,
  groupKey: QuotaBucketGroup,
  winStartSec: number,
  winEndSec: number
): { baselineUsd: number; hasStraddle: boolean } {
  const grp = callIndex.get(groupKey);
  if (!grp) return { baselineUsd: 0, hasStraddle: false };
  const { sorted, longIndices } = grp;
  const lo = lowerBoundDoneTs(sorted, winStartSec);
  const hi = upperBoundDoneTs(sorted, winEndSec + SHORT_CALL_MAX_DUR_SEC);
  let baselineUsd = 0;

  for (let i = lo; i < hi; i += 1) {
    const item = sorted[i];
    const startSec = item.call.ts;
    const doneSec = item.call.doneTs;
    if (doneSec <= winStartSec || startSec >= winEndSec) continue;
    if ((startSec < winStartSec && doneSec > winStartSec) || (startSec < winEndSec && doneSec > winEndSec)) {
      return { baselineUsd: 0, hasStraddle: true };
    }
    if (doneSec > winStartSec && doneSec <= winEndSec) {
      baselineUsd += item.usd;
    }
  }

  for (let k = 0; k < longIndices.length; k += 1) {
    const idx = longIndices[k];
    if (idx < hi) continue;
    const item = sorted[idx];
    const startSec = item.call.ts;
    const doneSec = item.call.doneTs;
    if (doneSec <= winStartSec || startSec >= winEndSec) continue;
    if ((startSec < winStartSec && doneSec > winStartSec) || (startSec < winEndSec && doneSec > winEndSec)) {
      return { baselineUsd: 0, hasStraddle: true };
    }
    if (doneSec > winStartSec && doneSec <= winEndSec) {
      baselineUsd += item.usd;
    }
  }

  return { baselineUsd, hasStraddle: false };
}

function buildRawIntervalsForBucket(
  bucketRows: BucketSnapshotRow[],
  sortedRawSnapshots: RawSnapshotRow[],
  callIndex: CallIndex,
  profileEvents: ProfileEventRow[],
  lagSec: number,
  precisionMode: "float" | "integer_coarse" | "unknown"
): RawInterval[] {
  const sorted = [...bucketRows]
    .filter((r) => r.status === "ok")
    .sort((a, b) => a.capturedAtMs - b.capturedAtMs || a.snapshotId - b.snapshotId);

  if (sorted.length < 2) return [];

  const preliminary: RawInterval[] = [];

  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1];
    const curr = sorted[i];
    const flags = new Set<IntervalFlag>();

    const profileChanged =
      prev.accountLabel !== curr.accountLabel ||
      prev.planLabel !== curr.planLabel ||
      profileEvents.some((ev) => ev.tsMs > prev.capturedAtMs && ev.tsMs <= curr.capturedAtMs);

    if (profileChanged) flags.add("profile_switch");

    const gapMs = curr.capturedAtMs - prev.capturedAtMs;
    if (gapMs > 4 * 3_600_000 || hasConsecutiveFailuresBetween(sortedRawSnapshots, prev.capturedAtMs, curr.capturedAtMs)) {
      flags.add("collection_gap");
    }

    if (isIdle5hBucket(prev) && isIdle5hBucket(curr)) {
      flags.add("idle_sentinel");
    }

    const diff = curr.remainingFraction - prev.remainingFraction;
    let startsNewCycle = profileChanged;
    let resetReason = profileChanged ? "账户或套餐切换" : "";

    if (diff > 0.01) {
      if (isIdle5hBucket(curr) && prev.resetTimeMs > 0) {
        if (curr.capturedAtMs < prev.resetTimeMs - 300_000) {
          flags.add("early_reset");
          startsNewCycle = true;
          resetReason = "提前重置（回到空闲）";
        } else {
          flags.add("normal_reset");
          startsNewCycle = true;
          resetReason = "周期刷新（回到空闲）";
        }
      } else if (curr.resetTimeMs > prev.resetTimeMs + 60_000) {
        if (prev.resetTimeMs > 0 && curr.capturedAtMs < prev.resetTimeMs - 300_000) {
          flags.add("early_reset");
          startsNewCycle = true;
          resetReason = "提前重置";
        } else {
          flags.add("normal_reset");
          startsNewCycle = true;
          resetReason = "正常重置";
        }
      } else {
        flags.add("non_reset_rebound");
      }
    } else if (diff > 1e-4) {
      flags.add("non_reset_rebound");
    } else if (
      prev.resetTimeMs > 0 &&
      curr.resetTimeMs > prev.resetTimeMs + 60_000 &&
      curr.capturedAtMs >= prev.resetTimeMs - 300_000 &&
      curr.remainingFraction >= prev.remainingFraction - 0.02
    ) {
      flags.add("normal_reset");
      startsNewCycle = true;
      resetReason = "周期刷新";
    }

    const deltaFrac = Math.max(0, prev.remainingFraction - curr.remainingFraction);
    const winStartSec = prev.capturedAtMs / 1000 - lagSec;
    const winEndSec = curr.capturedAtMs / 1000 - lagSec;
    const aligned = alignCallsToInterval(callIndex, curr.groupKey, winStartSec, winEndSec);

    if (aligned.straddlingCount > 0) {
      flags.add("straddling_call");
    }
    if (deltaFrac > 1e-5 && aligned.baselineUsd === 0 && !startsNewCycle) {
      flags.add("unobserved_consumption");
    }

    const devSet = new Set<string>();
    if (prev.deviceHash) devSet.add(prev.deviceHash);
    if (curr.deviceHash) devSet.add(curr.deviceHash);

    preliminary.push({
      id: `${curr.bucketId}:${prev.capturedAtMs}-${curr.capturedAtMs}`,
      bucketId: curr.bucketId,
      groupKey: curr.groupKey,
      window: curr.window,
      accountLabel: curr.accountLabel,
      planLabel: curr.planLabel,
      prev,
      curr,
      deltaFrac,
      flags,
      calls: aligned.matched,
      straddlingCount: aligned.straddlingCount,
      uncachedTokens: aligned.uncachedTokens,
      cachedTokens: aligned.cachedTokens,
      visibleOutputTokens: aligned.visibleOutputTokens,
      thinkingTokens: aligned.thinkingTokens,
      baselineUsd: aligned.baselineUsd,
      modelBreakdown: aligned.modelBreakdown,
      deviceHashes: [...devSet],
      startsNewCycle,
      resetReason,
    });
  }

  // Merge adjacent non-reset intervals when source only reports coarse 1% integer quota
  if (precisionMode !== "integer_coarse") {
    return preliminary;
  }

  const merged: RawInterval[] = [];
  let acc: RawInterval | null = null;

  const flushAcc = () => {
    if (!acc) return;
    merged.push(acc);
    acc = null;
  };

  for (const iv of preliminary) {
    const hardBoundary =
      iv.startsNewCycle ||
      iv.flags.has("non_reset_rebound") ||
      iv.flags.has("collection_gap") ||
      iv.flags.has("idle_sentinel");

    if (hardBoundary) {
      flushAcc();
      merged.push(iv);
      continue;
    }

    if (!acc) {
      acc = {
        ...iv,
        flags: new Set(iv.flags),
        calls: [...iv.calls],
        modelBreakdown: iv.modelBreakdown.map((m) => ({ ...m })),
        deviceHashes: [...iv.deviceHashes],
      };
    } else {
      acc.curr = iv.curr;
      acc.id = `${acc.bucketId}:${acc.prev.capturedAtMs}-${acc.curr.capturedAtMs}`;
      acc.deltaFrac = Math.max(0, acc.prev.remainingFraction - acc.curr.remainingFraction);
      for (const f of iv.flags) acc.flags.add(f);
      acc.flags.add("integer_merged");
      acc.calls.push(...iv.calls);
      acc.straddlingCount += iv.straddlingCount;
      acc.uncachedTokens += iv.uncachedTokens;
      acc.cachedTokens += iv.cachedTokens;
      acc.visibleOutputTokens += iv.visibleOutputTokens;
      acc.thinkingTokens += iv.thinkingTokens;
      acc.baselineUsd += iv.baselineUsd;
      for (const d of iv.deviceHashes) {
        if (!acc.deviceHashes.includes(d)) acc.deviceHashes.push(d);
      }
      for (const mb of iv.modelBreakdown) {
        const hit = acc.modelBreakdown.find((x) => x.model === mb.model);
        if (hit) {
          hit.calls += mb.calls;
          hit.uncached += mb.uncached;
          hit.cached += mb.cached;
          hit.visibleOutput += mb.visibleOutput;
          hit.thinking += mb.thinking;
          hit.baselineUsd += mb.baselineUsd;
        } else {
          acc.modelBreakdown.push({ ...mb });
        }
      }
      if (acc.baselineUsd === 0 && acc.deltaFrac > 1e-5) {
        acc.flags.add("unobserved_consumption");
      } else {
        acc.flags.delete("unobserved_consumption");
      }
    }

    if (acc.deltaFrac >= 0.05) {
      flushAcc();
    }
  }
  flushAcc();
  return merged;
}

function isCleanInterval(iv: RawInterval): boolean {
  if (iv.startsNewCycle) return false;
  if (iv.flags.has("normal_reset")) return false;
  if (iv.flags.has("early_reset")) return false;
  if (iv.flags.has("non_reset_rebound")) return false;
  if (iv.flags.has("profile_switch")) return false;
  if (iv.flags.has("collection_gap")) return false;
  if (iv.flags.has("straddling_call")) return false;
  if (iv.flags.has("idle_sentinel")) return false;
  if (iv.flags.has("unobserved_consumption")) return false;
  return iv.deltaFrac > 1e-6 && iv.baselineUsd > 0;
}

function detectLagCorrelation(
  snapshots: BucketSnapshotRow[],
  callIndex: CallIndex
): {
  bestLagSec: number;
  correlationR: number | null;
  candidates: Array<{ lagSec: number; r: number | null; sampleCount: number }>;
} {
  const candidateLags = [-30, -10, 0, 5, 10, 20, 30, 60, 90, 120, 180, 300, 600];
  const okWeekly = snapshots
    .filter((s) => s.status === "ok" && s.window === "weekly")
    .sort((a, b) => a.capturedAtMs - b.capturedAtMs);
  const ok5h = snapshots
    .filter((s) => s.status === "ok" && s.window === "5h" && !isIdle5hBucket(s))
    .sort((a, b) => a.capturedAtMs - b.capturedAtMs);
  const sourceSnaps = okWeekly.length >= 4 ? okWeekly : ok5h.length > okWeekly.length ? ok5h : okWeekly;

  const byBucket = new Map<string, BucketSnapshotRow[]>();
  for (const s of sourceSnaps) {
    const key = `${s.accountLabel}||${s.planLabel}||${s.bucketId}`;
    const arr = byBucket.get(key) ?? [];
    arr.push(s);
    byBucket.set(key, arr);
  }

  const candidates = candidateLags.map((lagSec) => {
    const xs: number[] = [];
    const ys: number[] = [];
    for (const arr of byBucket.values()) {
      for (let i = 1; i < arr.length; i += 1) {
        const prev = arr[i - 1];
        const curr = arr[i];
        if (curr.resetTimeMs > prev.resetTimeMs + 60_000) continue;
        const drop = prev.remainingFraction - curr.remainingFraction;
        if (drop <= 1e-6 || curr.capturedAtMs - prev.capturedAtMs > 4 * 3_600_000) continue;
        const aligned = sumBaselineUsdIfNoStraddle(
          callIndex,
          curr.groupKey,
          prev.capturedAtMs / 1000 - lagSec,
          curr.capturedAtMs / 1000 - lagSec
        );
        if (aligned.hasStraddle) continue;
        xs.push(aligned.baselineUsd);
        ys.push(drop);
      }
    }
    return {
      lagSec,
      r: pearsonR(xs, ys),
      sampleCount: xs.length,
    };
  });

  let best = candidates.find((c) => c.lagSec === 5) ?? candidates[0];
  for (const c of candidates) {
    if (c.r !== null && (best.r === null || c.r > best.r + 0.005)) {
      best = c;
    }
  }
  return {
    bestLagSec: best.lagSec,
    correlationR: best.r,
    candidates,
  };
}

function formatSecZh(sec: number): string {
  if (sec < 60) return `${Math.round(sec)} 秒`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return s > 0 ? `${m} 分 ${s} 秒` : `${m} 分钟`;
}

function analyzeTimeOffset(
  snapshots: BucketSnapshotRow[],
  callIndex: CallIndex,
  lagAnalysis: {
    bestLagSec: number;
    correlationR: number | null;
    candidates: Array<{ lagSec: number; r: number | null; sampleCount: number }>;
  }
): TimeOffsetAnalysis {
  const bySeries = new Map<string, BucketSnapshotRow[]>();
  for (const s of snapshots) {
    if (s.status !== "ok" || isIdle5hBucket(s)) continue;
    const key = `${s.accountLabel}||${s.planLabel}||${s.bucketId}`;
    const arr = bySeries.get(key) ?? [];
    arr.push(s);
    bySeries.set(key, arr);
  }

  const observedOffsetsSec: number[] = [];
  let delayedEpisodeCount = 0;

  for (const arr of bySeries.values()) {
    arr.sort((a, b) => a.capturedAtMs - b.capturedAtMs || a.snapshotId - b.snapshotId);
    for (let i = 1; i < arr.length; i += 1) {
      const prev = arr[i - 1];
      const curr = arr[i];
      if (curr.resetTimeMs > prev.resetTimeMs + 60_000) continue;
      if (curr.capturedAtMs - prev.capturedAtMs > 30 * 60_000) continue;
      const drop = prev.remainingFraction - curr.remainingFraction;
      if (drop <= 1e-5) continue;

      const groupCalls = callIndex.get(curr.groupKey)?.sorted ?? [];
      const prevSec = prev.capturedAtMs / 1000;
      const currSec = curr.capturedAtMs / 1000;
      const lo = lowerBoundDoneTs(groupCalls, prevSec);
      const hi = upperBoundDoneTs(groupCalls, currSec);

      if (hi > lo) {
        const latestInMs = groupCalls[hi - 1].call.doneTs * 1000;
        observedOffsetsSec.push(Math.max(0, (curr.capturedAtMs - latestInMs) / 1000));
      } else {
        // Delayed settlement episode: drop observed without calls finishing inside (prev, curr]
        const priorIdx = upperBoundDoneTs(groupCalls, prevSec) - 1;
        if (priorIdx >= 0) {
          const latestPriorMs = groupCalls[priorIdx].call.doneTs * 1000;
          if (latestPriorMs >= prev.capturedAtMs - 30 * 60_000) {
            const midSnapMs = (prev.capturedAtMs + curr.capturedAtMs) / 2;
            observedOffsetsSec.push(Math.max(0, (midSnapMs - latestPriorMs) / 1000));
            delayedEpisodeCount += 1;
          }
        }
      }
    }
  }

  const sampleCount = observedOffsetsSec.length;
  const medianObservedOffsetSec = sampleCount > 0 ? median(observedOffsetsSec) : null;
  const p90ObservedOffsetSec = sampleCount >= 2 ? quantile(observedOffsetsSec, 0.9) : medianObservedOffsetSec;
  const maxObservedOffsetSec = sampleCount > 0 ? Math.max(...observedOffsetsSec) : null;

  let summary = "扣减样本不足，暂无法测定时间偏移";
  if (lagAnalysis.correlationR !== null) {
    const corrPart = `最佳相关偏移约 ${formatSecZh(lagAnalysis.bestLagSec)} (r=${lagAnalysis.correlationR.toFixed(2)})`;
    summary =
      medianObservedOffsetSec !== null
        ? `${corrPart}，实测延迟中位数 ${formatSecZh(medianObservedOffsetSec)}`
        : corrPart;
  } else if (medianObservedOffsetSec !== null) {
    summary =
      delayedEpisodeCount > 0
        ? `捕获 ${delayedEpisodeCount} 次跨快照延迟扣减，中位偏移 ${formatSecZh(medianObservedOffsetSec)}`
        : `调用至快照观测偏移中位数 ${formatSecZh(medianObservedOffsetSec)}`;
  }

  return {
    bestCorrelationLagSec: lagAnalysis.bestLagSec,
    bestCorrelationR: lagAnalysis.correlationR,
    candidates: lagAnalysis.candidates,
    medianObservedOffsetSec,
    p90ObservedOffsetSec,
    maxObservedOffsetSec,
    delayedEpisodeCount,
    sampleCount,
    summary,
  };
}

function analyzePostStopDelayedDeductions(
  snapshots: BucketSnapshotRow[],
  ledgerCalls: AuditLedgerCall[],
  callIndex: CallIndex,
  nowMs: number
): PostStopObservation {
  const okSnaps = snapshots
    .filter((s) => s.status === "ok")
    .sort((a, b) => a.capturedAtMs - b.capturedAtMs || a.snapshotId - b.snapshotId);

  let lastLocalCallMs: number | null = null;
  for (const c of ledgerCalls) {
    const ms = c.doneTs * 1000;
    if (lastLocalCallMs === null || ms > lastLocalCallMs) {
      lastLocalCallMs = ms;
    }
  }

  const latestSnapshotMs = okSnaps.length > 0 ? okSnaps[okSnaps.length - 1].capturedAtMs : null;
  const idleDurationSec =
    lastLocalCallMs !== null && nowMs > lastLocalCallMs
      ? Math.max(0, Math.round((nowMs - lastLocalCallMs) / 1000))
      : 0;
  const isCurrentlyIdle = lastLocalCallMs !== null && idleDurationSec >= 120;

  let snapshotsAfterLastCall = 0;
  if (lastLocalCallMs !== null) {
    const postSnapIds = new Set<number>();
    for (const s of okSnaps) {
      if (s.capturedAtMs > lastLocalCallMs) {
        postSnapIds.add(s.snapshotId);
      }
    }
    snapshotsAfterLastCall = postSnapIds.size;
  }

  const bySeries = new Map<string, BucketSnapshotRow[]>();
  for (const s of okSnaps) {
    const key = `${s.accountLabel}||${s.planLabel}||${s.bucketId}`;
    const arr = bySeries.get(key) ?? [];
    arr.push(s);
    bySeries.set(key, arr);
  }

  const events: PostStopDelayedDeductionEvent[] = [];
  const postStopDelayLimitMs = 30 * 60_000;

  for (const arr of bySeries.values()) {
    for (let i = 1; i < arr.length; i += 1) {
      const prev = arr[i - 1];
      const curr = arr[i];
      if (isIdle5hBucket(prev) || isIdle5hBucket(curr)) continue;
      if (curr.resetTimeMs > prev.resetTimeMs + 60_000) continue;
      if (curr.capturedAtMs - prev.capturedAtMs > 10 * 60_000) continue;
      const drop = prev.remainingFraction - curr.remainingFraction;
      if (drop <= 1e-5) continue;

      const grp = callIndex.get(curr.groupKey);
      const groupCalls = grp?.sorted ?? [];
      const prevSec = prev.capturedAtMs / 1000;
      const currSec = curr.capturedAtMs / 1000;
      const lo = lowerBoundDoneTs(groupCalls, prevSec);
      const hi = upperBoundDoneTs(groupCalls, currSec + SHORT_CALL_MAX_DUR_SEC);
      let anyDuringInterval = false;
      for (let idx = lo; idx < hi; idx += 1) {
        const c = groupCalls[idx].call;
        if ((c.doneTs > prevSec && c.doneTs <= currSec) || (c.ts <= currSec && c.doneTs > prevSec)) {
          anyDuringInterval = true;
          break;
        }
      }
      if (!anyDuringInterval && grp) {
        for (const lIdx of grp.longIndices) {
          if (lIdx < lo) continue;
          const c = groupCalls[lIdx].call;
          if (c.ts <= currSec && c.doneTs > prevSec) {
            anyDuringInterval = true;
            break;
          }
        }
      }
      if (anyDuringInterval) continue;

      // Most recent call strictly finished BEFORE prev.capturedAtMs
      let priorCallDoneMs: number | null = null;
      const beforeIdx = lowerBoundDoneTs(groupCalls, prevSec - 1e-6) - 1;
      for (let k = beforeIdx; k >= 0; k -= 1) {
        const doneMs = groupCalls[k].call.doneTs * 1000;
        if (doneMs < prev.capturedAtMs) {
          priorCallDoneMs = doneMs;
          break;
        }
      }
      if (priorCallDoneMs === null) continue;
      if (prev.capturedAtMs - priorCallDoneMs > postStopDelayLimitMs) continue;

      const delayAfterStopSec = Math.round((curr.capturedAtMs - priorCallDoneMs) / 1000);
      events.push({
        id: `post-stop-${curr.bucketId}-${curr.capturedAtMs}`,
        bucketId: curr.bucketId,
        groupKey: curr.groupKey,
        lastCallDoneMs: priorCallDoneMs,
        intervalStartMs: prev.capturedAtMs,
        intervalEndMs: curr.capturedAtMs,
        delayAfterStopSec,
        deltaFrac: drop,
        deltaPct: drop * 100,
      });
    }
  }

  events.sort((a, b) => b.intervalEndMs - a.intervalEndMs);
  const totalDelayedDropPct = events.reduce((s, e) => s + e.deltaPct, 0);
  const maxDelayAfterStopSec =
    events.length > 0 ? Math.max(...events.map((e) => e.delayAfterStopSec)) : null;
  const delayedDeductionDetected = events.length > 0;

  let summary = "尚无停用调用后的连续追踪样本";
  if (delayedDeductionDetected && maxDelayAfterStopSec !== null) {
    summary = `已观测到 ${events.length} 次停用后延迟补扣（累计 ${totalDelayedDropPct.toFixed(2)}%，最长延迟 ${formatSecZh(maxDelayAfterStopSec)}）`;
  } else if (isCurrentlyIdle && snapshotsAfterLastCall > 0) {
    summary = `停用 ${formatSecZh(idleDurationSec)}，续采 ${snapshotsAfterLastCall} 次快照未见补扣`;
  } else if (lastLocalCallMs !== null) {
    summary = `调用活跃中，停用后将每分钟续采以观测延迟补扣`;
  }

  return {
    isCurrentlyIdle,
    lastLocalCallMs,
    idleDurationSec,
    snapshotsAfterLastCall,
    latestSnapshotMs,
    delayedDeductionDetected,
    totalDelayedDropPct,
    maxDelayAfterStopSec,
    events,
    summary,
  };
}

const ROLLING_WINDOW_SPECS: Array<{ key: RollingWindowKey; minutes: number }> = [
  { key: "15m", minutes: 15 },
  { key: "1h", minutes: 60 },
  { key: "6h", minutes: 360 },
  { key: "24h", minutes: 1440 },
];

function computeRollingCapacities(params: {
  allRawIntervals: RawInterval[];
  cycleLastChunks: Map<string, RawInterval[]>;
  snapshots: BucketSnapshotRow[];
  callIndex: CallIndex;
  lagSec: number;
  profile: AuditProfile;
}): RollingCapacityWindow[] {
  const { allRawIntervals, cycleLastChunks, snapshots, callIndex, lagSec, profile } = params;
  const weeklyBucketIds = ["gemini-weekly", "3p-weekly"].filter((id) =>
    snapshots.some((s) => s.status === "ok" && s.bucketId === id)
  );
  const targetBuckets =
    weeklyBucketIds.length > 0
      ? weeklyBucketIds
      : [...new Set(snapshots.filter((s) => s.status === "ok").map((s) => s.bucketId))].sort().slice(0, 2);

  const results: RollingCapacityWindow[] = [];

  for (const bucketId of targetBuckets) {
    const groupKey: QuotaBucketGroup = bucketId.startsWith("3p") ? "3p" : "gemini";
    const okSnaps = snapshots
      .filter(
        (s) =>
          s.status === "ok" &&
          s.bucketId === bucketId &&
          s.accountLabel === profile.accountLabel &&
          s.planLabel === profile.planLabel
      )
      .sort((a, b) => a.capturedAtMs - b.capturedAtMs || a.snapshotId - b.snapshotId);

    const activeSnaps =
      okSnaps.length > 0
        ? okSnaps
        : snapshots
            .filter((s) => s.status === "ok" && s.bucketId === bucketId)
            .sort((a, b) => a.capturedAtMs - b.capturedAtMs || a.snapshotId - b.snapshotId);

    if (activeSnaps.length === 0) continue;

    // Restrict strictly to the latest continuous cycle (never bridge a reset or profile change)
    const latestSnap = activeSnaps[activeSnaps.length - 1];
    const latestSeriesKey = `${latestSnap.accountLabel}||${latestSnap.planLabel}||${bucketId}`;
    const lastCycleIntervals =
      cycleLastChunks.get(latestSeriesKey) ??
      allRawIntervals
        .filter((iv) => iv.bucketId === bucketId && iv.accountLabel === latestSnap.accountLabel && iv.planLabel === latestSnap.planLabel)
        .sort((a, b) => a.prev.capturedAtMs - b.prev.capturedAtMs);

    // Find cycle start snapshot timestamp
    const cycleStartMs =
      lastCycleIntervals.length > 0
        ? lastCycleIntervals[0].startsNewCycle
          ? lastCycleIntervals[0].curr.capturedAtMs
          : lastCycleIntervals[0].prev.capturedAtMs
        : latestSnap.capturedAtMs;

    const cycleSnaps = activeSnaps.filter(
      (s) =>
        s.accountLabel === latestSnap.accountLabel &&
        s.planLabel === latestSnap.planLabel &&
        s.capturedAtMs >= cycleStartMs
    );

    const anchorMs = latestSnap.capturedAtMs;

    for (const spec of ROLLING_WINDOW_SPECS) {
      const windowStartBoundMs = anchorMs - spec.minutes * 60_000;
      const winSnaps = cycleSnaps.filter((s) => s.capturedAtMs >= windowStartBoundMs);

      if (winSnaps.length < 2) {
        results.push({
          bucketId,
          groupKey,
          windowKey: spec.key,
          windowMinutes: spec.minutes,
          startMs: winSnaps[0]?.capturedAtMs ?? null,
          endMs: anchorMs,
          snapshotCount: winSnaps.length,
          intervalCount: Math.max(0, winSnaps.length - 1),
          netDropFrac: 0,
          netDropPct: 0,
          meetsMinDropThreshold: false,
          localCalls: 0,
          localTotalTokens: 0,
          localBaselineUsd: 0,
          closureRatio: 1,
          estimatedFullPoolUsd: null,
          estimatedPoolCiLow: null,
          estimatedPoolCiHigh: null,
          estimatedFullPoolTokens: null,
          usdPer1Pct: null,
          tokensPer1Pct: null,
          conclusionStatus: "no_data",
          reason: `${spec.minutes} 分钟窗口内快照不足 2 条`,
        });
        continue;
      }

      const firstSnap = winSnaps[0];
      const lastSnap = winSnaps[winSnaps.length - 1];
      const startMs = firstSnap.capturedAtMs;
      const endMs = lastSnap.capturedAtMs;
      const netDropFrac = Math.max(0, firstSnap.remainingFraction - lastSnap.remainingFraction);
      const netDropPct = netDropFrac * 100;
      const meetsMinDropThreshold = netDropFrac >= MIN_CONCLUSIVE_NET_DROP_FRAC;

      const aligned = alignCallsToInterval(
        callIndex,
        groupKey,
        startMs / 1000 - lagSec,
        endMs / 1000 - lagSec
      );
      const localCalls = aligned.matched.length;
      const localTotalTokens =
        aligned.uncachedTokens + aligned.cachedTokens + aligned.visibleOutputTokens + aligned.thinkingTokens;
      const localBaselineUsd = aligned.baselineUsd;

      const winIntervals = lastCycleIntervals.filter(
        (iv) => iv.prev.capturedAtMs >= startMs && iv.curr.capturedAtMs <= endMs && !iv.startsNewCycle
      );
      const unobsDrop = winIntervals
        .filter((iv) => iv.flags.has("unobserved_consumption"))
        .reduce((s, iv) => s + iv.deltaFrac, 0);
      const closureRatio =
        netDropFrac > 1e-5
          ? localBaselineUsd <= 0
            ? 0
            : Math.max(0, Math.min(1, 1 - unobsDrop / netDropFrac))
          : 1;

      if (closureRatio * 100 < profile.closureMinPct && meetsMinDropThreshold) {
        results.push({
          bucketId,
          groupKey,
          windowKey: spec.key,
          windowMinutes: spec.minutes,
          startMs,
          endMs,
          snapshotCount: winSnaps.length,
          intervalCount: winSnaps.length - 1,
          netDropFrac,
          netDropPct,
          meetsMinDropThreshold,
          localCalls,
          localTotalTokens,
          localBaselineUsd,
          closureRatio,
          estimatedFullPoolUsd: null,
          estimatedPoolCiLow: null,
          estimatedPoolCiHigh: null,
          estimatedFullPoolTokens: null,
          usdPer1Pct: null,
          tokensPer1Pct: null,
          conclusionStatus: "incomplete_logs",
          reason: `本地对账率 ${(closureRatio * 100).toFixed(0)}% 低于门槛，暂不出具容量结论`,
        });
        continue;
      }

      if (!meetsMinDropThreshold) {
        results.push({
          bucketId,
          groupKey,
          windowKey: spec.key,
          windowMinutes: spec.minutes,
          startMs,
          endMs,
          snapshotCount: winSnaps.length,
          intervalCount: winSnaps.length - 1,
          netDropFrac,
          netDropPct,
          meetsMinDropThreshold: false,
          localCalls,
          localTotalTokens,
          localBaselineUsd,
          closureRatio,
          estimatedFullPoolUsd: null,
          estimatedPoolCiLow: null,
          estimatedPoolCiHigh: null,
          estimatedFullPoolTokens: null,
          usdPer1Pct: null,
          tokensPer1Pct: null,
          conclusionStatus: "insufficient_net_drop",
          reason: `累计净消耗 ${netDropPct.toFixed(2)}%（不足 5 个百分点），暂不输出确定性容量结论`,
        });
        continue;
      }

      const estimatedFullPoolUsd = localBaselineUsd > 0 ? localBaselineUsd / netDropFrac : null;
      const estimatedFullPoolTokens = localTotalTokens > 0 ? localTotalTokens / netDropFrac : null;
      const usdPer1Pct = localBaselineUsd > 0 ? localBaselineUsd / netDropPct : null;
      const tokensPer1Pct = localTotalTokens > 0 ? localTotalTokens / netDropPct : null;

      let estimatedPoolCiLow: number | null = null;
      let estimatedPoolCiHigh: number | null = null;
      const cleanWinIvs = winIntervals.filter(isCleanInterval);
      if (cleanWinIvs.length >= 4 && localBaselineUsd > 0) {
        const fitW = chooseSolverAndFit(cleanWinIvs);
        if (fitW.solver !== "none") {
          const refVecW = fitW.specs.map(
            (sp) => cleanWinIvs.reduce((s, iv) => s + sp.extract(iv), 0) / cleanWinIvs.length
          );
          const refUsdW = cleanWinIvs.reduce((s, iv) => s + iv.baselineUsd, 0) / cleanWinIvs.length;
          const capW = estimatePoolCapacityWithBootstrap(cleanWinIvs, fitW.specs, fitW.weights, refVecW, refUsdW);
          estimatedPoolCiLow = capW.ciLow;
          estimatedPoolCiHigh = capW.ciHigh;
        }
      }

      results.push({
        bucketId,
        groupKey,
        windowKey: spec.key,
        windowMinutes: spec.minutes,
        startMs,
        endMs,
        snapshotCount: winSnaps.length,
        intervalCount: winSnaps.length - 1,
        netDropFrac,
        netDropPct,
        meetsMinDropThreshold: true,
        localCalls,
        localTotalTokens,
        localBaselineUsd,
        closureRatio,
        estimatedFullPoolUsd,
        estimatedPoolCiLow,
        estimatedPoolCiHigh,
        estimatedFullPoolTokens,
        usdPer1Pct,
        tokensPer1Pct,
        conclusionStatus: "conclusive",
        reason: `净消耗 ${netDropPct.toFixed(2)}%（已达 >=5% 样本门槛）`,
      });
    }
  }

  return results;
}

function compute5hWeeklyRatio(
  snapshots: BucketSnapshotRow[],
  groupKey: QuotaBucketGroup
): { median: number | null; latest: number | null; sampleCount: number } | null {
  const ok = snapshots.filter((s) => s.status === "ok" && s.groupKey === groupKey);
  const weekly = ok.filter((s) => s.window === "weekly").sort((a, b) => a.capturedAtMs - b.capturedAtMs);
  const fiveH = ok.filter((s) => s.window === "5h").sort((a, b) => a.capturedAtMs - b.capturedAtMs);
  if (weekly.length < 2 || fiveH.length < 2) return null;

  const fiveBySnap = new Map<number, BucketSnapshotRow>();
  for (const s of fiveH) fiveBySnap.set(s.snapshotId, s);

  const ratios: number[] = [];
  for (let i = 1; i < weekly.length; i += 1) {
    const wPrev = weekly[i - 1];
    const wCurr = weekly[i];
    const fPrev = fiveBySnap.get(wPrev.snapshotId);
    const fCurr = fiveBySnap.get(wCurr.snapshotId);
    if (!fPrev || !fCurr) continue;
    if (isIdle5hBucket(fPrev) || isIdle5hBucket(fCurr)) continue;
    const dw = wPrev.remainingFraction - wCurr.remainingFraction;
    const d5 = fPrev.remainingFraction - fCurr.remainingFraction;
    if (dw > 1e-5 && d5 > 1e-5 && wCurr.resetTimeMs <= wPrev.resetTimeMs + 60_000 && fCurr.resetTimeMs <= fPrev.resetTimeMs + 60_000) {
      ratios.push(d5 / dw);
    }
  }
  if (ratios.length === 0) return null;
  return {
    median: median(ratios),
    latest: ratios[ratios.length - 1],
    sampleCount: ratios.length,
  };
}

function computePrediction(
  bucketSnaps: BucketSnapshotRow[],
  nowMs: number
): DepletionPrediction | null {
  const ok = bucketSnaps
    .filter((s) => s.status === "ok")
    .sort((a, b) => a.capturedAtMs - b.capturedAtMs);
  if (ok.length === 0) return null;
  const latest = ok[ok.length - 1];
  if (isIdle5hBucket(latest)) return null;

  const lookbackMs = latest.window === "weekly" ? 24 * 3_600_000 : 2 * 3_600_000;
  const minWindowMs = latest.capturedAtMs - lookbackMs;

  let activeDrop = 0;
  let activeHours = 0;
  const hourlyRates: number[] = [];

  for (let i = 1; i < ok.length; i += 1) {
    const prev = ok[i - 1];
    const curr = ok[i];
    if (curr.capturedAtMs < minWindowMs) continue;
    if (curr.remainingFraction > prev.remainingFraction + 0.005) continue;
    const dtHours = (curr.capturedAtMs - prev.capturedAtMs) / 3_600_000;
    if (dtHours <= 0 || dtHours > 6) continue;
    const drop = Math.max(0, prev.remainingFraction - curr.remainingFraction);
    activeDrop += drop;
    activeHours += dtHours;
    if (drop > 0) hourlyRates.push(drop / dtHours);
  }

  const remainingHoursBeforeReset =
    latest.resetTimeMs > nowMs ? (latest.resetTimeMs - nowMs) / 3_600_000 : 0;
  const safeHourlyPct =
    remainingHoursBeforeReset > 0 ? (latest.remainingFraction / remainingHoursBeforeReset) * 100 : 0;
  const safeDailyPct =
    remainingHoursBeforeReset > 0
      ? Math.min(latest.remainingFraction * 100, safeHourlyPct * 24)
      : latest.remainingFraction * 100;

  const ratePerHour = activeHours >= 0.05 ? activeDrop / activeHours : 0;
  const rateLowPerHour = hourlyRates.length >= 3 ? quantile(hourlyRates, 0.25) : ratePerHour * 0.7;
  const rateHighPerHour = hourlyRates.length >= 3 ? quantile(hourlyRates, 0.75) : ratePerHour * 1.3;

  const estimatedDepleteInHours =
    ratePerHour > 1e-6 ? latest.remainingFraction / ratePerHour : null;
  const estimatedDepleteAtMs =
    estimatedDepleteInHours !== null ? nowMs + estimatedDepleteInHours * 3_600_000 : null;
  const willDepleteBeforeReset =
    estimatedDepleteInHours !== null &&
    remainingHoursBeforeReset > 0 &&
    estimatedDepleteInHours < remainingHoursBeforeReset;

  return {
    bucketId: latest.bucketId,
    remainingFraction: latest.remainingFraction,
    resetTimeMs: latest.resetTimeMs,
    remainingHoursBeforeReset,
    ratePerHour,
    rateLowPerHour,
    rateHighPerHour,
    estimatedDepleteInHours,
    estimatedDepleteAtMs,
    willDepleteBeforeReset,
    safeHourlyPct,
    safeDailyPct,
    sampleHours: activeHours,
  };
}

function detectSequentialChangepoints(
  cleanIntervals: RawInterval[],
  allIntervals: RawInterval[],
  profile: AuditProfile
): {
  baseFit: ReturnType<typeof chooseSolverAndFit>;
  changepoints: Array<{
    tsMs: number;
    intervalIndex: number;
    kind: "pool_shrink" | "weight_shift" | "unobserved_leakage";
    magnitudePct: number | null;
    affectedFeatures: string[];
    detail: string;
    postFit: ReturnType<typeof chooseSolverAndFit> | null;
  }>;
  verdictOverride: "incomplete_logs" | null;
} {
  // Choose earliest stable baseline window (first cycle if >= 12 clean intervals, else first 14..24 clean intervals)
  if (cleanIntervals.length < 3) {
    return {
      baseFit: { solver: "none", specs: [], weights: [], X: [], y: [] },
      changepoints: [],
      verdictOverride: null,
    };
  }

  const baseSize =
    cleanIntervals.length >= 24
      ? Math.min(20, Math.floor(cleanIntervals.length * 0.35))
      : cleanIntervals.length >= 10
      ? Math.floor(cleanIntervals.length * 0.5)
      : cleanIntervals.length;

  const baseSlice = cleanIntervals.slice(0, baseSize);
  const baseFit = chooseSolverAndFit(baseSlice);
  if (baseFit.solver === "none" || cleanIntervals.length < 10) {
    return { baseFit, changepoints: [], verdictOverride: null };
  }

  // Evaluate baseline log-ratios to get noise scale
  const evalLogResiduals = (
    fit: ReturnType<typeof chooseSolverAndFit>,
    slice: RawInterval[]
  ): number[] => {
    return slice.map((iv) => {
      const xVec = fit.specs.map((sp) => sp.extract(iv));
      const pred = Math.max(1e-9, xVec.reduce((s, v, j) => s + v * fit.weights[j], 0));
      return Math.max(-2, Math.min(2, Math.log(Math.max(1e-9, iv.deltaFrac) / pred)));
    });
  };

  const baseRes = evalLogResiduals(baseFit, baseSlice);
  const baseSigma = Math.max(0.015, madScale(baseRes, 0));

  const changepoints: Array<{
    tsMs: number;
    intervalIndex: number;
    kind: "pool_shrink" | "weight_shift" | "unobserved_leakage";
    magnitudePct: number | null;
    affectedFeatures: string[];
    detail: string;
    postFit: ReturnType<typeof chooseSolverAndFit> | null;
  }> = [];

  let currentFit = baseFit;
  let scanStart = baseSize;

  while (scanStart < cleanIntervals.length - 3) {
    const res = evalLogResiduals(currentFit, cleanIntervals.slice(scanStart));
    const allow = Math.max(0.035, 0.75 * baseSigma);
    const threshold = Math.max(0.45, 5.0 * baseSigma);

    let S = 0;
    let onsetRel = 0;
    let triggerRel = -1;

    for (let i = 0; i < res.length; i += 1) {
      const nextS = S + (res[i] - allow);
      if (nextS <= 0) {
        S = 0;
        onsetRel = i + 1;
      } else {
        S = nextS;
        if (S > threshold) {
          triggerRel = i;
          break;
        }
      }
    }

    if (triggerRel < 0) break;

    const cpIdx = Math.min(cleanIntervals.length - 1, scanStart + onsetRel);
    const cpTs = cleanIntervals[cpIdx].curr.capturedAtMs;

    // Check closure ratio from cpTs to next boundary or end
    const segEndIdx = Math.min(cleanIntervals.length, cpIdx + Math.max(8, Math.floor((cleanIntervals.length - cpIdx) / 2)));
    const postSlice = cleanIntervals.slice(cpIdx, Math.max(cpIdx + 1, Math.min(cleanIntervals.length, cpIdx + 18)));

    // Check if there are unobserved intervals around/after cpTs
    const windowEndMs = postSlice[postSlice.length - 1].curr.capturedAtMs;
    const windowAll = allIntervals.filter((iv) => iv.curr.capturedAtMs >= cpTs && iv.curr.capturedAtMs <= windowEndMs);
    let obsSum = 0;
    let minPredObsSum = 0;
    for (const iv of windowAll) {
      if (iv.startsNewCycle || iv.flags.has("non_reset_rebound") || iv.flags.has("idle_sentinel")) continue;
      obsSum += iv.deltaFrac;
      const pred = Math.max(
        0,
        currentFit.specs.reduce((s, sp, j) => s + sp.extract(iv) * currentFit.weights[j], 0)
      );
      minPredObsSum += Math.min(pred, iv.deltaFrac);
    }
    const localClosure = obsSum > 0 ? minPredObsSum / obsSum : 1;

    if (localClosure * 100 < profile.closureMinPct && windowAll.some((w) => w.flags.has("unobserved_consumption"))) {
      changepoints.push({
        tsMs: cpTs,
        intervalIndex: cpIdx,
        kind: "unobserved_leakage",
        magnitudePct: null,
        affectedFeatures: [],
        detail: `检测到区间本地对账率仅 ${(localClosure * 100).toFixed(1)}%（存在本地 0 调用但官方扣减），疑似跨设备或后台未采集消耗`,
        postFit: null,
      });
      scanStart = Math.max(scanStart + triggerRel + 1, segEndIdx);
      continue;
    }

    // Fit post slice on same feature specs as currentFit to compare feature-by-feature
    let postFit: ReturnType<typeof chooseSolverAndFit> | null = null;
    if (postSlice.length >= Math.max(6, currentFit.specs.length)) {
      const Xp = postSlice.map((iv) => currentFit.specs.map((sp) => sp.extract(iv)));
      const yp = postSlice.map((iv) => iv.deltaFrac);
      const fitP = solveHuberNNLS(Xp, yp);
      postFit = {
        solver: currentFit.solver,
        specs: currentFit.specs,
        weights: fitP.weights,
        X: Xp,
        y: yp,
      };
    }

    if (postFit) {
      // Compare active features whose contribution in currentFit >= 5%
      const totalBasePred = postSlice.reduce(
        (s, iv) => s + currentFit.specs.reduce((ss, sp, j) => ss + sp.extract(iv) * currentFit.weights[j], 0),
        0
      );
      const ratios: Array<{ label: string; ratio: number }> = [];
      for (let j = 0; j < currentFit.specs.length; j += 1) {
        const contrib = postSlice.reduce(
          (s, iv) => s + currentFit.specs[j].extract(iv) * currentFit.weights[j],
          0
        );
        if (totalBasePred > 0 && contrib / totalBasePred < 0.05) continue;
        if (currentFit.weights[j] <= 1e-12) continue;
        ratios.push({
          label: currentFit.specs[j].label,
          ratio: postFit.weights[j] / currentFit.weights[j],
        });
      }

      if (ratios.length >= 2) {
        const vals = ratios.map((r) => r.ratio);
        const meanR = vals.reduce((a, b) => a + b, 0) / vals.length;
        const medR = median(vals);
        const stdR = Math.sqrt(vals.reduce((s, v) => s + (v - meanR) ** 2, 0) / vals.length);
        const cv = meanR > 0 ? stdR / meanR : 0;

        if (cv <= 0.22 && medR >= 1 + profile.shrinkAlertPct / 100) {
          const shrinkPct = (1 - 1 / medR) * 100;
          changepoints.push({
            tsMs: cpTs,
            intervalIndex: cpIdx,
            kind: "pool_shrink",
            magnitudePct: shrinkPct,
            affectedFeatures: ratios.map((r) => r.label),
            detail: `所有核心 Token 单位扣减同步放大约 ${medR.toFixed(2)}x（等效满池容量下降约 ${shrinkPct.toFixed(1)}%），判定为额度池整体缩水`,
            postFit,
          });
        } else if (cv > 0.22 && Math.max(...vals) >= 1 + profile.shrinkAlertPct / 100) {
          const shifted = ratios
            .filter((r) => r.ratio >= 1 + profile.shrinkAlertPct / 100)
            .map((r) => `${r.label} (${r.ratio.toFixed(2)}x)`);
          const maxR = Math.max(...vals);
          changepoints.push({
            tsMs: cpTs,
            intervalIndex: cpIdx,
            kind: "weight_shift",
            magnitudePct: (maxR - 1) * 100,
            affectedFeatures: shifted,
            detail: `不同 Token 类型扣减比例出现明显分化（CV=${cv.toFixed(2)}），疑似规则调整：${shifted.join("、")}`,
            postFit,
          });
        } else if (medR >= 1 + profile.shrinkAlertPct / 100) {
          const shrinkPct = (1 - 1 / medR) * 100;
          changepoints.push({
            tsMs: cpTs,
            intervalIndex: cpIdx,
            kind: "pool_shrink",
            magnitudePct: shrinkPct,
            affectedFeatures: ratios.map((r) => r.label),
            detail: `整体扣减率上升（等效满池下降约 ${shrinkPct.toFixed(1)}%）`,
            postFit,
          });
        }
      } else if (ratios.length === 1 && ratios[0].ratio >= 1 + profile.shrinkAlertPct / 100) {
        const shrinkPct = (1 - 1 / ratios[0].ratio) * 100;
        changepoints.push({
          tsMs: cpTs,
          intervalIndex: cpIdx,
          kind: "pool_shrink",
          magnitudePct: shrinkPct,
          affectedFeatures: [ratios[0].label],
          detail: `单位工作量扣减上升（等效容量下降约 ${shrinkPct.toFixed(1)}%）`,
          postFit,
        });
      }

      currentFit = postFit;
    }

    scanStart = Math.max(scanStart + triggerRel + 1, cpIdx + Math.min(12, Math.max(6, Math.floor((cleanIntervals.length - cpIdx) / 2))));
  }

  return { baseFit, changepoints, verdictOverride: null };
}

export function runQuotaAudit(
  snapshots: BucketSnapshotRow[],
  ledgerCalls: AuditLedgerCall[],
  profile: AuditProfile,
  profileEvents: ProfileEventRow[],
  options?: AuditRunOptions & { rawSnapshots?: RawSnapshotRow[] }
): QuotaAuditReport {
  const nowMs = options?.nowMs ?? Date.now();
  const localLogCapturedAtMs = options?.localLogCapturedAtMs ?? nowMs;
  const pricing = options?.baselinePricing ?? AUDIT_BASELINE_PRICING;
  const rawSnapshots = options?.rawSnapshots ?? [];
  const groupFilter = options?.groupFilter ?? "all";
  const windowFilter = options?.windowFilter ?? "all";
  const accountFilter = options?.accountFilter ?? "all";
  const planFilter = options?.planFilter ?? "all";

  const availableAccounts = [...new Set(snapshots.map((s) => s.accountLabel))].sort();
  const availablePlans = [...new Set(snapshots.map((s) => s.planLabel))].sort();
  const availableDevices = [...new Set(snapshots.map((s) => s.deviceHash))].sort();

  const filteredSnaps = snapshots.filter((s) => {
    if (groupFilter !== "all" && s.groupKey !== groupFilter) return false;
    if (windowFilter !== "all" && s.window !== windowFilter) return false;
    if (accountFilter !== "all" && s.accountLabel !== accountFilter) return false;
    if (planFilter !== "all" && s.planLabel !== planFilter) return false;
    return true;
  });

  const sortedRawSnapshots = [...rawSnapshots].sort((a, b) => a.capturedAtMs - b.capturedAtMs);
  const callIndex = buildCallIndex(ledgerCalls, pricing);
  const precisionMode = detectDataPrecision(filteredSnaps);
  const lagAnalysis = detectLagCorrelation(filteredSnaps, callIndex);
  const timeOffsetAnalysis = analyzeTimeOffset(filteredSnaps, callIndex, lagAnalysis);
  const postStopObservation = analyzePostStopDelayedDeductions(
    filteredSnaps,
    ledgerCalls,
    callIndex,
    nowMs
  );
  const lagSec = profile.settlementLagSec;

  const okAllSorted = filteredSnaps
    .filter((s) => s.status === "ok")
    .sort((a, b) => a.capturedAtMs - b.capturedAtMs || a.snapshotId - b.snapshotId);
  const latestOkOverall = okAllSorted.length > 0 ? okAllSorted[okAllSorted.length - 1] : null;
  const officialQuotaCapturedAtMs = latestOkOverall
    ? latestOkOverall.quotaCapturedAtMs || latestOkOverall.capturedAtMs
    : null;
  const snapshotLocalLogCapturedAtMs =
    latestOkOverall && latestOkOverall.localLogCapturedAtMs && latestOkOverall.localLogCapturedAtMs > 0
      ? latestOkOverall.localLogCapturedAtMs
      : null;
  const captureTimeGapMs =
    officialQuotaCapturedAtMs !== null
      ? (snapshotLocalLogCapturedAtMs ?? localLogCapturedAtMs) - officialQuotaCapturedAtMs
      : null;

  // Build live status per bucketId
  const snapsByBucket = new Map<string, BucketSnapshotRow[]>();
  for (const s of filteredSnaps) {
    const arr = snapsByBucket.get(s.bucketId) ?? [];
    arr.push(s);
    snapsByBucket.set(s.bucketId, arr);
  }

  const liveStatus: LiveBucketSummary[] = [];
  for (const [bucketId, arr] of [...snapsByBucket.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const ok = arr.filter((s) => s.status === "ok").sort((a, b) => a.capturedAtMs - b.capturedAtMs);
    if (ok.length === 0) continue;
    const latest = ok[ok.length - 1];
    liveStatus.push({
      bucketId,
      groupKey: latest.groupKey,
      groupName: latest.groupName,
      window: latest.window,
      remainingFraction: latest.remainingFraction,
      resetTimeMs: latest.resetTimeMs,
      resetTimeIso: latest.resetTimeIso,
      isIdle5hSentinel: isIdle5hBucket(latest),
      capturedAtMs: latest.capturedAtMs,
      models: latest.models,
      accountLabel: latest.accountLabel,
      planLabel: latest.planLabel,
      deviceHash: latest.deviceHash,
      prediction: computePrediction(ok, nowMs),
      fiveHourToWeeklyRatio:
        latest.window === "weekly" ? compute5hWeeklyRatio(filteredSnaps, latest.groupKey) : null,
    });
  }

  // Group snapshots by (accountLabel, planLabel, bucketId) so cycles never mix accounts/plans
  const seriesMap = new Map<string, BucketSnapshotRow[]>();
  for (const s of filteredSnaps) {
    const key = `${s.accountLabel}||${s.planLabel}||${s.bucketId}`;
    const arr = seriesMap.get(key) ?? [];
    arr.push(s);
    seriesMap.set(key, arr);
  }

  const rawIntervalsByBucket = new Map<string, RawInterval[]>();
  const allRawIntervals: RawInterval[] = [];

  for (const seriesRows of seriesMap.values()) {
    const rawIvs = buildRawIntervalsForBucket(
      seriesRows,
      sortedRawSnapshots,
      callIndex,
      profileEvents,
      lagSec,
      precisionMode
    );
    for (const iv of rawIvs) {
      allRawIntervals.push(iv);
      const list = rawIntervalsByBucket.get(iv.bucketId) ?? [];
      list.push(iv);
      rawIntervalsByBucket.set(iv.bucketId, list);
    }
  }

  // Detect abnormal burst deductions per bucket using MAD on active non-reset intervals
  for (const ivList of rawIntervalsByBucket.values()) {
    const activeDrops = ivList
      .filter((iv) => !iv.startsNewCycle && iv.deltaFrac > 1e-6)
      .map((iv) => iv.deltaFrac);
    const medDrop = median(activeDrops);
    const scaleDrop = Math.max(0.005, madScale(activeDrops, medDrop));
    for (const iv of ivList) {
      if (
        !iv.startsNewCycle &&
        iv.deltaFrac > 0.01 &&
        iv.deltaFrac > medDrop + 5 * scaleDrop &&
        (iv.baselineUsd <= 0 || iv.deltaFrac > Math.max(0.02, medDrop * 4))
      ) {
        iv.flags.add("abnormal_burst");
      }
    }
  }

  // Choose primary weekly bucket for main statistical audit verdict
  const focusBucketId =
    groupFilter === "3p"
      ? "3p-weekly"
      : rawIntervalsByBucket.has("gemini-weekly")
      ? "gemini-weekly"
      : [...rawIntervalsByBucket.keys()].find((k) => k.endsWith("weekly")) ??
        [...rawIntervalsByBucket.keys()][0] ??
        "gemini-weekly";

  const allFocusRaw = [...(rawIntervalsByBucket.get(focusBucketId) ?? [])].sort(
    (a, b) => a.prev.capturedAtMs - b.prev.capturedAtMs
  );
  // Never mix distinct accounts or plans inside regression/changepoint verdict
  const focusPairCounts = new Map<string, number>();
  for (const iv of allFocusRaw) {
    const k = `${iv.accountLabel}||${iv.planLabel}`;
    focusPairCounts.set(k, (focusPairCounts.get(k) ?? 0) + 1);
  }
  const profilePairKey = `${profile.accountLabel}||${profile.planLabel}`;
  const targetPairKey =
    accountFilter !== "all" || planFilter !== "all"
      ? [...focusPairCounts.keys()][0] ?? profilePairKey
      : focusPairCounts.has(profilePairKey)
      ? profilePairKey
      : [...focusPairCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? profilePairKey;
  const focusRaw = allFocusRaw.filter(
    (iv) => `${iv.accountLabel}||${iv.planLabel}` === targetPairKey
  );
  const focusClean = focusRaw.filter(isCleanInterval);

  // Build global/focus model & predictions for all intervals
  const focusCpResult = detectSequentialChangepoints(focusClean, focusRaw, profile);
  const globalFitByBucket = new Map<string, ReturnType<typeof chooseSolverAndFit>>();
  for (const [bId, ivs] of rawIntervalsByBucket.entries()) {
    const clean = ivs.filter(isCleanInterval);
    globalFitByBucket.set(bId, chooseSolverAndFit(clean));
  }

  // Build piecewise regime fit lookup for focusBucketId so post-changepoint intervals use updated regime weights
  const getRegimeFitForTs = (
    tsMs: number,
    fallback: ReturnType<typeof chooseSolverAndFit>
  ): ReturnType<typeof chooseSolverAndFit> => {
    let active = fallback;
    for (const cp of focusCpResult.changepoints) {
      if (cp.postFit && tsMs >= cp.tsMs) {
        active = cp.postFit;
      }
    }
    return active;
  };

  // Assign cycle IDs and build AuditedCycles & AuditedIntervals
  const cycles: AuditedCycle[] = [];
  const auditedIntervals: AuditedInterval[] = [];
  const events: AuditEvent[] = [];
  const cycleLastChunks = new Map<string, RawInterval[]>();

  for (const [bId, ivList] of [...rawIntervalsByBucket.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    ivList.sort((a, b) => a.prev.capturedAtMs - b.prev.capturedAtMs);
    const bucketFit = globalFitByBucket.get(bId) ?? { solver: "none", specs: [], weights: [], X: [], y: [] };

    // Split into cycles (never bridge across reset OR account/plan switch)
    const cycleChunks: RawInterval[][] = [];
    let currChunk: RawInterval[] = [];
    for (const iv of ivList) {
      const prevIv = currChunk[currChunk.length - 1];
      const accountOrPlanChanged =
        Boolean(prevIv) &&
        (iv.accountLabel !== prevIv.accountLabel || iv.planLabel !== prevIv.planLabel);
      if ((iv.startsNewCycle || accountOrPlanChanged) && currChunk.length > 0) {
        cycleChunks.push(currChunk);
        currChunk = [];
      }
      if (accountOrPlanChanged && !iv.flags.has("profile_switch")) {
        iv.flags.add("profile_switch");
        iv.resetReason = "账户或套餐切换";
      }
      currChunk.push(iv);
    }
    if (currChunk.length > 0) cycleChunks.push(currChunk);

    // Reference workload vector for standardized capacity comparison across cycles
    const allCleanInBucket = ivList.filter(isCleanInterval);
    const refSlice = allCleanInBucket.slice(0, Math.min(allCleanInBucket.length, 20));
    const refWorkVec =
      bucketFit.specs.length > 0 && refSlice.length > 0
        ? bucketFit.specs.map(
            (sp) => refSlice.reduce((s, iv) => s + sp.extract(iv), 0) / refSlice.length
          )
        : [];
    const refBaselineUsd =
      refSlice.length > 0
        ? refSlice.reduce((s, iv) => s + iv.baselineUsd, 0) / refSlice.length
        : 0;

    let prevCycleTopModel = "";

    cycleChunks.forEach((chunk, cIdx) => {
      const cycleId = `${bId}-c${cIdx + 1}`;
      const first = chunk[0];
      const last = chunk[chunk.length - 1];
      cycleLastChunks.set(`${last.accountLabel}||${last.planLabel}||${bId}`, chunk);
      const resetReason =
        cIdx === 0
          ? "初始观测周期"
          : first.resetReason ||
            (first.flags.has("profile_switch") ? "账户或套餐切换" : "周期重置");

      const cleanInCycle = chunk.filter(isCleanInterval);
      const excludedCount = chunk.length - cleanInCycle.length;

      let observedDropFrac = 0;
      let signedNetDropFrac = 0;
      let localCalls = 0;
      let localUncached = 0;
      let localCached = 0;
      let localVisOut = 0;
      let localThinking = 0;
      let localUsd = 0;
      let obsSumForClosure = 0;
      let minPredObsForClosure = 0;
      const famUsd = new Map<string, number>();

      for (const iv of chunk) {
        const clean = isCleanInterval(iv);
        const activeFit =
          bId === focusBucketId && focusCpResult.baseFit.solver !== "none"
            ? getRegimeFitForTs(iv.curr.capturedAtMs, focusCpResult.baseFit)
            : bucketFit;
        let pred: number | null = null;
        if (activeFit.solver !== "none" && !iv.startsNewCycle && !iv.flags.has("idle_sentinel")) {
          pred = Math.max(
            0,
            activeFit.specs.reduce((s, sp, j) => s + sp.extract(iv) * activeFit.weights[j], 0)
          );
        }
        const residual = pred !== null ? iv.deltaFrac - pred : null;

        if (!iv.startsNewCycle && !iv.flags.has("idle_sentinel")) {
          signedNetDropFrac += iv.prev.remainingFraction - iv.curr.remainingFraction;
        }
        if (!iv.startsNewCycle && !iv.flags.has("non_reset_rebound") && !iv.flags.has("idle_sentinel")) {
          observedDropFrac += iv.deltaFrac;
          obsSumForClosure += iv.deltaFrac;
          if (pred !== null) {
            minPredObsForClosure += Math.min(pred, iv.deltaFrac);
          }
        }

        localCalls += iv.calls.length;
        localUncached += iv.uncachedTokens;
        localCached += iv.cachedTokens;
        localVisOut += iv.visibleOutputTokens;
        localThinking += iv.thinkingTokens;
        localUsd += iv.baselineUsd;
        for (const mb of iv.modelBreakdown) {
          famUsd.set(mb.modelFamily, (famUsd.get(mb.modelFamily) ?? 0) + mb.baselineUsd);
        }

        const totalIn = iv.uncachedTokens + iv.cachedTokens;
        auditedIntervals.push({
          id: iv.id,
          cycleId,
          bucketId: iv.bucketId,
          groupKey: iv.groupKey,
          window: iv.window,
          accountLabel: iv.accountLabel,
          planLabel: iv.planLabel,
          startMs: iv.prev.capturedAtMs,
          endMs: iv.curr.capturedAtMs,
          startFrac: iv.prev.remainingFraction,
          endFrac: iv.curr.remainingFraction,
          deltaFrac: iv.deltaFrac,
          predictedFrac: pred,
          residualFrac: residual,
          callsCount: iv.calls.length,
          straddlingCount: iv.straddlingCount,
          uncachedTokens: iv.uncachedTokens,
          cachedTokens: iv.cachedTokens,
          visibleOutputTokens: iv.visibleOutputTokens,
          thinkingTokens: iv.thinkingTokens,
          hitRate: totalIn > 0 ? iv.cachedTokens / totalIn : 0,
          baselineUsd: iv.baselineUsd,
          modelBreakdown: iv.modelBreakdown,
          flags: [...iv.flags],
          isClean: clean,
          deviceHashes: iv.deviceHashes,
        });

        // Emit timeline events
        if (iv.flags.has("early_reset")) {
          events.push({
            id: `ev-early-${iv.id}`,
            tsMs: iv.curr.capturedAtMs,
            endMs: iv.curr.capturedAtMs,
            kind: "early_reset",
            severity: "warn",
            bucketId: iv.bucketId,
            groupKey: iv.groupKey,
            window: iv.window,
            title: "检测到提前重置",
            detail: `距离原定重置时间提前刷新（剩余额度从 ${(iv.prev.remainingFraction * 100).toFixed(2)}% 恢复至 ${(iv.curr.remainingFraction * 100).toFixed(2)}%）`,
            intervalId: iv.id,
          });
        } else if (iv.flags.has("normal_reset")) {
          events.push({
            id: `ev-reset-${iv.id}`,
            tsMs: iv.curr.capturedAtMs,
            endMs: iv.curr.capturedAtMs,
            kind: "normal_reset",
            severity: "info",
            bucketId: iv.bucketId,
            groupKey: iv.groupKey,
            window: iv.window,
            title: "周期正常重置",
            detail: `额度刷新至 ${(iv.curr.remainingFraction * 100).toFixed(2)}%`,
            intervalId: iv.id,
          });
        }
        if (iv.flags.has("non_reset_rebound")) {
          events.push({
            id: `ev-rebound-${iv.id}`,
            tsMs: iv.curr.capturedAtMs,
            endMs: iv.curr.capturedAtMs,
            kind: "non_reset_rebound",
            severity: "warn",
            bucketId: iv.bucketId,
            groupKey: iv.groupKey,
            window: iv.window,
            title: "非重置额度回升",
            detail: `重置时间未推进但剩余额度从 ${(iv.prev.remainingFraction * 100).toFixed(3)}% 升至 ${(iv.curr.remainingFraction * 100).toFixed(3)}%（可能为官方回调或延迟冲正，已自动排除不计入消耗）`,
            intervalId: iv.id,
          });
        }
        if (iv.flags.has("profile_switch")) {
          events.push({
            id: `ev-prof-${iv.id}`,
            tsMs: iv.curr.capturedAtMs,
            endMs: iv.curr.capturedAtMs,
            kind: "profile_switch",
            severity: "info",
            bucketId: iv.bucketId,
            groupKey: iv.groupKey,
            window: iv.window,
            title: "账户或套餐标签变更",
            detail: `切换至 ${iv.accountLabel}/${iv.planLabel}，已独立切分周期`,
            intervalId: iv.id,
          });
        }
        if (iv.flags.has("collection_gap")) {
          events.push({
            id: `ev-gap-${iv.id}`,
            tsMs: iv.prev.capturedAtMs,
            endMs: iv.curr.capturedAtMs,
            kind: "collection_gap",
            severity: "warn",
            bucketId: iv.bucketId,
            groupKey: iv.groupKey,
            window: iv.window,
            title: "采集空窗期",
            detail: `相邻成功快照间隔 ${((iv.curr.capturedAtMs - iv.prev.capturedAtMs) / 3_600_000).toFixed(1)} 小时，该区间不参与模型拟合`,
            intervalId: iv.id,
          });
        }
        if (iv.flags.has("abnormal_burst")) {
          events.push({
            id: `ev-burst-${iv.id}`,
            tsMs: iv.curr.capturedAtMs,
            endMs: iv.curr.capturedAtMs,
            kind: "abnormal_burst_deduction",
            severity: "critical",
            bucketId: iv.bucketId,
            groupKey: iv.groupKey,
            window: iv.window,
            title: "异常集中扣减",
            detail: `单区间突降 ${(iv.deltaFrac * 100).toFixed(2)}%，本地对照费用 $${iv.baselineUsd.toFixed(3)}`,
            intervalId: iv.id,
            deltaFrac: iv.deltaFrac,
          });
        }
        if (iv.flags.has("unobserved_consumption")) {
          events.push({
            id: `ev-unobs-${iv.id}`,
            tsMs: iv.curr.capturedAtMs,
            endMs: iv.curr.capturedAtMs,
            kind: "unobserved_leakage",
            severity: "warn",
            bucketId: iv.bucketId,
            groupKey: iv.groupKey,
            window: iv.window,
            title: "本地无调用记录但额度下降",
            detail: `官方扣减 ${(iv.deltaFrac * 100).toFixed(3)}%，本机对应时间窗未见本地调用（可能来自其他设备或后台请求）`,
            intervalId: iv.id,
            deltaFrac: iv.deltaFrac,
          });
        }
      }

      const netDropFrac = Math.max(0, signedNetDropFrac);
      const meetsMinDropThreshold = netDropFrac >= MIN_CONCLUSIVE_NET_DROP_FRAC;

      // Per-cycle regression capacity — strictly suppress deterministic pool estimates when cumulative net drop < 5%
      let estPoolUsd: number | null = null;
      let ciLow: number | null = null;
      let ciHigh: number | null = null;

      if (meetsMinDropThreshold) {
        if (cleanInCycle.length >= 6 && bucketFit.specs.length > 0 && refBaselineUsd > 0) {
          const Xc = cleanInCycle.map((iv) => bucketFit.specs.map((sp) => sp.extract(iv)));
          const yc = cleanInCycle.map((iv) => iv.deltaFrac);
          const fitC = solveHuberNNLS(Xc, yc);
          const cap = estimatePoolCapacityWithBootstrap(
            cleanInCycle,
            bucketFit.specs,
            fitC.weights,
            refWorkVec,
            refBaselineUsd
          );
          estPoolUsd = cap.poolUsd;
          ciLow = cap.ciLow;
          ciHigh = cap.ciHigh;
        } else if (cleanInCycle.length >= 3) {
          const cleanDrop = cleanInCycle.reduce((s, iv) => s + iv.deltaFrac, 0);
          const cleanUsd = cleanInCycle.reduce((s, iv) => s + iv.baselineUsd, 0);
          if (cleanDrop > 1e-4 && cleanUsd > 0) {
            estPoolUsd = cleanUsd / cleanDrop;
          }
        }
      }

      const closureRatio = obsSumForClosure > 0 ? Math.min(1, Math.max(0, minPredObsForClosure / obsSumForClosure)) : 1;

      const cleanDropSum = cleanInCycle.reduce((s, iv) => s + iv.deltaFrac, 0);
      const cleanCallsSum = cleanInCycle.reduce((s, iv) => s + iv.calls.length, 0);
      const cleanTokensSum = cleanInCycle.reduce(
        (s, iv) => s + iv.uncachedTokens + iv.cachedTokens + iv.visibleOutputTokens + iv.thinkingTokens,
        0
      );
      const cleanUsdSum = cleanInCycle.reduce((s, iv) => s + iv.baselineUsd, 0);
      const cleanPct = cleanDropSum * 100;

      const dominantModels = [...famUsd.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([modelFamily, usd]) => ({
          modelFamily,
          shareUsd: localUsd > 0 ? usd / localUsd : 0,
        }));
      const topModel = dominantModels[0]?.modelFamily ?? "";
      const modelMixShifted = Boolean(prevCycleTopModel && topModel && topModel !== prevCycleTopModel);
      if (topModel) prevCycleTopModel = topModel;

      let confidence: ConfidenceLevel = "insufficient";
      if (meetsMinDropThreshold) {
        if (cleanInCycle.length >= 12 && cleanDropSum >= 0.05 && closureRatio * 100 >= profile.closureMinPct) {
          confidence = "high";
        } else if (cleanInCycle.length >= 6 && cleanDropSum >= 0.05) {
          confidence = "medium";
        } else if (cleanInCycle.length >= 3) {
          confidence = "low";
        }
      }

      const cycleTotalIn = localUncached + localCached;
      cycles.push({
        cycleId,
        cycleIndex: cIdx + 1,
        bucketId: bId,
        groupKey: first.groupKey,
        window: first.window,
        accountLabel: first.accountLabel,
        planLabel: first.planLabel,
        startMs: first.prev.capturedAtMs,
        endMs: last.curr.capturedAtMs,
        resetReason,
        isActive: cIdx === cycleChunks.length - 1,
        snapshotCount: chunk.length + 1,
        intervalCount: chunk.length,
        cleanIntervalCount: cleanInCycle.length,
        excludedIntervalCount: excludedCount,
        observedDropFrac,
        netDropFrac,
        meetsMinDropThreshold,
        localCalls,
        localUncachedTokens: localUncached,
        localCachedTokens: localCached,
        localVisibleOutputTokens: localVisOut,
        localThinkingTokens: localThinking,
        localBaselineUsd: localUsd,
        hitRate: cycleTotalIn > 0 ? localCached / cycleTotalIn : 0,
        dominantModels,
        modelMixShifted,
        estimatedFullPoolUsd: estPoolUsd,
        estimatedPoolCiLow: ciLow,
        estimatedPoolCiHigh: ciHigh,
        workPer1Pct: {
          calls: cleanPct > 0.01 ? cleanCallsSum / cleanPct : null,
          totalTokens: cleanPct > 0.01 ? cleanTokensSum / cleanPct : null,
          baselineUsd: cleanPct > 0.01 ? cleanUsdSum / cleanPct : null,
        },
        closureRatio,
        confidence,
      });
    });
  }

  // Add changepoint events from focus bucket
  for (const cp of focusCpResult.changepoints) {
    events.push({
      id: `ev-cp-${cp.tsMs}-${cp.kind}`,
      tsMs: cp.tsMs,
      endMs: cp.tsMs,
      kind:
        cp.kind === "pool_shrink"
          ? "changepoint_pool_shrink"
          : cp.kind === "weight_shift"
          ? "changepoint_weight_shift"
          : "unobserved_leakage",
      severity: cp.kind === "unobserved_leakage" ? "warn" : "critical",
      bucketId: focusBucketId,
      groupKey: focusBucketId.startsWith("3p") ? "3p" : "gemini",
      window: focusBucketId.endsWith("5h") ? "5h" : "weekly",
      title:
        cp.kind === "pool_shrink"
          ? "计量突变点：疑似额度池缩水"
          : cp.kind === "weight_shift"
          ? "计量突变点：疑似模型或缓存计费权重变化"
          : "计量偏离：本地记录不完整",
      detail: cp.detail,
    });
  }

  // Add post-stop delayed deduction events
  for (const psEv of postStopObservation.events) {
    events.push({
      id: `ev-${psEv.id}`,
      tsMs: psEv.intervalEndMs,
      endMs: psEv.intervalEndMs,
      kind: "post_stop_delayed_deduction",
      severity: "warn",
      bucketId: psEv.bucketId,
      groupKey: psEv.groupKey,
      window: psEv.bucketId.endsWith("5h") ? "5h" : "weekly",
      title: "停用调用后观测到延迟补扣",
      detail: `停止调用后第 ${formatSecZh(psEv.delayAfterStopSec)} 观测到补扣 ${psEv.deltaPct.toFixed(3)}%`,
      deltaFrac: psEv.deltaFrac,
    });
  }

  events.sort((a, b) => b.tsMs - a.tsMs);

  // Build overall AuditVerdict on focusBucketId
  const focusFit = focusCpResult.baseFit;
  let globalObsSum = 0;
  let focusSignedNetDropFrac = 0;
  let globalMinPredObs = 0;
  for (const iv of focusRaw) {
    if (!iv.startsNewCycle && !iv.flags.has("idle_sentinel")) {
      focusSignedNetDropFrac += iv.prev.remainingFraction - iv.curr.remainingFraction;
    }
    if (iv.startsNewCycle || iv.flags.has("non_reset_rebound") || iv.flags.has("idle_sentinel")) continue;
    globalObsSum += iv.deltaFrac;
    const activeFit = getRegimeFitForTs(iv.curr.capturedAtMs, focusFit);
    if (activeFit.solver !== "none") {
      const pred = Math.max(
        0,
        activeFit.specs.reduce((s, sp, j) => s + sp.extract(iv) * activeFit.weights[j], 0)
      );
      globalMinPredObs += Math.min(pred, iv.deltaFrac);
    }
  }
  const focusClosureRatio = globalObsSum > 0 ? Math.min(1, Math.max(0, globalMinPredObs / globalObsSum)) : 1;
  const focusNetDropFrac = Math.max(0, focusSignedNetDropFrac);
  const focusNetDropPct = focusNetDropFrac * 100;
  const meetsFocusThreshold = focusNetDropFrac >= MIN_CONCLUSIVE_NET_DROP_FRAC;

  // Compute baseline vs current standardized full-pool USD
  let baselinePoolUsd: number | null = null;
  let currentPoolUsd: number | null = null;
  let poolCiLow: number | null = null;
  let poolCiHigh: number | null = null;
  let poolChangePct: number | null = null;

  const baseCount =
    focusClean.length >= 24
      ? Math.min(20, Math.floor(focusClean.length * 0.35))
      : focusClean.length >= 10
      ? Math.floor(focusClean.length * 0.5)
      : focusClean.length;
  const baseCleanSlice = focusClean.slice(0, baseCount);
  const refVec =
    focusFit.specs.length > 0 && baseCleanSlice.length > 0
      ? focusFit.specs.map((sp) => baseCleanSlice.reduce((s, iv) => s + sp.extract(iv), 0) / baseCleanSlice.length)
      : [];
  const refUsd =
    baseCleanSlice.length > 0
      ? baseCleanSlice.reduce((s, iv) => s + iv.baselineUsd, 0) / baseCleanSlice.length
      : 0;

  if (focusFit.solver !== "none" && refUsd > 0 && meetsFocusThreshold && focusClosureRatio * 100 >= profile.closureMinPct) {
    const baseCap = estimatePoolCapacityWithBootstrap(
      baseCleanSlice,
      focusFit.specs,
      focusFit.weights,
      refVec,
      refUsd
    );
    baselinePoolUsd = baseCap.poolUsd;
    poolCiLow = baseCap.ciLow;
    poolCiHigh = baseCap.ciHigh;

    const latestShrinkOrShift = [...focusCpResult.changepoints]
      .reverse()
      .find((c) => c.kind === "pool_shrink" || c.kind === "weight_shift");
    if (latestShrinkOrShift?.postFit) {
      const tailSlice = focusClean.slice(latestShrinkOrShift.intervalIndex);
      const postCap = estimatePoolCapacityWithBootstrap(
        tailSlice,
        latestShrinkOrShift.postFit.specs,
        latestShrinkOrShift.postFit.weights,
        refVec,
        refUsd
      );
      currentPoolUsd = postCap.poolUsd;
      if (postCap.ciLow !== null) poolCiLow = postCap.ciLow;
      if (postCap.ciHigh !== null) poolCiHigh = postCap.ciHigh;
      if (baselinePoolUsd && currentPoolUsd) {
        poolChangePct = ((currentPoolUsd - baselinePoolUsd) / baselinePoolUsd) * 100;
      }
    } else {
      currentPoolUsd = baselinePoolUsd;
      poolChangePct = 0;
    }
  }

  // Out-of-sample R^2 using first 60% train -> last 40% clean intervals (if no changepoint) or on base slice
  let outOfSampleR2: number | null = null;
  if (focusClean.length >= 10) {
    const split = Math.floor(focusClean.length * 0.6);
    const trainFit = chooseSolverAndFit(focusClean.slice(0, split));
    if (trainFit.solver !== "none") {
      const testSlice = focusClean.slice(split);
      const ys = testSlice.map((iv) => iv.deltaFrac);
      const yHat = testSlice.map((iv) =>
        Math.max(
          0,
          trainFit.specs.reduce((s, sp, j) => s + sp.extract(iv) * trainFit.weights[j], 0)
        )
      );
      const meanY = ys.reduce((a, b) => a + b, 0) / ys.length;
      const ssTot = ys.reduce((s, v) => s + (v - meanY) ** 2, 0);
      const ssRes = ys.reduce((s, v, i) => s + (v - yHat[i]) ** 2, 0);
      if (ssTot > 1e-15) {
        outOfSampleR2 = Math.max(-1, Math.min(1, 1 - ssRes / ssTot));
      }
    }
  }

  let sampleConfidence: ConfidenceLevel = "insufficient";
  const focusDropSum = focusClean.reduce((s, iv) => s + iv.deltaFrac, 0);
  if (meetsFocusThreshold) {
    if (focusClean.length >= 12 && focusDropSum >= 0.05 && focusClosureRatio * 100 >= profile.closureMinPct) {
      sampleConfidence = "high";
    } else if (focusClean.length >= 6 && focusDropSum >= 0.05) {
      sampleConfidence = "medium";
    } else if (focusClean.length >= 3) {
      sampleConfidence = "low";
    }
  }

  // Primary verdict classification — strictly obeys closureRatio AND >=5% net-drop gates!
  let verdictCode: AuditVerdictCode = "normal";
  let headline = "当前有效容量稳定，未发现异常缩水";
  let explanation = "本地账本与官方额度变化基本吻合，暂未触发缩水或计费规则突变提醒。";

  const hasPoolShrinkCp = focusCpResult.changepoints.find((c) => c.kind === "pool_shrink");
  const hasWeightShiftCp = focusCpResult.changepoints.find((c) => c.kind === "weight_shift");
  const hasLeakageCp = focusCpResult.changepoints.find((c) => c.kind === "unobserved_leakage");

  if (focusClosureRatio * 100 < profile.closureMinPct) {
    verdictCode = "incomplete_logs";
    headline = "本地记录不完整，已禁止判定官方缩水";
    explanation = `当前本地对账率仅 ${(focusClosureRatio * 100).toFixed(1)}%（低于 ${profile.closureMinPct}% 门槛），存在本地查不到对应调用却发生额度扣减的情况（常见于多台设备共用同一账号）。为避免误报，系统拒绝在此时判定额度缩水。`;
    baselinePoolUsd = null;
    currentPoolUsd = null;
    poolChangePct = null;
    poolCiLow = null;
    poolCiHigh = null;
  } else if (!meetsFocusThreshold) {
    verdictCode = "insufficient_data";
    headline = "累计净消耗不足 5%，暂不输出确定性容量结论";
    explanation = `当前累计净消耗仅 ${focusNetDropPct.toFixed(2)}%（需至少达到 5.00 个百分点且不含未对齐空白才可输出有效容量推算）。`;
    baselinePoolUsd = null;
    currentPoolUsd = null;
    poolChangePct = null;
    poolCiLow = null;
    poolCiHigh = null;
    sampleConfidence = "insufficient";
  } else if (focusClean.length < 3 || focusFit.solver === "none") {
    verdictCode = "insufficient_data";
    headline = "样本积累中，暂无法推算有效容量";
    explanation = `当前仅有 ${focusClean.length} 个有效干净采样区间（至少需要 3 个非重置且本地调用对齐的区间）。保持插件运行持续采样后将自动开始推算。`;
    baselinePoolUsd = null;
    currentPoolUsd = null;
    poolChangePct = null;
    poolCiLow = null;
    poolCiHigh = null;
  } else if (hasWeightShiftCp && (!hasPoolShrinkCp || focusCpResult.changepoints[focusCpResult.changepoints.length - 1].kind === "weight_shift")) {
    verdictCode = "weight_shift";
    headline = "检测到计费权重规则变化（部分模型/缓存比例改动）";
    explanation = hasWeightShiftCp.detail;
  } else if (hasPoolShrinkCp) {
    verdictCode = "pool_shrink";
    headline = `疑似额度池有效容量缩水约 ${hasPoolShrinkCp.magnitudePct?.toFixed(1) ?? ""}%`;
    explanation = hasPoolShrinkCp.detail;
  } else if (hasLeakageCp) {
    verdictCode = "incomplete_logs";
    headline = "部分区间存在未记录消耗";
    explanation = hasLeakageCp.detail;
  }

  const latestCp = focusCpResult.changepoints[focusCpResult.changepoints.length - 1] ?? null;
  const featureWeights: FeatureWeightSummary[] = focusFit.specs.map((sp, j) => {
    const baseW = focusFit.weights[j];
    const postW = latestCp?.postFit ? latestCp.postFit.weights[j] : null;
    return {
      feature: sp.id,
      label: sp.label,
      baseWeightPerMillion: baseW,
      postWeightPerMillion: postW,
      ratio: postW !== null && baseW > 1e-12 ? postW / baseW : null,
    };
  });

  // Model & cache-tier consumption breakdown across clean weekly intervals (or all clean intervals)
  const modelMap = new Map<string, ModelConsumptionRow>();
  const weeklyIvs = auditedIntervals.filter((iv) => iv.window === "weekly" && !iv.flags.includes("idle_sentinel"));
  const tierSource = weeklyIvs.length > 0 ? weeklyIvs : auditedIntervals;

  for (const iv of tierSource) {
    for (const mb of iv.modelBreakdown) {
      const key = `${iv.groupKey}::${mb.modelFamily}`;
      const row = modelMap.get(key) ?? {
        modelFamily: mb.modelFamily,
        groupKey: iv.groupKey,
        calls: 0,
        uncached: 0,
        cached: 0,
        visibleOutput: 0,
        thinking: 0,
        hitRate: 0,
        baselineUsd: 0,
        attributedQuotaPct: null,
        usdPer1Pct: null,
      };
      row.calls += mb.calls;
      row.uncached += mb.uncached;
      row.cached += mb.cached;
      row.visibleOutput += mb.visibleOutput;
      row.thinking += mb.thinking;
      row.baselineUsd += mb.baselineUsd;
      modelMap.set(key, row);
    }
  }

  const modelBreakdown = [...modelMap.values()]
    .map((m) => {
      const totIn = m.uncached + m.cached;
      // Estimate attributed quota % if focus fit covers it or proportional to clean intervals
      let attrPct: number | null = null;
      if (focusFit.solver === "huber_nnls_per_family" && m.groupKey === (focusBucketId.startsWith("3p") ? "3p" : "gemini")) {
        let sumAttr = 0;
        let matchedAny = false;
        focusFit.specs.forEach((sp, j) => {
          if (sp.id.startsWith(`${m.modelFamily}::`)) {
            matchedAny = true;
            const kind = sp.id.split("::")[1];
            const val =
              kind === "uncached"
                ? m.uncached / 1_000_000
                : kind === "cached"
                ? m.cached / 1_000_000
                : kind === "visible_output"
                ? m.visibleOutput / 1_000_000
                : m.thinking / 1_000_000;
            sumAttr += val * focusFit.weights[j] * 100;
          }
        });
        if (matchedAny) attrPct = sumAttr;
      }
      return {
        ...m,
        hitRate: totIn > 0 ? m.cached / totIn : 0,
        attributedQuotaPct: attrPct,
        usdPer1Pct: attrPct !== null && attrPct > 0.01 ? m.baselineUsd / attrPct : null,
      };
    })
    .sort((a, b) => b.baselineUsd - a.baselineUsd);

  const tierDefs = [
    { tier: "low", label: "低缓存命中 (<50%)", min: 0, max: 0.5 },
    { tier: "mid", label: "中缓存命中 (50%–85%)", min: 0.5, max: 0.85 },
    { tier: "high", label: "高缓存命中 (>=85%)", min: 0.85, max: 1.01 },
  ];
  const cacheTierBreakdown: CacheTierRow[] = tierDefs.map((td) => {
    const cleanSubset = tierSource.filter(
      (iv) => iv.isClean && iv.hitRate >= td.min && iv.hitRate < td.max
    );
    const calls = cleanSubset.reduce((s, iv) => s + iv.callsCount, 0);
    const cached = cleanSubset.reduce((s, iv) => s + iv.cachedTokens, 0);
    const uncached = cleanSubset.reduce((s, iv) => s + iv.uncachedTokens, 0);
    const usd = cleanSubset.reduce((s, iv) => s + iv.baselineUsd, 0);
    const dropPct = cleanSubset.reduce((s, iv) => s + iv.deltaFrac * 100, 0);
    const totIn = cached + uncached;
    return {
      tier: td.tier,
      label: td.label,
      intervals: cleanSubset.length,
      calls,
      hitRate: totIn > 0 ? cached / totIn : 0,
      baselineUsd: usd,
      observedDropPct: dropPct,
      usdPer1Pct: dropPct > 0.01 ? usd / dropPct : null,
    };
  });

  const rollingCapacities = computeRollingCapacities({
    allRawIntervals,
    cycleLastChunks,
    snapshots: filteredSnaps,
    callIndex,
    lagSec,
    profile,
  });

  // Sort intervals newest-first for UI inspection
  auditedIntervals.sort((a, b) => b.endMs - a.endMs);
  cycles.sort((a, b) => b.endMs - a.endMs);

  return {
    meta: {
      generatedAt: new Date(nowMs).toISOString(),
      nowMs,
      timestamps: {
        officialQuotaCapturedAtMs,
        localLogCapturedAtMs,
        localLogLatestCallMs: postStopObservation.lastLocalCallMs,
        snapshotLocalLogCapturedAtMs,
        captureTimeGapMs,
      },
      pricingVersion: AUDIT_PRICING_VERSION,
      dataPrecisionMode: precisionMode,
      settlementLagAppliedSec: lagSec,
      optimalLagAnalysis: lagAnalysis,
      filters: {
        group: groupFilter,
        window: windowFilter,
        accountLabel: accountFilter,
        planLabel: planFilter,
      },
      availableAccounts,
      availablePlans,
      availableDevices,
    },
    profile,
    liveStatus,
    verdict: {
      code: verdictCode,
      focusBucketId,
      headline,
      explanation,
      baselinePoolUsd,
      currentPoolUsd,
      poolChangePct,
      poolCiLow,
      poolCiHigh,
      closureRatio: focusClosureRatio,
      cleanIntervals: focusClean.length,
      totalIntervals: focusRaw.length,
      netDropPct: focusNetDropPct,
      minNetDropThresholdPct: MIN_CONCLUSIVE_NET_DROP_FRAC * 100,
      sampleConfidence,
      changepoint: {
        detected: focusCpResult.changepoints.length > 0,
        tsMs: latestCp?.tsMs ?? null,
        intervalIndex: latestCp?.intervalIndex ?? null,
        bucketId: focusBucketId,
        kind: latestCp?.kind ?? null,
        magnitudePct: latestCp?.magnitudePct ?? null,
        affectedFeatures: latestCp?.affectedFeatures ?? [],
        detail: latestCp?.detail ?? "",
        allChangepoints: focusCpResult.changepoints.map((c) => ({
          tsMs: c.tsMs,
          intervalIndex: c.intervalIndex,
          kind: c.kind,
          magnitudePct: c.magnitudePct,
          affectedFeatures: c.affectedFeatures,
          detail: c.detail,
        })),
      },
      regressionInfo: {
        solver: focusFit.solver,
        featuresCount: focusFit.specs.length,
        featureWeights,
        outOfSampleR2,
      },
    },
    rollingCapacities,
    timeOffsetAnalysis,
    postStopObservation,
    cycles,
    intervals: auditedIntervals,
    events,
    modelBreakdown,
    cacheTierBreakdown,
  };
}

function csvEscape(val: string | number | boolean | null | undefined): string {
  const s = val === null || val === undefined ? "" : String(val);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function fmtShanghaiIso(ms: number): string {
  const d = new Date(ms + 8 * 3_600_000);
  return d.toISOString().replace("Z", "+08:00");
}

export function serializeAuditCsv(report: QuotaAuditReport): string {
  const headers = [
    "interval_id",
    "cycle_id",
    "bucket_id",
    "group_key",
    "window",
    "account_label",
    "plan_label",
    "start_asia_shanghai",
    "end_asia_shanghai",
    "start_remaining_pct",
    "end_remaining_pct",
    "delta_pct",
    "predicted_pct",
    "residual_pct",
    "is_clean",
    "calls_count",
    "straddling_count",
    "uncached_tokens",
    "cached_tokens",
    "visible_output_tokens",
    "thinking_tokens",
    "cache_hit_rate",
    "baseline_usd",
    "flags",
    "devices",
    "quota_captured_at_asia_shanghai",
    "local_log_captured_at_asia_shanghai",
  ];
  const officialTsStr = report.meta.timestamps.officialQuotaCapturedAtMs
    ? fmtShanghaiIso(report.meta.timestamps.officialQuotaCapturedAtMs)
    : "";
  const localTsStr = fmtShanghaiIso(report.meta.timestamps.localLogCapturedAtMs);
  const lines = [headers.join(",")];
  for (const iv of report.intervals) {
    lines.push(
      [
        iv.id,
        iv.cycleId,
        iv.bucketId,
        iv.groupKey,
        iv.window,
        iv.accountLabel,
        iv.planLabel,
        fmtShanghaiIso(iv.startMs),
        fmtShanghaiIso(iv.endMs),
        (iv.startFrac * 100).toFixed(4),
        (iv.endFrac * 100).toFixed(4),
        (iv.deltaFrac * 100).toFixed(4),
        iv.predictedFrac !== null ? (iv.predictedFrac * 100).toFixed(4) : "",
        iv.residualFrac !== null ? (iv.residualFrac * 100).toFixed(4) : "",
        iv.isClean ? "true" : "false",
        iv.callsCount,
        iv.straddlingCount,
        iv.uncachedTokens,
        iv.cachedTokens,
        iv.visibleOutputTokens,
        iv.thinkingTokens,
        iv.hitRate.toFixed(4),
        iv.baselineUsd.toFixed(5),
        iv.flags.join("|"),
        iv.deviceHashes.join("|"),
        officialTsStr,
        localTsStr,
      ]
        .map(csvEscape)
        .join(",")
    );
  }
  return `\uFEFF${lines.join("\n")}\n`;
}

export function serializeAuditJson(report: QuotaAuditReport): string {
  return JSON.stringify(
    {
      meta: report.meta,
      profile: report.profile,
      verdict: report.verdict,
      liveStatus: report.liveStatus,
      rollingCapacities: report.rollingCapacities,
      timeOffsetAnalysis: report.timeOffsetAnalysis,
      postStopObservation: report.postStopObservation,
      cycles: report.cycles,
      events: report.events,
      modelBreakdown: report.modelBreakdown,
      cacheTierBreakdown: report.cacheTierBreakdown,
      intervals: report.intervals,
    },
    null,
    2
  );
}
