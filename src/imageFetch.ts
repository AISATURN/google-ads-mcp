/**
 * Safe server-side download of caller-supplied image URLs.
 *
 * On the remote HTTP deployment the caller is a (scoped) user, not the server
 * owner, so a URL argument must not let them make this server reach internal
 * addresses (cloud metadata, localhost, private networks), hang the function,
 * or exhaust its memory. Every hop — including redirects — is resolved and
 * checked against private/reserved ranges, the whole download has a timeout,
 * and the body is capped at Google Ads' image size limit.
 */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/** Google Ads rejects image assets larger than 5 MB. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 3;

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, octet) => (acc << 8) + Number(octet), 0) >>> 0;
}

const BLOCKED_V4: Array<[string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

function isBlockedV4(ip: string): boolean {
  const value = ipv4ToInt(ip);
  return BLOCKED_V4.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (value & mask) === (ipv4ToInt(base) & mask);
  });
}

/** True when an IP address is loopback, private, link-local or otherwise not publicly routable. */
export function isBlockedAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return isBlockedV4(ip);
  if (family !== 6) return true;
  const lower = ip.toLowerCase();
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isBlockedV4(mapped[1]);
  if (lower === "::" || lower === "::1") return true;
  const first = parseInt(lower.split(":")[0] || "0", 16);
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid image URL: ${raw}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`Image URL must use http(s): ${raw}`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
  if (addresses.length === 0 || addresses.some(isBlockedAddress)) {
    throw new Error(`Image URL points to a private or reserved address and was refused: ${raw}`);
  }
  return url;
}

/**
 * Downloads an image from a public URL with SSRF, timeout and size protection.
 * Throws an Error with a user-readable message on any failure.
 */
export async function fetchPublicImage(rawUrl: string): Promise<Buffer> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let current = rawUrl;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const url = await assertPublicUrl(current);
      const res = await fetch(url, { redirect: "manual", signal });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        if (!location) throw new Error(`Redirect without a Location header from ${current}`);
        current = new URL(location, url).toString();
        continue;
      }
      if (!res.ok) throw new Error(`Failed to download image (${res.status} ${res.statusText}) from ${rawUrl}`);

      const declared = Number(res.headers.get("content-length") ?? "0");
      if (declared > MAX_IMAGE_BYTES) {
        throw new Error(`Image is larger than 5 MB (${declared} bytes): ${rawUrl}`);
      }
      if (!res.body) throw new Error(`Downloaded image is empty: ${rawUrl}`);

      const chunks: Uint8Array[] = [];
      let total = 0;
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_IMAGE_BYTES) {
          await reader.cancel();
          throw new Error(`Image is larger than 5 MB: ${rawUrl}`);
        }
        chunks.push(value);
      }
      if (total === 0) throw new Error(`Downloaded image is empty: ${rawUrl}`);
      return Buffer.concat(chunks);
    }
    throw new Error(`Too many redirects while downloading ${rawUrl}`);
  } catch (error) {
    if (signal.aborted) throw new Error(`Timed out after ${TIMEOUT_MS / 1000}s downloading ${rawUrl}`);
    throw error;
  }
}
