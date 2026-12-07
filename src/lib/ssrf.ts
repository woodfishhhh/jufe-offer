import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";

const BLOCKED_EXACT_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata",
]);

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".arpa",
  ".localdomain",
];

const CROSS_ORIGIN_STRIPPED_HEADERS = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
]);

export class SsrfValidationError extends Error {
  constructor(
    message: string,
    public readonly reason: string,
  ) {
    super(message);
    this.name = "SsrfValidationError";
  }
}

export type SafeResolvedTarget = {
  url: URL;
  address: string;
  family: 4 | 6;
};

function parseIpv4Octets(hostname: string): [number, number, number, number] | null {
  const parts = hostname.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets as [number, number, number, number];
}

export function isPrivateOrReservedIpv4(hostname: string): boolean {
  const octets = parseIpv4Octets(hostname);
  if (!octets) return true;
  const [a, b, c] = octets;

  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10.0.0.0/8 RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 6to4 relay
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function expandIpv6Groups(raw: string): number[] | null {
  const cleaned = raw.replace(/^\[|\]$/g, "").toLowerCase();
  if (!cleaned || cleaned.includes("%")) return null;

  let ipv6Text = cleaned;
  const lastColon = ipv6Text.lastIndexOf(":");
  if (lastColon !== -1 && ipv6Text.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4Octets(ipv6Text.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    ipv6Text = `${ipv6Text.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = ipv6Text.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const parts = side.split(":");
    const groups: number[] = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      groups.push(Number.parseInt(part, 16));
    }
    return groups;
  };

  const left = parseSide(halves[0] ?? "");
  const right = halves.length === 2 ? parseSide(halves[1] ?? "") : [];
  if (!left || !right) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }

  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function ipv4FromTwoGroups(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * Strict IPv6 allowlist policy: only Global Unicast 2000::/3 is permitted,
 * minus IANA reserved sub-blocks within 2000::/3 (Teredo, Benchmarking, ORCHID,
 * Documentation, and 6to4 embedding non-public IPv4). All non-global ranges
 * (including ::/128, ::1, ::ffff:0:0/96, ::ffff:0:0:0/96, 64:ff9b::/96,
 * 4000::/2, fc00::/7, fe80::/10, ff00::/8) are unconditionally rejected.
 */
export function isPrivateOrReservedIpv6(hostname: string): boolean {
  const groups = expandIpv6Groups(hostname);
  if (!groups) return true;

  const [g0, g1, g2] = groups;

  // Reject everything outside Global Unicast 2000::/3 (2000:: .. 3fff:ffff:...).
  if ((g0 & 0xe000) !== 0x2000) {
    return true;
  }

  // 2001:0000::/32 Teredo
  if (g0 === 0x2001 && g1 === 0x0000) return true;
  // 2001:0002::/48 Benchmarking (RFC 5180)
  if (g0 === 0x2001 && g1 === 0x0002 && g2 === 0x0000) return true;
  // 2001:0010::/28 & 2001:0020::/28 ORCHID / ORCHIDv2
  if (g0 === 0x2001 && g1 >= 0x0010 && g1 <= 0x002f) return true;
  // 2001:0db8::/32 Documentation
  if (g0 === 0x2001 && g1 === 0x0db8) return true;
  // 2002::/16 6to4 (embeds IPv4 in groups 1 and 2)
  if (g0 === 0x2002) {
    return isPrivateOrReservedIpv4(ipv4FromTwoGroups(g1, g2));
  }

  return false;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const cleaned = ip.trim().replace(/^\[|\]$/g, "");
  if (!cleaned || cleaned.includes("%")) return true;
  const version = isIP(cleaned);
  if (version === 4) return isPrivateOrReservedIpv4(cleaned);
  if (version === 6) return isPrivateOrReservedIpv6(cleaned);
  return true;
}

function normalizeHost(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
}

export function validatePublicHttpUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) {
    throw new SsrfValidationError("请输入有效的公开链接。", "invalid_length");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SsrfValidationError("链接格式不正确。", "invalid_url");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SsrfValidationError("仅支持 HTTP 或 HTTPS 链接。", "disallowed_protocol");
  }

  if (parsed.username || parsed.password) {
    throw new SsrfValidationError(
      "链接不能包含账号或密码凭据。",
      "credentials_disallowed",
    );
  }

  const host = normalizeHost(parsed.hostname);
  if (!host || host.includes("%")) {
    throw new SsrfValidationError("链接主机名无效。", "invalid_host");
  }

  if (
    BLOCKED_EXACT_HOSTS.has(host) ||
    BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    throw new SsrfValidationError("不允许访问本地或内网地址。", "blocked_hostname");
  }

  const ipVersion = isIP(host);
  if (ipVersion === 4) {
    if (isPrivateOrReservedIpv4(host)) {
      throw new SsrfValidationError(
        "不允许访问内网、回环或保留 IPv4 地址。",
        "private_ipv4",
      );
    }
    return parsed;
  }

  if (ipVersion === 6 || parsed.hostname.startsWith("[")) {
    if (isPrivateOrReservedIpv6(host)) {
      throw new SsrfValidationError(
        "不允许访问内网、回环或保留 IPv6 地址。",
        "private_ipv6",
      );
    }
    return parsed;
  }

  if (!host.includes(".") || /^\d+$/.test(host)) {
    throw new SsrfValidationError(
      "请填写带公网域名的可访问链接。",
      "non_public_hostname",
    );
  }

  return parsed;
}

export function isPublicHttpUrl(rawUrl: string): boolean {
  try {
    validatePublicHttpUrl(rawUrl);
    return true;
  } catch {
    return false;
  }
}

export type DnsLookupFn = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

const defaultDnsLookup: DnsLookupFn = async (hostname) => {
  const results = await lookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({ address: entry.address, family: entry.family }));
};

/**
 * Validates URL syntax and resolves DNS once, verifying every returned IP is public
 * and returning the pinned (address, family) pair for connection-layer binding.
 */
export async function assertSafePublicUrl(
  rawUrl: string,
  dnsLookup: DnsLookupFn = defaultDnsLookup,
): Promise<SafeResolvedTarget> {
  const parsed = validatePublicHttpUrl(rawUrl);
  const host = normalizeHost(parsed.hostname);

  const literalFamily = isIP(host);
  if (literalFamily === 4 || literalFamily === 6) {
    return { url: parsed, address: host, family: literalFamily };
  }

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await dnsLookup(host);
  } catch {
    throw new SsrfValidationError("无法解析目标域名。", "dns_failed");
  }

  if (addresses.length === 0) {
    throw new SsrfValidationError("目标域名未返回有效地址。", "dns_empty");
  }

  for (const entry of addresses) {
    if (isPrivateOrReservedIp(entry.address)) {
      throw new SsrfValidationError(
        "目标域名解析到了内网或保留地址，已拒绝请求。",
        "dns_private_ip",
      );
    }
  }

  const first = addresses[0]!;
  const family = first.family === 6 || isIP(first.address) === 6 ? 6 : 4;
  return { url: parsed, address: first.address, family };
}

/**
 * Creates a Node socket lookup hook pinned to the single verified (address, family)
 * so the transport never triggers a second OS DNS query (eliminating TOCTOU DNS rebinding).
 */
export function createPinnedLookup(address: string, family: 4 | 6): LookupFunction {
  return ((_hostname: string, options: unknown, callback?: unknown) => {
    const cb = (typeof options === "function" ? options : callback) as (
      err: NodeJS.ErrnoException | null,
      addr: string | Array<{ address: string; family: number }>,
      fam?: number,
    ) => void;
    if (options && typeof options === "object" && "all" in options && options.all) {
      cb(null, [{ address, family }]);
      return;
    }
    cb(null, address, family);
  }) as LookupFunction;
}

function sanitizeHeadersForHop(
  headers: Record<string, string> | undefined,
  sameOrigin: boolean,
): Record<string, string> {
  if (!headers) return {};
  if (sameOrigin) return { ...headers };
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!CROSS_ORIGIN_STRIPPED_HEADERS.has(key.toLowerCase())) {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-encoding",
  "content-length",
  "set-cookie",
]);

function filterSafeResponseHeaders(
  raw: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const lower = key.toLowerCase();
    if (!value || HOP_BY_HOP_RESPONSE_HEADERS.has(lower)) continue;
    safe[lower] = Array.isArray(value) ? value.join(", ") : value;
  }
  return safe;
}

export type PinnedHopResponse = {
  status: number;
  location: string | null;
  contentType: string;
  body: string;
  bodyBuffer?: Buffer;
  responseHeaders?: Record<string, string>;
};

export type PinnedTransportFn = (params: {
  target: SafeResolvedTarget;
  method: "GET" | "HEAD";
  headers: Record<string, string>;
  maxBytes: number;
  signal: AbortSignal;
}) => Promise<PinnedHopResponse>;

const defaultPinnedTransport: PinnedTransportFn = ({
  target,
  method,
  headers,
  maxBytes,
  signal,
}) => {
  return new Promise<PinnedHopResponse>((resolve, reject) => {
    const { url, address, family } = target;
    const isHttps = url.protocol === "https:";
    const hostWithoutBrackets = normalizeHost(url.hostname);
    const transport = isHttps ? https : http;
    const hasAcceptEncoding = Object.keys(headers).some(
      (k) => k.toLowerCase() === "accept-encoding",
    );
    const requestOptions: https.RequestOptions = {
      protocol: url.protocol,
      hostname: hostWithoutBrackets,
      port: url.port ? Number(url.port) : isHttps ? 443 : 80,
      path: `${url.pathname || "/"}${url.search}`,
      method,
      headers: {
        Host: url.host,
        ...(hasAcceptEncoding ? {} : { "Accept-Encoding": "identity" }),
        ...headers,
      },
      agent: false,
      signal,
      lookup: createPinnedLookup(address, family),
      ...(isHttps && isIP(hostWithoutBrackets) === 0
        ? { servername: hostWithoutBrackets }
        : {}),
    };

    const req = transport.request(requestOptions, (res) => {
      const status = res.statusCode ?? 0;
      const locationHeader = res.headers.location;
      const location = Array.isArray(locationHeader)
        ? (locationHeader[0] ?? null)
        : (locationHeader ?? null);
      const contentTypeHeader = res.headers["content-type"];
      const contentType = Array.isArray(contentTypeHeader)
        ? contentTypeHeader.join(", ")
        : (contentTypeHeader ?? "");
      const responseHeaders = filterSafeResponseHeaders(res.headers);

      if (status >= 300 && status < 400) {
        res.resume();
        res.destroy();
        resolve({ status, location, contentType, body: "", responseHeaders });
        return;
      }

      const declaredLength = Number(res.headers["content-length"] ?? "0");
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        res.destroy();
        reject(
          new SsrfValidationError("目标页面体积超过安全上限。", "response_too_large"),
        );
        return;
      }

      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;

      res.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.byteLength;
        if (total > maxBytes) {
          settled = true;
          res.destroy();
          reject(
            new SsrfValidationError("目标页面体积超过安全上限。", "response_too_large"),
          );
          return;
        }
        chunks.push(buf);
      });

      res.on("end", () => {
        if (settled) return;
        settled = true;
        const bodyBuffer = Buffer.concat(chunks);
        resolve({
          status,
          location,
          contentType,
          body: bodyBuffer.toString("utf8"),
          bodyBuffer,
          responseHeaders,
        });
      });

      res.on("error", (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
    });

    req.on("error", reject);
    req.end();
  });
};

export type SafeFetchOptions = {
  method?: "GET" | "HEAD";
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  transport?: PinnedTransportFn;
  dnsLookup?: DnsLookupFn;
};

export type SafeFetchResult = {
  url: string;
  status: number;
  contentType: string;
  body: string;
  bodyBuffer?: Buffer;
  responseHeaders?: Record<string, string>;
};

export async function safeFetchPublicUrl(
  rawUrl: string,
  options: SafeFetchOptions = {},
): Promise<SafeFetchResult> {
  const method = options.method ?? "GET";
  const timeoutMs = options.timeoutMs ?? 5000;
  const maxBytes = options.maxBytes ?? 256 * 1024;
  const maxRedirects = options.maxRedirects ?? 3;
  const dnsLookup = options.dnsLookup ?? defaultDnsLookup;
  // Single shared timeout budget across all redirect hops.
  const totalSignal = AbortSignal.timeout(timeoutMs);

  let currentUrl = rawUrl;
  let initialOrigin: string | null = null;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const resolved = await assertSafePublicUrl(currentUrl, dnsLookup);
    if (initialOrigin === null) {
      initialOrigin = resolved.url.origin;
    }

    const hopHeaders = sanitizeHeadersForHop(
      options.headers,
      resolved.url.origin === initialOrigin,
    );

    if (options.fetchImpl) {
      const response = await options.fetchImpl(resolved.url.toString(), {
        method,
        redirect: "manual",
        headers: hopHeaders,
        signal: totalSignal,
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => undefined);
        if (!location || hop === maxRedirects) {
          throw new SsrfValidationError(
            "链接重定向次数过多或目标无效。",
            "redirect_limit",
          );
        }
        currentUrl = new URL(location, resolved.url).toString();
        continue;
      }

      const declaredLength = Number(response.headers.get("content-length") ?? "0");
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new SsrfValidationError("目标页面体积超过安全上限。", "response_too_large");
      }

      const { body, bodyBuffer } = await readResponseBodyBounded(response, maxBytes);
      const rawHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        rawHeaders[key] = value;
      });
      return {
        url: resolved.url.toString(),
        status: response.status,
        contentType: response.headers.get("content-type") ?? "",
        body,
        bodyBuffer,
        responseHeaders: filterSafeResponseHeaders(rawHeaders),
      };
    }

    const transport = options.transport ?? defaultPinnedTransport;
    const hopResponse = await transport({
      target: resolved,
      method,
      headers: hopHeaders,
      maxBytes,
      signal: totalSignal,
    });

    if (hopResponse.status >= 300 && hopResponse.status < 400) {
      if (!hopResponse.location || hop === maxRedirects) {
        throw new SsrfValidationError("链接重定向次数过多或目标无效。", "redirect_limit");
      }
      currentUrl = new URL(hopResponse.location, resolved.url).toString();
      continue;
    }

    return {
      url: resolved.url.toString(),
      status: hopResponse.status,
      contentType: hopResponse.contentType,
      body: hopResponse.body,
      bodyBuffer: hopResponse.bodyBuffer ?? Buffer.from(hopResponse.body, "utf8"),
      responseHeaders: hopResponse.responseHeaders,
    };
  }

  throw new SsrfValidationError("链接重定向次数过多。", "redirect_limit");
}

async function readResponseBodyBounded(
  response: Response,
  maxBytes: number,
): Promise<{ body: string; bodyBuffer: Buffer }> {
  const reader = response.body?.getReader();
  if (!reader) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new SsrfValidationError("目标页面体积超过安全上限。", "response_too_large");
    }
    return { body: buf.toString("utf8"), bodyBuffer: buf };
  }

  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new SsrfValidationError("目标页面体积超过安全上限。", "response_too_large");
    }
    chunks.push(value);
  }

  const bodyBuffer = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
  return { body: bodyBuffer.toString("utf8"), bodyBuffer };
}
