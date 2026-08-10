import { test, expect } from "bun:test";
import { createGitHubApi } from "../../src/infra/githubApi.ts";

function jsonRes(data: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => data,
  } as unknown as Response;
}

test("listIssues 过滤 pull_request 并映射", async () => {
  const fakeFetch = (async () =>
    jsonRes([
      {
        node_id: "I_1",
        number: 1,
        title: "a",
        body: "",
        state: "open",
        labels: [],
        created_at: "c",
        updated_at: "u",
      },
      {
        node_id: "PR_1",
        number: 2,
        title: "pr",
        state: "open",
        labels: [],
        created_at: "c",
        updated_at: "u",
        pull_request: {},
      },
    ])) as unknown as typeof fetch;
  const r = await createGitHubApi("token", fakeFetch).listIssues("owner/repo", {
    state: "open",
    labels: "published",
  });
  expect(r.length).toBe(1);
  expect(r[0]!.node_id).toBe("I_1");
});

test("listIssues 分页合并两页", async () => {
  const page1 = Array.from({ length: 100 }, (_v, i) => ({
    node_id: "I_" + i,
    number: i,
    title: "t",
    body: "",
    state: "open",
    labels: [],
    created_at: "c",
    updated_at: "u",
  }));
  const page2 = [
    {
      node_id: "I_x",
      number: 999,
      title: "t",
      body: "",
      state: "open",
      labels: [],
      created_at: "c",
      updated_at: "u",
    },
  ];
  let call = 0;
  const fakeFetch = (async () =>
    jsonRes(call++ === 0 ? page1 : page2)) as unknown as typeof fetch;
  const r = await createGitHubApi("token", fakeFetch).listIssues("owner/repo", {
    state: "open",
    labels: "published",
  });
  expect(r.length).toBe(101);
  expect(call).toBe(2);
});

test("includeBodyHtml 使用 full+json 并映射 body_html；public 保持默认 media type", async () => {
  const accepts: string[] = [];
  const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string>;
    accepts.push(headers.Accept!);
    return jsonRes([
      {
        node_id: "I_html",
        number: 3,
        title: "t",
        body: "raw",
        body_html: '<p><img src="https://x/a.png"></p>',
        state: "open",
        labels: [],
        created_at: "c",
        updated_at: "u",
      },
    ]);
  }) as typeof fetch;

  const privateIssues = await createGitHubApi("token", fakeFetch, true).listIssues(
    "owner/repo",
    { state: "open", labels: "published" },
  );
  const publicIssues = await createGitHubApi("token", fakeFetch).listIssues("owner/repo", {
    state: "open",
    labels: "published",
  });
  expect(privateIssues[0]!.body_html).toContain("<img");
  expect(publicIssues[0]!.body_html).toContain("<img");
  expect(accepts).toEqual([
    "application/vnd.github.full+json",
    "application/vnd.github+json",
  ]);
});

test("listIssues 非数组响应抛错", async () => {
  const fakeFetch = (async () => jsonRes({ message: "bad" })) as unknown as typeof fetch;
  await expect(
    createGitHubApi("token", fakeFetch).listIssues("owner/repo", {
      state: "open",
      labels: "published",
    }),
  ).rejects.toThrow("不是数组");
});
