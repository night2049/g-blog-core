# Remote Image Routing：开发、验证、发布方案

## 1. 目标

远程图片只在确认属于 GitHub private Issue 附件时下载；其余远程图片保留原 `img[src]`。

最终规则：

1. GitHub private signed 附件：下载、本地化、按现有逻辑转码和改写。
2. GitHub public 附件：不下载，保留原 URL。
3. 第三方远程图片：不下载，保留原 URL。
4. 本地相对图片：保持现有本地化逻辑。
5. private Issue 的所有附件信息从一次 Issue REST 响应中的 `body_html` 获取；删除逐图片 Markdown API 请求。

不包含：Issue 作者信任、发布权限、第三方跟踪、防盗链、单仓部署改造。

## 2. 已确认环境

| 用途 | 仓库 | 可见性 |
|---|---|---|
| Pages 输出、public 附件来源 | `night2049/gblog-demo-pages-20260810-003131-d6cc29` | PUBLIC |
| 内容、private 附件来源、构建触发 | `night2049/gblog-demo-content-20260810-003131-d6cc29` | PRIVATE |

Pages 地址：

```text
https://night2049.github.io/gblog-demo-pages-20260810-003131-d6cc29/
```

内容仓现有 `build.yml` 使用 `night2049/g-blog-core@v1`，由 Issue 事件触发，输出到 Pages 仓 `main`。

测试期间允许的远端操作：

- 创建、编辑、加标签、关闭测试 Issue。
- 由内容仓现有 workflow 自动提交 Pages 产物。

禁止：

- 手工推送两个测试仓。
- 修改 workflow、分支、设置、Secrets、Pages 配置、标签定义。
- 将候选 Core SHA写入测试仓。

## 3. 路由定义

### 3.1 Canonical GitHub 附件

```text
https://github.com/user-attachments/assets/<uuid>
```

public、private Issue 原始正文都可能使用该形态。不能仅靠原始 host 判断可见性。

### 3.2 Private signed 附件

```text
https://private-user-images.githubusercontent.com/<owner-id>/<asset-id>-<uuid>.<ext>?jwt=<token>
```

只接受现有 `GitHubAttachmentResolutionRule` 验证通过的 HTTPS host、path、query。

### 3.3 决策

```ts
async function resolveRemoteImage(
  originalUrl: string,
  source: ImageSource,
): Promise<{ kind: "passthrough" } | { kind: "download"; url: string }>;
```

决策顺序：

1. 原 URL 精确命中 verified private signed rule：`download(originalUrl)`。
2. 原 URL 是 canonical attachment，且当前 Issue 的 attachment map 含同一 UUID：对原 canonical URL发一次匿名 `HEAD`、不跟随 redirect。
   - 首跳 `2xx/3xx`：public，`passthrough`。
   - 首跳 `404`：确认 private，`download(mappedSignedUrl)`。
   - 其它状态、timeout或网络失败：无法确认 private，`passthrough`。
3. 其余 URL：`passthrough`，不发请求。

真实验收确认：private Issue 的 `body_html`会把正文中引用的 public attachment也包装成 signed URL；因此不能仅凭 attachment map命中判定 private。实测同次验收中 public canonical匿名 `HEAD`首跳为 `302`，private canonical为 `404`。

不要实现 public GitHub host 列表。默认 `passthrough` 自动覆盖 public GitHub 和第三方域名，避免未来 GitHub CDN 域名变化带来维护。

host 必须通过 `new URL(src).hostname` 精确比较。禁止 `includes("github")`、宽泛 `endsWith("githubusercontent.com")`。

## 4. 一次性获取 private Issue 附件

GitHub Issues REST 使用：

```http
Accept: application/vnd.github.full+json
```

响应同时取得：

```json
{
  "body": "raw markdown",
  "body_html": "rendered html"
}
```

官方依据：<https://docs.github.com/en/rest/issues/issues>。

### 4.1 仓库可见性

扩展 `readEventPayload`，读取事件文件中的 `repository.private`：

```ts
type EventPayloadResult =
  | {
      ok: true;
      hasIssuePayload: boolean;
      repositoryPrivate: boolean | null;
    }
  | { ok: false; reason: string };
```

GitHub 正常事件必须提供该字段。字段缺失时按 private 兼容路径处理，避免旧 private 用户退化为直链。

### 4.2 Full build

private 仓：`listIssues` 请求 `full+json`，分页响应直接带每个 Issue 的 `body_html`。不新增逐 Issue 请求。

public 仓：保持当前 media type，不请求 `body_html`。

### 4.3 Incremental build

public 仓：继续使用事件 payload，不新增 API 请求。

private 仓：仅当事件 Issue 当前需要发布或更新正文时，调用现有 `getIssueByNumber` 一次并请求 `full+json`。删除、关闭、取消发布不获取 `body_html`。

### 4.4 数据模型

```ts
export interface RawIssue {
  // existing fields
  body_html?: string | null;
}

export type ImageSource =
  | {
      kind: "github-issue";
      repo: string;
      issueNumber: number;
      bodyHtml?: string | null;
    }
  | { kind: "local-markdown" };
```

`body_html`只用于附件解析。正文仍走：

```text
body -> local Markdown renderer -> sanitizer -> image routing
```

禁止把 `body_html`直接写进页面。

### 4.5 Private attachment map

用现有 `parse5` 解析 `body_html`，只读取 `img[src]`：

```ts
Map<canonicalUuid, verifiedSignedUrl>
```

映射条件：

- signed URL 为 HTTPS。
- host、path、`jwt` 命中现有 rule。
- signed path 中 UUID能匹配 canonical URL UUID。
- 重复 UUID只保留第一个验证通过的 URL。
- 映射只存内存，不写日志、缓存、站点文件。

同一 Issue 只解析一次 `body_html`。删除以下逐图路径：

- `resolveViaGitHubMarkdownApi`。
- 每图 `POST https://api.github.com/markdown`。
- 旧 `resolvedAttachmentCache<string, string | null>`。

## 5. 现有代码修改

### 5.1 `src/domain/types.ts`

- `RawIssue`增加可选 `body_html`。
- `ImageSource.github-issue`增加可选 `bodyHtml`。
- 为远程图片增加明确决策类型；不要用下载失败 `null`表示 passthrough。

### 5.2 `src/infra/eventPayload.ts`

- `mapIssue`映射可选 `body_html`。
- Issue event 没有该字段时返回 `null`或缺省，不报错。

### 5.3 `src/infra/githubApi.ts`

- 创建 API 时接收 `includeBodyHtml: boolean`。
- `includeBodyHtml=true`时使用 `application/vnd.github.full+json`。
- `mapIssue`复用现有映射函数。
- public 请求保持当前 Accept，避免无用响应体。

### 5.4 `scripts/build.ts`

- 从事件读取 `repositoryPrivate`。
- full/private：创建带 `includeBodyHtml=true`的 GitHub API。
- incremental/private：注入 GitHub API，允许 `runIncremental`按需获取当前 Issue一次。
- private GitHub API使用 `CONTENT_PAT || GITHUB_TOKEN`；public API仍使用 `GITHUB_TOKEN`。
- public：不创建仅供附件解析使用的额外 API调用。

### 5.5 `src/app/runIncremental.ts`

- 先读取事件 Issue。
- private 且当前 Issue 需要渲染时，用 `getIssueByNumber`获取一次 `body_html`；事件正文、标签和状态仍以 webhook payload为准。
- 删除、关闭、未发布 Issue继续使用事件数据。

### 5.6 `src/app/incrementalCore.ts`

构造 `ImageSource`时传入 `issue.body_html`：

```ts
{
  kind: "github-issue",
  repo: deps.repo,
  issueNumber: issue.number,
  bodyHtml: issue.body_html,
}
```

### 5.7 `src/infra/githubAttachmentRules.ts`

- 复用现有 canonical/signed 正则和验证证据。
- 增加纯函数：从 `body_html`构造 private attachment map。
- 不增加 public host registry。

### 5.8 `src/infra/imageDownloader.ts`

- 删除 Markdown API解析。
- 根据原 URL、`ImageSource.bodyHtml`、现有 rules返回 `download`或 `passthrough`。
- 只有 attachment map命中的歧义 canonical允许一次匿名 `HEAD`分类；只有 `download`决策允许图片 `GET`。
- 下载 mapped signed URL时，缓存名仍以原 canonical URL为输入，不能使用含 JWT 的 signed URL。
- Token 只发送到 `api.github.com`；图片请求和 redirect 永不携带 Token。

### 5.9 `src/domain/imageService.ts`

`processImages`处理结果：

- `passthrough`：不下载、不改写、不加入 assets、不输出“下载失败”。
- private 下载成功：保持现有落盘、改写、dimensions、assets逻辑。
- private 下载失败：保留原 canonical URL；记录不含完整 URL/JWT的错误。
- 独立页关闭、删除、取消发布、转文章或本地源删除时，同时清理其 `<nodeId>/`图片目录。

`enhanceImages`、本地图片处理顺序保持不变。

## 6. Private 下载边界修正

只影响确认后的 private signed 下载，不改变产品行为。

### 6.1 请求限制

- 协议：仅 HTTPS。
- 单请求 timeout：20秒，使用 `AbortSignal.timeout(20_000)`。
- canonical可见性探测：匿名 `HEAD`、`redirect: "manual"`；同一 URL进程内只探测一次。
- redirect：保留现有最多5次；每跳重新验证 exact allowed host和HTTPS。
- Authorization：任何图片请求、redirect请求都不得携带。

### 6.2 响应限制

- 最大图片体积：10 MiB。
- `Content-Length`超过限制时立即失败。
- 使用 stream累计读取；实际字节超过限制时 abort。
- 禁止无界 `arrayBuffer()`。
- 根据字节特征验证 PNG、JPEG、GIF、WebP、BMP；SVG至少验证为 SVG文本而非 HTML错误页。
- `Content-Type`与字节类型冲突时，以验证失败处理。

### 6.3 缓存

private 图片缓存 key使用：

```text
original canonical URL + remote-processing-version + webp.enabled + webp.quality
```

不得把 signed URL或 JWT放进 key输入、文件名、日志。

缓存命中 dimensions缺失保持现状；本次不增加 sidecar、不扩展 `FileStore.readBytes`。该问题只影响 full rebuild 后 private缓存图的 CLS，不阻塞本次路由交付。

### 6.4 并发

保持现有串行下载。public、第三方图片 `GET`数量为零；private Issue 中 attachment map命中的 canonical可能增加一次匿名 `HEAD`。没有测量数据前不增加并发池或配置。

## 7. 自动化测试

### 7.1 `test/infra/eventPayload.test.ts`

- `body_html`存在时映射。
- 缺失时兼容。
- `repository.private`读取 public/private/missing。

### 7.2 `test/infra/githubApi.test.ts`

- private API使用 `full+json`并返回 `body_html`。
- public API保持当前 Accept。
- full list分页不产生逐 Issue请求。

### 7.3 `test/infra/imageDownloader.test.ts`

- 一个 `body_html`含多张 private附件时一次解析全部。
- 不再调用 `/markdown`。
- attachment map未命中的 public canonical返回 passthrough，fetch调用0次。
- private `body_html`包装出的 public canonical只调用一次匿名 `HEAD`，不请求 signed URL。
- `user-images.githubusercontent.com`返回 passthrough，fetch调用0次。
- 第三方 URL返回 passthrough，fetch调用0次。
- verified private signed URL下载成功。
- 相似恶意 host不下载。
- signed下载与日志不泄漏 Authorization、JWT、完整 signed URL。
- timeout、redirect越界、10 MiB超限、MIME/字节冲突失败。

### 7.4 `test/imageService.test.ts`

- public GitHub URL原样保留，assets为空。
- 第三方 URL原样保留，assets为空。
- private canonical映射并改写为本地路径。
- private下载失败保留 canonical，不保存 signed URL。
- 独立页各增量移除路径同步删除其图片目录。
- 本地相对图片现有测试全部保持通过。

### 7.5 `test/runFull.test.ts`、`test/runIncremental.test.ts`

- public full/incremental不获取 `body_html`。
- private full通过 list response一次取得 `body_html`。
- private incremental发布/更新只调用一次 `getIssueByNumber`。
- private incremental关闭/删除/取消发布不调用 `getIssueByNumber`。
- full构建孤儿回收删除旧 public/第三方下载文件，保留仍引用的 private本地文件。

### 7.6 本地门禁

```bash
bun test
bun run typecheck
bun run build:fixture
```

三项必须全部成功。CI `test`、`action-contract`必须成功。

## 8. 两仓真实验收

### 8.1 测试素材

第三方图片使用已验证可直接访问的：

```text
https://www.w3.org/Icons/w3c_home.png
```

GitHub CLI `gh issue create`没有二进制附件参数。GitHub附件必须执行：

```bash
gh issue create --web --repo OWNER/REPO
```

在打开的 Issue页面拖入本地图片。

### 8.2 创建 public 附件来源 Issue

仓库：

```text
night2049/gblog-demo-pages-20260810-003131-d6cc29
```

创建无标签测试 Issue，标题：

```text
[core-v1.0.0-acceptance] public attachment source
```

拖入一张图片。保存其 canonical URL：

```text
https://github.com/user-attachments/assets/<public-uuid>
```

不要修改 Pages 仓任何文件。

### 8.3 创建 private 综合测试 Issue

仓库：

```text
night2049/gblog-demo-content-20260810-003131-d6cc29
```

标题：

```text
[core-v1.0.0-acceptance] private public third-party routing
```

正文：

```markdown
# Image routing acceptance

## Private GitHub attachment

<!-- 在此拖入一张图片，保留 GitHub生成的 canonical URL -->

## Public GitHub attachment

![public](<PUBLIC_ATTACHMENT_URL_FROM_PAGES_ISSUE>)

## Third-party image

![third-party](https://www.w3.org/Icons/w3c_home.png)
```

候选测试阶段不要添加 `published`标签，避免稳定版 workflow提前发布。

### 8.4 候选提交测试

不修改远端 workflow。使用候选 Core工作树、本地内容仓 checkout、本地 Pages 仓 checkout和两个真实 Issue数据执行构建。

本地事件 payload要求：

- `issue`使用 private综合测试 Issue当前 API数据。
- 本地副本中追加 `{ "name": "published" }`标签。
- `action`设为 `labeled`。
- `repository.private`设为 `true`。
- 本地 Pages checkout 的 `data/gblog-build.json.coreVersion`设为候选 `package.json.version`，确保走 incremental。

环境：

```text
SITE_DIR=site
CONTENT_REPO=night2049/gblog-demo-content-20260810-003131-d6cc29
GITHUB_EVENT_PATH=<local-event-json>
GITHUB_TOKEN=<gh auth token>
CONTENT_PAT=<gh auth token>
```

执行候选 `scripts/build.ts`。禁止 push本地 Pages结果。

本地结果必须满足：

- private图片生成一个本地 hash资源，HTML引用本地相对路径。
- public canonical URL原样存在。
- W3C URL原样存在。
- HTML、日志、文件名不含 `private-user-images`、`jwt=`、Token。
- public、第三方图片没有对应新文件。
- 构建日志无 `/markdown`调用；单元测试确认 fetch调用次数。

## 9. 发布

最终交付版本按要求统一为 `v1.0.0`。

发布前：

1. `package.json.version`改为 `1.0.0`。
2. 更新所有测试中硬编码的 Core version。
3. 本地门禁成功。
4. GitHub CI成功。
5. 候选提交两仓真实数据本地验收成功。
6. 确认 immutable releases已启用。

发布顺序：

1. 以已验收 commit创建 immutable `v1.0.0` Release。
2. 验证 `v1.0.0`指向该 commit。
3. 将移动兼容 tag `v1`指向同一 commit。
4. 验证 `v1`与 `v1.0.0` SHA完全相同。
5. 发布后 smoke test和 CDP验收全部通过，再移除 `v1.0.1`、`v1.0.2` Release及 tags。
6. 验证最终仅保留固定版本 `v1.0.0`和浮动 tag `v1`。

不得复用、移动、覆盖 `v1.0.0`。

## 10. 发布后真实 smoke test

给 private综合测试 Issue添加现有 `published`标签：

```bash
gh issue edit <PRIVATE_ISSUE_NUMBER> \
  --repo night2049/gblog-demo-content-20260810-003131-d6cc29 \
  --add-label published
```

该操作触发内容仓现有 workflow；首次使用 `v1.0.0`时因 Core version变化应执行 full build。

监控：

```bash
gh run list \
  --repo night2049/gblog-demo-content-20260810-003131-d6cc29 \
  --workflow build.yml \
  --limit 1

gh run watch <RUN_ID> \
  --repo night2049/gblog-demo-content-20260810-003131-d6cc29 \
  --exit-status
```

workflow成功后只读 checkout Pages 仓，检查生成 HTML和资源：

- private图片：本地相对 URL；资源文件存在并可访问。
- public附件：canonical URL原样存在；没有对应下载文件。
- W3C图片：原 URL原样存在；没有对应下载文件。
- 成品仓不存在 `jwt=`、private signed URL、Token。
- Pages文章和三张图片均返回成功响应。
- Pages最新提交由现有 workflow产生，不是人工 push。

Pages验证地址：

```text
https://night2049.github.io/gblog-demo-pages-20260810-003131-d6cc29/
```

### CDP MCP线上验收（强制）

从 Core仓根目录启动新的 Codex本地会话，确认项目级 `chrome-devtools-mcp`为 enabled。必须使用该 MCP访问实际发布后的文章 URL；`curl`、GitHub API、仓库文件和静态 HTML检查只能作为补充，不能替代此项。

依次调用 `navigate_page`、`evaluate_script`、`list_network_requests`、`list_console_messages`和 `take_screenshot`，确认：

- 页面加载完成，文章正文和三个测试图片区块均存在。
- private图片的原始 `src`为 Pages站内资源；public附件的原始 `src`仍为 canonical GitHub URL；第三方图片的原始 `src`仍为 W3C URL。
- 三张图片均满足 `complete === true`、`naturalWidth > 0`、`naturalHeight > 0`。
- 三张图片的最终网络请求成功，没有 failed request或相关 Console error。
- 页面 DOM不含 `private-user-images`、`jwt=`或 Token。GitHub对 public canonical URL的浏览器运行时 redirect不作为泄漏；生成 HTML、仓库文件和原始 `img[src]`仍不得含 signed URL。
- 保存整页截图、三张图片的 `src/currentSrc/naturalWidth/naturalHeight`结果、相关 Network结果和 Console结果。

以上任一项失败，发布不验收、版本不交付。

### 清理验证

关闭 private综合测试 Issue：

```bash
gh issue close <PRIVATE_ISSUE_NUMBER> \
  --repo night2049/gblog-demo-content-20260810-003131-d6cc29
```

等待 workflow成功，确认文章和仅属于该文章的 private本地图片被清理。

关闭 public附件来源 Issue：

```bash
gh issue close <PUBLIC_ISSUE_NUMBER> \
  --repo night2049/gblog-demo-pages-20260810-003131-d6cc29
```

不要删除 Issue；保留测试记录。

## 11. 交付条件

以下条件全部满足才算交付：

- 代码实现第3至6节。
- 第7节自动化测试和 CI全绿。
- 两个指定仓只通过 Issue完成第8节测试数据准备。
- 候选 commit使用真实 public/private附件和 W3C图片完成本地验收。
- immutable `v1.0.0` Release已发布。
- `v1`与 `v1.0.0`指向同一已验收 commit。
- `v1.0.1`、`v1.0.2` Release及 tags已移除。
- private内容仓发布后 smoke workflow成功。
- Pages线上 HTML、资源、清理行为全部通过。
- `chrome-devtools-mcp`已实际访问 demo Pages文章 URL，并通过第10节全部 CDP检查；静态检查不得替代。
- 没有手工修改两个测试仓文件、workflow、设置或 Secrets。
- 保存以下证据：Core CI URL、两个测试 Issue URL、内容仓 workflow run URL、Pages commit SHA、线上文章 URL、CDP整页截图、CDP DOM/Network/Console结果、`v1`和`v1.0.0` SHA。
