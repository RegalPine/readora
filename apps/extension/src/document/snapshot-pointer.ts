/**
 * 宿主虚拟文档的「源指针」解析（ARC-004 §9，0.13.3）。
 *
 * 背景：Qoder / VS Code 的会话编辑快照用 `chat-editing-snapshot-text-model:`
 * 这类**只在渲染进程里存在**的协议打开编辑器，并把真实文件的指针塞在查询串里：
 *
 * ```text
 * chat-editing-snapshot-text-model:/docs/adr/a.md?{"sessionId":"…","requestId":"…",
 *   "undoStop":"__aicoding_request_before_672","scheme":"file",
 *   "source":"file:///docs/adr/a.md"}
 * ```
 *
 * manifest 的 selector 已经把 `scheme` 限定成 `file`，但那条只约束「按文件名自动选
 * 编辑器」；宿主带显式 viewType 打开（沿用该文件上一次的编辑器、恢复会话）时不经过
 * 这层过滤，于是这类 URI 一定会落到 `resolveCustomEditor` 手里。0.13.2 及之前在这里
 * 直接抛 `DOCUMENT_UNREADABLE` —— 扩展进程没有该协议的文件系统，`workspace.fs` 读不到
 * 任何字节，宿主那边再补一条 `Assertion Failed` 的次生崩溃。
 *
 * 本模块只做一件事：**把指针解出来**，并且只承认「指向本地 Markdown」的指针。
 * 解不出（无查询串、非法 JSON、`git:`/`vscode-vfs:` 之类非本地源、非 md 扩展名）一律
 * 返回 `null`，让调用方保持原有的拒绝口径 —— 宁可少接管，不可多放行。
 *
 * 两条不变量，调用方依赖：
 * 1. 返回值只用于**取字节与算目录**，绝不顶替文档身份。身份仍是宿主给的那串 URI，
 *    否则快照页面会被当成 `file:` 文档，Edit 开关与写回归属一起失守（ARC-009 §7.2）。
 * 2. 指针来自宿主，不来自 Webview。`payload.documentUri` 一律不可用于授权这条规矩
 *    没有松动：会话归属比对（ARC-008 §16.1）在这里之前就用原始串做过平等校验。
 */
import * as vscode from "vscode";
import { isMarkdownPath } from "../commands/target";

/**
 * 查询串长度上限：正常指针形态不到 400 字符，超一个数量级就不是我们的夹具形态。
 * 解 JSON 前挡住，避免把宿主误塞的长查询串交给 `JSON.parse`。
 */
const POINTER_MAX_CHARS = 4_096;

function decodeOnce(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/**
 * 查询串的候选形态。
 *
 * 真实 vscode-uri 在 `Uri.parse` 时就把 query 百分号解码了，`uri.query` 拿到的是
 * 现成 JSON；而经 `URI.from(components)` 复活的 URI、以及本仓的 vscode 替身
 * （`__stubs__/vscode.ts` 不解码 query）给的仍是编码形态。两种都要认，且**先试原样**
 * —— 对已解码的串再解一次也会成功（`source` 里的二次编码被顺手剥掉），反过来则不行。
 */
function queryCandidates(query: string): string[] {
  const decoded = decodeOnce(query);
  return decoded === null || decoded === query ? [query] : [query, decoded];
}

/** 从一段（可能仍带百分号编码的）JSON 文本里取出本地 Markdown 源；不合口径返回 null。 */
function parsePointer(text: string): vscode.Uri | null {
  const trimmed = text.trim();
  // 指针形态是 JSON 对象；资源版本号那类 `?1-3` 查询串一律不必进解析器。
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return null;
  }
  let record: unknown;
  try {
    record = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof record !== "object" || record === null || Array.isArray(record)) {
    return null;
  }
  const { source, scheme } = record as { source?: unknown; scheme?: unknown };
  // `scheme` 是宿主对源文档协议的自述：与 `source` 冲突时以它为准直接拒绝。
  if (typeof scheme === "string" && scheme !== "file") {
    return null;
  }
  if (typeof source !== "string" || source.length === 0) {
    return null;
  }
  let parsed: vscode.Uri;
  try {
    parsed = vscode.Uri.parse(source);
  } catch {
    return null;
  }
  if (parsed.scheme !== "file" || !parsed.path.startsWith("/")) {
    return null;
  }
  if (!isMarkdownPath(parsed.fsPath)) {
    return null;
  }
  // query / fragment 不参与字节读取与目录计算：留下它们会让 `textDocuments` 的
  // 全等查找与缓存键各多一种形状，而语义一个都没多。
  return parsed.with({ query: "", fragment: "" });
}

/**
 * 虚拟文档 URI → 它所代表的那篇本地 Markdown；不是这类形态一律 `null`。
 * `file:` 自身直接返回 `null`（它不需要指针，也就没有「解错」这一步）。
 */
export function snapshotSourceUri(uri: vscode.Uri): vscode.Uri | null {
  if (uri.scheme === "file" || uri.query.length === 0) {
    return null;
  }
  if (uri.query.length > POINTER_MAX_CHARS) {
    return null;
  }
  for (const candidate of queryCandidates(uri.query)) {
    const source = parsePointer(candidate);
    if (source) {
      return source;
    }
  }
  return null;
}

/**
 * 「这篇文档落在本地文件系统的哪里」：`file:` 原样，快照指针换成它的源，
 * 其余虚拟协议保持原样（于是下游的 `scheme !== "file"` 判定照旧把它们拒掉）。
 */
export function localDocumentUri(uri: vscode.Uri): vscode.Uri {
  if (uri.scheme === "file") {
    return uri;
  }
  return snapshotSourceUri(uri) ?? uri;
}
