/**
 * 改动摘要条测试（IMP-001 §14 Component Test，ARC-005 §7.5 / ARC-004 §9.5）。
 *
 * 这条组件要证的三件事都不在正文标记那边：
 * 1. **删除内容有了出口** —— 被删的行在 DOM 里没有落点，只能由清单承载；
 * 2. **基序换算只发生一次** —— `afterLine` 是 0 基，给人读的行号是 1 基，
 *    组件负责这次 +1，正文标记那边一次都不做；
 * 3. **旧版文本不进渲染器** —— preview 里写 `<script>` 也只会以字面量出现。
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import type { DocumentChanges } from "@readora/contracts";
import { ChangeSummary } from "../ChangeSummary";

function changesOf(
  blocks: DocumentChanges["blocks"],
  removed: DocumentChanges["removed"] = [],
  overrides: Partial<Pick<DocumentChanges, "baseRef" | "truncated">> = {}
): DocumentChanges {
  return {
    baseRef: overrides.baseRef ?? "HEAD",
    truncated: overrides.truncated ?? false,
    blocks,
    removed
  };
}

function countsText(container: HTMLElement): string {
  return container.querySelector(".readora-change-counts")?.textContent ?? "";
}

afterEach(() => {
  cleanup();
});

describe("计数文案", () => {
  it("三类计数按行数给出，并说明与哪一版相比", () => {
    const { container } = render(
      <ChangeSummary
        changes={changesOf(
          [
            { startLine: 0, endLine: 2, kind: "added" },
            { startLine: 5, endLine: 5, kind: "modified" }
          ],
          [
            { afterLine: 2, count: 4, preview: ["a", "b", "c", "d"] },
            { afterLine: -1, count: 2, preview: ["x", "y"] }
          ]
        )}
      />
    );

    expect(countsText(container)).toBe("3 added · 1 modified · 6 removed vs HEAD");
  });

  it("零值的类别不出现在文案里", () => {
    const { container } = render(
      <ChangeSummary
        changes={changesOf([], [{ afterLine: 1, count: 2, preview: ["a", "b"] }], {
          baseRef: "HEAD~1"
        })}
      />
    );

    const text = countsText(container);
    expect(text).toBe("2 removed vs HEAD~1");
    expect(text).not.toContain("added");
    expect(text).not.toContain("modified");
  });

  it("这一版没动过行也要说明，而不是整条消失", () => {
    const { container } = render(<ChangeSummary changes={changesOf([], [], { baseRef: "a1b2c3d" })} />);

    expect(countsText(container)).toBe("No line changes vs a1b2c3d");
    // 没有可展开的内容就不给按钮：一个点开是空的开关只会误导。
    expect(container.querySelector(".readora-change-toggle")).toBeNull();
  });

  it("truncated 既进文案也进属性：样式与取证共用一个口径", () => {
    const { container } = render(
      <ChangeSummary
        changes={changesOf([{ startLine: 2, endLine: 2, kind: "added" }], [], {
          truncated: true
        })}
      />
    );

    expect(countsText(container)).toContain("(partial)");
    expect(container.querySelector(".readora-change-summary")?.getAttribute("data-readora-change-truncated")).toBe("true");
  });
});

describe("删除清单", () => {
  it("默认折叠，点开才列删除块", () => {
    const { container } = render(
      <ChangeSummary
        changes={changesOf([{ startLine: 3, endLine: 3, kind: "modified" }], [
          { afterLine: 2, count: 1, preview: ["旧内容"] }
        ])}
      />
    );
    const toggle = container.querySelector<HTMLButtonElement>(".readora-change-toggle");
    if (!toggle) {
      throw new Error("change toggle missing");
    }

    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".readora-change-removed")).toBeNull();
    expect(toggle.textContent).toBe("1 removed block");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(".readora-change-removed-preview")?.textContent).toBe("旧内容");
  });

  it("位置文案做 0 基到 1 基的换算，文首单独成话", () => {
    const { container } = render(
      <ChangeSummary
        changes={changesOf(
          [{ startLine: 9, endLine: 9, kind: "added" }],
          [
            { afterLine: -1, count: 1, preview: ["开头删掉的一行"] },
            { afterLine: 2, count: 1, preview: ["中段删掉的一行"] }
          ]
        )}
      />
    );
    fireEvent.click(container.querySelector(".readora-change-toggle") as HTMLButtonElement);
    const positions = [...container.querySelectorAll(".readora-change-removed-position")].map(
      (item) => item.textContent
    );

    expect(positions).toEqual(["before the first line", "after line 3"]);
  });

  it("preview 被上限截掉时补一句还剩多少行", () => {
    const { container } = render(
      <ChangeSummary
        changes={changesOf([], [{ afterLine: 0, count: 4, preview: ["a", "b"] }])}
      />
    );
    fireEvent.click(container.querySelector(".readora-change-toggle") as HTMLButtonElement);

    expect(container.querySelector(".readora-change-removed-more")?.textContent).toBe("2 more lines");
    // 清单只列 preview 交出的行数，不按 count 编造内容。
    expect(container.querySelector(".readora-change-removed-preview")?.textContent).toBe("a\nb");
  });

  it("旧版文本按字面显示：不进渲染器也就没有 script", () => {
    const hostile = '<script>alert(1)</script> **bold**';
    const { container } = render(
      <ChangeSummary changes={changesOf([], [{ afterLine: 0, count: 1, preview: [hostile] }])} />
    );
    fireEvent.click(container.querySelector(".readora-change-toggle") as HTMLButtonElement);
    const preview = container.querySelector(".readora-change-removed-preview");

    expect(container.querySelector("script")).toBeNull();
    expect(preview?.textContent).toBe(hostile);
    // 加粗语法也不该变成 <strong>：这段是旧版裸文本，不是正文。
    expect(preview?.querySelector("strong")).toBeNull();
  });
});
