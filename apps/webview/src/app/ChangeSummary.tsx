/**
 * 改动摘要条（ARC-005 §7.5；PRD-003 §17.3，0.14.0）。
 *
 * 正文上的 `data-readora-change` 只能标**还存在**的行。被删掉的内容在新版正文里
 * 没有对应的节点，无处落标记（ARC-002 §12.4），所以那部分事实只能由这条旁注承载：
 * 计数 + 可折叠的删除清单。它同时也是「标记是不是完整的」唯一的出口 ——
 * `truncated` 为真时 Host 只交出了前一部分改动，不说就等于撒谎。
 *
 * 三条不动的边界：
 * 1. **只读摘要，不参与判定**：这里的数字全部由 `countChangeLines` 从 `changes`
 *    现算，本层不再数一遍，也不与正文的标记数比大小 —— 两处各数一遍就会有
 *    两个「改了多少行」的口径。
 * 2. **删掉的内容按原样显示**，不做 Markdown 渲染也不高亮：`preview` 是旧版的裸文本，
 *    把它交给渲染器就等于让历史内容获得与正文同样的 DOM 权力（脚本、图片、链接）。
 * 3. **无改动也要出现**：`changes` 存在就说明 Host 确实比过两版，「相对 `HEAD~1`
 *    没有行变更」本身是用户要知道的事；留白会被读成功能坏了（同 DocumentHeader
 *    对空属性名单的处理口径）。
 *
 * 折叠交互与 `readora-diagnostic-bar` 同一套路：`aria-expanded` 给读屏器，
 * `aria-live="polite"` 让换文档时新数字被念出来但不打断当前朗读。
 */
import { useState } from "react";
import type { DocumentChanges } from "@readora/contracts";
import { countChangeLines } from "../content/change-marks";

export interface ChangeSummaryProps {
  changes: DocumentChanges;
}

/**
 * 删除块的位置文案。
 *
 * `afterLine` 是契约里的 0 基绝对行号，且语义是「这些行原本紧跟在哪一行之后」，
 * `-1` 表示文件最前。面向人的行号一律 1 基，所以这里 +1 —— 全仓只有两处做这一
 * 基序换算（另一处是 `content/change-rail.ts` 的 `railSegmentLabel`），因为它们是
 * **给人读**的，而 diff 与标记是**给 DOM 对**的。
 */
function positionLabel(afterLine: number): string {
  if (afterLine < 0) {
    return "before the first line";
  }
  return `after line ${afterLine + 1}`;
}

/** 计数文案：只念非零项，三项全零就说明这一版相对基线没动过行。 */
function summaryLabel(changes: DocumentChanges, counts: { added: number; modified: number; removed: number }): string {
  const parts: string[] = [];
  if (counts.added > 0) {
    parts.push(`${counts.added} added`);
  }
  if (counts.modified > 0) {
    parts.push(`${counts.modified} modified`);
  }
  if (counts.removed > 0) {
    parts.push(`${counts.removed} removed`);
  }
  const head = parts.length > 0 ? parts.join(" · ") : "No line changes";
  return `${head} vs ${changes.baseRef}${changes.truncated ? " (partial)" : ""}`;
}

export function ChangeSummary({ changes }: ChangeSummaryProps) {
  const [open, setOpen] = useState(false);
  const counts = countChangeLines(changes);
  const runs = changes.removed;

  return (
    <section
      className="readora-change-summary"
      aria-label="Changes in this revision"
      aria-live="polite"
      data-readora-change-truncated={changes.truncated ? "true" : "false"}
    >
      <p className="readora-change-counts">{summaryLabel(changes, counts)}</p>
      {runs.length > 0 ? (
        <>
          <button
            type="button"
            className="readora-change-toggle"
            aria-expanded={open}
            onClick={() => {
              setOpen((value) => !value);
            }}
          >
            {`${runs.length} removed block${runs.length === 1 ? "" : "s"}`}
          </button>
          {open ? (
            <ul className="readora-change-removed">
              {runs.map((run, index) => (
                <li
                  key={`${run.afterLine}-${index}`}
                  className="readora-change-removed-run"
                  data-readora-change-position={run.afterLine}
                >
                  <span className="readora-change-removed-position">{positionLabel(run.afterLine)}</span>
                  {/* 原文直出：这段文本不经过渲染器，历史内容不该拿到正文的 DOM 权力。 */}
                  <pre className="readora-change-removed-preview">{run.preview.join("\n")}</pre>
                  {run.count > run.preview.length ? (
                    <span className="readora-change-removed-more">
                      {`${run.count - run.preview.length} more line${run.count - run.preview.length === 1 ? "" : "s"}`}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
