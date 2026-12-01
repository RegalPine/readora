/**
 * 修订版逐行对比（ARC-004 §9.5，0.14.0）。
 *
 * Host 已经把两版字节都读到了（`ref` 那一版与它的上一版），本模块只回答一件事：
 * 「`after` 里的哪些行是这一版新加的或改的，`before` 里的哪些行没了」。它不认识
 * Markdown、不认识 DOM，也不碰 VS Code API —— 纯字符串进、纯区间出，所以单测可以直接
 * 拿真文本喂，不需要替身。
 *
 * 行号一律是 **0 基、闭区间、`after` 文件的绝对行**，与 `data-readora-source-range`
 * 同一基序（ARC-002 §12.3）。这条对齐是整个特性成立的前提：View 只做「块区间 ∩ 改动
 * 区间」，两边差一基就会把标记挪到隔壁块上，而标错位置比不标更坏。
 *
 * 两条降级口径，都必须是「不标」而不是「标错」：
 * 1. **预算不够 → 交回 `null`**：剥掉公共前后缀之后，剩下的中段仍大到 LCS 的 DP 表
 *    超过 `DIFF_MAX_DP_CELLS` 就整个放弃。宁可历史页退化成 0.13.4 的「只有正文」，
 *    也不能让一次打开文档变成几十秒的 CPU 与几百 MB 的临时表。
 * 2. **结果过长 → 截断并显式声明**：命中 `DOCUMENT_CHANGES_MAX_BLOCKS` /
 *    `DOCUMENT_CHANGES_MAX_RUNS` 时截前一段，`truncated` 置真。这时标记是真的，
 *    只是不完整 —— 与「diff 退化成一团糟」是两种状态，得让 View 分得出来。
 */
import {
  DOCUMENT_CHANGES_MAX_BLOCKS,
  DOCUMENT_CHANGES_MAX_RUNS,
  DOCUMENT_CHANGE_LINE_MAX_CHARS,
  DOCUMENT_CHANGE_PREVIEW_MAX_LINES,
  type DocumentChangeBlock,
  type DocumentRemovedRun
} from "@readora/contracts";

/**
 * LCS 动态规划表的格子数上限（`(前段行数 + 1) × (后段行数 + 1)`）。
 *
 * 取 400 万：按每格 1 字节的回溯方向算，临时内存 ≈ 4 MB，回溯本身是线性扫描，
 * 实测这个量级在百毫秒内。再往上就是「一次打开文档换来一次卡顿」，不值。
 */
export const DIFF_MAX_DP_CELLS = 4_000_000;

/** 一行文本进 preview 前先截到这里，超长行（压缩过的 JSON、base64）不该整段搬进载荷。 */
const PREVIEW_LINE_MAX = DOCUMENT_CHANGE_LINE_MAX_CHARS;

export interface RevisionDiff {
  blocks: DocumentChangeBlock[];
  removed: DocumentRemovedRun[];
  truncated: boolean;
}

type Op = "equal" | "insert" | "delete";

/**
 * 公共前缀 / 后缀的边界。
 *
 * 返回 `[前缀长度, 后缀长度]`；两段不会重叠（重叠意味着整篇相同）。真实提交里
 * 改动通常在文件中段，这一步就能把 DP 规模砍掉一到两个数量级。
 */
function trimCommon(before: string[], after: string[]): [number, number] {
  let prefix = 0;
  const shared = Math.min(before.length, after.length);
  while (prefix < shared && before[prefix] === after[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return [prefix, suffix];
}

/**
 * 中段的最短编辑脚本（LCS 回溯）。
 *
 * 回溯方向按「删除优先」出脚本：同一处替换里先讲旧行没了、再讲新行是什么，
 * 后面的分组才把这一对识别成 modified 而不是各算一处。
 * 表太大时交回 `null`，由调用方降级。
 */
function editScript(before: string[], after: string[]): Op[] | null {
  const rows = before.length;
  const cols = after.length;
  if ((rows + 1) * (cols + 1) > DIFF_MAX_DP_CELLS) {
    return null;
  }
  // dp[i][j]：before 前 i 行与 after 前 j 行的 LCS 长度。用一维滚动表算，
  // 但回溯需要整张方向表，所以方向单独存一份 Uint8Array。
  const direction = new Uint8Array((rows + 1) * (cols + 1));
  let previous = new Uint32Array(cols + 1);
  let current: Uint32Array<ArrayBuffer>;
  for (let i = 1; i <= rows; i += 1) {
    current = new Uint32Array(cols + 1);
    for (let j = 1; j <= cols; j += 1) {
      const beforeRow = before[i - 1] ?? "";
      const afterRow = after[j - 1] ?? "";
      if (beforeRow === afterRow) {
        current[j] = (previous[j - 1] ?? 0) + 1;
        direction[i * (cols + 1) + j] = 1; // 对角：这一行是公共行
      } else if ((previous[j] ?? 0) >= (current[j - 1] ?? 0)) {
        current[j] = previous[j] ?? 0;
        direction[i * (cols + 1) + j] = 2; // 上：before 的这一行被删
      } else {
        current[j] = current[j - 1] ?? 0;
        direction[i * (cols + 1) + j] = 3; // 左：after 的这一行是新增
      }
    }
    previous = current;
  }
  const ops: Op[] = [];
  let i = rows;
  let j = cols;
  while (i > 0 && j > 0) {
    const step = direction[i * (cols + 1) + j];
    if (step === 1) {
      ops.push("equal");
      i -= 1;
      j -= 1;
    } else if (step === 2) {
      ops.push("delete");
      i -= 1;
    } else {
      ops.push("insert");
      j -= 1;
    }
  }
  while (i > 0) {
    ops.push("delete");
    i -= 1;
  }
  while (j > 0) {
    ops.push("insert");
    j -= 1;
  }
  ops.reverse();
  return ops;
}

/** preview 的截断是逐行的，截过就算 truncated（载荷边界与内容边界同源，见 contracts）。 */
function previewOf(lines: string[]): { preview: string[]; clipped: boolean } {
  let clipped = lines.length > DOCUMENT_CHANGE_PREVIEW_MAX_LINES;
  const kept = lines.slice(0, DOCUMENT_CHANGE_PREVIEW_MAX_LINES).map((line) => {
    if (line.length > PREVIEW_LINE_MAX) {
      clipped = true;
      return line.slice(0, PREVIEW_LINE_MAX);
    }
    return line;
  });
  return { preview: kept, clipped };
}

/**
 * 一行一行地切，但两个边界要特判：
 *
 * 1. 空文档切成**零行**而不是一个空串行（`"".split("\n")` 交回 `[""]`，那是 JS
 *    字符串的老账：不特判的话「这一版把文件删空了」会被算成新增了一行空行）；
 * 2. 尾随换行**不是多出一行**：文件以 `\n` 收尾时不该数出一个空串行，否则
 *    「只多了一个换行符」会被算成新增一行，摘要条上的 `+N` 就是假的。
 *    这一条与 `data-readora-source-range` 对得上：那种行在正文里没有任何块落在它上面。
 */
function splitLines(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  return text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
}

/**
 * 两版文本 → 改动区间；`null` 表示「算不出可信结果」，调用方据此**整个省略**标记。
 *
 * 分组判据是「相邻即同一处」：一段改动区 = 被公共行夹住的一串 delete / insert，
 * 区内两种顺序都可能出现（回溯器交回 `[insert, delete]` 还是 `[delete, insert]`
 * 取决于 LCS 的平票取哪边，不是语义差别）。所以区内含删除就算改行，否则是新行 ——
 * 靠「先看有没有紧邻删除」那类顺序假设写代码，换个夹具就错。
 */
export function diffRevisions(before: string, after: string): RevisionDiff | null {
  const beforeLines = splitLines(before);
  const afterLines = splitLines(after);
  const [prefix, suffix] = trimCommon(beforeLines, afterLines);
  const beforeMid = beforeLines.slice(prefix, beforeLines.length - suffix);
  const afterMid = afterLines.slice(prefix, afterLines.length - suffix);
  const ops =
    beforeMid.length === 0 || afterMid.length === 0
      ? // 单边为空时 LCS 是退化的（全删或全增），直接按形态拼脚本，省掉整张表。
        [
          ...Array<Op>(beforeMid.length).fill("delete"),
          ...Array<Op>(afterMid.length).fill("insert")
        ]
      : editScript(beforeMid, afterMid);
  if (ops === null) {
    return null;
  }

  const blocks: DocumentChangeBlock[] = [];
  const removed: DocumentRemovedRun[] = [];
  let truncated = false;

  // 偏移回文件绝对行：前缀那 prefix 行两边共有，不参与标记。
  let afterLine = prefix;
  let beforeLine = prefix;
  let index = 0;
  while (index < ops.length) {
    if (ops[index] === "equal") {
      index += 1;
      afterLine += 1;
      beforeLine += 1;
      continue;
    }
    // 一个改动区：直到下一个公共行为止，区内删除与新增可以任意交错。
    const regionStart = afterLine;
    const deleted: string[] = [];
    let insertedCount = 0;
    while (index < ops.length && ops[index] !== "equal") {
      if (ops[index] === "delete") {
        deleted.push(beforeLines[beforeLine] ?? "");
        beforeLine += 1;
      } else {
        insertedCount += 1;
      }
      index += 1;
    }
    if (deleted.length > 0) {
      // 锚点取整个改动区之前那一行（regionStart - 1），-1 即「文首」。
      const { preview, clipped } = previewOf(deleted);
      removed.push({ afterLine: regionStart - 1, count: deleted.length, preview });
      if (clipped) {
        truncated = true;
      }
    }
    if (insertedCount > 0) {
      blocks.push({
        startLine: regionStart,
        endLine: regionStart + insertedCount - 1,
        kind: deleted.length > 0 ? "modified" : "added"
      });
      afterLine += insertedCount;
    }
  }

  if (blocks.length > DOCUMENT_CHANGES_MAX_BLOCKS) {
    blocks.length = DOCUMENT_CHANGES_MAX_BLOCKS;
    truncated = true;
  }
  if (removed.length > DOCUMENT_CHANGES_MAX_RUNS) {
    removed.length = DOCUMENT_CHANGES_MAX_RUNS;
    truncated = true;
  }
  return { blocks, removed, truncated };
}
