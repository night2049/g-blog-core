// GitHub REST 适配器: fetch + Bearer + 分页, 过滤 pull_request. 无业务判断.
import type { GitHubApi, RawIssue } from "../domain/types.ts";
import { mapIssue } from "./eventPayload.ts";

export function createGitHubApi(
  token: string,
  fetchImpl: typeof fetch = fetch,
  includeBodyHtml = false,
): GitHubApi {
  const headers = {
    Authorization: "Bearer " + token,
    Accept: includeBodyHtml
      ? "application/vnd.github.full+json"
      : "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "gblog-builder",
  };
  return {
    async listIssues(repo, opts): Promise<RawIssue[]> {
      const out: RawIssue[] = [];
      let page = 1;
      for (;;) {
        const url =
          "https://api.github.com/repos/" +
          repo +
          "/issues?state=" +
          opts.state +
          "&labels=" +
          encodeURIComponent(opts.labels) +
          "&per_page=100&page=" +
          page;
        const res = await fetchImpl(url, { headers });
        if (!res.ok)
          throw new Error("GitHub 列表请求失败 " + res.status + ": " + url);
        const items: unknown = await res.json();
        if (!Array.isArray(items)) throw new Error("GitHub 列表响应不是数组: " + url);
        if (items.length === 0) break;
        for (const it of items) {
          if (it && typeof it === "object" && "pull_request" in it) continue;
          out.push(mapIssue(it));
        }
        if (items.length < 100) break;
        page += 1;
      }
      return out;
    },
    async getIssueByNumber(repo, num): Promise<RawIssue> {
      const url = "https://api.github.com/repos/" + repo + "/issues/" + num;
      const res = await fetchImpl(url, { headers });
      if (!res.ok)
        throw new Error("GitHub 单项请求失败 " + res.status + ": " + url);
      return mapIssue(await res.json());
    },
  };
}
