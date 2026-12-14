/**
 * Zero-dependency SVG chart & composition bar helpers:
 * - Single Y axis (2 ticks: 0 / max), 2px gap between stacked segments
 * - 1-day range renders a crisp horizontal composition bar instead of a lonely pillar
 * - Single delegated listener on container for hover & tooltip
 */

export function formatTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

let tooltipEl: HTMLElement | null = null;

function getTooltip(): HTMLElement | null {
  if (!tooltipEl) {
    tooltipEl = document.getElementById("tooltip");
  }
  return tooltipEl;
}

export function showTooltip(ev: MouseEvent, html: string): void {
  const el = getTooltip();
  if (!el) return;
  el.innerHTML = html;
  el.hidden = false;
  const pad = 12;
  const x = Math.min(window.innerWidth - 290, ev.clientX + pad);
  const y = Math.min(window.innerHeight - 150, ev.clientY + pad);
  el.style.left = `${Math.max(8, x)}px`;
  el.style.top = `${Math.max(8, y)}px`;
}

export function hideTooltip(): void {
  const el = getTooltip();
  if (el) el.hidden = true;
}

export interface DailyPoint {
  date: string;
  calls: number;
  cacheRead: number;
  uncachedInput: number;
  totalInput: number;
  output: number;
  thinking: number;
  totalTokens: number;
  hitRate: number;
}

export function niceCeil(val: number): number {
  if (!Number.isFinite(val) || val <= 0) return 1;
  const target = val * 1.05;
  const pow = Math.pow(10, Math.floor(Math.log10(target)));
  const norm = target / pow;
  const steps = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
  for (const s of steps) {
    if (s >= norm) return s * pow;
  }
  return 10 * pow;
}

function renderSingleDayComposition(container: HTMLElement, d: DailyPoint): void {
  const total = Math.max(1, d.totalTokens);
  const cachedPct = (d.cacheRead / total) * 100;
  const uncachedPct = (d.uncachedInput / total) * 100;
  const outPct = (d.output / total) * 100;

  container.innerHTML = `
    <div class="single-day-comp">
      <div class="comp-bar" aria-label="Token 构成比例">
        ${cachedPct > 0 ? `<div class="comp-seg cached" style="width:${cachedPct.toFixed(2)}%"></div>` : ""}
        ${uncachedPct > 0 ? `<div class="comp-seg uncached" style="width:${uncachedPct.toFixed(2)}%"></div>` : ""}
        ${outPct > 0 ? `<div class="comp-seg output" style="width:${Math.max(0.6, outPct).toFixed(2)}%"></div>` : ""}
      </div>
      <div class="comp-rows">
        <div class="comp-row">
          <span class="comp-key"><i class="swatch" style="background:var(--bar-cached)"></i>缓存命中</span>
          <span class="comp-val">${formatTokens(d.cacheRead)} <span class="comp-pct">${cachedPct.toFixed(1)}%</span></span>
        </div>
        <div class="comp-row">
          <span class="comp-key"><i class="swatch" style="background:var(--bar-uncached)"></i>新输入</span>
          <span class="comp-val">${formatTokens(d.uncachedInput)} <span class="comp-pct">${uncachedPct.toFixed(1)}%</span></span>
        </div>
        <div class="comp-row">
          <span class="comp-key"><i class="swatch" style="background:var(--good)"></i>输出</span>
          <span class="comp-val">${formatTokens(d.output)} <span class="comp-pct">${outPct.toFixed(1)}%</span></span>
        </div>
      </div>
    </div>
  `;
}

export function renderDailyTokensBarChart(
  container: HTMLElement,
  data: DailyPoint[]
): void {
  if (data.length === 0) {
    container.innerHTML = `<div class="empty-box">暂无调用数据</div>`;
    return;
  }

  if (data.length === 1) {
    renderSingleDayComposition(container, data[0]);
    return;
  }

  const W = 560;
  const H = 200;
  const padL = 54;
  const padR = 14;
  const padT = 14;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const rawMax = Math.max(1, ...data.map((d) => d.cacheRead + d.uncachedInput));
  const yMax = niceCeil(rawMax);
  const ticks = [0, 1];
  const stepX = plotW / data.length;
  const barW = Math.max(6, Math.min(34, stepX - 6));

  const gridSvg = ticks
    .map((t) => {
      const y = padT + plotH * (1 - t);
      const dash = t === 0 ? "" : ` stroke-dasharray="2 3"`;
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--grid-line)" stroke-width="1"${dash}/>
      <text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" class="axis-text">${formatTokens(yMax * t)}</text>`;
    })
    .join("");

  const labelEvery = data.length > 10 ? Math.ceil(data.length / 7) : 1;

  const barsSvg = data
    .map((d, idx) => {
      const colX = padL + stepX * idx;
      const cx = colX + stepX / 2;
      const x = cx - barW / 2;
      let cachedH = (d.cacheRead / yMax) * plotH;
      let uncachedH = (d.uncachedInput / yMax) * plotH;
      const gap = cachedH > 2 && uncachedH > 2 ? 2 : 0;
      const totalH = cachedH + uncachedH;
      if (totalH + gap > plotH && totalH > 0) {
        const scale = (plotH - gap) / totalH;
        cachedH *= scale;
        uncachedH *= scale;
      }

      const yCached = padT + plotH - cachedH;
      const yUncached = yCached - gap - uncachedH;

      const showLbl = idx % labelEvery === 0 || idx === data.length - 1;
      const anchor = idx === data.length - 1 && cx + 18 > W ? "end" : "middle";
      const lblX = anchor === "end" ? W - 4 : cx;
      const xLabel = showLbl
        ? `<text x="${lblX.toFixed(1)}" y="${H - 6}" text-anchor="${anchor}" class="axis-text">${escapeHtml(d.date.slice(5))}</text>`
        : "";

      return `
        <g class="bar-hit" data-idx="${idx}" style="cursor:pointer">
          <rect class="col-hover" x="${(colX + 1).toFixed(1)}" y="${padT}" width="${Math.max(2, stepX - 2).toFixed(1)}" height="${plotH}" rx="4" fill="var(--col-hover)" opacity="0"/>
          ${cachedH > 0 ? `<rect x="${x.toFixed(1)}" y="${yCached.toFixed(1)}" width="${barW.toFixed(1)}" height="${cachedH.toFixed(1)}" rx="${uncachedH > 0 ? 1 : 4}" fill="var(--bar-cached)"/>` : ""}
          ${uncachedH > 0 ? `<rect x="${x.toFixed(1)}" y="${yUncached.toFixed(1)}" width="${barW.toFixed(1)}" height="${uncachedH.toFixed(1)}" rx="3" fill="var(--bar-uncached)"/>` : ""}
          ${xLabel}
        </g>`;
    })
    .join("");

  container.innerHTML = `<svg viewBox="0 0 ${W} ${H}" class="chart-svg">${gridSvg}${barsSvg}</svg>`;

  const svg = container.querySelector<SVGSVGElement>("svg.chart-svg");
  if (!svg) return;

  let activeHover: SVGRectElement | null = null;
  svg.addEventListener("mousemove", (ev) => {
    const target = ev.target as Element | null;
    const hit = target?.closest<SVGGElement>(".bar-hit");
    if (!hit) {
      if (activeHover) {
        activeHover.setAttribute("opacity", "0");
        activeHover = null;
      }
      hideTooltip();
      return;
    }
    const hoverRect = hit.querySelector<SVGRectElement>(".col-hover");
    if (hoverRect && hoverRect !== activeHover) {
      if (activeHover) activeHover.setAttribute("opacity", "0");
      hoverRect.setAttribute("opacity", "1");
      activeHover = hoverRect;
    }
    const idx = Number(hit.dataset.idx);
    const d = data[idx];
    if (!d) return;
    const thinkingPart = d.thinking > 0 ? `（含思考 ${formatTokens(d.thinking)}）` : "";
    showTooltip(
      ev,
      `<div class="tt-title">${escapeHtml(d.date)}</div>
       <div class="tt-row"><span>总消耗</span><strong>${formatTokens(d.totalTokens)}</strong></div>
       <div class="tt-row"><span>缓存命中</span><strong>${formatTokens(d.cacheRead)} (${(d.hitRate * 100).toFixed(1)}%)</strong></div>
       <div class="tt-row"><span>新输入</span><strong>${formatTokens(d.uncachedInput)}</strong></div>
       <div class="tt-row"><span>输出${thinkingPart}</span><strong>${formatTokens(d.output)}</strong></div>
       <div class="tt-row"><span>调用次数</span><strong>${d.calls.toLocaleString()} 次</strong></div>`
    );
  });

  svg.addEventListener("mouseleave", () => {
    if (activeHover) {
      activeHover.setAttribute("opacity", "0");
      activeHover = null;
    }
    hideTooltip();
  });
}
