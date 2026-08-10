import type { GitHubAttachmentResolutionRule } from "../domain/types.ts";
import { parseFragment } from "parse5";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

const CANONICAL_USER_ATTACHMENT_PATH =
  new RegExp("^/user-attachments/assets/" + UUID + "$", "i");

const PRIVATE_USER_IMAGES_PATH =
  new RegExp("^/\\d+/\\d+-" + UUID + "\\.(png|jpe?g|gif|webp|bmp|svg)$", "i");

const CANONICAL_UUID_PATH = new RegExp("^/user-attachments/assets/(" + UUID + ")$", "i");
const SIGNED_UUID_PATH = new RegExp(
  "^/\\d+/\\d+-(" + UUID + ")\\.(?:png|jpe?g|gif|webp|bmp|svg)$",
  "i",
);

type HtmlNode = {
  tagName?: string;
  attrs?: { name: string; value: string }[];
  childNodes?: HtmlNode[];
};

export const GITHUB_PRIVATE_ATTACHMENT_VERIFICATION = {
  verificationRepo: "night2049/gblog-private-demo",
  issueNumber: 3,
  capturedAt: "2026-07-05T03:00:00+08:00",
  canonicalUrlShape: "https://github.com/user-attachments/assets/<uuid>",
  signedUrlShape:
    "https://private-user-images.githubusercontent.com/<owner-id>/<asset-id>-<uuid>.<ext>?jwt=<redacted>",
  signedUrlSamples: [
    {
      source: "GitHub REST body_html for sandbox issue #3",
      capturedAt: "2026-07-05T03:00:00+08:00",
      host: "private-user-images.githubusercontent.com",
      path: "/120214987/614857368-<uuid>.png",
      queryParam: "jwt",
      contentTypeHint: "image/png",
    },
    {
      source: "GitHub Web UI open-image copied URL",
      capturedAt: "2026-07-05T03:59:05+08:00",
      host: "private-user-images.githubusercontent.com",
      path: "/69810127/614133415-726e1b6d-46bb-4982-a863-840618e8ed10.jpg",
      queryParam: "jwt",
      contentTypeHint: "image/jpeg",
      jwtIssuer: "github.com",
      jwtAudience: "raw.githubusercontent.com",
      jwtNotBeforeUtc: "2026-07-04T19:59:05.000Z",
      jwtExpiresUtc: "2026-07-04T20:04:05.000Z",
    },
  ],
  markdownApiStatus: 200,
  signedAnonymousStatus: 200,
} as const;

export function createGitHubIssueAttachmentResolutionRules(
  contentRepo: string,
): GitHubAttachmentResolutionRule[] {
  return [
    {
      sourceRepo: contentRepo,
      canonicalHost: "github.com",
      canonicalPathPattern: CANONICAL_USER_ATTACHMENT_PATH,
      signedHost: "private-user-images.githubusercontent.com",
      signedPathPattern: PRIVATE_USER_IMAGES_PATH,
      signedQueryParam: "jwt",
      evidence: GITHUB_PRIVATE_ATTACHMENT_VERIFICATION,
    },
  ];
}

export function canonicalAttachmentUuid(
  rawUrl: string,
  rule: GitHubAttachmentResolutionRule,
): string | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== rule.canonicalHost ||
    url.port ||
    url.search ||
    url.hash
  )
    return null;
  rule.canonicalPathPattern.lastIndex = 0;
  if (!rule.canonicalPathPattern.test(url.pathname)) return null;
  return CANONICAL_UUID_PATH.exec(url.pathname)?.[1]?.toLowerCase() ?? null;
}

export function verifiedSignedAttachment(
  rawUrl: string,
  rule: GitHubAttachmentResolutionRule,
): { uuid: string; url: string } | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== rule.signedHost ||
    url.port ||
    url.hash ||
    !url.searchParams.get(rule.signedQueryParam)
  )
    return null;
  rule.signedPathPattern.lastIndex = 0;
  if (!rule.signedPathPattern.test(url.pathname)) return null;
  const uuid = SIGNED_UUID_PATH.exec(url.pathname)?.[1]?.toLowerCase();
  return uuid ? { uuid, url: url.toString() } : null;
}

export function buildPrivateAttachmentMap(
  bodyHtml: string | null | undefined,
  repo: string,
  rules: readonly GitHubAttachmentResolutionRule[],
): Map<string, string> {
  const out = new Map<string, string>();
  if (!bodyHtml) return out;
  const root = parseFragment(bodyHtml) as HtmlNode;
  const visit = (node: HtmlNode): void => {
    if (node.tagName?.toLowerCase() === "img") {
      const src = node.attrs?.find((attr) => attr.name.toLowerCase() === "src")?.value;
      if (src) {
        for (const rule of rules) {
          if (rule.sourceRepo !== repo) continue;
          const signed = verifiedSignedAttachment(src, rule);
          if (signed && !out.has(signed.uuid)) out.set(signed.uuid, signed.url);
        }
      }
    }
    for (const child of node.childNodes ?? []) visit(child);
  };
  visit(root);
  return out;
}
