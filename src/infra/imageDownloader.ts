// 远程图片下载适配器: 仅下载已验证的 private signed 附件，图片请求始终匿名.
// WebP 转码 (可选): JPEG/PNG/BMP 单次解码 -> 同时编码 WebP + 拿输出尺寸; GIF/SVG 跳过原样保留.
// 尺寸: 不转码时用 Bun.Image.metadata() 只读头取宽高 (消 CLS).
import type {
  DownloadedImage,
  GitHubAttachmentResolutionRule,
  ImageAuthPolicy,
  ImageDownloader,
  ImageSource,
  RemoteImageDecision,
  RemoteImageDownloader,
} from "../domain/types.ts";
import { safeResolve } from "./fileStore.ts";
import {
  buildPrivateAttachmentMap,
  canonicalAttachmentUuid,
  verifiedSignedAttachment,
} from "./githubAttachmentRules.ts";

const TYPE_EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/bmp": "bmp",
};

// 可转 WebP 的源格式 (静态光栅图); GIF (可能动图, metadata 不暴露帧信息) 与 SVG (矢量) 不转.
const TRANSCODABLE: ReadonlySet<string> = new Set(["jpg", "jpeg", "png", "bmp"]);
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_TIMEOUT_MS = 20_000;

function extFromUrl(url: string): string | null {
  const m = (url.split("?")[0] ?? "").match(/\.([a-z0-9]{2,5})$/i);
  const ext = m?.[1];
  return ext ? ext.toLowerCase() : null;
}

export interface WebpOption {
  enabled: boolean;
  quality: number; // 1-100
}

interface ResolvedImageAuthPolicy {
  contentRepo: string;
  githubAttachmentResolutionRules: readonly GitHubAttachmentResolutionRule[];
}

export function createImageDownloader(
  // 保留既有函数签名；token 只用于 GitHub API，不得进入图片请求。
  _token?: string,
  fetchImpl: typeof fetch = fetch,
  webp?: WebpOption,
  authPolicy?: ImageAuthPolicy,
): RemoteImageDownloader {
  const policy = normalizeAuthPolicy(authPolicy);
  const attachmentMaps = new Map<string, Map<string, string>>();
  const privateCanonicalChecks = new Map<string, Promise<boolean>>();
  const resolve = (url: string, source?: ImageSource): Promise<RemoteImageDecision> =>
    resolveRemoteImage(
      url,
      source,
      policy,
      attachmentMaps,
      privateCanonicalChecks,
      fetchImpl,
    );
  return {
    resolve,
    async download(url, source) {
      try {
        const decision = await resolve(url, source);
        if (decision.kind === "passthrough") return null;
        const res = await fetchVerifiedSignedImage(decision.url, source, fetchImpl, policy);
        if (!res) return null;
        return await responseToDownloadedImage(res, webp);
      } catch {
        return null;
      }
    },
  };
}

function normalizeAuthPolicy(policy?: ImageAuthPolicy): ResolvedImageAuthPolicy {
  return {
    contentRepo: policy?.contentRepo ?? "",
    githubAttachmentResolutionRules: policy?.githubAttachmentResolutionRules ?? [],
  };
}

async function resolveRemoteImage(
  rawUrl: string,
  source: ImageSource | undefined,
  policy: ResolvedImageAuthPolicy,
  attachmentMaps: Map<string, Map<string, string>>,
  privateCanonicalChecks: Map<string, Promise<boolean>>,
  fetchImpl: typeof fetch,
): Promise<RemoteImageDecision> {
  if (
    source?.kind !== "github-issue" ||
    !policy.contentRepo ||
    source.repo !== policy.contentRepo
  )
    return { kind: "passthrough" };

  for (const rule of policy.githubAttachmentResolutionRules) {
    if (rule.sourceRepo !== source.repo) continue;
    const signed = verifiedSignedAttachment(rawUrl, rule);
    if (signed)
      return {
        kind: "download",
        url: signed.url,
        cacheUrl: "https://github.com/user-attachments/assets/" + signed.uuid,
      };
  }

  const mapKey = source.repo + "\n" + source.issueNumber + "\n" + (source.bodyHtml ?? "");
  let attachments = attachmentMaps.get(mapKey);
  if (!attachments) {
    attachments = buildPrivateAttachmentMap(
      source.bodyHtml,
      source.repo,
      policy.githubAttachmentResolutionRules,
    );
    attachmentMaps.set(mapKey, attachments);
  }
  for (const rule of policy.githubAttachmentResolutionRules) {
    if (rule.sourceRepo !== source.repo) continue;
    const uuid = canonicalAttachmentUuid(rawUrl, rule);
    const url = uuid ? attachments.get(uuid) : undefined;
    if (
      uuid &&
      url &&
      (await isConfirmedPrivateCanonical(rawUrl, fetchImpl, privateCanonicalChecks))
    )
      return {
        kind: "download",
        url,
        cacheUrl: "https://github.com/user-attachments/assets/" + uuid,
      };
  }
  return { kind: "passthrough" };
}

async function isConfirmedPrivateCanonical(
  canonicalUrl: string,
  fetchImpl: typeof fetch,
  cache: Map<string, Promise<boolean>>,
): Promise<boolean> {
  let check = cache.get(canonicalUrl);
  if (!check) {
    check = probePrivateCanonical(canonicalUrl, fetchImpl);
    cache.set(canonicalUrl, check);
  }
  return await check;
}

async function probePrivateCanonical(
  canonicalUrl: string,
  fetchImpl: typeof fetch,
): Promise<boolean> {
  try {
    const res = await fetchImpl(canonicalUrl, {
      method: "HEAD",
      headers: { "User-Agent": "gblog-builder" },
      redirect: "manual",
      signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
    });
    // 实测 public canonical 首跳 302，private canonical 匿名首跳 404。
    // 只把 404 视为确认 private；其它状态和网络失败均保守透传。
    return res.status === 404;
  } catch {
    return false;
  }
}

function matchingSignedRule(
  rawUrl: string,
  source: ImageSource | undefined,
  policy: ResolvedImageAuthPolicy,
): GitHubAttachmentResolutionRule | null {
  if (source?.kind !== "github-issue" || source.repo !== policy.contentRepo) return null;
  for (const rule of policy.githubAttachmentResolutionRules) {
    if (rule.sourceRepo === source.repo && verifiedSignedAttachment(rawUrl, rule)) return rule;
  }
  return null;
}

async function fetchVerifiedSignedImage(
  rawUrl: string,
  source: ImageSource | undefined,
  fetchImpl: typeof fetch,
  policy: ResolvedImageAuthPolicy,
): Promise<Response | null> {
  let current = new URL(rawUrl);
  const seen = new Set<string>();
  for (let hop = 0; hop <= 5; hop++) {
    const key = current.toString();
    if (seen.has(key) || !matchingSignedRule(key, source, policy)) return null;
    seen.add(key);
    const res = await fetchWithHeaders(fetchImpl, key);
    if (res.status >= 200 && res.status < 300) return res;
    const redirect = redirectTarget(res, current);
    if (redirect) {
      current = redirect;
      continue;
    }
    console.log("[图片] 下载 HTTP " + res.status);
    return null;
  }
  return null;
}

async function fetchWithHeaders(
  fetchImpl: typeof fetch,
  url: string,
): Promise<Response> {
  const headers: Record<string, string> = { "User-Agent": "gblog-builder" };
  return await fetchImpl(url, {
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
  });
}

function redirectTarget(res: Response, current: URL): URL | null {
  if (res.status < 300 || res.status >= 400) return null;
  const location = res.headers.get("location");
  if (!location) return null;
  try {
    const next = new URL(location, current);
    if (next.protocol !== "https:") return null;
    return next;
  } catch {
    return null;
  }
}

async function responseToDownloadedImage(
  res: Response,
  webp?: WebpOption,
): Promise<DownloadedImage> {
  const ct = (res.headers.get("content-type") || "")
    .split(";")[0]!
    .trim()
    .toLowerCase();
  const bytes = await readLimitedBytes(res);
  const ext = detectImageExt(bytes);
  if (!ext) throw new Error("图片字节格式无效");
  const declared = TYPE_EXT[ct];
  if (declared && declared !== ext) throw new Error("图片 Content-Type 与字节冲突");
  if (ct && !declared && ct !== "application/octet-stream")
    throw new Error("图片 Content-Type 不受支持");

  // WebP 转码: 仅启用 + 可转码格式; 单次解码出 webp 字节 + 输出尺寸. 失败回退原图.
  if (webp?.enabled && TRANSCODABLE.has(ext)) {
    const t = await transcodeWebp(bytes, webp.quality);
    if (t) return { bytes: t.bytes, ext: "webp", width: t.width, height: t.height };
    console.log("[图片] WebP 转码失败, 保留原格式");
  }
  // 未转码 (跳过/失败/禁用): 读尺寸 (消 CLS), 保留原字节与扩展名.
  const size = await readImageSize(bytes);
  return { bytes, ext, ...size };
}

async function readLimitedBytes(res: Response): Promise<Uint8Array> {
  const rawLength = res.headers.get("content-length");
  if (rawLength) {
    const declared = Number(rawLength);
    if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES)
      throw new Error("图片超过 10 MiB");
  }
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_IMAGE_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error("图片超过 10 MiB");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function detectImageExt(bytes: Uint8Array): string | null {
  const starts = (...values: number[]): boolean => values.every((v, i) => bytes[i] === v);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "png";
  if (starts(0xff, 0xd8, 0xff)) return "jpg";
  const ascii = (start: number, end: number): string =>
    new TextDecoder().decode(bytes.subarray(start, end));
  if (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a") return "gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "webp";
  if (ascii(0, 2) === "BM") return "bmp";
  const text = new TextDecoder().decode(bytes).replace(/^\uFEFF/, "").trimStart();
  if (/^(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg(?:\s|>)/i.test(text)) return "svg";
  return null;
}

/**
 * 本地相对图片读取适配器: 以 baseDir 为基准解析正文里的相对图片路径, 用 Bun.file 读字节.
 * 复用本文件私有 transcodeWebp/readImageSize, 与远程图同构 (实现 ImageDownloader 端口, 无需新端口).
 * 缺文件: 先 exists() 判存, 为假返回 null (Bun.file().bytes() 对缺文件抛 ENOENT, 不可依赖其返回空).
 * @param baseDir 相对图片解析基准 (= 该篇 md 文件所在目录)
 * @param webp    WebP 转码选项 (与远程图同款); 不传/禁用则保留原格式
 */
export function createLocalImageReader(
  baseDir: string,
  webp?: WebpOption,
): ImageDownloader {
  return {
    async download(relSrc) {
      try {
        const abs = safeResolve(baseDir, relSrc);
        // 先判存: Bun.file().bytes() 对缺文件抛 ENOENT, 故不可依赖其返回空.
        if (!(await Bun.file(abs).exists())) {
          console.log("[本地图] 文件不存在, 保留原链接: " + relSrc);
          return null;
        }
        const bytes = await Bun.file(abs).bytes();
        const ext = extFromUrl(relSrc) || "bin";

        // WebP 转码: 仅启用 + 可转码格式; 失败回退原图.
        if (webp?.enabled && TRANSCODABLE.has(ext)) {
          const t = await transcodeWebp(bytes, webp.quality);
          if (t)
            return {
              bytes: t.bytes,
              ext: "webp",
              width: t.width,
              height: t.height,
              sourceBytes: bytes,
              sourceExt: ext,
            };
          console.log("[本地图] WebP 转码失败, 保留原格式: " + relSrc);
        }
        const size = await readImageSize(bytes);
        return { bytes, ext, ...size, sourceBytes: bytes, sourceExt: ext };
      } catch {
        return null; // 读盘/解码异常: 保留原链接.
      }
    },
  };
}

// 单次解码: 编码 WebP 终结后, img.width/height 反映输出尺寸 (= 输入尺寸, 未缩放). 见 Bun.Image 文档.
// 守卫: 旧 Bun/不可用/坏图/不支持格式 (HEIC/AVIF on Linux 等) 返回 null, 调用方回退原图.
async function transcodeWebp(
  bytes: Uint8Array,
  quality: number,
): Promise<{ bytes: Uint8Array; width?: number; height?: number } | null> {
  // @ts-ignore - Bun.Image 于 v1.3.14 引入, @types/bun 可能尚未覆盖.
  if (typeof Bun === "undefined" || typeof Bun.Image !== "function") return null;
  try {
    // @ts-ignore - 见上.
    const img = new Bun.Image(bytes);
    const out = await img.webp({ quality }).bytes();
    const width = typeof img.width === "number" && img.width > 0 ? img.width : undefined;
    const height = typeof img.height === "number" && img.height > 0 ? img.height : undefined;
    return { bytes: out as Uint8Array, width, height };
  } catch {
    return null; // 坏图/不支持: 回退原图.
  }
}

// 只读图片头取宽高 (消 CLS 用). 用 Bun 内置 Bun.Image.metadata() (v1.3.14+), 传字节不传路径.
// 守卫: 旧 Bun/坏图/不支持格式仅返回空对象, 绝不抛错中断下载.
async function readImageSize(
  bytes: Uint8Array,
): Promise<{ width?: number; height?: number }> {
  // @ts-ignore - Bun.Image 于 v1.3.14 引入, @types/bun 可能尚未覆盖.
  if (typeof Bun === "undefined" || typeof Bun.Image !== "function") return {};
  try {
    // @ts-ignore - 见上.
    const meta = await new Bun.Image(bytes).metadata();
    if (typeof meta?.width === "number" && typeof meta?.height === "number")
      return { width: meta.width, height: meta.height };
    return {};
  } catch {
    return {}; // 坏图/不支持格式: 跳过尺寸, 不影响图片本体落盘.
  }
}
