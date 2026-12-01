/**
 * 宿主虚拟文档（会话编辑快照）的阅读装配测试（ARC-004 §9 / ARC-008 §5.1，0.13.3）。
 *
 * 现场取证对象是这条崩溃链：Qoder 用 `chat-editing-snapshot-text-model:` 打开快照 →
 * `resolveCustomEditor` → `DocumentService.readSnapshot` 落到 `workspace.fs.readFile`
 * → 扩展进程没有该协议的文件系统 → `DOCUMENT_UNREADABLE` → 宿主再补一条
 * `Assertion Failed: Argument is undefined or null`。
 *
 * 要钉的口径四条：
 * 1. **字节走源，身份不走**：`document.load` 的 `documentUri` 必须仍是宿主给的那串，
 *    否则 Edit 开关与写回归属判据（ARC-009 §7.2）会在快照页面上指向真实文件；
 * 2. **目录也走源**：授权根与 `resource.resolve` 一起落到源文件目录，不出现
 *    「正文读得到、图片全断」的半个快照页；越界引用照旧被拒；
 * 3. **模型优先**：宿主把该 URI 的文本模型同步过来时，模型就是正文的唯一事实，
 *    一次磁盘都不读；
 * 4. **拒绝口径不变**：解不出指针（无指针 / 非本地源 / 非 Markdown）依旧早报
 *    `DOCUMENT_UNREADABLE`，消息里是那串原始 URI —— 排查时能认出是哪个标签页。
 */
import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("vscode", async () => await import("../__stubs__/vscode"));

// 与 resource-wiring 同一建模：文件登记过才算存在，符号链接判定仍由 boundary 的逻辑决定。
vi.mock("node:fs/promises", () => ({
  realpath: async (path: unknown) => {
    const key = String(path);
    if (!fileStates.has(key)) {
      throw Object.assign(new Error(`ENOENT: ${key}`), { code: "ENOENT" });
    }
    return key;
  }
}));

import type * as vscode from "vscode";
import {
  createEnvelope,
  DOCUMENT_CHANGES_BASE_REF_MAX,
  DOCUMENT_TEXT_MAX_LENGTH,
  READORA_ERROR_CODES,
  type DocumentLoadPayload,
  type MessageResponse,
  type ResourceResolveResult
} from "@readora/contracts";
import { createReaderApplication } from "../application";
import { DocumentService } from "../document/document-service";
import { DIFF_MAX_DP_CELLS } from "../document/revision-diff";
import type { ReadoraCustomEditorProvider } from "../webview/custom-editor-provider";
import {
  customEditorProviders,
  documentTexts,
  fakeFileSystems,
  fileStates,
  FileType,
  FakePanel,
  readFileCalls,
  resetVscodeStub,
  Uri,
  workspace
} from "../__stubs__/vscode";

const DOC_PATH = "/docs/src/read.md";
const DOC_TEXT = "# Hello Readora\n";
const LOGO_PATH = "/docs/src/assets/logo.png";

/** 指向本地 Markdown 的指针；形态与真机日志一致（整段 JSON 再编码一层）。 */
function pointerQuery(source: string, undoStop = "__aicoding_request_before_672"): string {
  return encodeURIComponent(
    JSON.stringify({
      sessionId: "53452f0a-b9e4-4b3f-af04-cfdb026a5a55",
      requestId: "3c0ae607-9280-47bc-b3d9-4c30c79738b3",
      undoStop,
      scheme: "file",
      source
    })
  );
}

function snapshotUri(source = `file://${DOC_PATH}`, path = "/docs/src/read.md"): vscode.Uri {
  return Uri.parse(
    `chat-editing-snapshot-text-model:${path}?${pointerQuery(source)}`
  ) as unknown as vscode.Uri;
}

/** 真机日志的 `git:` 修订版形态：path 段带百分号编码，查询串是整段再编码的 JSON。 */
const GIT_REVISION_PATH = "/poc/reports/%E5%AE%9E%E9%AA%8C%E6%8A%A5%E5%91%8A.md";
const GIT_REVISION_SOURCE = "/poc/reports/实验报告.md";

function gitRevisionUri(ref = "HEAD", path = GIT_REVISION_SOURCE): vscode.Uri {
  return Uri.parse(
    `git:${GIT_REVISION_PATH}?${encodeURIComponent(JSON.stringify({ path, ref }))}`
  ) as unknown as vscode.Uri;
}

/**
 * Windows 形态的 git 修订版 URI：宿主内置 Git 扩展写入查询串 `path` 的是
 * 操作系统形态的路径（盘符 + 反斜杠），POSIX 下是 `/…`。两个形态不能只钉一个，
 * 否则 Linux 夹具测不出 Windows 现场崩溃（0.14.0 “Cannot read document: git:/f%3A/…”）。
 */
function gitRevisionUriWindows(ref: string, winPath: string): vscode.Uri {
  // path 段与 ref 无关，拿一个安全的 URI 目测形式即可；真正的判据在查询串里。
  const uriPath = "/f%3A/GitHub/repo/docs/rev.md";
  return Uri.parse(
    `git:${uriPath}?${encodeURIComponent(JSON.stringify({ path: winPath, ref }))}`
  ) as unknown as vscode.Uri;
}

/** provider 被问到的 ref，按读取顺序（git 页读了哪几版靠它钉）。 */
const gitRefsAsked: string[] = [];

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** 宿主侧解 ref：本仓替身与真机给 provider 的查询串形态不只一种，两种都试。 */
function refOfQuery(query: string): string {
  for (const shape of [query, safeDecode(query)]) {
    try {
      const parsed = JSON.parse(shape) as { ref?: unknown };
      if (typeof parsed.ref === "string") {
        return parsed.ref;
      }
    } catch {
      // 换下一个形态
    }
  }
  throw new Error(`unparsable git query: ${query}`);
}

/**
 * 像宿主一样给 `git:` 接上文件系统：按 ref 交回那一版 blob 的字节，
 * 没登记的版本报错 —— 真机上就是 `git show <ref>:path` 失败（初始提交没有
 * `HEAD^`、blob 被 gc），基线读不到只能不标而不能拖黑整页。
 */
function registerGitFs(byRef: Record<string, string | Uint8Array>): void {
  fakeFileSystems.set("git", {
    readFile: async (uri) => {
      const ref = refOfQuery(uri.query);
      gitRefsAsked.push(ref);
      const text = byRef[ref];
      if (text === undefined) {
        throw new Error(`bad revision: "${ref}"`);
      }
      return typeof text === "string" ? new TextEncoder().encode(text) : text;
    }
  });
}

/** 两版同一份内容（只关心字节走哪一路的用例用）。 */
const sameBothRevisions = (text: string): Record<string, string> => ({
  HEAD: text,
  "HEAD^": text,
  "": text,
  b3f1a2c: text,
  "b3f1a2c^": text
});

const SNAPSHOT_URI = snapshotUri();
const SNAPSHOT_KEY = SNAPSHOT_URI.toString();

const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

function responses(panel: FakePanel): MessageResponse<unknown>[] {
  return panel.webview.postedMessages.filter(
    (message): message is MessageResponse<unknown> =>
      typeof message === "object" &&
      message !== null &&
      "success" in message &&
      "id" in message
  );
}

function postedLoad(panel: FakePanel): DocumentLoadPayload {
  for (const message of [...panel.webview.postedMessages].reverse()) {
    const envelope = message as { type?: string; payload?: DocumentLoadPayload };
    if (envelope.type === "document.load") {
      return envelope.payload as DocumentLoadPayload;
    }
  }
  throw new Error("document.load was not posted");
}

/** 走真实的自定义编辑器通道：宿主给面板，我们读快照并装配。 */
async function openSnapshot(uri: vscode.Uri = SNAPSHOT_URI): Promise<FakePanel> {
  const app = createReaderApplication({
    extensionUri: Uri.file("/ext") as unknown as vscode.Uri
  } as unknown as vscode.ExtensionContext);
  app.activate();
  const entry = customEditorProviders[0];
  if (!entry) {
    throw new Error("custom editor provider was not registered");
  }
  const provider = entry.provider as ReadoraCustomEditorProvider;
  const panel = new FakePanel("readora", "Readora", {}, 1);
  await provider.resolveCustomEditor(
    provider.openCustomDocument(uri),
    panel as unknown as vscode.WebviewPanel
  );
  panel.webview.receive(createEnvelope("reader.ready", {}));
  await flush();
  return panel;
}

async function ask(
  panel: FakePanel,
  payload: Record<string, unknown>
): Promise<MessageResponse<unknown>> {
  panel.webview.receive(createEnvelope("resource.resolve", payload));
  await flush();
  const list = responses(panel);
  const response = list[list.length - 1];
  if (!response) {
    throw new Error("resource.resolve produced no response");
  }
  return response;
}

beforeEach(() => {
  resetVscodeStub();
  gitRefsAsked.length = 0;
  fileStates.set(DOC_PATH, { type: FileType.File, size: DOC_TEXT.length, mtime: 100 });
  fileStates.set(LOGO_PATH, { type: FileType.File, size: 2048, mtime: 100 });
  fileStates.set("/docs/src/a.png", { type: FileType.File, size: 8, mtime: 1 });
  // 与 resource-wiring 同一建模：根外的文件**存在**，才能把「越权」与「缺失」两个
  // 错误码分开钉住（缺失会在更早一步返 notFound，那就不是在测 boundary）。
  fileStates.set("/etc/passwd.png", { type: FileType.File, size: 8, mtime: 1 });
  workspace.workspaceFolders = [
    { uri: Uri.file("/docs") as unknown as vscode.Uri, name: "docs", index: 0 }
  ];
});

describe("快照文档经 provider 打开", () => {
  test("正文来自源文件，身份仍是宿主那串 URI", async () => {
    const panel = await openSnapshot();
    const load = postedLoad(panel);
    expect(load.documentUri).toBe(SNAPSHOT_KEY);
    expect(load.documentUri).not.toBe(`file://${DOC_PATH}`);
    expect(load.text.length).toBe(DOC_TEXT.length);
    expect(load.languageId).toBe("markdown");
    // 磁盘分支：没有模型可问，快照自己那串 URI 也就没有 version 计数线可言。
    expect(load.version).toBe(0);
    expect(readFileCalls).toEqual([DOC_PATH]);
  });

  test("授权根按源文件目录：不出现「正文读得到、图片全断」的半个快照页", async () => {
    const panel = await openSnapshot();
    const roots = (panel.webview.options?.localResourceRoots ?? []).map((root) =>
      root.toString()
    );
    expect(roots).toContain("file:///ext/dist/webview");
    expect(roots).toContain("file:///ext/resources");
    expect(roots).toContain("file:///docs/src");
    expect(roots).toContain("file:///docs");
    expect(roots).not.toContain("file:///");
  });

  test("resource.resolve 在快照会话里按源目录解析成功", async () => {
    const panel = await openSnapshot();
    const outcome = await ask(panel, {
      documentUri: SNAPSHOT_KEY,
      reference: "assets/logo.png"
    });
    expect(outcome.success).toBe(true);
    const result = outcome.payload as ResourceResolveResult;
    expect(result.webviewUri).toContain(LOGO_PATH);
    expect(result.webviewUri).not.toContain("file://");
  });

  test("指针只把根换成源目录，不放宽越界判定", async () => {
    const panel = await openSnapshot();
    const outcome = await ask(panel, {
      documentUri: SNAPSHOT_KEY,
      reference: "../../../etc/passwd.png"
    });
    expect(outcome.success).toBe(false);
    expect(outcome.error?.code).toBe(READORA_ERROR_CODES.RESOURCE_DENIED);
  });

  test("快照身份不顶替源文件：拿 file: 那串来换授权根会被拒", async () => {
    const panel = await openSnapshot();
    // 这一条钉的是本轮设计的地基：字节与目录走源，**身份不走**。
    // 如果 documentUri 被换成源文件的 file: URI，这条请求会成功 ——
    // 于是快照页面上的 Edit 开关也会跟着打开，写回直接落到真实文件。
    const outcome = await ask(panel, {
      documentUri: `file://${DOC_PATH}`,
      reference: "assets/logo.png"
    });
    expect(outcome.success).toBe(false);
    expect(outcome.error?.code).toBe(READORA_ERROR_CODES.RESOURCE_DENIED);
    expect(outcome.error?.message).toContain("session");
  });
});

describe("DocumentService 的虚拟文档分支", () => {
  test("宿主已同步该 URI 的模型：模型优先，一次磁盘都不读", async () => {
    documentTexts.set(DOC_PATH, "# Snapshot body\n");
    const model = await workspace.openTextDocument(SNAPSHOT_URI as unknown as Uri);
    readFileCalls.length = 0;

    const snapshot = await new DocumentService().readSnapshot(SNAPSHOT_URI);
    expect(snapshot.documentUri).toBe(SNAPSHOT_KEY);
    expect(snapshot.text).toBe("# Snapshot body\n");
    expect(snapshot.version).toBe(model.version);
    expect(readFileCalls).toEqual([]);
  });

  test("解不出指针的虚拟协议：仍早报 DOCUMENT_UNREADABLE，消息里是那串原始 URI", async () => {
    const documents = new DocumentService();
    await expect(
      documents.readSnapshot(Uri.parse("untitled:Untitled-1.md") as unknown as vscode.Uri)
    ).rejects.toThrow("Cannot read document: untitled:Untitled-1.md");

    // 快照协议塞 git 源：源指针那一级照旧拒（0.13.3 口径不变）。
    const hostNamed = snapshotUri("git:/docs/src/read.md");
    await expect(documents.readSnapshot(hostNamed)).rejects.toMatchObject({
      code: READORA_ERROR_CODES.DOCUMENT_UNREADABLE
    });

    // 非 git 协议塞 {path, ref} 同名键也不接管：修订版指针只认 `git:` 那一家。
    const impostorQuery = encodeURIComponent(JSON.stringify({ path: DOC_PATH, ref: "HEAD" }));
    const impostorUri = Uri.parse(
      `chat-editing-snapshot-text-model:/docs/src/read.md?${impostorQuery}`
    ) as unknown as vscode.Uri;
    await expect(documents.readSnapshot(impostorUri)).rejects.toMatchObject({
      code: READORA_ERROR_CODES.DOCUMENT_UNREADABLE
    });
  });

  test("指针指向磁盘上不存在的源：拒绝而不是静默空白面板，两个名字都要报出来", async () => {
    const missing = snapshotUri("file:///docs/src/gone.md", "/docs/src/gone.md");
    const failure = await new DocumentService()
      .readSnapshot(missing)
      .then(() => null)
      .catch((error: unknown) => error as Error);
    // 用户看到的标签页是快照，排查的人去磁盘上找的是源：只报一个就不对齐。
    expect(failure?.message).toContain("chat-editing-snapshot-text-model:");
    expect(failure?.message).toContain("source file:///docs/src/gone.md");
  });

  test("指针源超字符上限：体积闸门沿指针一并生效", async () => {
    fileStates.set("/docs/src/huge.md", {
      type: FileType.File,
      size: DOCUMENT_TEXT_MAX_LENGTH + 1,
      mtime: 1
    });
    const huge = snapshotUri("file:///docs/src/huge.md", "/docs/src/huge.md");
    const outcome = await new DocumentService()
      .readSnapshot(huge)
      .then(() => null)
      .catch((error: unknown) => error);
    expect(outcome).toMatchObject({ code: READORA_ERROR_CODES.DOCUMENT_TOO_LARGE });
  });

  test("指针指向非 Markdown 源：不接管，保持原有拒绝", async () => {
    const png = snapshotUri("file:///docs/src/a.png", "/docs/src/a.png");
    await expect(new DocumentService().readSnapshot(png)).rejects.toMatchObject({
      code: READORA_ERROR_CODES.DOCUMENT_UNREADABLE
    });
  });
});

describe("git 修订版读取（0.13.4）", () => {
  const encoded = "# 修订版正文\n";

  test("git 扩展在场：字节走修订版 provider，一次磁盘都不读，身份仍是 git 那串", async () => {
    registerGitFs(sameBothRevisions(encoded));
    fileStates.set(GIT_REVISION_SOURCE, {
      type: FileType.File,
      size: 999,
      mtime: 1
    });
    readFileCalls.length = 0;

    const uri = gitRevisionUri();
    const snapshot = await new DocumentService().readSnapshot(uri);
    expect(snapshot.text).toBe(encoded);
    expect(snapshot.documentUri).toBe(uri.toString());
    expect(snapshot.documentUri).toMatch(/^git:/);
    expect(snapshot.languageId).toBe("markdown");
    expect(snapshot.version).toBe(0);
    // 两条读取都走 provider（ref 版 + 基线版）：磁盘那篇是 999 零字节，正文不是它。
    expect(gitRefsAsked).toEqual(["HEAD", "HEAD^"]);
    expect(readFileCalls).toEqual([GIT_REVISION_SOURCE, GIT_REVISION_SOURCE]);
  });

  test("无 git 文件系统（兜底分支）：读工作树字节，两道闸门同样生效", async () => {
    const working = "# 工作树正文\n";
    fileStates.set(GIT_REVISION_SOURCE, {
      type: FileType.File,
      size: new TextEncoder().encode(working).byteLength,
      mtime: 1
    });
    // 替身本就不认未登记的协议，真机上对应「git 扩展不在场 / 仓库失效」。
    // 替身的磁盘字节是等长零填充（与 resource-wiring 同口径），能断的是基准与闸门：
    // 读的是指针那篇 file:，正文长度等于磁盘 size，不会空面板。
    const snapshot = await new DocumentService().readSnapshot(gitRevisionUri());
    expect(snapshot.text.length).toBe(new TextEncoder().encode(working).byteLength);
    // 两条：先拿原 URI 试 provider（失败），再退工作树。
    expect(readFileCalls).toEqual([GIT_REVISION_SOURCE, GIT_REVISION_SOURCE]);
    // provider 本就不在场（替身按 scheme 直接拒），一个 ref 也没被问过 —— 基线更不会读。
    expect(gitRefsAsked).toEqual([]);
    // 这一页已经是工作树内容了，拿 HEAD^ 当基线画 +/- 讲的是另一回事 —— 不标。
    expect("changes" in snapshot).toBe(false);
  });

  test("工作树有未落盘编辑而修订版读不到：兜底一级取当前模型，一次 readFile 都不走", async () => {
    documentTexts.set(GIT_REVISION_SOURCE, "# 未保存的编辑\n");
    const model = await workspace.openTextDocument(
      Uri.file(GIT_REVISION_SOURCE) as unknown as Uri
    );
    model.replaceAll("# 改了一半\n");
    model.isDirty = true;
    readFileCalls.length = 0;

    // 不接 git 文件系统：真机上对应「扩展未激活 / 仓库失效」，此时这一页只能代表工作树。
    const snapshot = await new DocumentService().readSnapshot(gitRevisionUri());
    expect(snapshot.text).toBe("# 改了一半\n");
    // 只有一条：修订版那一次探测（失败），没有再为工作树读过磁盘。
    expect(readFileCalls).toHaveLength(1);
    expect("changes" in snapshot).toBe(false);
  });

  test("修订版读得到时不被未落盘编辑顶替：历史页不是工作区副本", async () => {
    registerGitFs(sameBothRevisions(encoded));
    documentTexts.set(GIT_REVISION_SOURCE, "# 与历史无关的草稿\n");
    const model = await workspace.openTextDocument(
      Uri.file(GIT_REVISION_SOURCE) as unknown as Uri
    );
    model.replaceAll("# 改了一半\n");
    model.isDirty = true;
    readFileCalls.length = 0;

    const snapshot = await new DocumentService().readSnapshot(gitRevisionUri());
    expect(snapshot.text).toBe(encoded);
    // 两版字节都走 provider，未落盘的模型一次也没被读。
    expect(readFileCalls).toEqual([GIT_REVISION_SOURCE, GIT_REVISION_SOURCE]);
    expect(gitRefsAsked).toEqual(["HEAD", "HEAD^"]);
  });

  test("两边都读不到：拒绝，消息把宿主那串、指针路径与 ref 三个名字都报出来", async () => {
    const missing = gitRevisionUri("deadbeef", "/poc/reports/gone.md");
    const failure = await new DocumentService()
      .readSnapshot(missing)
      .then(() => null)
      .catch((error: unknown) => error as Error);
    expect(failure).not.toBeNull();
    expect(failure!.message).toContain("git:");
    expect(failure!.message).toContain("source file:///poc/reports/gone.md");
    expect(failure!.message).toContain('ref "deadbeef"');
  });

  test("修订版超字节预检：体积闸门对 git 分支同样生效", async () => {
    fakeFileSystems.set("git", {
      readFile: async () => new Uint8Array(DOCUMENT_TEXT_MAX_LENGTH + 1)
    });
    await expect(new DocumentService().readSnapshot(gitRevisionUri())).rejects.toMatchObject({
      code: READORA_ERROR_CODES.DOCUMENT_TOO_LARGE
    });
  });

  test("经 provider 打开：身份是 git 那串，资源基准落指针目录，越界照旧拒", async () => {
    registerGitFs(sameBothRevisions("# 历史正文 ![标志](assets/logo.png)\n"));
    const uri = gitRevisionUri();
    fileStates.set("/poc/reports/assets/logo.png", { type: FileType.File, size: 2048, mtime: 1 });
    fileStates.set("/etc/passwd.png", { type: FileType.File, size: 8, mtime: 1 });
    const panel = await openSnapshot(uri);
    const load = postedLoad(panel);
    expect(load.documentUri).toBe(uri.toString());
    expect(load.text).toBe("# 历史正文 ![标志](assets/logo.png)\n");

    const roots = (panel.webview.options?.localResourceRoots ?? []).map((root) =>
      root.toString()
    );
    expect(roots).toContain("file:///poc/reports");

    const ok = await ask(panel, {
      documentUri: uri.toString(),
      reference: "assets/logo.png"
    });
    expect(ok.success).toBe(true);
    expect((ok.payload as ResourceResolveResult).webviewUri).toContain(
      "/poc/reports/assets/logo.png"
    );
    const escaped = await ask(panel, {
      documentUri: uri.toString(),
      reference: "../../../etc/passwd.png"
    });
    expect(escaped.success).toBe(false);
    expect(escaped.error?.code).toBe(READORA_ERROR_CODES.RESOURCE_DENIED);
  });

  // 0.14.0 线上回归钉桩：用户日志里 `git:` 查询串的 `path` 是 Windows 形态（`f:\…`），
  // 旧代码写死了 `path.startsWith("/")` 且走 `Uri.parse`（会把 `f:` 误认成 scheme），
  // 两个关卡一起把 Windows 现场拒成 “Cannot read document: …”，紧跟一条宿主
  // Assertion Failed。本例钉住两个行为：盘符路径能过指针判据，且能读到字节。
  test("Windows 盘符路径的 git 修订版：指针不拒，字节走 git provider", async () => {
    const winPath = "f:\\GitHub\\repo\\docs\\JRX-TECH-013《桌面应用架构规范》.md";
    registerGitFs(sameBothRevisions("# Windows 修订版正文\n"));

    const uri = gitRevisionUriWindows("HEAD", winPath);
    const snapshot = await new DocumentService().readSnapshot(uri);
    expect(snapshot.text).toBe("# Windows 修订版正文\n");
    // 身份仍是宿主那串，不会偷换成 file:
    expect(snapshot.documentUri).toBe(uri.toString());
    expect(snapshot.documentUri.startsWith("git:")).toBe(true);
    // ref 会原样进 `git show`，两个版本都被问过；一次 readFile 也不走磁盘（git provider 在场）
    expect(gitRefsAsked).toEqual(["HEAD", "HEAD^"]);
  });

  test("Windows 形态但路径不是 Markdown：不接管，保持原有拒绝", async () => {
    const winPath = "f:\\GitHub\\repo\\docs\\image.png";
    registerGitFs(sameBothRevisions("不会读到"));
    const uri = gitRevisionUriWindows("HEAD", winPath);
    await expect(new DocumentService().readSnapshot(uri)).rejects.toThrow(
      /Cannot read document/
    );
  });
});

/* ------------------------- 改动标记载荷（0.14.0） ------------------------- */

describe("git 修订版页的 changes（0.14.0）", () => {
  test("HEAD 页：基线读的是 HEAD^，行号落在这一版的坐标上", async () => {
    registerGitFs({ HEAD: "a\n新\nc", "HEAD^": "a\n旧\nc" });
    const snapshot = await new DocumentService().readSnapshot(gitRevisionUri("HEAD"));
    expect(gitRefsAsked).toEqual(["HEAD", "HEAD^"]);
    expect(snapshot.changes).toEqual({
      baseRef: "HEAD^",
      truncated: false,
      blocks: [{ startLine: 1, endLine: 1, kind: "modified" }],
      removed: [{ afterLine: 0, count: 1, preview: ["旧"] }]
    });
  });

  test("暂存页（ref 空串）：基线是 HEAD，画的正是已暂存的改动", async () => {
    registerGitFs({ "": "a\n新", HEAD: "a\n旧" });
    const snapshot = await new DocumentService().readSnapshot(gitRevisionUri(""));
    expect(gitRefsAsked).toEqual(["", "HEAD"]);
    expect(snapshot.changes?.baseRef).toBe("HEAD");
    expect(snapshot.changes?.blocks).toEqual([{ startLine: 1, endLine: 1, kind: "modified" }]);
  });

  test("commit 页：基线取父提交 <sha>^", async () => {
    registerGitFs({ b3f1a2c: "a\nb", "b3f1a2c^": "a" });
    const snapshot = await new DocumentService().readSnapshot(gitRevisionUri("b3f1a2c"));
    expect(gitRefsAsked).toEqual(["b3f1a2c", "b3f1a2c^"]);
    expect(snapshot.changes).toMatchObject({
      baseRef: "b3f1a2c^",
      blocks: [{ startLine: 1, endLine: 1, kind: "added" }],
      removed: []
    });
  });

  test("两版逐字相同：带空结果而不是省略（「无改动」与「算不出」分得开）", async () => {
    registerGitFs(sameBothRevisions("a\nb"));
    const snapshot = await new DocumentService().readSnapshot(gitRevisionUri("HEAD"));
    expect(snapshot.changes).toEqual({
      baseRef: "HEAD^",
      truncated: false,
      blocks: [],
      removed: []
    });
  });

  test("基线读不到（初始提交没有 HEAD^）：页面照常打开，changes 键整个省略", async () => {
    registerGitFs({ HEAD: "a\nb" });
    const snapshot = await new DocumentService().readSnapshot(gitRevisionUri("HEAD"));
    expect(snapshot.text).toBe("a\nb");
    expect(gitRefsAsked).toEqual(["HEAD", "HEAD^"]);
    expect("changes" in snapshot).toBe(false);
  });

  test("基线非 UTF-8 或超体积：降级成不标，不把这一页拖黑", async () => {
    registerGitFs({ HEAD: "a\nb", "HEAD^": new Uint8Array([0xff, 0xfe, 0x00, 0x41]) });
    const broken = await new DocumentService().readSnapshot(gitRevisionUri("HEAD"));
    expect(broken.text).toBe("a\nb");
    expect(broken.changes).toBeUndefined();
    expect("changes" in broken).toBe(false);

    registerGitFs({ HEAD: "a\nb", "HEAD^": new Uint8Array(DOCUMENT_TEXT_MAX_LENGTH + 1) });
    const huge = await new DocumentService().readSnapshot(gitRevisionUri("HEAD"));
    expect(huge.text).toBe("a\nb");
    expect("changes" in huge).toBe(false);
  });

  test("两版几乎无共同行（超 DP 预算）：整个省略而不是硬算", async () => {
    const n = Math.floor(Math.sqrt(DIFF_MAX_DP_CELLS)) + 1;
    const before = Array.from({ length: n }, (_, i) => `旧 ${i}`).join("\n");
    const after = Array.from({ length: n }, (_, i) => `新 ${i}`).join("\n");
    registerGitFs({ HEAD: after, "HEAD^": before });
    const snapshot = await new DocumentService().readSnapshot(gitRevisionUri("HEAD"));
    expect(snapshot.text).toBe(after);
    expect("changes" in snapshot).toBe(false);
  });

  test("基线标识超载荷上限：宁可不标，也不能让 document.load 的 strict 校验打挂", async () => {
    const ref = "r".repeat(DOCUMENT_CHANGES_BASE_REF_MAX + 10);
    registerGitFs({ [ref]: "a\nb", [`${ref}^`]: "a" });
    const snapshot = await new DocumentService().readSnapshot(gitRevisionUri(ref));
    expect(snapshot.text).toBe("a\nb");
    // 基线 URI 根本没拼出来，所以 provider 也只被问了一次。
    expect(gitRefsAsked).toEqual([ref]);
    expect("changes" in snapshot).toBe(false);
  });

  test("经 provider 打开：changes 穿过首帧 strict 闸门落到 document.load", async () => {
    registerGitFs({ HEAD: "# 历史正文\n\n新增的一段\n", "HEAD^": "# 历史正文\n" });
    const panel = await openSnapshot(gitRevisionUri("HEAD"));
    const load = postedLoad(panel);
    expect(load.text).toBe("# 历史正文\n\n新增的一段\n");
    expect(load.changes).toEqual({
      baseRef: "HEAD^",
      truncated: false,
      // 空行与新增段同属一个改动区：基线只有一行标题，从第 1 行起全是新的。
      blocks: [{ startLine: 1, endLine: 2, kind: "added" }],
      removed: []
    });
  });
});
