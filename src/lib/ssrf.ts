import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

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

export class SsrfValidationError extends Error {
  constructor(
    message: string,
    public readonly reason: string,
  ) {
    super(message);
    this.name = "SsrfValidationError";
  }
}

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
  // Convert trailing embedded dotted-quad IPv4 (e.g. ::ffff:127.0.0.1) into two 16-bit groups.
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

export function isPrivateOrReservedIpv6(hostname: string): boolean {
  const groups = expandIpv6Groups(hostname);
  if (!groups) return true;

  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const allZeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;

  // :: unspecified and ::1 loopback
  if (allZeroPrefix && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) {
    return true;
  }
  // ::ffff:0:0/96 IPv4-mapped IPv6
  if (allZeroPrefix && g5 === 0xffff) {
    return isPrivateOrReservedIpv4(ipv4FromTwoGroups(g6, g7));
  }
  // ::ffff:0:0:0/96 IPv4-translated & ::/96 IPv4-compatible deprecated
  if (allZeroPrefix && g5 === 0) {
    return true;
  }
  // 64:ff9b::/96 and 64:ff9b:1::/48 NAT64
  if (g0 === 0x0064 && g1 === 0xff9b) {
    return true;
  }
  // 100::/64 discard prefix
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) {
    return true;
  }
  // 2001:0000::/32 Teredo, 2001:db8::/32 documentation, 2001:10::/28 & 2001:20::/28 ORCHID
  if (
    g0 === 0x2001 &&
    (g1 === 0x0000 || g1 === 0x0db8 || (g1 >= 0x0010 && g1 <= 0x002f))
  ) {
    return true;
  }
  // 2002::/16 6to4 (embeds IPv4 in groups 1 and 2)
  if (g0 === 0x2002) {
    return isPrivateOrReservedIpv4(ipv4FromTwoGroups(g1, g2));
  }
  // fc00::/7 Unique Local Address (fc00..fdff)
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 Link-local & fec0::/10 deprecated site-local
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true;
  // ff00::/8 Multicast
  if ((g0 & 0xff00) === 0xff00) return true;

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

  // Reject single-label intranet hostnames without a public TLD dot (e.g. http://redis:6379)
  // and numeric shorthand hosts that failed IP detection.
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

export async function assertSafePublicUrl(
  rawUrl: string,
  dnsLookup: DnsLookupFn = defaultDnsLookup,
): Promise<URL> {
  const parsed = validatePublicHttpUrl(rawUrl);
  const host = normalizeHost(parsed.hostname);

  if (isIP(host)) {
    return parsed;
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

  return parsed;
}

export type SafeFetchOptions = {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  dnsLookup?: DnsLookupFn;
};

export type SafeFetchResult = {
  url: string;
  status: number;
  contentType: string;
  body: string;
};

export async function safeFetchPublicUrl(
  rawUrl: string,
  options: SafeFetchOptions = {},
): Promise<SafeFetchResult> {
  const timeoutMs = options.timeoutMs ?? 5000;
  const maxBytes = options.maxBytes ?? 256 * 1024;
  const maxRedirects = options.maxRedirects ?? 3;
  const fetchImpl = options.fetchImpl ?? fetch;
  const dnsLookup = options.dnsLookup ?? defaultDnsLookup;

  let currentUrl = rawUrl;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const validated = await assertSafePublicUrl(currentUrl, dnsLookup);
    const response = await fetchImpl(validated.toString(), {
      method: "GET",
      redirect: "manual",
      headers: options.headers,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location || hop === maxRedirects) {
        throw new SsrfValidationError("链接重定向次数过多或目标无效。", "redirect_limit");
      }
      currentUrl = new URL(location, validated).toString();
      continue;
    }

    const declaredLength = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new SsrfValidationError("目标页面体积超过安全上限。", "response_too_large");
    }

    const body = await readResponseBodyBounded(response, maxBytes);
    return {
      url: validated.toString(),
      status: response.status,
      contentType: response.headers.get("content-type") ?? "",
      body,
    };
  }

  throw new SsrfValidationError("链接重定向次数过多。", "redirect_limit");
}

async function readResponseBodyBounded(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new SsrfValidationError("目标页面体积超过安全上限。", "response_too_large");
    }
    return text;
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

  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
}
