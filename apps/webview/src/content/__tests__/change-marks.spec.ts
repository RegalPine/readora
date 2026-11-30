/**
 * 改动标记层测试（IMP-001 §14 Component Test，ARC-002 §12.4）。
 *
 * 夹具与生产者同源：DOM 一律来自真实 `renderMarkdown`，源行属性因此是渲染器
 * 实际写出的那份取值（本文档实测 `H1 0:0 / P 2:2 / DIV 4:7 / P 9:9`）。
 * 手写一段带属性的 HTML 只能证「我的字符串解析没写错」，证不了标记落在真产物上。
 *
 * 三条重点，对应三条最容易坏的地方：
 * 1. **基序**：改动区间与源行属性同为 0 基闭区间，差一基就标到隔壁块；
 * 2. **落点**：只有顶层区块有属性，块内节点与合成节点一律不碰；
 * 3. **清理**：`changes` 缺席时必须把上一轮的标记擦干净（切回普通文档）。
 */
import { afterEach, describe, expect, it } from "vitest";
import { renderMarkdown, SOURCE_RANGE_ATTRIBUTE } from "@readora/markdown-core";
import type { ChangeKind, DocumentChanges } from "@readora/contracts";
import {
  CHANGE_ATTRIBUTE,
  applyChangeMarks,
  changeKindOfChanges,
  codeContentStartLine,
  codeLineMarks,
  countChangeLines
} from "../change-marks";

const DOCUMENT_URI = "git:/vault/notes/git.md?ref=HEAD~1";

/** 行号注释是这套夹具的全部价值：断言里的数字都能回指到这一列。 */
const TEXT = [
  "# Title", // 0
  "", // 1
  "intro paragraph", // 2
  "", // 3
  "```js", // 4
  "const a = 1;", // 5
  "const b = 2;", // 6
  "```", // 7
  "", // 8
  "last paragraph", // 9
  ""
].join("\n");

/** 缩进式代码块：源行范围就是正文本身，没有围栏要跳过。 */
const INDENTED_TEXT = [
  "# Title", // 0
  "", // 1
  "    indented code", // 2
  "    more code", // 3
  "", // 4
  "para", // 5
  ""
].join("\n");

function changesOf(
  blocks: ReadonlyArray<readonly [number, number, ChangeKind]>,
  removed: DocumentChanges["removed"] = []
): DocumentChanges {
  return {
    baseRef: "HEAD",
    truncated: false,
    blocks: blocks.map(([startLine, endLine, kind]) => ({ startLine, endLine, kind })),
    removed
  };
}

function mount(text: string = TEXT): HTMLElement {
  const container = document.createElement("div");
  container.innerHTML = renderMarkdown({
    documentId: DOCUMENT_URI,
    documentUri: DOCUMENT_URI,
    version: 0,
    text,
    theme: "light"
  }).html;
  document.body.append(container);
  return container;
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("块级标记", () => {
  it("改动区间落在哪一块，那一块就带上 data-readora-change", () => {
    const container = mount();
    const [h1, intro, code, tail] = Array.from(container.children) as HTMLElement[];

    expect(applyChangeMarks(container, changesOf([[2, 2, "added"]]))).toBe(1);
    expect(intro?.getAttribute(CHANGE_ATTRIBUTE)).toBe("added");
    // 其余三块既没被染色，也不该被写上「空值」——属性不存在才是「没改」的唯一信号。
    expect(h1?.hasAttribute(CHANGE_ATTRIBUTE)).toBe(false);
    expect(code?.hasAttribute(CHANGE_ATTRIBUTE)).toBe(false);
    expect(tail?.hasAttribute(CHANGE_ATTRIBUTE)).toBe(false);
  });

  it("同一块既有新增又有改行时取 modified", () => {
    const container = mount();
    const [, intro, , tail] = Array.from(container.children) as HTMLElement[];

    applyChangeMarks(container, changesOf([[2, 9, "added"], [9, 9, "modified"]]));
    expect(intro?.getAttribute(CHANGE_ATTRIBUTE)).toBe("added");
    expect(tail?.getAttribute(CHANGE_ATTRIBUTE)).toBe("modified");
  });

  it("区间只与相交的块发生关系：边界行算命中，紧邻行不算", () => {
    const container = mount();
    const [h1, intro] = Array.from(container.children) as HTMLElement[];

    // 1:2 的尾端正好是 intro（2:2）自身那一行 → 命中；标题是 0:0，与它相邻而不重叠。
    applyChangeMarks(container, changesOf([[1, 2, "added"]]));
    expect(intro?.getAttribute(CHANGE_ATTRIBUTE)).toBe("added");
    expect(h1?.hasAttribute(CHANGE_ATTRIBUTE)).toBe(false);

    // 3:3 是两块之间那个分隔空行：它谁也不属于，一块都不该染色。
    expect(applyChangeMarks(container, changesOf([[3, 3, "added"]]))).toBe(0);
  });

  it("changes 缺席时把上一轮标记清干净（历史页切回普通文档）", () => {
    const container = mount();
    applyChangeMarks(container, changesOf([[2, 2, "added"], [4, 7, "modified"]]));
    expect(container.querySelectorAll(`[${CHANGE_ATTRIBUTE}]`)).toHaveLength(2);

    expect(applyChangeMarks(container, null)).toBe(0);
    expect(container.querySelectorAll(`[${CHANGE_ATTRIBUTE}]`)).toHaveLength(0);
  });

  it("只标顶层区块，块内节点一个都不碰", () => {
    const container = mount();
    const code = container.children[2] as HTMLElement;

    applyChangeMarks(container, changesOf([[4, 7, "modified"]]));
    expect(code.getAttribute(CHANGE_ATTRIBUTE)).toBe("modified");
    // pre / code / 复制按钮都在这一块的子树里，它们没有源行属性，也不该被写上标记。
    expect(code.querySelectorAll(`[${CHANGE_ATTRIBUTE}]`)).toHaveLength(0);
  });

  it("没有源行属性的块不标（合成节点无落点）", () => {
    const container = mount();
    const synthetic = document.createElement("section");
    container.append(synthetic);

    expect(applyChangeMarks(container, changesOf([[0, 9, "modified"]]))).toBe(4);
    expect(synthetic.hasAttribute(CHANGE_ATTRIBUTE)).toBe(false);
  });

  it("源行属性值不合法时跳过该块，不猜一个区间", () => {
    const container = mount();
    const intro = container.children[1] as HTMLElement;
    // 倒挂区间：`parseRangeKey` 认不了，宁可这块不标，也不能按「长度绝对值」硬凑。
    intro.setAttribute(SOURCE_RANGE_ATTRIBUTE, "9:2");

    expect(applyChangeMarks(container, changesOf([[2, 2, "added"]]))).toBe(0);
    expect(intro.hasAttribute(CHANGE_ATTRIBUTE)).toBe(false);
  });

  it("changeKindOfChanges 对空区间表恒返回 null", () => {
    expect(changeKindOfChanges([], [], { startLine: 0, endLine: 10 })).toBeNull();
  });
});

describe("代码块行级标记", () => {
  it("围栏块的正文从开栏之后起算", () => {
    expect(codeContentStartLine(TEXT, 4)).toBe(5);
    // 缩进式代码块没有围栏，范围就是正文本身。
    expect(codeContentStartLine(INDENTED_TEXT, 2)).toBe(2);
  });

  it("编辑器行号换算成文件行后逐行判定", () => {
    // 块范围 4:7 → 正文是文件的 5、6 两行 → 编辑器第 1、2 行。
    const marks = codeLineMarks(
      "4:7",
      changesOf([
        [5, 5, "added"],
        [6, 6, "modified"]
      ]),
      TEXT,
      2
    );
    expect(marks).toEqual([
      { line: 1, kind: "added" },
      { line: 2, kind: "modified" }
    ]);
  });

  it("缩进代码块的行标记不带围栏偏移", () => {
    expect(codeLineMarks("2:3", changesOf([[3, 3, "modified"]]), INDENTED_TEXT, 2)).toEqual([
      { line: 2, kind: "modified" }
    ]);
  });

  it("越过块尾的改动区间不画进代码块：隔壁段的标记不串门", () => {
    // 故意给一个比正文行数更大的 lineCount（真实场景是尾部换行没削干净）。
    expect(codeLineMarks("4:7", changesOf([[9, 9, "added"]]), TEXT, 6)).toEqual([]);
  });

  it("问不到基准就交空表：无 range、无 changes、空正文三种", () => {
    const changes = changesOf([[5, 5, "added"]]);
    expect(codeLineMarks(null, changes, TEXT, 2)).toEqual([]);
    expect(codeLineMarks("4:7", null, TEXT, 2)).toEqual([]);
    expect(codeLineMarks("4:7", changes, TEXT, 0)).toEqual([]);
  });
});

describe("摘要计数", () => {
  it("按行计而不是按块计", () => {
    const counts = countChangeLines(
      changesOf(
        [
          [0, 2, "added"],
          [5, 5, "modified"]
        ],
        [
          { afterLine: 2, count: 4, preview: ["a", "b", "c", "d"] },
          { afterLine: -1, count: 2, preview: ["x", "y"] }
        ]
      )
    );
    expect(counts).toEqual({ added: 3, modified: 1, removed: 6 });
  });

  it("闭区间单行只算一行", () => {
    expect(countChangeLines(changesOf([[2, 2, "modified"]]))).toEqual({
      added: 0,
      modified: 1,
      removed: 0
    });
  });
});
