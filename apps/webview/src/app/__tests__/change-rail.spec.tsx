/**
 * 改动轨组件测试（IMP-001 §14 Component Test，PRD-003 §17.4 / ARC-005 §7.5）。
 *
 * 位置算法在 `content/__tests__/change-rail.spec.ts` 里逐条钉过，这里只验装配：
 * 1. **量得到就画、量不到就不画**：正文容器缺席、几何全零时轨上不该有段；
 * 2. **内联写的是轨道像素**：`top` / `height` 来自注入的假布局与假轨高度；
 * 3. **点击走正文同一套定位**：`scrollIntoView` + `block: "start"`，节点被重写掉后
 *    不跳（陈旧段不能把正文拽到不存在的位置）。
 *
 * 真实布局 jsdom 给不了，所以几何一律从注入点进来；「轨与正文误差 < 2px」这类
 * 结论属于浏览器级取证（`tests/e2e/change-rail.spec.ts`），单测里装不出来。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { act } from "react";
import { renderMarkdown } from "@readora/markdown-core";
import type { DocumentChanges } from "@readora/contracts";
import { applyChangeMarks } from "../../content/change-marks";
import { ChangeRail, RAIL_CLASS, TICK_CLASS } from "../ChangeRail";
import type { RailMeasure } from "../../content/change-rail";
import type { SizeObserverFactory, SizeObserverHandle } from "../../content/viewport";

const DOCUMENT_URI = "git:/vault/notes/git.md?ref=HEAD~1";
const DOC_HEIGHT = 400;
const TRACK_HEIGHT = 200;

const TEXT = [
  "# Title", // 0
  "", // 1
  "intro paragraph", // 2
  "", // 3
  "last paragraph", // 4
  ""
].join("\n");

/** 三块的假布局：H1 0/40、P 40/60、P 200/60（文档像素）。
 *
 * 两个被标亮的块刻意不相邻：相邻块在轨道上本来就该并成一段（文档里它们之间
 * 没有间隙），想要两段就得真的有间隙 —— 这本身也是本层的一条口径。 */
const LAYOUT: RailMeasure[] = [
  { top: 0, height: 40 },
  { top: 40, height: 60 },
  { top: 200, height: 60 }
];

let layout = LAYOUT;
const measure = (element: Element): RailMeasure => {
  const root = element.parentElement;
  const index = root ? Array.from(root.children).indexOf(element) : -1;
  return layout[index] ?? { top: 0, height: 0 };
};

const syncRaf = (callback: () => void): number => {
  callback();
  return 1;
};

function changesOf(removed: DocumentChanges["removed"] = []): DocumentChanges {
  return {
    baseRef: "HEAD~1",
    truncated: false,
    blocks: [
      { startLine: 2, endLine: 2, kind: "added" },
      { startLine: 4, endLine: 4, kind: "modified" }
    ],
    removed
  };
}

function mountContent(): HTMLElement {
  const container = document.createElement("div");
  container.className = "readora-document";
  container.innerHTML = renderMarkdown({
    documentId: DOCUMENT_URI,
    documentUri: DOCUMENT_URI,
    version: 0,
    text: TEXT
  }).html;
  document.body.append(container);
  applyChangeMarks(container, changesOf());
  return container;
}

interface FakeObserver {
  factory: SizeObserverFactory;
  fire(): void;
  observed: Element[];
  disconnected(): boolean;
}

/** 假尺寸观察器：把组件传进来的回调接出来，用例就能手动「响一次」。 */
function sizeObserverOf(): FakeObserver {
  let callback: (() => void) | null = null;
  const observed: Element[] = [];
  let disconnected = false;
  return {
    observed,
    fire: () => callback?.(),
    disconnected: () => disconnected,
    factory: (next: () => void): SizeObserverHandle => {
      callback = next;
      return {
        observe: (element: Element) => {
          disconnected = false;
          observed.push(element);
        },
        disconnect: () => {
          disconnected = true;
          observed.length = 0;
        }
      };
    }
  };
}

function tickElements(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(`.${RAIL_CLASS} .${TICK_CLASS}`));
}

beforeEach(() => {
  layout = LAYOUT;
  // jsdom 不排版：把两处读数钉成常量，注入的假布局才有唯一的解释。
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => TRACK_HEIGHT
  });
  for (const node of [document.documentElement, document.body]) {
    Object.defineProperty(node, "scrollHeight", { configurable: true, value: DOC_HEIGHT });
  }
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  layout = LAYOUT;
});

describe("段的渲染", () => {
  it("标记块 + 删除段一起上轨，位置写内联", () => {
    mountContent();
    const { container } = render(
      <ChangeRail
        changes={changesOf([{ afterLine: -1, count: 1, preview: ["gone"] }])}
        version={0}
        options={{ measure, raf: syncRaf, caf: () => undefined }}
      />
    );

    const rail = container.querySelector<HTMLElement>(`.${RAIL_CLASS}`);
    const ticks = Array.from(rail?.querySelectorAll<HTMLElement>(`.${TICK_CLASS}`) ?? []);
    expect(rail?.getAttribute("data-readora-rail-count")).toBe("3");
    expect(ticks.map((tick) => tick.getAttribute("data-readora-rail-kind"))).toEqual([
      "removed",
      "added",
      "modified"
    ]);
    // 40/400 → 20px、60/400 → 30px；removed 兜到最小高度。
    expect(ticks[1]?.style.top).toBe("20px");
    expect(ticks[1]?.style.height).toBe("30px");
    expect(ticks[0]?.style.top).toBe("0px");
  });

  it("每段自带人读的说明，且不进 tab 序列", () => {
    mountContent();
    render(
      <ChangeRail changes={changesOf()} version={0} options={{ measure, raf: syncRaf, caf: () => undefined }} />
    );
    const [first, second] = tickElements();
    expect(first?.getAttribute("aria-label")).toBe("Go to added lines near line 3");
    expect(first?.getAttribute("title")).toBe(first?.getAttribute("aria-label"));
    expect(second?.getAttribute("aria-label")).toBe("Go to changed lines near line 5");
    expect(first?.tabIndex).toBe(-1);
    const rail = document.querySelector<HTMLElement>(`.${RAIL_CLASS}`);
    expect(rail?.getAttribute("role")).toBe("group");
    expect(rail?.getAttribute("aria-label")).toBe("Change positions in this revision");
  });

  it("正文容器还没出现 → 一段都不画，也不抛", () => {
    const { container } = render(
      <ChangeRail changes={changesOf()} version={0} options={{ measure, raf: syncRaf, caf: () => undefined }} />
    );
    expect(container.querySelector(`.${TICK_CLASS}`)).toBeNull();
    expect(container.querySelector<HTMLElement>(`.${RAIL_CLASS}`)?.getAttribute("data-readora-rail-count")).toBe(
      "0"
    );
  });

  it("文档量不到高度 → 空轨（宁可不标不猜）", () => {
    mountContent();
    Object.defineProperty(document.documentElement, "scrollHeight", {
      configurable: true,
      value: 0
    });
    const { container } = render(
      <ChangeRail changes={changesOf()} version={0} options={{ measure, raf: syncRaf, caf: () => undefined }} />
    );
    expect(container.querySelector(`.${TICK_CLASS}`)).toBeNull();
  });
});

describe("重算时机", () => {
  it("尺寸观察器一响就跟着新布局重算（懒挂载的图片与图表靠这一条）", () => {
    const content = mountContent();
    const observer = sizeObserverOf();
    render(
      <ChangeRail
        changes={changesOf()}
        version={0}
        options={{ measure, raf: syncRaf, caf: () => undefined, sizeObserver: observer.factory }}
      />
    );
    // 正文容器与 body 都要盯：摘要条展开只改 body 的高度，块起点因此整体下移。
    expect(observer.observed).toContain(content);
    expect(observer.observed).toContain(document.body);
    expect(tickElements()[0]?.style.top).toBe("20px");

    layout = [
      { top: 0, height: 40 },
      { top: 140, height: 60 },
      { top: 200, height: 60 }
    ];
    // 不 fire 就还是旧数字：重算确实只挂在观察器这一条路径上。
    expect(tickElements()[0]?.style.top).toBe("20px");
    // 观察器回调是浏览器发的，不在 React 的 act 事务里：不包一层就看不到重渲染。
    act(() => {
      observer.fire();
    });
    expect(tickElements()[0]?.style.top).toBe("70px");
  });

  it("相邻的改动块在轨上并成一段（它们之间本来就没有间隙）", () => {
    mountContent();
    layout = [
      { top: 0, height: 40 },
      { top: 40, height: 60 },
      { top: 100, height: 60 }
    ];
    const { container } = render(
      <ChangeRail changes={changesOf()} version={0} options={{ measure, raf: syncRaf, caf: () => undefined }} />
    );
    const ticks = Array.from(container.querySelectorAll<HTMLElement>(`.${TICK_CLASS}`));
    expect(ticks).toHaveLength(1);
    // 并出来的一段覆盖两块的实际范围：40–160 文档像素 → 20–80 轨道像素。
    expect(ticks[0]?.style.top).toBe("20px");
    expect(ticks[0]?.style.height).toBe("60px");
    // 类别保留信息量更大的那一个（modified 盖过 added）。
    expect(ticks[0]?.getAttribute("data-readora-rail-kind")).toBe("modified");
  });

  it("环境没有 ResizeObserver 时退回版本与窗口尺寸两条路径", () => {
    // 不注入 factory：jsdom 本来就没 `ResizeObserver`，首帧仍必须量得到段。
    mountContent();
    const { container } = render(
      <ChangeRail changes={changesOf()} version={0} options={{ measure, raf: syncRaf, caf: () => undefined }} />
    );
    expect(container.querySelectorAll(`.${TICK_CLASS}`)).toHaveLength(2);
  });

  it("版本推进重算一次，卸载退订 resize 并断开观察器", () => {
    mountContent();
    const observer = sizeObserverOf();
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const options = {
      measure,
      raf: syncRaf,
      caf: () => undefined,
      sizeObserver: observer.factory
    };
    const { rerender, unmount } = render(<ChangeRail changes={changesOf()} version={0} options={options} />);
    expect(tickElements()).toHaveLength(2);

    rerender(<ChangeRail changes={changesOf()} version={1} options={options} />);
    expect(tickElements()).toHaveLength(2);

    unmount();
    expect(observer.disconnected()).toBe(true);
    expect(removeSpy.mock.calls.some(([type]) => type === "resize")).toBe(true);
    removeSpy.mockRestore();
  });
});

describe("点击跳转", () => {
  function target(): HTMLElement {
    const root = document.querySelector<HTMLElement>(".readora-document");
    return Array.from(root?.children ?? [])[1] as HTMLElement;
  }

  it("落在块上，走 CSS 预留而不是自己算像素", () => {
    mountContent();
    const element = target();
    const scroll = vi.fn();
    element.scrollIntoView = scroll;
    render(
      <ChangeRail changes={changesOf()} version={0} options={{ measure, raf: syncRaf, caf: () => undefined }} />
    );

    fireEvent.click(tickElements()[0] as HTMLElement);
    expect(scroll).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
  });

  it("用户要求减少动态效果时降级为即时", () => {
    mountContent();
    const element = target();
    const scroll = vi.fn();
    element.scrollIntoView = scroll;
    // jsdom 默认没有 `matchMedia`（因此上面的默认路径走的是「不减弱」），这里补一个真的。
    const previous = window.matchMedia;
    window.matchMedia = (() => ({ matches: true })) as unknown as Window["matchMedia"];
    try {
      render(
        <ChangeRail changes={changesOf()} version={0} options={{ measure, raf: syncRaf, caf: () => undefined }} />
      );
      fireEvent.click(tickElements()[0] as HTMLElement);
      expect(scroll).toHaveBeenCalledWith({ behavior: "auto", block: "start" });
    } finally {
      window.matchMedia = previous;
    }
  });

  it("段指的那一块已经被重写掉 → 按了不跳", () => {
    mountContent();
    const element = target();
    const scroll = vi.fn();
    element.scrollIntoView = scroll;
    render(
      <ChangeRail changes={changesOf()} version={0} options={{ measure, raf: syncRaf, caf: () => undefined }} />
    );

    element.remove();
    fireEvent.click(tickElements()[0] as HTMLElement);
    expect(scroll).not.toHaveBeenCalled();
  });
});
