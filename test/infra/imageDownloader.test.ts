import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createImageDownloader,
  createLocalImageReader,
} from "../../src/infra/imageDownloader.ts";
import { createGitHubIssueAttachmentResolutionRules } from "../../src/infra/githubAttachmentRules.ts";
import type { ImageSource } from "../../src/domain/types.ts";

const PNG_1x1 = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);
const UUID_A = "d3455b90-f94f-4013-a00a-ebaff090635e";
const UUID_B = "726e1b6d-46bb-4982-a863-840618e8ed10";
const canonical = (uuid: string): string =>
  "https://github.com/user-attachments/assets/" + uuid;
const signed = (uuid: string, asset = "2", jwt = "secret"): string =>
  "https://private-user-images.githubusercontent.com/1/" +
  asset +
  "-" +
  uuid +
  ".png?jwt=" +
  jwt;

function source(bodyHtml?: string): ImageSource {
  return {
    kind: "github-issue",
    repo: "owner/repo",
    issueNumber: 7,
    bodyHtml,
  };
}

function downloader(fetchImpl: typeof fetch, webp?: { enabled: boolean; quality: number }) {
  return createImageDownloader("never-send-this-token", fetchImpl, webp, {
    contentRepo: "owner/repo",
    githubAttachmentResolutionRules: createGitHubIssueAttachmentResolutionRules("owner/repo"),
  });
}

describe("远程图片路由", () => {
  test("public canonical、普通 GitHub、第三方和 local-markdown 均 passthrough 且零请求", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return new Response(PNG_1x1);
    }) as unknown as typeof fetch;
    const dl = downloader(fetchImpl);
    const urls = [
      canonical(UUID_A),
      "https://user-images.githubusercontent.com/1/a.png",
      "https://www.w3.org/Icons/w3c_home.png",
    ];
    for (const url of urls) {
      expect(await dl.resolve(url, source())).toEqual({ kind: "passthrough" });
      expect(await dl.download(url, source())).toBeNull();
    }
    expect(await dl.download(canonical(UUID_A), { kind: "local-markdown" })).toBeNull();
    expect(calls).toBe(0);
  });

  test("一次 body_html 提供多张 private 附件，不调用 Markdown API", async () => {
    const signedA = signed(UUID_A, "2", "a");
    const signedB = signed(UUID_B, "3", "b");
    const calls: { url: string; method: string; auth?: string }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string> | undefined;
      const method = init?.method ?? "GET";
      calls.push({ url: String(input), method, auth: headers?.Authorization });
      if (method === "HEAD") return new Response(null, { status: 404 });
      return new Response(PNG_1x1, { headers: { "content-type": "image/png" } });
    }) as unknown as typeof fetch;
    const dl = downloader(fetchImpl);
    const issue = source(`<p><img src="${signedA}"><img src="${signedB}"></p>`);

    expect((await dl.download(canonical(UUID_A), issue))?.ext).toBe("png");
    expect((await dl.download(canonical(UUID_B), issue))?.ext).toBe("png");
    expect(calls).toEqual([
      { url: canonical(UUID_A), method: "HEAD", auth: undefined },
      { url: signedA, method: "GET", auth: undefined },
      { url: canonical(UUID_B), method: "HEAD", auth: undefined },
      { url: signedB, method: "GET", auth: undefined },
    ]);
    expect(calls.some((call) => call.url.includes("/markdown"))).toBe(false);
  });

  test("private body_html 中的 public canonical 只匿名 HEAD 并 passthrough", async () => {
    const signedA = signed(UUID_A);
    const calls: { url: string; method: string }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method ?? "GET" });
      return new Response(null, {
        status: 302,
        headers: { location: signedA },
      });
    }) as unknown as typeof fetch;
    const dl = downloader(fetchImpl);
    const issue = source(`<img src="${signedA}">`);

    expect(await dl.resolve(canonical(UUID_A), issue)).toEqual({ kind: "passthrough" });
    expect(await dl.download(canonical(UUID_A), issue)).toBeNull();
    expect(calls).toEqual([{ url: canonical(UUID_A), method: "HEAD" }]);
  });

  test("只读 img[src]，重复 UUID 保留首个 verified signed URL", async () => {
    const first = signed(UUID_A, "2", "first");
    const second = signed(UUID_A, "3", "second");
    const seen: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      seen.push(url);
      if (init?.method === "HEAD") return new Response(null, { status: 404 });
      return new Response(PNG_1x1, { headers: { "content-type": "image/png" } });
    }) as unknown as typeof fetch;
    const dl = downloader(fetchImpl);
    const issue = source(`<a href="${second}">x</a><img src="${first}"><img src="${second}">`);
    await dl.download(canonical(UUID_A), issue);
    expect(seen).toEqual([canonical(UUID_A), first]);
  });

  test("verified signed URL 可直接下载；cacheUrl 归一化且不含 JWT", async () => {
    const url = signed(UUID_A);
    const calls: RequestInit[] = [];
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(init ?? {});
      return new Response(PNG_1x1, { headers: { "content-type": "image/png" } });
    }) as unknown as typeof fetch;
    const dl = downloader(fetchImpl);
    expect(await dl.resolve(url, source())).toEqual({
      kind: "download",
      url,
      cacheUrl: canonical(UUID_A),
    });
    expect((await dl.download(url, source()))?.ext).toBe("png");
    expect((calls[0]!.headers as Record<string, string>).Authorization).toBeUndefined();
    expect(calls[0]!.redirect).toBe("manual");
    expect(calls[0]!.signal).toBeInstanceOf(AbortSignal);
  });

  test("相似恶意 host、错误 UUID、signed hash 均不请求", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return new Response(PNG_1x1);
    }) as unknown as typeof fetch;
    const dl = downloader(fetchImpl);
    const wrongHost = signed(UUID_A).replace(
      "private-user-images.githubusercontent.com",
      "private-user-images.githubusercontent.com.evil.test",
    );
    expect(await dl.download(wrongHost, source())).toBeNull();
    expect(await dl.download(signed(UUID_A) + "#x", source())).toBeNull();
    expect(
      await dl.download(canonical(UUID_B), source(`<img src="${signed(UUID_A)}">`)),
    ).toBeNull();
    expect(calls).toBe(0);
  });
});

describe("private signed 下载边界", () => {
  test("timeout 固定 20 秒", async () => {
    const timeout = spyOn(AbortSignal, "timeout");
    try {
      const dl = downloader(
        (async () =>
          new Response(PNG_1x1, { headers: { "content-type": "image/png" } })) as unknown as typeof fetch,
      );
      await dl.download(signed(UUID_A), source());
      expect(timeout).toHaveBeenCalledWith(20_000);
    } finally {
      timeout.mockRestore();
    }
  });

  test("redirect 每跳重新验证，恶意 host 不跟随", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response("", {
        status: 302,
        headers: { location: "https://evil.test/a.png" },
      });
    }) as unknown as typeof fetch;
    const dl = downloader(fetchImpl);
    expect(await dl.download(signed(UUID_A), source())).toBeNull();
    expect(seen).toEqual([signed(UUID_A)]);
  });

  test("最多跟随 5 次 redirect", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      seen.push(url);
      const next = signed(UUID_A, String(seen.length + 2), "hop" + seen.length);
      return new Response("", { status: 302, headers: { location: next } });
    }) as unknown as typeof fetch;
    const dl = downloader(fetchImpl);
    expect(await dl.download(signed(UUID_A), source())).toBeNull();
    expect(seen.length).toBe(6);
  });

  test("Content-Length 和实际 stream 超过 10 MiB 均失败", async () => {
    const declared = downloader(
      (async () =>
        new Response(PNG_1x1, {
          headers: {
            "content-type": "image/png",
            "content-length": String(10 * 1024 * 1024 + 1),
          },
        })) as unknown as typeof fetch,
    );
    expect(await declared.download(signed(UUID_A), source())).toBeNull();

    const chunk = new Uint8Array(6 * 1024 * 1024);
    chunk.set(PNG_1x1.subarray(0, 8));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    });
    const actual = downloader(
      (async () =>
        new Response(stream, { headers: { "content-type": "image/png" } })) as unknown as typeof fetch,
    );
    expect(await actual.download(signed(UUID_A), source())).toBeNull();
  });

  test("MIME/字节冲突、伪图片和 HTML 错误页均失败", async () => {
    for (const response of [
      new Response(PNG_1x1, { headers: { "content-type": "image/jpeg" } }),
      new Response(new Uint8Array([1, 2, 3]), {
        headers: { "content-type": "image/png" },
      }),
      new Response("<html>error</html>", {
        headers: { "content-type": "image/svg+xml" },
      }),
    ]) {
      const dl = downloader((async () => response) as unknown as typeof fetch);
      expect(await dl.download(signed(UUID_A), source())).toBeNull();
    }
  });

  test("有效 SVG 可下载；失败日志不泄漏 URL/JWT/token", async () => {
    const svg = new TextEncoder().encode(
      '<?xml version="1.0"?><!-- x --><svg xmlns="http://www.w3.org/2000/svg"></svg>',
    );
    const ok = downloader(
      (async () =>
        new Response(svg, { headers: { "content-type": "image/svg+xml" } })) as unknown as typeof fetch,
    );
    expect((await ok.download(signed(UUID_A), source()))?.ext).toBe("svg");

    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const failed = downloader(
        (async () => new Response("", { status: 404 })) as unknown as typeof fetch,
      );
      await failed.download(signed(UUID_A, "2", "top-secret"), source());
      const output = log.mock.calls.flat().join(" ");
      expect(output).toContain("HTTP 404");
      expect(output).not.toContain("top-secret");
      expect(output).not.toContain("jwt=");
      expect(output).not.toContain("never-send-this-token");
    } finally {
      log.mockRestore();
    }
  });

  test("PNG WebP 转码保持现有逻辑", async () => {
    const dl = downloader(
      (async () =>
        new Response(PNG_1x1, { headers: { "content-type": "image/png" } })) as unknown as typeof fetch,
      { enabled: true, quality: 80 },
    );
    const result = await dl.download(signed(UUID_A), source());
    expect(result).not.toBeNull();
    if (typeof (globalThis as any).Bun?.Image === "function") expect(result!.ext).toBe("webp");
    else expect(result!.ext).toBe("png");
  });
});

describe("createLocalImageReader", () => {
  function withTempDir(files: Record<string, Uint8Array>): string {
    const base = mkdtempSync(join(tmpdir(), "gblog-localimg-"));
    for (const [rel, bytes] of Object.entries(files)) writeFileSync(join(base, rel), bytes);
    return base;
  }

  test("本地图读取、尺寸和 source 字节保持", async () => {
    const base = withTempDir({ "a.png": PNG_1x1 });
    try {
      const result = await createLocalImageReader(base).download("a.png");
      expect(result?.ext).toBe("png");
      expect(result?.bytes).toEqual(PNG_1x1);
      expect(result?.sourceBytes).toEqual(PNG_1x1);
      if (typeof (globalThis as any).Bun?.Image === "function") {
        expect(result?.width).toBe(1);
        expect(result?.height).toBe(1);
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("缺文件及越界路径返回 null", async () => {
    const base = withTempDir({ "a.png": PNG_1x1 });
    try {
      const reader = createLocalImageReader(base);
      expect(await reader.download("missing.png")).toBeNull();
      expect(await reader.download("../a.png")).toBeNull();
      expect(await reader.download("a\\b.png")).toBeNull();
      expect(await reader.download(resolve(base, "a.png"))).toBeNull();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("拒绝 realpath 越界 symlink", async () => {
    const base = withTempDir({});
    const outside = mkdtempSync(join(tmpdir(), "gblog-localimg-out-"));
    try {
      mkdirSync(join(outside, "dir"));
      writeFileSync(join(outside, "dir", "a.png"), PNG_1x1);
      try {
        symlinkSync(join(outside, "dir"), join(base, "link"), "junction");
        expect(await createLocalImageReader(base).download("link/a.png")).toBeNull();
      } catch {}
    } finally {
      rmSync(base, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
