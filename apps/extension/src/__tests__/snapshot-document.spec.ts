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
  DOCUMENT_TEXT_MAX_LENGTH,
  READORA_ERROR_CODES,
  type DocumentLoadPayload,
  type MessageResponse,
  type ResourceResolveResult
} from "@readora/contracts";
import { createReaderApplication } from "../application";
import { DocumentService } from "../document/document-service";
import type { ReadoraCustomEditorProvider } from "../webview/custom-editor-provider";
import {
  customEditorProviders,
  documentTexts,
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

    const hostNamed = snapshotUri("git:/docs/src/read.md");
    await expect(documents.readSnapshot(hostNamed)).rejects.toMatchObject({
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
