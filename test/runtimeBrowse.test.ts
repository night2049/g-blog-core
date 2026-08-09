import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";

function loadBrowse(root = "./", fetchImpl?: any): Window {
  const window = new Window({ url: "https://blog.example.com/index.html" });
  window.document.documentElement.setAttribute("data-root", root);
  window.fetch = (fetchImpl ?? (async () => ({ ok: true, json: async () => ({}) }))) as any;
  const code = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "src", "runtime", "browse.js"),
    "utf8",
  );
  const run = new Function(
    "window",
    "document",
    "location",
    "history",
    "fetch",
    code + "\nwindow.postCard = postCard;",
  );
  run(window, window.document, window.location, window.history, window.fetch);
  return window;
}

describe("runtime browse postCard", () => {
  test("卡片主链接与标签链接不嵌套", () => {
    const window = loadBrowse("./");
    const li = (window as any).postCard({
      url: "post/I_x.html",
      title: "标题",
      date: "2026-06-01T00:00:00.000Z",
      cover: "post/I_x/hero.webp",
      summary: "摘要",
      readingTime: 3,
      words: 1234,
      tags: ["bun", "前端"],
      dirs: ["工程日志", "设计实验"],
    });
    window.document.body.appendChild(li);

    expect(window.document.querySelectorAll(".post-card a .tag-link").length).toBe(0);
    const main = window.document.querySelector(".post-card-main") as unknown as HTMLAnchorElement;
    expect(main).toBeTruthy();
    expect(main.getAttribute("href")).toBe("./post/I_x.html");
    expect(main.querySelector(".post-card-title")?.textContent).toBe("标题");
    expect(main.querySelector(".post-card-cover")?.getAttribute("src")).toBe("./post/I_x/hero.webp");

    const tags = window.document.querySelectorAll(".post-meta .tag-link");
    expect(tags.length).toBe(2);
    expect(tags[0]!.getAttribute("href")).toBe("./tag.html?tag=bun");
    expect(tags[1]!.getAttribute("href")).toBe("./tag.html?tag=%E5%89%8D%E7%AB%AF");

    const dirs = window.document.querySelectorAll(".post-meta .dir-link");
    expect(dirs.length).toBe(2);
    expect(dirs[0]!.getAttribute("href")).toBe("./dir.html?dir=%E5%B7%A5%E7%A8%8B%E6%97%A5%E5%BF%97");
    expect(dirs[1]!.getAttribute("href")).toBe("./dir.html?dir=%E8%AE%BE%E8%AE%A1%E5%AE%9E%E9%AA%8C");
    expect(
      (window.document.querySelector(".post-card-dirs") as unknown as HTMLElement).style.display,
    ).toBe("none");
  });

  test("最小卡片结构稳定", () => {
    const window = loadBrowse("../");
    const li = (window as any).postCard({
      url: "post/I_min.html",
      title: "最小",
      date: "2026-06-02T00:00:00.000Z",
    });
    window.document.body.appendChild(li);

    expect(window.document.querySelector("li > article.post-card")).toBeTruthy();
    expect(window.document.querySelector(".post-card > .post-card-main")).toBeTruthy();
    expect(window.document.querySelector(".post-card > .post-meta")).toBeTruthy();
    expect(window.document.querySelector(".post-card-cover")).toBeNull();
    expect(window.document.querySelector(".post-card-summary")).toBeNull();
    expect(window.document.querySelector(".tag-link")).toBeNull();
    expect(window.document.querySelector(".post-card-main")?.getAttribute("href")).toBe(
      "../post/I_min.html",
    );
  });

  test("loadShard 对中文分类生成可命中字面 slug 文件名的 URL", async () => {
    const requested: string[] = [];
    const window = loadBrowse("./", async (url: string) => {
      requested.push(url);
      return { ok: true, json: async () => [] };
    });

    await (window as any).gblog.loadShard("dir", "设计实验");
    await (window as any).gblog.loadShard("tag", "前端");

    expect(requested[0]).toBe("./data/dir/%25E8%25AE%25BE%25E8%25AE%25A1%25E5%25AE%259E%25E9%25AA%258C.json");
    expect(requested[1]).toBe("./data/tag/%25E5%2589%258D%25E7%25AB%25AF.json");
  });
});
