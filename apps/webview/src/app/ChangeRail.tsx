/**
 * 改动轨组件（PRD-003 §17.4 / ARC-005 §7.5 / ARC-002 §12.4，0.14.0）。
 *
 * 位置计算全在 `content/change-rail.ts`，本层只做三件事：量轨道自己的像素高度、
 * 把测到的段写成绝对定位的按钮、点击时把正文送到那一块。判定与取色都不在这里
 * （取色归 CSS，见 `styles/markdown.css` 的改动轨一段）。
 *
 * 为什么挂在 `MarkdownContent` **之后**：块级标记是那一层在 effect 里写的，React 的
 * effect 按「子先于父、兄弟按序」冲刷，排在后面的本组件量到的才是已经打好标记的
 * DOM。换到前面就会量到上一版，于是轨道永远慢一格 —— 与 §12.4 那两条发射路径是
 * 同一类时序坑，位置不同而已。
 *
 * 什么时候重算：版本变化（含换文档）、窗口 resize、以及**正文容器或 body 的尺寸
 * 变化**。最后一条必须有：图片与图表是懒挂载的、代码块会被编辑器替换、摘要条展开
 * 会把它自己那几十像素塞进正文之前 —— 前两种撑高内容、第三种挪动内容起点，只盯
 * 版本号的 effect 三种都追不上。环境没有 `ResizeObserver` 时退回前两条（`viewport.ts`
 * 同一降级口径），短文档因此仍然正确，长文档只是不跟异步高度。
 *
 * 键盘与读屏：轨上的段是 `tabIndex={-1}` 的按钮。它画的是「位置」这份额外信息，
 * 而位置背后的事实另有权威（正文里的标记块、摘要条里的删除清单），所以不该在
 * 长文档上凭一条装饰性旁注插进几百个 tab 停靠点；`aria-label` 仍然给全，浏览模式
 * 读得到。要点到才跳的入口本来就有：目录与摘要条。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { DocumentChanges } from "@readora/contracts";
import {
  collectRailTicks,
  documentScrollHeight,
  projectRailTicks,
  railSegmentLabel,
  railSegmentsEqual,
  type RailMeasure,
  type RailSegment
} from "../content/change-rail";
import { documentRoot } from "../content/heading-query";
import { prefersReducedMotion } from "../content/heading-locator";
import {
  createLazySizeObserver,
  type SizeObserverFactory
} from "../content/viewport";

export const RAIL_CLASS = "readora-change-rail";
export const TICK_CLASS = "readora-rail-tick";

export interface ChangeRailOptions {
  doc?: Document;
  win?: Window;
  /** 注入点：单测把 rAF 换成同步执行（同 `useReadingProgress`）。 */
  raf?: (callback: () => void) => number;
  caf?: (handle: number) => void;
  sizeObserver?: SizeObserverFactory;
  /** 注入点：组件测试给假的块几何（jsdom 量不到布局，同 `collectRailTicks`）。 */
  measure?: (element: Element) => RailMeasure;
}

export interface ChangeRailProps {
  changes: DocumentChanges;
  /** 文档版本号：换文档与推进一格都要重测，否则旧位置会挂到新正文上。 */
  version: number;
  options?: ChangeRailOptions;
}

export function ChangeRail({ changes, version, options = {} }: ChangeRailProps) {
  const [segments, setSegments] = useState<RailSegment[]>([]);
  const railRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const doc = options.doc ?? document;
    const win = options.win ?? window;
    const rail = railRef.current;
    if (!rail) {
      return;
    }
    const observerFactory = options.sizeObserver ?? createLazySizeObserver;
    const raf =
      options.raf ??
      ((callback: () => void): number =>
        typeof win.requestAnimationFrame === "function"
          ? win.requestAnimationFrame(callback)
          : win.setTimeout(callback, 16));
    const caf =
      options.caf ??
      ((handle: number): void => {
        if (typeof win.cancelAnimationFrame === "function") {
          win.cancelAnimationFrame(handle);
        } else {
          win.clearTimeout(handle);
        }
      });

    const compute = (): void => {
      try {
        const root = documentRoot(doc);
        if (!root) {
          setSegments((current) => (current.length === 0 ? current : []));
          return;
        }
        const docHeight = documentScrollHeight(doc);
        const next = projectRailTicks(
          collectRailTicks(root, changes, { docHeight, win, measure: options.measure }),
          docHeight,
          rail.clientHeight
        );
        // 只有真的动了才 setState：异步撑高与 resize 风暴不该换成渲染风暴。
        setSegments((current) => (railSegmentsEqual(current, next) ? current : next));
      } catch {
        // 与导航层同一口径（ARC-007 §12）：量不出位置就丢掉这一次，正文照读。
      }
    };

    let frame = 0;
    const schedule = (): void => {
      if (frame !== 0) {
        return;
      }
      frame = raf(() => {
        frame = 0;
        compute();
      });
    };

    compute();
    win.addEventListener("resize", schedule);
    let observer: ReturnType<SizeObserverFactory> | null = null;
    try {
      observer = observerFactory(schedule);
    } catch {
      observer = null;
    }
    if (observer) {
      // 容器管内容撑高、body 管「正文之前的东西」变高（摘要条展开属于后者）。
      const watched = watchedTargets(doc);
      for (const target of watched) {
        observer.observe(target);
      }
    }

    return () => {
      win.removeEventListener("resize", schedule);
      observer?.disconnect();
      if (frame !== 0) {
        caf(frame);
      }
    };
    // changes 进依赖：宿主换了一条基线（版本未动而改动载荷换了）必须重测。
  }, [changes, version, options.doc, options.win, options.raf, options.caf, options.sizeObserver]);

  const jump = useCallback(
    (segment: RailSegment, win: Window | undefined): void => {
      // 快照可能已经过期：正文被重写掉的那一块不该还占着一条能点的轨。
      if (!segment.element.isConnected) {
        return;
      }
      if (typeof segment.element.scrollIntoView !== "function") {
        return;
      }
      // 顶部预留交给 CSS 的 `scroll-margin-top`（ARC-007 §5.4），与目录点击同一条机制：
      // 轨道起点用的就是同一个 `--readora-navigation-offset`，两者因此不会各说各话。
      segment.element.scrollIntoView({
        behavior: prefersReducedMotion(win) ? "auto" : "smooth",
        block: "start"
      });
    },
    []
  );

  const win = options.win ?? window;
  return (
    <div
      ref={railRef}
      className={RAIL_CLASS}
      role="group"
      aria-label="Change positions in this revision"
      data-readora-rail="changes"
      data-readora-rail-count={segments.length}
    >
      {segments.map((segment, index) => (
        <button
          key={`${segment.kind}-${segment.line}-${index}`}
          type="button"
          className={TICK_CLASS}
          tabIndex={-1}
          title={railSegmentLabel(segment)}
          aria-label={railSegmentLabel(segment)}
          data-readora-rail-kind={segment.kind}
          data-readora-rail-line={segment.line}
          style={{ top: `${segment.top}px`, height: `${segment.height}px` }}
          onClick={() => {
            jump(segment, win);
          }}
        />
      ))}
    </div>
  );
}

/** 观察对象：正文容器与 body（后者兜住正文**之前**那段带子的伸缩），去重避免挂两次。 */
function watchedTargets(doc: Document): Element[] {
  const root = documentRoot(doc);
  const body = doc.body ?? doc.documentElement;
  return root && root !== body ? [root, body] : [body];
}
