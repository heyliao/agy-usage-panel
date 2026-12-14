import type {
  FastBucketPoint,
  FastPaceInputs,
  QuotaBucketGroup,
  QuotaWindow,
} from "./quota-store.js";

export type RunwayStatus = "safe" | "tight" | "will_deplete" | "idle" | "insufficient";

export interface BucketPaceCard {
  bucketId: string;
  groupKey: QuotaBucketGroup;
  groupName: string;
  window: QuotaWindow;
  remainingFraction: number;
  remainingPct: number;
  usedPct: number;
  todayUsedPct: number;
  recent24hNetDropPct: number;
  resetTimeMs: number;
  resetTimeIso: string;
  isIdle5hSentinel: boolean;
  capturedAtMs: number;
  remainingHoursBeforeReset: number;
  remainingDaysBeforeReset: number;
  recentRatePctPerHour: number;
  recentRatePctPerDay: number;
  cycleRatePctPerHour: number;
  cycleRatePctPerDay: number;
  cycleDropPct: number;
  cycleElapsedHours: number;
  cycleElapsedDays: number;
  effectiveRatePctPerHour: number;
  effectiveRatePctPerDay: number;
  rateSource: "today" | "24h" | "2h" | "cycle" | "none";
  suggestedHourlyPct: number;
  suggestedDailyPct: number;
  paceRatio: number | null;
  estimatedTokensPer1Pct: number | null;
  suggestedDailyTokens: number | null;
  runwayStatus: RunwayStatus;
  willLastUntilReset: boolean | null;
  estimatedDepleteInHours: number | null;
  estimatedDepleteAtMs: number | null;
  projectedRemainingAtResetPct: number | null;
  shortfallHours: number | null;
  verdictText: string;
  sampleHours: number;
  sparkline: Array<{ tsMs: number; pct: number }>;
}

export interface FastQuotaSummary {
  officialQuotaCapturedAtMs: number | null;
  latestCapturedAtMs: number | null;
  lastLatencyMs: number;
  lastError: string;
  consecutiveFailures: number;
  buckets: BucketPaceCard[];
}

export interface GroupTokenWindowStats {
  gemini: { tokens24h: number; tokensCycle7d: number };
  "3p": { tokens24h: number; tokensCycle7d: number };
}

const WEEKLY_WINDOW_MS = 7 * 24 * 3_600_000;
const FIVE_HOUR_WINDOW_MS = 5 * 3_600_000;

function isIdle5hPoint(window: QuotaWindow, resetTimeMs: number, remainingFraction: number): boolean {
  return window === "5h" && resetTimeMs === 0 && remainingFraction >= 0.9999;
}

function findCurrentCyclePoints(points: FastBucketPoint[], window: QuotaWindow): FastBucketPoint[] {
  if (points.length <= 1) return points;
  let startIdx = 0;
  for (let i = points.length - 1; i >= 1; i -= 1) {
    const prev = points[i - 1];
    const curr = points[i];
    const resetAdvanced = curr.resetTimeMs > prev.resetTimeMs + 60_000;
    const idleReset =
      isIdle5hPoint(window, curr.resetTimeMs, curr.remainingFraction) &&
      !isIdle5hPoint(window, prev.resetTimeMs, prev.remainingFraction) &&
      curr.remainingFraction - prev.remainingFraction > 0.01;
    const largeJump = curr.remainingFraction - prev.remainingFraction > 0.2;
    if (resetAdvanced || idleReset || largeJump) {
      startIdx = i;
      break;
    }
  }
  return points.slice(startIdx);
}

function findAnchorFractionAtOrBefore(points: FastBucketPoint[], targetMs: number): number | null {
  if (points.length === 0) return null;
  let candidate: number | null = null;
  for (let i = 0; i < points.length; i += 1) {
    if (points[i].capturedAtMs <= targetMs) {
      candidate = points[i].remainingFraction;
    } else {
      break;
    }
  }
  return candidate;
}

function downsampleSparkline(
  points: FastBucketPoint[],
  maxPoints = 36
): Array<{ tsMs: number; pct: number }> {
  const n = points.length;
  if (n === 0) return [];
  if (n <= maxPoints) {
    return points.map((p) => ({
      tsMs: p.capturedAtMs,
      pct: Math.round(p.remainingFraction * 1000) / 10,
    }));
  }
  const out: Array<{ tsMs: number; pct: number }> = [];
  const step = (n - 1) / (maxPoints - 1);
  let lastIdx = -1;
  for (let i = 0; i < maxPoints; i += 1) {
    const idx = i === maxPoints - 1 ? n - 1 : Math.round(i * step);
    if (idx === lastIdx) continue;
    lastIdx = idx;
    const p = points[idx];
    out.push({
      tsMs: p.capturedAtMs,
      pct: Math.round(p.remainingFraction * 1000) / 10,
    });
  }
  return out;
}

function formatHoursShort(hours: number): string {
  if (!Number.isFinite(hours) || hours <= 0) return "0 小时";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} 分钟`;
  if (hours < 24) return `${hours.toFixed(1)} 小时`;
  const days = Math.floor(hours / 24);
  const remH = Math.round(hours % 24);
  return remH > 0 ? `${days} 天 ${remH} 小时` : `${days} 天`;
}

export function computeFastQuotaSummary(
  inputs: FastPaceInputs,
  groupTokens?: GroupTokenWindowStats,
  nowMs = Date.now()
): FastQuotaSummary {
  const localNow = new Date(nowMs);
  const todayMidnightMs = new Date(
    localNow.getFullYear(),
    localNow.getMonth(),
    localNow.getDate()
  ).getTime();

  const buckets: BucketPaceCard[] = inputs.buckets.map((b) => {
    const windowMs = b.window === "weekly" ? WEEKLY_WINDOW_MS : FIVE_HOUR_WINDOW_MS;
    const remainingPct = Math.max(0, Math.min(100, b.remainingFraction * 100));
    const usedPct = Math.max(0, 100 - remainingPct);
    const isIdle = isIdle5hPoint(b.window, b.resetTimeMs, b.remainingFraction);

    const remainingHoursBeforeReset =
      !isIdle && b.resetTimeMs > nowMs ? (b.resetTimeMs - nowMs) / 3_600_000 : 0;
    const remainingDaysBeforeReset = remainingHoursBeforeReset / 24;

    const cyclePoints = findCurrentCyclePoints(b.points, b.window);
    const latestMs =
      cyclePoints.length > 0 ? cyclePoints[cyclePoints.length - 1].capturedAtMs : b.capturedAtMs;

    const theoreticalStartMs = b.resetTimeMs > windowMs ? b.resetTimeMs - windowMs : 0;
    const firstCycleMs = cyclePoints.length > 0 ? cyclePoints[0].capturedAtMs : b.capturedAtMs;
    const effectiveCycleStartMs =
      theoreticalStartMs > 0 && theoreticalStartMs <= latestMs
        ? theoreticalStartMs
        : firstCycleMs;
    const cycleElapsedHours =
      !isIdle && latestMs > effectiveCycleStartMs
        ? (latestMs - effectiveCycleStartMs) / 3_600_000
        : 0;
    const cycleElapsedDays = cycleElapsedHours / 24;
    const cycleDropPct = usedPct;

    // Net drop since local 00:00 within the current cycle (bounces automatically cancel out)
    let todayUsedPct = 0;
    if (!isIdle) {
      if (effectiveCycleStartMs >= todayMidnightMs) {
        todayUsedPct = usedPct;
      } else {
        const atMidnight = findAnchorFractionAtOrBefore(cyclePoints, todayMidnightMs);
        const startFrac =
          atMidnight !== null
            ? atMidnight
            : cyclePoints.length > 0
            ? cyclePoints[0].remainingFraction
            : b.remainingFraction;
        todayUsedPct = Math.max(0, (startFrac - b.remainingFraction) * 100);
      }
    }

    // Net drop over the last 24h natural window within the current cycle
    let recent24hNetDropPct = 0;
    if (!isIdle && cyclePoints.length > 0) {
      const start24h = findAnchorFractionAtOrBefore(cyclePoints, latestMs - 24 * 3_600_000);
      const anchor24hFrac = start24h !== null ? start24h : cyclePoints[0].remainingFraction;
      recent24hNetDropPct = Math.max(0, (anchor24hFrac - b.remainingFraction) * 100);
    }

    let effectiveRatePctPerHour = 0;
    let effectiveRatePctPerDay = 0;
    let rateSource: BucketPaceCard["rateSource"] = "none";

    if (!isIdle) {
      if (b.window === "weekly") {
        // Compute strictly by calendar days elapsed (floor at 1 day so intraday usage is never extrapolated)
        const effectiveDays = Math.max(1, cycleElapsedDays);
        effectiveRatePctPerDay = cycleDropPct / effectiveDays;
        effectiveRatePctPerHour = effectiveRatePctPerDay / 24;
        if (cycleDropPct > 1e-5 || cycleElapsedHours >= 0.25) {
          rateSource = cycleElapsedDays <= 1 ? "today" : "cycle";
        }
      } else {
        // 5h window: floor at 1 hour so short bursts aren't magnified wildly
        const effectiveHours = Math.max(1, cycleElapsedHours);
        effectiveRatePctPerHour = cycleDropPct / effectiveHours;
        effectiveRatePctPerDay = effectiveRatePctPerHour * 24;
        if (cycleDropPct > 1e-5 || cycleElapsedHours >= 0.05) {
          rateSource = "cycle";
        }
      }
    }

    const recentRatePctPerDay = recent24hNetDropPct;
    const recentRatePctPerHour = recent24hNetDropPct / 24;
    const cycleRatePctPerDay = effectiveRatePctPerDay;
    const cycleRatePctPerHour = effectiveRatePctPerHour;

    const suggestedHourlyPct =
      remainingHoursBeforeReset > 0 ? remainingPct / remainingHoursBeforeReset : 0;
    const suggestedDailyPct =
      remainingHoursBeforeReset > 0
        ? Math.min(remainingPct, suggestedHourlyPct * 24)
        : remainingPct;

    const paceRatio =
      suggestedHourlyPct > 1e-6 && effectiveRatePctPerHour > 0
        ? effectiveRatePctPerHour / suggestedHourlyPct
        : null;

    let estimatedTokensPer1Pct: number | null = null;
    let suggestedDailyTokens: number | null = null;
    if (groupTokens && b.window === "weekly" && !isIdle) {
      const grp = b.groupKey === "3p" ? groupTokens["3p"] : groupTokens.gemini;
      if (recent24hNetDropPct >= 0.5 && grp.tokens24h > 0) {
        estimatedTokensPer1Pct = grp.tokens24h / recent24hNetDropPct;
      } else if (cycleDropPct >= 0.5 && grp.tokensCycle7d > 0) {
        estimatedTokensPer1Pct = grp.tokensCycle7d / cycleDropPct;
      }
      if (estimatedTokensPer1Pct !== null && suggestedDailyPct > 0) {
        suggestedDailyTokens = Math.round(estimatedTokensPer1Pct * suggestedDailyPct);
      }
    }

    let runwayStatus: RunwayStatus = "insufficient";
    let willLastUntilReset: boolean | null = null;
    let estimatedDepleteInHours: number | null = null;
    let estimatedDepleteAtMs: number | null = null;
    let projectedRemainingAtResetPct: number | null = null;
    let shortfallHours: number | null = null;
    let verdictText = "样本积累中，暂无法判断续航";

    if (isIdle) {
      runwayStatus = "idle";
      willLastUntilReset = true;
      projectedRemainingAtResetPct = 100;
      verdictText = "满额待用，触发调用后开始 5h 窗口计时";
    } else if (remainingHoursBeforeReset <= 0) {
      runwayStatus = remainingPct > 0 ? "safe" : "will_deplete";
      willLastUntilReset = remainingPct > 0;
      projectedRemainingAtResetPct = remainingPct;
      verdictText = remainingPct > 0 ? "即将重置，额度充足" : "当前额度已耗尽，等待重置";
    } else if (remainingPct <= 0.01) {
      runwayStatus = "will_deplete";
      willLastUntilReset = false;
      estimatedDepleteInHours = 0;
      estimatedDepleteAtMs = nowMs;
      projectedRemainingAtResetPct = 0;
      shortfallHours = remainingHoursBeforeReset;
      verdictText = `已耗尽，距重置还需等待 ${formatHoursShort(remainingHoursBeforeReset)}`;
    } else if (effectiveRatePctPerHour <= 1e-5) {
      if (remainingPct >= 99.9 && cycleElapsedHours < 0.25) {
        runwayStatus = "insufficient";
        willLastUntilReset = null;
        verdictText = "刚开始采集，暂未检测到额度消耗";
      } else {
        runwayStatus = "safe";
        willLastUntilReset = true;
        projectedRemainingAtResetPct = remainingPct;
        verdictText = `按当前低消耗可稳定用到重置，届时预计余 ${remainingPct.toFixed(0)}%`;
      }
    } else {
      estimatedDepleteInHours = remainingPct / effectiveRatePctPerHour;
      estimatedDepleteAtMs = nowMs + estimatedDepleteInHours * 3_600_000;
      willLastUntilReset = estimatedDepleteInHours >= remainingHoursBeforeReset;
      projectedRemainingAtResetPct = Math.max(
        0,
        remainingPct - effectiveRatePctPerHour * remainingHoursBeforeReset
      );
      shortfallHours = willLastUntilReset ? 0 : remainingHoursBeforeReset - estimatedDepleteInHours;

      if (!willLastUntilReset) {
        runwayStatus = "will_deplete";
        verdictText = `按当前速度约 ${formatHoursShort(estimatedDepleteInHours)} 后耗尽（提前 ${formatHoursShort(shortfallHours)}）`;
      } else if ((paceRatio !== null && paceRatio >= 0.85) || projectedRemainingAtResetPct < 10) {
        runwayStatus = "tight";
        verdictText = `勉强够用到重置，届时预计余 ${projectedRemainingAtResetPct.toFixed(0)}%`;
      } else {
        runwayStatus = "safe";
        verdictText = `可用至重置，届时预计余 ${projectedRemainingAtResetPct.toFixed(0)}%`;
      }
    }

    return {
      bucketId: b.bucketId,
      groupKey: b.groupKey,
      groupName: b.groupName,
      window: b.window,
      remainingFraction: b.remainingFraction,
      remainingPct,
      usedPct,
      todayUsedPct,
      recent24hNetDropPct,
      resetTimeMs: b.resetTimeMs,
      resetTimeIso: b.resetTimeIso,
      isIdle5hSentinel: isIdle,
      capturedAtMs: b.capturedAtMs,
      remainingHoursBeforeReset,
      remainingDaysBeforeReset,
      recentRatePctPerHour,
      recentRatePctPerDay,
      cycleRatePctPerHour,
      cycleRatePctPerDay,
      cycleDropPct,
      cycleElapsedHours,
      cycleElapsedDays,
      effectiveRatePctPerHour,
      effectiveRatePctPerDay,
      rateSource,
      suggestedHourlyPct,
      suggestedDailyPct,
      paceRatio,
      estimatedTokensPer1Pct,
      suggestedDailyTokens,
      runwayStatus,
      willLastUntilReset,
      estimatedDepleteInHours,
      estimatedDepleteAtMs,
      projectedRemainingAtResetPct,
      shortfallHours,
      verdictText,
      sampleHours: cycleElapsedHours,
      sparkline: downsampleSparkline(cyclePoints, 36),
    };
  });

  const order: Record<string, number> = {
    "gemini-weekly": 0,
    "3p-weekly": 1,
    "gemini-5h": 2,
    "3p-5h": 3,
  };
  buckets.sort((a, b) => (order[a.bucketId] ?? 99) - (order[b.bucketId] ?? 99));

  return {
    officialQuotaCapturedAtMs: inputs.officialQuotaCapturedAtMs,
    latestCapturedAtMs: inputs.latestCapturedAtMs,
    lastLatencyMs: inputs.lastLatencyMs,
    lastError: inputs.lastError,
    consecutiveFailures: inputs.consecutiveFailures,
    buckets,
  };
}
