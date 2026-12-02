import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { Readable } from "node:stream";
import { checkPublicUrl, isPublicAddress, sameScope } from "./net";

/**
 * Bounded, read-only public page fetcher for L01 reviews (M0-04 candidate limits).
 * - Every hop: URL rules, DNS resolution, every resolved address must be public,
 *   and the connection is pinned to the checked address (no DNS rebinding window).
 * - Redirects followed by hand (max 5), each one re-checked; leaving the review
 *   scope stops with a coverage gap instead of following.
 * - Decoded body capped at 2 MB (decompression counted), 15 s deadline including body.
 * - GET only. No cookies are sent or kept, no credentials, no forms, no scripts.
 */

export const LIMITS = { maxRedirects: 5, maxBytes: 2 * 1024 * 1024, deadlineMs: 15_000 } as const;
export const USER_AGENT = "TWS-Command-Center-L01-Review/0.1 (internal public website review; read-only)";
const HTML_TYPES = ["text/html", "application/xhtml+xml"];

export interface Hop {
  url: string;
  address?: string;
  status?: number;
  location?: string;
}

export interface FetchResult {
  outcome: "ok" | "blocked" | "out_of_scope" | "failed";
  requestedUrl: string;
  finalUrl: string | null;
  fetchedAt: string;
  hops: Hop[];
  httpStatus: number | null;
  contentType: string | null;
  bytes: number;
  truncated: boolean;
  sha256: string | null;
  body: string | null;
  reason: string | null;
}

/** Test-only seams. Production callers never pass these. */
export interface FetchOverrides {
  resolve?: (host: string) => Promise<{ address: string; family: number }[]>;
  isAllowedAddress?: (ip: string) => boolean;
  allowedPorts?: string[];
  limits?: Partial<Record<keyof typeof LIMITS, number>>;
}

const defaultResolve = (host: string) => dnsLookup(host, { all: true, verbatim: true });

export async function fetchPublicPage(rawUrl: string, o: FetchOverrides = {}): Promise<FetchResult> {
  return fetchBounded(rawUrl, o, HTML_TYPES, "not an HTML page");
}

/**
 * Read a site's robots.txt with the same safety rules as a page. Missing or
 * unreadable robots.txt means no restrictions were published (RFC 9309).
 * Same-scope redirects only; capped at 512 KB.
 */
export async function fetchRobotsTxt(origin: string, o: FetchOverrides = {}): Promise<FetchResult> {
  let url: string;
  try {
    url = new URL("/robots.txt", origin).toString();
  } catch {
    url = "invalid:";
  }
  return fetchBounded(url, { ...o, limits: { maxBytes: 512 * 1024, ...o.limits } }, ["text/plain"], "not a plain text file");
}

async function fetchBounded(rawUrl: string, o: FetchOverrides, types: string[], typeError: string): Promise<FetchResult> {
  const limits = { ...LIMITS, ...o.limits };
  const resolve = o.resolve ?? defaultResolve;
  const allowed = o.isAllowedAddress ?? isPublicAddress;
  const started = Date.now();
  const result: FetchResult = {
    outcome: "failed",
    requestedUrl: rawUrl,
    finalUrl: null,
    fetchedAt: new Date(started).toISOString(),
    hops: [],
    httpStatus: null,
    contentType: null,
    bytes: 0,
    truncated: false,
    sha256: null,
    body: null,
    reason: null,
  };
  const stop = (outcome: FetchResult["outcome"], reason: string) => ({ ...result, outcome, reason });

  const first = checkPublicUrl(rawUrl, { allowedPorts: o.allowedPorts });
  if (!first.ok) return stop("blocked", first.reason);
  result.requestedUrl = first.url.toString();
  let current = first.url;

  for (let hop = 0; hop <= limits.maxRedirects; hop++) {
    const remaining = limits.deadlineMs - (Date.now() - started);
    if (remaining <= 0) return stop("failed", "time limit reached");

    let addresses: { address: string; family: number }[];
    try {
      addresses = await withTimeout(resolve(current.hostname), remaining, "DNS lookup timed out");
    } catch (e) {
      return stop("failed", `could not resolve ${current.hostname}: ${(e as Error).message}`);
    }
    if (addresses.length === 0) return stop("failed", "no addresses");
    // Every address must be public; otherwise a later reconnect could land on a private one.
    const bad = addresses.find((a) => !allowed(a.address));
    if (bad) return stop("blocked", `${current.hostname} resolves to a non-public address`);
    const pinned = addresses[0]!;
    const h: Hop = { url: current.toString(), address: pinned.address };
    result.hops.push(h);

    let res: http.IncomingMessage;
    try {
      res = await request(current, pinned, Math.max(remaining, 1), types.join(","));
    } catch (e) {
      return stop("failed", (e as Error).message);
    }
    h.status = res.statusCode ?? 0;

    if (h.status >= 300 && h.status < 400 && res.headers.location) {
      res.resume();
      h.location = res.headers.location;
      if (hop === limits.maxRedirects) return stop("failed", "too many redirects");
      let next: URL;
      try {
        next = new URL(res.headers.location, current);
      } catch {
        return stop("failed", "invalid redirect");
      }
      const checked = checkPublicUrl(next.toString(), { allowedPorts: o.allowedPorts });
      if (!checked.ok) return stop("blocked", `redirect refused: ${checked.reason}`);
      if (!sameScope(current, checked.url)) {
        result.finalUrl = checked.url.toString();
        return stop("out_of_scope", `redirects to ${checked.url.origin}, outside the review scope`);
      }
      current = checked.url;
      continue;
    }

    result.httpStatus = h.status;
    result.finalUrl = current.toString();
    const type = String(res.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    result.contentType = type || null;
    if (h.status < 200 || h.status >= 300) {
      res.resume();
      return stop("failed", `HTTP ${h.status}`);
    }
    if (!types.includes(type)) {
      res.resume();
      return stop("failed", `${typeError} (${type || "no content type"})`);
    }
    try {
      const { buf, truncated } = await readBounded(res, limits.maxBytes, limits.deadlineMs - (Date.now() - started));
      result.bytes = buf.byteLength;
      result.truncated = truncated;
      result.sha256 = createHash("sha256").update(buf).digest("hex");
      result.body = buf.toString("utf8");
      return { ...result, outcome: "ok", reason: truncated ? `page larger than ${limits.maxBytes} bytes; only the first part was read` : null };
    } catch (e) {
      return stop("failed", (e as Error).message);
    }
  }
  return stop("failed", "too many redirects");
}

function request(url: URL, pinned: { address: string; family: number }, timeoutMs: number, accept: string): Promise<http.IncomingMessage> {
  const lib = url.protocol === "https:" ? https : http;
  // Pin the connection to the address that was checked. TLS still verifies the hostname.
  const lookup: LookupFunction = (_host, options, cb) => {
    if ((options as { all?: boolean }).all) {
      (cb as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [pinned]);
    } else cb(null, pinned.address, pinned.family);
  };
  return new Promise((resolveReq, rejectReq) => {
    const req = lib.request(
      url,
      {
        method: "GET",
        lookup,
        agent: false,
        headers: {
          "user-agent": USER_AGENT,
          accept,
          "accept-encoding": "gzip, deflate, br",
          "accept-language": "en-US,en;q=0.8",
        },
        timeout: timeoutMs,
      },
      resolveReq,
    );
    req.on("timeout", () => req.destroy(new Error("time limit reached")));
    req.on("error", rejectReq);
    req.end();
  });
}

/** Reads and decompresses at most maxBytes of decoded body before the deadline. */
function readBounded(res: http.IncomingMessage, maxBytes: number, deadlineMs: number): Promise<{ buf: Buffer; truncated: boolean }> {
  const enc = String(res.headers["content-encoding"] ?? "").toLowerCase();
  let stream: Readable = res;
  if (enc === "gzip" || enc === "x-gzip") stream = res.pipe(createGunzip());
  else if (enc === "deflate") stream = res.pipe(createInflate());
  else if (enc === "br") stream = res.pipe(createBrotliDecompress());
  else if (enc && enc !== "identity") return Promise.reject(new Error(`unsupported content encoding ${enc}`));

  return new Promise((done, fail) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let finished = false;
    const finish = (truncated: boolean) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      res.destroy();
      if (stream !== res) stream.destroy();
      done({ buf: Buffer.concat(chunks), truncated });
    };
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      res.destroy();
      if (stream !== res) stream.destroy();
      fail(new Error("time limit reached while reading the page"));
    }, Math.max(deadlineMs, 1));
    stream.on("data", (c: Buffer) => {
      if (finished) return;
      const room = maxBytes - total;
      if (c.byteLength >= room) {
        chunks.push(c.subarray(0, room));
        total += room;
        finish(true);
        return;
      }
      chunks.push(c);
      total += c.byteLength;
    });
    stream.on("end", () => finish(false));
    stream.on("error", (e) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      fail(new Error(`could not read the page: ${e.message}`));
    });
  });
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((ok, fail) => {
    const t = setTimeout(() => fail(new Error(message)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        ok(v);
      },
      (e) => {
        clearTimeout(t);
        fail(e);
      },
    );
  });
}

/**
 * robots.txt check for our user agent or "*". Missing robots.txt (4xx) means
 * allowed; an unreachable one (5xx/network) means "unknown", and the caller
 * treats unknown as not allowed.
 */
export function robotsAllows(robotsTxt: string, path: string, agent = "TWS-Command-Center-L01-Review"): boolean {
  const groups: { agents: string[]; rules: { allow: boolean; path: string }[] }[] = [];
  let cur: (typeof groups)[number] | null = null;
  let lastWasAgent = false;
  for (const raw of robotsTxt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    const val = m[2]!.trim();
    if (key === "user-agent") {
      if (!cur || !lastWasAgent) {
        cur = { agents: [], rules: [] };
        groups.push(cur);
      }
      cur.agents.push(val.toLowerCase());
      lastWasAgent = true;
    } else if ((key === "allow" || key === "disallow") && cur) {
      lastWasAgent = false;
      if (val !== "" || key === "allow") cur.rules.push({ allow: key === "allow", path: val });
    } else lastWasAgent = false;
  }
  const mine = groups.filter((g) => g.agents.some((a) => a !== "*" && agent.toLowerCase().startsWith(a)));
  const chosen = mine.length ? mine : groups.filter((g) => g.agents.includes("*"));
  const rules = chosen.flatMap((g) => g.rules).filter((r) => r.path !== "" && matchesRobotsPath(path, r.path));
  if (!rules.length) return true;
  // Longest match wins; on a tie, allow wins.
  rules.sort((a, b) => b.path.length - a.path.length || Number(b.allow) - Number(a.allow));
  return rules[0]!.allow;
}

function matchesRobotsPath(path: string, pattern: string): boolean {
  const anchored = pattern.endsWith("$");
  const body = (anchored ? pattern.slice(0, -1) : pattern).replace(/[.+?^{}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${body}${anchored ? "$" : ""}`).test(path);
}
