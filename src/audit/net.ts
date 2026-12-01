import { isIP } from "node:net";

/**
 * Address and URL rules for public fetching (SEC04, AUD-M04-02, DBSEC-11).
 * Only global unicast addresses are allowed. Everything private, loopback,
 * link-local (including cloud metadata 169.254.169.254), shared, reserved,
 * documentation, multicast, and every IPv6 form that embeds IPv4 is checked
 * or denied.
 */

const V4_BLOCKS: [string, number][] = [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + broadcast
];

function v4ToInt(ip: string): number {
  return ip.split(".").reduce((n, o) => n * 256 + Number(o), 0);
}

export function isPublicIPv4(ip: string): boolean {
  if (isIP(ip) !== 4) return false;
  const n = v4ToInt(ip);
  for (const [base, bits] of V4_BLOCKS) {
    const size = 2 ** (32 - bits);
    const start = v4ToInt(base);
    if (n >= start && n < start + size) return false;
  }
  return true;
}

/** Expands an IPv6 address to 8 groups of 16-bit numbers. */
function v6Groups(ip: string): number[] | null {
  let s = ip.toLowerCase();
  const zone = s.indexOf("%");
  if (zone >= 0) return null; // zone IDs are link-local by definition
  // Embedded dotted IPv4 tail, e.g. ::ffff:1.2.3.4
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dotted) {
    if (isIP(dotted[1]!) !== 4) return null;
    const n = v4ToInt(dotted[1]!);
    s = s.slice(0, -dotted[1]!.length) + `${((n >>> 16) & 0xffff).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) => (part ? part.split(":").map((h) => parseInt(h, 16)) : []);
  const head = parse(halves[0]!);
  const tail = halves.length === 2 ? parse(halves[1]!) : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array(Math.max(fill, 0)).fill(0), ...tail];
  if (groups.length !== 8 || groups.some((g) => Number.isNaN(g) || g < 0 || g > 0xffff)) return null;
  return groups;
}

const embeddedV4 = (g: number[], hi: number, lo: number) =>
  `${g[hi]! >> 8}.${g[hi]! & 255}.${g[lo]! >> 8}.${g[lo]! & 255}`;

export function isPublicIPv6(ip: string): boolean {
  if (isIP(ip) !== 6) return false;
  const g = v6Groups(ip);
  if (!g) return false;
  const all0 = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  // IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d -> judge the IPv4 part.
  if (all0(0, 5) && g[5] === 0xffff) return isPublicIPv4(embeddedV4(g, 6, 7));
  if (all0(0, 6)) return false; // ::, ::1 and deprecated IPv4-compatible
  // NAT64 64:ff9b::/96 -> judge the IPv4 part. 64:ff9b:1::/48 local-use -> deny.
  if (g[0] === 0x64 && g[1] === 0xff9b) return all0(2, 6) ? isPublicIPv4(embeddedV4(g, 6, 7)) : false;
  // 6to4 2002::/16 embeds an IPv4 address in groups 1-2.
  if (g[0] === 0x2002) return isPublicIPv4(embeddedV4(g, 1, 2));
  if ((g[0]! & 0xe000) !== 0x2000) return false; // only 2000::/3 is global unicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // documentation
  if (g[0] === 0x2001 && g[1]! < 0x0200) return false; // 2001::/23 IETF special purpose, incl. Teredo 2001::/32
  if (g[0] === 0x3fff && g[1]! < 0x1000) return false; // 3fff::/20 documentation
  return true;
}

export function isPublicAddress(ip: string): boolean {
  return isPublicIPv4(ip) || isPublicIPv6(ip);
}

/** Hosts that must never be fetched, including every subdomain. */
export const BLOCKED_HOSTS = ["tampawebsiteservices.com"] as const;

export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

/**
 * Normalizes a URL for an L01 public review page: http(s) only, default ports,
 * no credentials, a real domain name (no IP literals, no single-label or local
 * names), no query string or fragment (they can carry personal or session data).
 */
export function checkPublicUrl(raw: string, opts: { allowedPorts?: string[] } = {}): UrlCheck {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return { ok: false, reason: "not a valid URL" };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, reason: "only http and https are allowed" };
  if (u.username || u.password) return { ok: false, reason: "URLs with credentials are not allowed" };
  const ports = opts.allowedPorts ?? [""];
  if (!ports.includes(u.port)) return { ok: false, reason: "only the default web ports are allowed" };
  const host = u.hostname.replace(/\.$/, "").toLowerCase();
  if (isIP(host.replace(/^\[|\]$/g, ""))) return { ok: false, reason: "IP addresses are not allowed; use the business's domain name" };
  if (!host.includes(".") || /\.(local|localhost|internal|lan|home|corp|intranet|arpa|test|example|invalid|onion)$/.test(host)) {
    return { ok: false, reason: "not a public domain name" };
  }
  if (BLOCKED_HOSTS.some((b) => host === b || host.endsWith(`.${b}`))) {
    return { ok: false, reason: "this site is excluded from reviews" };
  }
  u.hostname = host;
  u.search = "";
  u.hash = "";
  return { ok: true, url: u };
}

/** Same review scope: same host, or the www/apex counterpart. Scheme may only stay or upgrade to https. */
export function sameScope(from: URL, to: URL): boolean {
  const bare = (h: string) => h.replace(/^www\./, "");
  if (bare(from.hostname) !== bare(to.hostname)) return false;
  if (from.protocol === "https:" && to.protocol === "http:") return false;
  return true;
}
