import { expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  buildSite,
  findCoreRoot,
  main,
  resolveGitHubApiToken,
  resolveSiteRoot,
} from "../scripts/build.ts";

const coreRoot = findCoreRoot();
const fixtureRoot = join(coreRoot, "test", "fixtures", "minimal-site");
const temp = () => mkdtempSync(join(tmpdir(), "g-blog-core-test-"));

test("private API 优先使用 content-pat，public 仍使用 GITHUB_TOKEN", () => {
  expect(resolveGitHubApiToken(true, "github", "pat")).toBe("pat");
  expect(resolveGitHubApiToken(null, "github", "pat")).toBe("pat");
  expect(resolveGitHubApiToken(false, "github", "pat")).toBe("github");
  expect(() => resolveGitHubApiToken(true)).toThrow("GITHUB_TOKEN");
});

function fixtureBuild() {
  const root = temp();
  const workspaceRoot = join(root, "workspace");
  const siteRoot = join(workspaceRoot, "site");
  const tempRoot = join(root, "temp");
  cpSync(fixtureRoot, workspaceRoot, { recursive: true });
  mkdirSync(join(siteRoot, ".git"), { recursive: true });
  mkdirSync(tempRoot);
  return { root, workspaceRoot, siteRoot, tempRoot };
}

test("site-dir 严格限制在 workspace Git 子仓且校验失败零写入", () => {
  const workspace = temp();
  const outside = temp();
  try {
    mkdirSync(join(workspace, "site", ".git"), { recursive: true });
    mkdirSync(join(workspace, "not-git"));
    writeFileSync(join(workspace, "sentinel.txt"), "keep", "utf8");
    writeFileSync(join(outside, "sentinel.txt"), "outside", "utf8");

    for (const value of [
      "",
      ".",
      outside,
      "../outside",
      "site/../site",
      "site\\child",
      "site\0child",
      "missing",
      "not-git",
      "C:/outside",
    ]) {
      expect(() => resolveSiteRoot(workspace, value)).toThrow();
    }
    expect(resolveSiteRoot(workspace, "site")).toBe(join(workspace, "site"));

    try {
      symlinkSync(outside, join(workspace, "linked-site"), "junction");
      expect(() => resolveSiteRoot(workspace, "linked-site")).toThrow();
    } catch (error) {
      if (existsSync(join(workspace, "linked-site"))) throw error;
    }
    expect(readFileSync(join(workspace, "sentinel.txt"), "utf8")).toBe("keep");
    expect(readFileSync(join(outside, "sentinel.txt"), "utf8")).toBe("outside");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("树外 fixture 使用 Core 依赖、runtime fallback 和主题 override 完整构建", async () => {
  const roots = fixtureBuild();
  const hadCoreBuildDir = existsSync(join(coreRoot, ".build"));
  try {
    expect(existsSync(join(roots.workspaceRoot, "package.json"))).toBe(false);
    expect(existsSync(join(roots.workspaceRoot, "node_modules"))).toBe(false);
    writeFileSync(
      join(roots.workspaceRoot, "themes", "comic", "assets", "app.js"),
      "window.RUNTIME_OVERRIDE = true;",
      "utf8",
    );
    const previousNodePath = process.env.NODE_PATH;
    process.env.NODE_PATH = join(roots.workspaceRoot, "caller-node-modules");
    try {
      await buildSite({ ...roots, coreRoot, forceFull: true, fixture: true });
    } finally {
      if (previousNodePath === undefined) delete process.env.NODE_PATH;
      else process.env.NODE_PATH = previousNodePath;
    }

    expect(existsSync(join(roots.siteRoot, "app.css"))).toBe(true);
    expect(existsSync(join(roots.siteRoot, "comic-tag-rough.js"))).toBe(true);
    expect(readFileSync(join(roots.siteRoot, "app.js"), "utf8")).toContain("RUNTIME_OVERRIDE");
    expect(readFileSync(join(roots.siteRoot, "app.css"), "utf8")).not.toContain(
      ".bg-fuchsia-950",
    );
    expect(JSON.parse(readFileSync(join(roots.siteRoot, "data", "gblog-build.json"), "utf8"))).toEqual({
      coreVersion: "1.0.0",
    });
    expect(existsSync(join(coreRoot, ".build"))).toBe(hadCoreBuildDir);
    expect(existsSync(join(roots.workspaceRoot, ".build"))).toBe(false);
  } finally {
    rmSync(roots.root, { recursive: true, force: true });
  }
});

test("主题未声明 bare import 立即失败且 caller 不安装依赖", async () => {
  const roots = fixtureBuild();
  try {
    writeFileSync(
      join(roots.workspaceRoot, "themes", "comic", "assets", "app.js"),
      'import "gblog-package-that-does-not-exist";',
      "utf8",
    );
    await expect(
      buildSite({ ...roots, coreRoot, forceFull: true, fixture: true }),
    ).rejects.toThrow("主题资产依赖未在 Core dependencies 声明");
    expect(existsSync(join(roots.workspaceRoot, "node_modules"))).toBe(false);
    expect(existsSync(join(roots.siteRoot, "data", "gblog-build.json"))).toBe(false);
  } finally {
    rmSync(roots.root, { recursive: true, force: true });
  }
});

test("主题相对 import 不得逃出 assets 后回退 caller dependency", async () => {
  const roots = fixtureBuild();
  try {
    const callerPackage = join(roots.workspaceRoot, "node_modules", "gblog-caller-only");
    mkdirSync(callerPackage, { recursive: true });
    writeFileSync(join(callerPackage, "package.json"), '{"name":"gblog-caller-only","main":"index.js"}', "utf8");
    writeFileSync(join(callerPackage, "index.js"), "window.CALLER_FALLBACK = true;", "utf8");
    writeFileSync(
      join(roots.workspaceRoot, "themes", "comic", "shared.js"),
      'import "gblog-caller-only";',
      "utf8",
    );
    writeFileSync(
      join(roots.workspaceRoot, "themes", "comic", "assets", "app.js"),
      'import "../shared.js";',
      "utf8",
    );
    await expect(
      buildSite({ ...roots, coreRoot, forceFull: true, fixture: true }),
    ).rejects.toThrow("主题资产相对 import 越出 assets");
    expect(existsSync(join(roots.siteRoot, "data", "gblog-build.json"))).toBe(false);
  } finally {
    rmSync(roots.root, { recursive: true, force: true });
  }
});

test("主题 CSS url() 使用 assets 内文件", async () => {
  const roots = fixtureBuild();
  try {
    writeFileSync(
      join(roots.workspaceRoot, "themes", "comic", "assets", "asset.css"),
      '@import "local.css"; @import "highlight.js/styles/github.css"; .gblog-test{background:url(favicon.svg)}',
      "utf8",
    );
    writeFileSync(
      join(roots.workspaceRoot, "themes", "comic", "assets", "local.css"),
      ".fixture-local{display:block}",
      "utf8",
    );
    await buildSite({ ...roots, coreRoot, forceFull: true, fixture: true });
    expect(existsSync(join(roots.siteRoot, "asset.css"))).toBe(true);
  } finally {
    rmSync(roots.root, { recursive: true, force: true });
  }
});

test("主题 CSS url() 不得读取 assets 外 caller 文件", async () => {
  const roots = fixtureBuild();
  try {
    writeFileSync(join(roots.workspaceRoot, "themes", "comic", "secret.svg"), "<svg>LEAK</svg>", "utf8");
    writeFileSync(
      join(roots.workspaceRoot, "themes", "comic", "assets", "asset.css"),
      ".leak{background:url(../secret.svg)}",
      "utf8",
    );
    await expect(
      buildSite({ ...roots, coreRoot, forceFull: true, fixture: true }),
    ).rejects.toThrow("主题资产 URL 越出 assets");
  } finally {
    rmSync(roots.root, { recursive: true, force: true });
  }
});

test("主题 asset symlink 不得逃出 assets 后回退 caller dependency", async () => {
  const roots = fixtureBuild();
  const outside = temp();
  try {
    const callerPackage = join(roots.workspaceRoot, "node_modules", "gblog-caller-only");
    mkdirSync(callerPackage, { recursive: true });
    writeFileSync(join(callerPackage, "package.json"), '{"name":"gblog-caller-only","main":"index.js"}', "utf8");
    writeFileSync(join(callerPackage, "index.js"), "window.CALLER_FALLBACK = true;", "utf8");
    writeFileSync(join(outside, "app.js"), 'import "gblog-caller-only";', "utf8");
    let linked = false;
    try {
      symlinkSync(join(outside, "app.js"), join(roots.workspaceRoot, "themes", "comic", "assets", "app.js"), "file");
      linked = true;
    } catch {
      // Windows 权限或文件系统不支持符号链接时跳过该分支.
    }
    if (linked) {
      await expect(
        buildSite({ ...roots, coreRoot, forceFull: true, fixture: true }),
      ).rejects.toThrow("主题资产 realpath 越出 assets");
    }
  } finally {
    rmSync(roots.root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("主题 CSS 注释中的 dependency 指令不生效", async () => {
  const roots = fixtureBuild();
  try {
    writeFileSync(
      join(roots.workspaceRoot, "themes", "comic", "styles", "layout.css"),
      '/* @plugin "gblog-comment-only"; */ .fixture::before{content:\'@plugin "gblog-string-only"\'}',
      "utf8",
    );
    await buildSite({ ...roots, coreRoot, forceFull: true, fixture: true });
  } finally {
    rmSync(roots.root, { recursive: true, force: true });
  }
});

test("CSS 失败不写 Core metadata", async () => {
  const roots = fixtureBuild();
  try {
    writeFileSync(
      join(roots.workspaceRoot, "themes", "comic", "styles", "layout.css"),
      '.a{content:"/*"} @plugin/**/"gblog-tailwind-plugin-that-does-not-exist"; .b{content:"*/"}',
      "utf8",
    );
    await expect(
      buildSite({ ...roots, coreRoot, forceFull: true, fixture: true }),
    ).rejects.toThrow("主题 CSS 依赖未在 Core dependencies 声明");
    expect(existsSync(join(roots.siteRoot, "data", "gblog-build.json"))).toBe(false);
  } finally {
    rmSync(roots.root, { recursive: true, force: true });
  }
});

test("非法 metadata 目录按 full 恢复", async () => {
  const roots = fixtureBuild();
  try {
    mkdirSync(join(roots.siteRoot, "data", "gblog-build.json"), { recursive: true });
    await buildSite({ ...roots, coreRoot, forceFull: false, fixture: true });
    expect(JSON.parse(readFileSync(join(roots.siteRoot, "data", "gblog-build.json"), "utf8"))).toEqual({
      coreVersion: "1.0.0",
    });
  } finally {
    rmSync(roots.root, { recursive: true, force: true });
  }
});

test("主题 CSS @plugin 只能使用 Core dependency", async () => {
  const roots = fixtureBuild();
  try {
    writeFileSync(
      join(roots.workspaceRoot, "themes", "comic", "styles", "layout.css"),
      '@plugin "./caller-plugin.js";',
      "utf8",
    );
    await expect(
      buildSite({ ...roots, coreRoot, forceFull: true, fixture: true }),
    ).rejects.toThrow("@plugin 必须来自 Core dependencies");
  } finally {
    rmSync(roots.root, { recursive: true, force: true });
  }
});

test("主题 CSS @plugin 必须使用引号", async () => {
  const roots = fixtureBuild();
  try {
    writeFileSync(
      join(roots.workspaceRoot, "themes", "comic", "styles", "layout.css"),
      "@plugin xis-numberx;",
      "utf8",
    );
    await expect(
      buildSite({ ...roots, coreRoot, forceFull: true, fixture: true }),
    ).rejects.toThrow("@plugin 必须使用引号");
  } finally {
    rmSync(roots.root, { recursive: true, force: true });
  }
});

test("主题 CSS 不得加载 @config", async () => {
  const roots = fixtureBuild();
  try {
    const marker = join(roots.root, "executed.txt");
    writeFileSync(
      join(roots.workspaceRoot, "tailwind.config.js"),
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "executed")`,
      "utf8",
    );
    writeFileSync(
      join(roots.workspaceRoot, "themes", "comic", "styles", "layout.css"),
      '@config "./tailwind.config.js";',
      "utf8",
    );
    await expect(
      buildSite({ ...roots, coreRoot, forceFull: true, fixture: true }),
    ).rejects.toThrow("不得声明 @config");
    expect(existsSync(marker)).toBe(false);
  } finally {
    rmSync(roots.root, { recursive: true, force: true });
  }
});

test("连续 full 保留 nested theme image", async () => {
  const roots = fixtureBuild();
  try {
    await buildSite({ ...roots, coreRoot, forceFull: true, fixture: true });
    await buildSite({ ...roots, coreRoot, forceFull: true, fixture: true });
    expect(existsSync(join(roots.siteRoot, "icons", "logo.svg"))).toBe(true);
  } finally {
    rmSync(roots.root, { recursive: true, force: true });
  }
});

test("app.css 越界 symlink 不写根外且失效 Core metadata", async () => {
  const roots = fixtureBuild();
  const outside = temp();
  try {
    await buildSite({ ...roots, coreRoot, forceFull: true, fixture: true });
    rmSync(join(roots.siteRoot, "app.css"));
    let linked = false;
    try {
      symlinkSync(join(outside, "app.css"), join(roots.siteRoot, "app.css"), "file");
      linked = true;
    } catch {
      // Windows 权限或文件系统不支持符号链接时跳过该分支.
    }
    if (linked) {
      const env = ["GITHUB_EVENT_PATH", "DIFF_BASE", "DIFF_HEAD"].map((name) => [name, process.env[name]] as const);
      for (const [name] of env) delete process.env[name];
      try {
        await expect(
          buildSite({ ...roots, coreRoot, forceFull: false }),
        ).rejects.toThrow("路径 realpath 越界");
      } finally {
        for (const [name, value] of env) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
      expect(existsSync(join(outside, "app.css"))).toBe(false);
      expect(existsSync(join(roots.siteRoot, "data", "gblog-build.json"))).toBe(false);
    }
  } finally {
    rmSync(roots.root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("fixture CLI 清理独占 tempRoot", async () => {
  const runnerTemp = temp();
  const before = process.env.RUNNER_TEMP;
  process.env.RUNNER_TEMP = runnerTemp;
  try {
    await main(["--fixture"]);
    expect(readdirSync(runnerTemp)).toEqual([]);
  } finally {
    if (before === undefined) delete process.env.RUNNER_TEMP;
    else process.env.RUNNER_TEMP = before;
    rmSync(runnerTemp, { recursive: true, force: true });
  }
});
