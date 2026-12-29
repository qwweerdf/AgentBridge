// Shared adapter helpers. Ported from session-migrate formats/common.py (MIT).

const PORTABLE_IMAGE_MEDIA_TYPES = new Set(["image/gif", "image/jpeg", "image/png", "image/webp"]);
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

export function str(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

export function isObj(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function obj(value: unknown): Record<string, any> {
  return isObj(value) ? { ...value } : {};
}

export function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item === "string") parts.push(item);
      else if (isObj(item) && typeof item.text === "string") parts.push(item.text);
    }
    return parts.filter((p) => p).join("\n");
  }
  return "";
}

function validBase64(value: string | undefined): boolean {
  return !!value && value.length % 4 === 0 && BASE64_RE.test(value);
}

function validRemoteImageUrl(value: string): boolean {
  return value.startsWith("https://") || value.startsWith("http://");
}

export function imageUrlFromClaudeSource(value: unknown): string | undefined {
  if (!isObj(value)) return undefined;
  const sourceType = str(value.type);
  if (sourceType === "base64") {
    const mediaType = str(value.media_type);
    const data = str(value.data);
    if (mediaType && PORTABLE_IMAGE_MEDIA_TYPES.has(mediaType) && validBase64(data)) {
      return `data:${mediaType};base64,${data}`;
    }
  }
  if (sourceType === "url") {
    const url = str(value.url);
    return url && validRemoteImageUrl(url) ? url : undefined;
  }
  return undefined;
}

export function claudeSourceFromImageUrl(value: unknown): Record<string, string> | undefined {
  const imageUrl = str(value);
  if (!imageUrl) return undefined;
  if (imageUrl.startsWith("data:")) {
    const comma = imageUrl.indexOf(",");
    if (comma > 0) {
      const header = imageUrl.slice(0, comma);
      const data = imageUrl.slice(comma + 1);
      if (header.startsWith("data:") && header.endsWith(";base64") && data) {
        const mediaType = header.slice("data:".length, -";base64".length);
        if (PORTABLE_IMAGE_MEDIA_TYPES.has(mediaType) && validBase64(data)) {
          return { type: "base64", media_type: mediaType, data };
        }
      }
    }
    return undefined;
  }
  return validRemoteImageUrl(imageUrl) ? { type: "url", url: imageUrl } : undefined;
}

export function validRfc3339(value: unknown): string | undefined {
  const ts = str(value);
  if (!ts || !ts.includes("T")) return undefined;
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(ts)) return undefined;
  return Number.isNaN(Date.parse(ts)) ? undefined : ts;
}

export function utcNow(): string {
  return new Date().toISOString();
}
