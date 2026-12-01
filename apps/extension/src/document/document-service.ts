/**
 * 文档快照服务（ARC-004 §9）。
 *
 * 本地文档一律走 workspace.fs 读磁盘字节（禁止 node:fs，ARC-008 资源边界）；
 * 编辑器内已打开且 dirty 的文档优先取 TextDocument，保证所见即所得。
 * 非 `file:` 的宿主虚拟文档另走一条分支：模型优先，其次按源指针回落到它所代表的
 * 那篇本地 Markdown，再次按 Git 修订版指针取那一版的字节（`snapshot-pointer.ts`）。
 * 超限文档在此抛出 DOCUMENT_TOO_LARGE，调用方必须在创建面板之前捕获
 * （ARC-004 §8.7 第 4 条：超限早报，不留空白面板）。
 */
import * as vscode from "vscode";
import {
  DOCUMENT_TEXT_MAX_LENGTH,
  READORA_ERROR_CODES,
  type DocumentChanges,
  type DocumentSnapshot
} from "@readora/contracts";
import { ReaderError } from "../errors";
import {
  gitRevisionPointerForRef,
  gitRevisionSource,
  snapshotSourceUri
} from "./snapshot-pointer";
import { diffRevisions } from "./revision-diff";

/**
 * 快照空间的版本号（ARC-009 §5.2 第 3 步的唯一权威）。
 *
 * 文档**没有在文本编辑器里打开**时这里是 `0`，而任何走 `openTextDocument` 的
 * 路径拿到的新模型是 `1` —— 这两个数字属于同一个空间但不同时刻，所以
 * 「乐观锁比对的版本」必须一律取投递给 View 的那一份（`document.load/update`
 * 里的 `version` 就是从这条式子算出来的），不能一会儿用快照、一会儿用模型。
 * 编辑写回（`edit/edit-service.ts`）复用同一个函数，版本空间只有一处定义。
 */
export function snapshotVersionOf(open: { version: number } | undefined): number {
  return open?.version ?? 0;
}

/** 字符数闸门：两条读取分支共用，超限早报（ARC-004 §8.7 第 4 条）。 */
function assertWithinCharLimit(text: string, key: string): void {
  if (text.length > DOCUMENT_TEXT_MAX_LENGTH) {
    throw new ReaderError(
      READORA_ERROR_CODES.DOCUMENT_TOO_LARGE,
      `Document exceeds the ${DOCUMENT_TEXT_MAX_LENGTH} character limit: ${key}`
    );
  }
}

/**
 * 读字节但不抛：读不到（协议没有文件系统提供者 / 文件不存在）返回 `null`，
 * 由调用方决定「换下一个基准」还是「拒绝」。只用于 `git:` 那两级回落，
 * `file:` 主分支继续直接 `readFile` + 报错（那里没有下一个基准）。
 */
async function readBytesOrNothing(uri: vscode.Uri): Promise<Uint8Array | null> {
  try {
    return await vscode.workspace.fs.readFile(uri);
  } catch {
    return null;
  }
}

/**
 * 字节 → 正文：UTF-8 字节数 >= 字符数，先做快速预检再精确校验。
 * `file:` 磁盘分支与 Git 修订版分支共用，两道闸门不允许只在其中一边生效。
 */
function decodeSnapshotBytes(bytes: Uint8Array, label: string): string {
  if (bytes.byteLength > DOCUMENT_TEXT_MAX_LENGTH) {
    throw new ReaderError(
      READORA_ERROR_CODES.DOCUMENT_TOO_LARGE,
      `Document exceeds the ${DOCUMENT_TEXT_MAX_LENGTH} character limit: ${label}`
    );
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ReaderError(
      READORA_ERROR_CODES.DOCUMENT_UNREADABLE,
      `Document is not valid UTF-8: ${label}`
    );
  }
}

/**
 * 基线标识：宿主给的 `ref` 空串是**暂存区那一版**，它的上一版就是 HEAD（于是这一页
 * 画的是「已暂存的改动」）；其余形态取父提交 —— `HEAD` → `HEAD^`，commit 号 → `<sha>^`。
 * 拼接能成立靠的是上一模块取证的那条：ref 原样进 `git show`（ARC-004 §9.5）。
 * 真正拼不出 / 读不到都在 `revisionChangesOf` 里降级，不在这里拒绝。
 */
function baseRefOf(ref: string): string {
  return ref.length === 0 ? "HEAD" : `${ref}^`;
}

/**
 * 修订版页的改动区间（0.14.0）：读基线那一版 → 逐行对比 → 交回可入载荷的结果。
 *
 * 四个出口全部是 `undefined`（载荷里整个省略 `changes` 键），语义都是同一句话
 * —— **宁可不标，不可标错**：
 * 1. 拼不出基线 URI（不是修订版指针、ref 形态超载荷上限）；
 * 2. 基线那一版读不到（初始提交没有 `HEAD^`、仓库失效、blob 被 gc）；
 * 3. 基线那一版解不开（非 UTF-8 / 超体积 —— 对比是旁支功能，不该拖黑整页）；
 * 4. diff 超预算交回 `null`（见 `revision-diff`）。
 *
 * 只多一次 `workspace.fs.readFile`（走同一个 provider），没有新权限、没有子进程。
 */
async function revisionChangesOf(
  uri: vscode.Uri,
  ref: string,
  text: string
): Promise<DocumentChanges | undefined> {
  const baseRef = baseRefOf(ref);
  const baseUri = gitRevisionPointerForRef(uri, baseRef);
  if (baseUri === null) {
    return undefined;
  }
  const label = `${uri.toString()} (base ref "${baseRef}")`;
  const bytes = await readBytesOrNothing(baseUri);
  if (bytes === null) {
    return undefined;
  }
  let baseText: string;
  try {
    baseText = decodeSnapshotBytes(bytes, label);
  } catch {
    return undefined;
  }
  const diff = diffRevisions(baseText, text);
  if (diff === null) {
    return undefined;
  }
  return { baseRef, truncated: diff.truncated, blocks: diff.blocks, removed: diff.removed };
}

export class DocumentService {
  async readSnapshot(uri: vscode.Uri): Promise<DocumentSnapshot> {
    if (uri.scheme !== "file") {
      return this.readVirtualSnapshot(uri);
    }
    return this.readLocalSnapshot(uri);
  }

  /**
   * 本地文件的读取（字节只经 workspace.fs，ARC-008 资源边界）。
   *
   * `label` 只影响报错文本，不影响任何结论：直接打开时它就是这串 URI，
   * 经快照指针中转时带上「替谁读的」。失败时两个名字都要看得到 —— 用户面对的
   * 标签页是快照那串，排查的人要去磁盘上找的也是那一串，只报一个就不对齐。
   */
  private async readLocalSnapshot(
    uri: vscode.Uri,
    label: string = uri.toString()
  ): Promise<DocumentSnapshot> {
    const key = uri.toString();
    const open = vscode.workspace.textDocuments.find(
      (document) => document.uri.toString() === key
    );

    let text: string;
    if (open && open.isDirty) {
      text = open.getText();
    } else {
      let bytes: Uint8Array;
      try {
        bytes = await vscode.workspace.fs.readFile(uri);
      } catch {
        throw new ReaderError(
          READORA_ERROR_CODES.DOCUMENT_UNREADABLE,
          `Cannot read document: ${label}`
        );
      }
      text = decodeSnapshotBytes(bytes, label);
    }

    assertWithinCharLimit(text, label);

    return {
      documentUri: key,
      languageId: open?.languageId ?? "markdown",
      version: snapshotVersionOf(open),
      text
    };
  }

  /**
   * 非 `file:` 文档的读取（0.13.3 / 0.13.4）。
   *
   * 三级回落，顺序不可倒：
   * 1. **宿主把这个 URI 的模型同步给了扩展进程** —— 那它就是唯一所见即所得的事实，
   *    不需要 dirty 判定（虚拟文档没有磁盘可落，dirty 与否都不改变「模型即正文」）。
   *    会话编辑快照、`untitled:` 未保存稿都靠这一级拿到当前内容。
   * 2. **源指针**（`chat-editing-snapshot-text-model:` 的 `source`）—— 按指针读回它所
   *    代表的那篇本地 Markdown，两道闸门一并继承。
   * 3. **Git 修订版指针**（`git:` 的 `{"path":…, "ref":…}`）—— git 扩展的文件系统是
   *    注册给扩展进程的，先拿**原 URI** 走 `workspace.fs` 读那一版的真实字节；读不到
   *    （仓库失效、ref 被垃圾回收、无 git 扩展）再退到工作树，两道闸门同样生效。
   *
   * 拒绝口径仅解不出指针时适用（无指针 / 其他虚拟协议 / 非 Markdown）。
   *
   * 已知偏差：第 2 级交回的是**打开那一刻磁盘上的内容**，不是快照那一刻的版本；
   * 同一请求的 before / after 两个快照页因此长得一样。这是「指针只指向文件」的必然
   * 结果，登记在 README v0.13.3；换回快照正文需要宿主把该协议注册给扩展进程。
   * 第 3 级的兜底同理：交回的是工作树当前内容，不是 `ref` 那一版 —— 只在读不到
   * 真字节时发生，登记在 README v0.13.4。
   */
  private async readVirtualSnapshot(uri: vscode.Uri): Promise<DocumentSnapshot> {
    const key = uri.toString();
    const open = vscode.workspace.textDocuments.find(
      (document) => document.uri.toString() === key
    );
    if (open) {
      const text = open.getText();
      assertWithinCharLimit(text, key);
      return {
        documentUri: key,
        languageId: open.languageId,
        version: snapshotVersionOf(open),
        text
      };
    }
    const source = snapshotSourceUri(uri);
    if (source) {
      // 身份必须回到宿主给的那串 URI：Edit 开关（ARC-009 §7.2）与 resource.resolve /
      // document.edit 的会话归属判据都读这个字段的协议名 —— 让快照顶替源文件身份，
      // 等于在「快照」页面上给真实文件开写回入口。字节与目录走源，身份不走。
      const snapshot = await this.readLocalSnapshot(
        source,
        `${key} (source ${source.toString()})`
      );
      return { ...snapshot, documentUri: key };
    }
    const revision = gitRevisionSource(uri);
    if (revision) {
      return this.readGitRevision(uri, key, revision.uri, revision.ref);
    }
    throw new ReaderError(
      READORA_ERROR_CODES.DOCUMENT_UNREADABLE,
      `Cannot read document: ${key}`
    );
  }

  /**
   * `git:` 修订版正文：先读那一版的字节，失败退工作树，两边都读不到才拒。
   *
   * 「未落盘的模型优先」只属于**兜底那一级**：用户正在编辑的是工作区那篇文件，
   * 而这一页的语义是「`ref` 那一版长什么样」—— 拿当前未保存内容顶替 HEAD 会把
   * 历史页变成工作区副本，本轮要修的正是这类页面。
   *
   * 0.14.0 起多一步：只有**真的拿到了 `ref` 那一版的字节**时，才去读基线（`ref^`，
   * `ref` 为空时是 HEAD）并把行级 diff 放进 `changes`。退到兜底那两级时不标：那一页
   * 已经是工作树内容了，再拿 ref^ 当基线画出的 +/- 讲的是「工作树 vs 上一版」，
   * 与标签页上写的版本无关 —— 那比不标坏得多。
   *
   * label 把三个名字都带上（宿主标签页 / 指针路径 / 版本标识），排查时认得出是哪个页。
   */
  private async readGitRevision(
    uri: vscode.Uri,
    key: string,
    source: vscode.Uri,
    ref: string
  ): Promise<DocumentSnapshot> {
    const label = `${key} (source ${source.toString()}, ref "${ref}")`;
    const open = vscode.workspace.textDocuments.find(
      (document) => document.uri.toString() === source.toString()
    );
    let text: string;
    let isRevisionBytes = false;
    const exact = await readBytesOrNothing(uri);
    if (exact !== null) {
      text = decodeSnapshotBytes(exact, label);
      isRevisionBytes = true;
    } else if (open && open.isDirty) {
      // 兜底 = 「取工作树的当前内容」，那未落盘的编辑就是工作树的当前事实。
      text = open.getText();
    } else {
      const working = await readBytesOrNothing(source);
      if (working === null) {
        throw new ReaderError(
          READORA_ERROR_CODES.DOCUMENT_UNREADABLE,
          `Cannot read document: ${label}`
        );
      }
      text = decodeSnapshotBytes(working, label);
    }
    assertWithinCharLimit(text, label);
    const changes = isRevisionBytes ? await revisionChangesOf(uri, ref, text) : undefined;
    // 身份不走：documentUri 仍是宿主那串 `git:`，Edit 对历史版本天然只读。
    // version 取快照空间的 0：宿主不会为 git URI 同步模型，没有可比对的计数线
    //（ARC-009 §5.2 的乐观锁只在 file: 上有意义）。
    // `changes` 要么带真值要么**不写这个键**（exactOptionalPropertyTypes + strict 载荷）。
    return {
      documentUri: key,
      languageId: open?.languageId ?? "markdown",
      version: 0,
      text,
      ...(changes ? { changes } : {})
    };
  }
}