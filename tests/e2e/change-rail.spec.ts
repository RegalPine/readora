/**
 * 改动轨在浏览器里的真实形态（PRD-003 §17.4～§17.5 / ARC-005 §7.5 / ARC-002 §12.4，0.14.0）。
 *
 * 这一条完全不能由单测代劳：jsdom 里 `scrollHeight` 恒为 0、rect 恒为空、
 * `::before` 的宽度与 `position: fixed` 都不参与层叠。只有真浏览器能回答
 * 「轨上的段是不是真的指着那一块」，而这恰恰是这条轨唯一的存在理由 ——
 * 位置画偏比不画更坏（读者会去错的那一段找改动）。
 *
 * 取证四件事：
 * 1. **位置同源**：把轨道读数换算回文档像素，与被标亮块的实测文档位置逐段对齐；
 * 2. **画得出来**：可见条 4px、有实色、轨道 fixed 且不吞正文的点击；
 * 3. **点得中、跳得对**：命中区上下各外扩 3px，点击把目标块送到顶部预留线附近；
 * 4. **跟着内容长**：展开摘要条（正文之前的东西变高）之后仍然对得上。
 */
import { expect, test, type Page } from "@playwright/test";
import type { DocumentChanges } from "@readora/contracts";
import { longDoc, nextFrame, openReader } from "../helpers/reader";

/**
 * `longDoc` 的行号是算得出来的：H1 0、intro 2，第 i 节（0 基）标题在 `4+4i`、
 * 正文在 `6+4i`。改动挑三处分散的段落，轨上的段因此不会被合并逻辑搅在一起。
 */
const LINE = (section: number): number => 6 + 4 * section;

const CHANGES: DocumentChanges = {
  baseRef: "HEAD~1",
  truncated: false,
  blocks: [
    { startLine: 2, endLine: 2, kind: "added" },
    { startLine: LINE(2), endLine: LINE(2), kind: "modified" },
    { startLine: LINE(8), endLine: LINE(8), kind: "added" }
  ],
  removed: [{ afterLine: LINE(5), count: 2, preview: ["Old section six line.", "Second line."] }]
};

/** 一段轨道刻度的文档坐标读数，连同它该指着的那一块。 */
interface TickEvidence {
  kind: string;
  line: number;
  /** 由轨道像素换算回文档像素的位置（相对文档顶）。 */
  docTop: number;
  /** 同一行号那一块实测的文档位置；对不上号时为 null。 */
  blockTop: number | null;
  blockBottom: number | null;
}

function tickEvidence(page: Page): Promise<TickEvidence[]> {
  return page.evaluate(() => {
    const rail = document.querySelector<HTMLElement>(".readora-change-rail");
    if (!rail) {
      return [];
    }
    const track = rail.getBoundingClientRect();
    const scrollHeight = document.scrollingElement?.scrollHeight ?? 0;
    const blocks = [...document.querySelectorAll<HTMLElement>(".readora-document > *")];
    return [...rail.querySelectorAll<HTMLElement>(".readora-rail-tick")].map((tick) => {
      const rect = tick.getBoundingClientRect();
      const line = Number(tick.dataset.readoraRailLine ?? "-1");
      // 与轨上 `line` 同一基序：那是给人读的 1 基行号，源行属性是 0 基。
      const block = blocks.find((node) => {
        const start = Number((node.getAttribute("data-readora-source-range") ?? "-1").split(":")[0]);
        return start === line - 1;
      });
      const box = block?.getBoundingClientRect();
      return {
        kind: tick.dataset.readoraRailKind ?? "",
        line,
        docTop: ((rect.top - track.top) / track.height) * scrollHeight,
        blockTop: box ? box.top + window.scrollY : null,
        blockBottom: box ? box.bottom + window.scrollY : null
      };
    });
  });
}

/** 轨上刻度的外观与层级。 */
function railStyle(page: Page): Promise<Record<string, string | number>> {
  return page.evaluate(() => {
    const rail = document.querySelector<HTMLElement>(".readora-change-rail");
    const tick = rail?.querySelector<HTMLElement>(".readora-rail-tick");
    if (!rail || !tick) {
      return {};
    }
    const before = getComputedStyle(tick, "::before");
    return {
      position: getComputedStyle(rail).position,
      railPointerEvents: getComputedStyle(rail).pointerEvents,
      tickPointerEvents: getComputedStyle(tick).pointerEvents,
      railWidth: getComputedStyle(rail).width,
      barWidth: before.width,
      barColor: before.backgroundColor,
      tickTabIndex: tick.tabIndex
    };
  });
}

test.describe("修订改动轨", () => {
  test("轨上的段指着正文里那一块：换算回文档坐标误差 < 2px", async ({ page }) => {
    await openReader(page, { text: longDoc(12), version: 0, changes: CHANGES });
    await nextFrame(page);

    const ticks = await tickEvidence(page);
    // 三块标记 + 一处删除锚点，互不相邻 → 四段各画各的。
    expect(ticks.map((tick) => tick.kind)).toEqual(["added", "modified", "removed", "added"]);
    for (const tick of ticks) {
      expect(tick.blockTop, `line ${tick.line}`).not.toBeNull();
      if (tick.kind === "removed") {
        // 删除段画在锚点块的**尾部**（那些行原本紧跟在这一块之后）。
        expect(Math.abs(tick.docTop - (tick.blockBottom ?? 0))).toBeLessThan(2);
      } else {
        expect(Math.abs(tick.docTop - (tick.blockTop ?? 0))).toBeLessThan(2);
      }
    }
  });

  test("画得出来：可见条 4px、实色、fixed 且不吞正文的点击", async ({ page }) => {
    await openReader(page, { text: longDoc(12), version: 0, changes: CHANGES });
    await nextFrame(page);

    const style = await railStyle(page);
    expect(style.position).toBe("fixed");
    expect(style.railPointerEvents).toBe("none");
    expect(style.tickPointerEvents).toBe("auto");
    expect(style.railWidth).toBe("12px");
    expect(style.barWidth).toBe("4px");
    expect(style.tickTabIndex).toBe(-1);
    // 取色走状态色而不是透明：正文里的标记与轨上的段同一档颜色。
    expect(String(style.barColor)).not.toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
  });

  test("命中区大于可见条：段上下各 2px 内仍点得到，30px 外落到正文", async ({ page }) => {
    await openReader(page, { text: longDoc(12), version: 0, changes: CHANGES });
    await nextFrame(page);

    const hits = await page.evaluate(() => {
      const tick = document.querySelector<HTMLElement>(".readora-rail-tick");
      const rail = document.querySelector<HTMLElement>(".readora-change-rail");
      if (!tick || !rail) {
        return null;
      }
      const rect = tick.getBoundingClientRect();
      const x = rail.getBoundingClientRect().right - 6;
      const at = (dy: number): string =>
        document.elementFromPoint(x, rect.top + rect.height / 2 + dy)?.className ?? "(null)";
      return {
        center: at(0),
        above: at(-2),
        below: at(2),
        far: at(30)
      };
    });
    expect(hits).not.toBeNull();
    expect(String(hits?.center)).toContain("readora-rail-tick");
    expect(String(hits?.above)).toContain("readora-rail-tick");
    expect(String(hits?.below)).toContain("readora-rail-tick");
    expect(String(hits?.far)).not.toContain("readora-rail-tick");
  });

  test("点击一段就把正文送到那一块，落点在顶部预留线附近", async ({ page }) => {
    await openReader(page, { text: longDoc(12), version: 0, changes: CHANGES });
    await nextFrame(page);

    // 挑最下面那一段：它离视口最远，滚动没发生的话读数不会变。
    const ticks = page.locator(".readora-rail-tick");
    const target = ticks.nth(3);
    const line = Number(await target.getAttribute("data-readora-rail-line"));
    // 不用 `force`：命中区比可见条宽，但只有真点上去才算验过「用户点得到」（force
    // 会跳过稳定性与命中检查，刻度刚重算完就可能点在空处）。
    await target.click();

    const topOf = (): Promise<number> =>
      page.evaluate((wanted) => {
        const block = [...document.querySelectorAll<HTMLElement>(".readora-document > *")].find(
          (node) =>
            Number((node.getAttribute("data-readora-source-range") ?? "-1").split(":")[0]) ===
            wanted - 1
        );
        return block ? Math.round(block.getBoundingClientRect().top) : -1;
      }, line);

    // 平滑滚动要等它落定，「目标块在视口里的位置」是唯一可信的判据。
    await expect.poll(topOf, { timeout: 5_000 }).toBeLessThan(120);
    const top = await topOf();
    // `--readora-navigation-offset` 是 5rem = 80px：目标不该顶在视口最上沿（藏进
    // 顶栏与快速条底下），也不该还在视口下方（等于没跳）。
    expect(top).toBeGreaterThan(40);
    // 真的滚出去了：顶部那条刻度对应的位置早就离开视口了。
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(300);
  });

  test("展开摘要条（正文之前变高）后轨跟着重算，位置仍然对得上", async ({ page }) => {
    await openReader(page, { text: longDoc(12), version: 0, changes: CHANGES });
    await nextFrame(page);
    const before = await tickEvidence(page);

    await page.locator(".readora-change-toggle").click();
    await expect(page.locator(".readora-change-removed")).toBeVisible();
    await nextFrame(page);

    const after = await tickEvidence(page);
    expect(after).toHaveLength(before.length);
    // 正文整体下移，轨上的读数必须跟着走（差值超过一像素才算真的重算过）。
    expect(Math.abs(after[2]!.docTop - before[2]!.docTop)).toBeGreaterThan(1);
    for (const tick of after) {
      const expected =
        tick.kind === "removed" ? (tick.blockBottom ?? 0) : (tick.blockTop ?? 0);
      expect(Math.abs(tick.docTop - expected), `line ${tick.line}`).toBeLessThan(2);
    }
  });

  test("切回普通文档：整条轨消失，正文不误伤", async ({ page }) => {
    await openReader(page, { text: longDoc(12), version: 0, changes: CHANGES });
    await expect(page.locator(".readora-rail-tick")).toHaveCount(4);

    await page.evaluate((input) => window.__readora.update(input), {
      text: longDoc(12),
      version: 1
    });

    await expect(page.locator(".readora-change-rail")).toHaveCount(0);
    await expect(page.locator("[data-readora-change]")).toHaveCount(0);
    await expect(page.locator(".readora-document h2").first()).toBeVisible();
  });

  test("普通文档不带 changes：一条轨都不画", async ({ page }) => {
    await openReader(page, { text: longDoc(12) });
    await nextFrame(page);

    await expect(page.locator(".readora-change-rail")).toHaveCount(0);
  });
});
