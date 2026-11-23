/**
 * Zero-dependency SVG chart helpers following dataviz standards:
 * - Single Y axis only (no dual-axis charts)
 * - 4px rounded top corners on bars, 2px gap between stacked/adjacent fills
 * - 2px stroke lines, >= 8px interactive hit targets
 * - Recessive grid lines & text tokens only for labels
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

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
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
  const y = Math.min(window.innerHeight - 130, ev.clientY + pad);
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

export function renderDailyTokensBarChart(
  container: HTMLElement,
  data: DailyPoint[]
): void {
  if (data.length === 0) {
    container.innerHTML = `<div class="empty-box">该时间范围内暂无调用数据</div>`;
    return;
  }

  const W = 520;
  const H = 205;
  const padL = 44;
  const padR = 12;
  const padT = 14;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const maxVal = Math.max(1, ...data.map((d) => d.totalInput));
  const ticks = [0, 0.5, 1];
  const stepX = plotW / data.length;
  const barW = Math.max(6, Math.min(34, stepX - 4));

  const gridSvg = ticks
    .map((t) => {
      const y = padT + plotH * (1 - t);
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--grid-line)" stroke-width="1"/>
      <text x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" class="axis-text">${formatTokens(maxVal * t)}</text>`;
    })
    .join("");

  const labelEvery = data.length > 10 ? Math.ceil(data.length / 7) : 1;

  const barsSvg = data
    .map((d, idx) => {
      const cx = padL + stepX * idx + stepX / 2;
      const x = cx - barW / 2;
      const cachedH = (d.cacheRead / maxVal) * plotH;
      const uncachedH = (d.uncachedInput / maxVal) * plotH;
      const gap = cachedH > 2 && uncachedH > 2 ? 2 : 0;

      const yCached = padT + plotH - cachedH;
      const yUncached = Math.max(padT, yCached - gap - uncachedH);
      const topH = Math.max(0, yCached - gap - yUncached);

      const xLabel =
        idx % labelEvery === 0 || idx === data.length - 1
          ? `<text x="${cx.toFixed(1)}" y="${H - 7}" text-anchor="middle" class="axis-text">${escapeHtml(d.date.slice(5))}</text>`
          : "";

      return `
        <g class="bar-hit" data-idx="${idx}" style="cursor:pointer">
          <rect x="${(cx - stepX / 2).toFixed(1)}" y="${padT}" width="${stepX.toFixed(1)}" height="${plotH}" fill="transparent"/>
          ${cachedH > 0 ? `<rect x="${x.toFixed(1)}" y="${yCached.toFixed(1)}" width="${barW.toFixed(1)}" height="${cachedH.toFixed(1)}" rx="${uncachedH > 0 ? 0 : 4}" fill="var(--series-1)"/>` : ""}
          ${topH > 0 ? `<rect x="${x.toFixed(1)}" y="${yUncached.toFixed(1)}" width="${barW.toFixed(1)}" height="${topH.toFixed(1)}" rx="3" fill="var(--series-2)"/>` : ""}
          ${xLabel}
        </g>`;
    })
    .join("");

  container.innerHTML = `<svg viewBox="0 0 ${W} ${H}" class="chart-svg">${gridSvg}${barsSvg}</svg>`;

  container.querySelectorAll<SVGGElement>(".bar-hit").forEach((g) => {
    g.addEventListener("mousemove", (ev) => {
      const idx = Number(g.dataset.idx);
      const d = data[idx];
      if (!d) return;
      showTooltip(
        ev,
        `<div class="tt-title">${escapeHtml(d.date)}</div>
         <div class="tt-row"><span>缓存命中</span><strong>${formatTokens(d.cacheRead)} (${(d.hitRate * 100).toFixed(1)}%)</strong></div>
         <div class="tt-row"><span>未命中输入</span><strong>${formatTokens(d.uncachedInput)}</strong></div>
         <div class="tt-row"><span>调用 / 估算费用</span><strong>${d.calls} 次 · ${formatUsd(d.cost)}</strong></div>`
      );
    });
    g.addEventListener("mouseleave", hideTooltip);
  });
}

export function renderSingleLineChart(
  container: HTMLElement,
  points: Array<{ label: string; value: number; sub?: string }>,
  options: { colorVar: string; yMax?: number; formatY?: (v: number) => string }
): void {
  if (points.length === 0) {
    container.innerHTML = `<div class="empty-box">暂无趋势数据</div>`;
    return;
  }

  const W = 520;
  const H = 205;
  const padL = 44;
  const padR = 14;
  const padT = 16;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const yMax = options.yMax ?? Math.max(1, ...points.map((p) => p.value));
  const fmtY = options.formatY ?? ((v: number) => `${Math.round(v * 100)}%`);
  const ticks = [0, 0.5, 1];

  const gridSvg = ticks
    .map((t) => {
      const y = padT + plotH * (1 - t);
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--grid-line)" stroke-width="1"/>
      <text x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" class="axis-text">${fmtY(yMax * t)}</text>`;
    })
    .join("");

  const coords = points.map((p, i) => {
    const x =
      points.length === 1
        ? padL + plotW / 2
        : padL + (plotW * i) / (points.length - 1);
    const y = padT + plotH * (1 - Math.min(1, Math.max(0, p.value / yMax)));
    return { x, y, ...p };
  });

  const pathD = coords
    .map((c, i) => `${i === 0 ? "M" : "L"}${c.x.toFixed(1)},${c.y.toFixed(1)}`)
    .join(" ");

  const labelEvery = coords.length > 10 ? Math.ceil(coords.length / 7) : 1;
  const dotsSvg = coords
    .map((c, i) => {
      const xLbl =
        i % labelEvery === 0 || i === coords.length - 1
          ? `<text x="${c.x.toFixed(1)}" y="${H - 7}" text-anchor="middle" class="axis-text">${escapeHtml(c.label)}</text>`
          : "";
      return `
        <g class="line-hit" data-idx="${i}" style="cursor:pointer">
          <circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="11" fill="transparent"/>
          <circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="4" fill="${options.colorVar}" stroke="var(--bg-card)" stroke-width="2"/>
          ${xLbl}
        </g>`;
    })
    .join("");

  container.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" class="chart-svg">
      ${gridSvg}
      <line class="crosshair-line" x1="0" y1="${padT}" x2="0" y2="${padT + plotH}" stroke="var(--border)" stroke-dasharray="3 3" visibility="hidden"/>
      ${coords.length > 1 ? `<path d="${pathD}" fill="none" stroke="${options.colorVar}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>` : ""}
      ${dotsSvg}
    </svg>`;

  const ch = container.querySelector<SVGLineElement>(".crosshair-line");
  container.querySelectorAll<SVGGElement>(".line-hit").forEach((g) => {
    g.addEventListener("mousemove", (ev) => {
      const idx = Number(g.dataset.idx);
      const c = coords[idx];
      if (!c) return;
      if (ch) {
        ch.setAttribute("x1", c.x.toFixed(1));
        ch.setAttribute("x2", c.x.toFixed(1));
        ch.setAttribute("visibility", "visible");
      }
      showTooltip(
        ev,
        `<div class="tt-title">${escapeHtml(c.label)}</div>
         <div class="tt-row"><span>数值</span><strong>${fmtY(c.value)}</strong></div>
         ${c.sub ? `<div class="tt-row"><span>明细</span><strong>${escapeHtml(c.sub)}</strong></div>` : ""}`
      );
    });
    g.addEventListener("mouseleave", () => {
      if (ch) ch.setAttribute("visibility", "hidden");
      hideTooltip();
    });
  });
}

export function renderHorizontalBars(
  container: HTMLElement,
  rows: Array<{ label: string; value: number; share: number; color: string; sub: string }>
): void {
  if (rows.length === 0) {
    container.innerHTML = `<div class="empty-box">暂无未命中记录</div>`;
    return;
  }

  const W = 520;
  const rowH = 28;
  const padL = 132;
  const padR = 72;
  const padT = 8;
  const H = padT + rows.length * rowH + 8;
  const barAreaW = W - padL - padR;
  const maxVal = Math.max(1, ...rows.map((r) => r.value));

  const svgRows = rows
    .map((r, i) => {
      const y = padT + i * rowH;
      const bw = Math.max(3, (r.value / maxVal) * barAreaW);
      return `
        <g class="hbar-hit" data-idx="${i}" style="cursor:pointer">
          <rect x="0" y="${y}" width="${W}" height="${rowH}" fill="transparent"/>
          <text x="${padL - 8}" y="${y + 17}" text-anchor="end" class="axis-text" style="fill:var(--ink-2)">${escapeHtml(r.label)}</text>
          <rect x="${padL}" y="${y + 6}" width="${bw.toFixed(1)}" height="14" rx="4" fill="${r.color}"/>
          <text x="${(padL + bw + 6).toFixed(1)}" y="${y + 17}" class="direct-label">${formatTokens(r.value)} (${(r.share * 100).toFixed(1)}%)</text>
        </g>`;
    })
    .join("");

  container.innerHTML = `<svg viewBox="0 0 ${W} ${H}" class="chart-svg">${svgRows}</svg>`;

  container.querySelectorAll<SVGGElement>(".hbar-hit").forEach((g) => {
    g.addEventListener("mousemove", (ev) => {
      const idx = Number(g.dataset.idx);
      const r = rows[idx];
      if (!r) return;
      showTooltip(
        ev,
        `<div class="tt-title">${escapeHtml(r.label)}</div>
         <div class="tt-row"><span>未命中 Token</span><strong>${formatTokens(r.value)} (${(r.share * 100).toFixed(1)}%)</strong></div>
         <div class="tt-row"><span>详情</span><strong>${escapeHtml(r.sub)}</strong></div>`
      );
    });
    g.addEventListener("mouseleave", hideTooltip);
  });
}

export function renderTurnDrilldownChart(
  container: HTMLElement,
  turns: Array<{
    gidx: number;
    model: string;
    totalIn: number;
    cached: number;
    uncached: number;
    hitRate: number;
    switched: boolean;
    reason: string;
  }>
): void {
  if (turns.length === 0) {
    container.innerHTML = `<div class="empty-box">该会话暂无调用轮次</div>`;
    return;
  }

  const W = 680;
  const H = 200;
  const padL = 48;
  const padR = 14;
  const padT = 16;
  const padB = 24;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const maxIn = Math.max(1, ...turns.map((t) => t.totalIn));
  const ticks = [0, 0.5, 1];
  const gridSvg = ticks
    .map((t) => {
      const y = padT + plotH * (1 - t);
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--grid-line)" stroke-width="1"/>
      <text x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" class="axis-text">${formatTokens(maxIn * t)}</text>`;
    })
    .join("");

  const pts = turns.map((t, i) => {
    const x =
      turns.length === 1
        ? padL + plotW / 2
        : padL + (plotW * i) / (turns.length - 1);
    const yTot = padT + plotH * (1 - t.totalIn / maxIn);
    const yCac = padT + plotH * (1 - t.cached / maxIn);
    return { x, yTot, yCac, ...t };
  });

  const totD = pts
    .map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.yTot.toFixed(1)}`)
    .join(" ");
  const cacD = pts
    .map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.yCac.toFixed(1)}`)
    .join(" ");

  const stepW = Math.max(4, plotW / Math.max(1, pts.length));
  const markersSvg = pts
    .map((p, i) => {
      const marker =
        p.switched || p.reason === "compaction" || p.cached === 0
          ? `<circle cx="${p.x.toFixed(1)}" cy="${p.yCac.toFixed(1)}" r="3.5" fill="${
              p.switched ? "var(--series-7)" : p.reason === "compaction" ? "var(--series-3)" : "var(--series-8)"
            }" stroke="var(--bg-card)" stroke-width="1.5"/>`
          : "";
      return `<g class="turn-hit" data-idx="${i}" style="cursor:pointer">
        <rect x="${(p.x - stepW / 2).toFixed(1)}" y="${padT}" width="${stepW.toFixed(1)}" height="${plotH}" fill="transparent"/>
        ${marker}
      </g>`;
    })
    .join("");

  container.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" class="chart-svg">
      ${gridSvg}
      <path d="${totD}" fill="none" stroke="var(--series-2)" stroke-width="1.8" stroke-dasharray="4 3"/>
      <path d="${cacD}" fill="none" stroke="var(--series-1)" stroke-width="2.2"/>
      ${markersSvg}
      <text x="${padL}" y="${H - 6}" class="axis-text">第 1 轮</text>
      <text x="${W - padR}" y="${H - 6}" text-anchor="end" class="axis-text">第 ${turns.length} 轮</text>
    </svg>`;

  container.querySelectorAll<SVGGElement>(".turn-hit").forEach((g) => {
    g.addEventListener("mousemove", (ev) => {
      const idx = Number(g.dataset.idx);
      const p = pts[idx];
      if (!p) return;
      showTooltip(
        ev,
        `<div class="tt-title">第 ${idx + 1} 轮 (gen #${p.gidx})</div>
         <div class="tt-row"><span>模型</span><strong>${escapeHtml(p.model)}</strong></div>
         <div class="tt-row"><span>总输入 / 命中</span><strong>${formatTokens(p.totalIn)} / ${formatTokens(p.cached)} (${(p.hitRate * 100).toFixed(1)}%)</strong></div>
         <div class="tt-row"><span>未命中</span><strong>${formatTokens(p.uncached)}</strong></div>
         <div class="tt-row"><span>状态</span><strong>${escapeHtml(p.reason)}${p.switched ? " · 切模型" : ""}</strong></div>`
      );
    });
    g.addEventListener("mouseleave", hideTooltip);
  });
}
