// Core CLI 唯一装配点：解析调用者、Core、站点和临时根，自动选构建策略。
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { BunPlugin } from "bun";
import katex from "katex";
import type {
  EventSource,
  GitHubApi,
  RemoteImageDownloader,
  Markdown,
  RawIssue,
} from "../src/domain/types.ts";
import { createMarkdown } from "../src/infra/markdown.ts";
import { protectMath, restoreMath } from "../src/domain/math.ts";
import { createFileStore } from "../src/infra/fileStore.ts";
import { createEventSource } from "../src/infra/eventPayload.ts";
import { createGitHubApi } from "../src/infra/githubApi.ts";
import { createImageDownloader, createLocalImageReader } from "../src/infra/imageDownloader.ts";
import { createGitHubIssueAttachmentResolutionRules } from "../src/infra/githubAttachmentRules.ts";
import { listLocalPosts, listChangedLocalPosts } from "../src/infra/localMarkdownSource.ts";
import { createTemplateProvider } from "../src/infra/templateProvider.ts";
import { createFeedRenderer } from "../src/infra/feedRenderer.ts";
import { createHighlighter } from "../src/domain/highlight.ts";
import { loadConfig } from "../src/domain/config.ts";
import {
  resolveThemePaths,
  loadThemeManifest,
  deriveChromeVars,
  buildCssEntry,
  scanCssAtRules,
} from "../src/domain/themeService.ts";
import {
  readBuildCoreVersion,
  themeScriptAssets,
  writeBuildCoreVersion,
} from "../src/domain/siteService.ts";
import type { Config, FileStore, LocalPost } from "../src/domain/types.ts";
import { runFull } from "../src/app/runFull.ts";
import { run, decideStrategy } from "../src/app/run.ts";
import type { StrategyEnv } from "../src/app/run.ts";

interface CorePackageJson {
  name?: unknown;
  version?: unknown;
  dependencies?: unknown;
}

function isWithin(root: string, target: string): boolean {
  const rel = relative(root, target);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel))
  );
}

function isStrictChild(root: string, target: string): boolean {
  return target !== root && isWithin(root, target);
}

export function findCoreRoot(moduleUrl: string = import.meta.url): string {
  let current = dirname(fileURLToPath(moduleUrl));
  while (true) {
    const packagePath = join(current, "package.json");
    if (existsSync(packagePath)) {
      try {
        const pkg = JSON.parse(readFileSync(packagePath, "utf8")) as CorePackageJson;
        if (pkg.name === "g-blog-core") return current;
      } catch {
        // 继续向父目录查找有效 Core package metadata。
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error("无法从执行模块定位 g-blog-core package root");
}

function readCorePackage(coreRoot: string): {
  version: string;
  dependencies: ReadonlySet<string>;
} {
  const path = join(coreRoot, "package.json");
  let pkg: CorePackageJson;
  try {
    pkg = JSON.parse(readFileSync(path, "utf8")) as CorePackageJson;
  } catch (error) {
    throw new Error("Core package.json 读取失败: " + String(error));
  }
  if (typeof pkg.version !== "string" || pkg.version.length === 0)
    throw new Error("Core package.json: version 必须为非空字符串");
  if (!pkg.dependencies || typeof pkg.dependencies !== "object" || Array.isArray(pkg.dependencies))
    throw new Error("Core package.json: dependencies 必须为对象");
  return {
    version: pkg.version,
    dependencies: new Set(Object.keys(pkg.dependencies)),
  };
}

export function resolveSiteRoot(workspaceRoot: string, siteDir: string): string {
  if (typeof siteDir !== "string" || siteDir.trim() === "")
    throw new Error("site-dir 必须为非空相对路径");
  if (siteDir.includes("\0")) throw new Error("site-dir 不得含 NUL 字符");
  if (siteDir.includes("\\")) throw new Error("site-dir 不得含反斜杠");
  if (isAbsolute(siteDir) || /^[A-Za-z]:/.test(siteDir))
    throw new Error("site-dir 不得为绝对路径");
  if (siteDir.split("/").includes("..")) throw new Error("site-dir 不得含 ..");

  const workspaceAbs = resolve(workspaceRoot);
  const siteAbs = resolve(workspaceAbs, siteDir);
  if (!isStrictChild(workspaceAbs, siteAbs))
    throw new Error("site-dir 必须严格位于 workspaceRoot 子树内");
  if (!existsSync(siteAbs)) throw new Error("site-dir 不存在: " + siteDir);

  const workspaceReal = realpathSync(workspaceAbs);
  const siteReal = realpathSync(siteAbs);
  if (!isStrictChild(workspaceReal, siteReal)) throw new Error("site-dir realpath 越界");
  if (!existsSync(join(siteReal, ".git"))) throw new Error("site-dir 不是已 checkout 的 Git 仓库");
  return siteReal;
}

function createTempRoot(): string {
  const base = resolve(process.env.RUNNER_TEMP || tmpdir());
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, "g-blog-core-"));
}

function barePackageName(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
}

function assertCssDependencies(css: string, dependencies: ReadonlySet<string>): void {
  for (const { name: kind, specifier } of scanCssAtRules(css)) {
    if (kind !== "import" && kind !== "plugin") continue;
    if (kind === "plugin" && specifier === null)
      throw new Error("主题 CSS @plugin 必须使用引号并来自 Core dependencies");
    if (specifier === null) continue;
    const nonPackage =
      specifier.startsWith(".") ||
      specifier.startsWith("/") ||
      specifier.startsWith("#") ||
      /^[A-Za-z]:[\\/]/.test(specifier) ||
      /^[A-Za-z][A-Za-z0-9+.-]*:/.test(specifier);
    if (kind === "plugin" && nonPackage)
      throw new Error("主题 CSS @plugin 必须来自 Core dependencies: " + specifier);
    if (
      nonPackage
    )
      continue;
    const packageName = barePackageName(specifier);
    if (!dependencies.has(packageName))
      throw new Error("主题 CSS 依赖未在 Core dependencies 声明: " + packageName);
  }
}

function themeBareImportPlugin(
  coreRoot: string,
  themeAssetsRoot: string,
  dependencies: ReadonlySet<string>,
): BunPlugin {
  const themeRoot = realpathSync(themeAssetsRoot);
  const importKinds = new Set(["import-statement", "require-call", "dynamic-import", "require-resolve", "import-rule"]);
  return {
    name: "g-blog-core-theme-dependencies",
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (!args.importer) return;
        const importer = realpathSync(args.importer);
        if (!isWithin(themeRoot, importer)) return;
        if (
          (args.kind === "url-token" || args.kind === "internal") &&
          importer.toLowerCase().endsWith(".css")
        ) {
          if (isAbsolute(args.path) && existsSync(args.path)) {
            if (!isWithin(themeRoot, realpathSync(args.path)))
              throw new Error("主题资产 URL 越出 assets: " + args.path);
            return { path: args.path };
          }
          if (
            args.path.startsWith("/") ||
            args.path.startsWith("#") ||
            /^[A-Za-z][A-Za-z0-9+.-]*:/.test(args.path)
          )
            return;
          const resolved = resolve(dirname(importer), args.path.split(/[?#]/, 1)[0]!);
          if (!existsSync(resolved)) throw new Error("主题资产 URL 无法解析: " + args.path);
          if (!isWithin(themeRoot, realpathSync(resolved)))
            throw new Error("主题资产 URL 越出 assets: " + args.path);
          return { path: resolved };
        }
        if (!importKinds.has(args.kind)) return;
        if (args.kind === "import-rule") {
          const local = resolve(dirname(importer), args.path);
          if (existsSync(local)) {
            if (!isWithin(themeRoot, realpathSync(local)))
              throw new Error("主题资产相对 import 越出 assets: " + args.path);
            return { path: local };
          }
        }
        if (args.path.startsWith(".") || isAbsolute(args.path)) {
          const resolved = Bun.resolveSync(args.path, dirname(importer));
          if (!isWithin(themeRoot, realpathSync(resolved)))
            throw new Error("主题资产相对 import 越出 assets: " + args.path);
          return { path: resolved };
        }
        const packageName = barePackageName(args.path);
        if (!dependencies.has(packageName))
          throw new Error("主题资产依赖未在 Core dependencies 声明: " + packageName);
        try {
          return { path: Bun.resolveSync(args.path, coreRoot) };
        } catch {
          throw new Error("主题资产依赖无法从 Core 解析: " + args.path);
        }
      });
    },
  };
}

function requireEnv(key: string): string {
  const v = process.env[key];
  if (!v) throw new Error("缺少环境变量: " + key);
  return v;
}

export function resolveGitHubApiToken(
  repositoryPrivate: boolean | null,
  githubToken?: string,
  contentPat?: string,
): string {
  const token = repositoryPrivate !== false ? contentPat || githubToken : githubToken;
  if (!token) throw new Error("缺少环境变量: GITHUB_TOKEN");
  return token;
}

// 数学装饰器: 包裹 Markdown 端口. render 前用 protectMath 抽出 $…$/$$…$$ 换占位 (排除代码),
// 底层渲染后用 restoreMath + katex.renderToString 回填. 无公式时走原始 render 不改动.
// 装配于此单一装配点 (postService 不感知); 仅 cfg.content.math.enabled 时启用.
function withMath(base: Markdown): Markdown {
  return {
    render(md: string): string {
      const { md: stripped, tokens } = protectMath(md);
      if (tokens.length === 0) return base.render(md);
      const html = base.render(stripped);
      return restoreMath(html, tokens, (tex, display) =>
        katex.renderToString(tex, { displayMode: display, throwOnError: false }),
      );
    },
  };
}

export type EventPayloadResult =
  | {
      ok: true;
      hasIssuePayload: boolean;
      repositoryPrivate: boolean | null;
    }
  | { ok: false; reason: string };

// 事件文件是否含 issue 载荷 (区分 issues 事件与 push 事件); 解析失败由策略 fail closed -> full.
export function readEventPayload(eventPath: string | undefined): EventPayloadResult {
  if (!eventPath)
    return { ok: true, hasIssuePayload: false, repositoryPrivate: null };
  try {
    const payload = JSON.parse(readFileSync(eventPath, "utf8"));
    const repositoryPrivate = payload?.repository?.private;
    return {
      ok: true,
      hasIssuePayload: Boolean(payload && payload.issue),
      repositoryPrivate:
        typeof repositoryPrivate === "boolean" ? repositoryPrivate : null,
    };
  } catch (e) {
    return { ok: false, reason: "事件 payload 解析失败: " + String(e) };
  }
}

// 本次 push 改动的一条文件记录: status (A/M/D 等单字母) + 仓库相对路径.
export interface ChangedFile {
  status: string;
  path: string;
}

export type ChangedPathsResult =
  | { ok: true; files: ChangedFile[] }
  | { ok: false; reason: string };

type SpawnForDiff = (cmd: string[]) => {
  exitCode: number | null;
  stdout: Uint8Array | ArrayBuffer | string;
  stderr?: Uint8Array | ArrayBuffer | string;
};

function decodeOutput(out: Uint8Array | ArrayBuffer | string | undefined): string {
  if (out === undefined) return "";
  if (typeof out === "string") return out;
  return new TextDecoder().decode(out);
}

function isAllZeroSha(s: string): boolean {
  return /^0+$/.test(s);
}

export function parseChangedPathsNameStatus(text: string): ChangedFile[] {
  const out: ChangedFile[] = [];
  for (const line of text.split("\n")) {
    const t = line.replace(/\r$/, "");
    if (!t.trim()) continue;
    const cols = t.split("\t");
    const status = cols[0]!;
    if (/^R/i.test(status) && cols.length >= 3) {
      // 重命名: 删旧 + 增新 (与 md5=路径身份一致, 见设计 §3.7).
      out.push({ status: "D", path: cols[1]! });
      out.push({ status: "A", path: cols[2]! });
    } else if (/^C/i.test(status) && cols.length >= 3) {
      // 复制: 源未删, 仅记新增.
      out.push({ status: "A", path: cols[2]! });
    } else if (cols.length >= 2) {
      out.push({ status: status[0]!, path: cols[1]! });
    }
  }
  return out;
}

// 用 git diff 算本次 push 改动 (DIFF_BASE..DIFF_HEAD), 带增删改状态供本地 md 增量.
// 数组参数调用避免 shell 注入; 缺 ref 返回 ok 空集. 失败返回结构化错误, 由策略 fail closed -> full.
export function computeChangedPaths(
  env: NodeJS.ProcessEnv = process.env,
  spawn: SpawnForDiff = (cmd) => Bun.spawnSync(cmd),
): ChangedPathsResult {
  const base = env.DIFF_BASE;
  const head = env.DIFF_HEAD;
  if (!base || !head) return { ok: true, files: [] };
  const cmd = isAllZeroSha(base)
    ? ["git", "diff-tree", "--root", "--name-status", head]
    : ["git", "diff", "--name-status", base, head];
  const proc = spawn(cmd);
  if (proc.exitCode !== 0) {
    const err = decodeOutput(proc.stderr).trim();
    return {
      ok: false,
      reason: "git diff 失败(exit=" + proc.exitCode + ")" + (err ? ": " + err : ""),
    };
  }
  return { ok: true, files: parseChangedPathsNameStatus(decodeOutput(proc.stdout)) };
}

function resolveTailwindCli(): string {
  const require = createRequire(import.meta.url);
  const packagePath = require.resolve("@tailwindcss/cli/package.json");
  const pkg = JSON.parse(readFileSync(packagePath, "utf8")) as { bin?: unknown };
  const bin =
    typeof pkg.bin === "string"
      ? pkg.bin
      : pkg.bin && typeof pkg.bin === "object"
        ? (pkg.bin as Record<string, unknown>).tailwindcss
        : undefined;
  if (typeof bin !== "string" || bin.length === 0)
    throw new Error("@tailwindcss/cli package.json 缺少 bin.tailwindcss");
  return resolve(dirname(packagePath), bin);
}

// Tailwind 入口仅存在于内存；CLI、package 和 plugin 均从 Core 依赖解析。
async function compileCss(
  rootFs: FileStore,
  siteFs: FileStore,
  cfg: Config,
  sources: { templatesDir: string; assetsDir: string },
  coreRoot: string,
  tempRoot: string,
  dependencies: ReadonlySet<string>,
): Promise<void> {
  const entry = buildCssEntry(cfg, rootFs, sources);
  assertCssDependencies(entry, dependencies);
  const outputPath = join(tempRoot, "app.css");
  const proc = Bun.spawn(
    [process.execPath, resolveTailwindCli(), "-i", "-", "-o", outputPath, "--minify"],
    { cwd: coreRoot, stdin: "pipe", stdout: "inherit", stderr: "inherit" },
  );
  proc.stdin.write(entry);
  proc.stdin.end();
  const code = await proc.exited;
  if (code !== 0) throw new Error("tailwindcss 编译失败, exit=" + code);
  siteFs.copyInto(outputPath, "app.css");
  console.log("[build] CSS 编译完成 -> app.css");
}

// 资产生产化: 把主题 .js/.css 资产用 Bun 打包器 minify 到 outDir, 其它(svg/图片等)原样拷贝.
// 放在装配层(非 domain): 下游 copyThemeAssets 从 outDir 拷贝, 即得压缩版, 无需改 domain 签名.
// .js 必须用 format:"iife" 封装作用域: 各脚本是经典脚本(共享全局), minify 会把不同文件的顶层函数
// 都重命名成 a/w 等短名, 经典脚本顶层声明进全局 -> 后加载的脚本(如 app.js 的 render=w)会覆盖
// 先加载的(browse.js 的 isSamePageNav=w), 导致 SPA 拦截误用 render 当判定. IIFE 封装杜绝此全局冲突,
// window.gblog 等显式全局不受影响.
// 源解析: 主题 assets 内有同名文件优先 (允许主题覆写 runtime); 否则 fallback 到 runtime/.
// runtime/ 集中放跨主题共用的 browse/chrome/widgets/app/archive/tag/dir/tags.js, 主题不复制.
async function prepareThemeAssets(
  srcAbs: string,
  runtimeAbs: string,
  outAbs: string,
  names: string[],
  coreRoot: string,
  dependencies: ReadonlySet<string>,
): Promise<void> {
  const resolver = themeBareImportPlugin(coreRoot, resolve(srcAbs), dependencies);
  for (const name of names) {
    const themeSrc = join(srcAbs, name);
    const isThemeAsset = existsSync(themeSrc);
    if (isThemeAsset && !isWithin(realpathSync(srcAbs), realpathSync(themeSrc)))
      throw new Error("主题资产 realpath 越出 assets: " + name);
    const src = isThemeAsset ? themeSrc : join(runtimeAbs, name);
    const out = join(outAbs, name);
    const isJs = name.endsWith(".js");
    if (isJs || name.endsWith(".css")) {
      const res = await Bun.build({
        entrypoints: [src],
        minify: true,
        target: "browser",
        throw: false,
        ...(isThemeAsset ? { plugins: [resolver] } : {}),
        ...(isJs ? { format: "iife" as const } : {}),
      });
      if (!res.success)
        throw new Error("资产 minify 失败: " + name + " " + res.logs.map(String).join("; "));
      await Bun.write(out, await res.outputs[0]!.text());
    } else {
      await Bun.write(out, Bun.file(src)); // 原样拷贝 (favicon.svg / 图片等)
    }
  }
  console.log("[build] 资产压缩完成 -> " + outAbs + " (" + names.length + " 项)");
}

// 模板生产化: 把主题模板树递归拷到 outAbs, 其中 head.html 的内联 <script> 经 Bun minify 后回填.
// giscus 主题占位符位于字符串字面量内, 标准 minify 保留; {{headExtra}} 在 script 块外, 不受影响.
// 放装配层 (非 domain): 下游 templateProvider 从 outAbs 读, 即得压缩版 head, 无需改 domain.
async function prepareTemplates(srcAbs: string, outAbs: string, tempRoot: string): Promise<void> {
  const glob = new Bun.Glob("**/*");
  let count = 0;
  for (const rel of glob.scanSync({ cwd: srcAbs, onlyFiles: true })) {
    const src = join(srcAbs, rel);
    const out = join(outAbs, rel);
    const base = rel.split(/[\\/]/).pop();
    if (base === "head.html") {
      await Bun.write(out, await minifyHeadInlineScript(await Bun.file(src).text(), tempRoot));
    } else {
      await Bun.write(out, Bun.file(src)); // 原样拷贝 (baseof/header/footer/main-* 等)
    }
    count++;
  }
  console.log("[build] 模板装配完成 -> " + outAbs + " (" + count + " 项)");
}

// 压缩 head.html 唯一的内联 <script> 块 (含 chrome.json kickoff + 主题脚本): 抽出 JS 写临时文件 ->
// Bun.build minify -> 回填. Bun 无独立 string-minify API, 故借 Bun.build (与 prepareThemeAssets 同源).
async function minifyHeadInlineScript(html: string, tempRoot: string): Promise<string> {
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  if (!m) return html; // 无内联脚本: 原样返回
  const tmp = join(tempRoot, "head-inline.js");
  await Bun.write(tmp, m[1]!);
  const res = await Bun.build({ entrypoints: [tmp], minify: true, target: "browser", throw: false });
  if (!res.success)
    throw new Error("head 内联脚本 minify 失败: " + res.logs.map(String).join("; "));
  const minified = (await res.outputs[0]!.text()).trim();
  // 用替换函数 (而非字符串) 回填: 规避 minify 产物中潜在 $ 序列被 String.replace 特殊解释.
  return html.replace(m[0], () => "<script>" + minified + "</script>");
}

function svgImage(title: string, index: number, width = 960, height = 540): Uint8Array {
  const palettes = [
    ["#101828", "#16f08b", "#0b4f34"],
    ["#f4f7fb", "#2563eb", "#ef6f7a"],
    ["#fff7ed", "#f97316", "#111827"],
    ["#ecfeff", "#0891b2", "#164e63"],
    ["#f8fafc", "#7c3aed", "#22c55e"],
  ];
  const p = palettes[index % palettes.length]!;
  const safe = escapeXml(title);
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="100%" height="100%" fill="${p[0]}"/>`,
    `<path d="M0 ${height * 0.72} C ${width * 0.18} ${height * 0.45}, ${width * 0.34} ${height * 0.88}, ${width * 0.54} ${height * 0.58} S ${width * 0.82} ${height * 0.36}, ${width} ${height * 0.62} V ${height} H 0 Z" fill="${p[1]}" opacity="0.78"/>`,
    `<circle cx="${width * 0.78}" cy="${height * 0.24}" r="${height * 0.14}" fill="${p[2]}" opacity="0.82"/>`,
    `<g fill="none" stroke="${p[1]}" stroke-width="2" opacity="0.28">`,
    Array.from({ length: 14 }, (_, i) => `<path d="M ${i * 74} 0 V ${height}"/>`).join(""),
    Array.from({ length: 8 }, (_, i) => `<path d="M 0 ${i * 76} H ${width}"/>`).join(""),
    `</g>`,
    `<text x="56" y="${height - 82}" fill="#ffffff" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="42" font-weight="700">${safe}</text>`,
    `<text x="58" y="${height - 38}" fill="#ffffff" opacity="0.78" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="22">gblog fixture image ${String(index + 1).padStart(3, "0")}</text>`,
    `</svg>`,
  ].join("");
  return new TextEncoder().encode(svg);
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fixtureImageDownloader(): RemoteImageDownloader {
  return {
    resolve(url) {
      return /^https:\/\/fixture\.gblog\.local\/image-\d+\.svg$/.test(url)
        ? { kind: "download", url, cacheUrl: url }
        : { kind: "passthrough" };
    },
    async download(url) {
      const m = url.match(/^https:\/\/fixture\.gblog\.local\/image-(\d+)\.svg$/);
      if (!m) return null;
      const n = Number(m[1] ?? "1");
      return {
        bytes: svgImage("Fixture Cover", n),
        ext: "svg",
        width: 960,
        height: 540,
      };
    },
  };
}

// fixture 内置假 API (本地验证, 不触网). 正文覆盖多种 markdown 格式以验证渲染.
function fixtureIssues(): RawIssue[] {
  const body = [
    "<!-- meta",
    "date: 2026-07-06",
    "-->",
    "# Markdown 全格式展示",
    "",
    "这篇文章用于检查主题在真实 Markdown 内容下的表现。它覆盖标题层级、段落、强调、链接、图片、列表、表格、引用、代码块、数学公式、任务列表、折叠块和常见内联元素。",
    "",
    "![Fixture 封面](https://fixture.gblog.local/image-1.svg)",
    "",
    "## 段落与内联样式",
    "",
    "普通段落需要在长中文、English words、数字 12345 与标点之间保持稳定行高。这里包含 **加粗文本**、*斜体文本*、***加粗斜体***、~~删除线~~、`inlineCode()`、<kbd>Ctrl</kbd> + <kbd>K</kbd>、<mark>高亮标记</mark>、上标 x<sup>2</sup>、下标 H<sub>2</sub>O。",
    "",
    "这是一个外部链接：[gblog 项目示例](https://example.com)。如果链接在新标签打开，安全属性应由渲染管线补齐或保留。",
    "",
    "## 标题层级",
    "",
    "### H3 小节标题",
    "",
    "正文在三级标题后应该有清晰间距，不要和前后段落挤在一起。",
    "",
    "#### H4 小节标题",
    "",
    "四级标题适合文章内部的小段落提示。",
    "",
    "##### H5 小节标题",
    "",
    "五级标题字体不应过大，避免在侧栏或窄屏下抢占视觉。",
    "",
    "###### H6 小节标题",
    "",
    "六级标题通常用于低层级注释。",
    "",
    "## 列表",
    "",
    "- 无序列表第一项，内容较长时需要正确换行并对齐。",
    "- 无序列表第二项。",
    "  - 嵌套项目 A。",
    "  - 嵌套项目 B，带 `code` 和 **强调**。",
    "",
    "1. 有序项一",
    "2. 有序项二",
    "3. 有序项三，检查数字宽度和缩进。",
    "",
    "- [x] 已完成任务。",
    "- [ ] 未完成任务。",
    "- [ ] 长任务文案用于检查任务列表在窄屏下的换行效果。",
    "",
    "## 引用",
    "",
    "> 这是一段引用 blockquote。",
    ">",
    "> > 这是嵌套引用，用来检查多层引用边框或背景是否过重。",
    "",
    "## 表格",
    "",
    "| 列 A | 列 B |",
    "| ---- | ---- |",
    "| 单元 1 | 单元 2 |",
    "| 单元 3 | 单元 4 |",
    "",
    "## 代码块",
    "",
    "```ts",
    'type ThemeName = "dos-green" | "bento-dashboard";',
    "",
    "function summarizeTheme(name: ThemeName, posts: number): string {",
    '  const label = posts > 50 ? "long-list" : "short-list";',
    "  return `${name}:${label}`;",
    "}",
    "",
    'console.log(summarizeTheme("dos-green", 101));',
    "```",
    "",
    "```json",
    "{",
    '  "theme": "dos-green",',
    '  "skin": "phosphor",',
    '  "posts": 101,',
    '  "checks": ["image", "toc", "math", "code"]',
    "}",
    "```",
    "",
    "```",
    "无语言代码块用于检查纯文本、缩进和横向滚动。",
    "C:\\BLOG> DIR /W",
    "POSTS  TAGS  ARCHIVE  README.TXT",
    "```",
    "",
    "## 数学公式",
    "",
    "行内公式示例：$E = mc^2$，以及价格 `$12.50` 不应被错误识别成公式。",
    "",
    "块级公式：",
    "",
    "$$",
    "\\int_0^1 x^2 dx = \\frac{1}{3}",
    "$$",
    "",
    "## 图片与说明",
    "",
    "下面是第二张 fixture 图片，用来检查正文图片、懒加载、尺寸增强和灯箱。",
    "",
    "![Fixture 结构图](https://fixture.gblog.local/image-2.svg)",
    "",
    '<figure><img src="https://fixture.gblog.local/image-1.svg" alt="figure 中的 fixture 图" /><figcaption>figure / figcaption 组合用于检查图片说明样式。</figcaption></figure>',
    "",
    "## 折叠块",
    "",
    "<details><summary>展开查看补充内容</summary><p>折叠内容里包含 <strong>HTML 标签</strong>、普通段落和 <code>code</code>。</p></details>",
    "",
    "## 分割线",
    "",
    "---",
    "",
    "## 结尾",
    "",
    "这篇完整格式文章应该在首页卡片、文章页、目录、标签页、归档页和 RSS 中都能正常出现，并且首图不再显示为破图。",
  ].join("\n");
  const mainIssue: RawIssue = {
    node_id: "I_fixture001",
    number: 1,
    title: "Fixture 示例文章 (多格式验证)",
    body,
    state: "open",
    labels: [
      { name: "published" },
      { name: "bun" },
      { name: "教程" },
      { name: "格式验证" },
      { name: "enhancement" },
      { name: "dir:格式验证" },
    ],
    created_at: "2026-07-06T00:00:00Z",
    updated_at: "2026-07-06T00:00:00Z",
  };
  return [mainIssue];
}

function fixtureApi(issues: RawIssue[]): GitHubApi {
  return {
    async listIssues() {
      return issues;
    },
    async getIssueByNumber(_repo, num) {
      const found = issues.find((issue) => issue.number === num);
      if (!found) throw new Error("fixture issue not found: " + num);
      return found;
    },
  };
}

export interface BuildOptions {
  workspaceRoot: string;
  coreRoot: string;
  siteRoot: string;
  tempRoot: string;
  forceFull: boolean;
  fixture?: boolean;
}

export async function buildSite(options: BuildOptions): Promise<void> {
  const { workspaceRoot, coreRoot, siteRoot, tempRoot, forceFull } = options;
  if (!existsSync(workspaceRoot)) throw new Error("workspaceRoot 不存在: " + workspaceRoot);
  const corePackage = readCorePackage(coreRoot);
  const workspaceFs = createFileStore(workspaceRoot);
  const siteFs = createFileStore(siteRoot);
  const cfg = loadConfig(workspaceFs);
  const themePaths = resolveThemePaths(cfg, workspaceFs);
  const themeManifest = loadThemeManifest(workspaceFs, themePaths.themeDir);
  const chrome = deriveChromeVars(cfg, themeManifest);
  const sources = {
    templatesDir: resolve(workspaceRoot, themePaths.templatesDir),
    assetsDir: resolve(workspaceRoot, themePaths.assetsDir),
  };

  const builtTemplatesDir = join(tempRoot, "templates");
  await prepareTemplates(sources.templatesDir, builtTemplatesDir, tempRoot);
  const templates = createTemplateProvider(builtTemplatesDir);
  const assetsDir = join(tempRoot, "theme-assets");
  await prepareThemeAssets(
    sources.assetsDir,
    join(coreRoot, "src", "runtime"),
    assetsDir,
    themeScriptAssets(themeManifest),
    coreRoot,
    corePackage.dependencies,
  );
  const feedRenderer = createFeedRenderer();
  const md = cfg.content.math.enabled ? withMath(createMarkdown()) : createMarkdown();
  const highlighter = createHighlighter();

  if (options.fixture) {
    const issues = fixtureIssues();
    siteFs.remove("data/gblog-build.json");
    await runFull({
      api: fixtureApi(issues),
      repo: "fixture/local",
      fs: siteFs,
      md,
      cfg,
      templates,
      manifest: themeManifest,
      chrome,
      assetsDir,
      feedRenderer,
      images: fixtureImageDownloader(),
      highlighter,
      localPosts: listLocalPosts(cfg, workspaceRoot),
      localImageReader: (dir) => createLocalImageReader(dir, cfg.content.webp),
    });
    await compileCss(workspaceFs, siteFs, cfg, sources, coreRoot, tempRoot, corePackage.dependencies);
    writeBuildCoreVersion(siteFs, corePackage.version);
    console.log("[build] fixture 构建完成");
    return;
  }

  const eventPath = process.env.GITHUB_EVENT_PATH;
  const eventResult = readEventPayload(eventPath);
  const repositoryPrivate = eventResult.ok ? eventResult.repositoryPrivate : null;
  const changedResult = computeChangedPaths();
  const changedFiles = changedResult.ok ? changedResult.files : [];
  if (!eventResult.ok)
    console.log("[build] 事件 payload 解析失败, fail closed -> full: " + eventResult.reason);
  if (!changedResult.ok)
    console.log("[build] git diff 失败, fail closed -> full: " + changedResult.reason);
  const env: StrategyEnv = {
    hasIssuePayload: eventResult.ok ? eventResult.hasIssuePayload : false,
    eventPayloadOk: eventResult.ok,
    hasManifest: siteFs.exists("data/years.json"),
    isCoreVersionCurrent: readBuildCoreVersion(siteFs) === corePackage.version,
    changedPaths: changedFiles.map((f) => f.path),
    changedPathsOk: changedResult.ok,
    changedPathsError: changedResult.ok ? undefined : changedResult.reason,
    forceFull,
    contentDir: cfg.build.contentDir,
  };
  const strategy = decideStrategy(env);
  console.log(
    "[build] env=" +
      JSON.stringify({ ...env, changedPaths: env.changedPaths.length }) +
      " -> 策略 " +
      strategy,
  );

  // 按策略惰性构造外部资源: reassemble 无需 token/事件.
  let api: GitHubApi | undefined;
  let repo: string | undefined;
  let events: EventSource | undefined;
  let images: RemoteImageDownloader | undefined;
  let localPosts: LocalPost[] | undefined;
  let localChanges: { upserts: LocalPost[]; removes: string[] } | undefined;
  // 本地相对图 reader 工厂 (full 与 incrementalLocal 共用; 端口-适配器: app 不直接 new infra).
  const localImageReader = (dir: string) => createLocalImageReader(dir, cfg.content.webp);
  if (strategy === "full") {
    repo = requireEnv("CONTENT_REPO");
    api = createGitHubApi(
      resolveGitHubApiToken(repositoryPrivate, process.env.GITHUB_TOKEN, process.env.CONTENT_PAT),
      undefined,
      repositoryPrivate !== false,
    );
    images = createImageDownloader(
      process.env.CONTENT_PAT || requireEnv("GITHUB_TOKEN"),
      undefined,
      cfg.content.webp,
      {
        contentRepo: repo,
        githubAttachmentResolutionRules: createGitHubIssueAttachmentResolutionRules(repo),
      },
    );
    localPosts = listLocalPosts(cfg, workspaceRoot); // 双源: 本地 md 合并入全量
  } else if (strategy === "incremental") {
    repo = requireEnv("CONTENT_REPO");
    events = createEventSource(requireEnv("GITHUB_EVENT_PATH"));
    if (repositoryPrivate !== false)
      api = createGitHubApi(
        resolveGitHubApiToken(repositoryPrivate, process.env.GITHUB_TOKEN, process.env.CONTENT_PAT),
        undefined,
        true,
      );
    images = createImageDownloader(
      process.env.CONTENT_PAT || process.env.GITHUB_TOKEN,
      undefined,
      cfg.content.webp,
      {
        contentRepo: repo,
        githubAttachmentResolutionRules: createGitHubIssueAttachmentResolutionRules(repo),
      },
    );
  } else if (strategy === "incrementalLocal") {
    // 本地 md 增量: 预算改动篇目; 远程图仍可能出现, 但只允许匿名下载.
    images = createImageDownloader(undefined, undefined, cfg.content.webp);
    localChanges = listChangedLocalPosts(changedFiles, cfg, workspaceRoot);
  }

  siteFs.remove("data/gblog-build.json");
  await run({
    env,
    fs: siteFs,
    md,
    cfg,
    templates,
    manifest: themeManifest,
    chrome,
    assetsDir,
    feedRenderer,
    highlighter,
    api,
    repo,
    events,
    images,
    localPosts,
    localChanges,
    localImageReader,
    repositoryPrivate,
  });
  // CSS 在产物写出后编译: full 策略会先清空站点根 (cleanSiteRoot), 故 app.css 必须在 run 之后产出, 避免被清理删除.
  await compileCss(workspaceFs, siteFs, cfg, sources, coreRoot, tempRoot, corePackage.dependencies);
  writeBuildCoreVersion(siteFs, corePackage.version);
  console.log("[build] 完成 -> " + siteRoot);
}

export async function main(argv: string[]): Promise<void> {
  const unknown = argv.filter((arg) => arg !== "--full" && arg !== "--fixture");
  if (unknown.length > 0) throw new Error("未知参数: " + unknown.join(", "));
  const forceFull = argv.includes("--full");
  const fixture = argv.includes("--fixture");
  const coreRoot = findCoreRoot();
  let workspaceRoot: string;
  let siteRoot: string;
  let tempRoot: string;

  if (fixture) {
    workspaceRoot = join(coreRoot, "test", "fixtures", "minimal-site");
    tempRoot = createTempRoot();
    siteRoot = join(tempRoot, "site");
  } else {
    workspaceRoot = resolve(process.cwd());
    siteRoot = resolveSiteRoot(workspaceRoot, requireEnv("SITE_DIR"));
    tempRoot = createTempRoot();
  }

  try {
    if (fixture) mkdirSync(join(siteRoot, ".git"), { recursive: true });
    await buildSite({ workspaceRoot, coreRoot, siteRoot, tempRoot, forceFull, fixture });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((e) => {
    console.error("[build] 失败:", e);
    process.exit(1);
  });
}
