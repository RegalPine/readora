/**
 * 改动轨的位置计算测试（IMP-001 §14 Component Test，PRD-003 §17.4 / ARC-002 §12.4）。
 *
 * 夹具与生产者同源：DOM 一律来自真实 `renderMarkdown` + `applyChangeMarks`，
 * 源行属性与标记属性都是产品代码实际写出的那份取值（实测
 * `H1 0:0 / P 2:2 / DIV 4:7 / P 9:9`）。只有几何是假的 —— jsdom 不排版，
 * 所以 `measure` 从注入点交进来，注入的是「文档像素」而不是视口像素。
 *
 * 三条重点，对应这条轨最容易坏在三处的地方：
 * 1. **同源**：段数由正文上已打好的标记决定，不是由 `changes.blocks` 的行数决定；
 * 2. **锚点**：`removed` 在正文里没有落点，它落在哪一块上必须能一条条指认；
 * 3. **投影**：比例、最小可见高度、合并、底部钳制，四者都有确定的数字可对。
 */
import { afterEach, describe, expect, it } from "vitest";
import { renderMarkdown, SOURCE_RANGE_ATTRIBUTE } from "@readora/markdown-core";
import type { ChangeKind, DocumentChanges } from "@readora/contracts";
import { applyChangeMarks } from "../change-marks";
import {
  RAIL_MERGE_GAP_PX,
  RAIL_MIN_TICK_PX,
  collectRailTicks,
  documentScrollHeight,
  projectRailTicks,
  railSegmentLabel,
  railSegmentsEqual,
  type RailMeasure,
  type RailTick
} from "../change-rail";

const DOCUMENT_URI = "git:/vault/notes/git.md?ref=HEAD~1";

/** 四块正文，块高与间距见 `LAYOUT`：所有断言里的数字都回指这两列。 */
const TEXT = [
  "# Title", // 0    → top 0   h 40
  "", // 1
  "intro paragraph", // 2    → top 40  h 60
  "", // 3
  "```js", // 4       → top 100 h 200（代码块）
  "const a = 1;", // 5
  "const b = 2;", // 6
  "```", // 7
  "", // 8
  "last paragraph", // 9    → top 300 h 60
  ""
].join("\n");

const DOC_HEIGHT = 400;

/** 顶层块的假布局：按出现顺序排，与 `TEXT` 那列注释一一对应。 */
const LAYOUT: RailMeasure[] = [
  { top: 0, height: 40 },
  { top: 40, height: 60 },
  { top: 100, height: 200 },
  { top: 300, height: 60 }
];

const measure = (element: Element): RailMeasure => {
  const root = element.parentElement;
  const index = root ? Array.from(root.children).indexOf(element) : -1;
  return LAYOUT[index] ?? { top: 0, height: 0 };
};

function changesOf(
  blocks: ReadonlyArray<readonly [number, number, ChangeKind]>,
  removed: DocumentChanges["removed"] = []
): DocumentChanges {
  return {
    baseRef: "HEAD~1",
    truncated: false,
    blocks: blocks.map(([startLine, endLine, kind]) => ({ startLine, endLine, kind })),
    removed
  };
}

function mount(changes: DocumentChanges): HTMLElement {
  const container = document.createElement("div");
  container.className = "readora-document";
  container.innerHTML = renderMarkdown({
    documentId: DOCUMENT_URI,
    documentUri: DOCUMENT_URI,
    version: 0,
    text: TEXT
  }).html;
  document.body.append(container);
  applyChangeMarks(container, changes);
  return container;
}

/** 只带源行属性的裸块：用来验「没有标记属性的块不进轨」。 */
function block(index: number): HTMLElement {
  const root = document.querySelector<HTMLElement>(".readora-document");
  if (!root) {
    throw new Error("fixture container missing");
  }
  return Array.from(root.children)[index] as HTMLElement;
}

function tickOf(
  top: number,
  height: number,
  kind: RailTick["kind"] = "added",
  line = 1,
  element: Element = document.createElement("p")
): RailTick {
  return { top, height, kind, line, element };
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("collectRailTicks：位置读正文上已打好的标记", () => {
  it("块级标记就是段：代码块里改一行只给一段，不给两段", () => {
    // 改动区间落在代码块的第 6 行，块级标记只会给整块打一次（ARC-002 §12.4）。
    const container = mount(changesOf([[6, 6, "modified"]]));
    const ticks = collectRailTicks(container, changesOf([[6, 6, "modified"]]), {
      docHeight: DOC_HEIGHT,
      measure
    });
    expect(ticks).toHaveLength(1);
    expect(ticks[0]).toMatchObject({ top: 100, height: 200, kind: "modified" });
    // 跳转目标就是那块被标亮的 DOM，不是它内部的某一行。
    expect(ticks[0]?.element).toBe(block(2));
  });

  it("行号给人读，因此是 1 基：第 3 行那个段落标成 line 3", () => {
    const container = mount(changesOf([[2, 2, "added"], [9, 9, "modified"]]));
    const ticks = collectRailTicks(container, changesOf([[2, 2, "added"], [9, 9, "modified"]]), {
      docHeight: DOC_HEIGHT,
      measure
    });
    expect(ticks.map((tick) => tick.line)).toEqual([3, 10]);
    // 代码块的 line 取整块的首行（围栏那行），因为它标的是整块。
    const code = mount(changesOf([[4, 7, "added"]]));
    const codeTicks = collectRailTicks(code, changesOf([[4, 7, "added"]]), {
      docHeight: DOC_HEIGHT,
      measure
    });
    expect(codeTicks[0]?.line).toBe(5);
  });

  it("没被标亮的块一段也不画", () => {
    const container = mount(changesOf([[2, 2, "added"]]));
    const ticks = collectRailTicks(container, changesOf([[2, 2, "added"]]), {
      docHeight: DOC_HEIGHT,
      measure
    });
    expect(ticks.filter((tick) => tick.kind !== "removed")).toHaveLength(1);
    expect(ticks[0]?.element).toBe(block(1));
  });

  it("标记写在范围外的块上仍然算一段（DOM 是唯一权威）", () => {
    const container = mount(changesOf([]));
    const stray = document.createElement("div");
    stray.setAttribute("data-readora-change", "added");
    container.append(stray);
    const ticks = collectRailTicks(container, changesOf([]), {
      docHeight: DOC_HEIGHT,
      measure: () => ({ top: 360, height: 20 })
    });
    expect(ticks).toHaveLength(1);
    // 没有源行属性就没有行号可对，兜到第 1 行；位置照画，因为块确实在屏上。
    expect(ticks[0]).toMatchObject({ kind: "added", line: 1, top: 360 });
  });
});

describe("collectRailTicks：removed 的锚点", () => {
  it("落在覆盖它的那一块尾部", () => {
    const container = mount(changesOf([], [{ afterLine: 2, count: 1, preview: ["x"] }]));
    const ticks = collectRailTicks(container, changesOf([], [{ afterLine: 2, count: 1, preview: ["x"] }]), {
      docHeight: DOC_HEIGHT,
      measure
    });
    expect(ticks).toHaveLength(1);
    expect(ticks[0]).toMatchObject({ kind: "removed", height: 0, top: 100, line: 3 });
    expect(ticks[0]?.element).toBe(block(1));
  });

  it("覆盖块也被删了 → 落在后继块头部；空行因此不需要特例", () => {
    // 第 3 行是空行，不在任何块的行范围内 → 后继是代码块（第 4 行起）。
    const changes = changesOf([], [{ afterLine: 3, count: 2, preview: ["x", "y"] }]);
    const container = mount(changes);
    const ticks = collectRailTicks(container, changes, { docHeight: DOC_HEIGHT, measure });
    expect(ticks[0]).toMatchObject({ kind: "removed", top: 100 });
    expect(ticks[0]?.element).toBe(block(2));
  });

  it("删在文件最前 → 锚到第一块顶部，line 0 交给文案说人话", () => {
    const changes = changesOf([], [{ afterLine: -1, count: 1, preview: ["x"] }]);
    const container = mount(changes);
    const ticks = collectRailTicks(container, changes, { docHeight: DOC_HEIGHT, measure });
    expect(ticks[0]).toMatchObject({ kind: "removed", top: 0, line: 0 });
    expect(ticks[0]?.element).toBe(block(0));
  });

  it("删在最后一块之后 → 锚到最后一块尾部", () => {
    const changes = changesOf([], [{ afterLine: 99, count: 1, preview: ["x"] }]);
    const container = mount(changes);
    const ticks = collectRailTicks(container, changes, { docHeight: DOC_HEIGHT, measure });
    expect(ticks[0]).toMatchObject({ kind: "removed", top: 360 });
    expect(ticks[0]?.element).toBe(block(3));
  });

  it("一块都找不到 → 不画（宁可不标，不猜位置）", () => {
    const empty = document.createElement("div");
    empty.className = "readora-document";
    document.body.append(empty);
    const changes = changesOf([], [{ afterLine: 2, count: 1, preview: ["x"] }]);
    expect(collectRailTicks(empty, changes, { docHeight: DOC_HEIGHT, measure })).toEqual([]);
  });
});

describe("collectRailTicks：测不到就不画", () => {
  it("文档高度为 0（还没布局）→ 空", () => {
    const container = mount(changesOf([[2, 2, "added"]]));
    expect(
      collectRailTicks(container, changesOf([[2, 2, "added"]]), { docHeight: 0, measure })
    ).toEqual([]);
  });

  it("没有 changes（普通文档）→ 空", () => {
    const container = mount(changesOf([]));
    expect(collectRailTicks(container, null, { docHeight: DOC_HEIGHT, measure })).toEqual([]);
  });

  it("documentScrollHeight 读的是滚动容器，量不到时给 0", () => {
    expect(typeof documentScrollHeight(document)).toBe("number");
    const stub = { scrollingElement: { scrollHeight: 1234 } } as unknown as Document;
    expect(documentScrollHeight(stub)).toBe(1234);
    expect(documentScrollHeight({} as Document)).toBe(0);
  });
});

describe("projectRailTicks：投影到轨道像素", () => {
  it("按文档比例线性映射", () => {
    const segments = projectRailTicks([tickOf(40, 60, "added", 3)], DOC_HEIGHT, 100);
    expect(segments).toHaveLength(1);
    // 40/400 → 10px，60/400 → 15px。
    expect(segments[0]).toMatchObject({ top: 10, height: 15 });
  });

  it("零点几像素的一段兜到最小可见高度", () => {
    const segments = projectRailTicks([tickOf(200, 0, "removed", 4)], DOC_HEIGHT, 100);
    expect(segments[0]?.height).toBe(RAIL_MIN_TICK_PX);
  });

  it("间隙不足的两段并成一段，类别取信息量更大的那个", () => {
    const a = tickOf(0, 40, "added", 1);
    // 第二段的文档顶部与第一段尾部只差 1px 轨道像素（< RAIL_MERGE_GAP_PX）。
    const b = tickOf(41, 0, "removed", 2);
    const segments = projectRailTicks([a, b], DOC_HEIGHT, 100);
    expect(segments).toHaveLength(1);
    expect(segments[0]).toMatchObject({ kind: "removed", top: 0 });
    // 合并保留靠前的行号与跳转目标：读者点的是这一片的上边界。
    expect(segments[0]?.line).toBe(1);
    expect(segments[0]?.element).toBe(a.element);
    expect(segments[0]?.height).toBeGreaterThanOrEqual(10 + RAIL_MERGE_GAP_PX);
  });

  it("间隙够大的两段各画各的", () => {
    const segments = projectRailTicks(
      [tickOf(0, 40, "added", 1), tickOf(300, 60, "modified", 10)],
      DOC_HEIGHT,
      100
    );
    expect(segments).toHaveLength(2);
    expect(segments.map((segment) => segment.top)).toEqual([0, 75]);
  });

  it("改在文档最末的一段不会被挤出轨道", () => {
    const segments = projectRailTicks([tickOf(399, 1, "modified", 10)], DOC_HEIGHT, 100);
    const segment = segments[0];
    if (!segment) {
      throw new Error("bottom tick dropped");
    }
    // 顶上沿被拉回来，整段仍然贴住轨道底部且看得见。
    expect(segment.height).toBeGreaterThanOrEqual(RAIL_MIN_TICK_PX);
    expect(segment.top + segment.height).toBeCloseTo(100, 6);
  });

  it("轨道或文档高度为 0、一段都没有 → 空", () => {
    const tick = tickOf(0, 10);
    expect(projectRailTicks([tick], DOC_HEIGHT, 0)).toEqual([]);
    expect(projectRailTicks([tick], 0, 100)).toEqual([]);
    expect(projectRailTicks([], DOC_HEIGHT, 100)).toEqual([]);
  });

  it("段按位置排序，输入乱序也一样", () => {
    const segments = projectRailTicks(
      [tickOf(300, 60, "added", 10), tickOf(40, 60, "modified", 3)],
      DOC_HEIGHT,
      100
    );
    expect(segments.map((segment) => segment.line)).toEqual([3, 10]);
  });
});

describe("文案与比较", () => {
  it("三种类别各说各的事：被删掉的语气与正文里的不同", () => {
    mount(changesOf([]));
    const at = (kind: RailTick["kind"], line: number) => ({ ...tickOf(0, 0, kind, line), element: block(0) });
    expect(railSegmentLabel(at("added", 3))).toBe("Go to added lines near line 3");
    expect(railSegmentLabel(at("modified", 7))).toBe("Go to changed lines near line 7");
    expect(railSegmentLabel(at("removed", 3))).toBe("Removed content after line 3");
    expect(railSegmentLabel(at("removed", 0))).toBe("Removed content before the first line");
  });

  it("railSegmentsEqual 认字段也认元素引用", () => {
    mount(changesOf([]));
    const element = block(0);
    const one = [{ ...tickOf(10, 20, "added", 3), element }];
    const same = [{ top: 10, height: 20, kind: "added" as const, line: 3, element }];
    expect(railSegmentsEqual(one, same)).toBe(true);
    expect(railSegmentsEqual(one, [])).toBe(false);
    expect(railSegmentsEqual(one, [{ ...same[0]!, height: 21 }])).toBe(false);
    expect(railSegmentsEqual(one, [{ ...same[0]!, element: document.createElement("i") }])).toBe(
      false
    );
  });
});

describe("夹具自身的底线", () => {
  it("源行属性确实是 0:0 / 2:2 / 4:7 / 9:9（行号注释没写骗人）", () => {
    mount(changesOf([]));
    expect(
      [0, 1, 2, 3].map((index) => block(index).getAttribute(SOURCE_RANGE_ATTRIBUTE))
    ).toEqual(["0:0", "2:2", "4:7", "9:9"]);
  });
});
