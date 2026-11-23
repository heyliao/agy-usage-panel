import "./styles.css";
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import {
  escapeHtml,
  formatBytes,
  formatTokens,
  formatUsd,
  hideTooltip,
  renderDailyTokensBarChart,
  renderHorizontalBars,
  renderSingleLineChart,
  renderTurnDrilldownChart,
  type DailyPoint,
} from "./charts.js";

type RangeKey = "today" | "7d" | "30d" | "all";
type TabKey = "overview" | "cache" | "sessions" | "disk" | "pricing";

interface DashboardData {
  meta: {
    range: RangeKey;
    includeSubagents: boolean;
    generatedAt: string;
    timezone: string;
  };
  kpi: {
    conversationCount: number;
    totalCalls: number;
    hitCalls: number;
    zeroHitCalls: number;
    totalInput: number;
    cacheRead: number;
    uncachedInput: number;
    hitRate: number;
    totalOutput: number;
    totalThinking: number;
    avgContext: number;
    medianContext: number;
    estimatedCost: number;
    withoutCacheCost: number;
    cacheSavings: number;
    compactCount: number;
    compactUncachedTokens: number;
    deduplicatedRows: number;
  };
  dailySeries: DailyPoint[];
  models: Array<{
    model: string;
    calls: number;
    totalInput: number;
    cacheRead: number;
    uncachedInput: number;
    hitRate: number;
    output: number;
    zeroHitRate: number;
    avgContext: number;
    cost: number;
    savings: number;
  }>;
  missReasons: Array<{
    reason: string;
    calls: number;
    uncached: number;
    totalIn: number;
    shareOfUncached: number;
    avgUncached: number;
  }>;
  ttlCurve: Array<{
    label: string;
    calls: number;
    hitRate: number | null;
    zeroHitRate: number | null;
  }>;
  mainVsSubagent: {
    main: {
      conversations: number;
      calls: number;
      totalInput: number;
      uncachedInput: number;
      hitRate: number;
      cost: number;
    };
    subagent: {
      conversations: number;
      calls: number;
      totalInput: number;
      uncachedInput: number;
      hitRate: number;
      cost: number;
    };
  };
  topSessions: Array<{
    cid: string;
    title: string;
    isSubagent: boolean;
    calls: number;
    totalInput: number;
    cacheRead: number;
    uncachedInput: number;
    output: number;
    hitRate: number;
    cost: number;
    savings: number;
    switches: number;
    ttlDrops: number;
    compacts: number;
    lastTs: number;
  }>;
  pricing: {
    prices: Record<string, { input: number; cacheRead: number; output: number }>;
    defaults: Record<string, { input: number; cacheRead: number; output: number }>;
    isCustom: boolean;
    configPath: string;
  };
}

interface DiskStatsData {
  generatedAt: string;
  pureCacheBytes: number;
  persistentBytes: number;
  totalBytes: number;
  items: Array<{
    name: string;
    path: string;
    category: "pure_cache" | "persistent_data";
    description: string;
    exists: boolean;
    sizeBytes: number;
  }>;
}

interface SessionDetailData {
  found: boolean;
  conversationId: string;
  title: string;
  workspace?: string;
  isSubagent?: boolean;
  summary?: {
    calls: number;
    totalInput: number;
    cacheRead: number;
    uncachedInput: number;
    hitRate: number;
    totalOutput: number;
    estimatedCost: number;
    cacheSavings: number;
    compacts: number;
  };
  turns: Array<{
    gidx: number;
    ts: number;
    model: string;
    cached: number;
    uncached: number;
    totalIn: number;
    output: number;
    hitRate: number;
    gapSec: number | null;
    ttftSec: number | null;
    reason: string;
    switched: boolean;
    cost: number;
  }>;
  compacts: Array<{
    stepIdx: number;
    ts: number;
    inputUncached: number;
    output: number;
    durSec: number;
  }>;
}

const REASON_LABELS: Record<string, { label: string; color: string }> = {
  normal_hit: { label: "正常增量输入", color: "var(--series-1)" },
  model_switch_miss: { label: "跨模型切换未命中", color: "var(--series-2)" },
  idle_ttl_miss: { label: "闲置 TTL 过期", color: "var(--series-4)" },
  short_gap_full_miss: { label: "短间隔路由全重算", color: "var(--series-8)" },
  short_gap_partial_drop: { label: "短间隔前缀回退", color: "var(--series-5)" },
  cold_start: { label: "新会话冷启动", color: "var(--series-3)" },
  model_switch_hit: { label: "切回模型仍命中", color: "var(--series-7)" },
  compaction: { label: "上下文压缩/重置", color: "var(--series-6)" },
};

const state = {
  range: "7d" as RangeKey,
  includeSubagents: true,
  tab: "overview" as TabKey,
  dailyViewMode: "chart" as "chart" | "table",
  hitViewMode: "chart" as "chart" | "table",
  sessionQuery: "",
  sessionSort: "uncached" as "uncached" | "total" | "cost" | "recent",
  dashboard: null as DashboardData | null,
  diskStats: null as DiskStatsData | null,
  diskLoading: false,
  selectedSession: null as SessionDetailData | null,
  sessionLoading: false,
  pricingDraft: null as Record<string, { input: number; cacheRead: number; output: number }> | null,
  pricingNotice: "",
  pricingError: "",
  loading: false,
  error: "",
};

let dashboardReqSeq = 0;
let sessionReqSeq = 0;

const app = new App({ name: "Antigravity 用量与缓存", version: "0.1.0" }, {});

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

function formatTsLocal(tsSec: number): string {
  if (!tsSec) return "-";
  const d = new Date(tsSec * 1000);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function setHeaderMeta(): void {
  const metaEl = document.getElementById("meta-line");
  if (!metaEl) return;
  if (!state.dashboard) {
    metaEl.textContent = state.loading ? "正在扫描本地会话库..." : "准备就绪";
    return;
  }
  const { kpi, meta } = state.dashboard;
  const d = new Date(meta.generatedAt);
  const dt = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  metaEl.textContent = `${kpi.conversationCount} 个会话 · ${kpi.totalCalls.toLocaleString()} 次唯一调用 · 去重 ${kpi.deduplicatedRows.toLocaleString()} 条 · 更新 ${dt} (${meta.timezone})`;
}

function render(): void {
  hideTooltip();
  setHeaderMeta();
  const root = document.getElementById("main-content");
  if (!root) return;

  if (state.error) {
    root.innerHTML = `<div class="empty-box">加载失败：${escapeHtml(state.error)}</div>`;
    return;
  }

  if (!state.dashboard) {
    root.innerHTML = `<div class="loading-box">正在分析 ~/.gemini/antigravity/conversations/*.db ...</div>`;
    return;
  }

  if (state.tab === "overview") renderOverview(root, state.dashboard);
  else if (state.tab === "cache") renderCacheDiagnostics(root, state.dashboard);
  else if (state.tab === "sessions") renderSessions(root, state.dashboard);
  else if (state.tab === "disk") renderDiskCache(root);
  else if (state.tab === "pricing") renderPricing(root, state.dashboard);
}

function renderOverview(root: HTMLElement, d: DashboardData): void {
  const { kpi } = d;
  const hitPct = (kpi.hitRate * 100).toFixed(2);
  const savePct =
    kpi.withoutCacheCost > 0
      ? ((kpi.cacheSavings / kpi.withoutCacheCost) * 100).toFixed(1)
      : "0.0";

  root.innerHTML = `
    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label"><span>Prompt Cache 命中率</span><span class="pill ${kpi.hitRate >= 0.88 ? "good" : "warn"}">${kpi.hitCalls}/${kpi.totalCalls} 次命中</span></div>
        <div class="kpi-val">${hitPct}%</div>
        <div class="kpi-sub">缓存读取 ${formatTokens(kpi.cacheRead)} / 总输入 ${formatTokens(kpi.totalInput)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label"><span>未命中输入（冷重算+增量）</span></div>
        <div class="kpi-val">${formatTokens(kpi.uncachedInput)}</div>
        <div class="kpi-sub">总输出 ${formatTokens(kpi.totalOutput)} · 均上下文 ${formatTokens(kpi.avgContext)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label"><span>等效 API 费用估算</span><span class="pill">USD</span></div>
        <div class="kpi-val">${formatUsd(kpi.estimatedCost)}</div>
        <div class="kpi-sub">若无缓存约 ${formatUsd(kpi.withoutCacheCost)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label"><span>缓存已节省等效费用</span></div>
        <div class="kpi-val">${formatUsd(kpi.cacheSavings)}</div>
        <div class="kpi-sub">降本幅度 ${savePct}% · /compact ${kpi.compactCount} 次</div>
      </div>
    </div>

    <div class="chart-grid-2">
      <section class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">每日输入 Token 构成</h2>
            <p class="card-sub">单轴堆叠（按本地自然日 · ${escapeHtml(d.meta.timezone)}）</p>
          </div>
          <button class="btn-ghost" id="toggle-daily-view">${state.dailyViewMode === "chart" ? "表格" : "图表"}</button>
        </div>
        <div class="legend">
          <span class="legend-item"><i class="swatch" style="background:var(--series-1)"></i>缓存命中</span>
          <span class="legend-item"><i class="swatch" style="background:var(--series-2)"></i>未命中输入</span>
        </div>
        <div id="chart-daily-tokens" class="svg-wrap"></div>
      </section>

      <section class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">每日缓存命中率趋势</h2>
            <p class="card-sub">Token 加权命中率（0% – 100%）</p>
          </div>
          <button class="btn-ghost" id="toggle-hit-view">${state.hitViewMode === "chart" ? "表格" : "图表"}</button>
        </div>
        <div id="chart-daily-hit" class="svg-wrap"></div>
      </section>
    </div>

    <section class="card">
      <div class="card-head">
        <div>
          <h2 class="card-title">按模型用量与缓存表现</h2>
          <p class="card-sub">费用按当前单价表估算（${d.pricing.isCustom ? "自定义单价" : "内置默认单价"}）</p>
        </div>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>模型</th>
              <th class="num">调用</th>
              <th class="num">总输入</th>
              <th class="num">命中率</th>
              <th class="num">未命中</th>
              <th class="num">输出</th>
              <th class="num">均上下文</th>
              <th class="num">估算费用</th>
              <th class="num">缓存节省</th>
            </tr>
          </thead>
          <tbody>
            ${
              d.models.length === 0
                ? `<tr><td colspan="9" style="text-align:center;color:var(--ink-3)">暂无模型数据</td></tr>`
                : d.models
                    .map(
                      (m) => `<tr>
                        <td><strong>${escapeHtml(m.model)}</strong></td>
                        <td class="num">${m.calls.toLocaleString()}</td>
                        <td class="num">${formatTokens(m.totalInput)}</td>
                        <td class="num"><span class="pill ${m.hitRate >= 0.88 ? "good" : "warn"}">${(m.hitRate * 100).toFixed(1)}%</span></td>
                        <td class="num">${formatTokens(m.uncachedInput)}</td>
                        <td class="num">${formatTokens(m.output)}</td>
                        <td class="num">${formatTokens(m.avgContext)}</td>
                        <td class="num">${formatUsd(m.cost)}</td>
                        <td class="num">${formatUsd(m.savings)}</td>
                      </tr>`
                    )
                    .join("")
            }
          </tbody>
        </table>
      </div>
    </section>
  `;

  const dailyBox = document.getElementById("chart-daily-tokens");
  if (dailyBox) {
    if (state.dailyViewMode === "chart") {
      renderDailyTokensBarChart(dailyBox, d.dailySeries);
    } else {
      dailyBox.innerHTML = renderDailyTable(d.dailySeries);
    }
  }

  const hitBox = document.getElementById("chart-daily-hit");
  if (hitBox) {
    if (state.hitViewMode === "chart") {
      renderSingleLineChart(
        hitBox,
        d.dailySeries.map((x) => ({
          label: x.date.slice(5),
          value: x.hitRate,
          sub: `${x.calls} 次 · 命中 ${formatTokens(x.cacheRead)} / ${formatTokens(x.totalInput)}`,
        })),
        { colorVar: "var(--series-3)", yMax: 1 }
      );
    } else {
      hitBox.innerHTML = renderDailyTable(d.dailySeries);
    }
  }

  document.getElementById("toggle-daily-view")?.addEventListener("click", () => {
    state.dailyViewMode = state.dailyViewMode === "chart" ? "table" : "chart";
    render();
  });
  document.getElementById("toggle-hit-view")?.addEventListener("click", () => {
    state.hitViewMode = state.hitViewMode === "chart" ? "table" : "chart";
    render();
  });
}

function renderDailyTable(series: DailyPoint[]): string {
  if (series.length === 0) return `<div class="empty-box">暂无按天数据</div>`;
  return `<div class="table-wrap"><table class="data-table">
    <thead><tr><th>日期</th><th class="num">调用</th><th class="num">命中</th><th class="num">未命中</th><th class="num">命中率</th><th class="num">估算费用</th></tr></thead>
    <tbody>${series
      .map(
        (x) => `<tr>
          <td>${escapeHtml(x.date)}</td>
          <td class="num">${x.calls}</td>
          <td class="num">${formatTokens(x.cacheRead)}</td>
          <td class="num">${formatTokens(x.uncachedInput)}</td>
          <td class="num">${(x.hitRate * 100).toFixed(1)}%</td>
          <td class="num">${formatUsd(x.cost)}</td>
        </tr>`
      )
      .join("")}</tbody></table></div>`;
}

function renderCacheDiagnostics(root: HTMLElement, d: DashboardData): void {
  const { mainVsSubagent, kpi, missReasons, ttlCurve } = d;
  root.innerHTML = `
    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label"><span>主会话命中率</span><span class="pill">${mainVsSubagent.main.conversations} 个</span></div>
        <div class="kpi-val">${(mainVsSubagent.main.hitRate * 100).toFixed(2)}%</div>
        <div class="kpi-sub">${mainVsSubagent.main.calls.toLocaleString()} 次 · 未命中 ${formatTokens(mainVsSubagent.main.uncachedInput)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label"><span>子 Agent / Swarm 命中率</span><span class="pill">${mainVsSubagent.subagent.conversations} 个</span></div>
        <div class="kpi-val">${(mainVsSubagent.subagent.hitRate * 100).toFixed(2)}%</div>
        <div class="kpi-sub">${mainVsSubagent.subagent.calls.toLocaleString()} 次 · 未命中 ${formatTokens(mainVsSubagent.subagent.uncachedInput)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label"><span>/compact 压缩消耗</span></div>
        <div class="kpi-val">${kpi.compactCount} 次</div>
        <div class="kpi-sub">累计冷算 ${formatTokens(kpi.compactUncachedTokens)} 输入</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label"><span>0 命中请求数</span></div>
        <div class="kpi-val">${kpi.zeroHitCalls.toLocaleString()}</div>
        <div class="kpi-sub">占总调用 ${kpi.totalCalls > 0 ? ((kpi.zeroHitCalls / kpi.totalCalls) * 100).toFixed(1) : "0.0"}%</div>
      </div>
    </div>

    <div class="chart-grid-2">
      <section class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">未命中 Token 根因拆解</h2>
            <p class="card-sub">共 ${formatTokens(kpi.uncachedInput)} 未命中输入按触发原因归因</p>
          </div>
        </div>
        <div id="chart-miss-reasons" class="svg-wrap"></div>
      </section>

      <section class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">同模型闲置间隔 vs 缓存命中率（TTL 曲线）</h2>
            <p class="card-sub">停顿超过 3–5 分钟后云端 KV Cache 加速过期</p>
          </div>
        </div>
        <div id="chart-ttl-curve" class="svg-wrap"></div>
      </section>
    </div>
  `;

  const reasonBox = document.getElementById("chart-miss-reasons");
  if (reasonBox) {
    renderHorizontalBars(
      reasonBox,
      missReasons.map((r) => {
        const meta = REASON_LABELS[r.reason] ?? { label: r.reason, color: "var(--series-1)" };
        return {
          label: meta.label,
          value: r.uncached,
          share: r.shareOfUncached,
          color: meta.color,
          sub: `${r.calls.toLocaleString()} 次 · 均每次 ${formatTokens(r.avgUncached)}`,
        };
      })
    );
  }

  const ttlBox = document.getElementById("chart-ttl-curve");
  if (ttlBox) {
    const validTtl = ttlCurve.filter((t) => t.calls > 0 && t.hitRate !== null);
    renderSingleLineChart(
      ttlBox,
      validTtl.map((t) => ({
        label: t.label,
        value: t.hitRate ?? 0,
        sub: `${t.calls.toLocaleString()} 次 · 0 命中率 ${((t.zeroHitRate ?? 0) * 100).toFixed(1)}%`,
      })),
      { colorVar: "var(--series-1)", yMax: 1 }
    );
  }
}

function getFilteredSessions(d: DashboardData): DashboardData["topSessions"] {
  const q = state.sessionQuery.trim().toLowerCase();
  return d.topSessions
    .filter(
      (s) =>
        !q ||
        s.title.toLowerCase().includes(q) ||
        s.cid.toLowerCase().includes(q)
    )
    .sort((a, b) => {
      if (state.sessionSort === "total") return b.totalInput - a.totalInput;
      if (state.sessionSort === "cost") return b.cost - a.cost;
      if (state.sessionSort === "recent") return b.lastTs - a.lastTs;
      return b.uncachedInput - a.uncachedInput;
    });
}

function renderSessionRowsHtml(list: DashboardData["topSessions"]): string {
  if (list.length === 0) {
    return `<tr><td colspan="8" style="text-align:center;color:var(--ink-3)">无匹配会话</td></tr>`;
  }
  return list
    .map(
      (s) => `<tr class="clickable" data-cid="${escapeHtml(s.cid)}">
        <td>
          <div><strong>${escapeHtml(s.title)}</strong> ${s.isSubagent ? `<span class="pill">子Agent</span>` : ""}</div>
          <div class="mono" style="color:var(--ink-3)">${escapeHtml(s.cid.slice(0, 8))}</div>
        </td>
        <td class="num">${s.calls}</td>
        <td class="num"><span class="pill ${s.hitRate >= 0.88 ? "good" : "warn"}">${(s.hitRate * 100).toFixed(1)}%</span></td>
        <td class="num">${formatTokens(s.uncachedInput)}</td>
        <td class="num">${formatTokens(s.totalInput)}</td>
        <td class="num">${s.switches} / ${s.ttlDrops}</td>
        <td class="num">${formatUsd(s.cost)}</td>
        <td class="num">${formatTsLocal(s.lastTs)}</td>
      </tr>`
    )
    .join("");
}

function updateSessionTableOnly(d: DashboardData): void {
  const list = getFilteredSessions(d);
  const countEl = document.getElementById("session-list-count");
  if (countEl) {
    countEl.textContent = `展示前 ${list.length} 个会话，可按标题或 ID 搜索`;
  }
  const tbody = document.getElementById("session-list-tbody");
  if (tbody) {
    tbody.innerHTML = renderSessionRowsHtml(list);
  }
}

function renderSessions(root: HTMLElement, d: DashboardData): void {
  const list = getFilteredSessions(d);
  const detailHtml = renderSelectedSessionHtml();

  root.innerHTML = `
    ${detailHtml}
    <section class="card">
      <div class="card-head">
        <div>
          <h2 class="card-title">高耗会话排行（点击任意行查看逐轮曲线）</h2>
          <p class="card-sub" id="session-list-count">展示前 ${list.length} 个会话，可按标题或 ID 搜索</p>
        </div>
      </div>
      <div class="search-bar">
        <input id="session-search" class="input-text" type="text" placeholder="搜索会话标题或 ID..." value="${escapeHtml(state.sessionQuery)}" />
        <select id="session-sort" class="select-box">
          <option value="uncached" ${state.sessionSort === "uncached" ? "selected" : ""}>按未命中 Token 降序</option>
          <option value="total" ${state.sessionSort === "total" ? "selected" : ""}>按总输入 Token 降序</option>
          <option value="cost" ${state.sessionSort === "cost" ? "selected" : ""}>按估算费用降序</option>
          <option value="recent" ${state.sessionSort === "recent" ? "selected" : ""}>按最近活跃降序</option>
        </select>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>会话</th>
              <th class="num">轮次</th>
              <th class="num">命中率</th>
              <th class="num">未命中</th>
              <th class="num">总输入</th>
              <th class="num">切模型/TTL</th>
              <th class="num">估算费用</th>
              <th class="num">最后活跃</th>
            </tr>
          </thead>
          <tbody id="session-list-tbody">
            ${renderSessionRowsHtml(list)}
          </tbody>
        </table>
      </div>
    </section>
  `;

  if (state.selectedSession && state.selectedSession.found) {
    const drillEl = document.getElementById("chart-turn-drilldown");
    if (drillEl) renderTurnDrilldownChart(drillEl, state.selectedSession.turns);
  }

  const searchInput = document.getElementById("session-search") as HTMLInputElement | null;
  let isComposing = false;
  searchInput?.addEventListener("compositionstart", () => {
    isComposing = true;
  });
  searchInput?.addEventListener("compositionend", () => {
    isComposing = false;
    state.sessionQuery = searchInput.value;
    updateSessionTableOnly(d);
  });
  searchInput?.addEventListener("input", () => {
    if (isComposing) return;
    state.sessionQuery = searchInput.value;
    updateSessionTableOnly(d);
  });

  const sortSel = document.getElementById("session-sort") as HTMLSelectElement | null;
  sortSel?.addEventListener("change", () => {
    state.sessionSort = sortSel.value as typeof state.sessionSort;
    updateSessionTableOnly(d);
  });

  document.getElementById("close-session-detail")?.addEventListener("click", () => {
    sessionReqSeq += 1;
    state.sessionLoading = false;
    state.selectedSession = null;
    render();
  });

  const tbody = document.getElementById("session-list-tbody");
  tbody?.addEventListener("click", (ev) => {
    const tr = (ev.target as HTMLElement | null)?.closest<HTMLTableRowElement>("tr[data-cid]");
    if (tr?.dataset.cid) {
      void loadSessionDetail(tr.dataset.cid);
    }
  });
}

function renderSelectedSessionHtml(): string {
  if (state.sessionLoading) {
    return `<div class="detail-banner">正在加载单会话逐轮明细...</div>`;
  }
  const detail = state.selectedSession;
  if (!detail) return "";
  if (!detail.found || !detail.summary) {
    return `<div class="detail-banner">未找到会话 ${escapeHtml(detail.conversationId)}</div>`;
  }
  const s = detail.summary;
  return `
    <div class="detail-banner">
      <div class="card-head">
        <div>
          <h2 class="card-title">${escapeHtml(detail.title)} <span class="mono" style="color:var(--ink-3)">(${escapeHtml(detail.conversationId.slice(0, 8))})</span></h2>
          <p class="card-sub">
            共 ${s.calls} 轮 · 命中率 ${(s.hitRate * 100).toFixed(2)}% · 未命中 ${formatTokens(s.uncachedInput)} ·
            估算 ${formatUsd(s.estimatedCost)}（缓存省 ${formatUsd(s.cacheSavings)}）· /compact ${s.compacts} 次
          </p>
        </div>
        <button class="btn-ghost" id="close-session-detail">收起</button>
      </div>
      <div class="legend">
        <span class="legend-item"><i class="swatch" style="background:var(--series-1)"></i>缓存命中</span>
        <span class="legend-item"><i class="swatch" style="background:var(--series-2)"></i>总上下文（虚线）</span>
        <span class="legend-item"><i class="swatch" style="background:var(--series-7)"></i>切模型点</span>
        <span class="legend-item"><i class="swatch" style="background:var(--series-3)"></i>压缩点</span>
      </div>
      <div id="chart-turn-drilldown" class="svg-wrap"></div>
    </div>
  `;
}

function renderDiskCache(root: HTMLElement): void {
  if (state.diskLoading) {
    root.innerHTML = `<div class="loading-box">正在扫描本机 Antigravity 磁盘缓存与数据目录...</div>`;
    return;
  }
  const disk = state.diskStats;
  if (!disk) {
    root.innerHTML = `<div class="loading-box">正在准备磁盘统计...</div>`;
    return;
  }

  const pureItems = disk.items.filter((i) => i.category === "pure_cache");
  const dataItems = disk.items.filter((i) => i.category === "persistent_data");

  root.innerHTML = `
    <div class="notice-note">本页为纯只读空间盘点，不执行任何删除操作；清理客户端纯缓存不会影响云端 Prompt Cache 命中率。</div>
    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label"><span>可安全清理纯缓存</span></div>
        <div class="kpi-val">${formatBytes(disk.pureCacheBytes)}</div>
        <div class="kpi-sub">Chromium / 应用 / GPU / Code Cache</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label"><span>持久化数据占用</span></div>
        <div class="kpi-val">${formatBytes(disk.persistentBytes)}</div>
        <div class="kpi-sub">会话库 / Brain / Worktrees / Logs</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label"><span>本机合计占用</span></div>
        <div class="kpi-val">${formatBytes(disk.totalBytes)}</div>
        <div class="kpi-sub"><button class="btn-ghost" id="btn-rescan-disk" style="padding:2px 8px;margin-top:2px">重新盘点</button></div>
      </div>
    </div>

    <section class="card">
      <div class="card-head"><div><h2 class="card-title">1. 客户端纯缓存（可安全清理）</h2></div></div>
      <div class="table-wrap">${renderDiskTable(pureItems)}</div>
    </section>

    <section class="card">
      <div class="card-head"><div><h2 class="card-title">2. 本地持久化数据（删除前需谨慎确认）</h2></div></div>
      <div class="table-wrap">${renderDiskTable(dataItems)}</div>
    </section>
  `;

  document.getElementById("btn-rescan-disk")?.addEventListener("click", () => {
    void loadDiskStats(true);
  });
}

function renderDiskTable(items: DiskStatsData["items"]): string {
  return `<table class="data-table">
    <thead><tr><th>目录</th><th class="num">占用大小</th><th>路径</th><th>说明</th></tr></thead>
    <tbody>${items
      .map(
        (i) => `<tr>
          <td><strong>${escapeHtml(i.name)}</strong></td>
          <td class="num"><strong>${i.exists ? formatBytes(i.sizeBytes) : "不存在"}</strong></td>
          <td class="mono" style="color:var(--ink-3)">${escapeHtml(i.path)}</td>
          <td style="color:var(--ink-2)">${escapeHtml(i.description)}</td>
        </tr>`
      )
      .join("")}</tbody>
  </table>`;
}

function renderPricing(root: HTMLElement, d: DashboardData): void {
  const prices = state.pricingDraft ?? structuredClone(d.pricing.prices);
  state.pricingDraft = prices;

  const entries = Object.entries(prices);
  root.innerHTML = `
    <div class="notice-note">
      Antigravity 本身走配额制，本地库仅记录精确 Token 数。此处单价用于估算「等效 API 费用（USD / 1M tokens）」与缓存节省金额，保存后持久化在本机插件目录。
    </div>
    <section class="card">
      <div class="card-head">
        <div>
          <h2 class="card-title">模型等效 API 单价表（USD / 1M Tokens）</h2>
          <p class="card-sub">配置文件：${escapeHtml(d.pricing.configPath)}</p>
        </div>
        <div style="display:flex;gap:8px">
          <button class="btn-ghost" id="btn-reset-price">恢复默认</button>
          <button class="btn-primary" id="btn-save-price">保存并重算</button>
        </div>
      </div>
      ${state.pricingNotice ? `<div class="notice-note" style="border-left-color:var(--status-good)">${escapeHtml(state.pricingNotice)}</div>` : ""}
      ${state.pricingError ? `<div class="notice-note" style="border-left-color:var(--status-danger)">${escapeHtml(state.pricingError)}</div>` : ""}
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>模型家族 / 匹配键</th>
              <th class="num">未命中输入 ($/1M)</th>
              <th class="num">缓存读取 ($/1M)</th>
              <th class="num">输出 ($/1M)</th>
            </tr>
          </thead>
          <tbody>
            ${entries
              .map(
                ([model, p]) => `<tr>
                  <td><strong>${escapeHtml(model)}</strong></td>
                  <td class="num"><input class="input-num price-input" data-model="${escapeHtml(model)}" data-field="input" type="number" step="0.001" min="0" max="10000" value="${p.input}" /></td>
                  <td class="num"><input class="input-num price-input" data-model="${escapeHtml(model)}" data-field="cacheRead" type="number" step="0.001" min="0" max="10000" value="${p.cacheRead}" /></td>
                  <td class="num"><input class="input-num price-input" data-model="${escapeHtml(model)}" data-field="output" type="number" step="0.001" min="0" max="10000" value="${p.output}" /></td>
                </tr>`
              )
              .join("")}
          </tbody>
        </table>
      </div>
    </section>
  `;

  root.querySelectorAll<HTMLInputElement>(".price-input").forEach((inp) => {
    inp.addEventListener("input", () => {
      const m = inp.dataset.model;
      const f = inp.dataset.field as "input" | "cacheRead" | "output" | undefined;
      if (!m || !f || !state.pricingDraft?.[m]) return;
      if (inp.value.trim() === "") return;
      const num = Number(inp.value);
      if (Number.isFinite(num) && num >= 0 && num <= 10000) {
        state.pricingDraft[m][f] = num;
      }
    });
  });

  document.getElementById("btn-save-price")?.addEventListener("click", () => {
    void savePricing(false);
  });
  document.getElementById("btn-reset-price")?.addEventListener("click", () => {
    void savePricing(true);
  });
}

async function fetchDashboard(): Promise<void> {
  const reqId = ++dashboardReqSeq;
  state.loading = true;
  state.error = "";
  setHeaderMeta();
  try {
    const res = await app.callServerTool({
      name: "get_dashboard_data",
      arguments: {
        range: state.range,
        includeSubagents: state.includeSubagents,
      },
    });
    if (reqId !== dashboardReqSeq) return;
    if (res.structuredContent) {
      state.dashboard = res.structuredContent as unknown as DashboardData;
      state.pricingDraft = null;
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

async function loadSessionDetail(cid: string): Promise<void> {
  const reqId = ++sessionReqSeq;
  state.error = "";
  state.sessionLoading = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "get_conversation_detail",
      arguments: { conversationId: cid },
    });
    if (reqId !== sessionReqSeq) return;
    if (res.structuredContent) {
      state.selectedSession = res.structuredContent as unknown as SessionDetailData;
    }
  } catch (err) {
    if (reqId !== sessionReqSeq) return;
    state.error = err instanceof Error ? err.message : String(err);
  } finally {
    if (reqId === sessionReqSeq) {
      state.sessionLoading = false;
      render();
    }
  }
}

async function loadDiskStats(force = false): Promise<void> {
  if (state.diskStats && !force) return;
  state.error = "";
  state.diskLoading = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "get_disk_cache_stats",
      arguments: {},
    });
    if (res.structuredContent) {
      state.diskStats = res.structuredContent as unknown as DiskStatsData;
    }
  } catch (err) {
    state.error = err instanceof Error ? err.message : String(err);
  } finally {
    state.diskLoading = false;
    render();
  }
}

async function savePricing(resetToDefault: boolean): Promise<void> {
  state.error = "";
  state.pricingNotice = "";
  state.pricingError = "";

  if (!resetToDefault) {
    const inputs = document.querySelectorAll<HTMLInputElement>(".price-input");
    for (const inp of inputs) {
      const raw = inp.value.trim();
      const num = Number(raw);
      if (raw === "" || !Number.isFinite(num) || num < 0 || num > 10000) {
        state.pricingError = "单价需为 0 至 10000 之间的有效数字，请检查空值或越界输入";
        render();
        return;
      }
    }
  }

  try {
    await app.callServerTool({
      name: "save_pricing_config",
      arguments: resetToDefault
        ? { resetToDefault: true }
        : { prices: state.pricingDraft ?? {} },
    });
    state.pricingNotice = resetToDefault ? "已恢复默认单价并重算" : "已保存单价并重算";
    await fetchDashboard();
  } catch (err) {
    state.pricingError = err instanceof Error ? err.message : String(err);
    render();
  }
}

function bindGlobalControls(): void {
  document.querySelectorAll<HTMLButtonElement>(".seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.range as RangeKey | undefined;
      if (!next || next === state.range) return;
      state.range = next;
      document.querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      void fetchDashboard();
    });
  });

  const subToggle = document.getElementById("toggle-subagents") as HTMLInputElement | null;
  subToggle?.addEventListener("change", () => {
    state.includeSubagents = subToggle.checked;
    void fetchDashboard();
  });

  document.getElementById("btn-refresh")?.addEventListener("click", () => {
    void fetchDashboard();
  });

  document.querySelectorAll<HTMLButtonElement>(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.tab as TabKey | undefined;
      if (!tab) return;
      state.tab = tab;
      state.error = "";
      state.pricingNotice = "";
      state.pricingError = "";
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      if (tab === "disk" && !state.diskStats) {
        void loadDiskStats(false);
      } else {
        render();
      }
    });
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
        document.querySelectorAll<HTMLButtonElement>(".seg-btn").forEach((b) => {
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
    if (result?.structuredContent) {
      state.dashboard = result.structuredContent as unknown as DashboardData;
      state.range = state.dashboard.meta.range;
      state.includeSubagents = state.dashboard.meta.includeSubagents;
      state.pricingDraft = null;
      document.querySelectorAll<HTMLButtonElement>(".seg-btn").forEach((b) => {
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

  if (!state.dashboard) {
    await fetchDashboard();
  }
}

void boot();
