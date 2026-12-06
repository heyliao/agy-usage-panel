import "./styles.css";
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import {
  escapeHtml,
  formatTokens,
  formatUsd,
  hideTooltip,
  renderDailyTokensBarChart,
} from "./charts.js";

type RangeKey = "today" | "7d" | "30d" | "all";

interface DashboardData {
  meta: {
    range: RangeKey;
    includeSubagents: boolean;
    generatedAt: string;
    localLogCapturedAtMs?: number;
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
    estimatedCost: number;
    cacheSavings: number;
  };
  dailySeries: Array<{
    date: string;
    calls: number;
    cacheRead: number;
    uncachedInput: number;
    totalInput: number;
    hitRate: number;
    output: number;
    cost: number;
    savings: number;
  }>;
  models: Array<{
    model: string;
    calls: number;
    totalInput: number;
    hitRate: number;
    cost: number;
  }>;
  pricing: {
    isCustom: boolean;
  };
}

interface QuotaLiveBucket {
  bucketId: string;
  remainingFraction: number;
  resetTimeMs: number;
  isIdle5hSentinel: boolean;
}

interface RollingCapacityWindow {
  bucketId: string;
  groupKey: "gemini" | "3p";
  windowKey: "15m" | "1h" | "6h" | "24h";
  windowMinutes: number;
  netDropPct: number;
  meetsMinDropThreshold: boolean;
  estimatedFullPoolUsd: number | null;
  usdPer1Pct: number | null;
  conclusionStatus: "conclusive" | "insufficient_net_drop" | "incomplete_logs" | "no_data";
  reason: string;
}

interface TimeOffsetAnalysis {
  bestCorrelationLagSec: number;
  bestCorrelationR: number | null;
  medianObservedOffsetSec: number | null;
  delayedEpisodeCount: number;
  sampleCount: number;
  summary: string;
}

interface PostStopObservation {
  isCurrentlyIdle: boolean;
  lastLocalCallMs: number | null;
  idleDurationSec: number;
  snapshotsAfterLastCall: number;
  delayedDeductionDetected: boolean;
  totalDelayedDropPct: number;
  maxDelayAfterStopSec: number | null;
  summary: string;
}

interface QuotaPayload {
  collectorStatus: {
    lastSuccessMs: number;
  };
  report: {
    meta?: {
      nowMs?: number;
      timestamps?: {
        officialQuotaCapturedAtMs: number | null;
        localLogCapturedAtMs: number;
        localLogLatestCallMs: number | null;
        snapshotLocalLogCapturedAtMs: number | null;
        captureTimeGapMs: number | null;
      };
    };
    liveStatus: QuotaLiveBucket[];
    rollingCapacities?: RollingCapacityWindow[];
    timeOffsetAnalysis?: TimeOffsetAnalysis;
    postStopObservation?: PostStopObservation;
  };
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
  telemetryBucket: "gemini-weekly",
  dashboard: null as DashboardData | null,
  quota: null as QuotaPayload | null,
  loading: false,
  quotaLoading: false,
  quotaCollecting: false,
  error: "",
  quotaError: "",
  quotaNotice: "",
};

let dashboardReqSeq = 0;

const app = new App({ name: "Antigravity 用量与额度", version: "0.1.0" }, {});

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

function formatCountdown(resetTimeMs: number, nowMs: number): string {
  if (!resetTimeMs || resetTimeMs <= 86_400_000) return "待重置";
  const diff = resetTimeMs - nowMs;
  if (diff <= 60_000) return "即将重置";
  const totalMins = Math.floor(diff / 60_000);
  const days = Math.floor(totalMins / (24 * 60));
  const hours = Math.floor((totalMins % (24 * 60)) / 60);
  const mins = totalMins % 60;
  if (days > 0) return `${days}天 ${hours}小时后重置`;
  if (hours > 0) return `${hours}小时 ${mins}分后重置`;
  return `${mins}分钟后重置`;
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

function renderProviderPanel(params: {
  providerClass: "provider-gemini" | "provider-3p";
  providerName: string;
  weekly: QuotaLiveBucket | undefined;
  fiveHour: QuotaLiveBucket | undefined;
  nowMs: number;
}): string {
  const { providerClass, providerName, weekly, fiveHour, nowMs } = params;

  const wPct = weekly ? weekly.remainingFraction * 100 : null;
  const wCls = wPct !== null ? healthClass(wPct) : "";
  const wPace = weekly ? computePacePct(weekly.resetTimeMs, nowMs, WEEKLY_WINDOW_MS) : null;
  const wPaceTitle =
    wPace !== null && wPct !== null
      ? `线性节奏参考：此时均匀消耗应余 ${wPace.toFixed(0)}%，实际剩余 ${wPct.toFixed(1)}%`
      : "";
  const wCountdown = weekly ? formatCountdown(weekly.resetTimeMs, nowMs) : "暂无数据";
  const wClock = weekly ? `${formatShanghaiShort(weekly.resetTimeMs)} 重置` : "-";

  const fPct = fiveHour ? fiveHour.remainingFraction * 100 : null;
  const fCls = fPct !== null ? healthClass(fPct) : "";
  const fIdle = Boolean(fiveHour?.isIdle5hSentinel);
  const fPace =
    fiveHour && !fIdle ? computePacePct(fiveHour.resetTimeMs, nowMs, FIVE_HOUR_WINDOW_MS) : null;
  const fPaceTitle =
    fPace !== null && fPct !== null
      ? `5小时线性参考：均匀消耗应余 ${fPace.toFixed(0)}%，实际剩余 ${fPct.toFixed(1)}%`
      : "";
  const fResetText = !fiveHour
    ? "-"
    : fIdle
    ? "满额待用"
    : formatCountdown(fiveHour.resetTimeMs, nowMs);

  return `
    <div class="quota-panel ${providerClass}">
      <div class="quota-hero-head">
        <div class="provider-id">
          <span class="provider-dot" aria-hidden="true"></span>
          <span class="provider-name">${escapeHtml(providerName)}</span>
          <span class="window-tag">周额度</span>
        </div>
        <div class="hero-pct ${wCls}">${wPct !== null ? `${wPct.toFixed(1)}%` : "-"}</div>
      </div>

      <div class="track-wrap">
        <div class="quota-track">
          <div class="quota-fill ${wCls}" style="width:${wPct !== null ? Math.max(0, Math.min(100, wPct)).toFixed(2) : "0"}%"></div>
        </div>
        ${wPace !== null ? `<div class="pace-tick" style="left:${wPace.toFixed(1)}%" title="${escapeHtml(wPaceTitle)}"></div>` : ""}
      </div>

      <div class="quota-hero-meta">
        <span>${escapeHtml(wCountdown)}</span>
        <span class="quota-hero-clock">${escapeHtml(wClock)}</span>
      </div>

      <div class="quota-sub-row">
        <span class="sub-label">5h 窗口</span>
        <div class="sub-track-wrap">
          <div class="quota-track slim">
            <div class="quota-fill ${fCls}" style="width:${fPct !== null ? Math.max(0, Math.min(100, fPct)).toFixed(2) : "0"}%"></div>
          </div>
          ${fPace !== null ? `<div class="pace-tick" style="left:${fPace.toFixed(1)}%" title="${escapeHtml(fPaceTitle)}"></div>` : ""}
        </div>
        <span class="sub-pct ${fCls}">${fPct !== null ? `${fPct.toFixed(1)}%` : "-"}</span>
        <span class="sub-reset">${escapeHtml(fResetText)}</span>
      </div>
    </div>
  `;
}

function formatShanghaiFullTime(ms: number): string {
  if (!ms || ms <= 86_400_000) return "-";
  const d = new Date(ms + 8 * 3_600_000);
  return `${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}

function renderQuotaDeck(nowMs: number): string {
  const payload = state.quota;
  const live = payload?.report.liveStatus ?? [];
  const officialTs =
    payload?.report.meta?.timestamps?.officialQuotaCapturedAtMs ??
    payload?.collectorStatus?.lastSuccessMs ??
    0;

  const timeTag = officialTs
    ? `<span class="section-time">官方额度 ${escapeHtml(formatShanghaiFullTime(officialTs))} (Asia/Shanghai) · 每分钟采集</span>`
    : `<span class="section-time">每分钟持久化采集</span>`;

  const headerHtml = `
    <div class="section-head">
      <h2 class="section-title">官方剩余额度</h2>
      ${timeTag}
    </div>
  `;

  const noticeHtml = [
    state.quotaNotice
      ? `<div class="notice-note" style="border-left-color:var(--good)">${escapeHtml(state.quotaNotice)}</div>`
      : "",
    state.quotaError
      ? `<div class="notice-note" style="border-left-color:var(--danger)">${escapeHtml(state.quotaError)}</div>`
      : "",
  ].join("");

  if (!payload || live.length === 0) {
    return `
      ${headerHtml}
      ${noticeHtml}
      <div class="quota-empty-bar">
        <span>${state.quotaLoading || state.quotaCollecting ? "正在读取或采集官方额度..." : "尚无官方额度快照，点击右上角「刷新」同步最新额度"}</span>
      </div>
    `;
  }

  const gWeekly = live.find((b) => b.bucketId === "gemini-weekly");
  const g5h = live.find((b) => b.bucketId === "gemini-5h");
  const pWeekly = live.find((b) => b.bucketId === "3p-weekly");
  const p5h = live.find((b) => b.bucketId === "3p-5h");

  return `
    ${headerHtml}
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

function renderStatRail(d: DashboardData): string {
  const { kpi } = d;
  const hitPct = Math.max(0, Math.min(100, kpi.hitRate * 100));
  const totalAllTokens = kpi.totalInput + kpi.totalOutput;

  return `
    <div class="stat-rail">
      <div class="stat-cell">
        <div>
          <div class="stat-label"><span>等效花费</span><span class="stat-unit">USD</span></div>
          <div class="stat-val">${formatUsd(kpi.estimatedCost)}</div>
        </div>
        <div class="stat-sub">缓存已省 <span class="accent-good">${formatUsd(kpi.cacheSavings)}</span></div>
      </div>

      <div class="stat-cell">
        <div>
          <div class="stat-label"><span>缓存命中率</span></div>
          <div class="stat-val">${hitPct.toFixed(1)}%</div>
        </div>
        <div class="micro-bar-row">
          <div class="micro-track"><div class="micro-fill" style="width:${hitPct.toFixed(1)}%"></div></div>
          <span class="micro-text">命中 ${formatTokens(kpi.cacheRead)}</span>
        </div>
      </div>

      <div class="stat-cell">
        <div>
          <div class="stat-label"><span>总 Token</span></div>
          <div class="stat-val">${formatTokens(totalAllTokens)}</div>
        </div>
        <div class="stat-sub">输入 ${formatTokens(kpi.totalInput)} / 输出 ${formatTokens(kpi.totalOutput)}</div>
      </div>

      <div class="stat-cell">
        <div>
          <div class="stat-label"><span>调用次数</span></div>
          <div class="stat-val">${kpi.totalCalls.toLocaleString()}</div>
        </div>
        <div class="stat-sub">${kpi.conversationCount} 个会话</div>
      </div>
    </div>
  `;
}

function renderModelDistribution(d: DashboardData): string {
  const priceTag = d.pricing.isCustom ? "自定义单价" : "默认单价";
  if (d.models.length === 0) {
    return `
      <section class="panel">
        <div class="panel-head">
          <h2 class="panel-title">模型分布</h2>
          <span class="panel-meta">${priceTag}</span>
        </div>
        <div class="empty-box">暂无模型数据</div>
      </section>
    `;
  }

  const totalCost = d.models.reduce((sum, m) => sum + Math.max(0, m.cost), 0);
  const totalInput = d.models.reduce((sum, m) => sum + Math.max(0, m.totalInput), 0);
  const useCostShare = totalCost > 0;
  const denom = useCostShare ? totalCost : Math.max(1, totalInput);

  const ranked = [...d.models].sort((a, b) =>
    useCostShare ? b.cost - a.cost : b.totalInput - a.totalInput
  );

  const shareSegs = ranked
    .map((m, idx) => {
      const share = ((useCostShare ? m.cost : m.totalInput) / denom) * 100;
      if (share <= 0) return "";
      const color = MODEL_COLORS[idx % MODEL_COLORS.length];
      return `<div class="model-share-seg" style="width:${share.toFixed(2)}%;background:${color}" title="${escapeHtml(m.model)} ${share.toFixed(1)}%"></div>`;
    })
    .join("");

  const rowsHtml = ranked
    .map((m, idx) => {
      const share = ((useCostShare ? m.cost : m.totalInput) / denom) * 100;
      const color = MODEL_COLORS[idx % MODEL_COLORS.length];
      return `
        <div class="model-row">
          <div class="model-row-top">
            <span class="model-name-wrap">
              <span class="model-dot" style="background:${color}"></span>
              <span class="model-name">${escapeHtml(m.model)}</span>
            </span>
            <span class="model-cost-wrap">
              <span class="model-cost">${formatUsd(m.cost)}</span>
              <span class="model-share">${share.toFixed(0)}%</span>
            </span>
          </div>
          <div class="model-row-bottom">
            <div class="model-bar-track">
              <div class="model-bar-fill" style="width:${Math.max(2, share).toFixed(1)}%;background:${color}"></div>
            </div>
            <span class="model-stats">${m.calls.toLocaleString()} 次 · ${formatTokens(m.totalInput)} · 命中 ${(m.hitRate * 100).toFixed(0)}%</span>
          </div>
        </div>
      `;
    })
    .join("");

  return `
    <section class="panel">
      <div class="panel-head">
        <h2 class="panel-title">模型分布</h2>
        <span class="panel-meta">${priceTag}</span>
      </div>
      <div class="model-share-bar">${shareSegs}</div>
      <div class="model-list">${rowsHtml}</div>
    </section>
  `;
}

function renderAnalyticsSplit(d: DashboardData): string {
  const days = d.dailySeries.length;
  const sumIn = d.dailySeries.reduce((s, p) => s + p.totalInput, 0);
  const maxIn = days > 0 ? Math.max(...d.dailySeries.map((p) => p.totalInput)) : 0;
  const dailyMeta =
    days > 0 ? `日均 ${formatTokens(sumIn / days)} / 峰值 ${formatTokens(maxIn)}` : "暂无日汇总";

  return `
    <div class="analytics-split">
      <section class="panel">
        <div class="panel-head">
          <div>
            <h2 class="panel-title">每日消耗</h2>
            <div class="panel-meta">${dailyMeta}</div>
          </div>
          <div class="legend">
            <span class="legend-item"><i class="swatch" style="background:var(--bar-cached)"></i>缓存命中</span>
            <span class="legend-item"><i class="swatch" style="background:var(--bar-uncached)"></i>未命中输入</span>
          </div>
        </div>
        <div id="chart-daily-tokens" class="svg-wrap"></div>
      </section>

      ${renderModelDistribution(d)}
    </div>
  `;
}

function renderTelemetryBand(): string {
  const payload = state.quota;
  if (!payload) return "";

  const rolling = payload.report.rollingCapacities ?? [];
  const offset = payload.report.timeOffsetAnalysis;
  const postStop = payload.report.postStopObservation;

  const availBuckets = [...new Set(rolling.map((r) => r.bucketId))];
  if (availBuckets.length > 0 && !availBuckets.includes(state.telemetryBucket)) {
    state.telemetryBucket = availBuckets[0];
  }

  const activeBucket = state.telemetryBucket;
  const bucketLabel = activeBucket.startsWith("3p") ? "Claude / GPT" : "Gemini";
  const byKey = new Map(
    rolling.filter((r) => r.bucketId === activeBucket).map((r) => [r.windowKey, r])
  );

  const winOrder: Array<{ key: "15m" | "1h" | "6h" | "24h"; label: string }> = [
    { key: "15m", label: "15 分钟" },
    { key: "1h", label: "1 小时" },
    { key: "6h", label: "6 小时" },
    { key: "24h", label: "24 小时" },
  ];

  const cellsHtml = winOrder
    .map(({ key, label }) => {
      const w = byKey.get(key);
      if (!w || w.conclusionStatus === "no_data") {
        return `
          <div class="rolling-cell">
            <div class="rolling-top"><span>${label}</span><span class="rolling-badge">采样中</span></div>
            <div class="rolling-val muted">暂无样本</div>
            <div class="rolling-sub">至少需要 2 次快照</div>
          </div>
        `;
      }
      if (w.conclusionStatus === "incomplete_logs") {
        return `
          <div class="rolling-cell">
            <div class="rolling-top"><span>${label}</span><span class="rolling-badge">日志不全</span></div>
            <div class="rolling-val muted">暂不出具</div>
            <div class="rolling-sub">净耗 ${w.netDropPct.toFixed(1)}% · 缺本地调用</div>
          </div>
        `;
      }
      if (w.conclusionStatus !== "conclusive" || w.estimatedFullPoolUsd === null) {
        return `
          <div class="rolling-cell">
            <div class="rolling-top"><span>${label}</span><span class="rolling-badge">未达 5%</span></div>
            <div class="rolling-val muted">待积累</div>
            <div class="rolling-sub">净耗 ${w.netDropPct.toFixed(2)}% / 5% 门槛</div>
          </div>
        `;
      }
      return `
        <div class="rolling-cell" title="${escapeHtml(w.reason)}">
          <div class="rolling-top"><span>${label}</span><span class="rolling-badge ok">有效</span></div>
          <div class="rolling-val">${formatUsd(w.estimatedFullPoolUsd)}</div>
          <div class="rolling-sub">净耗 ${w.netDropPct.toFixed(1)}% · ${w.usdPer1Pct !== null ? `${formatUsd(w.usdPer1Pct)}/1%` : "-"}</div>
        </div>
      `;
    })
    .join("");

  const switcherHtml =
    availBuckets.length > 1
      ? `<div class="seg" role="group" aria-label="容量窗口分组">${availBuckets
          .map((id) => {
            const lbl = id.startsWith("3p") ? "Claude / GPT" : "Gemini";
            return `<button class="seg-btn ${id === activeBucket ? "active" : ""}" data-tgroup="${escapeHtml(id)}">${lbl}</button>`;
          })
          .join("")}</div>`
      : `<span class="panel-meta">${availBuckets.length === 1 ? `${bucketLabel} 滚动池容量（达 5% 净耗输出）` : "每分钟追踪"}</span>`;

  const offsetText = offset?.summary ?? "扣减样本不足，暂无法测定时间偏移";
  const postStopText = postStop?.summary ?? "停用后将每分钟续采以观测延迟补扣";
  const postDotClass = postStop?.delayedDeductionDetected
    ? "warn"
    : postStop?.isCurrentlyIdle
    ? "good"
    : "";

  return `
    <section class="telemetry-band">
      <div class="telemetry-head">
        <div>
          <h2 class="panel-title">滚动有效容量与延迟观测</h2>
        </div>
        ${switcherHtml}
      </div>
      <div class="rolling-grid">${cellsHtml}</div>
      <div class="telemetry-foot">
        <div class="telemetry-foot-cell">
          <span class="foot-label"><span class="status-dot ${offset && offset.sampleCount > 0 ? "good" : ""}"></span>扣减时间偏移</span>
          <span class="foot-val" title="${escapeHtml(offsetText)}">${escapeHtml(offsetText)}</span>
        </div>
        <div class="telemetry-foot-cell">
          <span class="foot-label"><span class="status-dot ${postDotClass}"></span>停用延迟补扣</span>
          <span class="foot-val" title="${escapeHtml(postStopText)}">${escapeHtml(postStopText)}</span>
        </div>
      </div>
    </section>
  `;
}

function setHeaderMeta(): void {
  const metaEl = document.getElementById("meta-line");
  if (!metaEl) return;
  if (state.quotaCollecting) {
    metaEl.textContent = "正在采集官方额度快照（约 6 秒）...";
    return;
  }
  if (state.loading || state.quotaLoading) {
    metaEl.textContent = state.dashboard ? "正在同步数据..." : "正在读取本地数据...";
    return;
  }
  if (!state.dashboard) {
    metaEl.textContent = "准备就绪";
    return;
  }
  const logMs =
    state.quota?.report?.meta?.timestamps?.localLogCapturedAtMs ??
    state.dashboard.meta.localLogCapturedAtMs ??
    (Date.parse(state.dashboard.meta.generatedAt) || Date.now());
  const d = new Date(logMs + 8 * 3_600_000);
  const dt = `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
  metaEl.textContent = `本地日志 ${dt} (Asia/Shanghai)`;
}

function syncLoadingUi(): void {
  setHeaderMeta();
  const isBusy = Boolean(state.loading || state.quotaLoading || state.quotaCollecting);
  const bar = document.getElementById("global-loading-bar");
  if (bar) bar.hidden = !isBusy;

  const refreshBtn = document.getElementById("btn-refresh") as HTMLButtonElement | null;
  if (refreshBtn) {
    refreshBtn.disabled = isBusy;
    refreshBtn.classList.toggle("is-spinning", isBusy);
    const lbl = refreshBtn.querySelector(".refresh-label");
    if (lbl) lbl.textContent = isBusy ? "同步中" : "刷新";
  }

  const root = document.getElementById("main-content");
  if (root) {
    root.classList.toggle("is-refreshing", isBusy && Boolean(state.dashboard));
  }
}

function render(): void {
  hideTooltip();
  syncLoadingUi();
  const root = document.getElementById("main-content");
  if (!root) return;

  if (state.error && !state.dashboard) {
    root.innerHTML = `<div class="empty-box">加载失败：${escapeHtml(state.error)}</div>`;
    return;
  }

  if (!state.dashboard) {
    return;
  }

  const d = state.dashboard;
  const nowMs =
    state.quota?.report?.meta?.nowMs ??
    (Date.parse(d.meta.generatedAt) || Date.now());

  root.innerHTML = `
    ${renderQuotaDeck(nowMs)}
    ${renderStatRail(d)}
    ${renderAnalyticsSplit(d)}
    ${renderTelemetryBand()}
  `;

  root.querySelectorAll<HTMLButtonElement>("[data-tgroup]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.tgroup;
      if (!next || next === state.telemetryBucket) return;
      state.telemetryBucket = next;
      render();
    });
  });

  const chartBox = document.getElementById("chart-daily-tokens");
  if (chartBox) {
    renderDailyTokensBarChart(chartBox, d.dailySeries);
  }
}

async function fetchDashboard(): Promise<void> {
  const reqId = ++dashboardReqSeq;
  state.loading = true;
  state.error = "";
  syncLoadingUi();
  try {
    const res = await app.callServerTool({
      name: "get_dashboard_data",
      arguments: { range: state.range, includeSubagents: state.includeSubagents },
    });
    if (reqId !== dashboardReqSeq) return;
    if (res.structuredContent) {
      state.dashboard = res.structuredContent as unknown as DashboardData;
    }
  } catch (err) {
    if (reqId !== dashboardReqSeq) return;
    state.error = err instanceof Error ? err.message : String(err);
  } finally {
    if (reqId === dashboardReqSeq) {
      state.loading = false;
      render();
    }
  }
}

async function fetchQuota(): Promise<void> {
  state.quotaLoading = true;
  state.quotaError = "";
  syncLoadingUi();
  try {
    const res = await app.callServerTool({
      name: "get_quota_audit_data",
      arguments: {
        range: state.range,
        includeSubagents: state.includeSubagents,
      },
    });
    if (res.structuredContent) {
      state.quota = res.structuredContent as unknown as QuotaPayload;
    }
  } catch (err) {
    state.quotaError = err instanceof Error ? err.message : String(err);
  } finally {
    state.quotaLoading = false;
    render();
  }
}

async function collectQuotaNow(): Promise<void> {
  state.quotaCollecting = true;
  state.quotaError = "";
  state.quotaNotice = "";
  syncLoadingUi();
  render();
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
      const sc = res.structuredContent as unknown as QuotaPayload & {
        collectResult?: { collected: boolean; reason?: string; error?: string; waitMs?: number };
      };
      state.quota = {
        collectorStatus: sc.collectorStatus,
        report: sc.report,
      };
      if (sc.collectResult?.collected) {
        state.quotaNotice = "已更新最新官方额度";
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

async function refreshAllWithQuota(): Promise<void> {
  state.quotaError = "";
  state.quotaNotice = "";
  await Promise.all([fetchDashboard(), fetchQuota()]);
  await collectQuotaNow();
}

function refreshCachedViews(): void {
  void Promise.all([fetchDashboard(), fetchQuota()]);
}

function bindGlobalControls(): void {
  document.querySelectorAll<HTMLButtonElement>(".topbar-controls .seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.range as RangeKey | undefined;
      if (!next || next === state.range) return;
      state.range = next;
      document.querySelectorAll(".topbar-controls .seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      refreshCachedViews();
    });
  });

  const subToggle = document.getElementById("toggle-subagents") as HTMLInputElement | null;
  subToggle?.addEventListener("change", () => {
    state.includeSubagents = subToggle.checked;
    refreshCachedViews();
  });

  document.getElementById("btn-refresh")?.addEventListener("click", () => {
    void refreshAllWithQuota();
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
    const sc = result?.structuredContent as
      | (DashboardData & { quotaAudit?: QuotaPayload })
      | undefined;
    if (sc && sc.kpi) {
      state.dashboard = sc;
      state.range = sc.meta.range;
      state.includeSubagents = sc.meta.includeSubagents;
      if (sc.quotaAudit) {
        state.quota = sc.quotaAudit;
      }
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

  // Give host 40ms to deliver initial ontoolresult before triggering fallback fetch
  if (!state.dashboard || !state.quota) {
    await new Promise((r) => setTimeout(r, 40));
  }

  const pendingInit: Array<Promise<void>> = [];
  if (!state.dashboard) pendingInit.push(fetchDashboard());
  if (!state.quota) pendingInit.push(fetchQuota());
  if (pendingInit.length > 0) {
    await Promise.all(pendingInit);
  }

  // Silently sync cached snapshots & refresh countdowns every 60s while panel is open
  setInterval(() => {
    if (
      document.visibilityState === "visible" &&
      !state.loading &&
      !state.quotaLoading &&
      !state.quotaCollecting
    ) {
      refreshCachedViews();
    }
  }, 60_000);
}

void boot();
