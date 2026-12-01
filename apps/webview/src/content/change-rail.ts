/**
 * 改动轨（PRD-003 §17.4 / ARC-005 §7.5 / ARC-002 §12.4，0.14.0）。
 *
 * 正文的滚动条是宿主参与决定的原生控件 —— 唯一滚动容器是 window（钉在
 * `app/use-reading-progress` 头注），我们既不能保证它在、也不能给它上色。于是这一层
 * 沿着正文右沿**自绘**一条轨道，把「文档的哪几段改过」投影上去，读起来与原生
 * thumb 同一套坐标系：位置 = 距文档顶 / 文档总高。
 *
 * 三条口径，缺一条这条轨就只是好看：
 *
 * 1. **改动块的位置读 DOM，不重算判定**。tick 的来源是 `change-marks.ts` 已经写好
 *    的 `data-readora-change`（ARC-002 §12.4）。拿 `changes.blocks` 的行区间在这里再
 *    判一遍就会出现第二套「哪一块有改动」的答案，轨与正文一旦对不上，比没有轨更糟。
 * 2. **只有 `removed` 例外**：被删的行在正文里没有落点，轨是它唯一的位置表达，
 *    所以本层确实要读 `changes.removed` —— 但只读它的 `afterLine` 找**锚点块**，
 *    锚到块就仍然是「位置由 DOM 说话」。
 * 3. **测不到就不画**。文档高度为 0（还没布局）、轨道高度为 0（栏被收起）、块没有
 *    源行属性（合成节点）—— 任一成立都宁可少一段，不猜、就近取整更不行。
 *
 * 坐标一律是**文档像素**（`rect.top + scrollY`）而不是视口像素：轨道 `fixed` 在
 * 视口右沿，滚动时 tick 绝不该跟着跑。
 */
import type { ChangeKind, DocumentChanges } from "@readora/contracts";
import { SOURCE_RANGE_ATTRIBUTE } from "@readora/markdown-core";
import { CHANGE_ATTRIBUTE } from "./change-marks";
import { parseRangeKey } from "./edit/source-text";

/** 轨上的一段属于哪一类：正文里的两种标记，加上只在轨上出现的「被删掉」。 */
export type RailKind = ChangeKind | "removed";

/** 轨道上的一段最小可见高度（px）：单行改动按比例会算出零点几像素，画不出来等于没标。 */
export const RAIL_MIN_TICK_PX = 3;
/** 两段间隙小于这个值就并成一段：长文档里相邻块挨着，不并就会糊成一条实线。 */
export const RAIL_MERGE_GAP_PX = 2;

/** 合并时谁代表这一段：位置信息越难得到的越优先。 */
const KIND_PRIORITY: Record<RailKind, number> = { removed: 0, modified: 1, added: 2 };

/** 正文里的一处改动，坐标在未投影的文档像素空间。 */
export interface RailTick {
  top: number;
  height: number;
  kind: RailKind;
  /** 给人读的行号，**1 基**（基序换算只发生在本文件 `collectRailTicks` 里）。 */
  line: number;
  /** 点击跳转的目标元素：轨与正文因此永远落在同一块上。 */
  element: Element;
}

/** 投影到轨道之后的一段，坐标是轨道像素。 */
export interface RailSegment {
  top: number;
  height: number;
  kind: RailKind;
  line: number;
  element: Element;
}

export interface RailMeasure {
  top: number;
  height: number;
}

export interface RailCollectOptions {
  /** 文档总高（px）。`<= 0` 表示还没布局，此时一律返回空。 */
  docHeight: number;
  win?: Window;
  /** 注入点：jsdom 量不到布局，单测与组件测试在这里给假的 rect。 */
  measure?: ((element: Element) => RailMeasure) | undefined;
}

/** 滚动容器（window 滚动的唯一权威口径，同 `use-reading-progress` 与 `use-active-heading`）。 */
export function documentScrollHeight(doc: Document = document): number {
  const scroller = doc.scrollingElement ?? doc.documentElement;
  return scroller?.scrollHeight ?? 0;
}

/** 顶层块连同它的源行范围与实测几何：`removed` 找锚点要同时用得上这两样。 */
interface BlockBox {
  element: Element;
  startLine: number;
  endLine: number;
  top: number;
  height: number;
}

/**
 * 一次遍历同时交出「正文里已标出的块」与「带行范围的块」两份。
 *
 * 标记属性由 `applyChangeMarks` 写在本层正在遍历的同一批 `root.children` 上（ARC-002
 * §12.4），所以这里只认顶层块，绝不 `querySelectorAll` 往下钻 —— 一旦往下钻就会把
 * 块内节点也当成一段，轨上就会出现正文里没有的位置。
 */
function blockBoxes(
  root: Element,
  measure: (element: Element) => RailMeasure
): { marked: RailTick[]; blocks: BlockBox[] } {
  const marked: RailTick[] = [];
  const blocks: BlockBox[] = [];
  for (const child of Array.from(root.children)) {
    const range = parseRangeKey(child.getAttribute(SOURCE_RANGE_ATTRIBUTE) ?? "");
    const box = measure(child);
    if (range) {
      blocks.push({
        element: child,
        startLine: range.startLine,
        endLine: range.endLine,
        top: box.top,
        height: box.height
      });
    }
    const kind = child.getAttribute(CHANGE_ATTRIBUTE);
    if (kind === "added" || kind === "modified") {
      marked.push({
        top: box.top,
        height: box.height,
        kind,
        // 没有源行属性的块进不了这个分支（`applyChangeMarks` 只标带范围的块），
        // 兜 0 只为让类型闭合，不代表「第 1 行真的改过」。
        line: (range?.startLine ?? 0) + 1,
        element: child
      });
    }
  }
  return { marked, blocks };
}

/**
 * 这一串被删掉的行现在挨着谁。
 *
 * `afterLine` 的语义是「原本紧跟在哪一行之后」（ARC-004 §9.5），于是三种落点：
 * 还在正文里的那一块 → 画在它的**尾部**；那一块已被删掉 → 画在它的后继块的**头部**；
 * 一个块都对不上（空文档）→ 不画。`afterLine = -1`（删在文件最前）天然落在第二种，
 * 后继就是第一个块，因此不需要特例。
 */
function removedAnchor(
  blocks: readonly BlockBox[],
  afterLine: number
): { element: Element; top: number } | null {
  const covering = blocks.find(
    (block) => afterLine >= block.startLine && afterLine <= block.endLine
  );
  if (covering) {
    return { element: covering.element, top: covering.top + covering.height };
  }
  const next = blocks.find((block) => block.startLine > afterLine);
  if (next) {
    return { element: next.element, top: next.top };
  }
  const last = blocks.at(-1);
  return last ? { element: last.element, top: last.top + last.height } : null;
}

/**
 * 从正文 DOM 收出轨上的原始段（文档像素）。
 *
 * 高度为 0 是合法的：`removed` 在正文里没有高度，它的位置由最小可见高度兜住
 * （见 `projectRailTicks`）。
 */
export function collectRailTicks(
  root: Element,
  changes: DocumentChanges | null | undefined,
  options: RailCollectOptions
): RailTick[] {
  if (!(options.docHeight > 0)) {
    return [];
  }
  const win = options.win ?? window;
  const measure =
    options.measure ??
    ((element: Element): RailMeasure => {
      const rect = element.getBoundingClientRect();
      return { top: rect.top + win.scrollY, height: rect.height };
    });
  const { marked, blocks } = blockBoxes(root, measure);
  const ticks = [...marked];
  for (const run of changes?.removed ?? []) {
    const anchor = removedAnchor(blocks, run.afterLine);
    if (!anchor) {
      continue;
    }
    ticks.push({
      top: anchor.top,
      height: 0,
      kind: "removed",
      // 与摘要条同一基序换算：`afterLine` 是 0 基，「原本紧跟第 N 行之后」给人读要 +1。
      line: run.afterLine + 1,
      element: anchor.element
    });
  }
  return ticks;
}

/** 把文档像素的一段线性映射到轨道像素，并钳在轨道内。 */
function scale(value: number, docHeight: number, trackHeight: number): number {
  const ratio = value / docHeight;
  if (!Number.isFinite(ratio) || ratio <= 0) {
    return 0;
  }
  return Math.min(ratio * trackHeight, trackHeight);
}

/**
 * 投影 + 合并：文档空间的原始段换成轨道空间可读的几段。
 *
 * 合并只做「相邻且间隙不足」这一件事，不按数量截断 —— 段数由轨道像素高度自然封顶
 * （每段至少 `RAIL_MIN_TICK_PX` 高、段间至少留 `RAIL_MERGE_GAP_PX`），再造一个
 * 上限就多出一个「轨上少画了几段」的谎。
 */
export function projectRailTicks(
  ticks: readonly RailTick[],
  docHeight: number,
  trackHeight: number
): RailSegment[] {
  if (!(docHeight > 0) || !(trackHeight > 0) || ticks.length === 0) {
    return [];
  }
  const scaled = ticks
    .map((tick) => {
      const natural = scale(tick.height, docHeight, trackHeight);
      const height = Math.max(natural, RAIL_MIN_TICK_PX);
      // 先给够最小高度再把上沿拉回来：改在文档最末的那一块按比例会算出
      // `top ≈ trackHeight`，不拉这一段就会被挤出轨道，等于最下面的改动永远不标。
      const top = Math.min(
        scale(tick.top, docHeight, trackHeight),
        Math.max(0, trackHeight - height)
      );
      return {
        top,
        height: Math.min(height, trackHeight - top),
        kind: tick.kind,
        line: tick.line,
        element: tick.element
      };
    })
    .sort((a, b) => a.top - b.top || a.line - b.line);

  const merged: RailSegment[] = [];
  for (const segment of scaled) {
    const last = merged.at(-1);
    if (!last || segment.top > last.top + last.height + RAIL_MERGE_GAP_PX) {
      merged.push({ ...segment });
      continue;
    }
    // 并段时保留**靠前**那一段的行号与跳转目标：读者点的是这一片的上边界，
    // 落在下面那一块会把「改动从哪儿开始」读成「改动到哪儿结束」。
    last.height = Math.max(last.height, segment.top + segment.height - last.top);
    if (KIND_PRIORITY[segment.kind] < KIND_PRIORITY[last.kind]) {
      last.kind = segment.kind;
    }
  }
  return merged;
}

/**
 * 一段的文案（`title` 与 `aria-label` 同源，不给两处各写一遍的机会）。
 *
 * 三种说法刻意不同：正文里的是「这附近有改动」，被删掉的是「这里少了内容」——
 * 后者在屏上没有对应块，把它写成前者的语气会让人去正文里找那一行。
 */
export function railSegmentLabel(segment: RailSegment): string {
  if (segment.kind === "removed") {
    return segment.line > 0
      ? `Removed content after line ${segment.line}`
      : "Removed content before the first line";
  }
  const what = segment.kind === "added" ? "added lines" : "changed lines";
  return `Go to ${what} near line ${segment.line}`;
}

/** 轨上的段是否等价：只在真的不等时才 setState（重算风暴不该换成渲染风暴）。 */
export function railSegmentsEqual(
  a: readonly RailSegment[],
  b: readonly RailSegment[]
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  return a.every((segment, index) => {
    const other = b[index];
    return (
      other !== undefined &&
      other.top === segment.top &&
      other.height === segment.height &&
      other.kind === segment.kind &&
      other.line === segment.line &&
      other.element === segment.element
    );
  });
}
