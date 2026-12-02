import http from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fetchPublicPage, fetchRobotsTxt, robotsAllows, USER_AGENT, type FetchOverrides } from "@/audit/fetch";
import { checkPublicUrl, isPublicAddress, isPublicIPv4, isPublicIPv6, sameScope } from "@/audit/net";

// SEC04, AUD-M04-01/02, DBSEC-11/12. Synthetic fixture server only; no real sites are contacted.

describe("public address rules", () => {
  it.each([
    ["8.8.8.8", true],
    ["172.32.0.1", true],
    ["10.1.2.3", false],
    ["127.0.0.1", false],
    ["169.254.169.254", false],
    ["100.64.1.1", false],
    ["172.16.5.5", false],
    ["192.168.1.1", false],
    ["0.0.0.0", false],
    ["198.18.0.1", false],
    ["224.0.0.1", false],
    ["255.255.255.255", false],
    ["192.0.2.10", false],
  ])("IPv4 %s public=%s", (ip, ok) => expect(isPublicIPv4(ip)).toBe(ok));

  it.each([
    ["2606:4700::1111", true],
    ["::ffff:8.8.8.8", true],
    ["64:ff9b::808:808", true],
    ["::1", false],
    ["::", false],
    ["::ffff:127.0.0.1", false],
    ["::ffff:7f00:1", false],
    ["::ffff:169.254.169.254", false],
    ["64:ff9b::a9fe:a9fe", false],
    ["2002:7f00:1::1", false],
    ["2001:0:4136:e378::1", false],
    ["2001:db8::1", false],
    ["fe80::1", false],
    ["fe80::1%eth0", false],
    ["fc00::1", false],
    ["fd12:3456::1", false],
    ["ff02::1", false],
  ])("IPv6 %s public=%s", (ip, ok) => expect(isPublicIPv6(ip)).toBe(ok));

  it("garbage is never public", () => {
    for (const s of ["", "localhost", "1.2.3", "::g", "999.1.1.1"]) expect(isPublicAddress(s)).toBe(false);
  });
});

describe("URL rules", () => {
  it.each([
    ["ftp://example.com/", "only http and https"],
    ["http://user:pw@example.com/", "credentials"],
    ["http://example.com:8080/", "default web ports"],
    ["http://127.0.0.1/", "IP addresses"],
    ["http://[::1]/", "IP addresses"],
    ["http://localhost/", "public domain"],
    ["http://intranet/", "public domain"],
    ["http://printer.local/", "public domain"],
    ["http://site.test/", "public domain"],
    ["https://tampawebsiteservices.com/", "excluded"],
    ["https://www.tampawebsiteservices.com/contact", "excluded"],
    ["https://audit.tampawebsiteservices.com/", "excluded"],
    ["javascript:alert(1)", "only http and https"],
    ["not a url", "valid URL"],
  ])("%s is refused", (url, reason) => {
    const r = checkPublicUrl(url);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain(reason);
  });

  it("strips query strings and fragments, lowercases the host", () => {
    const r = checkPublicUrl("https://Example.COM./services?email=a@b.com&token=x#top");
    expect(r.ok && r.url.toString()).toBe("https://example.com/services");
  });

  it("scope is the same host or its www counterpart; never a downgrade to http", () => {
    const u = (s: string) => new URL(s);
    expect(sameScope(u("http://example.com/"), u("https://www.example.com/a"))).toBe(true);
    expect(sameScope(u("https://example.com/"), u("http://example.com/"))).toBe(false);
    expect(sameScope(u("https://example.com/"), u("https://evil.com/"))).toBe(false);
    expect(sameScope(u("https://example.com/"), u("https://example.com.evil.com/"))).toBe(false);
  });
});

describe("robots.txt", () => {
  const txt = `User-agent: *\nDisallow: /private\nAllow: /private/ok\n\nUser-agent: TWS-Command-Center-L01-Review\nDisallow: /no-tws\n`;
  it("uses our own group when present, longest match wins", () => {
    expect(robotsAllows(txt, "/no-tws/page")).toBe(false);
    expect(robotsAllows(txt, "/private")).toBe(true); // our group has no /private rule
    expect(robotsAllows(`User-agent: *\nDisallow: /private\nAllow: /private/ok`, "/private/ok/x")).toBe(true);
    expect(robotsAllows(`User-agent: *\nDisallow: /private\nAllow: /private/ok`, "/private/no")).toBe(false);
    expect(robotsAllows(`User-agent: *\nDisallow: /`, "/")).toBe(false);
    expect(robotsAllows(`User-agent: *\nDisallow:`, "/")).toBe(true);
    expect(robotsAllows(`User-agent: *\nDisallow: /*.pdf$`, "/a/b.pdf")).toBe(false);
    expect(robotsAllows("", "/anything")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Fixture server. Hostnames are mapped to 127.0.0.1 by a test resolver, and
// loopback is allowed ONLY through the test override, never by default.
// ---------------------------------------------------------------------------
type Seen = { host: string; path: string; headers: http.IncomingHttpHeaders; method: string };
let server: http.Server;
let port = "";
const seen: Seen[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const host = String(req.headers.host).split(":")[0]!;
    const path = req.url ?? "/";
    seen.push({ host, path, headers: req.headers, method: req.method ?? "" });
    const html = (body: string, extra: Record<string, string> = {}) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...extra });
      res.end(body);
    };
    if (path === "/robots.txt") {
      if (host.startsWith("html-robots")) return html("<html>not robots</html>");
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      return res.end("User-agent: *\nDisallow: /private\n");
    }
    if (path === "/ok") return html("<html><title>Synthetic Plumbing</title></html>");
    if (path === "/redirect-same") {
      res.writeHead(301, { location: `http://www.fixture-a.example.com:${port}/ok`, "set-cookie": "sid=secret" });
      return res.end();
    }
    if (path === "/redirect-away") {
      res.writeHead(302, { location: `http://other-site.example.net:${port}/ok` });
      return res.end();
    }
    if (path === "/redirect-private") {
      res.writeHead(302, { location: `http://internal-host.example.com:${port}/ok` });
      return res.end();
    }
    if (path === "/loop") {
      res.writeHead(302, { location: "/loop" });
      return res.end();
    }
    if (path === "/big") return html("x".repeat(50_000));
    if (path === "/bomb") {
      res.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip" });
      return res.end(gzipSync(Buffer.alloc(5_000_000, 0x61)));
    }
    if (path === "/slow") {
      res.writeHead(200, { "content-type": "text/html" });
      res.write("<html>");
      return; // never ends
    }
    if (path === "/pdf") {
      res.writeHead(200, { "content-type": "application/pdf" });
      return res.end("%PDF");
    }
    res.writeHead(404, { "content-type": "text/html" });
    res.end("not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = String((server.address() as AddressInfo).port);
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

let resolveCalls = 0;
const dns: Record<string, string[]> = {
  "fixture-a.example.com": ["127.0.0.1"],
  "www.fixture-a.example.com": ["127.0.0.1"],
  "other-site.example.net": ["127.0.0.1"],
  "internal-host.example.com": ["10.0.0.5"],
  "mixed.example.com": ["127.0.0.1", "192.168.0.9"],
  "html-robots.example.com": ["127.0.0.1"],
};
const o = (extra: Partial<FetchOverrides> = {}): FetchOverrides => ({
  resolve: async (h) => {
    resolveCalls++;
    return (dns[h] ?? []).map((address) => ({ address, family: 4 }));
  },
  isAllowedAddress: (ip) => ip === "127.0.0.1", // test-only: the fixture server is on loopback
  allowedPorts: [port],
  ...extra,
});
const at = (host: string, path: string) => `http://${host}:${port}${path}`;
const hits = (path: string) => seen.filter((s) => s.path === path).length;

describe("fetchPublicPage", () => {
  it("fetches an HTML page with a hash, a read-only GET and our user agent", async () => {
    const r = await fetchPublicPage(at("fixture-a.example.com", "/ok"), o());
    expect(r.outcome).toBe("ok");
    expect(r.body).toContain("Synthetic Plumbing");
    expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
    const last = seen[seen.length - 1]!;
    expect(last.method).toBe("GET");
    expect(last.headers["user-agent"]).toBe(USER_AGENT);
    expect(last.headers.cookie).toBeUndefined();
  });

  it("follows an in-scope redirect, re-checks it, and never sends cookies back", async () => {
    const r = await fetchPublicPage(at("fixture-a.example.com", "/redirect-same"), o());
    expect(r.outcome).toBe("ok");
    expect(r.finalUrl).toBe(at("www.fixture-a.example.com", "/ok"));
    expect(r.hops).toHaveLength(2);
    expect(seen[seen.length - 1]!.headers.cookie).toBeUndefined();
  });

  it("a redirect to another site stops as out of scope without contacting it", async () => {
    const before = seen.filter((s) => s.host === "other-site.example.net").length;
    const r = await fetchPublicPage(at("fixture-a.example.com", "/redirect-away"), o());
    expect(r.outcome).toBe("out_of_scope");
    expect(seen.filter((s) => s.host === "other-site.example.net").length).toBe(before);
  });

  it("a host that resolves to a private address is blocked before connecting", async () => {
    const before = seen.length;
    const r = await fetchPublicPage(at("internal-host.example.com", "/ok"), o());
    expect(r.outcome).toBe("blocked");
    expect(seen.length).toBe(before);
  });

  it("a redirect into a private address is blocked", async () => {
    const r = await fetchPublicPage(at("fixture-a.example.com", "/redirect-private"), o());
    expect(r.outcome).toBe("out_of_scope"); // different host: stops before any lookup
    const sameHostPrivate = await fetchPublicPage(at("mixed.example.com", "/ok"), o());
    expect(sameHostPrivate.outcome).toBe("blocked"); // one public + one private address: refused
  });

  it("resolves once per hop and connects to that exact address (no rebinding window)", async () => {
    resolveCalls = 0;
    let n = 0;
    const flip = o({
      resolve: async () => {
        resolveCalls++;
        n++;
        return [{ address: n === 1 ? "127.0.0.1" : "10.9.9.9", family: 4 }];
      },
    });
    const r = await fetchPublicPage(at("fixture-a.example.com", "/ok"), flip);
    expect(r.outcome).toBe("ok");
    expect(resolveCalls).toBe(1);
    expect(r.hops[0]!.address).toBe("127.0.0.1");
  });

  it("redirect loops stop at the limit", async () => {
    const r = await fetchPublicPage(at("fixture-a.example.com", "/loop"), o());
    expect(r.outcome).toBe("failed");
    expect(r.reason).toContain("too many redirects");
    expect(r.hops).toHaveLength(6);
  });

  it("caps the body size and decompressed size", async () => {
    const big = await fetchPublicPage(at("fixture-a.example.com", "/big"), o({ limits: { maxBytes: 1000 } }));
    expect(big.outcome).toBe("ok");
    expect(big.truncated).toBe(true);
    expect(big.bytes).toBe(1000);
    const bomb = await fetchPublicPage(at("fixture-a.example.com", "/bomb"), o({ limits: { maxBytes: 4096 } }));
    expect(bomb.truncated).toBe(true);
    expect(bomb.bytes).toBe(4096);
  });

  it("enforces the deadline including the body", async () => {
    const t0 = Date.now();
    const r = await fetchPublicPage(at("fixture-a.example.com", "/slow"), o({ limits: { deadlineMs: 400 } }));
    expect(r.outcome).toBe("failed");
    expect(r.reason).toContain("time limit");
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("non-HTML and error responses are failures, not empty pages", async () => {
    expect((await fetchPublicPage(at("fixture-a.example.com", "/pdf"), o())).reason).toContain("not an HTML page");
    const missing = await fetchPublicPage(at("fixture-a.example.com", "/nope"), o());
    expect(missing.outcome).toBe("failed");
    expect(missing.httpStatus).toBe(404);
    expect(missing.body).toBeNull();
  });

  it("refused URLs never reach DNS", async () => {
    resolveCalls = 0;
    for (const u of ["https://tampawebsiteservices.com/", "http://user:pw@fixture-a.example.com/", "http://127.0.0.1/"]) {
      expect((await fetchPublicPage(u, o())).outcome).toBe("blocked");
    }
    expect(resolveCalls).toBe(0);
  });

  it("without the test override, a private resolution is refused by default", async () => {
    const r = await fetchPublicPage(at("internal-host.example.com", "/ok"), { ...o(), isAllowedAddress: undefined });
    expect(r.outcome).toBe("blocked");
    expect(r.hops).toHaveLength(0);
  });

  it("without the test override, loopback is refused by default", async () => {
    const r = await fetchPublicPage(at("fixture-a.example.com", "/ok"), { ...o(), isAllowedAddress: undefined });
    expect(r.outcome).toBe("blocked");
    expect(hits("/ok")).toBeGreaterThan(0); // earlier tests reached it only through the override
  });

  it("reads robots.txt as plain text with the same safety rules", async () => {
    const r = await fetchRobotsTxt(`http://fixture-a.example.com:${port}`, o());
    expect(r.outcome).toBe("ok");
    expect(r.body).toContain("Disallow: /private");
    expect(robotsAllows(r.body!, "/private/page")).toBe(false);
    expect((await fetchRobotsTxt(`http://html-robots.example.com:${port}`, o())).reason).toContain("not a plain text file");
    expect((await fetchRobotsTxt("https://tampawebsiteservices.com", o())).outcome).toBe("blocked");
    expect((await fetchRobotsTxt(`http://internal-host.example.com:${port}`, o())).outcome).toBe("blocked");
    expect((await fetchPublicPage(at("fixture-a.example.com", "/robots.txt"), o())).reason).toContain("not an HTML page");
  });
});
