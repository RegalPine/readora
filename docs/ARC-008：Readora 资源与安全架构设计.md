# ARC-008：Readora 资源与安全架构设计

| 属性 | 内容 |
|---|---|
| 文档编号 | ARC-008 |
| 文档名称 | Readora 资源与安全架构设计 |
| 文档版本 | 1.4.7 |
| 文档状态 | Final |
| 产品名称 | Readora |
| 适用范围 | Asset Management & Security |
| 上游文档 | PRD-001、PRD-002、ARC-001、ARC-002、ARC-003、ARC-004、ARC-005、ARC-009 |

---

## 1. 文档目标

建立 Readora 的统一资源管理与安全防护体系。

本篇主要解决：

1. Markdown 相对资源路径解析。
2. 本地图片和附件加载。
3. 外部资源访问策略。
4. Webview 资源 URI 转换。
5. 资源缓存与生命周期管理。
6. HTML、SVG 和 Markdown 内容安全。
7. Webview Content Security Policy。
8. 安全测试与验收标准。

设计目标是在保持本地 Markdown 阅读体验的同时，防止恶意文档、恶意资源和不可信内容访问宿主环境或执行任意代码。

## 2. 设计原则

| 原则 | 说明 |
|---|---|
| Least Privilege | 仅授予必要的资源访问权限 |
| Host Controlled | 本地资源访问由 Extension Host 管理 |
| Workspace Boundary | 默认限制资源访问范围 |
| Secure by Default | 默认拒绝不必要的外部资源访问 |
| Content Isolation | 内容展示与宿主能力隔离 |
| Explicit Trust | 对外部资源和危险操作实施明确策略 |
| Defense in Depth | 多层安全防护 |
| Resource Lifecycle | 统一管理资源加载、缓存和释放 |

## 3. 总体架构

### 3.1 架构图

```mermaid
flowchart TB
    MD["Markdown Document"]
    PARSER["Markdown Rendering Pipeline"]
    RESOLVER["Resource Resolver"]

    subgraph HOST["Extension Host"]
        POLICY["Resource Access Policy"]
        PATH["Path Resolver"]
        FS["Workspace File Access"]
        URI["Webview URI Adapter"]
        CACHE["Resource Cache"]
        VALIDATOR["Resource Validator"]
    end

    subgraph SECURITY["Security Layer"]
        HTML["HTML Sanitizer"]
        SVG["SVG Sanitizer"]
        CSP["Content Security Policy"]
        MESSAGE["Message Validation"]
    end

    subgraph WEBVIEW["React Webview"]
        IMAGE["Image Viewer"]
        MEDIA["Media Components"]
        CONTENT["Markdown Content"]
    end

    MD --> PARSER
    PARSER --> RESOLVER
    RESOLVER --> POLICY
    POLICY --> PATH
    PATH --> FS
    FS --> VALIDATOR
    VALIDATOR --> CACHE
    CACHE --> URI
    URI --> IMAGE
    URI --> MEDIA

    PARSER --> HTML
    PARSER --> SVG
    HTML --> CONTENT
    SVG --> CONTENT

    CSP --> WEBVIEW
    MESSAGE --> HOST
```

### 3.2 模块职责

| 模块 | 职责 |
|---|---|
| Resource Resolver | 识别 Markdown 中的资源引用 |
| Resource Access Policy | 判断资源是否允许访问 |
| Path Resolver | 解析相对路径与绝对路径 |
| Workspace File Access | 通过 VS Code 文件 API 访问文件 |
| Resource Validator | 校验资源类型、大小及访问范围 |
| Webview URI Adapter | 转换为 Webview 可访问 URI |
| Resource Cache | 管理资源缓存 |
| HTML Sanitizer | 清理不安全 HTML |
| SVG Sanitizer | 清理不安全 SVG |
| CSP Manager | 生成 Webview 内容安全策略 |
| Message Validator | 校验 Webview 消息 |

## 4. 资源分类

### 4.1 资源类型

| 类型 | 示例 | 处理策略 |
|---|---|---|
| Local Image | PNG、JPG、WebP | Host 解析后加载 |
| Local Attachment | PDF 等附件 | 按支持能力提供访问 |
| SVG Image | SVG 文件 | 必须经过安全校验 |
| External Image | HTTPS 图片 | 默认受策略控制 |
| External Link | HTTP/HTTPS 链接 | 用户主动打开 |
| Data URI | Base64 内嵌资源 | 严格限制类型和大小 |
| Embedded Media | 音视频资源 | 按明确支持范围处理 |

### 4.2 首期支持范围

P0：

- PNG
- JPG / JPEG
- GIF
- WebP
- SVG（安全校验后）
- 本地相对路径图片
- Markdown 外部链接

P1：

- PDF 附件访问
- 外部 HTTPS 图片
- 更多媒体资源类型

首期不实现通用文件预览器，不把 Readora 扩展为文件管理工具。

## 5. 本地资源解析

### 5.1 路径解析原则

Markdown 中的相对资源路径以当前 Markdown 文档所在目录作为解析基准。

例如：

```text
workspace/
├── docs/
│   ├── architecture.md
│   └── images/
│       └── architecture.png
└── assets/
    └── logo.png
```

`architecture.md` 中：

```markdown
![Architecture](./images/architecture.png)

![Logo](../assets/logo.png)
```

资源解析器应得到对应的本地文件 URI。

> **1.4.5 注记（0.13.3，虚拟文档的解析基准）**：上面那句「以当前 Markdown 文档所在目录」在文档 URI
> 不是 `file:` 时本来**无定义**。宿主会以显式 viewType 把 `chat-editing-snapshot-text-model:/…md?{
> "scheme":"file","source":"file:///…md"}` 这类虚拟文档塞给 provider（manifest `selector[].scheme`
> 只管「按文件名自动选编辑器」，拦不住这条路），此时基准取**源指针所指文件所在目录**，由
> `document/snapshot-pointer.ts` 的 `localDocumentUri` 统一换算，三个落点同步：本篇 §5.1 相对引用基准、
> §6 工作区边界授权根、ARC-004 §10 面板 `localResourceRoots`。缺一处就是「正文读得到、图片全断」的
> 半个快照页。
>
> **授权面不因此放宽**：源指针必须 `scheme` 自述为 `file`、`source` 本身解析后是 `file:` 且路径是 Markdown，
> 否则不接管（照旧走 §5.3「默认拒绝超出授权范围的资源」那条口径）；换出的目录仍然只是**原来那台机器上
> 同一个磁盘路径**，§6 边界与符号链接检查（§6.3）在它之上照原样再判一次，越界引用仍 `RESOURCE_DENIED`。
> 文档身份仍是那串虚拟 URI（ARC-004 §5.4 硬约束），所以 §14.5 约束 1「写回 URI 必须等于会话文档 URI」
> 对快照页天然成立而 `scheme` 非 `file` 一路回 `TARGET_INVALID` —— 基准换目录**没有**给虚拟文档开出写回通道。
> 护栏：`snapshot-pointer.spec.ts`（两种 query 编码形态 + 拒绝清单）、`snapshot-document.spec.ts`
> （端到端授权根 + 越界引用 denied + 冒充 `file:` 源 URI 被会话拒）。

> **1.4.6 注记（0.13.4，`git:` 修订版共用同一基准）**：上面那个换算入口 `localDocumentUri` 现在也多认
> 一条：`git:/…md?{"path":"…","ref":…}` 落到 `path` 那篇检出文件的目录。三处落点（本篇 §5.1 / §6 授权根 /
> ARC-004 §10 面板 `localResourceRoots`）仍是同一个函数，本轮**没改这三处任何一行代码**。
>
> **授权面仍未扩大**：目录只是那篇 Markdown 自己就能读的那一份，§6 边界判据与 §6.3 符号链接检查
> 在它之上照原样再判；接管判据比 1.4.5 更紧（必须 `scheme === "git"` 本身，而不是查询串里的自述），
> 非 `git:` 协议塞 `{path, ref}` 同名键不成立。**身份仍是那串 `git:`**，所以 §14.5 约束 1 与
> `scheme !== "file"` 一路继续把历史版本页的写回拒在 `TARGET_INVALID`。
>
> 本篇**未新增任何 scheme、根目录类型或威胁清单项**。新登记一条与资源相关的已知偏差：修订版正文
> 里的相对引用按**当前工作树**解析（历史版本删过 / 改名 / 新增的资产可能对不上），这是「指针只
> 带路径不带仓库对象」的必然结果。护栏：`snapshot-document.spec.ts` 的「经 provider 打开：身份是 git
> 那串、资源基准落指针目录、越界照旧拒」那一条。

### 5.2 路径解析流程

```mermaid
flowchart TD
    A["Resource Reference"]
    B["Identify Resource Type"]
    C{"Local or External?"}
    D["Resolve Relative Path"]
    E["Normalize URI"]
    F["Check Workspace Boundary"]
    G["Check Resource Policy"]
    H["Read Resource"]
    I["Convert to Webview URI"]
    J["Reject Resource"]

    A --> B
    B --> C
    C -->|Local| D
    C -->|External| G
    D --> E
    E --> F
    F --> G
    G -->|Allowed| H
    G -->|Rejected| J
    H --> I
    I --> K["Return Resource"]
```

### 5.3 资源路径处理要求

- 使用 URI 处理路径，不直接通过字符串拼接构造文件路径。
- 相对路径必须基于当前文档 URI 解析。
- 处理空格、Unicode 和 URL 编码。
- 识别并拒绝非法路径。
- 默认拒绝超出授权范围的资源。
- 不允许通过路径穿越访问未授权文件。
- 对符号链接和真实路径进行边界检查。
- 不允许 Webview 自行构造本地文件访问路径。

### 5.4 资源解析接口

```typescript
interface ResourceReference {
  documentUri: string;
  resourcePath: string;
  resourceType?: string;
}

interface ResolvedResource {
  resourceId: string;
  uri: string;
  mimeType: string;
  source: "local" | "remote";
}

interface ResourceResolver {
  resolve(
    reference: ResourceReference
  ): Promise<ResolvedResource>;
}
```

以上是模块内部接口示例，Host 与 Webview 之间的实际消息 Envelope 遵循 ARC-004。

## 6. 资源访问策略

### 6.1 默认访问边界

默认允许：

- 当前 Markdown 文档目录中的资源。
- 当前工作区中经授权的资源。
- 用户明确选择并授权的外部资源。

默认拒绝：

- 任意系统目录文件。
- 用户配置目录中的敏感文件。
- 未授权的工作区外资源。
- 不符合策略的网络资源。
- 可执行内容作为活动页面加载。

### 6.2 访问策略模型

```typescript
interface ResourcePolicy {
  allowWorkspaceResources: boolean;
  allowExternalImages: boolean;
  allowDataImages: boolean;
  allowSvg: boolean;
  maxResourceSize: number;
  allowedMimeTypes: string[];
}
```

配置值应由产品默认策略和用户设置共同决定，不能由 Markdown 文档自行覆盖。

### 6.3 路径边界校验

资源访问不能仅依赖路径字符串前缀判断。

应考虑：

- URI 规范化。
- 路径分隔符差异。
- `..` 路径穿越。
- URL 编码后的特殊字符。
- 符号链接。
- 大小写敏感性差异。
- 不同操作系统的路径语义。

通过 VS Code 文件系统 API 访问资源，避免 Webview 获得直接文件系统权限。

对于符号链接，应根据授权策略检查最终解析目标，防止通过工作区内的链接访问工作区外的未授权内容。

实现注记（1.1.0，依据 AUD-001）：本节要求已按三重防御落地（AUD-001 §7 ARC-008 ✓、§4.3 F06）——渲染期惰性标记（`images.ts` 的 `data-readora-image-src`，不预解析为可加载 URI）+ Host 侧策略判定（`resource-policy.ts` / `resource-resolver.ts` / `resource-service.ts`）+ Webview 水合时复判；路径穿越与符号链接逃逸有专项 spec 锁定（STORY-08-01～03 Done）。图片缺失时展示 `missing-base` 降级提示（`image-layer.ts`）。

实现注记（1.5.0 曾引入、1.7.0 撤销）：1.5.0 为自绘面包屑的目录段切换补设过 `document.list` 目录列举通道（`resource-service.listMarkdown` 对 `directoryUri` 施加四条硬约束：`file:` scheme、目标目录必须是会话文档目录本身或其祖先、落在 workspace folder 内、`allowWorkspaceResources` 为真，否则 `RESOURCE_DENIED`）。**该通道连同 `listMarkdown`、`ports.readDirectory` 已于 1.7.0 整体删除**：readora 迁移到自定义编辑器形态后，同级文件切换由 VS Code 原生面包屑在 Host 侧完成，Webview 不再需要列目录能力，本节约面因此缩小——资源面只剩 `resource.resolve` 单篇引用解析，不再有「枚举目录」这一潜在越权入口（见 ARC-004 §8.3 更正）。

## 7. Webview 资源 URI 转换

### 7.1 转换原则

Extension Host 不应将本地磁盘绝对路径直接传给 Webview。

应使用 VS Code 提供的：

`webview.asWebviewUri(uri)`

转换为 Webview 可访问 URI。

### 7.2 资源转换流程

```mermaid
sequenceDiagram
    participant React
    participant Host
    participant Resolver
    participant FileSystem
    participant Webview

    React->>Host: resource.resolve
    Host->>Resolver: Resolve Reference
    Resolver->>FileSystem: Read / Validate
    FileSystem-->>Resolver: Resource URI
    Resolver-->>Host: Resolved Resource
    Host->>Host: asWebviewUri()
    Host-->>React: Webview Resource URI
    React->>Webview: Render Resource
```

### 7.3 转换约束

- 资源 URI 必须由 Host 生成。
- `localResourceRoots` 只开放必要的资源根目录。
- 不开放整个用户文件系统。
- 不将本地路径泄露到普通前端状态。
- 不允许将未验证的 URI 直接用于资源加载。
- 资源加载失败时返回可识别的错误状态。

### 7.4 资源访问方式

图片资源优先通过 Webview URI 直接加载，不要求每张图片都经过 React Base64 编码。

这样可以避免：

- 大量 Base64 字符串复制。
- 不必要的内存占用。
- 图片数据在消息通道中的重复传输。

## 8. 外部资源管理

### 8.1 外部图片策略

外部图片可能产生：

- 用户 IP 和访问行为泄露。
- 第三方追踪。
- 网络请求阻塞。
- 恶意内容加载。
- 不可预测的资源变化。

因此：

- 默认不自动加载未授权的远程图片。
- 提供明确的外部资源加载策略。
- 仅允许符合策略的 HTTPS URL。
- 不允许通过不可信重定向绕过访问策略。
- 不允许将外部资源加载权限扩展为任意网络请求能力。

### 8.2 外部链接策略

Markdown 链接与图片资源采用不同策略。

普通 HTTP/HTTPS 链接由用户主动点击后交给 Extension Host 处理，Host 使用 VS Code 的外部链接打开能力。

不得由 Markdown 内容直接调用任意 Webview 内部接口。

### 8.3 协议限制

默认允许：

- `https:`
- `http:`（仅在用户主动打开普通链接时）

默认拒绝：

- `javascript:`
- `data:`（普通链接场景）
- `file:`
- `command:`
- `vscode:`
- 未明确批准的自定义协议

所有 URL 必须在使用前完成协议校验。

## 9. HTML 安全

### 9.1 安全目标

Markdown 中可能包含原始 HTML。

例如：

```html
<script>alert("unsafe")</script>

<img src="x" onerror="alert('unsafe')">

<a href="javascript:alert('unsafe')">Click</a>
```

这些内容不得在 Webview 中以可执行方式运行。

### 9.2 安全处理流程

```mermaid
flowchart TB
    A["Markdown Source"]
    B["Markdown Parser"]
    C["HTML Generation"]
    D["HTML Sanitizer"]
    E["Allowlist Validation"]
    F["Safe HTML"]
    G["Webview Rendering"]

    A --> B
    B --> C
    C --> D
    D --> E
    E --> F
    F --> G
```

### 9.3 Sanitizer 约束

必须：

- 使用经过维护和安全评估的 Sanitizer。
- 采用元素与属性白名单。
- 清理事件处理属性。
- 限制危险 URL 协议。
- 阻止脚本执行。
- 阻止危险嵌入内容。
- 保留必要的 Markdown 语义标签。
- 不允许原始 HTML 绕过安全处理。

不应依赖简单正则表达式作为主要 HTML 安全方案。

#### 9.3.1 `data-readora-source-range` 的放行（1.4.0，1.4.1 按 E0 实测修正）

ARC-009 要求顶层区块携带源行范围。**1.4.1 修正**：这不意味着要把它写进净化白名单 —— `sanitizer.ts` 走的是 `ALLOW_DATA_ATTR: true`，DOMPurify 对匹配 `data-*` 的属性名直接早退放行且**不校验值**，所以下表里的「放行」已经由一条既有开关完成，`ALLOWED_ATTR` 一字不需要改。真正的要求是另加一段**后置值形状剥离遍历**（清洗后扫全部元素，非法即 `removeAttribute` + 诊断）。放行的边界：

| 项 | 规定 |
|---|---|
| 值形状 | `^\d+:\d+$`，不合即**剔除整个属性**（不是截断、不是修正）；形状对但区间倒挂（`15:12`）同样剔除。命中记 `readora.render.source-range-stripped`（warning），不静默 |
| 适用元素 | 实现上不区分块级与行内：遍历的是「带该属性的元素」全集，而只有管线顶层组装会写这个属性。比锁一份元素表更严：多标一处不会因此变得合法 |
| 性质 | **只读元数据**：不产生可执行效果、不进 URL、不进样式、不参与策略判定（真机实测全页 0 条 CSS 规则引用它） |
| 风险同级 | 既有 `data-readora-width` / `data-readora-code-lang`（同走 `ALLOW_DATA_ATTR` 的元数据属性） |
| 文档侧注入面 | **不存在**：parser 以 `html: false` 运行，文档自带 HTML 在渲染阶段即被转义为可见文本。因此上面的值校验是防**生成侧自身编程错误**（`NaN:NaN` / `-1:-1` 被当成合法行范围交给写回）的纵深防御，不是堵用户输入 |
| 导出 | 可从交付物剥离（不属净化范围必要项），但不得因此要求额外放行面 |

这条放行的安全面小于看上去：属性名与值形状都是封闭集，不像 `style` 那样需要限域。真正
需要护栏的是「不得因为要支持编辑而顺手放行 `contenteditable` 或其宿主属性」——
`contenteditable` 由 Webview 运行时在接管层上设置，**永远不进入渲染管线白名单**（§9.4）。

### 9.4 DOM 渲染约束

React 组件如果使用 `dangerouslySetInnerHTML`，只能接收经过完整安全处理的 HTML。

安全处理必须位于渲染入口之前，而不是依赖组件自身防御。

**编辑态不构成例外（1.4.0）**：就地编辑（ARC-009）不引入第二条 HTML 写入路径。编辑单元
只包含**纯文本输入**（`contenteditable` 的文本面或 textarea / CodeMirror），不把未净化的
用户输入当 HTML 插入。写回的 `newText` 走的是「变成源→ 重跑全管线 → 重新净化」这条
唯一路径，因此编辑模式**没有扩大 innerHTML 的可信面**，只是给已有的管线喂了新输入。

推论：粘贴必须取 `text/plain`（ARC-009 §9）。如果允许 `text/html` 参入，等于把一段
不过 DOMPurify 的 DOM 送进正文，那才是真正新增的 XSS 面。

## 10. SVG 安全

### 10.1 风险

SVG 不只是图片格式，还可以包含复杂的 XML 结构和活动内容。

主要风险包括：

- 脚本元素。
- 事件处理属性。
- 外部资源引用。
- 危险 URL。
- 嵌入式 HTML。
- 非预期的外部链接。

### 10.2 SVG 处理原则

- SVG 必须经过专门的安全校验。
- 禁止脚本元素。
- 禁止事件处理属性。
- 禁止危险 URL 和外部资源引用。
- 禁止不必要的嵌入式 HTML。
- 限制 SVG 文件大小。
- 不允许未经校验的 SVG 作为活动文档加载。

### 10.3 Mermaid / Pele 集成

Mermaid 图表输出由 ARC-003 定义的 Diagram Rendering Pipeline 负责。

安全要求：

1. Mermaid 源码不作为可执行代码运行。
2. SVG 输出必须经过 Sanitizer。
3. Pele 的 Sanitizer 能力与产品安全策略协同。
4. 不允许因为图表已经由 Pele 生成，就跳过产品安全校验。
5. 图表安全处理失败时，只显示该图表的错误状态。

不重复实现 Pele 内部的 Mermaid 解析和图形布局。

## 11. Content Security Policy

### 11.1 设计目标

Webview 必须使用严格的 CSP 限制可执行内容和资源来源。

建议策略结构：

```text
default-src 'none';
img-src ${webview.cspSource} https:;
style-src ${webview.cspSource} 'nonce-${nonce}';
script-src 'nonce-${nonce}';
font-src ${webview.cspSource};
connect-src 'none';
object-src 'none';
frame-src 'none';
base-uri 'none';
form-action 'none';
```

以上为策略结构示例，最终指令必须结合 VS Code Webview 运行方式和实际资源加载方式验证。

如果默认禁止远程图片，应从 `img-src` 中移除 `https:`，不能仅依靠业务层控制。

### 11.2 CSP 要求

- 每个 Webview 会话生成独立 nonce。
- 不允许使用 `unsafe-eval`。
- 避免使用 `unsafe-inline`。
- 不允许任意 iframe。
- 不允许任意对象嵌入。
- 不允许不必要的网络连接。
- 所有脚本必须符合 nonce 策略。
- CSS 和字体仅允许来自授权来源。

样式工具链兼容性注记（1.2.0，依据 IMP-001 §21 选型变更）：引入的 Tailwind CSS 必须经 `@tailwindcss/vite` 在**构建期**编译为静态 CSS，产物作为本地样式资源经 `webview.cspSource` 授权加载，不引入运行时编译、`eval` 或外部请求，与本节 CSP 基线兼容。原型（`docs/stitch_/`）使用的 `cdn.tailwindcss.com` 运行时方案依赖外部脚本与运行时编译，**明确禁止**进入实现（ARC-005 §11.3）。

### 11.3 CSP 与资源策略

CSP 是浏览器层面的纵深防御，不能替代 Resource Access Policy。

即使 CSP 允许某类 URI，资源解析器仍然必须进行访问控制。

## 12. 缓存设计

### 12.1 缓存目标

减少重复文件读取和资源转换开销，提升长文档阅读体验。

### 12.2 缓存分类

| 缓存 | 内容 | 生命周期 |
|---|---|---|
| Resource Metadata Cache | MIME、大小、修改时间 | 文档会话或短期 |
| Resource URI Cache | Webview URI 映射 | Webview 会话 |
| Render Cache | Markdown 渲染结果 | 文档版本 |
| Diagram Cache | 图表渲染结果 | 图表生命周期 |

### 12.3 缓存键

资源缓存键应综合考虑：

- 规范化资源 URI。
- 文件修改时间或版本。
- 资源处理策略版本。
- 必要时的内容摘要。

同一路径下文件内容发生变化时，不得继续使用过期缓存。

### 12.4 缓存策略

- 优先使用有界 LRU 缓存。
- 控制缓存最大容量。
- 避免缓存大型原始文件副本。
- 资源更新时使对应缓存失效。
- Webview 销毁时清理会话级缓存。
- 不持久化未经授权的外部资源内容。

### 12.5 缓存接口

```typescript
interface ResourceCache<T> {
  get(key: string): T | undefined;

  set(key: string, value: T): void;

  invalidate(key: string): void;

  clear(): void;
}
```

首期不引入独立缓存服务器或数据库。

## 13. 资源生命周期

### 13.1 生命周期状态

```mermaid
stateDiagram-v2
    [*] --> Requested
    Requested --> Resolving
    Resolving --> Validating
    Validating --> Loading
    Loading --> Ready
    Resolving --> Failed
    Validating --> Rejected
    Loading --> Failed
    Ready --> Invalidated
    Ready --> Disposed
    Failed --> Disposed
    Rejected --> Disposed
    Invalidated --> Resolving
    Disposed --> [*]
```

### 13.2 生命周期管理要求

- 资源请求应支持取消。
- 资源失败不得阻塞其他资源加载。
- 文件更新后失效相关缓存。
- Webview 会话结束后释放会话资源。
- 图表实例的销毁遵循 ARC-003。
- 不允许持续积累已失效资源引用。

## 14. 安全威胁模型

### 14.1 威胁清单

| 威胁 | 风险 | 防护措施 |
|---|---|---|
| XSS | 任意脚本执行 | HTML Sanitizer、CSP |
| SVG Injection | SVG 活动内容 | SVG Sanitizer |
| Path Traversal | 越权访问文件 | URI 规范化、路径边界校验 |
| Malicious Remote Image | 隐私泄露、追踪 | 默认限制远程图片 |
| Message Injection | 伪造 Host 消息 | Schema 校验、消息关联 |
| Resource Exhaustion | 内存和 CPU 消耗 | 大小限制、缓存上限、取消机制 |
| Unsafe Protocol | 危险协议调用 | URL 协议白名单 |
| Symlink Escape | 绕过工作区边界 | 最终目标路径校验 |
| CSP Bypass | 执行未授权内容 | Nonce、严格来源限制 |
| Stale Cache | 展示旧资源 | 版本和修改时间失效机制 |
| Webview-triggered File Write | 页面侧驱动 Host 落盘 | 唯一授权边界是保存对话框，取消即零写盘（§14.4） |
| Edit Path Hijack | 伪造 `documentUri` 让 Host 改另一个文件 | 写回 URI 必须等于会话文档 URI，否则 `TARGET_INVALID`（§14.5） |
| Edit Range Abuse | 伪造行范围覆写无关内容 | 乐观锁 `baseVersion` + 模型边界校验 + 长度上限（§14.5） |
| Rich-text Paste Injection | 未净化的粘贴内容进正文 | 只取 `text/plain`；编辑单元不接 HTML（§9.4） |
| Revision Baseline Read | 借「读基线」之名取仓库里任意 blob | 基线 URI 由同一 `path` 派生、只换 `ref`，接管判据仍是 URI 自身 `scheme === "git"`（§14.6） |
| History Content Injection | 旧版裸文本获得正文同等的 DOM 权力 | `preview` 只作文本节点渲染，不进渲染器也不进净化器（§14.6） |
| Diff Exhaustion | 两版大文件对比吃满 CPU / 内存 | LCS 动态规划表预算 `DIFF_MAX_DP_CELLS`，超预算降级为不标而非变慢（§14.6） |

### 14.2 安全边界

```mermaid
flowchart TB
    subgraph UNTRUSTED["Untrusted Input"]
        MD["Markdown"]
        HTML["Raw HTML"]
        SVG["SVG"]
        URL["External URL"]
        MSG["Webview Message"]
    end

    subgraph SECURITY["Security Controls"]
        SAN["Sanitizer"]
        POLICY["Access Policy"]
        VALIDATE["Schema Validation"]
        CSP["CSP"]
    end

    subgraph TRUSTED["Controlled Runtime"]
        HOST["Extension Host"]
        VIEW["Webview"]
        RESOURCE["Authorized Resources"]
    end

    MD --> SAN
    HTML --> SAN
    SVG --> SAN
    URL --> POLICY
    MSG --> VALIDATE

    SAN --> VIEW
    POLICY --> HOST
    VALIDATE --> HOST
    CSP --> VIEW
    HOST --> RESOURCE
```

### 14.3 安全约束

- Markdown 内容始终视为不可信输入。
- 文件路径始终视为不可信输入。
- Webview 消息始终视为不可信输入。
- 外部 URL 始终视为不可信输入。
- SVG 内容始终视为不可信输入。
- 不允许不可信内容获得 Extension Host 的执行能力。
- 不允许通过消息协议绕过资源访问策略。

### 14.4 导出与写盘

导出（M11）带来的新面只有一句话：**Webview 里的内容触发 Host 写一个本机文件**。
此前的全部通道都是「读」或「内存里改」，这一条第一次把内容送到磁盘上。

> **1.4.0 注记**：`document.edit`（就地编辑写回，§14.5）**不推翻上面这句话**。它只改
> 宿主 `TextDocument` 模型，属于本段说的「内存里改」；落盘仍只由用户的 `Ctrl+S` 触发。
> 因此「保存对话框是导出唯一的写盘授权边界」这条不变量继续成立，新增的写回通道不得
> 以任何形式（含隐式保存）触及磁盘。这条边界是 E1 的回归断言项。

**唯一授权边界**

- `window.showSaveDialog` 是唯一能决定写盘位置的东西。正文内容、`format`、
  `documentUri` 都不参与路径计算：默认文件名取自当前 md 的同名同目录，但默认值
  可被用户在对话框里改成任何位置，那仍是合法交付。
- 取消对话框 = 零写盘、零临时件、零 Chrome 进程，也不向 View 取帧。
  因此「用户没点保存」这个状态在代码里不是一个需要回滚的副作用，而是一个从未开始的分支。
- `export.data` 里的 `bodyHtml` / `rootStyleText` 只被用于写用户选定那个路径，
  不构成对路径、格式或目标目录的影响因子（ARC-004 §8.5 第 8 条）。
- 陈旧护栏：`documentUri` 与 `version` 双校验不过就整帧丢弃。一个晚到的帧不能
  覆盖另一个文档或另一个会话的内容。

**内容从哪来（不重新净化，也不重复渲染）**

导出源是屏幕上已经过 DOMPurify（HTML）与 `sanitizeSvgToNode`（SVG）净化的 DOM，
因此 Host 不重跑渲染管线（那会造出与屏幕不一致的第二套口径）。序列化层只做
「删节点 / 删属性 / 剥包裹」三类操作，不新增文本节点；交付物里的每个字节要么来自
屏上已存有的节点，要么来自 Host 内联层。

> **1.4.3 注记（E2 编辑态）**：就地编辑上线后，「屏上已存有的节点」多了一类**必须排除**的东西 ——
> `contenteditable` 单元与**未提交输入**。两道门，缺一不可：
>
> 1. **取帧前先挂起**（`App` 在 `export.capture` 处理里先调 `editRef.current?.suspend()` 再取帧）。
>    挂起比「丢弃编辑单元」多一步**还静态产物**（`deactivate({ restore: true })`）：编辑中的区块 DOM
>    已被浏览器改过，不还就是脏正文，取帧会拿到一段从未落进文件的草稿。
> 2. **克隆件上剔残留**：`export-document.ts` 剥掉 `EDIT_DOM_ATTRIBUTES`（`data-readora-edit-state` /
>    `data-readora-edit` / `data-readora-editable`）与 `.readora-edit-conflict` 卡片节点，并把 `conflict` /
>    形态 B 区块的内容还原回静态产物。这一道是护栏：万一挂起信号因接线回归而没生效，交付物仍回到
>    静态形态（沿用「删属性即可回到静态形态」的既有手法）。
>
> 取证：`apps/webview/src/content/__tests__/export-document.spec.ts`「编辑态的三枚属性与冲突卡片都不进
> 交付物（E2）」+「序列化不扰动屏幕上的 DOM」；`apps/webview/src/app/__tests__/app-edit-mode.spec.tsx`
> 「export.capture 到达时正在输入的草稿不进交付物」。屏上 DOM 不受扰动这条仍然成立 —— 剔的是克隆件。

**内联读取复用同一套资源策略**

- 图片走 `ResourceService.readInline`：与屏上同一套判定、同一个 `maxImageSizeMb`。
  不存在「屏上被拦、文件里补上」的通道；被策略拦住的远程图（`blocked`）与读不到的图
  （`missing`）不补 `src`，导出件里仍是占位卡。
- 图片引用原文交给策略层，**导出层不拼任何路径**；路径归一与越界判定全在 §6 那一套里。
- 样式表里的每个 `url()` 必须能解析为归档内同名资产，否则整体报错（fail-closed）：
  交付物要么是完全自包含，要么不存在 —— 没有「半内联」这个中间态。
- 总体积上限 `EXPORT_MAX_TOTAL_BYTES`（64 MiB）超限即失败，既不截断也不旁置目录。

**导出件自己的 CSP**

交付物是一份会在浏览器里打开的静态文件，它带一套与面板不同、但更严格的策略：

```
default-src 'none'; script-src 'none'; img-src data:; font-src data:;
style-src 'unsafe-inline'; connect-src 'none'; frame-src 'none';
```

- 没有 `script-src` 例外，产物永不带 `<script>`；`style-src 'unsafe-inline'` 是单文件
  形态的必要条件（样式与根变量都以 inline 存在），不构成执行能力。
- 无 nonce、无外链样式、无 `<link>`：自包含不是承诺而是可测读数（安全用例直接断言
  浏览器一个额外请求都没发出）。
- `img-src data:` 封住外联：即使有人把手写远程图送进了正文，打开文件也不会发生追踪请求。
- 自定义 CSS 与面板走同一个 `sanitizeInjectedCss` 出口：含 `<` 则整段丢弃，
  `</style>` breakout 不靠转义堵住，靠「不输出这一段」堵住。

**外部进程**

- PDF / PNG 由本机 Chrome CLI 的 headless 模式完成，`child_process.spawn` 不经 shell，
  参数以数组传递，因此选定的文件路径不构成命令注入面；不加 `--no-sandbox`。
- 临时 HTML 只写 `os.tmpdir()`，`finally` 必删：它带着已内联的字体与图片，留着既占地方
  也泄露内容。
- 两个定时器都是硬上限：取帧 10 s（`EXPORT_CAPTURE_TIMEOUT_MS`）、浏览器 30 s
  （`EXPORT_BROWSER_TIMEOUT_MS`，超时 kill 并把 stderr 尾部送进输出通道）。
  同一会话同时只允许一个在途导出，后来者直接提示而不排队。

### 14.5 就地编辑与写回（1.4.0 新增）

就地编辑（ARC-009 / PRD-001 F12）带来的新面是：**Webview 可以请求 Host 改文档内容**。
此前 View 侧的写操作只有两个：`config.patch`（改偏好设置）与 `state.save`（改会话状态），
两者都不碰用户文档。本节的职责是把这个新面圈到与它们同样的窄度。

**六道硬约束**

| # | 约束 | 不满足时的行为 |
|---|---|---|
| 1 | `documentUri` 必须等于当前会话文档（字符串全等比较） | `TARGET_INVALID`，不查模型、不改任何东西 |
| 2 | 行范围必须落在模型内（`startLine >= 0`、`endLine < lineCount`） | `EDIT_RANGE_INVALID`，不截断、不钳位后写 |
| 3 | `baseVersion` 必须等于**快照空间的当前版本**（`snapshotVersionOf`，ARC-009 §5.2） | `EDIT_STALE`，绝不后写覆盖 |
| 4 | `newText` 长度 ≤ `DOCUMENT_TEXT_MAX_LENGTH` | 拒收（与文档读取同一个上限，不开第二套） |
| 5 | 只调 `WorkspaceEdit` 改模型，不得隐式 `document.save()` | 设记为回归断言（§16.1 第 22 条） |
| 6 | 写回不新增任何 CSP 放宽、不新增 `localResourceRoots` | 约 ARC-004 §7.2 同源 |

**为什么“改内容”不比“改设置”危**：写回目标恒为当前正在阅读的那一篇（约束 1），而它
已经在会话建立时被 §6 的工作区边界策略授权读过。本能力把同类资源从「可读」扩到
「可改其模型」，**没有扩到「可写盘」**——落盘仍只由用户在宿主里 `Ctrl+S` 触发（约束 5）。

约束 3 的措辞是 1.4.2 按 E1 实测改的。原文写「当前模型 `version`」，但那个数字与投递给 View 的
`version` **不同源**：文档没在文本编辑器里打开时快照侧报 `0`，而写回必须 `openTextDocument`，
宿主给的新模型报 `1`。两种叫法安全含义完全相同（都是乐观锁、都不允许后写覆盖），但照原措辞
实现会把「只在阅读器里打开的文档」的首笔写回全部误杀 —— 一个拒绝多余请求的锁仍是 fail-closed，
只是锁错了对象。选「快照空间」而不「模型空间」的理由见 ARC-009 §16.4。

**不改变的东西**：§6 的资源访问策略、§11 的 CSP、§9.3 除新增一个元数据属性外的白名单、
§14.4 的导出写盘边界。特别是：**不得以“编辑需要”为理由放行 `html: true` 或放宽
`allowHtml`** —— 编辑写回的是 Markdown 源文本，它本来就要重跑管线并经净化（§9.4）。

**错误码分工**（ARC-004 §9.4）：`EDIT_STALE` / `EDIT_RANGE_INVALID` / `EDIT_APPLY_FAILED`
必须可区分。三者的用户动作不同：重新同步后再改 / 区块结构已变、把手作废 / 文件只读或被锁。
把三者合成一个“写回失败”会让用户重试一个根本重试不了的操作。

> **1.4.4 注记（E3 行内格式化）**：本节六道约束**一条未改、一条未放宽**，因为格式化没有抬高
> 任何一道上界：它只是让 `newText` 里多出几个字面标记（`**` / `~~` / `` ` `` / `[]()`），
> 写回契约的字段形状不变（仍是 `{documentUri, range, newText, baseVersion}`），长度上限照旧走
> 约束 4 那一个常量。需要在这里说清的是另一件事：**编辑态仍不构成第二处 HTML 写入点**。
> E3 的所有 DOM 写操作（包裹、解包、还原选区）只经 `Range#deleteContents()` +
> `insertNode(createTextNode(...))`（`edit-unit.ts` 的 `applyTextSplice`），与 §16.1 第 19 条那条粘贴路径
> 是同一手法，**没有能解析 HTML 字符串的入口**，`document.execCommand` 一个也没用。
>
> 同时新增了一个反例式的取证：格式化工具条挂在 `ownerDocument.body` 上，而导出序列化的是正文
> 容器的 `cloneNode(true).innerHTML`（`export-document.ts` L204-213），于是 `contenteditable` 容器与
> 工具条都进不了交付物 —— 这次是**结构性**进不去，不是靠剥离（E2 的冲突卡片挂在正文里，所以它
> 必须显式 `remove()`，`INTERACTIVE_SELECTORS` 因此**未新增任何一项**）。同理，`search-engine.ts` 的
> `ATTACHED_EXCLUDED_SELECTOR` 只在正文子树内生效，也**未新增排除项**。两处“不需要改”各自有断言钉住，
> 见 §16.1 第 24 / 25 条。

### 14.6 修订版差异载荷（1.4.7 新增）

宿主 `git:` 历史版本页要画出「这一版改了什么」（ARC-004 §9.5 / ARC-002 §12.4），Host 因此
需要为一个已授权的文档**多读一个版本的字节**，并把旧版的若干行文本交给 View。本节的职责是
说清这一面有多窄。

**授权面未扩大**（四条，逐条都是实现层的约束而不是承诺）：

1. **同一入口、同一协议**：基线读取仍走 `vscode.workspace.fs.readFile`，URI 仍是 `git:`，没有新 scheme
   进入 §6 可读面、没有新根目录类型、不调 `vscode.git` API、不 `spawn` 子进程。
2. **基线 URI 由 `gitRevisionPointerForRef` 从同一串修订版指针派生**：只换查询串里的 `ref`，`path` 逐字沿用。
   这一条是「读基线」与「读仓库里任何一个对象」的分界 —— 后者需要一个能接受任意 ref 的入口，而本
   轮没有创造它（已钉：`snapshot-pointer.spec.ts` 的派生用例只证形状，不开放路径）。
3. **两道闸门与 `file:` 分支共用同一份实现**：基线那一版同样经字节预检 + UTF-8 fatal + 字符数上限，
   不允许只在主路生效而旁支绕过（ARC-004 §5.4）。
4. **接管判据仍比 1.4.5 更紧**：靠 URI 自身的 `scheme === "git"`，其余协议塞同名键不成立。

**四个降级出口都是「不带 `changes`」而不是「报错」**：拼不出基线 URI / 基线读不到（初始提交没有
`HEAD^`）/ 基线解不开 / diff 超预算。语义是同一句话 —— **宁可不标，不可标错**：一次打开文档不能
变成几十秒卡顿，也不能拿「工作树 vs 上一版」的 +/- 冒充标签页上写的那个版本（后者是伪造事实而不
只是缺信息）。这一句在 `readGitRevision` 里落实为「只有真的拿到了 `ref` 那一版的字节才算改动」。

**旧版内容不是正文**：`removed[].preview` 是旧版的裸文本，它只进改动摘要条的 `<pre>`，由 React 以
**文本节点**给出，不交渲染器也不交净化器 —— 历史内容不得因为「它是被对比出来的」而获得正文的 DOM
权力（脚本、图片、自动链接一条都不成立）。它也不进搜索范围（不是正文子树）与导出交付物。

**载荷边界与内容边界同源**：`DOCUMENT_CHANGES_MAX_BLOCKS` / `MAX_RUNS` / `PREVIEW_MAX_LINES` /
`LINE_MAX_CHARS` / `BASE_REF_MAX` 五个常量定义在 `packages/contracts`，Host 截断与 Schema 上限读同一
份数字。这不只是风格：`webview-manager.validate()` 对 `document.load` 是 strict 校，一个越界字段就让
整页白屏，所以上限必须在 Host 侧预防而不是靠 View 拒收。截断必须显式声明 `truncated` ——「标记不全」
与「diff 退化成一团糟」是两种状态，得让 View 分得出来（摘要条左沿换色 + 文案缀 `(partial)`）。

**不改变的东西**：§6 资源访问策略、§6.3 符号链接检查、§11 CSP、§9.3 净化白名单、§14.4 导出写盘边界、
§14.5 六道约束均**一字未改**。`data-readora-change` 也不需进白名单：它由 View 在净化**之后**写在已有
节点上，不经过 Sanitizer（与 §9.3.1 的 `ALLOW_DATA_ATTR` 早退放行是两回事）。本轮未新增任何命令、
消息、贡献点与权限声明。

## 15. 项目模块结构

建议目录：

```text
src/
├── core/
│   └── security/
│       ├── policy/
│       ├── validation/
│       ├── url/
│       └── errors/
│
├── features/
│   └── asset/
│       ├── components/
│       ├── hooks/
│       ├── services/
│       ├── types/
│       └── index.ts
│
└── extension/
    ├── security/
    │   ├── csp/
    │   ├── sanitizer/
    │   └── validation/
    │
    └── resources/
        ├── resolver/
        ├── path/
        ├── cache/
        ├── validator/
        └── webview-uri/
```

实际目录应根据 ARC-001 的 Extension Host 和 Webview 代码边界组织，不要求机械复制以上示例。

## 16. 测试策略

| 测试类型 | 测试内容 |
|---|---|
| Unit Test | URI 规范化 |
| Unit Test | 路径边界校验 |
| Unit Test | MIME 类型判断 |
| Unit Test | Resource Policy |
| Unit Test | Cache Invalidation |
| Security Test | HTML XSS |
| Security Test | SVG Injection |
| Security Test | Path Traversal |
| Security Test | URL Protocol |
| Integration Test | Webview URI 转换 |
| Integration Test | CSP 加载 |
| Integration Test | 文件变更与缓存失效 |
| E2E Test | 本地图片和外部链接 |

### 16.1 安全测试用例

至少覆盖：

1. `<script>` 注入。
2. `onerror` 等事件属性注入。
3. `javascript:` URL。
4. SVG 脚本和外部引用。
5. `../` 路径穿越。
6. URL 编码路径穿越。
7. 符号链接越权访问。
8. 超大图片和异常资源。
9. 非法 MIME 类型。
10. 伪造 Host 消息。
11. CSP 未授权脚本执行。
12. 外部资源重定向。
13. 导出交付物里的脚本入口与本机地址泄露（`vscode-webview://` / `file://` / `javascript:`）。
14. 导出件的 CSP 在真实浏览器里是否拦得住注入样本（含零额外请求数）。
15. `</style>` breakout、字体读不全时的 fail-closed、越界资产引用拒收。
16. `document.edit` 带非会话文档的 URI → 拒收，且宿主模型零变化。**已交付（E1）**：
    `apps/extension/src/__tests__/edit-service.spec.ts`（阶梯第 2 步，纯端口）与
    `__tests__/document-edit-wiring.spec.ts`（真 `createReaderApplication`，「指向隔壁文件」那一条）；
    两侧都断言 `applyLineReplacement` 零调用、模型零变化。
17. `document.edit` 行范围越界（`endLine >= lineCount`）→ 拒收且不截断写入。**已交付（E1）**：
    `edit-service.spec.ts`（越界与倒挂两组）+ `document-edit-wiring.spec.ts`（`endLine: 99` 后模型文本
    与 version 零变化）。倒挂与越界在 Host 判而不进 Schema（ARC-009 §5.1），契约侧的钉在
    `packages/contracts/src/__tests__/protocol.spec.ts` 的「Schema 放行倒挂范围」用例。
18. `baseVersion` 陈旧 → `readora.edit.stale`，不得覆盖已存在但未保存的模型修改。**已交付（E1）**：
    `document-edit-wiring.spec.ts` 拿回声带的 version 再写一次成功，再用旧 `baseVersion` 写 → `stale`，
    此时模型已 `isDirty` 且文本是后一笔的结果 —— 断言的正是「未保存的模型修改没被覆盖」。
19. 编辑单元里粘贴富文本 → 只落纯文本；`text/html` 被丢弃且不产生 DOM 插入。**已交付（E2）**：
    `apps/webview/src/content/edit/__tests__/edit-layer.spec.ts` 两条（「粘贴只吃 text/plain，富文本进不了
    正文」逐字符比对插入结果且断言无元素节点、「粘贴没有纯文本时只提示，不插入 HTML」）。实现上根本
    不读 `text/html`，且插入走 `Range#deleteContents()` + `insertNode(createTextNode(...))` —— 没有能解析
    HTML 字符串的入口，所以这条是结构性保证而不只是断言（与 §16.1 第 22 条同一形态）。
20. `contenteditable` 不在渲染管线白名单内：正文 HTML 里出现它即被剔除。
21. 编辑写回后，`newText` 包含 `<script>` 字面量时仍作为源码进入文件，重渲染时经管线净化。
22. 写回全程不得触发 `TextDocument.save()`：断言磁盘文件 mtime 与内容在未保存前提下零变化。
    **已交付（E1）**，且不只靠断言：写回端口集合 `EditServicePorts`（`edit/edit-service.ts`）里没有
    `save` 可用，而测试替身**故意不建模** `TextDocument.save()`（误调即 TypeError）。落盘侧三处
    出口全空：`writtenFiles`、`saveCalls`、`fileStates` 的 size / mtime（`document-edit-wiring.spec.ts`）。
23. 写回通道不带来任何 CSP 变化：`document.edit` 启用前后的 CSP 头逐字相等。
24. **导出前剥离编辑态属性与卡片节点**（1.4.3 新增，E2）：交付物里既不得出现 `data-readora-edit-state` /
    `data-readora-edit` / `data-readora-editable`，也不得出现 `.readora-edit-conflict` 节点与其里的未提交
    输入；同时序列化不得扰动屏上 DOM。**已交付**：`apps/webview/src/content/__tests__/export-document.spec.ts`
    两条（「编辑态的三枚属性与冲突卡片都不进交付物（E2）」「序列化不扰动屏幕上的 DOM」）+ 取帧前挂起的
    两道门见 §14.4 的 1.4.3 注记。
25. **行内格式化不构成第二处 HTML 写入路径**（1.4.4 新增，E3）。三个可断言面：
    ① 工具条**结构上**进不了交付物（不是靠剥离）—— `export-document.spec.ts`「挂 body 的工具条在导出
    序列化的视野之外（E3，结构性而非剥离）」同时断言 `INTERACTIVE_SELECTORS` 里**没有**它；
    ② 格式化只写文本节点 —— `edit-unit.ts` 的 `applyTextSplice` 只造 `createTextNode`，与第 19 条同一形态，
    于是「无元素节点 / 无 HTML 解析入口」由 `edit-layer.spec.ts` 与 `selection-map.spec.ts` 的双向映射用例
    间接钉住（映射不出就返回 `null`，不会去猜一个元素位置）；
    ③ `contenteditable` 与工具条属性永不进渲染管线白名单（第 20 条在 E3 仍成立，本轮未碰净化器）。
    **未放宽项**：CSP、`localResourceRoots`、§9.3 白名单、§14.4 写盘边界均一字未改；e2e 安全 project
    一行夹具未动即全绿（146 条全绿的三分之一），可作反向取证。
26. **基线读取不得成为第二个仓库对象入口**（1.4.7 新增，0.14.0）：基线 URI 必须与修订版 URI 同 `path`、
    只换 `ref`，且只对 `scheme === "git"` 的指针成立。已钉：`snapshot-pointer.spec.ts`（派生与拒绝
    清单）+ `snapshot-document.spec.ts`「git 修订版读取」组（读的是登记的 `HEAD^` blob，未登记的
    ref 报错不黑页）。
27. **旧版 `preview` 不获得渲染能力**（1.4.7 新增）：交付 DOM 里那些行只能是文本 ——
    不产生元素节点、不进正文子树、不进搜索命中。已钉：`change-summary.spec.tsx`（原文直出与
    跳渲染两条）；浏览器侧的落点由 `tests/e2e/change-marks.spec.ts` 量。
28. **预算不够必须降级为「不标」而不是「变慢」或「报错」**（1.4.7 新增）：四个出口全部交回
    `undefined`，载荷里整个省略 `changes` 键（`exactOptionalPropertyTypes` 口径下不得写成 `undefined`）。
    已钉：`revision-diff.spec.ts`（超预算交回 `null`）+ `snapshot-document.spec.ts`（基线缺失 / 非 UTF-8
    时 `snapshot.changes` 键不存在且正文完好）。

> **第 19～21 条的当前状态（1.4.3 按 E2 实测更新，1.4.4 未变）**：
>
> - **19 已交付**（见上）。
> - **20 本轮仍未新增断言**，且刻意不去补：它的断言对象是 `packages/markdown-core` 的净化器白名单，
>   而 E2 的硬约束是该包 342 条单测**零变化**（本轮不碰它）。现有依据是结构性的：净化器走
>   `ALLOWED_ATTR` 并集白名单 + `ALLOW_DATA_ATTR: true`，`contenteditable` 不是 `data-*` 也不在并集里。
>   E2 侧的反向取证是「把手属性只能由接管层写上去」：`markdown-content-edit.spec.tsx` 断言没给 `editPort`
>   就完全不接管正文、`edit-layer.spec.ts` 断言关开关后属性摘净。**该条仍是对后续轮次的硬要求**。
> - **21 本轮未覆盖**：需要「写回 → 宿主推新快照 → 重渲染」全链路上投一个 `<script>` 字面量。E2 的九条
>   e2e 用例未包含它（夹具已具备页内模型与真管线，补一条的成本很低），登记于 AUD-001 §13.11 未闭合项。
>   「本轮没测」不等于「已验证」。

## 17. 架构决策记录

| 编号 | 决策 | 原因 |
|---|---|---|
| ADR-008-01 | 本地资源由 Extension Host 管理 | 隔离文件系统能力 |
| ADR-008-02 | 使用 asWebviewUri 转换资源 | 符合 VS Code Webview 安全模型 |
| ADR-008-03 | 默认限制外部图片 | 降低隐私与安全风险 |
| ADR-008-04 | HTML 使用 Sanitizer | 防止内容注入 |
| ADR-008-05 | SVG 单独实施安全处理 | SVG 具有额外活动内容风险 |
| ADR-008-06 | 使用严格 CSP | 限制脚本和资源来源 |
| ADR-008-07 | 使用有界缓存 | 控制资源内存占用 |
| ADR-008-08 | 不开放任意本地文件访问 | 遵循最小权限原则 |
| ADR-008-09 | 导出正文由 Webview 序列化、写盘由保存对话框授权 | 渲染只在 View 发生，Host 重跑会造出两套口径；对话框是唯一的写盘授权边界 |
| ADR-008-10 | 编辑写回只改 `TextDocument` 不写盘 | 保住 ADR-008-09 的「唯一落盘路径」不变量；落盘归宿主 `Ctrl+S`，扩展不新增写文件能力 |
| ADR-008-11 | 编辑单元仅接受纯文本粘贴 | 允许 `text/html` 参入等于开一条不过 DOMPurify 的第二注入面；代价是丢格式，可接受 |
| ADR-008-12 | 修订版对比在 Host 算、基线读取只换 `ref` | 两版真字节才能算出可信的行号，View 拿不到仓库；把基线入口锁成「同一篇文件的另一版本」，而不是「一个能读任意 ref 的口子」，新增能力就不带新增授权 |

## 18. 本篇范围边界

| 内容 | 归属文档 |
|---|---|
| Markdown 解析和 AST | ARC-002 |
| Mermaid / Pele 图表渲染 | ARC-003 |
| Webview 安全通信协议 | ARC-004 |
| React 资源展示组件 | ARC-005 |
| 主题和样式 Token | ARC-006 |
| Outline 与文档导航 | ARC-007 |
| 本地资源、安全策略和缓存 | ARC-008 |
| 就地编辑的架构与写回语义 | ARC-009（本节只管其安全边界） |

## 19. 验收标准

ARC-008 完成验收需要满足：

- [x] 本地资源解析规则明确。
- [x] 相对路径解析机制明确。
- [x] 工作区资源访问边界明确。
- [x] Webview URI 转换机制明确。
- [x] 外部资源访问策略明确。
- [x] HTML 和 SVG 安全处理明确。
- [x] CSP 策略明确。
- [x] 资源缓存和失效机制明确。
- [x] 资源生命周期明确。
- [x] 安全威胁模型明确。
- [x] 安全测试用例明确。
- [ ] 就地编辑写回的安全边界明确（1.4.0 新增；文档级已定 §14.5 / §9.3.1 / §9.4，实现侧用例待 E1–E2 交付）。**1.4.2 更新**：E1 已交付 Host 侧四道约束的用例（§16.1 第 16–18、22 条），而第 19–21 条的断言对象（粘贴拦截、`contenteditable`）要等 E2 / E3 的编辑单元 —— 本项仍不勾。**1.4.3 更新**：第 19 条（粘贴拦截）与第 24 条（导出剔编辑态）已随 E2 交付，第 20–21 条仍未覆（§16.1 尾注逐条交代）—— 本项仍不勾。

回填说明（1.1.0）：以上为文档级验收项，本篇 §5～§16 已逐项明确；实现侧符合性见 AUD-001 §7（ARC-008 ✓：净化、授权根、`localImageUri` 能力位、路径与符号链接逃逸均有专项 spec）、§4.3 F06 / F11 落点与 §9（CSP / Sanitizer / SVG / URL Scheme / 路径边界 / Host 校验七项均有用例）。

## 20. 修订记录

### 20.1 版本历史

| 版本 | 日期 | 说明 |
|---|---|---|
| 1.0.0 | 基线 | 初版，Draft |
| 1.1.0 | 本次修订 | 依据 AUD-001 审计结论对齐实现注记与消息命名，状态转 Final |
| 1.2.0 | 选型变更同步 | §11.2 新增 Tailwind 构建期编译的 CSP 兼容性注记，明确禁止原型 CDN 运行时方案（IMP-001 §21）；安全边界与防护要求不变 |
| 1.3.0 | M11 导出链路 | 新增 §14.4「导出与写盘」与威胁清单第 10 项 Webview-triggered File Write；ADR-008-09 登记导出形态决策；§16.1 补三条导出用例。净化、资源策略与面板 CSP 基线未变 |
| 1.4.0 | F12 就地编辑安全面 | 新增 §14.5「就地编辑与写回」（六道硬约束）；§9.3.1 登记 `data-readora-source-range` 的放行边界；§9.4 明确编辑态不构成第二条 HTML 写入路径；威胁清单补三项；ADR-008-10 / 11；§16.1 补第 16～23 项。**CSP、资源策略、净化白名单基线未放宽** |
| 1.4.1 | E0 落地后修正 §9.3.1 口径 | 「该属性必须进白名单」不成立（`ALLOW_DATA_ATTR` 已对 `data-*` 早退放行且不校值）；改为登记后置值形状剥离遍历 + `source-range-stripped` 诊断；补上「文档侧无注入路径、该校验是防生成侧编程错误」与倒挂区间两条实测事实。**未新增任何白名单项，未放宽任何判定** |
| 1.4.2 | E1 写回链路落地 | §14.5 约束 3 的乐观锁基准由「当前模型 `version`」改为「快照空间的当前版本」（两种叫法的安全含义相同，但照原措辞实现会误杀首笔写回）；§16.1 第 16–18、22 条登记断言所在文件，并明记第 19–21 条属 E2 / E3、本轮**未覆盖**。**CSP、`localResourceRoots`、净化白名单、§14.4 导出写盘边界均一字未改**；写回仍不落盘 |
| 1.4.3 | E2 段落级就地编辑落地 | §14.4 新增一条注记：导出取帧前先挂起编辑（挂起多一步「还静态产物」）+ 克隆件上剔编辑态属性与冲突卡片；§16.1 第 19 条回填断言（粘贴拦截，结构性保证）并新增第 24 条；尾注逐条交代 19–21 的当前状态（20 / 21 仍未闭合）。**CSP、`localResourceRoots`、净化白名单、§6 资源策略、§14.4 写盘边界均一字未改**；新增编辑属性全在 `data-readora-edit*` 命名空间内，不开放任何新属性或 scheme |
| 1.4.4 | E3 行内格式化落地 | §14.5 新增 1.4.4 注记：六道约束一条未改（格式化不抬高任何上界，`newText` 只是多出几个字面标记），并明记「编辑态仍不构成第二处 HTML 写入点」与工具条挂 body 带来的**结构性**不入库；§16.1 新增第 25 条并回填断言文件（`export-document.spec.ts` 那条同时钉住「`INTERACTIVE_SELECTORS` 里没它」）。**CSP、`localResourceRoots`、§9.3 白名单、§9.4 渲染约束、§14.4 写盘边界均一字未改**；未新增任何剥离规则与搜索排除项 |
| 1.4.5 | 虚拟文档的资源基准 | §5.1 新增 1.4.5 注记：宿主虚拟文档（`chat-editing-snapshot-text-model:` 等）的相对引用基准与授权根取**源指针所指文件所在目录**，与 ARC-004 §5.4 的读取三分支同时落地。**CSP、`localResourceRoots` 白名单、§6 边界判据、§9.3 白名单、§14.4 写盘边界、§14.5 六道约束均一字未改**；无新增授权 scheme，也无新增威胁清单项 |
| 1.4.6 | `git:` 修订版共用资源基准 | §5.1 新增 1.4.6 注记：`localDocumentUri` 多认一条 `git:` 修订版指针（按查询串 `path` 落目录），三处落点同一入口不变；接管判据是 URI 自身 `scheme === "git"` 而非查询串自述，比 1.4.5 更紧。**未新增任何 scheme / 根目录类型 / 威胁清单项**，§6 边界、§6.3 符号链接检查、§14.4 写盘边界、§14.5 六道约束均一字未改；新登记一条偏差：修订版正文的相对引用按当前工作树解析 |
| 1.4.7 | 修订版差异载荷的安全边界（随 0.14.0） | 新增 §14.6（基线读取的四条不扩权约束 + 四个降级出口 + 旧版 `preview` 不进渲染器 + 五个载荷上限与 Schema 同源）；威胁清单补三项（Revision Baseline Read / History Content Injection / Diff Exhaustion）；ADR-008-12；§16.1 补第 26～28 条。**CSP、`localResourceRoots`、§6 边界、§6.3 符号链接检查、§9.3 白名单、§14.4 写盘边界、§14.5 六道约束均一字未改**；无新增 scheme / 命令 / 消息 / 权限 |

### 20.2 1.1.0 修订内容

1. §6.3：新增实现注记——三重防御（渲染期惰性标记 + Host 策略判定 + Webview 水合复判）与符号链接逃逸专项 spec（AUD-001 §7、§4.3 F06）。
2. §7.2：资源请求消息名由 `asset.resolve` 对齐为 ARC-004 §8.3 权威消息表的 `resource.resolve`。
3. §19：文档级验收 11 项回填，附实现侧证据引用。
4. 元数据与文末状态同步为 1.1.0 / Final；文末「架构文档系列全部完成」表述更新为修订完成口径。

### 20.3 1.2.0 修订内容

1. §11.2：新增样式工具链兼容性注记——构建期 Tailwind 产物为静态本地 CSS，与 CSP 基线兼容；原型 `cdn.tailwindcss.com` 运行时方案明确禁止。
2. 依据：IMP-001 §21 选型变更登记、ARC-005 §11.3 utility 层架构；本篇资源策略、净化与威胁模型均不变。

### 20.4 1.3.0 修订内容

1. §14.1 威胁清单新增 Webview-triggered File Write；§14.4 逐条给出该威胁的四道防线：
   写盘只能由 `showSaveDialog` 授权、正文源是已净化 DOM 所以不二次净化但也不新增文本、
   内联读取复用 `ResourceService` 同一套策略与 `maxImageSizeMb`、导出件自带一套比面板更严的
   CSP（产物永不带 `<script>`）。
2. §16.1 安全测试用例补第 13～15 项（`tests/security/export.spec.ts`）；ADR-008-09 登记
   「View 序列化 + 对话框授权」这一形态决策。
3. 未变更项：§5～§13 的净化、路径边界、资源策略、面板 CSP 基线均一字未改；导出层不引入
   新的白名单项，也不放宽任何现有判定。

### 20.5 1.4.0 修订内容

1. 新增 §14.5：就地编辑写回的六道硬约束（URI 全等、行范围边界、乐观锁、长度上限、
   **不隐式写盘**、不新增 CSP 与 `localResourceRoots`）。
2. §14.4 加注记：`document.edit` 只改模型、属于该节原本的「内存里改」范畴，
   **不推翻「导出是唯一落盘路径」这条不变量**。这句话如果不加限定，下一个读者会以为
   新增写回通道已使其失效，从而放弃这条护栏。
3. §9.3.1 登记 `data-readora-source-range` 的放行边界，并明确写下**不得顺手放行
   `contenteditable`** —— 它由接管层运行时设置，永不进渲染管线白名单。
4. §9.4 明确编辑态不引入第二条 HTML 写入路径，写回的 `newText` 照旧重跑全管线。
5. §14.1 威胁清单补 Edit Path Hijack / Edit Range Abuse / Rich-text Paste Injection；
   §16.1 补第 16～23 项用例。
6. **未放宽项**（本轮回应的核心结论）：§6 资源策略、§11 CSP、§9.3 除一个元数据属性外的
   白名单、§14.4 导出写盘边界均一字未改。不得以「编辑需要」为理由放行 `html: true`。
7. 文档系列边界更新：新增 ARC-009（编辑模式架构设计），本篇只持有其安全边界。

### 20.6 1.4.1 修订内容

E0（IMP-002 STORY-13-01）实现时按实测修正 §9.3.1 三处口径，安全基线一字未放宽：

1. 「该属性必须进白名单」→ 不需要。`ALLOW_DATA_ATTR: true` 已对 `data-*` 的属性名早退放行，
   且不查值（DOMPurify `_isValidAttribute`）。原句会让实现者去加一行无效白名单而漏掉真正需要的值校验。
2. 「施加值形状校验」→ 明确为实现形态：清洗**后**的遍历剥属性（含区间倒挂 `15:12`）+ 诊断码
   `readora.render.source-range-stripped`。DOMPurify 不会代做这件事。
3. 「适用元素仅块级」→ 实测不是按元素表做的：只有管线顶层组装会写该属性，校验则覆盖全部带属性的元素。
   这比锁一份块级表更严，所以文档改成描述实现形态，而不是要去实现里补一份块级元素表。
4. 新增一行「文档侧注入面：不存在」并写明依据（`html: false` + `htmlBlockRenderer` 转义），以免误读为
   值校验是在堵用户输入；真正的威胁模型是 E1 写回路径（§14.5 六道硬约束），那里至今未实现。
   **该句已于 1.4.2 失效**：E1（STORY-13-02）已实现写回链路，六道约束里可由 Host 单独证明的四道
   （1 / 2 / 3 / 5）已入断言（§16.1）；保留原文是为了不追溯抹掉当时的状态。

### 20.7 1.4.2 修订内容

E1（IMP-002 STORY-13-02）实现写回链路后按实测回写，安全基线一字未放宽：

1. §14.5 约束 3 改词。约束本身（乐观锁 + 绝不后写覆盖）不变，变的是「当前版本」到底
   指哪个版本空间：实现上取的是与投递给 View 同源的那个数字（`snapshotVersionOf`）。
   理由与取证见 ARC-009 §16.4。
2. §16.1 第 16–18、22 条逐条登记断言文件与复现方式；第 22 条额外写明它现在是**结构性**保证
   （端口无 `save`、替身不建模 `save()`），而不只是一条跑得到的断言。
3. 新增一条尾注：第 19–21 条本轮未覆盖。它们是 Host 侧看不见的编辑单元行为，不得因为
   「E1 已交付写回」就被当成已过验收。
4. 未变更项：§6 资源策略、§11 CSP、§9.3 白名单、§9.4 渲染约束、§14.4 导出写盘边界均一字未动；
   `visual:check` 10 档全等、安全 e2e 全套未改一行夹具即通过，可作「未放宽」的反向取证。

### 20.8 1.4.3 修订内容

E2（IMP-002 STORY-13-03 前半：段落级就地编辑）实现后按实测回写，安全基线一字未放宽（§6 资源策略、
§9.3 白名单、§9.4 渲染约束、§11 CSP、§14.4 写盘边界均未改；三 project e2e 里的安全 project 一行夹具未动
即全绿，可作反向取证）：

1. §14.4 新增一条 1.4.3 注记：就地编辑不改「导出唯一写盘授权边界」这句话，但改变了「屏上已存有的节点」
   的构成 —— 多了 `contenteditable` 单元与未提交输入，于是补了两道门（取帧前挂起 + 克隆件剔残留）。
2. §16.1 第 19 条回填断言文件，并写明它是**结构性**保证（整条粘贴路径不读 `text/html`，插入只造文本节点）。
3. §16.1 新增第 24 条（导出前剥离编辑态属性与卡片节点）。
4. 尾注从「19～21 本轮未覆盖」改写为逐条交代：19 已交付；20 本轮不补断言的理由（该包单测须零变化）与
   现有的结构性依据；21 仍未覆盖且登记为未闭合项 —— 不因「E2 已交付编辑 UI」就被当成已过验收。
5. §20.1 版本历史与本行同源；`ARC-009` 当前版本 1.3.0。

### 20.9 1.4.4 修订内容

E3（IMP-002 STORY-13-03 后半：行内格式化）实现后按实测回写，安全基线一字未放宽：

1. §14.5 新增 1.4.4 注记：写回契约的**字段形状不变**（格式化只往 `newText` 里加字面标记），所以六道
   硬约束一条未改；真正需要说清的是「格式化不算第二处 HTML 写入点」—— DOM 写操作只走
   `applyTextSplice`（`Range` + `createTextNode`），无 HTML 解析入口。
2. §16.1 新增第 25 条并回填断言文件。本条的取证重点在于它能钉住两处「**不需要改**」：导出剥离名单
   `INTERACTIVE_SELECTORS` 与搜索排除集 `ATTACHED_EXCLUDED_SELECTOR` 均**未新增一项**，因为工具条挂在
   `ownerDocument.body` 上、结构上不在正文子树内（E2 的冲突卡片挂在正文里，必须显式剔 —— 两个形态
   的差别就是这两条名单要不要动）。已补一条单测把这句话钉住而不是只写在文档里。
3. 尾注（第 19～21 条状态）**本轮未变**：第 21 条（写回的 `newText` 含 `<script>` 字面量时重渲染仍经净化）
   到 E3 仍未覆盖，继续登记为未闭合项（AUD-001 §13.12）。不因「E3 已能造出更复杂的 `newText`」
   就被当成已过验收。
4. 未变更项：§6 资源策略、§9.3 白名单、§9.4 渲染约束、§11 CSP、§14.4 写盘边界均一字未动；反向取证：
   安全 project 一行夹具未动即全绿（e2e 146 条含安全 project）、`visual:check` 十档全等、
   `packages/markdown-core` 342 条单测零变化。

### 20.10 1.4.5 修订内容

与 ARC-004 1.6.1（0.13.3 补丁）同源，本篇只补资源基准一句，安全基线一字未放宽：

1. §5.1 加 1.4.5 注记：「当前 Markdown 文档所在目录」在文档 URI 非 `file:` 时按**源指针**取基准，
   与 §6 授权根、ARC-004 §10 面板 `localResourceRoots` 三处共用同一个 `localDocumentUri` 换算 ——
   这三处原本都以 `scheme === "file"` 为闸门，不对齐就会出现「正文读得到、图片全断」。
2. 本篇**未新增任何授权项**：没有新 scheme、没有新根目录类型、没有放宽 §6 边界或 §6.3 符号链接检查；
   源指针解出的仍是同一个磁盘路径，§14.5 约束 1 继续把虚拟文档的写回拒在 `TARGET_INVALID`。
3. 反向取证：安全 project（`tests/security/`）夹具一行未动即全绿，`csp.spec.ts` / `path-traversal.spec.ts` /
   `custom-css.spec.ts` 的判据不受影响；新增护栏只在 Host 侧（`snapshot-pointer.spec.ts` /
   `snapshot-document.spec.ts`），含「用 `file:` 源 URI 冒充会被会话拒」这一条负路径。

### 20.11 1.4.6 修订内容

与 ARC-004 1.6.2（0.13.4 补丁）同源，本篇只补一句「同一个入口多认一家协议」，安全基线一字未放宽：

1. §5.1 加 1.4.6 注记：`git:` 修订版的相对引用与授权根同样过 `localDocumentUri`，落到查询串 `path`
   那篇检出文件的目录。三处落点（§5.1 / §6 / ARC-004 §10）本轮**代码零改动**，因为它们本来就只
   认 `localDocumentUri` 的输出是不是 `file:`。
2. 接管判据的强度与 1.4.5 不同且更紧：源指针那一级靠查询串里的 `scheme` **自述**，而自述对其他协议
   一律不信；修订版这一级靠 URI **自身的 scheme 就是 `git`**，其余虚拟协议塞 `{path, ref}` 同名键
   不成立（已钉负路径用例）。这是「宁可少接管，不可多放行」口径下新加的唯一一道闸门。
3. 本篇**未新增授权项**：没有新 scheme 进入 §6 可读面、没有新根目录类型、§6.3 符号链接检查与
   §14.4 写盘边界一字未动；§14.5 约束 1 继续把 `git:` 页面的写回拒在 `TARGET_INVALID`（身份未换）。
4. 新登记一条已接受的能力偏差：历史版本的正文按**当前工作树**解析相对资源，因为宿主只把路径与
   ref 带在 URI 里、不把仓库对象树交给资源解析器。要真正的「那一版的资产」得改走 git 对象读取，
   本轮未做也不属于安全缺口。

### 20.12 1.4.7 修订内容

与 ARC-004 1.7.0（0.14.0 改动标记）同源，本篇只回答「为一个已授权文档多读一版字节、
并把旧版文本交给 View」这两件事的安全边界：

1. 新增 §14.6。它不是一条新策略而是一个汇拢点：本轮没有新 scheme、没有新根、没有子进程，
   所以能说的只有「为什么这一条不算扩权」与「旧版内容拿不到正文权力」。其中最具约束力的一句是
   **基线 URI 必须由同一串修订版指针派生、只换 `ref`** —— 一旦允许 `path` 跟着换，这一个旁支功能
   就变成「读仓库里任意文件的任意版本」的入口。
2. 威胁清单新增三项，每项都有可断言的缓解（而不只是一句口号）：§16.1 第 26～28 条各自钉在已交付
   的用例里，第 28 条特别钉住「降级等于载荷里整个省略 `changes` 键」—— 写了 `changes: undefined`
   在 strict 校下就会让整页白屏，那比不标坏得多。
3. 同时更正一处旧口径（登记在 ARC-004 §5.4）：宿主给的 `ref` 空串是**暂存区（index）那一版**
   （`git show :path`），不是工作树。它不改变本篇任何判据（接管仍看 URI 自身 scheme、资源基准仍落
   `path` 目录），但它是 0.14.0 基线取 `HEAD` 而非 `HEAD^` 的唯一依据 —— 拿错了基线，画出的 +/-
   就与标签页上写的版本无关。
4. **未变更项**：§5.1 的 1.4.6 注记一字未改（本轮不影响资源基准），`localResourceRoots`、§11 CSP、
   §9.3 白名单、§14.4 与 §14.5 均未动；`tests/security/**` 一行夹具未改即全绿，可作反向取证。

---

**文档结束**

版本：1.4.7  
状态：Final  
架构文档系列：ARC-001 至 ARC-009（ARC-009 为 1.4.0 / Draft，余为 Final）。