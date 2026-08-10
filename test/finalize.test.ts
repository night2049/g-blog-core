import { test, expect, describe } from "bun:test";
import { finalizeContent } from "../src/domain/finalize.ts";
import { hashLocalImage, hashUrl } from "../src/domain/imageService.ts";
import { memFileStore } from "./fakes.ts";
import type { ImageDownloader, RemoteImageDownloader } from "../src/domain/types.ts";

// reader: 按 relSrc 返回字节; 远程 downloader: 按 url 返回字节. 未命中 null.
function reader(map: Record<string, { bytes: Uint8Array; ext: string; width?: number; height?: number }>): ImageDownloader {
  return {
    download: async (s) => {
      const hit = map[s];
      return hit ? { ...hit, sourceBytes: hit.bytes, sourceExt: hit.ext } : null;
    },
  };
}

function remoteReader(
  map: Record<string, { bytes: Uint8Array; ext: string; width?: number; height?: number }>,
): RemoteImageDownloader {
  return {
    resolve: (url) => ({ kind: "download", url, cacheUrl: url }),
    download: async (url) => map[url] ?? null,
  };
}

describe("finalizeContent (本地图通道扩展)", () => {
  const imgDir = "post/nid";
  const relPrefix = "nid/";
  const bytes = new Uint8Array([1, 2, 3]);

  test("传 localImages 时本地相对图进管线并改写 + 补尺寸", async () => {
    const fs = memFileStore();
    const localImages = reader({
      "img/a.png": { bytes, ext: "png", width: 300, height: 150 },
    });
    const { html } = await finalizeContent('<img src="img/a.png">', {
      fs,
      imgDir,
      relPrefix,
      localImages,
    });
    const name = `${hashLocalImage(bytes, "png")}.png`;
    expect(html).toContain(`src="${relPrefix}${name}"`);
    expect(html).toContain('width="300"');
    expect(html).toContain('height="150"');
    expect(fs.dumpBytes()[`${imgDir}/${name}`]).toEqual(bytes);
  });

  test("不传 localImages 时本地相对图 no-op (原样保留)", async () => {
    const fs = memFileStore();
    const { html } = await finalizeContent('<img src="img/a.png">', {
      fs,
      imgDir,
      relPrefix,
    });
    expect(html).toContain('src="img/a.png"'); // 未改写
    expect(Object.keys(fs.dumpBytes()).length).toBe(0);
  });

  test("本地图先行: 远程图改写产物不被本地通道误扫", async () => {
    const fs = memFileStore();
    const localImages = reader({ "local/a.png": { bytes, ext: "png" } });
    const images = remoteReader({ "https://x/r.png": { bytes, ext: "png" } });
    const { html } = await finalizeContent(
      '<img src="local/a.png"><img src="https://x/r.png">',
      { fs, imgDir, relPrefix, localImages, images },
    );
    expect(html).toContain(`src="${relPrefix}${hashLocalImage(bytes, "png")}.png"`);
    expect(html).toContain(`src="${relPrefix}${hashUrl("https://x/r.png")}.png"`);
  });
});

describe("finalizeContent (assets 透传, 供 full 孤儿回收)", () => {
  const imgDir = "post/nid";
  const relPrefix = "nid/";
  const bytes = new Uint8Array([1, 2, 3]);

  test("本地图落盘路径进 assets", async () => {
    const fs = memFileStore();
    const localImages = reader({ "img/a.png": { bytes, ext: "png" } });
    const { assets } = await finalizeContent('<img src="img/a.png">', {
      fs,
      imgDir,
      relPrefix,
      localImages,
    });
    expect(assets).toContain(`${imgDir}/${hashLocalImage(bytes, "png")}.png`);
  });

  test("远程图与本地图 assets 合并", async () => {
    const fs = memFileStore();
    const localImages = reader({ "local/a.png": { bytes, ext: "png" } });
    const images = remoteReader({ "https://x/r.png": { bytes, ext: "png" } });
    const { assets } = await finalizeContent(
      '<img src="local/a.png"><img src="https://x/r.png">',
      { fs, imgDir, relPrefix, localImages, images },
    );
    expect(assets).toContain(`${imgDir}/${hashLocalImage(bytes, "png")}.png`);
    expect(assets).toContain(`${imgDir}/${hashUrl("https://x/r.png")}.png`);
    expect(assets.length).toBe(2);
  });

  test("判存命中也计入 assets (复用图不会被当孤儿误删)", async () => {
    const fs = memFileStore();
    const name = `${hashLocalImage(bytes, "png")}.png`;
    fs.writeBytes(`${imgDir}/${name}`, bytes); // 预置: 模拟上次已下载
    const localImages = reader({ "img/a.png": { bytes, ext: "png" } });
    const { assets } = await finalizeContent('<img src="img/a.png">', {
      fs,
      imgDir,
      relPrefix,
      localImages,
    });
    expect(assets).toContain(`${imgDir}/${name}`); // 命中跳过下载, 仍记入
  });
});

describe("finalizeContent sanitizer 与远程来源上下文", () => {
  const imgDir = "post/nid";
  const relPrefix = "nid/";

  test("highlighter 后执行 sanitizer, 保留 KaTeX/highlight 必要结构并移除危险内容", async () => {
    const fs = memFileStore();
    const { html } = await finalizeContent(
      '<pre><code class="language-ts">const x = 1</code></pre><span class="katex"><math><semantics><mrow><mi>x</mi></mrow><annotation encoding="application/x-tex">x</annotation></semantics></math></span><script>alert(1)</script><img src="x.png" onerror="alert(2)"><a href="javascript:alert(3)">bad</a>',
      {
        fs,
        imgDir,
        relPrefix,
        highlighter: {
          highlight: (input) =>
            input.replace(
              "const",
              '<span class="hljs-keyword">const</span>',
            ),
        },
      },
    );
    expect(html).toContain('class="hljs-keyword"');
    expect(html).toContain('class="katex"');
    expect(html).toContain("<math>");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("javascript:");
  });

  test("把 imageSource 透传给远程 downloader", async () => {
    const fs = memFileStore();
    const source = { kind: "github-issue" as const, repo: "owner/repo", issueNumber: 3 };
    const seen: unknown[] = [];
    const images: RemoteImageDownloader = {
      resolve: (url) => ({ kind: "download", url, cacheUrl: url }),
      download: async (_url, imageSource) => {
        seen.push(imageSource);
        return { bytes: new Uint8Array([1]), ext: "png" };
      },
    };
    await finalizeContent('<img src="https://x/a.png">', {
      fs,
      imgDir,
      relPrefix,
      images,
      imageSource: source,
    });
    expect(seen).toEqual([source]);
  });

  test("Signed URL 在公开内容收尾前被拒绝", async () => {
    await expect(
      finalizeContent('<a href="https://x/a?jwt=top-secret">原图</a>', {
        fs: memFileStore(),
        imgDir,
        relPrefix,
      }),
    ).rejects.toThrow("可能泄露凭据");
  });

  test("只有 verified download 决策的 img[src] 可穿过 sanitizer 并立即本地化", async () => {
    const signed =
      "https://private-user-images.githubusercontent.com/1/2-d3455b90-f94f-4013-a00a-ebaff090635e.png?jwt=top-secret";
    const canonical =
      "https://github.com/user-attachments/assets/d3455b90-f94f-4013-a00a-ebaff090635e";
    const images: RemoteImageDownloader = {
      resolve: () => ({ kind: "download", url: signed, cacheUrl: canonical }),
      download: async () => ({ bytes: new Uint8Array([1]), ext: "png" }),
    };
    const { html } = await finalizeContent(`<img src="${signed}">`, {
      fs: memFileStore(),
      imgDir,
      relPrefix,
      images,
      imageSource: { kind: "github-issue", repo: "owner/repo", issueNumber: 3 },
    });
    expect(html).not.toContain("jwt=");
    expect(html).toContain(`${relPrefix}${hashUrl(canonical)}.png`);
  });

  test("verified signed URL 下载失败回退 canonical，不泄漏 JWT", async () => {
    const signed =
      "https://private-user-images.githubusercontent.com/1/2-d3455b90-f94f-4013-a00a-ebaff090635e.png?jwt=top-secret";
    const canonical =
      "https://github.com/user-attachments/assets/d3455b90-f94f-4013-a00a-ebaff090635e";
    const images: RemoteImageDownloader = {
      resolve: () => ({ kind: "download", url: signed, cacheUrl: canonical }),
      download: async () => null,
    };

    const { html } = await finalizeContent(`<img src="${signed}">`, {
      fs: memFileStore(),
      imgDir,
      relPrefix,
      images,
      imageSource: { kind: "github-issue", repo: "owner/repo", issueNumber: 3 },
    });

    expect(html).toContain(canonical);
    expect(html).not.toContain("private-user-images");
    expect(html).not.toContain("jwt=");
  });
});
