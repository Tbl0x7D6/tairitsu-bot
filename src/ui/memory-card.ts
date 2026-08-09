import type { TakumiService } from "@fraqjs/plugin-takumi";
import type { MemoryItem } from "../memory/types.js";

const CARD_WIDTH = 1000;
const MAX_PAGE_HEIGHT = 2600;
const PAGE_BASE_HEIGHT = 120;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function estimatedRowHeight(content: string): number {
  const lines = content.split(/\r?\n/).reduce((total, part) => {
    let widthUnits = 0;
    for (const character of part) {
      widthUnits += character.codePointAt(0)! > 0xff ? 1 : 0.55;
    }
    return total + Math.max(1, Math.ceil(widthUnits / 27));
  }, 0);
  return 38 + lines * 40;
}

function paginate(items: readonly MemoryItem[]): MemoryItem[][] {
  if (items.length === 0) return [[]];
  const pages: MemoryItem[][] = [];
  let page: MemoryItem[] = [];
  let height = PAGE_BASE_HEIGHT;
  for (const item of items) {
    const rowHeight = estimatedRowHeight(item.content);
    if (page.length > 0 && height + rowHeight > MAX_PAGE_HEIGHT) {
      pages.push(page);
      page = [];
      height = PAGE_BASE_HEIGHT;
    }
    page.push(item);
    height += rowHeight;
  }
  if (page.length > 0) pages.push(page);
  return pages;
}

function renderPageHtml(o: {
  title: string;
  subtitle: string;
  items: readonly MemoryItem[];
  page: number;
  pages: number;
}): string {
  const rows = o.items
    .map(
      (item, index) => `
        <div style="display:flex; gap:18px; padding:20px 4px; ${index === o.items.length - 1 ? "" : "border-bottom:1px solid #e5e7eb;"}">
          <div style="display:flex; width:104px; flex-shrink:0; align-items:flex-start; color:#6658a6; font-family:'Roboto Mono', Inter, 'Noto Sans SC'; font-size:22px; font-weight:650; line-height:1.45;">
            <span>#${item.id}</span>
          </div>
          <div style="display:flex; flex:1; color:#202124; font-size:27px; line-height:1.45; white-space:pre-wrap; overflow-wrap:anywhere;">${escapeHtml(item.content)}</div>
        </div>`,
    )
    .join("");
  const empty = `
    <div style="display:flex; padding:34px 4px 28px; color:#8a8d94; font-size:25px; border-top:1px solid #e5e7eb;">
      还没有记忆
    </div>`;
  const pageLabel =
    o.pages > 1
      ? `<span style="color:#8a8d94; font-size:20px;">${o.page} / ${o.pages}</span>`
      : "";
  return `
    <div style="display:flex; width:100%; flex-direction:column; padding:32px 38px 44px; background:#fafafa; font-family:Inter, 'Noto Sans SC';">
      <div style="display:flex; align-items:center; justify-content:space-between; padding-bottom:22px;">
        <div style="display:flex; align-items:baseline; gap:16px;">
          <div style="display:flex; color:#29243f; font-size:34px; font-weight:750;">${escapeHtml(o.title)}</div>
          <div style="display:flex; color:#8a8d94; font-size:21px;">${escapeHtml(o.subtitle)}</div>
        </div>
        ${pageLabel}
      </div>
      <div style="display:flex; flex-direction:column; border-top:1px solid #dfe1e5; border-bottom:1px solid #dfe1e5;">${rows || empty}</div>
      <div style="display:flex; height:8px;"></div>
    </div>`.trim();
}

export async function renderMemoryCards(o: {
  takumi: TakumiService;
  title: string;
  subtitle: string;
  items: readonly MemoryItem[];
}): Promise<Buffer[]> {
  const pages = paginate(o.items);
  return Promise.all(
    pages.map((items, index) => {
      const html = renderPageHtml({
        title: o.title,
        subtitle: o.subtitle,
        items,
        page: index + 1,
        pages: pages.length,
      });
      return o.takumi.renderHtml(html, {
        width: CARD_WIDTH,
        devicePixelRatio: 1,
      });
    }),
  );
}

export function formatMemoryText(
  title: string,
  items: readonly MemoryItem[],
): string {
  if (items.length === 0) return `${title}\n还没有记忆。`;
  return [title, ...items.map((item) => `#${item.id} ${item.content}`)].join(
    "\n",
  );
}
