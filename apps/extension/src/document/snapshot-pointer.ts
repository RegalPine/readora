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
 * 0.13.4 起多一家形态同一思路的协议：宿主内置 Git 扩展的历史版本（时间线 /
 * 「打开修订版」/ 差异侧）用 `git:` 打开，查询串里带的是**检出绝对路径 + 版本标识**：
 *
 * ```text
 * git:/docs/adr/a.md?{"path":"/docs/adr/a.md","ref":"HEAD"}
 * ```
 *
 * `ref` 会**原样进 `git show`**（git 扩展的 `Repository.buffer` 拼的是
 * `git show --textconv ${ref}:${relPath}`，只有 `~` / `~N` 两种哨兵形态会被改写）。
 * 这一条是 0.14.0 改动标记能落地的地基：`HEAD~1`、`<sha>^` 这类**基线版本本来就打得
 * 开**，不需要 `vscode.git` API、也不需要 spawn 子进程。
 *
 * manifest 的 selector 已经把 `scheme` 限定成 `file`，但那条只约束「按文件名自动选
 * 编辑器」；宿主带显式 viewType 打开（沿用该文件上一次的编辑器、恢复会话）时不经过
 * 这层过滤，于是这类 URI 一定会落到 `resolveCustomEditor` 手里。0.13.2 及之前在这里
 * 直接抛 `DOCUMENT_UNREADABLE` —— 扩展进程没有该协议的文件系统，`workspace.fs` 读不到
 * 任何字节，宿主那边再补一条 `Assertion Failed` 的次生崩溃。
 *
 * 本模块做两件事：**把源指针解出来**（只承认「指向本地 Markdown」的指针），以及
 * **把 Git 修订版指针解出来**（`git:` 的 `{"path":…, "ref":…}`，0.13.4）。
 * 解不出（无查询串、非法 JSON、`vscode-vfs:` 之类其他虚拟源、非 md 扩展名）一律
 * 返回 `null`，让调用方保持原有的拒绝口径 —— 宁可少接管，不可多放行。
 *
 * 两条不变量，调用方依赖：
 * 1. 返回值只用于**取字节与算目录**，绝不顶替文档身份。身份仍是宿主给的那串 URI，
 *    否则快照页面会被当成 `file:` 文档，Edit 开关与写回归属一起失守（ARC-009 §7.2）。
 * 2. 指针来自宿主，不来自 Webview。`payload.documentUri` 一律不可用于授权这条规矩
 *    没有松动：会话归属比对（ARC-008 §16.1）在这里之前就用原始串做过平等校验。
 */
import * as vscode from "vscode";
import { DOCUMENT_CHANGES_BASE_REF_MAX } from "@readora/contracts";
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
 * Git 扩展（vscode.git）修订版 URI 的形态：path 段就是检出文件路径，ref 住在
 * 查询串 JSON 里；其余协议即使塞了同名键也不认 —— 指针按 provider 逐条开列，
 * 「宁可少接管」的总口径不破。
 */
const GIT_SCHEME = "git";

/** 修订版指针 → 检出文件的 URI（仍在原 scheme 下，只清了 query / fragment）+ 版本标识 + 原查询记录。 */
function parseRevisionPointer(
  text: string
): { uri: vscode.Uri; ref: string; record: Record<string, unknown> } | null {
  const trimmed = text.trim();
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
  const { path, ref } = record as { path?: unknown; ref?: unknown };
  if (typeof path !== "string" || path.length === 0) {
    return null;
  }
  // 绝对性判据同时兼容 POSIX（`/…`）与 Windows（`X:\…` 或 `X:/…`，大小写不敏感）；
  // 相对路径、UNC、`\??\` 等形态一律不接管，保持「宁可少接管」总口径。
  const isPosixAbsolute = path.startsWith("/");
  const isWindowsAbsolute = /^[A-Za-z]:[\\/]/.test(path);
  if (!isPosixAbsolute && !isWindowsAbsolute) {
    return null;
  }
  // ref 允许空串 —— 那是**暂存区（index）那一版**（`git show :path`），不是工作树；
  // git 扩展自己就用空 ref 表示「已暂存的内容」。仍必须是字符串，缺失的形态
  // 不是我们见过的任何宿主形状。
  if (typeof ref !== "string") {
    return null;
  }
  // path 可能是两种形态：
  // 1. POSIX 绝对路径（`/…`）——与 0.13.4 同口径，走 `Uri.parse`：宿主真把带 `#` / `?`
  //    的分隔符塞进来时，URI 语法会把它们剥到 fragment / query，下游 `.with` 一律清掉。
  // 2. Windows 盘符路径（`f:\…` / `C:/…`）——真机 Git 扩展给的就是这一种，必须走
  //    `Uri.file`：`Uri.parse` 会把 `f:` 误认成 scheme，一个文件都接不到。
  let parsed: vscode.Uri;
  try {
    parsed = isWindowsAbsolute ? vscode.Uri.file(path) : vscode.Uri.parse(path);
  } catch {
    return null;
  }
  if (!parsed.path.startsWith("/") || !isMarkdownPath(parsed.fsPath)) {
    return null;
  }
  // 与源指针同一口径：query / fragment 不参与目录计算与兜底读取。
  // record 一并留着：0.14.0 要拿它拼基线 URI，不能只靠 {path, ref} 两个键替宿主做主。
  return {
    uri: parsed.with({ query: "", fragment: "" }),
    ref,
    record: record as Record<string, unknown>
  };
}

/**
 * 命中口径的那一段修订版指针（方案 / 长度上限 / 候选查询串三道守卫一处定）。
 * `gitRevisionSource` 与 `gitRevisionPointerForRef` 必须走同一判据，否则会出现
 * 「这一页被当成 git 修订版接管了，却拼不出基线 URI」这类一半成立的状态。
 */
function revisionPointer(
  uri: vscode.Uri
): { uri: vscode.Uri; ref: string; record: Record<string, unknown> } | null {
  if (uri.scheme !== GIT_SCHEME || uri.query.length === 0) {
    return null;
  }
  if (uri.query.length > POINTER_MAX_CHARS) {
    return null;
  }
  for (const candidate of queryCandidates(uri.query)) {
    const pointer = parseRevisionPointer(candidate);
    if (pointer) {
      return pointer;
    }
  }
  return null;
}

/**
 * `git:` 修订版 URI → 它在本地仓库对应的那篇 Markdown 与版本标识；不是这类形态
 * 一律 `null`。返回的 path 只回答「落在本地文件系统的哪里」（目录基准、工作树兜底
 * 读取），**绝不顶替文档身份**；取那一版的字节要连同 ref 用原 URI 走
 * `workspace.fs`（git 扩展的文件系统是注册给扩展进程的），见 `document-service`。
 */
export function gitRevisionSource(uri: vscode.Uri): { uri: vscode.Uri; ref: string } | null {
  const pointer = revisionPointer(uri);
  if (!pointer) {
    return null;
  }
  // path 段来自宿主、已在 URI 空间；换 scheme 成 file 供目录基准与兜底读取。
  return { uri: pointer.uri.with({ scheme: "file" }), ref: pointer.ref };
}

/**
 * 把一篇 `git:` 修订版指针换成**另一个版本**的 URI（基线读取用，ARC-004 §9.5）。
 *
 * 只换查询串里的 `ref`，path 段、scheme、authority、其余键原样留着 —— 宿主给
 * provider 的形态我们不猜，改一个就要保留其余的。拼不出（不是修订版指针 / ref
 * 超载荷上限 / 与目标同版本）一律 `null`，由调用方**整个省略** `changes`：基线读
 * 不到只是没有标记，不能把已经能正常打开的历史页拖回黑页。
 */
export function gitRevisionPointerForRef(uri: vscode.Uri, ref: string): vscode.Uri | null {
  const pointer = revisionPointer(uri);
  if (!pointer || pointer.ref === ref) {
    return null;
  }
  // 空 ref 不是一版（那等于「把查询串里的版本标识抹掉」）；超上限则载荷会被 strict 拒。
  if (ref.length === 0 || ref.length > DOCUMENT_CHANGES_BASE_REF_MAX) {
    return null;
  }
  return uri.with({ query: JSON.stringify({ ...pointer.record, ref }) });
}

/**
 * 「这篇文档落在本地文件系统的哪里」：`file:` 原样，快照指针与 Git 修订版换成
 * 它们对应的本地 Markdown 路径，其余虚拟协议保持原样（于是下游的
 * `scheme !== "file"` 判定照旧把它们拒掉）。
 */
export function localDocumentUri(uri: vscode.Uri): vscode.Uri {
  if (uri.scheme === "file") {
    return uri;
  }
  return snapshotSourceUri(uri) ?? gitRevisionSource(uri)?.uri ?? uri;
}
