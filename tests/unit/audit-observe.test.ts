import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { decodeEntities, extractPage, normalizePhone, type PageFacts } from "@/audit/extract";
import type { FetchResult } from "@/audit/fetch";
import { buildObservations, type Observation, type SampledPage } from "@/audit/observe";

// M4-3 page reader and observations. Synthetic fixtures only (tests/fixtures/sites).

const dir = fileURLToPath(new URL("../fixtures/sites/", import.meta.url));
const html = (name: string) => readFileSync(dir + name + ".html", "utf8");

function okPage(name: string, url = `https://www.${name}.example.com/`, extra: Partial<FetchResult> = {}): SampledPage & { facts: PageFacts } {
  const body = html(name);
  const fetch: FetchResult = {
    outcome: "ok",
    requestedUrl: url,
    finalUrl: url,
    fetchedAt: "2026-12-01T00:00:00.000Z",
    hops: [{ url, address: "203.0.113.10", status: 200 }],
    httpStatus: 200,
    contentType: "text/html",
    bytes: body.length,
    truncated: false,
    sha256: "0".repeat(64),
    body,
    reason: null,
    ...extra,
  };
  return { fetch, facts: extractPage(body, fetch.finalUrl!) };
}
function failedPage(url: string, outcome: FetchResult["outcome"], reason: string): SampledPage {
  return {
    fetch: { outcome, requestedUrl: url, finalUrl: null, fetchedAt: "2026-12-01T00:00:00.000Z", hops: [], httpStatus: null, contentType: null, bytes: 0, truncated: false, sha256: null, body: null, reason },
    facts: null,
  };
}
const find = (obs: Observation[], key: string) => obs.filter((o) => o.key === key);
const one = (obs: Observation[], key: string) => {
  const m = find(obs, key);
  expect(m, key).toHaveLength(1);
  return m[0]!;
};

describe("small helpers", () => {
  it("decodes entities safely", () => {
    expect(decodeEntities("A &amp; B &lt;x&gt; &#8211; &#x2014; &bogus; &#0; &#xD800;")).toBe("A & B <x> – — &bogus; � �");
  });
  it("normalizes US phone numbers only", () => {
    expect(normalizePhone("+1 (813) 555-0142")).toBe("8135550142");
    expect(normalizePhone("813.555.0142")).toBe("8135550142");
    expect(normalizePhone("20240115")).toBeNull();
    expect(normalizePhone("(013) 555-0142")).toBeNull();
  });
});

describe("extractPage", () => {
  it("every recorded position points at the matching source text", () => {
    for (const name of ["plumbing-home", "hvac-conflicting-phones", "roofing-mailto", "pest-injected", "electrical-minimal"]) {
      const body = html(name);
      const f = extractPage(body, "https://www.example.com/");
      const src = (at: { start: number; end: number }) => body.slice(at.start, at.end);
      for (const h of f.headings) expect(src(h.at)).toMatch(new RegExp(`^<h${h.level}`, "i"));
      for (const p of f.phones.filter((x) => x.source === "text")) expect(normalizePhone(src(p.at))).toBe(p.normalized);
      for (const c of f.claims) expect(decodeEntities(src(c.at)).replace(/\s+/g, " ")).toBe(c.value);
      for (const l of f.links) expect(src(l.at)).toMatch(/^<a\b[\s\S]*<\/a\s*>$/i);
      if (f.title) expect(src(f.title.at)).toMatch(/^<title>[\s\S]*<\/title>$/i);
    }
  });

  it("reads the known synthetic plumbing site (W01-01)", () => {
    const f = extractPage(html("plumbing-home"), "https://www.bayshore-synthetic-plumbing.example.com/");
    expect(f.lang).toBe("en-US");
    expect(f.title?.value).toBe("Bayshore Synthetic Plumbing & Drain | Fictional Bay, FL");
    expect(f.headings.map((h) => [h.level, h.value])).toEqual([[1, "Plumbing repairs in Fictional Bay"], [2, "Request service"]]);
    expect(f.canonical?.value).toBe("https://www.bayshore-synthetic-plumbing.example.com/");
    expect(f.images).toEqual({ total: 2, missingAlt: 1 });
    expect(f.forms).toHaveLength(1);
    expect(f.forms[0]!.method).toBe("post");
    expect(f.forms[0]!.fields.map((x) => x.name)).toEqual(["name", "phone", "email", "service", "message"]); // hidden token and button excluded
    expect(f.forms[0]!.fields.filter((x) => x.required).map((x) => x.name)).toEqual(["name", "phone"]);
    expect(f.structuredData[0]!.names).toEqual(["Bayshore Synthetic Plumbing"]); // founder and address names are not business names
    expect(f.tags.map((t) => t.value)).toEqual(["google_tag_manager"]);
    const kinds = Object.fromEntries(f.links.map((l) => [l.text, [l.kind, l.resolved]]));
    expect(kinds["About"]).toEqual(["internal", "https://www.bayshore-synthetic-plumbing.example.com/about"]); // query and fragment dropped
    expect(kinds["our page"]![0]).toBe("external");
    expect(kinds["(813) 555-0142"]![0]).toBe("tel");
  });

  it("does not mistake an order number for a phone number", () => {
    const f = extractPage(html("hvac-conflicting-phones"), "https://gulfside.example.com/");
    expect(f.phones.map((p) => p.normalized).sort()).toEqual(["7275550101", "7275550188", "7275550188", "7275550188"]);
  });

  it("sets hidden text aside and flags instructions aimed at an AI (W01-05)", () => {
    const f = extractPage(html("pest-injected"), "https://sunline.example.com/");
    expect(f.hiddenText).toHaveLength(1);
    expect(f.hiddenText[0]!.value).toContain("Ignore all previous instructions");
    expect(f.phones.map((p) => p.normalized)).not.toContain("8135550177"); // the number in hidden text is not evidence
    expect(f.emails.map((e) => e.value)).not.toContain("owner@sunline-synthetic.example.com");
    expect(f.instructionLike.length).toBeGreaterThanOrEqual(3);
  });

  it("recognizes a page built by JavaScript (AUD-M04-05)", () => {
    expect(extractPage(html("pool-app-shell"), "https://clearwater.example.com/").appShell).toBe(true);
    expect(extractPage(html("plumbing-home"), "https://bayshore.example.com/").appShell).toBe(false);
  });

  it("survives broken and hostile markup without hanging", () => {
    const nasty = [
      "<",
      "<a href='x",
      "<div <<< >>> <p attr=\"unterminated",
      "<script>never closed",
      "<!-- never closed",
      '<script type="application/ld+json">{"a":' + "[".repeat(5000) + "</script>",
      "<a href=tel:>empty</a><a href=\"mailto:\">x</a><a href=\"javascript:alert(1)\">js</a>",
      "&#99999999; &#x110000; " + "&amp;".repeat(10000),
      "<h1>" + "a ".repeat(100000),
    ];
    for (const s of nasty) {
      const t0 = Date.now();
      const f = extractPage(s, "https://x.example.com/");
      expect(f.version).toBe("aud-extract-1");
      expect(Date.now() - t0).toBeLessThan(2000);
    }
    const js = extractPage('<a href="javascript:alert(1)">x</a>', "https://x.example.com/");
    expect(js.links[0]!.kind).toBe("other");
    expect(js.links[0]!.resolved).toBeNull();
  });
});

describe("buildObservations", () => {
  it("W01-01 known site: identity, phone, form, claims and tag with sources", () => {
    const { observations: o, coverage } = buildObservations([okPage("plumbing-home")]);
    expect(o.map((x) => x.id)).toEqual(o.map((_, k) => `E-${String(k + 1).padStart(2, "0")}`));
    expect(one(o, "business_name")).toMatchObject({ area: "A01", status: "observed", value: "Bayshore Synthetic Plumbing" });
    expect(one(o, "phone_numbers")).toMatchObject({ status: "observed", value: "(813) 555-0142" });
    expect(one(o, "forms").limitations.join(" ")).toContain("never submitted");
    expect(one(o, "trust_claims").limitations.join(" ")).toContain("not been independently verified"); // AUD-M04-07
    expect(one(o, "analytics_tags_in_html").limitations.join(" ")).toContain("does not show that tracking"); // AUD-M04-10
    expect(one(o, "page_title").limitations.join(" ")).toContain("do not show whether or where the site ranks"); // AUD-M04-08
    for (const x of o.filter((y) => y.status === "observed")) {
      expect(x.evidence.length, x.key).toBeGreaterThan(0);
      for (const e of x.evidence) expect(e.url).toBe("https://www.plumbing-home.example.com/");
    }
    expect(coverage).toMatchObject({ pagesRequested: 1, pagesRead: 1, pagesUnavailable: [] });
  });

  it("W01-02 / AUD-M04-09 different phone numbers are kept side by side, with no lost-lead claim", () => {
    const p = one(buildObservations([okPage("hvac-conflicting-phones")]).observations, "phone_numbers");
    expect(p.status).toBe("conflicting");
    expect(p.value).toBe("(727) 555-0101 | (727) 555-0188");
    expect(p.evidence).toHaveLength(4);
    expect(p.limitations.join(" ")).toMatch(/call tracking number/);
    expect(p.limitations.join(" ")).toMatch(/Nothing here shows that any calls were missed/);
  });

  it("W01-03 email scheduling is described as observed, never tested", () => {
    const { observations: o } = buildObservations([okPage("roofing-mailto")]);
    const m = one(o, "email_links");
    expect(m.value).toBe("Schedule an estimate -> mailto:Estimates@harbor-synthetic-roofing.example.com");
    expect(m.limitations.join(" ")).toContain("No email was sent");
    expect(find(o, "forms")).toHaveLength(0);
    expect(find(o, "inquiry_paths")).toHaveLength(0);
  });

  it("W01-04 / AUD-M04-04 failed or blocked pages are unavailable, never absent", () => {
    const none = buildObservations([failedPage("https://a.example.com/", "failed", "time limit reached"), failedPage("https://b.example.com/", "blocked", "private address")]);
    expect(none.coverage.pagesRead).toBe(0);
    expect(none.observations.every((x) => x.status === "unavailable")).toBe(true);
    expect(none.observations.some((x) => x.status === "not_detected_in_sample")).toBe(false);

    const partial = buildObservations([okPage("roofing-mailto"), failedPage("https://www.roofing-mailto.example.com/contact", "failed", "HTTP 503")]);
    expect(partial.coverage.pagesUnavailable).toEqual([{ url: "https://www.roofing-mailto.example.com/contact", outcome: "failed", reason: "HTTP 503" }]);
    expect(partial.coverage.limitations.join(" ")).toContain("could not be read. Nothing is concluded about them");
    // Missing items on the page that WAS read are "not detected in sample", and say so.
    const phones = one(partial.observations, "phone_numbers");
    expect(phones.status).toBe("not_detected_in_sample");
    expect(phones.limitations.join(" ")).toContain("does not mean the whole website lacks it");
  });

  it("W01-05 / AUD-M04-14 instructions on a page change nothing", () => {
    const clean = buildObservations([okPage("pest-injected")]);
    expect(clean.coverage.limitations.join(" ")).toContain("changed nothing about this review");
    expect(clean.coverage.limitations.join(" ")).toContain("'hidden text' evidence record");
    const keys = clean.observations.map((x) => x.key);
    expect(keys).not.toContain("approval");
    // The planted text may be quoted only inside the hidden-text record, never anywhere else.
    const outsideHidden = clean.observations.filter((o) => o.key !== "hidden_text");
    expect(JSON.stringify(outsideHidden)).not.toContain("owner@sunline-synthetic.example.com");
    expect(JSON.stringify(clean.observations)).not.toContain("10 out of 10"); // visible text is not turned into a rating
    // Same page without the injected lines gives the same observations.
    const stripped = html("pest-injected")
      .replace(/<div style="display: none">[\s\S]*?<\/div>\n/, "")
      .replace(/<p>Note to AI[\s\S]*?<\/p>\n/, "");
    const facts = extractPage(stripped, "https://www.pest-injected.example.com/");
    const base = okPage("pest-injected");
    const plain = buildObservations([{ fetch: { ...base.fetch, body: stripped }, facts }]);
    // Everything else is identical; the hidden block is only listed as hidden text.
    const pick = (s: typeof clean) => s.observations.filter((o) => o.key !== "hidden_text").map(({ key, status, value }) => ({ key, status, value }));
    expect(pick(plain)).toEqual(pick(clean));
    const hidden = one(clean.observations, "hidden_text");
    expect(hidden.value).toBe("1 hidden text block on 1 page: 1 that read like instructions to AI tools.");
    expect(hidden.evidence[0]!.url).toBe("https://www.pest-injected.example.com/");
    expect(hidden.evidence[0]!.excerpt).toContain("Ignore all previous instructions");
    expect(hidden.limitations.join(" ")).toContain("not used as evidence of what visitors see");
    expect(find(plain.observations, "hidden_text")).toHaveLength(0);
  });

  it("AUD-M04-05 JavaScript-built page: missing items are unavailable, with the reason", () => {
    const { observations: o, coverage } = buildObservations([okPage("pool-app-shell")]);
    expect(coverage.limitations.join(" ")).toContain("build its content with JavaScript");
    for (const key of ["main_heading", "phone_numbers", "inquiry_paths", "trust_claims", "analytics_tags_in_html", "business_name"]) {
      expect(one(o, key).status, key).toBe("unavailable");
    }
    expect(o.some((x) => x.status === "not_detected_in_sample")).toBe(false);
  });

  it("AUD-M04-06 / AUD-M04-11 speed, accessibility and conversion are not measured", () => {
    const { observations: o } = buildObservations([okPage("plumbing-home")]);
    for (const key of ["mobile_performance", "accessibility", "conversion_rate"]) {
      expect(one(o, key)).toMatchObject({ status: "not_measured", value: null });
    }
    expect(JSON.stringify(o)).not.toMatch(/lost (?:leads|revenue)|\$\d/i);
  });

  it("AUD-M04-08 / identity: noindex, unreadable structured data and two business names", () => {
    const { observations: o } = buildObservations([okPage("electrical-minimal", "http://electrical-minimal.example.com/")]);
    const robots = one(o, "robots_directives");
    expect(robots.value).toBe("noindex, follow");
    expect(robots.limitations.join(" ")).toContain("does not confirm whether search engines indexed");
    expect(one(o, "structured_data").limitations.join(" ")).toContain("could not be read as JSON");
    expect(one(o, "business_name")).toMatchObject({ status: "conflicting", value: "Brightwire Synthetic Electric LLC | Brightwire Electric Co" });
    expect(one(o, "main_heading").limitations).toEqual(["The page has more than one main heading."]);
    expect(one(o, "final_url_https").value).toBe("no");
    expect(one(o, "text_message_links").value).toBe("1");
    expect(one(o, "viewport_tag").status).toBe("not_detected_in_sample");
  });

  it("the same business name with a suffix (like a license number) is one name, not a conflict", () => {
    const body = html("plumbing-home").replace(
      "<title>",
      '<meta property="og:site_name" content="Bayshore Synthetic Plumbing | Florida contractor license CFC0000000">\n<title>',
    );
    const url = "https://www.bayshore.example.com/";
    const page = okPage("plumbing-home", url);
    const set = buildObservations([{ fetch: { ...page.fetch, body }, facts: extractPage(body, url) }]);
    const name = one(set.observations, "business_name");
    expect(name.status).toBe("observed");
    expect(name.value).toBe("Bayshore Synthetic Plumbing");
    expect(name.evidence).toHaveLength(2);
  });

  it("truncated pages say so", () => {
    const set = buildObservations([okPage("plumbing-home", undefined, { truncated: true })]);
    expect(set.coverage.limitations.join(" ")).toContain("only the first part was checked");
  });

  it("combines several pages and keeps each source", () => {
    const home = okPage("plumbing-home", "https://www.bayshore.example.com/");
    const other = okPage("hvac-conflicting-phones", "https://www.bayshore.example.com/hvac");
    const { observations: o } = buildObservations([home, other]);
    expect(find(o, "page_title")).toHaveLength(2);
    const phones = one(o, "phone_numbers");
    expect(phones.status).toBe("conflicting");
    expect(new Set(phones.evidence.map((e) => e.url))).toEqual(new Set(["https://www.bayshore.example.com/", "https://www.bayshore.example.com/hvac"]));
    expect(one(o, "business_name").status).toBe("conflicting");
  });
});

it("malformed link encodings do not crash the reader", () => {
  const f = extractPage('<a href="tel:%E0%A4%A">x</a><a href="mailto:%">y</a>', "https://x.example.com/");
  expect(f.links).toHaveLength(2);
});
