/**
 * 宿主虚拟文档「源指针」解析测试（ARC-004 §9，0.13.3）。
 *
 * 钉三件事：
 * 1. 真机那串 URI（Qoder 会话编辑快照）确实解得开 —— 中文走**两层**百分号编码，
 *    查询串本身又被编码一层，任何一层少解都会得到 `%E7%BB%9F` 这种假文件名；
 * 2. 两种 query 形态都要认（宿主 `Uri.parse` 已解码 / 本仓替身与 `URI.from` 复活件
 *    仍是编码形态）。只认夹具那一种，就是在测一个不存在的形状；
 * 3. 拒绝清单比放行清单更重要：解不出就返回 null，调用方保持原有拒绝口径，
 *    绝不把「读不到」换成「读到别的东西」。
 */
import { describe, expect, test, vi } from "vitest";

vi.mock("vscode", async () => await import("../__stubs__/vscode"));

import type * as vscode from "vscode";
import { DOCUMENT_CHANGES_BASE_REF_MAX } from "@readora/contracts";
import {
  gitRevisionPointerForRef,
  gitRevisionSource,
  localDocumentUri,
  snapshotSourceUri
} from "../document/snapshot-pointer";
import { Uri } from "../__stubs__/vscode";

/** 日志里那条源：中文段在 JSON 里被编码了第二次。 */
const SOURCE_URI_STRING =
  "file:///docs/adr/JPA-ADR-002-%E7%BB%9F%E4%B8%80%E4%BA%8B%E4%BB%B6%E6%A8%A1%E5%9E%8B.md";
/** 解完之后应当落到的 path（URI 空间，解码一次）。 */
const SOURCE_PATH = "/docs/adr/JPA-ADR-002-统一事件模型.md";

const POINTER = {
  sessionId: "53452f0a-b9e4-4b3f-af04-cfdb026a5a55",
  requestId: "3c0ae607-9280-47bc-b3d9-4c30c79738b3",
  undoStop: "__aicoding_request_before_672",
  scheme: "file",
  source: SOURCE_URI_STRING
};

/** 快照 URI 的路径段：宿主把它与源文件放在同一个目录下，只有协议不同。 */
const SNAPSHOT_PATH =
  "/docs/adr/JPA-ADR-002-%E7%BB%9F%E4%B8%80%E4%BA%8B%E4%BB%B6%E6%A8%A1%E5%9E%8B.md";

function asUri(value: Uri): vscode.Uri {
  return value as unknown as vscode.Uri;
}

/** 整段 JSON 再被百分号编码一层 —— 宿主交给扩展进程时的真实形态（本仓替身同形）。 */
function encodedSnapshotUri(pointer: unknown = POINTER): vscode.Uri {
  return asUri(
    Uri.parse(
      `chat-editing-snapshot-text-model:${SNAPSHOT_PATH}?${encodeURIComponent(
        typeof pointer === "string" ? pointer : JSON.stringify(pointer)
      )}`
    )
  );
}

/** 真实 vscode-uri 在 `parse` 里就把 query 解码了，`uri.query` 拿到的是现成 JSON。 */
function decodedSnapshotUri(query: string): vscode.Uri {
  return asUri(
    Uri.parse(`chat-editing-snapshot-text-model:${SNAPSHOT_PATH}`).with({ query })
  );
}

describe("snapshotSourceUri：两种 query 形态", () => {
  test("编码形态：整段 JSON 一层 + 中文再一层，两层都要剥", () => {
    const source = snapshotSourceUri(encodedSnapshotUri());
    expect(source).not.toBeNull();
    expect(source!.scheme).toBe("file");
    expect(source!.path).toBe(SOURCE_PATH);
  });

  test("已解码形态：同一份指针解出同一个结果", () => {
    const decoded = snapshotSourceUri(decodedSnapshotUri(JSON.stringify(POINTER)));
    expect(decoded?.path).toBe(SOURCE_PATH);
    expect(decoded?.toString()).toBe(
      (snapshotSourceUri(encodedSnapshotUri()) as vscode.Uri).toString()
    );
  });

  test("解出的源不带 query / fragment：它们不参与字节读取与目录计算", () => {
    const source = snapshotSourceUri(
      decodedSnapshotUri(
        JSON.stringify({ ...POINTER, source: "file:///docs/adr/a.md#intro" })
      )
    );
    expect(source?.path).toBe("/docs/adr/a.md");
    expect(source?.query).toBe("");
    expect(source?.fragment).toBe("");
    expect(source?.toString()).not.toContain("#");
  });

  test("Windows 盘符形态：path 留在 URI 空间（/C:/…），不提前跳操作系统空间", () => {
    const source = snapshotSourceUri(
      decodedSnapshotUri(
        JSON.stringify({ scheme: "file", source: "file:///C:/docs/adr/a.md" })
      )
    );
    expect(source?.path).toBe("/C:/docs/adr/a.md");
  });

  test("file: 文档不需要指针：一律 null，不留下「解错」这一步", () => {
    expect(snapshotSourceUri(asUri(Uri.file(SOURCE_PATH)))).toBeNull();
  });

  test("对解出来的源再解一次仍是 null（没有递归接管空间）", () => {
    const source = snapshotSourceUri(encodedSnapshotUri());
    expect(source).not.toBeNull();
    expect(snapshotSourceUri(source as vscode.Uri)).toBeNull();
  });
});

describe("snapshotSourceUri：拒绝清单", () => {
  test("无查询串 / 版本号式查询串都不进解析器", () => {
    expect(
      snapshotSourceUri(asUri(Uri.parse("chat-editing-snapshot-text-model:/docs/a.md")))
    ).toBeNull();
    expect(
      snapshotSourceUri(
        asUri(Uri.parse("chat-editing-snapshot-text-model:/docs/a.md").with({ query: "1-3" }))
      )
    ).toBeNull();
  });

  for (const [name, query] of [
    ["非法 JSON", "{not json}"],
    ["顶层是数组", JSON.stringify([POINTER])],
    ["顶层是字符串", '"file:///docs/a.md"'],
    ["缺 source", JSON.stringify({ scheme: "file" })],
    ["source 非字符串", JSON.stringify({ source: 42 })],
    ["source 空串", JSON.stringify({ source: "" })],
    ["source 是相对路径", JSON.stringify({ source: "docs/adr/a.md" })],
    ["source 是 git 协议", JSON.stringify({ source: "git:/docs/adr/a.md" })],
    ["source 是 untitled", JSON.stringify({ source: "untitled:Untitled-1.md" })],
    ["source 不是 Markdown", JSON.stringify({ source: "file:///docs/adr/a.png" })],
    ["source 没有扩展名", JSON.stringify({ source: "file:///docs/adr/README" })]
  ] as const) {
    test(`${name}：解不出，返回 null`, () => {
      expect(snapshotSourceUri(decodedSnapshotUri(query))).toBeNull();
    });
  }

  test("宿主自述 scheme 不是 file：即使 source 长得像本地文件也拒绝", () => {
    expect(
      snapshotSourceUri(
        decodedSnapshotUri(JSON.stringify({ ...POINTER, scheme: "git" }))
      )
    ).toBeNull();
  });

  test("超长查询串不进 JSON.parse（指针形态远短于此）", () => {
    const padded = JSON.stringify({ ...POINTER, noise: "x".repeat(5_000) });
    expect(padded.length).toBeGreaterThan(4_096);
    expect(snapshotSourceUri(decodedSnapshotUri(padded))).toBeNull();
  });
});

describe("localDocumentUri：目录与字节基准的唯一入口", () => {
  test("file: 原样交回同一个 URI", () => {
    const file = asUri(Uri.file("/docs/src/read.md"));
    expect(localDocumentUri(file)).toBe(file);
  });

  test("快照换成它的源", () => {
    expect(localDocumentUri(encodedSnapshotUri()).path).toBe(SOURCE_PATH);
    expect(localDocumentUri(encodedSnapshotUri()).scheme).toBe("file");
  });

  test("git 修订版换成指针 path 对应的本地路径（0.13.4）", () => {
    const local = localDocumentUri(gitRevisionUri("HEAD"));
    expect(local.scheme).toBe("file");
    expect(local.path).toBe(GIT_PATH);
  });

  test("解不出指针的虚拟协议保持原样，下游拒绝口径不变", () => {
    const untitled = asUri(Uri.parse("untitled:Untitled-1.md"));
    expect(localDocumentUri(untitled)).toBe(untitled);
    expect(localDocumentUri(untitled).scheme).toBe("untitled");
  });
});

/* ------------------------- git 修订版指针（0.13.4） ------------------------- */

/**
 * 真机日志那条 URI：path 段与查询串里的 path 同形，中文在 JSON 里被再编码一层。
 * `gitRevisionQuery` 直接把查询串塞进 `with`，给的形态与宿主 `Uri.parse` 后的真实
 * URI 一致（query 已解码）；双重编码形态由 `gitRevisionUri` 钉（本仓替身不解码 query，
 * 两种入口都要认是 0.13.3 定下的口径）。
 */
const GIT_PATH = "/poc/reports/POC-07-实验报告.md";
const GIT_PATH_ENCODED =
  "/poc/reports/POC-07-%E5%AE%9E%E9%AA%8C%E6%8A%A5%E5%91%8A.md";

function gitRevisionQuery(query: string): vscode.Uri {
  return asUri(Uri.parse(`git:${GIT_PATH_ENCODED}`).with({ query }));
}

function gitRevisionUri(ref: string, path = GIT_PATH_ENCODED): vscode.Uri {
  return gitRevisionQuery(JSON.stringify({ path, ref }));
}

describe("gitRevisionSource：宿主修订版指针", () => {
  test("真机形态：{path, ref} 解出 file: 基准，中文两层编码都剥掉", () => {
    const revision = gitRevisionSource(gitRevisionUri("HEAD"));
    expect(revision).not.toBeNull();
    expect(revision!.uri.scheme).toBe("file");
    expect(revision!.uri.path).toBe(GIT_PATH);
    expect(revision!.ref).toBe("HEAD");
  });

  test("ref 空串是合法形态（暂存区 index 那一版），不会被当缺失", () => {
    expect(gitRevisionSource(gitRevisionUri(""))?.ref).toBe("");
  });

  test("query 已是现成 JSON（宿主 parse 后形态）也认", () => {
    const decoded = asUri(
      Uri.parse(`git:${GIT_PATH_ENCODED}`).with({
        query: JSON.stringify({ path: GIT_PATH, ref: "b3f1a2c" })
      })
    );
    const revision = gitRevisionSource(decoded);
    expect(revision?.uri.path).toBe(GIT_PATH);
    expect(revision?.ref).toBe("b3f1a2c");
  });

  test("整段 JSON 再编码一层（替身 / URI.from 复活件形态）也认", () => {
    const encoded = asUri(
      Uri.parse(
        `git:${GIT_PATH_ENCODED}?${encodeURIComponent(
          JSON.stringify({ path: GIT_PATH_ENCODED, ref: "HEAD" })
        )}`
      )
    );
    expect(gitRevisionSource(encoded)?.uri.path).toBe(GIT_PATH);
  });

  test("path 段带 query / fragment 不进基准：解出的源一律清掉它们", () => {
    const revision = gitRevisionSource(gitRevisionUri("HEAD", `${GIT_PATH}#s1`));
    expect(revision?.uri.toString()).not.toContain("#");
    expect(revision?.uri.query).toBe("");
    expect(revision?.uri.fragment).toBe("");
  });

  test("Windows 盘符形态：path 留在 URI 空间（/C:/…）", () => {
    const revision = gitRevisionSource(gitRevisionUri("HEAD", "/C:/poc/reports/read.md"));
    expect(revision?.uri.path).toBe("/C:/poc/reports/read.md");
  });

  test("拒绝清单：非 git 协议 / path 缺失或相对 / ref 非串 / 非法 JSON / 非 Markdown / 超长", () => {
    const candidates: [string, vscode.Uri][] = [
      ["非 git 协议塞同名键", encodedSnapshotUri(JSON.stringify({ path: GIT_PATH, ref: "HEAD" }))],
      ["缺 path", gitRevisionQuery(JSON.stringify({ ref: "HEAD" }))],
      ["path 是相对路径", gitRevisionQuery(JSON.stringify({ path: "reports/read.md", ref: "HEAD" }))],
      ["ref 非字符串", gitRevisionQuery(JSON.stringify({ path: GIT_PATH, ref: { hash: "x" } }))],
      ["非法 JSON", gitRevisionQuery("{not json}")],
      ["path 不是 Markdown", gitRevisionQuery(JSON.stringify({ path: "/poc/a.png", ref: "HEAD" }))],
      ["超长查询串", gitRevisionQuery(JSON.stringify({ path: GIT_PATH, ref: "x".repeat(5_000) }))]
    ];
    for (const [name, uri] of candidates) {
      expect(gitRevisionSource(uri), name).toBeNull();
    }
  });
});

/* --------------------- 基线 URI 拼接（0.14.0 改动标记） --------------------- */

describe("gitRevisionPointerForRef：把修订版指针换成另一个版本", () => {
  const queryOf = (uri: vscode.Uri): Record<string, unknown> =>
    JSON.parse(uri.query) as Record<string, unknown>;

  test("只换 ref：path 段与其余查询键原样留着（宿主 parse 后的现成 JSON 形态）", () => {
    const hostForm = asUri(
      Uri.parse(`git:${GIT_PATH_ENCODED}`).with({
        query: JSON.stringify({ path: GIT_PATH, ref: "HEAD", repo: "/poc" })
      })
    );
    const base = gitRevisionPointerForRef(hostForm, "HEAD^");
    expect(base).not.toBeNull();
    expect(base!.scheme).toBe("git");
    // path 段一字未动：`toString()` 重编码后仍是宿主那串百分号形态（provider 靠它定位文件）。
    expect(base!.toString()).toContain(GIT_PATH_ENCODED);
    expect(queryOf(base!)).toEqual({ path: GIT_PATH, ref: "HEAD^", repo: "/poc" });
  });

  test("path 值仍是百分号编码的形态（真机日志那种）也拼得出，不把编码再剥一层", () => {
    // `parseRevisionPointer` 只**解一次**码给目录基准用，record 里那串保持宿主原样；
    // provider 拿到的查询串因此与宿主自己写的逐字相同，只多了 `^`。
    const base = gitRevisionPointerForRef(gitRevisionUri("HEAD"), "HEAD^");
    expect(base).not.toBeNull();
    expect(queryOf(base!)).toEqual({ path: GIT_PATH_ENCODED, ref: "HEAD^" });
    expect(base!.toString()).toContain(GIT_PATH_ENCODED);
  });

  test("不猜宿主：未知键不能被丢，中文路径不能被再编码", () => {
    const base = gitRevisionPointerForRef(
      asUri(
        Uri.parse(`git:${GIT_PATH_ENCODED}`).with({
          query: JSON.stringify({ path: GIT_PATH, ref: "HEAD", staged: true, extra: "~" })
        })
      ),
      "b3f1a2c^"
    );
    expect(queryOf(base!)).toEqual({
      path: GIT_PATH,
      ref: "b3f1a2c^",
      staged: true,
      extra: "~"
    });
  });

  test("拒绝清单：非修订版 / 同版本 / 空 ref / 超载荷上限", () => {
    const uri = gitRevisionUri("HEAD");
    const rejects: [string, vscode.Uri | null][] = [
      ["同版本不必重读", gitRevisionPointerForRef(uri, "HEAD")],
      ["空 ref 不是一版", gitRevisionPointerForRef(uri, "")],
      ["超上限不进载荷", gitRevisionPointerForRef(uri, "r".repeat(DOCUMENT_CHANGES_BASE_REF_MAX + 1))],
      ["非 git 协议", gitRevisionPointerForRef(encodedSnapshotUri(), "HEAD^")],
      ["解不出指针", gitRevisionPointerForRef(asUri(Uri.parse("untitled:Untitled-1.md")), "HEAD^")]
    ];
    for (const [name, outcome] of rejects) {
      expect(outcome, name).toBeNull();
    }
  });

  test("上限内的长 ref 仍可用（边界不是拍脑袋定的）", () => {
    const base = gitRevisionPointerForRef(
      gitRevisionUri("HEAD"),
      "r".repeat(DOCUMENT_CHANGES_BASE_REF_MAX)
    );
    expect(queryOf(base!).ref).toHaveLength(DOCUMENT_CHANGES_BASE_REF_MAX);
  });
});
