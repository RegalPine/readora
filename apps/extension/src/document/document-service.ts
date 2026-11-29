/**
 * 文档快照服务（ARC-004 §9）。
 *
 * 本地文档一律走 workspace.fs 读磁盘字节（禁止 node:fs，ARC-008 资源边界）；
 * 编辑器内已打开且 dirty 的文档优先取 TextDocument，保证所见即所得。
 * 非 `file:` 的宿主虚拟文档另走一条分支：模型优先，其次按源指针回落到它所代表的
 * 那篇本地 Markdown（`snapshot-pointer.ts`）。
 * 超限文档在此抛出 DOCUMENT_TOO_LARGE，调用方必须在创建面板之前捕获
 * （ARC-004 §8.7 第 4 条：超限早报，不留空白面板）。
 */
import * as vscode from "vscode";
import {
  DOCUMENT_TEXT_MAX_LENGTH,
  READORA_ERROR_CODES,
  type DocumentSnapshot
} from "@readora/contracts";
import { ReaderError } from "../errors";
import { snapshotSourceUri } from "./snapshot-pointer";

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
      // UTF-8 字节数 >= 字符数，先做快速预检再精确校验。
      if (bytes.byteLength > DOCUMENT_TEXT_MAX_LENGTH) {
        throw new ReaderError(
          READORA_ERROR_CODES.DOCUMENT_TOO_LARGE,
          `Document exceeds the ${DOCUMENT_TEXT_MAX_LENGTH} character limit: ${label}`
        );
      }
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new ReaderError(
          READORA_ERROR_CODES.DOCUMENT_UNREADABLE,
          `Document is not valid UTF-8: ${label}`
        );
      }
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
   * 非 `file:` 文档的读取（0.13.3）。
   *
   * 两级回落，顺序不可倒：
   * 1. **宿主把这个 URI 的模型同步给了扩展进程** —— 那它就是唯一所见即所得的事实，
   *    不需要 dirty 判定（虚拟文档没有磁盘可落，dirty 与否都不改变「模型即正文」）。
   *    会话编辑快照、`untitled:` 未保存稿都靠这一级拿到当前内容。
   * 2. **模型不在** —— 按源指针读回它所代表的那篇本地 Markdown，两道闸门一并继承。
   *    解不出指针（无指针 / 非本地源 / 非 Markdown）就保持原有拒绝口径。
   *
   * 已知偏差：第 2 级交回的是**打开那一刻磁盘上的内容**，不是快照那一刻的版本；
   * 同一请求的 before / after 两个快照页因此长得一样。这是「指针只指向文件」的必然
   * 结果，登记在 README v0.13.3；换回快照正文需要宿主把该协议注册给扩展进程。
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
    if (!source) {
      throw new ReaderError(
        READORA_ERROR_CODES.DOCUMENT_UNREADABLE,
        `Cannot read document: ${key}`
      );
    }
    // 身份必须回到宿主给的那串 URI：Edit 开关（ARC-009 §7.2）与 resource.resolve /
    // document.edit 的会话归属判据都读这个字段的协议名 —— 让快照顶替源文件身份，
    // 等于在「快照」页面上给真实文件开写回入口。字节与目录走源，身份不走。
    const snapshot = await this.readLocalSnapshot(
      source,
      `${key} (source ${source.toString()})`
    );
    return { ...snapshot, documentUri: key };
  }
}