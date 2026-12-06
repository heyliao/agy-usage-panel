/**
 * Zero-dependency SVG chart helpers following dataviz standards:
 * - Single Y axis only (no dual-axis charts)
 * - Rounded top corners on stacked bars, 2px gap between segments
 * - Dashed recessive grid lines & hover column highlight
 */

export function formatTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export function formatUsd(n: number): string {
  if (n >= 100) return `$${n.toFixed(1)}`;
  if (n >= 1) return `$${n.toFixed(2)}`;
  return `$${n.toFixed(3)}`;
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
  const y = Math.min(window.innerHeight - 135, ev.clientY + pad);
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
  hitRate: number;
  output: number;
  cost: number;
  savings: number;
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

export function renderDailyTokensBarChart(
  container: HTMLElement,
  data: DailyPoint[]
): void {
  if (data.length === 0) {
    container.innerHTML = `<div class="empty-box">该时间范围内暂无调用数据</div>`;
    return;
  }

  const W = 560;
  const H = 220;
  const padL = 56;
  const padR = 16;
  const padT = 16;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const rawMax = Math.max(1, ...data.map((d) => d.cacheRead + d.uncachedInput));
  const yMax = niceCeil(rawMax);
  const ticks = [0, 0.5, 1];
  const stepX = plotW / data.length;
  const barW = Math.max(6, Math.min(34, stepX - 6));

  const gridSvg = ticks
    .map((t) => {
      const y = padT + plotH * (1 - t);
      const dash = t === 0 ? "" : ` stroke-dasharray="2 3"`;
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--grid-line)" stroke-width="1"${dash}/>
      <text x="${padL - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" class="axis-text">${formatTokens(yMax * t)}</text>`;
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
        ? `<text x="${lblX.toFixed(1)}" y="${H - 7}" text-anchor="${anchor}" class="axis-text">${escapeHtml(d.date.slice(5))}</text>`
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

  container.querySelectorAll<SVGGElement>(".bar-hit").forEach((g) => {
    const hoverRect = g.querySelector<SVGRectElement>(".col-hover");
    g.addEventListener("mouseenter", () => {
      if (hoverRect) hoverRect.setAttribute("opacity", "1");
    });
    g.addEventListener("mousemove", (ev) => {
      const idx = Number(g.dataset.idx);
      const d = data[idx];
      if (!d) return;
      showTooltip(
        ev,
        `<div class="tt-title">${escapeHtml(d.date)}</div>
         <div class="tt-row"><span>总输入 Token</span><strong>${formatTokens(d.totalInput)}</strong></div>
         <div class="tt-row"><span>缓存命中</span><strong>${formatTokens(d.cacheRead)} (${(d.hitRate * 100).toFixed(1)}%)</strong></div>
         <div class="tt-row"><span>未命中输入</span><strong>${formatTokens(d.uncachedInput)}</strong></div>
         <div class="tt-row"><span>输出 Token（含思考）</span><strong>${formatTokens(d.output)}</strong></div>
         <div class="tt-row"><span>调用与估算花费</span><strong>${d.calls} 次 / ${formatUsd(d.cost)}</strong></div>`
      );
    });
    g.addEventListener("mouseleave", () => {
      if (hoverRect) hoverRect.setAttribute("opacity", "0");
      hideTooltip();
    });
  });
}
