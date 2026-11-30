/**
 * 修订版改动标记在浏览器里的真实形态（ARC-002 §12.4 / ARC-004 §9.4，0.14.0）。
 *
 * jsdom 里的单测（change-marks / markdown-content / change-summary）证不了这三类事实：
 * 1. **样式真的画出来了**：jsdom 不做层叠也不解析 `:is()`，`+ / ~` 那个伪元素与左沿
 *    色条只有在真浏览器里量得到；
 * 2. **行装饰落在真行上**：`.cm-line` 由 CodeMirror 在真实布局下生成，行号偏移算错
 *    只有这里能看出来（把标记画到隔壁行，比不画更坏）；
 * 3. **切回普通文档不留陈旧标记**：这条要走完整协议链路（`document.update` →
 *    strict 校验 → 独立 marks effect），任何一环偷懒都会在这里露形。
 *
 * 载荷由夹具的 `load / update` 直接交出：`changes` 是 Host 侧 diff 算出来的结果，
 * 夹具不重算第二份，否则测的就是测试自己的算法了。
 */
import { expect, test, type Page } from "@playwright/test";
import type { DocumentChanges } from "@readora/contracts";
import { openReader } from "../helpers/reader";

/**
 * 一份带代码块的正文，行号是这套夹具的全部价值：
 * `H1 0:0 / P 2:2 / DIV 4:8 / P 10:10`，代码正文是文件的第 5、6、7 行。
 */
const REVISION_DOC = [
  "# Revision", // 0
  "", // 1
  "Added paragraph.", // 2
  "", // 3
  "```ts", // 4
  "const a = 1;", // 5
  "const b = 2;", // 6
  "const c = 3;", // 7
  "```", // 8
  "", // 9
  "Unchanged tail.", // 10
  ""
].join("\n");

const CHANGES: DocumentChanges = {
  baseRef: "HEAD~1",
  truncated: false,
  blocks: [
    { startLine: 2, endLine: 2, kind: "added" },
    { startLine: 6, endLine: 6, kind: "modified" }
  ],
  removed: [{ afterLine: 2, count: 1, preview: ["Removed paragraph."] }]
};

const TRANSPARENT = ["transparent", "rgba(0, 0, 0, 0)"];

/** 顶层被标记的块，连同它们的实测外观一起交出。 */
interface MarkedBlock {
  tag: string;
  kind: string;
  borderStyle: string;
  borderWidth: string;
  borderColor: string;
  boxShadow: string;
  sign: string;
  inner: number;
}

function markedBlocks(page: Page): Promise<MarkedBlock[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("[data-readora-change]")].map((node) => {
      const style = getComputedStyle(node);
      return {
        tag: node.tagName,
        kind: node.getAttribute("data-readora-change") ?? "",
        borderStyle: style.borderLeftStyle,
        borderWidth: style.borderLeftWidth,
        borderColor: style.borderLeftColor,
        boxShadow: style.boxShadow,
        sign: getComputedStyle(node, "::before").content,
        // 块内节点不该被写上标记：源行属性只标顶层块，落点也只该在顶层。
        inner: node.querySelectorAll("[data-readora-change]").length
      };
    })
  );
}

/** 等代码块被懒挂载成编辑器（与 code-editor.spec.ts 同一道门槛）。 */
async function mountCodeBlock(page: Page): Promise<void> {
  await page.locator(".readora-code-block").scrollIntoViewIfNeeded();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document
            .querySelector(".readora-code-block")
            ?.getAttribute("data-readora-code-editor-state") ?? ""
      )
    )
    .toBe("mounted");
}

test.describe("修订版改动标记", () => {
  test("块级标记画在顶层块上：段落给符号，代码块给内描边", async ({ page }) => {
    await openReader(page, { text: REVISION_DOC, version: 0, changes: CHANGES });

    const marked = await markedBlocks(page);
    expect(marked).toHaveLength(2);
    const [paragraph, code] = marked as [MarkedBlock, MarkedBlock];

    expect(paragraph.tag).toBe("P");
    expect(paragraph.kind).toBe("added");
    expect(paragraph.borderStyle).toBe("solid");
    expect(paragraph.borderWidth).toBe("3px");
    expect(TRANSPARENT).not.toContain(paragraph.borderColor);
    // 伪元素里的加号是「这一段是新的」的可见符号；它不进 textContent，所以不影响搜索计数。
    expect(paragraph.sign).toBe('"+"');
    expect(paragraph.inner).toBe(0);

    // 代码块的外框是一整圈 hairline（0.7.0 定下的形态），标记走内描边不改盒模型。
    expect(code.tag).toBe("DIV");
    expect(code.kind).toBe("modified");
    expect(code.borderWidth).toBe("1px");
    expect(code.boxShadow).toContain("inset");
    expect(code.sign).toBe("none");
  });

  test("取色全走 Token：换主题不需要重建正文", async ({ page }) => {
    await openReader(page, { text: REVISION_DOC, version: 0, changes: CHANGES });
    const before = (await markedBlocks(page))[0]?.borderColor ?? "";
    expect(before).not.toBe("");

    await page.evaluate(() => window.__readora.setTheme("dark"));
    await expect
      .poll(async () => (await markedBlocks(page))[0]?.borderColor ?? "")
      .not.toBe(before);

    // 标记本身不跟着重排：DOM 还是那两个块，属性也还是那两条。
    const marked = await markedBlocks(page);
    expect(marked.map((item) => item.kind)).toEqual(["added", "modified"]);
  });

  test("行级标记落在真代码行上：改的是第 6 行，画的就是那一行", async ({ page }) => {
    await openReader(page, { text: REVISION_DOC, version: 0, changes: CHANGES });
    await mountCodeBlock(page);

    const lines = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>(".readora-code-block .cm-line")].map((node) => ({
        text: node.textContent ?? "",
        marked: node.classList.contains("readora-code-line--modified"),
        added: node.classList.contains("readora-code-line--added"),
        background: getComputedStyle(node).backgroundColor,
        shadow: getComputedStyle(node).boxShadow
      }))
    );

    expect(lines).toHaveLength(3);
    expect(lines.map((line) => line.marked)).toEqual([false, true, false]);
    expect(lines[1]?.text).toBe("const b = 2;");
    expect(TRANSPARENT).not.toContain(lines[1]?.background ?? "");
    expect(lines[1]?.shadow).toContain("inset");
    // 静态视图仍在（搜索唯一的文本源），行级标记没有把它挤掉。
    await expect(page.locator(".readora-code-block .readora-code-pre")).toBeAttached();
  });

  test("摘要条给出计数与删除清单，点开看得见旧内容", async ({ page }) => {
    await openReader(page, { text: REVISION_DOC, version: 0, changes: CHANGES });

    const summary = page.locator(".readora-change-summary");
    await expect(summary).toBeVisible();
    await expect(summary.locator(".readora-change-counts")).toHaveText(
      "1 added · 1 modified · 1 removed vs HEAD~1"
    );
    await expect(summary.locator(".readora-change-removed")).toHaveCount(0);

    await summary.locator(".readora-change-toggle").click();
    await expect(summary.locator(".readora-change-toggle")).toHaveAttribute("aria-expanded", "true");
    await expect(summary.locator(".readora-change-removed-preview")).toHaveText("Removed paragraph.");
    await expect(summary.locator(".readora-change-removed-position")).toHaveText("after line 3");
  });

  test("切回普通文档：标记与摘要条一起消失，正文不误伤", async ({ page }) => {
    await openReader(page, { text: REVISION_DOC, version: 0, changes: CHANGES });
    await expect(page.locator("[data-readora-change]")).toHaveCount(2);

    // 正文一字未改、版本进一格、changes 不再带：render effect 会短路，靠 marks effect 收尾。
    await page.evaluate((input) => window.__readora.update(input), {
      text: REVISION_DOC,
      version: 1
    });

    await expect(page.locator("[data-readora-change]")).toHaveCount(0);
    await expect(page.locator(".readora-change-summary")).toHaveCount(0);
    await expect(page.locator(".readora-document p").first()).toHaveText("Added paragraph.");
  });

  test("普通文档不带 changes：一条标记都不会出现", async ({ page }) => {
    await openReader(page, { text: REVISION_DOC });

    await expect(page.locator("[data-readora-change]")).toHaveCount(0);
    await expect(page.locator(".readora-change-summary")).toHaveCount(0);
    await expect(page.locator(".readora-code-line--added")).toHaveCount(0);
  });
});
