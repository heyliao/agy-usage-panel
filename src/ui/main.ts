import "./styles.css";
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import {
  escapeHtml,
  formatTokens,
  hideTooltip,
  renderDailyTokensBarChart,
  showTooltip,
} from "./charts.js";

type RangeKey = "today" | "7d" | "30d" | "all";
type RunwayStatus = "safe" | "tight" | "will_deplete" | "idle" | "insufficient";

interface TokenSummary {
  meta: {
    range: RangeKey;
    includeSubagents: boolean;
    generatedAt: string;
    localLogCapturedAtMs: number;
    timezone: string;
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
    quotaGroup: "gemini" | "3p" | "other";
    calls: number;
    totalInput: number;
    cacheRead: number;
    uncachedInput: number;
    output: number;
    thinking: number;
    totalTokens: number;
    hitRate: number;
  }>;
}

interface BucketPaceCard {
  bucketId: string;
  groupKey: "gemini" | "3p";
  groupName: string;
  window: "weekly" | "5h";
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
}

interface FastQuotaSummary {
  officialQuotaCapturedAtMs: number | null;
  latestCapturedAtMs: number | null;
  lastLatencyMs: number;
  lastError: string;
  consecutiveFailures: number;
  buckets: BucketPaceCard[];
}

interface FastPanelPayload {
  tokens: TokenSummary;
  quota: FastQuotaSummary;
}

const WEEKLY_WINDOW_MS = 7 * 24 * 3_600_000;
const FIVE_HOUR_WINDOW_MS = 5 * 3_600_000;
const MODEL_COLORS = [
  "var(--m-0)",
  "var(--m-1)",
  "var(--m-2)",
  "var(--m-3)",
  "var(--m-4)",
  "var(--m-5)",
];

const state = {
  range: "7d" as RangeKey,
  includeSubagents: true,
  panel: null as FastPanelPayload | null,
  loading: false,
  quotaCollecting: false,
  error: "",
  quotaError: "",
  quotaNotice: "",
};

let panelReqSeq = 0;

const app = new App({ name: "Antigravity 额度与用量", version: "0.1.0" }, {});

function syncHostTheme(): void {
  const ctx = app.getHostContext();
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
  }
  if (ctx?.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function formatShanghaiShort(ms: number): string {
  if (!ms || ms <= 86_400_000) return "-";
  const d = new Date(ms + 8 * 3_600_000);
  return `${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

function formatShanghaiFullTime(ms: number): string {
  if (!ms || ms <= 86_400_000) return "-";
  const d = new Date(ms + 8 * 3_600_000);
  return `${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}

function formatShanghaiClock(ms: number): string {
  if (!ms || ms <= 86_400_000) return "--:--";
  const d = new Date(ms + 8 * 3_600_000);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

function formatCountdownShort(resetTimeMs: number, nowMs: number): string {
  if (!resetTimeMs || resetTimeMs <= 86_400_000) return "待重置";
  const diff = resetTimeMs - nowMs;
  if (diff <= 60_000) return "即将重置";
  const totalMins = Math.floor(diff / 60_000);
  const days = Math.floor(totalMins / (24 * 60));
  const hours = Math.floor((totalMins % (24 * 60)) / 60);
  const mins = totalMins % 60;
  if (days > 0) return `${days}天 ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function formatHoursShort(hours: number): string {
  if (!Number.isFinite(hours) || hours <= 0) return "0h";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 24) return `${hours.toFixed(1)}h`;
  const days = Math.floor(hours / 24);
  const remH = Math.round(hours % 24);
  return remH > 0 ? `${days}天${remH}h` : `${days}天`;
}

function computePacePct(resetTimeMs: number, nowMs: number, windowMs: number): number | null {
  if (!resetTimeMs || resetTimeMs <= nowMs) return null;
  const frac = (resetTimeMs - nowMs) / windowMs;
  if (!Number.isFinite(frac) || frac <= 0 || frac >= 1) return null;
  return Math.max(2, Math.min(98, frac * 100));
}

function healthClass(pct: number): string {
  if (pct < 15) return "danger";
  if (pct < 35) return "warn";
  return "";
}

function fillColorClass(b: BucketPaceCard): string {
  if (b.remainingPct < 15 || b.runwayStatus === "will_deplete") return "danger";
  if (b.remainingPct < 35 || b.runwayStatus === "tight") return "warn";
  if (b.runwayStatus === "safe") return "";
  return "neutral";
}

function runwaySummaryParts(b: BucketPaceCard): { label: string; detail: string } {
  if (b.runwayStatus === "safe") {
    const rem = b.projectedRemainingAtResetPct ?? b.remainingPct;
    return { label: "可用至重置", detail: `余 ~${Math.round(rem)}%` };
  }
  if (b.runwayStatus === "tight") {
    const rem = b.projectedRemainingAtResetPct ?? 0;
    return { label: "余量偏紧", detail: `余 ~${Math.round(rem)}%` };
  }
  if (b.runwayStatus === "will_deplete") {
    const sf = b.shortfallHours ?? 0;
    const atStr = b.estimatedDepleteAtMs ? formatShanghaiShort(b.estimatedDepleteAtMs) : "";
    return {
      label: sf > 0 ? `提前 ${formatHoursShort(sf)} 耗尽` : "预计提前耗尽",
      detail: atStr,
    };
  }
  if (b.runwayStatus === "idle") {
    return { label: "满额待用", detail: "" };
  }
  return { label: "监测中", detail: "" };
}

function rateSourceLabel(src: BucketPaceCard["rateSource"]): string {
  if (src === "today") return "今日净耗";
  if (src === "24h") return "近24h";
  if (src === "2h") return "近2h";
  if (src === "cycle") return "本周期日均";
  return "暂无样本";
}

function renderProviderPanel(params: {
  providerClass: "provider-gemini" | "provider-3p";
  providerName: string;
  weekly: BucketPaceCard | undefined;
  fiveHour: BucketPaceCard | undefined;
  nowMs: number;
}): string {
  const { providerClass, providerName, weekly, fiveHour, nowMs } = params;

  const wPct = weekly ? weekly.remainingPct : null;
  const wPctCls = wPct !== null ? healthClass(wPct) : "";
  const wFillCls = weekly ? fillColorClass(weekly) : "neutral";
  const wPace = weekly ? computePacePct(weekly.resetTimeMs, nowMs, WEEKLY_WINDOW_MS) : null;
  const wProjPct =
    weekly && weekly.projectedRemainingAtResetPct !== null && weekly.projectedRemainingAtResetPct > 2
      ? Math.min(98, weekly.projectedRemainingAtResetPct)
      : null;

  const trackTitle =
    weekly && wPct !== null
      ? [
          `当前剩余 ${wPct.toFixed(1)}%（本周期已用 ${weekly.usedPct.toFixed(1)}%）`,
          wPace !== null ? `时间线性参考 ${wPace.toFixed(0)}%` : "",
          weekly.projectedRemainingAtResetPct !== null
            ? `按当前速度重置时预计余 ${weekly.projectedRemainingAtResetPct.toFixed(1)}%`
            : "",
        ]
          .filter(Boolean)
          .join(" · ")
      : "";

  const wCountdown = weekly ? formatCountdownShort(weekly.resetTimeMs, nowMs) : "-";
  const wClock = weekly ? formatShanghaiShort(weekly.resetTimeMs) : "-";
  const runway = weekly ? runwaySummaryParts(weekly) : { label: "暂无数据", detail: "" };

  let paceHtml = "";
  if (weekly) {
    const rateVal = weekly.effectiveRatePctPerDay.toFixed(1);
    const suggestVal = weekly.suggestedDailyPct.toFixed(1);
    const rateCls =
      weekly.runwayStatus === "will_deplete"
        ? "danger"
        : weekly.runwayStatus === "tight"
        ? "warn"
        : weekly.runwayStatus === "safe"
        ? "good"
        : "";

    const ratioPct =
      weekly.paceRatio !== null
        ? Math.max(0, Math.min(100, weekly.paceRatio * 100))
        : 0;
    const tokHint =
      weekly.suggestedDailyTokens !== null
        ? `<span class="pace-tok">≈ ${formatTokens(weekly.suggestedDailyTokens)}</span>`
        : "";
    const isIntraday = weekly.cycleElapsedDays <= 1;
    const rateLabel = isIntraday ? "今日消耗" : "日均消耗";
    const todayHint = !isIntraday
      ? `<span class="pace-tok">今日 ${weekly.todayUsedPct.toFixed(1)}%</span>`
      : "";
    const paceTitle = [
      `今日净耗 ${weekly.todayUsedPct.toFixed(1)}%`,
      `本周期已用 ${weekly.usedPct.toFixed(1)}%（已过 ${weekly.cycleElapsedDays.toFixed(1)} 天，日均 ${weekly.effectiveRatePctPerDay.toFixed(1)}%/天）`,
      `近24h净耗 ${weekly.recent24hNetDropPct.toFixed(1)}%`,
      `每日建议上限 ${weekly.suggestedDailyPct.toFixed(1)}%/天`,
      weekly.estimatedTokensPer1Pct !== null
        ? `约 ${formatTokens(weekly.estimatedTokensPer1Pct)} Tokens / 1%`
        : "",
      `距重置 ${weekly.remainingDaysBeforeReset.toFixed(1)} 天`,
    ]
      .filter(Boolean)
      .join(" · ");

    paceHtml = `
      <div class="pace-compare" title="${escapeHtml(paceTitle)}">
        <div class="pace-cols">
          <div class="pace-col">
            <span class="pace-label">${rateLabel}</span>
            <div class="pace-val-row">
              <span class="pace-num ${rateCls}">${rateVal}%</span>
              <span class="pace-unit">/天</span>
              ${todayHint}
            </div>
          </div>
          <div class="pace-col">
            <span class="pace-label">每日建议</span>
            <div class="pace-val-row">
              <span class="pace-num">${suggestVal}%</span>
              <span class="pace-unit">/天</span>
              ${tokHint}
            </div>
          </div>
        </div>
        <div class="pace-ratio-track">
          <div class="pace-ratio-fill ${weekly.runwayStatus}" style="width:${ratioPct.toFixed(1)}%"></div>
        </div>
      </div>
    `;
  }

  const fPct = fiveHour ? fiveHour.remainingPct : null;
  const fIdle = Boolean(fiveHour?.isIdle5hSentinel);
  const fCls = fiveHour
    ? fiveHour.runwayStatus === "will_deplete"
      ? "danger"
      : fPct !== null
      ? healthClass(fPct)
      : ""
    : "";
  const fFillCls = fiveHour ? fillColorClass(fiveHour) : "neutral";
  const fPace =
    fiveHour && !fIdle ? computePacePct(fiveHour.resetTimeMs, nowMs, FIVE_HOUR_WINDOW_MS) : null;
  const fResetText = !fiveHour
    ? "-"
    : fIdle
    ? "满额待用"
    : fiveHour.runwayStatus === "will_deplete"
    ? `${formatCountdownShort(fiveHour.resetTimeMs, nowMs)} · 偏快`
    : formatCountdownShort(fiveHour.resetTimeMs, nowMs);
  const fResetCls = fiveHour && !fIdle && fiveHour.runwayStatus === "will_deplete" ? "danger" : "";
  const fTitle = fiveHour
    ? fIdle
      ? "5h 窗口满额待用，触发调用后开始计时"
      : `5h 窗口：剩余 ${fiveHour.remainingPct.toFixed(1)}% · 速度 ${fiveHour.effectiveRatePctPerHour.toFixed(1)}%/时 · 建议 ≤${fiveHour.suggestedHourlyPct.toFixed(1)}%/时 · ${fiveHour.verdictText}`
    : "";

  return `
    <section class="quota-panel ${providerClass}">
      <div class="quota-hero-head">
        <div class="provider-id">
          <span class="provider-dot" aria-hidden="true"></span>
          <span class="provider-name">${escapeHtml(providerName)}</span>
        </div>
        <div class="hero-pct ${wPctCls}">${wPct !== null ? `${wPct.toFixed(1)}%` : "-"}</div>
      </div>

      <div class="track-wrap" title="${escapeHtml(trackTitle)}">
        <div class="quota-track">
          <div class="quota-fill ${wFillCls}" style="width:${wPct !== null ? Math.max(0, Math.min(100, wPct)).toFixed(2) : "0"}%"></div>
          ${wProjPct !== null && wPct !== null && wProjPct < wPct - 1.5 ? `<div class="projected-tick" style="left:${wProjPct.toFixed(1)}%"></div>` : ""}
        </div>
        ${wPace !== null ? `<div class="pace-tick" style="left:${wPace.toFixed(1)}%"></div>` : ""}
      </div>

      <div class="quota-status-row">
        <div class="runway-status">
          <span class="status-dot ${weekly?.runwayStatus ?? "insufficient"}" aria-hidden="true"></span>
          <span class="runway-label">${escapeHtml(runway.label)}</span>
          ${runway.detail ? `<span class="runway-detail">${escapeHtml(runway.detail)}</span>` : ""}
        </div>
        <div class="reset-info">
          <span class="reset-countdown" data-countdown-ms="${weekly && weekly.resetTimeMs > 0 ? weekly.resetTimeMs : 0}">${escapeHtml(wCountdown)}</span>
          <span class="reset-clock">${escapeHtml(wClock)}</span>
        </div>
      </div>

      ${paceHtml}

      <div class="quota-sub-row" title="${escapeHtml(fTitle)}">
        <span class="sub-label">5h</span>
        <div class="sub-track-wrap">
          <div class="quota-track slim">
            <div class="quota-fill ${fFillCls}" style="width:${fPct !== null ? Math.max(0, Math.min(100, fPct)).toFixed(2) : "0"}%"></div>
          </div>
          ${fPace !== null ? `<div class="pace-tick" style="left:${fPace.toFixed(1)}%"></div>` : ""}
        </div>
        <span class="sub-pct ${fCls}">${fPct !== null ? `${fPct.toFixed(1)}%` : "-"}</span>
        <span class="sub-reset ${fResetCls}" data-countdown-ms="${fiveHour && !fIdle && fiveHour.resetTimeMs > 0 ? fiveHour.resetTimeMs : 0}">${escapeHtml(fResetText)}</span>
      </div>
    </section>
  `;
}

function renderQuotaDeck(nowMs: number): string {
  const buckets = state.panel?.quota.buckets ?? [];
  const noticeHtml = [
    state.quotaNotice
      ? `<div class="notice-note" style="border-left-color:var(--good)">${escapeHtml(state.quotaNotice)}</div>`
      : "",
    state.quotaError
      ? `<div class="notice-note" style="border-left-color:var(--danger)">${escapeHtml(state.quotaError)}</div>`
      : "",
  ].join("");

  if (buckets.length === 0) {
    return `
      ${noticeHtml}
      <div class="quota-empty-bar">
        ${state.quotaCollecting ? "正在同步官方额度..." : "尚无额度快照，点击右上角「刷新」同步"}
      </div>
    `;
  }

  const gWeekly = buckets.find((b) => b.bucketId === "gemini-weekly");
  const g5h = buckets.find((b) => b.bucketId === "gemini-5h");
  const pWeekly = buckets.find((b) => b.bucketId === "3p-weekly");
  const p5h = buckets.find((b) => b.bucketId === "3p-5h");

  return `
    ${noticeHtml}
    <div class="quota-deck">
      ${renderProviderPanel({
        providerClass: "provider-gemini",
        providerName: "Gemini",
        weekly: gWeekly,
        fiveHour: g5h,
        nowMs,
      })}
      ${renderProviderPanel({
        providerClass: "provider-3p",
        providerName: "Claude / GPT",
        weekly: pWeekly,
        fiveHour: p5h,
        nowMs,
      })}
    </div>
  `;
}

function renderTokenOverview(t: TokenSummary): string {
  const { kpi } = t;
  const hitPct = Math.max(0, Math.min(100, kpi.hitRate * 100));
  const heroMeta =
    kpi.activeDays > 1
      ? `日均 ${formatTokens(kpi.avgDailyTokens)} · ${kpi.totalCalls.toLocaleString()} 次 · ${kpi.conversationCount} 会话`
      : `${kpi.totalCalls.toLocaleString()} 次 · ${kpi.conversationCount} 会话`;

  return `
    <section class="token-overview" aria-label="Token 消耗总览">
      <div class="tok-hero">
        <span class="tok-kicker">消耗 Tokens</span>
        <div class="tok-hero-row">
          <span class="tok-hero-val">${formatTokens(kpi.totalTokens)}</span>
          <span class="tok-hero-meta">${escapeHtml(heroMeta)}</span>
        </div>
      </div>

      <div class="tok-breakdown">
        <div class="tok-part">
          <div class="tok-part-head">
            <span class="tok-part-label">输入</span>
            <span class="tok-part-val">${formatTokens(kpi.totalInput)}</span>
          </div>
          <div class="tok-part-sub">
            <div class="micro-track"><div class="micro-fill" style="width:${hitPct.toFixed(1)}%"></div></div>
            <span>${hitPct.toFixed(0)}% 命中</span>
          </div>
        </div>

        <div class="tok-part">
          <div class="tok-part-head">
            <span class="tok-part-label">输出</span>
            <span class="tok-part-val">${formatTokens(kpi.totalOutput)}</span>
          </div>
          <div class="tok-part-sub">
            <span>可见 ${formatTokens(kpi.visibleOutput)} · 思考 ${formatTokens(kpi.totalThinking)}</span>
          </div>
        </div>
      </div>
    </section>
  `;
}

function getDisplayModels(t: TokenSummary) {
  const ranked = [...t.models].sort((a, b) => b.totalTokens - a.totalTokens);
  const visible = ranked.slice(0, 7);
  const tail = ranked.slice(7);
  if (tail.length > 0) {
    const tailSum = tail.reduce(
      (acc, m) => {
        acc.calls += m.calls;
        acc.totalInput += m.totalInput;
        acc.cacheRead += m.cacheRead;
        acc.output += m.output;
        acc.totalTokens += m.totalTokens;
        return acc;
      },
      { calls: 0, totalInput: 0, cacheRead: 0, output: 0, totalTokens: 0 }
    );
    visible.push({
      model: `其他 ${tail.length} 个模型`,
      quotaGroup: "other",
      calls: tailSum.calls,
      totalInput: tailSum.totalInput,
      cacheRead: tailSum.cacheRead,
      uncachedInput: Math.max(0, tailSum.totalInput - tailSum.cacheRead),
      output: tailSum.output,
      thinking: 0,
      totalTokens: tailSum.totalTokens,
      hitRate: tailSum.totalInput > 0 ? tailSum.cacheRead / tailSum.totalInput : 0,
    });
  }
  return visible;
}

function renderModelDistribution(t: TokenSummary): { html: string; visibleModels: ReturnType<typeof getDisplayModels> } {
  if (t.models.length === 0) {
    return {
      visibleModels: [],
      html: `
        <section class="panel">
          <div class="panel-head">
            <h2 class="panel-title">模型分布</h2>
          </div>
          <div class="empty-box">暂无模型数据</div>
        </section>
      `,
    };
  }

  const visible = getDisplayModels(t);
  const totalTok = Math.max(
    1,
    visible.reduce((sum, m) => sum + Math.max(0, m.totalTokens), 0)
  );

  const shareSegs = visible
    .map((m, idx) => {
      const share = (m.totalTokens / totalTok) * 100;
      if (share <= 0) return "";
      const color = MODEL_COLORS[idx % MODEL_COLORS.length];
      return `<div class="model-share-seg" style="width:${share.toFixed(2)}%;background:${color}"></div>`;
    })
    .join("");

  const rowsHtml = visible
    .map((m, idx) => {
      const share = (m.totalTokens / totalTok) * 100;
      const color = MODEL_COLORS[idx % MODEL_COLORS.length];
      return `
        <div class="model-row" data-midx="${idx}">
          <div class="model-row-top">
            <span class="model-name-wrap">
              <span class="model-dot" style="background:${color}"></span>
              <span class="model-name">${escapeHtml(m.model)}</span>
            </span>
            <span class="model-num-wrap">
              <span class="model-tokens">${formatTokens(m.totalTokens)}</span>
              <span class="model-share">${share.toFixed(0)}%</span>
            </span>
          </div>
          <div class="model-bar-track">
            <div class="model-bar-fill" style="width:${Math.max(2, share).toFixed(1)}%;background:${color}"></div>
          </div>
        </div>
      `;
    })
    .join("");

  return {
    visibleModels: visible,
    html: `
      <section class="panel">
        <div class="panel-head">
          <h2 class="panel-title">模型分布</h2>
        </div>
        <div class="model-share-bar">${shareSegs}</div>
        <div class="model-list" id="model-list">${rowsHtml}</div>
      </section>
    `,
  };
}

function renderAnalyticsSplit(t: TokenSummary): { html: string; visibleModels: ReturnType<typeof getDisplayModels> } {
  const showLegend = t.dailySeries.length >= 2;
  const legendHtml = showLegend
    ? `<div class="legend">
         <span class="legend-item"><i class="swatch" style="background:var(--bar-cached)"></i>缓存</span>
         <span class="legend-item"><i class="swatch" style="background:var(--bar-uncached)"></i>新输入</span>
       </div>`
    : "";
  const modelDist = renderModelDistribution(t);

  return {
    visibleModels: modelDist.visibleModels,
    html: `
      <div class="analytics-split">
        <section class="panel">
          <div class="panel-head">
            <h2 class="panel-title">${t.dailySeries.length === 1 ? "Token 构成" : "消耗趋势"}</h2>
            ${legendHtml}
          </div>
          <div id="chart-daily-tokens" class="svg-wrap"></div>
        </section>
        ${modelDist.html}
      </div>
    `,
  };
}

function setHeaderMeta(): void {
  const metaEl = document.getElementById("meta-line");
  if (!metaEl) return;
  if (state.quotaCollecting) {
    metaEl.textContent = "同步中";
    metaEl.title = "本地统计已更新，后台正在采集最新官方额度";
    return;
  }
  if (!state.panel) {
    metaEl.textContent = state.loading ? "读取中" : "--:--";
    return;
  }
  const logMs = state.panel.tokens.meta.localLogCapturedAtMs || Date.now();
  const quotaMs = state.panel.quota.officialQuotaCapturedAtMs;
  metaEl.textContent = formatShanghaiClock(logMs);
  metaEl.title = quotaMs
    ? `本地统计 ${formatShanghaiFullTime(logMs)} · 官方快照 ${formatShanghaiFullTime(quotaMs)} (Asia/Shanghai)`
    : `本地统计 ${formatShanghaiFullTime(logMs)} (Asia/Shanghai)`;
}

function syncLoadingUi(): void {
  setHeaderMeta();
  const isBusy = Boolean(state.loading || state.quotaCollecting);
  const bar = document.getElementById("global-loading-bar");
  if (bar) bar.hidden = !isBusy;

  const refreshBtn = document.getElementById("btn-refresh") as HTMLButtonElement | null;
  if (refreshBtn) {
    refreshBtn.disabled = state.quotaCollecting;
    refreshBtn.classList.toggle("is-spinning", isBusy);
    const lbl = refreshBtn.querySelector(".refresh-label");
    if (lbl) lbl.textContent = state.quotaCollecting ? "同步中" : "刷新";
  }
}

function render(): void {
  hideTooltip();
  syncLoadingUi();
  const root = document.getElementById("main-content");
  if (!root) return;

  if (state.error && !state.panel) {
    root.innerHTML = `<div class="empty-box">加载失败：${escapeHtml(state.error)}</div>`;
    return;
  }

  if (!state.panel) {
    return;
  }

  const t = state.panel.tokens;
  const nowMs = Date.now();
  const split = renderAnalyticsSplit(t);

  root.innerHTML = `
    ${renderQuotaDeck(nowMs)}
    ${renderTokenOverview(t)}
    ${split.html}
  `;

  const chartBox = document.getElementById("chart-daily-tokens");
  if (chartBox) {
    renderDailyTokensBarChart(chartBox, t.dailySeries);
  }

  const modelList = document.getElementById("model-list");
  if (modelList && split.visibleModels.length > 0) {
    modelList.addEventListener("mousemove", (ev) => {
      const row = (ev.target as Element | null)?.closest<HTMLElement>(".model-row");
      if (!row) {
        hideTooltip();
        return;
      }
      const m = split.visibleModels[Number(row.dataset.midx)];
      if (!m) return;
      showTooltip(
        ev,
        `<div class="tt-title">${escapeHtml(m.model)}</div>
         <div class="tt-row"><span>总消耗</span><strong>${formatTokens(m.totalTokens)}</strong></div>
         <div class="tt-row"><span>输入</span><strong>${formatTokens(m.totalInput)} (命中 ${(m.hitRate * 100).toFixed(1)}%)</strong></div>
         <div class="tt-row"><span>输出</span><strong>${formatTokens(m.output)}</strong></div>
         <div class="tt-row"><span>调用次数</span><strong>${m.calls.toLocaleString()} 次</strong></div>`
      );
    });
    modelList.addEventListener("mouseleave", () => hideTooltip());
  }
}

function updateCountdownsOnly(): void {
  const nowMs = Date.now();
  document.querySelectorAll<HTMLElement>("[data-countdown-ms]").forEach((el) => {
    const ms = Number(el.dataset.countdownMs);
    if (ms > 86_400_000) {
      el.textContent = formatCountdownShort(ms, nowMs);
    }
  });
}

async function fetchPanel(forceScan = false): Promise<void> {
  const reqId = ++panelReqSeq;
  state.loading = true;
  state.error = "";
  syncLoadingUi();
  try {
    const res = await app.callServerTool({
      name: "get_panel_data",
      arguments: {
        range: state.range,
        includeSubagents: state.includeSubagents,
        forceScan,
      },
    });
    if (reqId !== panelReqSeq) return;
    if (res.structuredContent) {
      state.panel = res.structuredContent as unknown as FastPanelPayload;
    }
  } catch (err) {
    if (reqId !== panelReqSeq) return;
    state.error = err instanceof Error ? err.message : String(err);
  } finally {
    if (reqId === panelReqSeq) {
      state.loading = false;
      render();
    }
  }
}

async function refreshAll(): Promise<void> {
  state.quotaError = "";
  state.quotaNotice = "";
  await fetchPanel(true);

  state.quotaCollecting = true;
  syncLoadingUi();
  try {
    const res = await app.callServerTool({
      name: "refresh_quota_snapshot",
      arguments: {
        force: true,
        range: state.range,
        includeSubagents: state.includeSubagents,
      },
    });
    if (res.structuredContent) {
      const sc = res.structuredContent as unknown as {
        panel?: FastPanelPayload;
        collectResult?: { collected: boolean; reason?: string; error?: string; waitMs?: number };
      };
      if (sc.panel) {
        state.panel = sc.panel;
      }
      if (sc.collectResult?.collected) {
        state.quotaNotice = "已同步最新官方额度";
      } else if (sc.collectResult?.reason === "interval" || sc.collectResult?.reason === "leased") {
        state.quotaNotice = `刚采集过，约 ${Math.ceil((sc.collectResult.waitMs ?? 10000) / 1000)} 秒后再试`;
      } else if (sc.collectResult?.error) {
        state.quotaError = sc.collectResult.error;
      }
    }
  } catch (err) {
    state.quotaError = err instanceof Error ? err.message : String(err);
  } finally {
    state.quotaCollecting = false;
    render();
  }
}

function bindGlobalControls(): void {
  document.querySelectorAll<HTMLButtonElement>(".topbar-controls .seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.range as RangeKey | undefined;
      if (!next || next === state.range) return;
      state.range = next;
      document
        .querySelectorAll(".topbar-controls .seg-btn")
        .forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      void fetchPanel(false);
    });
  });

  const subToggle = document.getElementById("toggle-subagents") as HTMLInputElement | null;
  subToggle?.addEventListener("change", () => {
    state.includeSubagents = subToggle.checked;
    void fetchPanel(false);
  });

  document.getElementById("btn-refresh")?.addEventListener("click", () => {
    void refreshAll();
  });
}

async function boot(): Promise<void> {
  bindGlobalControls();

  app.ontoolinput = ({ arguments: args }) => {
    if (args && typeof args === "object") {
      const r = (args as Record<string, unknown>).range;
      const sub = (args as Record<string, unknown>).includeSubagents;
      if (r === "today" || r === "7d" || r === "30d" || r === "all") {
        state.range = r;
        document.querySelectorAll<HTMLButtonElement>(".topbar-controls .seg-btn").forEach((b) => {
          b.classList.toggle("active", b.dataset.range === r);
        });
      }
      if (typeof sub === "boolean") {
        state.includeSubagents = sub;
        const el = document.getElementById("toggle-subagents") as HTMLInputElement | null;
        if (el) el.checked = sub;
      }
    }
  };

  app.ontoolresult = (result) => {
    const sc = result?.structuredContent as FastPanelPayload | undefined;
    if (sc && sc.tokens && sc.quota) {
      state.panel = sc;
      state.range = sc.tokens.meta.range;
      state.includeSubagents = sc.tokens.meta.includeSubagents;
      document.querySelectorAll<HTMLButtonElement>(".topbar-controls .seg-btn").forEach((b) => {
        b.classList.toggle("active", b.dataset.range === state.range);
      });
      const el = document.getElementById("toggle-subagents") as HTMLInputElement | null;
      if (el) el.checked = state.includeSubagents;
      render();
    }
  };

  app.onhostcontextchanged = () => {
    syncHostTheme();
  };

  await app.connect();
  syncHostTheme();

  if (!state.panel) {
    await new Promise((r) => setTimeout(r, 40));
  }

  if (!state.panel) {
    await fetchPanel(false);
  }

  setInterval(() => {
    if (document.visibilityState === "visible") {
      updateCountdownsOnly();
    }
  }, 30_000);

  setInterval(() => {
    if (
      document.visibilityState === "visible" &&
      !state.loading &&
      !state.quotaCollecting
    ) {
      void fetchPanel(false);
    }
  }, 60_000);
}

void boot();
