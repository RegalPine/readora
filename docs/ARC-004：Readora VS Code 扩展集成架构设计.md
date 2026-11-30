# ARC-004：Readora VS Code 扩展集成架构设计

| 属性 | 内容 |
|---|---|
| 文档编号 | ARC-004 |
| 文档名称 | VS Code 扩展集成架构设计 |
| 文档版本 | 1.7.0 |
| 文档状态 | Final |
| 所属产品 | Readora |
| 关联文档 | PRD-001、PRD-002、ARC-001、ARC-002、ARC-003、ARC-009（就地编辑） |
| 开发语言 | TypeScript |
| 运行平台 | Visual Studio Code |
| 核心 API | VS Code Extension API |
| UI 运行环境 | Webview |

---

## 1. 设计目标

### 1.1 核心目标

建立 Readora 与 VS Code 的集成架构，实现：

1. 扩展激活与生命周期管理。
2. 阅读器命令注册。
3. Markdown 文档读取。
4. Webview 创建和管理。
5. Extension Host 与 Webview 通信。
6. 文件变化监听和文档刷新。
7. 本地资源 URI 转换。
8. 阅读器状态恢复。
9. 多文档阅读会话管理。
10. Webview 安全配置。

### 1.2 设计原则

| 原则 | 说明 |
|---|---|
| VS Code Native | 遵循 VS Code 扩展生命周期 |
| Host Isolation | Host 与 Webview 职责隔离 |
| Message Based | 跨运行环境只通过消息通信 |
| Resource Controlled | 文件资源由 Host 管理 |
| Disposable | 所有监听和资源可释放 |
| Session Oriented | 按阅读会话管理状态 |
| Secure by Default | 默认启用安全限制 |

### 1.3 非目标

本模块不负责：

- Markdown 解析算法。
- Mermaid 图形布局。
- React 组件实现。
- 主题 Token 设计。
- 文档知识图谱。
- 云端同步。
- 独立文件管理器。

---

## 2. VS Code 扩展架构

### 2.1 运行环境

系统由两个独立运行环境构成。

**Extension Host**

运行 TypeScript 扩展代码，能够访问 VS Code Extension API。

主要负责：

- 扩展激活。
- 命令注册。
- 工作区文件访问。
- 文档读取。
- 文件监听。
- Webview 管理。
- 配置管理。
- 状态持久化。

**Webview**

运行阅读器前端应用。

主要负责：

- 阅读器界面。
- Markdown 内容展示。
- Mermaid 图形展示。
- 阅读交互。
- 面板布局。
- 搜索交互。
- 局部 UI 状态。

### 2.2 架构图

```mermaid
flowchart TB
    subgraph VSC["Visual Studio Code"]
        A[Extension Host]
        B[Workspace API]
        C[Command API]
        D[Configuration API]
        E[FileSystem API]
    end

    subgraph EXT["Readora"]
        F[Extension Entry]
        G[Command Registry]
        H[Document Service]
        I[Reader Session Manager]
        J[Webview Manager]
        K[Message Router]
        L[State Manager]
    end

    subgraph WEB["Webview Runtime"]
        M[React Application]
        N[Reader Shell]
        O[Markdown Canvas]
        P[Diagram Components]
        Q[Interaction Layer]
    end

    A --> F
    F --> G
    G --> I
    I --> H
    I --> J
    H --> B
    H --> E
    G --> C
    H --> K
    J --> K
    K <--> M
    M --> N
    N --> O
    O --> P
    N --> Q
    D --> L
    L --> K
```

### 2.3 关键约束

1. Webview 不得直接导入 `vscode` 模块。
2. Webview 不得直接访问本地文件系统。
3. Host 不负责 DOM 操作。
4. 所有跨边界操作必须经过消息协议。
5. 文件 URI 不得直接作为 Webview 可访问路径。
6. Webview 被销毁后必须释放关联资源。

---

## 3. Extension Entry

### 3.1 激活入口

入口文件：

`apps/extension/src/extension.ts`（工程结构见 IMP-001 §4.1）

负责：

- 接收 VS Code 激活上下文。
- 初始化服务。
- 注册命令。
- 注册配置监听。
- 注册文件监听。
- 管理 Disposable。

示例：

```typescript
import * as vscode from "vscode";

export function activate(
  context: vscode.ExtensionContext
): void {
  const application = createReaderApplication(context);

  application.activate();
}

export function deactivate(): void {
  // Application lifecycle cleanup.
}
```

实际工程应确保所有注册的 Disposable 由扩展上下文或统一生命周期容器管理。

### 3.2 激活策略

采用按需激活。

推荐通过 `package.json` 的 `activationEvents` 和 `contributes.commands` 声明命令激活条件。

不需要在 VS Code 启动时无条件创建 Webview。

### 3.3 服务初始化

初始化顺序：

```mermaid
flowchart TD
    A[Extension Activation]
    B[Initialize Configuration]
    C[Initialize Document Service]
    D[Initialize Session Manager]
    E[Initialize Webview Manager]
    F[Register Commands]
    G[Register Event Listeners]
    H[Application Ready]

    A --> B
    B --> C
    C --> D
    D --> E
    E --> F
    F --> G
    G --> H
```

---

## 4. Command Registry

### 4.1 命令定义

正式命令命名以 BRAND-001 为准：

| 命令 ID | 功能 | 优先级 | 关联需求 |
|---|---|---|---|
| readora.openReader | 打开阅读器 | P0 | F10-001、F10-003 |
| readora.openToSide | 在侧边打开 | P0 | F10-003、F07-006 |
| readora.focusMode | 切换专注模式 | P0 | F07-001 |
| readora.toggleOutline | 切换目录 | P0 | F07-008 |
| readora.refresh | 刷新阅读器 | P0 | F10-009 |

说明：

1. 早期草案中的 `readora.open`、`readora.toggle`、`readora.resetLayout` 已废弃，不再注册。
2. `focusMode` / `toggleOutline` 对应的沉浸阅读与侧栏显隐在 PRD-001 中为 P0，故命令优先级为 P0。
3. `refresh` 在没有活动编辑器时回退到会话自身的文档。
4. 命令目标解析：资源管理器入口传入的 URI 由统一的命令目标解析逻辑处理，非 Markdown 资源走显式拒绝。

### 4.2 命令执行流程

```mermaid
sequenceDiagram
    participant U as User
    participant V as VS Code
    participant C as Command Registry
    participant S as Session Manager
    participant W as Webview Manager

    U->>V: Execute Command
    V->>C: Invoke Command
    C->>S: Create or Find Session
    S->>W: Open Webview
    W-->>S: Webview Ready
    S-->>C: Session Result
    C-->>U: Reader Opened
```

### 4.3 命令处理要求

- 命令只负责接收参数和调用应用服务。
- 不允许命令处理函数直接承担 Markdown 解析。
- 不允许重复创建同一文档的阅读会话。
- 命令执行失败必须提供可理解的错误提示。
- 打开侧边阅读器时遵循 VS Code 原生编辑器布局。

### 4.4 贡献点与入口矩阵

本节依据 AUD-001 §13.4 的规范链归因补设：F10 入口需求此前只在 PRD-001 需求表出现，架构与任务层无对应条目，导致 F10-002（P0）缺口穿过 M2～M7 未被发现。入口可达性自此成为本节的显式设计内容。

入口矩阵（V1.1.0 起）：

| 入口 | 贡献点 | when 条件 | 命令 | 关联需求 |
|---|---|---|---|---|
| 命令面板 | contributes.commands | 无（全局可见） | openReader / openToSide / focusMode / toggleOutline / refresh | F10-001 |
| 编辑器右键菜单 | contributes.menus.editor/context | editorLangId == markdown | openReader / openToSide | F10-002 |
| 资源管理器右键菜单 | contributes.menus.explorer/context | resourceExtname 匹配 .md / .markdown | openReader / openToSide | F10-002 |
| 快捷键 | contributes.keybindings | 见 §4.5 | openReader 等 | F10-005 |

when 口径与 manifest 回归护栏：

1. 菜单条目只允许引用已注册命令。
2. 每条菜单必须携带明确的 when 条件，不得无 when 全局挂载。
3. when 条件必须覆盖扩展支持的文件类型表（.md / .markdown）。
4. 以上三条由 manifest 回归测试固化，manifest 变更必须复跑。

F10-004（Markdown 文件关联，P1）决策（M6 复核后更新）：

1. 贡献 `customEditors`，`priority` 取 **option**：文本编辑器仍是 `.md` / `.markdown` 的默认打开方式，readora 只是「打开方式」候选，最保守、不改变既有双击行为。

   > **1.6.0 修订（本条决策反转）**：`priority` 已由 **option** 改为 **default**，readora 成为
   > `.md` / `.markdown` 的默认打开方式。反转的理由不是「当初保守错了」，而是 option 那一条
   > 留了一个实现侧无法收拾的口子：**原生面包屑里选同级文件走的是宿主 `editorService.openEditor`，
   > 它只传目标 resource 与打开选项，不继承当前编辑器类型**，公开扩展 API 又没有针对这一事件的
   > 接管点 —— 于是「在阅读器里读到一半、点面包屑换一篇就掉回文本编辑器」是一条我们**修不掉**的
   > 缺陷（曾登记为已知限制）。改成 default 后这条路径由宿主的默认关联自然解析到 readora，
   > 缺陷整条消失，代价是接管了用户原有的双击习惯。两项护栏：
   > ① 文本编辑器没有被剥夺，右键「打开方式」随时切回；② 用户自己配的
   > `workbench.editorAssociations` 优先于本篇的声明（宿主解析顺序：无 `exclusive` 编辑器时
   > 用户关联直接胜出），所以 `"*.md": "default"` 可长期退回原行为。
   > `openReader` / `openToSide` 与两条右键菜单**全部保留**：它们的职责从「唯一的进阅读器入口」
   > 变成「文档已在文本编辑器里时一键切进阅读器」。

2. 采用 `CustomReadonlyEditorProvider`（只读）而非 `CustomTextEditorProvider`：readora 是阅读器不承担编辑/脏态/保存，只读形态免掉那一整套生命周期设计。宿主据此在编辑器上方给出**原生面包屑**与同级文件切换，顶栏自绘面包屑整条与 `document.list` 通道因此删除（避免两层冗余导航，见 §8.3 更正）。

   > **1.3.0 修订（F12 就地编辑）**：本条决策**维持不变**，但适用边界需要说清。
   > 新增就地编辑能力（ARC-009）时重新评估过是否要换 `CustomTextEditorProvider`，结论是不要：
   > 该形态的代价是接管 `saveCustomDocument` / `saveCustomDocumentAs` / `revertCustomDocument` / backup
   > 全套生命周期，而我们的写回目标就是宿主已经持有的那个 `TextDocument` 模型 —— 撤销栈、脏态
   > 标记、`Ctrl+S`、git 装饰、保存冲突提示都是宿主已经做得比我们可做的更好的东西。
   > 因此只读 provider + `WorkspaceEdit` 写回（§9.4）是正确组合，且与 M6 面包屑那条
   > 「用 VS Code 的，不用自己实现」保持同一条设计口径。
3. 右键菜单（F10-002）与命令面板的 `openReader` / `openToSide` 继续保留，内部改走 `vscode.openWith`（见 §7）。1.6.0 起它们是**冗余入口而非唯一入口**，保留理由见上面第 1 条的修订注记。

### 4.5 快捷键与冲突规避

实际键位基线（V1.1.x，依据 AUD-001 §7 偏差 D-3 登记）：

| 功能 | macOS | Windows / Linux | when |
|---|---|---|---|
| 打开阅读器 | cmd+alt+r | ctrl+alt+r | 无（全局） |
| 专注模式 | cmd+alt+f | ctrl+alt+f | readora.readerActive |
| 切换目录 | cmd+alt+o | ctrl+alt+o | readora.readerActive |
| 内容宽度增减 | cmd+alt+← / → | ctrl+alt+← / → | readora.readerActive |
| 文档内搜索 | cmd+f | ctrl+f | Webview 内接管（见 ARC-007 §9） |
| 关闭浮层 | Escape | Escape | Webview 内接管 |
| 激活就地编辑（编辑模式开启且焦点在带把手的 idle 区块） | e | e | **Webview 内接管**（ARC-009 §6.3.7，1.4.0 新增） |
| 打开编辑手册（编辑模式开启） | ? | ? | **Webview 内接管**（ARC-009 §7.5，1.7.0 新增） |

**为什么最后两行不进 `contributes.keybindings`**：单键 `e` 做成宿主全局键位会**吃掉宿主 Markdown 编辑器里的字母 e** —— 那正是本表设「Webview 内接管」这一列的原因（上表两行 `cmd+f` / Escape 是先例）。接管后的判据比键位本身更窄：`editMode` 开启、文档可写（`file:`）、未被搜索 / 导出挂起、`event.target` 落在带 `data-readora-editable` 的区块上、且该区块处于 **`idle` 态**（活动单元里敲字母 `e` 就是打一个字，不重新激活）。`?` 同形但方向相反：它只在 `editMode` 开着且手册自己未开时注册，让路判据四条（已被 `preventDefault`、更上层浮层在场、带修饰键、**落点是输入件** —— `input` / `textarea` / `select` / `contenteditable`，详见 ARC-009 §7.5）；正在改的那一块里按 `?` 就是打出一个问号。两条都因此对本篇的通道清单**零影响**：不发任何消息，纯 View 侧行为。

与 PRD-002 §14 的偏差说明（D-3）：

1. PRD-002 §14 建议的 `Ctrl/Cmd+Shift+M`（打开）、`Ctrl/Cmd+ +/−/0`（字号）、`Ctrl/Cmd+Shift+F`（专注）与实际键位不一致。
2. `Cmd+Shift+F` 与宿主全局搜索冲突，实现采用 `cmd+alt+f` 的规避理由成立。
3. 打开命令已具备全局键位；字号快捷键尚未提供，属后续补齐项。
4. PRD-002 §14 的键位表修订属后续文档治理轮次；在修订完成前，以本节为实现事实的登记处，不允许两套事实长期并存而不登记。

---

## 5. Document Service

### 5.1 职责

Document Service 是 Host 侧的文档访问入口。

负责：

- 获取文档 URI。
- 读取 Markdown 内容。
- 获取文件元数据。
- 监听文件变化。
- 检查文件是否存在。
- 管理文档版本。

### 5.2 文档数据结构

```typescript
interface ReaderDocument {
  uri: string;
  version: number;
  languageId: string;
  content: string;
  fileName: string;
  lastModified?: number;
}
```

### 5.3 文档读取接口

```typescript
interface DocumentService {
  read(uri: string): Promise<ReaderDocument>;

  exists(uri: string): Promise<boolean>;

  watch(
    uri: string,
    listener: (document: ReaderDocument) => void
  ): Disposable;
}
```

这里的 `Disposable` 应采用 VS Code 兼容的资源释放约定，实际实现可直接使用 `vscode.Disposable`。

### 5.4 文件访问原则

优先使用 VS Code 文件系统抽象：

- `vscode.workspace.fs.readFile`
- `vscode.workspace.fs.stat`
- `vscode.workspace.createFileSystemWatcher`

不得假设所有文档都位于本地磁盘。

这样可以为远程工作区和 VS Code 虚拟文件系统保留兼容空间。

> **1.6.1 修订（0.13.3，宿主虚拟文档的源指针）**：上面那句「不得假设位于本地磁盘」在实现里
> 一直只走到「读不到就报错」这一步，而宿主会把**带显式 viewType 的打开请求**塞给 provider，
> 不受 manifest `customEditors.selector[].scheme` 约束。实测现场：Qoder 展示会话编辑快照时用
> `chat-editing-snapshot-text-model:/…md?{"sessionId":…,"scheme":"file","source":"file:///…md"}`
> 打开，该协议只在渲染进程存在、没有注册给扩展进程，`fs.readFile` 必然失败 → `DOCUMENT_UNREADABLE`
> → 宿主再抛一条次生的 `Assertion Failed`。读取口径从此固定为三条分支：
>
> 1. `file:` —— 维持原样：dirty 模型优先，否则 `fs.readFile`。
> 2. 非 `file:` 且宿主已把该 URI 的模型同步过来 —— **模型就是正文的唯一事实**，不做 dirty 判定
>    （虚拟文档没有磁盘可落；`untitled:` 与快照都走这一级）。
> 3. 非 `file:` 且模型不在 —— 解查询串里的源指针（`source` 必须是 `file:` 且路径是 Markdown，
>    `scheme` 自述非 `file` 即拒），按源文件读回磁盘字节；解不出就维持原有拒绝口径。
>
> 两条硬约束：**分支 3 只换「字节与目录」的基准，不换文档身份** —— 交给 View 的 `documentUri`
> 必须仍是宿主给的那串，否则快照页面会被当成 `file:` 文档，Edit 开关与写回归属一起失守
> （ARC-009 §7.2）；**分支 3 交回的是打开那一刻磁盘上的内容**，不是快照那一刻的版本，
> 同一请求的 before / after 两个快照页因此长得一样。授权根与相对引用同步落到源文件目录
> （ARC-008 §5.1），否则会出现「正文读得到、图片全断」的半个快照页。护栏：
> `snapshot-pointer.spec.ts`（两种 query 形态 + 拒绝清单）、`snapshot-document.spec.ts`
> （provider 端到端的身份 / 根 / 越界 / 模型优先四条）。

> **1.6.2 修订（0.13.4，`git:` 修订版入表）**：上面那三条现在扩为**四条**，新增一级是宿主内置 Git
> 扩展的修订版 URI：历史版本（时间线 /「打开修订版」/ 差异侧）以
> `git:/…md?{"path":"…","ref":"HEAD"}` 带显式 viewType 进到 provider，selector 同样拦不住。实测现场
> 是 0.13.3 的用户日志：同一篇带中文名的 md 被 `ref` 为 `HEAD` 与空串两种形态各撞一次
> `DOCUMENT_UNREADABLE` + 宿主次生断言。
>
> 这一级与前三条有一个实质差别：**`git:` 的 FileSystemProvider 已注册给扩展进程**，所以能拿到
> `ref` 那一版的真实字节 —— 先拿**原 URI** 走 `fs.readFile`，读不到（仓库失效、ref 被回收、无 git
> 扩展）才退到工作树文件，两边都读不到才 `DOCUMENT_UNREADABLE`，且消息把宿主那串、指针路径与
> `ref` 三个名字都报出来。两道闸门（字节预检 + UTF-8 fatal + 字符数上限）与 `file:` 分支共用同一
> 份实现，不允许只在其中一边生效。**「未落盘的模型优先」只属于兜底那一级**：这一页的语义是「`ref`
> 那一版长什么样」，拿工作区的未保存内容顶替 HEAD 会把历史页变成工作区副本。
>
> 硬约束一字不改：`documentUri` 仍是那串 `git:`（所以 Edit 对历史版本天然只读，ARC-009 §7.2 的
> `scheme !== "file"` 一路照旧回 `TARGET_INVALID`）、`version` 固定取快照空间的 `0`（宿主不为 `git:`
> 同步模型，没有可比对的计数线）。拒绝清单仍比放行清单重要：只有 `scheme === "git"`、`path` 是
> 绝对路径、`ref` 是字符串（允许空串 —— 1.7.0 按实测更正：那是**暂存区（index）那一版**，即
> `git show :path`，不是工作树）且路径是 Markdown 才接管，**其余协议塞同名键
> 也不算**（钉在 `snapshot-pointer.spec.ts` 的「非 git 协议」那一条）。manifest `selector[].scheme`
> 仍只列 `file`：本轮只修「已被送进来」这条路，不抢 Git 历史 / 差异视图的默认编辑器资格。
>
> 已登记偏差：兜底一级交回的是工作树当前内容而非 `ref` 那一版，只在读不到真字节时发生（README
> v0.13.4）。护栏：`snapshot-document.spec.ts` 的「git 修订版读取」组（provider 字节优先 / 工作树
> 兜底 / 未落盘模型优先 / 三名字报错 / 体积闸门 / 端到端身份与资源根）；测试替身为此补上
> `registerFileSystemProvider`（只建模 `readFile` 一路）—— 不补就只能永远命中兜底，「修订版优先」
> 这条分支在测试里等于不存在。

---

## 6. Reader Session Manager

### 6.1 设计目标

以阅读会话为单位管理文档、Webview 和阅读状态。

一个阅读会话代表一个独立的阅读上下文。

### 6.2 Session 结构

```typescript
interface ReaderSession {
  id: string;
  documentUri: string;
  webviewPanel: vscode.WebviewPanel;
  documentVersion: number;
  state: ReaderSessionState;
  createdAt: number;
}

interface ReaderSessionState {
  scrollPosition?: number;
  activeHeading?: string;
  leftPanelVisible?: boolean;
  rightPanelVisible?: boolean;
  focusMode?: boolean;
}
```

### 6.3 会话管理规则

- 每个会话具有唯一 ID。
- 会话与文档 URI 关联。
- 同一文档默认复用已有会话。
- 用户明确选择独立打开时允许创建新会话。
- 会话销毁时释放文件监听和消息处理器。
- 会话状态不得与其他文档混用。

### 6.4 会话状态流转

```mermaid
stateDiagram-v2
    [*] --> Created
    Created --> Initializing
    Initializing --> Ready
    Initializing --> Failed
    Ready --> Updating
    Updating --> Ready
    Ready --> Disposed
    Failed --> Disposed
    Disposed --> [*]
```

### 6.5 多文档策略

第一阶段采用：

- 一个文档对应一个默认阅读会话。
- 不同文档拥有独立阅读状态。
- 同一文档重复打开时优先聚焦已有面板。
- 允许使用 VS Code 的分栏能力打开不同文档。

不在第一阶段实现复杂的标签页管理系统。

---

## 7. Webview Manager

### 7.1 职责

Webview Manager 负责：

- 创建 WebviewPanel。
- 配置 Webview 资源访问。
- 设置 HTML。
- 注入应用入口。
- 初始化消息监听。
- 恢复 Webview 状态。
- 销毁 Webview。

### 7.2 创建配置

示例：

```typescript
const panel = vscode.window.createWebviewPanel(
  "readora",
  "Readora",
  vscode.ViewColumn.Active,
  {
    enableScripts: true,
    retainContextWhenHidden: true,
    localResourceRoots: [
      vscode.Uri.joinPath(
        context.extensionUri,
        "dist",
        "webview"
      ),
      vscode.Uri.joinPath(
        context.extensionUri,
        "resources"
      )
    ]
  }
);
```

说明：

- `localResourceRoots` 只允许访问必要资源目录。
- 不应把整个工作区加入 `localResourceRoots`。
- `retainContextWhenHidden` 启用（1.1.0 修订，见 ADR-004-004）：配合 `state.save` / `state.restore` 保证会话内阅读状态保持，避免隐藏面板重新显示时的重建成本与状态丢失。
- 跨会话状态记忆不属于该配置的职责（见 §12）。

> **1.7.0 修订（M6 迁移到自定义编辑器）**：上面的 `createWebviewPanel` 直接建面板的写法
> 已被 `registerCustomEditorProvider`（`CustomReadonlyEditorProvider`）取代——面板由宿主在
> 用户以 readora「打开方式」选中某文档时创建，交给 `resolveCustomEditor(document, panel, token)`。
> 装配职责不变，只是入口搬进 provider：`openCustomDocument` 认领 URI 并管 dispose，
> `resolveCustomEditor` 先读快照（读失败即抛，宿主丢弃这次打开、不留面板），再把
> `panel.webview.options = { enableScripts: true, localResourceRoots }` 与 HTML 交 WebviewManager，
> 其中 `localResourceRoots` 取自 `panelResourceRoots(documentUri)`（在原有 dist/webview、resources
> 之外增补文档目录与所属 workspace folder）。`retainContextWhenHidden` 改由注册项的
> `webviewOptions` 提供；`openReader` / `openToSide` / `document.navigate` 绝对通道统一走
> `vscode.openWith(uri, viewType, { viewColumn })`。切换为编辑器形态后，宿主原生面包屑接管
> 文档路径链与同级切换；顶栏再留一条即两层冗余导航，故 Webview 顶栏面包屑**整条删除**（PRD-003 §10.5）。

### 7.3 Webview HTML

Webview 页面由 Host 注入。

基本结构：

```html
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta
    name="viewport"
    content="width=device-width, initial-scale=1.0"
  />
  <meta
    http-equiv="Content-Security-Policy"
    content="default-src 'none';"
  />
  <title>Readora</title>
</head>
<body>
  <div id="root"></div>
  <script nonce="{{nonce}}" src="{{scriptUri}}"></script>
</body>
</html>
```

实际实现必须通过 VS Code 生成的 Webview URI 替换资源地址，并使用动态 nonce 和经过验证的 CSP 配置。

不得直接拼接用户输入生成 HTML。

---

## 8. Host 与 Webview 消息协议

### 8.1 设计目标

建立统一消息通信机制。

通信采用：

- Host → Webview：`webview.postMessage()`
- Webview → Host：`acquireVsCodeApi().postMessage()`
- Host 接收：`onDidReceiveMessage`

### 8.2 消息结构

```typescript
interface MessageEnvelope<T = unknown> {
  id: string;
  type: string;
  version: 1;
  payload: T;
}

interface MessageResponse<T = unknown> {
  id: string;
  success: boolean;
  payload?: T;
  error?: {
    code: string;
    message: string;
  };
}
```

### 8.3 消息分类

| 消息类型 | 方向 | 用途 |
|---|---|---|
| reader.ready | View → Host | 页面初始化完成 |
| document.load | Host → View | 初始化文档 |
| document.update | Host → View | 文档内容更新 |
| document.open | View → Host | 打开目标文档 |
| document.navigate | View → Host | 跳转文档 |
| resource.resolve | View → Host | 资源请求 |
| theme.update | Host → View | 主题更新 |
| config.update | Host → View | 配置更新 |
| state.save | View → Host | 保存阅读状态 |
| state.restore | Host → View | 恢复阅读状态 |
| reader.error | View → Host | 页面错误通知 |
| reader.viewState | Host → View | 视图状态下发（focusMode / 左右栏可见性） |
| config.patch | View → Host | 阅读偏好写回（字号 / 行高 / 字族 / 主题） |
| metrics.report | View → Host | 渲染指标上报（F11-014） |
| export.request | View → Host | 导出请求（顶栏菜单与三条命令汇合的唯一入口） |
| export.capture | Host → View | 向 View 索取当前帧（只在保存对话框确认之后发出） |
| export.data | View → Host | 正文序列化结果，交 Host 组装与写盘 |
| document.edit | View → Host | 区块源行范围写回（就地编辑，ARC-009） |

本表原列 11 条，与实现的消息注册表（`packages/contracts` 的 `MESSAGE_TYPES`）
已不一致，本次补齐到 18 条。补设的各条各有推导依据，它们不是实现自行发明的通道：

1. `reader.viewState`（M4）：§6.2 把 focusMode / leftPanelVisible / rightPanelVisible
   归入 ReaderSessionState，§4.1 又要求 focusMode / toggleOutline 两条 P0 命令，而原表
   没有任何把命令切换送达 Webview 的条目。
2. `config.patch` 与 `metrics.report`（M6）：前者是设置弹层写回偏好的唯一出路（PRD-003
   §10.5），后者承载 F11-014 的指标（复用 `reader.error` 会把正常指标记成错误）。
3. `export.*` 三条（M11）：渲染只跑在 View（IMP-001 §4.2），Host 既不能重跑一遍管线
   （DOMPurify 需要 DOM，且会造出两套渲染口径）也无法主动读页面 DOM（VS Code Webview
   API 没有脚本求值入口），因此导出必然是一来一回。方向刻意为 request/data 进、capture
   出：保存对话框是唯一授权边界，Host 只有在用户选定路径之后才向 View 取帧 —— 取消对话框
   时整条链路不产生任何 View 侧开销，也不写任何一个字节。

> **面包屑口径更正（M6 复核）**：曾计划补设 `document.list` 通道，让自绘面包屑的目录段
> 变成可点按钮以切换同目录文档。该方案已放弃——readora 改为自定义编辑器
> （`registerCustomEditorProvider`，见 §4.2），文档路径链与同级文件切换由 **VS Code 原生
> 面包屑**提供，无需自建列目录通道，也就无需承担「枚举目录」的安全面。原生那条出现后顶栏
> 再留任何一段都是两层冗余导航，故 **Webview 顶栏面包屑整条删除**（PRD-003 §10.5），消息总数回到 17 条。
> 该数字是 **1.2.0 时点**的叙述，不随本表增长；当前总数以上表为准（1.3.0 为 18 条）。

> **`document.edit` 为何只要一条消息（1.3.0）**：它不是「又一个单向通知」，而是
> **请求型**通道：§8.4 已有的信封 id 关联与统一错误响应（§8.5）恰好就是写回
> 需要的应答面（成功返回新 version / 拒收返回错误码），因此不需另设确认或失败通道。
> 也**不需要**一条新的“刷新”消息：`WorkspaceEdit` 改的是宿主 `TextDocument`，§9.1 已在监听的
> `onDidChangeTextDocument` 会自然把新快照推回 View（见 §9.4）—— 编辑模式复用自动刷新，不新增刷新机制。

### 8.4 消息路由

```mermaid
flowchart TD
    A[Incoming Message]
    B[Validate Envelope]
    C{Valid?}
    D[Reject Message]
    E[Message Router]
    F[Resolve Handler]
    G{Handler Exists?}
    H[Return Unsupported Error]
    I[Execute Handler]
    J[Send Response]

    A --> B
    B --> C
    C -->|No| D
    C -->|Yes| E
    E --> F
    F --> G
    G -->|No| H
    G -->|Yes| I
    I --> J
```

### 8.5 消息处理约束

1. 消息类型必须在注册表中定义。
2. 消息 payload 必须经过 Schema 校验。
3. 不接受任意函数名或动态执行命令。
4. 请求需要关联 ID。
5. 处理失败必须返回统一错误结构。
6. 消息处理器不得直接操作 UI DOM。
7. Host 侧必须校验目标 URI 和操作权限。
8. `export.data` 的载荷只用于写用户选定的路径，不参与任何授权判断：写盘位置由
   `window.showSaveDialog` 单独决定，正文内容不构成对路径、格式或目标目录的影响因子。
9. `document.edit` 的 `range` 与 `newText` 均不得直接信任，且**错误码落点按层分工**：
   **形状**（整数 / 非负 / 长度上限）由 `packages/contracts` 的 Schema 把关，失败只能回
   `readora.payload.invalid`；**语义**（倒挂、越界 `endLine >= lineCount`）必须在 Host 判，
   才能回出 `readora.edit.rangeInvalid`。两者不可合并：前者说明 View 有 bug，后者的用户
   动作是「把手作废」（E2 的 conflict 态按它分支）—— 把语义判断塞进 Schema 会让后者退化成
   前者。另：乐观锁比的是**快照空间的版本**而不是宿主模型 `version`（ARC-009 §5.2）。
   本条与第 7 条不重复 —— 第 7 条管「能不能写这个文件」，本条管「能不能按对方给的坐标写」。
   错误码全集与阶梯顺序见 §9.4 与 ARC-009 §5.1 / §5.2 / §5.3。

### 8.6 消息 API 封装

Webview 侧：

```typescript
interface VsCodeApi {
  postMessage(message: MessageEnvelope): void;

  getState<T>(): T | undefined;

  setState<T>(state: T): T;
}
```

VS Code API 只能在初始化阶段获取一次，并由 Webview 内部通信模块统一封装。

### 8.7 初始文档投递时序

`document.load` 必须在 `reader.ready` 之后投递（依据 AUD-001 §13.5 首屏空白缺陷的根因修订）：

1. 赋值 `webview.html` 后，Webview 的消息监听器要到 bundle 加载完成、React 挂载后才注册，此间发送的消息会被丢弃。
2. `postMessage` 返回 true 不代表消息已被 Webview 接收；投递确认必须依赖 `reader.ready` 回执。
3. Host 将文档快照暂存（PendingDeliveries），收到 `reader.ready` 时才投递；暂存状态不依赖 `vscode` 模块，可独立单测。
4. 超限文档的载荷预校验在创建面板之前完成，保持早报，不留下空白面板。
5. Webview 重建（如隐藏后恢复）时同样适用本时序。

回归护栏：「建面板时不得发送 `document.load`，必须等 `reader.ready`」的时序断言，以及 `document.open` 交给 OS、`resource.resolve` 读磁盘两条权限边界，由 vscode stub 集成测试锁定；护栏按变异检查标准验收（AUD-001 §13.6）。

---

## 9. 文件变化与实时更新

### 9.1 监听机制

使用 VS Code 文件系统事件。

对于工作区内文件，优先使用 `createFileSystemWatcher`。

对于 VS Code 已打开的文档，还需要结合 `workspace.onDidChangeTextDocument` 处理未保存的编辑内容。

实现偏差注记（AUD-001 D-2 / DEFER-05）：截至 V1.1.1 基线，仅实现 `onDidChangeTextDocument` 与 `onDidSaveTextDocument`，覆盖编辑器内打开的文档；`createFileSystemWatcher` 与文件级防抖未实现，外部改动（git pull、外部编辑器修改）不会触发刷新，构成 F06-008 的 P0 缺口。本节设计要求维持有效，待 V1.0.x / V1.1.x 补齐 watcher、防抖与「外部改动触发刷新」用例；或走需求变更流程正式降级。

### 9.2 更新流程

```mermaid
sequenceDiagram
    participant U as User
    participant V as VS Code
    participant H as Document Service
    participant S as Session Manager
    participant R as Render Pipeline
    participant W as Webview

    U->>V: Edit Markdown
    V->>H: Document Change
    H->>S: Notify Session
    S->>H: Read Latest Content
    H-->>S: Document Version
    S->>R: Request Render
    R-->>S: Render Result
    S->>W: document.update
    W->>W: Update Reading Canvas
```

### 9.3 更新约束

- 文件变化必须进行防抖处理。
- 处理过程中使用文档版本防止旧结果覆盖新结果。
- 仅处理当前有效阅读会话。
- 更新内容时尽可能保留滚动位置。
- 文件删除时显示文档不可用状态。
- 未保存文档优先使用 VS Code TextDocument 当前内容。

### 9.4 编辑写回（就地编辑，1.3.0 新增）

ARC-009 的写回不另开一条同步链路，而是接在本节已有机制的**上游**：

```mermaid
sequenceDiagram
    participant W as Webview
    participant H as Host
    participant D as TextDocument
    participant V as VS Code

    W->>H: document.edit（range + newText + baseVersion）
    H->>D: 乐观锁校快照空间的版本
    alt 不匹配
        H-->>W: readora.edit.stale
    else 匹配
        H->>D: WorkspaceEdit.replace（行范围）
        D-->>H: onDidChangeTextDocument
        H->>W: document.update（新快照）
        W->>W: 阅读态全量重渲染 + 按区块锚点保持位置
        D->>V: 脏态标记 / Ctrl+S / Ctrl+Z
    end
```

五条约束：

1. **Provider 形态不变**：仍用 `CustomReadonlyEditorProvider`。写回目标是宿主已有的 `TextDocument` 模型，撤销 / 脏态 / 保存归宿主，不切 `CustomTextEditorProvider`（见 §4.4 决策修订与 ADR-004-005）。
2. **乐观锁是强制的**：`baseVersion` 不等于**快照空间的当前版本**即拒收（`readora.edit.stale`）。
   1.3.1 按 E1 实测改词：原文写的「当前模型 `version`」与投递给 View 的那个数字**不同源**（文档
   没在文本编辑器里打开时快照侧报 `0`，而写回逼出一次 `openTextDocument` 后模型报 `1`），照字面
   实现会把只在阅读器里打开的文档的首笔写回误杀。版本空间的单一权威见 ARC-009 §5.2。两个窗口
   （Readora + 内置文本编辑器）同时改同一文件时，迟到的那一方必须被挡下而不是默默覆盖。
3. **不写盘**：`WorkspaceEdit` 只改模型。落盘始经宿主的 `Ctrl+S`，因此编辑模式不新增任何「扩展替用户写文件」的路径（与 ARC-008 §14.4 导出写盘的授权边界同口径）。
4. **不防抖**：写回是低频、用户显式提交的动作（blur / `Ctrl+Enter`），与 §9.3 第一条说的「文件变化防抖」不是同一回事 —— 后者防的是高频变更事件风暴。
5. **拒收不得丢输入**：`readora.edit.stale` 时 View 必须保留用户已输入的文本并进入 conflict 态（ARC-009 §5.4）。静默丢弃用户输入是不可接受的失败模式。

### 9.5 修订版差异载荷（0.14.0 新增）

§5.4 的第四级让 `git:` 页面拿到 `ref` 那一版的**真字节**；本节让它多说一句话：「这一版相对基线改了哪几行」。
需求不是新机制而是补回一个信息缺口——Git 内置编辑器有 +/- 侧栏，而 readora 接管的修订版页只有正文。

**为什么 diff 只能算在 Host**：View 拿不到仓库（也不该拿到），而「相对上一版」这个事实只能由两版字节
共同决定。Host 已经能读两版（同一个 `git:` provider，只换查询串里的 `ref`），所以这一层不需要
`vscode.git` API、不需要 `spawn` 子进程、不需要新增任何权限。地基是 §5.4 那条取证：git 扩展拼的是
`git show --textconv ${ref}:${relPath}`，`ref` **原样进入**（只有 `~` / `~N` 两种哨兵形态会被改写），
所以 `HEAD~1`、`<sha>^` 这类基线版本本来就打得开。

**基线选择（`baseRefOf`）**：

| 宿主给的 `ref` | 这一页的语义 | 基线取 | 于是标记画的是 |
|---|---|---|---|
| `HEAD` | 最近一次提交 | `HEAD^` | 这笔提交新增 / 改动的行 |
| 空串 `""` | **暂存区（index）那一版**（`git show :path`） | `HEAD` | 已暂存而尚未提交的改动 |
| `<sha>` / `HEAD~2` / 分支名 | 任意可解析的 rev | `${ref}^` | 该版本相对其父提交的改动 |

空串那一行是 1.7.0 的更正（§5.4 的 1.6.2 注记原来写成「= 工作树修订」）。它不只是措辞：拿错基线
就把「工作树 vs 上一版」的 +/- 画在了一个写着「暂存」的标签页上，而**标错位置比不标更坏**。

**载荷形态**（`DocumentSnapshotSchema` 的第五个字段，**可选**）：

```typescript
interface DocumentChanges {
  baseRef: string;                          // 上面那张表算出来的基线标识，摘要条直接念它
  truncated: boolean;                        // 标记是否不完整（撞上块数 / 运行数 / preview 上限）
  blocks: Array<{ startLine; endLine; kind: "added" | "modified" }>;
  removed: Array<{ afterLine; count; preview: string[] }>;
}
```

| 项 | 规定 |
|---|---|
| 行号基 | **0 基、闭区间、`after`（即屏幕上那一版）文件的绝对行**，与 ARC-002 §12.3 的源行属性同一基序。两版的行号坐标系不同，所以必须明记它属于 `after` —— `removed` 拿的是 `after` 里的一个锚点（`afterLine`，`-1` = 文首）而不是它自己在 `before` 的行号，因为那一行在屏幕上已经不存在了 |
| 上限 | `DOCUMENT_CHANGES_MAX_BLOCKS = 500`、`DOCUMENT_CHANGES_MAX_RUNS = 200`、`DOCUMENT_CHANGE_PREVIEW_MAX_LINES = 20`、`DOCUMENT_CHANGE_LINE_MAX_CHARS = 200`、`DOCUMENT_CHANGES_BASE_REF_MAX = 256`。五个常量定义在 `packages/contracts`，Host 截断与 Schema 上限**读同一份数字** |
| 为什么上限是硬需求 | `webview-manager.validate()` 对 `document.load` 是 strict 校且**失败即 throw**：一个越界字段就让整页白屏。所以边界必须在 Host 侧预防，不能靠 View 拒收。倒挂区间（`endLine < startLine`）故意**不在 Schema 判**，与 `document.edit` 同口径（ARC-009 §5.1） |
| 分组规则 | 一段改动区 = 被公共行夹住的一串 delete / insert。区内**含删除就算 `modified`**，否则 `added`；`removed` 的锚点取整个区之前那一行。区内两种顺序都可能出现（LCS 平票取哪边不是语义差别），所以不得靠「先看有没有紧邻删除」那类顺序假设写代码 |
| 降级一（预算） | 剥掉公共前后缀后中段仍大到 LCS 的 DP 表超 `DIFF_MAX_DP_CELLS = 400 万` → `diffRevisions` 交回 `null` → 载荷里**整个省略 `changes` 键**。宁可退化为 0.13.4 的「只有正文」，也不能让一次打开文档变成几十秒卡顿与几百 MB 临时表 |
| 降级二（截断） | 撞上块数 / 运行数 / preview 上限 → 截前一段并置 `truncated = true`。这时标记是真的只是不完整 —— 与「diff 退化成一团糟」是两种状态，得让 View 分得出来（摘要条左沿换 warning + 文案缀 `(partial)`） |
| 不标的两级兜底 | `readGitRevision` 退到「未落盘模型」或「工作树字节」时**一律不标**：那一页已经是工作树内容了，再拿 `ref^` 当基线画出的 +/- 讲的是另一件事 |
| 无改动 | 两版逐字相同时交回**空结果而不是省略**（`truncated: false`、`blocks: []`、`removed: []`）——「比过了，没改」与「算不出」必须分得开，摘要条因此零改动也要出现 |
| 协议面 | **零消息变更**（仍 18 条）、零新命令 / 贡献点 / when 条件。只是在已有的 `document.load` 快照上多一个可选字段，`DocumentLoadPayloadSchema = DocumentSnapshotSchema.extend({preferences})` 因此自动透传，`document.update` 继承同一个字段（快照通道不搞两套 Schema） |
| 与 Edit 的关系 | 不新增任何写回能力：`scheme !== "file"` 一路照旧回 `TARGET_INVALID`（ARC-009 §7.2），修订版页仍然是只读 |

**护栏**：`packages/contracts/src/__tests__/protocol.spec.ts` 的 changes 组 9 条（旧载荷逐字仍合法、
`kind` 只认两值、strict 拒未知键、上限三条、基序钉住、倒挂不在 Schema 判、`baseRef` 不得为空、
`document.update` 继承同一字段）+ `apps/extension/src/__tests__/revision-diff.spec.ts` 16 条（分类 / 降级 /
**重建断言**）+ `snapshot-document.spec.ts` 的「git 修订版页的 changes（0.14.0）」组 9 条（三种 ref 各自
的基线、四个降级出口、穿过首帧 strict 闸门）。重建断言那一组是行号基序的唯一诚实判据：拿 diff 结果
去**重建** `before`（从 `after` 剔除新增行、按锚点插回 preview），重建不出即行号错 —— 它比手写期望行号
强，因为手写只能证明「我以为的两个口径互相一致」。

---

## 10. 资源 URI 转换

### 10.1 设计目标

Webview 不能直接使用普通本地文件路径访问图片、字体等资源。

必须由 Host 将资源 URI 转换为 Webview 可访问 URI。

### 10.2 转换流程

```mermaid
flowchart TD
    A[Markdown Resource Path]
    B[Resolve Relative Path]
    C[Resolve Workspace URI]
    D[Validate Resource]
    E[asWebviewUri]
    F[Webview Resource URI]
    G[Display Resource]

    A --> B
    B --> C
    C --> D
    D --> E
    E --> F
    F --> G
```

### 10.3 资源处理规则

- 相对路径基于当前 Markdown 文档所在目录解析。
- 工作区资源通过 VS Code URI API 解析。
- 远程工作区遵循 VS Code 文件系统抽象。
- 不允许通过路径拼接绕过访问范围。
- 外部网络资源遵循单独的安全策略。
- 资源加载失败显示占位状态。

### 10.4 资源访问接口

```typescript
interface ResourceService {
  resolve(
    documentUri: string,
    resourcePath: string
  ): Promise<string | undefined>;
}
```

该接口返回经过验证的 Webview 可访问 URI。

---

## 11. 配置管理

### 11.1 配置来源

配置分为：

1. VS Code 全局配置。
2. 工作区配置。
3. 当前阅读会话配置。
4. Webview 临时 UI 状态。

优先级：

```text
Session Override
    ↓
Workspace Configuration
    ↓
User Configuration
    ↓
Product Default
```

### 11.2 首批配置项

| 配置项 | 类型 | 默认值 |
|---|---|---|
| readora.theme | string | auto |
| readora.fontSize | number | 16 |
| readora.lineHeight | number | 1.75 |
| readora.contentWidth | number | 820 |
| readora.showOutline | boolean | true |
| readora.showProperties | boolean | false |
| readora.openToSide | boolean | false |

> **配置键命名约束**（0.11.x 缺陷复盘，务必先读再动手）：宿主会把 settings.json 的点号键展开成一棵树，
> 树上已经有字符串叶 `readora.theme` 时，子键 `readora.theme.preset` 会被整句 `Ignoring …` 静默丢弃：
> 写盘照样落进文件，`getConfiguration().get()` 却永远读回默认值，表现为「Reader Settings 点 High contrast 没反应」。
> 因此预设落扁平键 `readora.themePreset`；层级命名只可用在没有同名叶的前缀上（`readora.resources.*`、`readora.export.*` 成立）。
> 护栏：`apps/extension/src/__tests__/manifest.spec.ts` 的「配置键不得互为前缀」，`__stubs__/vscode.ts` 按宿主同一规则建模点号展开。

### 11.3 配置变化

Host 监听配置变化并通知 Webview。

对于仅影响展示的配置，优先更新 CSS Variables 和 UI 状态，不重新读取文件或重新解析 Markdown。

---

## 12. 状态恢复

### 12.1 状态类型

| 状态 | 保存位置 |
|---|---|
| 滚动位置 | Webview State |
| 当前章节 | Webview State |
| 面板显示状态 | Webview State |
| 专注模式 | Webview State |
| 文档 URI | Host Session |
| 会话关联信息 | Host Session |

### 12.2 恢复策略

Webview 被销毁后重新创建：

1. Host 恢复会话标识。
2. Host 重新读取文档。
3. Webview 初始化。
4. Host 发送文档内容。
5. Webview 恢复阅读状态。

### 12.3 状态约束

- 状态与文档 URI 绑定。
- 文档切换时不能复用其他文档滚动位置。
- 状态数据必须设置合理大小限制。
- 不持久化完整 Markdown 内容。
- 不能把敏感文件内容写入 Webview State。

范围注记：会话级状态恢复已实现（`retainContextWhenHidden` + `state.save` / `state.restore`，AUD-001 §4.4 F05-010）；跨会话阅读位置记忆（F05-008，P1）未实现，Host 侧不使用 `workspaceState` / `globalState` 持久化。

---

## 13. 生命周期和资源释放

### 13.1 Disposable 管理

需要管理的资源：

- 命令注册。
- 文件监听。
- 配置监听。
- Webview 消息监听。
- WebviewPanel。
- 文档订阅。
- 定时任务。
- 会话对象。

### 13.2 销毁流程

```mermaid
flowchart TD
    A[Session Dispose]
    B[Stop File Watcher]
    C[Remove Message Listener]
    D[Dispose Webview Panel]
    E[Release Session State]
    F[Release Cache References]
    G[Completed]

    A --> B
    B --> C
    C --> D
    D --> E
    E --> F
    F --> G
```

### 13.3 生命周期约束

- 每个资源必须有明确所有者。
- 创建资源时同步登记释放操作。
- 不允许重复释放导致异常。
- Webview 销毁后不得继续向其发送消息。
- 扩展停用时释放全部活动会话。

---

## 14. 安全要求

### 14.1 Webview 安全

- 默认启用严格 CSP。
- 使用动态 nonce。
- 限制 `localResourceRoots`。
- 禁止不必要的外部脚本。
- 限制图片和字体来源。
- 不在 HTML 中注入未经验证的用户内容。

### 14.2 消息安全

- 验证消息结构。
- 验证消息类型。
- 验证文档 URI。
- 校验文件访问权限。
- 禁止任意命令执行。
- 限制消息大小和频率。

### 14.3 文件访问安全

- 不允许任意路径读取。
- 相对路径必须正确解析。
- 资源路径必须经过 URI 校验。
- 外部链接由受控跳转处理。
- 不允许通过资源请求访问任意本地文件。

完整 HTML、SVG 和资源安全策略由 ARC-008 统一定义。

---

## 15. 测试策略

### 15.1 单元测试

- 命令处理器。
- Document Service。
- Session Manager。
- Message Router。
- URI Resolver。
- 配置映射。
- 状态恢复。

### 15.2 集成测试

- 扩展激活。
- 打开阅读器。
- 多文档切换。
- 侧边打开。
- 文件变化更新。
- Webview 销毁。
- Webview 恢复。
- 图片资源加载。
- 工作区配置变化。

### 15.3 平台测试

测试环境：

- Windows。
- macOS。
- Linux。

重点验证：

- 路径差异。
- 文件 URI。
- 资源加载。
- Webview 渲染。
- VS Code 版本兼容性。

### 15.4 验收标准

| 编号 | 验收项 | 标准 |
|---|---|---|
| VSC-AC-001 | 扩展激活 | 正常激活 |
| VSC-AC-002 | 命令注册 | 所有 P0 命令可用 |
| VSC-AC-003 | 文档读取 | 正确读取 Markdown |
| VSC-AC-004 | Webview 创建 | 正常展示阅读器 |
| VSC-AC-005 | 消息通信 | 协议稳定 |
| VSC-AC-006 | 多文档会话 | 状态相互隔离 |
| VSC-AC-007 | 文件监听 | 变更后正确更新 |
| VSC-AC-008 | URI 转换 | 图片等资源正常加载 |
| VSC-AC-009 | 状态恢复 | 阅读位置可恢复 |
| VSC-AC-010 | 资源释放 | 不存在明显资源泄漏 |

---

## 16. 技术决策记录

### ADR-004-001：使用 WebviewPanel

**决策：** 使用 VS Code WebviewPanel 承载阅读器。

原因：

- 支持独立阅读界面。
- 支持侧边打开。
- 支持自定义 HTML。
- 支持 React 应用。
- 支持消息通信。

### ADR-004-002：Host 管理文件访问

**决策：** 文件访问统一由 Extension Host 完成。

原因：

- 符合 VS Code 安全模型。
- 支持远程工作区和文件系统抽象。
- 避免 Webview 获取过多文件权限。

### ADR-004-003：消息协议统一管理

**决策：** 建立集中式 Message Router。

原因：

- 降低跨环境耦合。
- 便于测试。
- 便于协议版本演进。
- 统一处理错误和校验。

### ADR-004-004：保留隐藏 Webview 上下文（1.1.0 修订）

**决策：** 启用 `retainContextWhenHidden: true`（首版决策为 false，1.1.0 修订）。

原因：

- 会话内阅读状态（滚动位置、面板、专注模式）直接保持，避免隐藏重建带来的恢复漂移。
- 与 `state.save` / `state.restore` 共同构成会话级状态的两层保障（AUD-001 §4.4 F05-010 已实现）。
- 内存成本通过会话数量与生命周期释放控制（§13）；跨会话记忆仍不实现（F05-008，P1）。

### ADR-004-005：就地编辑用 WorkspaceEdit 写回宿主模型（1.3.0）

**决策：** 编辑写回走 `vscode.workspace.applyEdit` 作用在 `TextDocument` 上，provider 保
持 `CustomReadonlyEditorProvider`；不引入 `CustomTextEditorProvider`，不自建文档模型与撤销栈。

原因：

- 撤销栈、脏态、保存、git 装饰、保存冲突提示都是宿主已有能力，自建是净亏（与 §4.4 只选 option、M6 选原生面包屑同一条取舍逻辑）。
- 避开 backup / revert / saveAs 整套自定义编辑器生命周期，不改变已交付的只读形态。外部写盘（磁盘变化）能力仍只属于未来的 watcher（§9.1 偏差注记），编辑写回不越界、不新增落盘路径。
- `TextDocument` 已经是自动刷新链路的现有源头（§9.3 最后一条），写回模型等于直接复用整条已验证的同步链路，不新增第二份「当前正文」真相。
- **代价**：编辑面板的撤销历史与文本编辑器共享（一次区块提交 = 一个撤销步骤），粒度不由我们定。这是有意接受的 —— 换来的是 `Ctrl+Z` 在两个视图里行为一致。

---

## 17. 文档冻结范围

ARC-004 负责：

- Extension Entry。
- 命令注册。
- Document Service。
- Session Manager。
- Webview Manager。
- Host / Webview 消息通信。
- 文件变化监听。
- URI 转换。
- 配置读取。
- 状态恢复。
- 生命周期管理。
- **编辑写回的 Host 侧机制**（§9.4：乐观锁、范围合法性、`WorkspaceEdit` 应用）。1.3.0 新增；
  但**编辑语义本身（哪些区块可编、如何映射回源）归 ARC-009**，本篇只管通道。

不负责：

- Markdown 解析。
- Pele 内部渲染。
- React 组件体系。
- 全局主题设计。
- 完整资源安全策略。

---

## 18. 修订记录

### 18.1 版本历史

| 文档版本 | 说明 |
|---|---|
| 1.0.0 | 初始集成架构基线 |
| 1.1.0 | 文档治理修订：依据 AUD-001（含 §13 处置跟踪）与 BRAND-001 补全入口设计、登记实现偏差、修订与实现不符的决策，状态转为 Final（IMP-003 §10.5） |
| 1.2.0 | M11 导出链路：§8.3 消息表补齐到与实现一致的 17 条并逐条登记补设依据，§8.5 新增第 8 条写盘授权约束 |
| 1.3.0 | F12 就地编辑集成：§8.3 新增 `document.edit`（17 → 18 条）、§8.5 新增第 9 条写回校验约束、新增 §9.4 编辑写回时序与五条约束、§4.4 provider 决策加 1.3.0 注记、新增 ADR-004-005。关键结论：**`CustomReadonlyEditorProvider` 选型不变** |
| 1.3.1 | E1 写回链路落地后的校正（补丁级）：**规范未变，实现补齐到 §8.3 的 18 条** —— `document.edit` 已于 1.3.0 入表，本轮只是把契约 / Schema / Host 处理 / 三枚错误码做到与表一致，不新增也不改名任何通道（与 1.2.0 那六条「表里没有、依推导补设」的性质相反）。同时按实测修正两处措辞：§8.5 第 9 条补上错误码落点的层分工，§9.4 约束 2 的乐观锁基准从「当前模型 `version`」改为「快照空间的版本」（ARC-009 §16.4） |
| 1.4.0 | E3 行内格式化：§4.5 实际键位基线新增单键 `e`（区块聚焦激活就地编辑，Webview 内接管）。**本行是 1.5.0 那一轮回头补登记的** —— 1.4.0 当时写了 §18.6 修订内容却没往本表加行，于是属性表已是 1.4.0 而版本历史只到 1.3.1（见 §18.7 第 4 条） |
| 1.5.0 | E9 编辑手册：§4.5 新增单键 `?`（编辑模式开启时打开手册）并将「为什么不进 `contributes.keybindings`」那一段改写为同时覆盖 `e` 与 `?` 两条。同 §18.7：**登记处在本篇，因为 ARC-009 §7.1 把键位登记设成了这两个键位的前置条件**。消息仍 18 条，本篇其余章节零改动 |
| 1.6.0 | F10-004 决策**反转**：`contributes.customEditors.priority` 由 `option` 改为 `default`，readora 成为 `.md` / `.markdown` 的默认打开方式。动机是修掉 option 形态下唯一一条实现侧无法收拾的缺陷（原生面包屑切同级文件不继承编辑器类型，公开 API 无接管点）。§4.4 加 1.6.0 注记并写明两项护栏（「打开方式」可切回、`workbench.editorAssociations` 优先于本声明）；命令与右键菜单全部保留。零协议变更（消息仍 18 条）、零 Webview 代码改动 |
| 1.6.1 | 补丁级：§5.4 补「宿主虚拟文档的源指针」三条读取分支与两条硬约束。动机是 0.13.2 真机日志里的崩溃链（Qoder 用 `chat-editing-snapshot-text-model:` 带显式 viewType 打开 → `fs.readFile` 失败 → `DOCUMENT_UNREADABLE` → 宿主次生断言崩溃）。零协议变更（消息仍 18 条）、零 Schema 变更、零 Webview 代码；改动全在 Host 读取与资源基准两处 |
| 1.6.2 | 补丁级：§5.4 读取分支从三条扩为四条，新增 `git:` 修订版指针（`{"path", "ref"}`）。动机是 0.13.3 真机日志里同一类崩溃的另一家协议（Git 历史版本带显式 viewType 进 provider → 同样的 `DOCUMENT_UNREADABLE` + 宿主次生断言）。与 1.6.1 不同的一点：git 的文件系统已注册给扩展进程，所以本轮能读那一版的真字节（读不到才退工作树）。零协议变更（消息仍 18 条）、零 Schema 变更、零 Webview 代码、manifest selector 仍只列 `file`（不抢历史/差异视图的默认资格） |
| 1.7.0 | 新增 §9.5 修订版差异载荷（0.14.0 的 +/- 标记）：Host 读两版真字节算行级 diff，`DocumentSnapshot` 多一个**可选** `changes` 字段；同时更正 §5.4 的 1.6.2 注记中一处与实现不符的口径（`ref` 空串是暂存区 index，不是工作树）。零消息变更（仍 18 条）、零新命令 / 贡献点 / when 条件、零 manifest 变化、`localResourceRoots` 与 CSP 一字未改；Schema 只动一处（新增可选字段，旧载荷逐字仍合法） |

### 18.2 1.1.0 修订内容

1. §3.1 入口路径对齐 IMP-001 §4.1 工程结构（`apps/extension/src/extension.ts`）。
2. §4.1 命令表对齐 BRAND-001 正式命名，5 命令全部 P0，补充关联需求与命令目标解析要求。
3. 新增 §4.4 贡献点与入口矩阵（AUD-001 §13.4 建议 1）：命令面板 / 编辑器右键 / 资源管理器右键 / 快捷键，when 口径与 manifest 回归护栏，F10-004 首版决策。
4. 新增 §4.5 快捷键与冲突规避：登记实际键位基线与偏差 D-3。
5. §7.2 与 ADR-004-004 修订为 `retainContextWhenHidden: true`（会话级状态保持已实现的审计证据）。
6. 新增 §8.7 初始文档投递时序：`reader.ready` 门控、PendingDeliveries 暂存、超限预校验前置（AUD-001 §13.5 / §13.6）。
7. §9.1 登记偏差 D-2 / DEFER-05：FileSystemWatcher 与文件级防抖未实现（F06-008 P0 缺口），设计要求维持有效。
8. §12.3 注明会话级恢复已实现、跨会话记忆（F05-008）未实现的范围边界。

### 18.3 1.2.0 修订内容

1. §8.3 消息分类表由 11 条补齐到 17 条：新增 `reader.viewState`、`config.patch`、
   `metrics.report` 三条已实现但未入表的通道，与 M11 的 `export.request` /
   `export.capture` / `export.data`。表下附三条推导说明，使「规范缺口」可被核对而不是
   默认接受。
2. §8.5 消息处理约束新增第 8 条：`export.data` 载荷不参与授权判断。本轮新增的威胁面是
   「Webview 触发 Host 写文件」，该条把唯一授权边界固定在保存对话框上，与 ARC-008
   「导出与写盘」一节同源。

### 18.4 1.3.0 修订内容

1. §8.3 新增 `document.edit`（View → Host，请求型），17 条 → 18 条；并说明它为何只需
   一条消息（复用 §8.4 的 id 关联与 §8.5 的统一错误响应），以及为何不需要新的刷新
   通道（写回改的是 `TextDocument`，§9.1 已在监听的 `onDidChangeTextDocument` 会把新快照推回）。
2. 新增 §9.4「编辑写回」：时序图 + 五条约束（provider 形态不变、乐观锁强制、不写盘、
   不防抖、拒收不得丢输入）。关键判断：写回接在 §9.1 既有监听机制的**上游**，不另开同步链路。
3. §8.5 新增第 9 条：写回的 `range` / `newText` 不得直接信任。与第 7 条明确分工 ——
   第 7 条管「能不能写这个文件」，第 9 条管「能不能按对方给的坐标写」。
4. §4.4 F10-004 决策第 2 条加 1.3.0 注记：`CustomReadonlyEditorProvider` 选型**维持不变**，
   并说清它与新增编辑能力的关系（只读 provider + `WorkspaceEdit`）。
5. 新增 ADR-004-005，登记这一选型、四条理由与已知的代价（撤销粒度归宿主）。
6. 产品定位从「纯阅读器」扩展为「阅读器 + 就地编辑」，但边界受 PRD-001 §2.2 的澄清约束：
   「不建独立 Markdown 编辑器」这条非目标仍然有效。完整设计见 ARC-009。
7. §17 负责清单新增「编辑写回的 Host 侧机制」，并同时划清与 ARC-009 的边界：本篇管
   通道，ARC-009 管编辑语义。
8. §8.3 的 M6 复核注记（「消息总数回到 17 条」）加**时点限定**：该数字是 1.2.0 的叙述，
   不随本表增长。历史修订记录不回溯修改，以免读者把旧时点数字当成当前口径。

### 18.5 1.3.1 修订内容

本轮不动任何通道定义，只把实现拉到与 §8.3 表一致，并修两处会误导实现者的措辞：

1. §8.5 第 9 条补「错误码落点分工」：形状在 Schema（只能回 `payload.invalid`）、语义在
   Host（才能回 `edit.rangeInvalid`）。原写法「行范围必须先过模型边界校验」把两件事写在一句
   里，下一个实现者很容易把 `endLine >= startLine` 当「 Schema 一行 `.refine` 的事」补上，
   错误码从此退化（ARC-009 §5.1 已拆成两张表）。
2. §9.4 约束 2 与时序图的乐观锁基准改为「快照空间的版本」。这是 E1 实现时碰到的真缺陷：
   按原措辞实现，每一个「只在阅读器里打开、未曾进过文本编辑器」的文档第一笔写回就被判
   `edit.stale`。取证在 `apps/extension/src/__tests__/document-edit-wiring.spec.ts` 第一条。
3. §18.1 明记「规范未变、实现补齐到 18 条」，以免 1.3.1 被误读成又一批补设通道。

### 18.6 1.4.0 修订内容

编辑模式第一次动本篇。理由要先说清：不是「E3 顺便改一下 ARC-004」，而是 **ARC-009 §7.1 自己把「键位登记」设成了 `E` 键的前置条件** —— 不登记就不能做这个键，而登记处就是本篇 §4.5。

1. §4.5 实际键位基线新增一行：区块聚焦后按 `e` 激活就地编辑，when 列写全四个限定条件（`editMode` 开 + `file:` + 未挂起 + 焦点在 `idle` 把手块）。
2. §4.5 紧跟一行说清**为什么它不进 `contributes.keybindings`**：单键会吃掉宿主 Markdown 编辑器里的字母 `e`，属本表「Webview 内接管」那一列的既有口径；且接管后没有任何宿主侧产物（无新命令、无新消息、无 `package.json` 改动）。
3. D-3 偏差不变：本行与 PRD-002 §14 无冲突（那张表里没有单键入口），但 PRD-002 新增的 §4.3 UX-009 不重复键位事实，只指向本篇 §4.5（按 D-3 第 4 条「不允许两套事实长期并存」）。
4. 本篇其余章节零改动：消息仍 18 条，§8.3 / §8.5 / §9.4 / §4.4 一字未改（ARC-009 E3 不新增通道，也不改写回契约的字段形状）。

### 18.7 1.5.0 修订内容

与 1.4.0 同一条理由再走一次：ARC-009 §7.1 把「键位登记」设成了键位本身的前置条件，而登记处就是本篇 §4.5。E9 的帮助手册带一个单键入口 `?`，所以它不能只改 ARC-009。

1. §4.5 新增一行「打开编辑手册（编辑模式开启）| `?` | `?` | Webview 内接管」。
2. 那一段标题从「为什么最后一行」改为「为什么最后两行」，并把 `?` 的四条让路判据登记在此（细节归 ARC-009 §7.5，本篇只留键位与归属）：`e` 的窄判据是「只在 `idle` 把手块上响应」，`?` 的窄判据是「落点不得是输入件」—— 两者互为镜像，都是为了不抢走用户正在打的那个字符。
3. D-3 偏差仍不变：PRD-002 §14 那张表里没有单键入口，而 PRD-002 §4.3 UX-009 只指向本篇 §4.5 不重复键位事实（按 D-3 第 4 条）。
4. **同时补正本篇自己的两处台账不一致**（这一条与功能无关，但拖到下一轮就没人记得了）：1.4.0 那一轮写了 §18.6 却没往 §18.1 版本历史表加行，而属性表已经跳到 1.4.0 —— 三个地方各有各的版本，而 §18.1 恰好是那张「历史可核对」的表。本轮补上 1.4.0 行并说明它是回头登记的，而不是静默追认。
5. 本篇其余章节零改动：消息仍 18 条，无新命令、无 `package.json` 改动、§8.3 / §8.5 / §9.4 / §4.4 一字未改。

### 18.8 1.6.0 修订内容

本篇唯一一处**产品行为反转**（与 1.3.0 / 1.3.1 那两轮「规范不变、实现补齐」性质相反），所以先把改动的不是什么的边界说清：

1. 只改一个字段：`apps/extension/package.json` 的 `contributes.customEditors[0].priority`（`option` → `default`）。
2. §4.4 F10-004 第 1 条加 1.6.0 注记（决策反转 + 动机 + 两项护栏），第 3 条补一句「命令与右键菜单自此是冗余入口而非唯一入口」。provider 形态（第 2 条）不动：`CustomReadonlyEditorProvider` + `WorkspaceEdit` 写回在 default 优先级下依旧成立，1.3.0 那四条理由一条未失效。
3. **代码零改动**：`apps/extension/src/**` 与 `apps/webview/src/**` 无任何逻辑变更，只有 `custom-editor-provider.ts` 的文件头注释与 `manifest.spec.ts` 的护栏断言跟着清单改口径（护栏把 priority 钉成单一事实，不允许 manifest 与注释两套说法）。
4. **协议零变更**：消息仍 18 条，无新命令、无新贡献点、无 `when` 条件改动。
5. 影响面登记在 README（市场侧 README 的 Getting started 同步改写，因为「双击打开谁」是用户最先感知的一条）。

### 18.9 1.6.1 修订内容

补丁级（随 0.13.3 出包），动机是一条真机崩溃链而不是新需求：

1. §5.4 加 1.6.1 注记，把「不得假设文档位于本地磁盘」这句原本只到「读不到就报错」的口径补齐为
   **三条读取分支**（`file:` 原样 / 宿主已同步模型则模型为唯一事实 / 否则解查询串里的 `source` 指针读源文件）。
2. 注记同时把两条硬约束写成规范：**字节与目录可换基准而文档身份不得换**（否则 ARC-009 §7.2 的 Edit
   可用位与写回归属一起失守）；**分支三拿到的是打开那一刻磁盘上的内容，不是快照那一刻的版本**（因此同一
   请求的 before / after 两个快照页同形，属已登记偏差而非实现遗漏）。
3. 本篇**未新增任何消息、命令、贡献点或 when 条件**：消息仍 18 条、§8.3 权威表一字未改；改动全在
   Host 读取侧与资源基准侧，Webview 侧零代码（这也是本轮 `main.js` / `main.css` 产物 sha 与 0.13.2 逐字节
   相同的原因）。
4. 资源基准三处同步落到源文件目录（`path-resolver` / `boundary` / `panelResourceRoots`），口径登记在
   ARC-008 §5.1（1.4.5）；本篇 §10 只引用不重复。

### 18.10 1.6.2 修订内容

补丁级（随 0.13.4 出包），动机还是一条真机崩溃链而不是新需求（用户日志 2026-11-30，Readora 0.13.3）：

1. §5.4 的读取分支由三条扩为四条：`file:` / 宿主已同步模型 / `source` 指针 / `git:` 修订版指针。
   新增一级不是「把拒绝改成放行」：它的判据同样收紧（只有 `scheme === "git"` 且 `path` 绝对、
   `ref` 为字符串、路径是 Markdown 才接管），其余虚拟协议塞同名键仍进不了这一级。
2. 本轮是三个虚拟协议里**第一个能拿到真字节**的：`git:` 的 FileSystemProvider 由宿主内置 Git 扩展
   注册给扩展进程，所以先读 `ref` 那一版、失败才退工作树；而 1.6.1 那级只有「磁盘当前内容」可拿，
   因此它的偏差（before / after 同形）仍然保留，本轮另登记一条更窄的兜底偏差。
3. 两条硬约束一字未改：文档身份仍是宿主那串 URI（所以 `git:` 页面不开放写回）、版本基准仍是
   投递给 View 的那一份（`git:` 固定 0）。资源基准三处（`path-resolver` / `boundary` /
   `panelResourceRoots`）靠同一个 `localDocumentUri` 自动跟上，本轮没动那三处代码一行。
4. 本篇**未新增任何消息、命令、贡献点或 when 条件**，manifest selector 仍只列 `scheme: "file"`；
   Webview 侧零代码。测试替身补上 `registerFileSystemProvider`（只建模 `readFile` 一路）是为了
   消掉「替身比宿主宽容」那一类假阴性，不是扩权限。

### 18.11 1.7.0 修订内容

特性级（随 0.14.0 出包），动机是用户提的一句「没法标记修改记录 +/- 吗」：

1. 新增 §9.5（修订版差异载荷）。它是 1.6.1 / 1.6.2 两条补丁的自然下游：那两轮负责把 `git:` 页
   **打开**，本轮负责让它**多说一句改了哪里**。对比落在 Host 新文件 `document/revision-diff.ts`，
   它是纯字符串进、纯区间出，不碰 VS Code API 也不认识 Markdown。
2. **一次 Schema 变更，但向后兼容**：`DocumentSnapshotSchema` 新增可选 `changes`，`document.load` /
   `document.update` 共用同一个快照 Schema。旧载荷不带该键时**逐字仍然合法**（有用例钉住），
   所以这不是协议迁移。消息仍 18 条，未新增任何命令与贡献点。
3. 新增一条 `fs.readFile` 调用（读基线那一版），走同一个 provider、同一串 `git:`、同一个 `path`。
   安全面的完整口径登记在 ARC-008 §14.6 与 ADR-008-12（基线 URI 只换 `ref`、不换 `path`），
   本篇不重复；一句话版本：**新能力没带新授权**。
4. **更正一处旧口径**（§5.4 的 1.6.2 注记）：`ref` 空串不是「工作树修订」而是**暂存区（index）那一版**
   （`git show :path`；git 扩展自己就用空 ref 表示已暂存的内容）。原句在 0.13.4 不影响任何结论（那一轮
   只判「是不是字符串」），但 0.14.0 要拿它选基线，错了就会把 +/- 算到另一个版本上去，所以上下文
   与本篇同步改写（护栏：`snapshot-pointer.spec.ts` 的「ref 空串是合法形态」与
   `snapshot-document.spec.ts` 的「暂存页基线是 HEAD」两条）。
5. 三个降级原则写进正文而不是只留在代码里：算不出就**整个省略键**（不是空数组）、撞上限就
   **显式声明 `truncated`**（不是默默截）、兜底到工作树时**不标**。三者共享同一句话：宁可不标，
   不可标错。
6. **未变更项**：§5.4 的读取四级判据本身、§7 面板创建与 `localResourceRoots`、§8 消息表、§11 错误码、
   §14 生命周期均一字未改；`verify-vsix` 的入口清单无变化。

**文档状态：Final。**