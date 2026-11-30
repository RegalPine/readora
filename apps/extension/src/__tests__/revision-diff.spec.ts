/**
 * 修订版逐行对比取证（ARC-004 §9.4，0.14.0）。
 *
 * 本层的错不是「显示不对」而是「把改动标到隔壁块上」，所以主判据不是逐条手写期望，
 * 而是最后那组**重建断言**：拿 diff 的结果把 `after` 反推回 `before`，推得回来才证明
 * 行号基序与区间划分自洽。其余用例负责降级口径（预算不够交回 `null`、结果过长显式
 * `truncated`）—— 那两条是「宁可不标」这条总口径的唯一执行点。
 */
import { describe, expect, test } from "vitest";
import {
  DOCUMENT_CHANGES_MAX_BLOCKS,
  DOCUMENT_CHANGES_MAX_RUNS,
  DOCUMENT_CHANGE_LINE_MAX_CHARS,
  DOCUMENT_CHANGE_PREVIEW_MAX_LINES
} from "@readora/contracts";
import { DIFF_MAX_DP_CELLS, diffRevisions } from "../document/revision-diff";

const lines = (...items: string[]): string => items.join("\n");

describe("diffRevisions：改动分类", () => {
  test("整段新写的行是 added，行号落在 after 的坐标上", () => {
    const diff = diffRevisions(lines("a", "b"), lines("a", "b", "c", "d"))!;
    expect(diff.blocks).toEqual([{ startLine: 2, endLine: 3, kind: "added" }]);
    expect(diff.removed).toEqual([]);
    expect(diff.truncated).toBe(false);
  });

  test("同位置一删一插算改行，不是各记一处增一处删", () => {
    const diff = diffRevisions(lines("a", "旧", "c"), lines("a", "新", "c"))!;
    expect(diff.blocks).toEqual([{ startLine: 1, endLine: 1, kind: "modified" }]);
    expect(diff.removed).toEqual([{ afterLine: 0, count: 1, preview: ["旧"] }]);
  });

  test("改动分散在两处：各成一段，不合并成一团", () => {
    // 删 b 与追加 e 之间隔着 c、d 两行公共行，所以是两个独立改动区；
    // 而「同位置一删一插」那种相邻的不会走到这里（见上面那条）。
    const diff = diffRevisions(lines("a", "b", "c", "d"), lines("a", "c", "d", "e"))!;
    expect(diff.blocks).toEqual([{ startLine: 3, endLine: 3, kind: "added" }]);
    expect(diff.removed).toEqual([{ afterLine: 0, count: 1, preview: ["b"] }]);
  });

  test("纯删除没有块落点：只交回 removed，afterLine 指向前一保留行", () => {
    const diff = diffRevisions(lines("a", "b", "c", "d"), lines("a", "d"))!;
    expect(diff.blocks).toEqual([]);
    // b、c 是连续一段删除，锚在 a（第 0 行）之后。
    expect(diff.removed).toEqual([{ afterLine: 0, count: 2, preview: ["b", "c"] }]);
  });

  test("文首删除：afterLine = -1 是合法形态，不是缺值", () => {
    const diff = diffRevisions(lines("旧首行", "留"), lines("留"))!;
    expect(diff.removed).toEqual([{ afterLine: -1, count: 1, preview: ["旧首行"] }]);
  });

  test("两版逐字相同：空结果而不是 null（「无改动」与「算不出」必须分得开）", () => {
    const diff = diffRevisions(lines("a", "b"), lines("a", "b"))!;
    expect(diff).toEqual({ blocks: [], removed: [], truncated: false });
  });

  test("单边为空：新写的整篇全是 added，删空的整篇全是 removed", () => {
    expect(diffRevisions("", lines("a", "b"))!.blocks).toEqual([
      { startLine: 0, endLine: 1, kind: "added" }
    ]);
    const emptied = diffRevisions(lines("a", "b"), "")!;
    expect(emptied.blocks).toEqual([]);
    expect(emptied.removed).toEqual([{ afterLine: -1, count: 2, preview: ["a", "b"] }]);
  });

  test("CRLF 不参与归一：换行符本身变了就是整篇重写", () => {
    // 这不是刁难，是把「行尾归一化」这件事明确留在读取层之外——谁做的谁负责。
    // 夹具故意让**每一行**都带 \r：若只改尾行，那行会被公共后缀裁剪掉，测的就不是
    // 换行符语义而是裁剪行为了。
    const diff = diffRevisions("a\r\nb\r\n", "a\nb\n")!;
    expect(diff.blocks).toEqual([{ startLine: 0, endLine: 1, kind: "modified" }]);
    expect(diff.removed).toEqual([{ afterLine: -1, count: 2, preview: ["a\r", "b\r"] }]);
  });

  test("尾随换行不算多出一行：只改行尾那个换行符是无改动", () => {
    // 摘要条上的 +N / −N 数的就是这些行，假一个都是错的。
    expect(diffRevisions("a\nb", "a\nb\n")).toEqual({
      blocks: [],
      removed: [],
      truncated: false
    });
    expect(diffRevisions("a", "a\nb\n")!.blocks).toEqual([
      { startLine: 1, endLine: 1, kind: "added" }
    ]);
    // 只有一个换行符的文件是「一行空行」，不是零行也不是两行。
    expect(diffRevisions("\n", "")).toEqual({
      blocks: [],
      removed: [{ afterLine: -1, count: 1, preview: [""] }],
      truncated: false
    });
  });

  test("改动散在长文里：区间递增且互不重叠", () => {
    const before = Array.from({ length: 40 }, (_, i) => `行 ${i}`);
    const after = [...before];
    after[3] = "改 3";
    after.splice(10, 0, "插 10");
    after.splice(30, 1);
    const diff = diffRevisions(before.join("\n"), after.join("\n"))!;
    let previousEnd = -1;
    for (const block of diff.blocks) {
      expect(block.startLine).toBeGreaterThan(previousEnd);
      expect(block.endLine).toBeGreaterThanOrEqual(block.startLine);
      previousEnd = block.endLine;
    }
  });
});

describe("diffRevisions：降级口径", () => {
  test("中段规模超过 DP 上限：交回 null，而不是硬算", () => {
    // (n + 1) × (n + 1) > DIFF_MAX_DP_CELLS 的最小 n
    const n = Math.floor(Math.sqrt(DIFF_MAX_DP_CELLS)) + 1;
    const before = Array.from({ length: n }, (_, i) => `旧 ${i}`).join("\n");
    const after = Array.from({ length: n }, (_, i) => `新 ${i}`).join("\n");
    expect(diffRevisions(before, after)).toBeNull();
  });

  test("块数命中上限：截前一段并显式 truncated", () => {
    const count = DOCUMENT_CHANGES_MAX_BLOCKS + 2;
    const before = Array.from({ length: count }, (_, i) => `保留 ${i}`).join("\n");
    const after = Array.from({ length: count }, (_, i) => `新增 ${i}\n保留 ${i}`).join("\n");
    const diff = diffRevisions(before, after)!;
    expect(diff.blocks).toHaveLength(DOCUMENT_CHANGES_MAX_BLOCKS);
    expect(diff.truncated).toBe(true);
  });

  test("删除段过长：preview 截到上限行数，count 仍报真实行数", () => {
    const deleted = Array.from({ length: DOCUMENT_CHANGE_PREVIEW_MAX_LINES + 5 }, (_, i) => `删 ${i}`);
    const diff = diffRevisions(lines("留 0", ...deleted, "留 1"), lines("留 0", "留 1"))!;
    expect(diff.removed).toHaveLength(1);
    const run = diff.removed[0]!;
    expect(run.count).toBe(deleted.length);
    expect(run.preview).toHaveLength(DOCUMENT_CHANGE_PREVIEW_MAX_LINES);
    expect(diff.truncated).toBe(true);
  });

  test("超长单行（压缩 JSON 那类）逐行截断并置 truncated", () => {
    const long = "x".repeat(DOCUMENT_CHANGE_LINE_MAX_CHARS + 100);
    const diff = diffRevisions(lines("a", long, "c"), lines("a", "c"))!;
    expect(diff.removed[0]!.preview[0]).toHaveLength(DOCUMENT_CHANGE_LINE_MAX_CHARS);
    expect(diff.truncated).toBe(true);
  });

  test("删除段数命中上限：截断并标 truncated", () => {
    const before: string[] = [];
    const after: string[] = [];
    for (let i = 0; i <= DOCUMENT_CHANGES_MAX_RUNS; i += 1) {
      before.push(`删 ${i}`, `留 ${i}`);
      after.push(`留 ${i}`);
    }
    const diff = diffRevisions(before.join("\n"), after.join("\n"))!;
    expect(diff.removed).toHaveLength(DOCUMENT_CHANGES_MAX_RUNS);
    expect(diff.truncated).toBe(true);
  });
});

describe("diffRevisions：重建断言（行号基序的唯一诚实判据）", () => {
  /**
   * 用 diff 结果把 after 反推回 before：先抹掉所有 added / modified 覆盖的行，
   * 再按 removed 的锚点把旧行插回去（从后往前，避免前面的插入挪动后面的坐标）。
   * 只有 startLine / endLine / afterLine 三者同基序且无遗漏，重建才可能等于 before。
   */
  function reconstruct(before: string, after: string): string {
    const diff = diffRevisions(before, after);
    expect(diff, "重建用例必须落在预算内").not.toBeNull();
    expect(diff!.truncated, "被截断的结果不能用来重建").toBe(false);
    const afterLines = (after.endsWith("\n") ? after.slice(0, -1) : after).split("\n");
    const changed = new Set<number>();
    for (const block of diff!.blocks) {
      for (let line = block.startLine; line <= block.endLine; line += 1) {
        changed.add(line);
      }
    }
    // 公共行按原序留下（它们就是 after 里没被改动覆盖的那些行）。
    const kept: string[] = [];
    const keptAnchors: number[] = [];
    afterLines.forEach((line, index) => {
      if (!changed.has(index)) {
        kept.push(line);
        keptAnchors.push(index);
      }
    });
    // 锚点 afterLine 落在 after 坐标上，要换算成「保留序列里的位置」。
    const runs = [...diff!.removed].sort((a, b) => b.afterLine - a.afterLine);
    for (const run of runs) {
      const position = keptAnchors.filter((anchor) => anchor <= run.afterLine).length;
      kept.splice(position, 0, ...run.preview);
    }
    return kept.join("\n");
  }

  const CASES: [string, string, string][] = [
    ["尾部追加", lines("a", "b"), lines("a", "b", "c")],
    ["首部插入", lines("b"), lines("a", "b")],
    ["中间替换", lines("头", "旧内容", "尾"), lines("头", "新内容", "尾")],
    ["成段删除", lines("1", "2", "3", "4", "5"), lines("1", "5")],
    [
      "多处混合",
      lines("# 标题", "段落一", "段落二要改", "", "- 项", "- 要删的项", "结尾"),
      lines("# 标题", "段落一", "段落二改完", "段落二续", "", "- 项", "结尾", "新结尾")
    ],
    [
      "长文里的窄改动",
      Array.from({ length: 60 }, (_, i) => `正文 ${i}`).join("\n"),
      Array.from({ length: 62 }, (_, i) => (i === 20 ? "改过的 20" : `正文 ${i}`)).join("\n") + "\n尾巴"
    ]
  ];

  for (const [name, before, after] of CASES) {
    test(`${name}：反推回 before 逐字相等`, () => {
      expect(reconstruct(before, after)).toBe(before);
    });
  }
});
