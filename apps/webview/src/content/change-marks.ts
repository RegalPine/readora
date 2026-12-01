/**
 * 修订版改动标记层（ARC-002 §12.4 / ARC-004 §9.5，0.14.0）。
 *
 * 输入是 Host 算好交下来的 `changes`（`ref` 那一版相对基线改了哪些**行**），输出是
 * DOM 上的一个属性：`data-readora-change="added | modified"`。画成什么样归 CSS，
 * 本层只回答「哪一块有改动」这一件事，不认识颜色也不认识 diff 算法。
 *
 * 三条边界，逐条都是渲染视图的物理限制而不是风格选择：
 *
 * 1. **只有顶层区块有落点**。`data-readora-source-range` 只标 `document.children`
 *    那一层（ARC-009 §4.1 / ADR-009-04），所以标记粒度就是块级 —— 一个段落里改了
 *    一个字与整段重写，在正文上长得一样。唯一能到行级的是代码块：它内部的行号是
 *    编辑器自己给的（见 `codeLineMarks`），不依赖源行属性。
 * 2. **被删掉的行在 DOM 里不存在**。新版正文没有那一行，就没有任何节点可以挂标记，
 *    所以 `removed` 不走这条路，它进改动摘要条的清单（`app/ChangeSummary.tsx`）；
 *    改动轨要画它时只能拿 `afterLine` 去找一个**锚点块**（`content/change-rail.ts`），
 *    那一段说的是「这里少了东西」而不是「这一块有东西」。
 * 3. **坐标基序必须与源行属性一致**（0 基、闭区间、文件绝对行）。这条在契约里钉着
 *    （`DocumentChangesSchema` 的注释），这里只做相交判断，不做任何加减补偿 ——
 *    一旦在这里补一基，Host 侧那套行号就同时对不上两处。
 *
 * 属性而不是 class：标记是「这一块的来源事实」，与主题、状态类无关；写进 class 会
 * 与渲染器输出的类名撞车，也会被搜索层的 DOM 改写逻辑当成结构的一部分。
 */
import type { ChangeKind, DocumentChanges } from "@readora/contracts";
import { SOURCE_RANGE_ATTRIBUTE } from "@readora/markdown-core";
import { parseRangeKey } from "./edit/source-text";

/**
 * 块级标记属性名：样式与 e2e 共用这一个口径（与 `data-readora-edit` 同族）。
 *
 * 它有两个消费者：正文的 CSS（画左沿色条与 `+ / ~`）与 `app/ChangeRail.tsx`（按已打标
 * 块的实测位置画改动轨）。后者读这个属性而不是重算一遍相交，所以上面那三条边界
 * 一旦约好，轨就自动跟着一致（ARC-005 §7.5）。
 */
export const CHANGE_ATTRIBUTE = "data-readora-change";

/** markdown-it 的围栏规则：开栏行最多三个空格缩进，超出就是普通段落里的字。 */
const FENCE_LINE = /^ {0,3}(?:```|~~~)/u;

export interface CodeLineMark {
  /** 编辑器内的行号，**1 基**（CodeMirror `doc.line(n)` 的 n）。 */
  line: number;
  kind: ChangeKind;
}

export interface LineRange {
  startLine: number;
  endLine: number;
}

/** 两个闭区间是否相交。相邻不算相交（`1:2` 与 `3:4` 没有共同行）。 */
function overlaps(change: LineRange, block: LineRange): boolean {
  return change.startLine <= block.endLine && block.startLine <= change.endLine;
}

/**
 * 这一块显示哪一种标记；没有交集就返回 `null`（不标）。
 *
 * 同一块里既有新增行又有改行时取 `modified`：这不是「哪个更严重」的排序，而是信息
 * 量取舍 —— `modified` 的图例说的是「这里有旧内容被替换掉」，`added` 说的是「整段是
 * 新的」，前者的成立已经蕴含后者的部分事实，反过来会漏掉「改动」这个信号。
 */
export function changeKindOfChanges(
  blocks: readonly LineRange[],
  kinds: readonly ChangeKind[],
  block: LineRange
): ChangeKind | null {
  let pending: ChangeKind | null = null;
  for (let index = 0; index < blocks.length; index += 1) {
    const change = blocks[index];
    if (!change || !overlaps(change, block)) {
      continue;
    }
    if (kinds[index] === "modified") {
      return "modified";
    }
    pending = "added";
  }
  return pending;
}

/** 改动区间拆成「区间 + 类型」两条平行数组：让块级与行级共用同一个相交函数。 */
function changePairs(changes: DocumentChanges): [LineRange[], ChangeKind[]] {
  const ranges: LineRange[] = [];
  const kinds: ChangeKind[] = [];
  for (const block of changes.blocks) {
    ranges.push({ startLine: block.startLine, endLine: block.endLine });
    kinds.push(block.kind);
  }
  return [ranges, kinds];
}

/** 顶层区块的属性读写：没有源行属性的块（合成节点、脚注定义区）一律不碰。 */
function markOfChild(child: Element, ranges: LineRange[], kinds: ChangeKind[]): ChangeKind | null {
  const key = child.getAttribute(SOURCE_RANGE_ATTRIBUTE);
  if (key === null) {
    return null;
  }
  const block = parseRangeKey(key);
  return block === null ? null : changeKindOfChanges(ranges, kinds, block);
}

/**
 * 给容器内的顶层区块同步标记，返回被标记的块数。
 *
 * 传 `null`（普通文档、非 git 页）也要跑一遍：属性必须被清干净，否则同一篇文档从
 * 历史页切回来时，上一轮留下的标记会跟着 DOM 一起赖在屏幕上。返回的数字是单测与
 * e2e 的取证点（「喂三个改动区间，屏上就该有三块带标记」）。
 */
export function applyChangeMarks(
  container: Element,
  changes: DocumentChanges | null | undefined
): number {
  const pairs = changes ? changePairs(changes) : null;
  let marked = 0;
  for (const child of Array.from(container.children)) {
    const kind = pairs ? markOfChild(child, pairs[0], pairs[1]) : null;
    if (kind === null) {
      child.removeAttribute(CHANGE_ATTRIBUTE);
    } else {
      child.setAttribute(CHANGE_ATTRIBUTE, kind);
      marked += 1;
    }
  }
  return marked;
}

/**
 * 代码块的正文起点（文件绝对行）。
 *
 * 围栏块的源行范围把 ```` ``` ```` 那两行也圈了进去（markdown-it 的 fence map 含开闭
 * 围栏），所以正文从 `startLine + 1` 起；缩进式代码块没有围栏，map 就是正文本身。
 * 判据取「开栏行长什么样」而不是「范围长度减行数」：后者在尾随空行收缩之后会算错。
 */
export function codeContentStartLine(text: string, startLine: number): number {
  const lines = text.split("\n");
  const opener = lines[startLine];
  return opener !== undefined && FENCE_LINE.test(opener) ? startLine + 1 : startLine;
}

/**
 * 代码块的行级标记：编辑器第 n 行对应文件哪一行、有没有改动。
 *
 * 这是整个特性里唯一能到**行级**的地方，因为行号是 CodeMirror 自己画的（ARC-002
 * §12.4）。`lineCount` 交给调用方是因为行数以编辑器的文档模型为准 —— 围栏尾部那个
 * 换行已经被 `stripTrailingNewline` 削掉，多算一行就会把标记挪到不存在的行上。
 */
export function codeLineMarks(
  rangeKey: string | null,
  changes: DocumentChanges | null | undefined,
  text: string,
  lineCount: number
): CodeLineMark[] {
  const block = rangeKey === null ? null : parseRangeKey(rangeKey);
  if (!block || !changes || changes.blocks.length === 0 || lineCount <= 0) {
    return [];
  }
  const [ranges, kinds] = changePairs(changes);
  const contentStart = codeContentStartLine(text, block.startLine);
  const marks: CodeLineMark[] = [];
  for (let line = 1; line <= lineCount; line += 1) {
    const fileLine = contentStart + line - 1;
    // 越过块自身的尾端就不再问：相邻改动区间的行号可能与代码块尾部重叠（围栏之后
    // 就是下一段），继续问会把隔壁段的标记画进这一行。
    if (fileLine > block.endLine) {
      break;
    }
    const kind = changeKindOfChanges(ranges, kinds, { startLine: fileLine, endLine: fileLine });
    if (kind !== null) {
      marks.push({ line, kind });
    }
  }
  return marks;
}

/** 摘要条要的计数：新增 / 改动的行数与删掉的行数（按行计，不是按块计）。 */
export function countChangeLines(changes: DocumentChanges): {
  added: number;
  modified: number;
  removed: number;
} {
  let added = 0;
  let modified = 0;
  for (const block of changes.blocks) {
    const span = block.endLine - block.startLine + 1;
    if (block.kind === "added") {
      added += span;
    } else {
      modified += span;
    }
  }
  let removed = 0;
  for (const run of changes.removed) {
    removed += run.count;
  }
  return { added, modified, removed };
}
