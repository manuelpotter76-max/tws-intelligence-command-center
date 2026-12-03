/**
 * M4-3 observations. Turns fetch results and page facts into evidence records
 * (E-IDs) using the M0-04 statuses. Rules this file enforces:
 *  - A failed or blocked page never becomes "absent". Its items are unavailable (AUD-M04-04).
 *  - Not finding something on the sampled pages is "not detected in sample", never "the site has none".
 *  - Pages that build their content with JavaScript make missing items unavailable, not absent (AUD-M04-05).
 *  - Speed, mobile usability and accessibility are "not measured" in L01 (AUD-M04-06).
 *  - Trust claims are recorded as the page's own claims, not verified facts (AUD-M04-07).
 *  - Title, robots and structured data say nothing about ranking (AUD-M04-08).
 *  - Different phone numbers are kept side by side as "conflicting" (AUD-M04-09).
 *  - A tag seen in the HTML does not show that tracking works (AUD-M04-10).
 *  - Text on a page that tries to instruct an AI is recorded as a limitation and nothing else (AUD-M04-14).
 * No observation estimates leads, revenue or conversion (AUD-M04-11).
 */
import type { FetchResult } from "./fetch";
import { looksAiDirected, type PageFacts, type Span } from "./extract";

export const OBSERVE_VERSION = "aud-observe-1";

export type Area = "A01" | "A02" | "A03" | "A04" | "A05" | "A06" | "A07" | "A08" | "A09";
export type Status = "observed" | "not_detected_in_sample" | "not_measured" | "unavailable" | "conflicting";

export interface EvidenceRef {
  url: string;
  at: Span | null;
  excerpt: string | null;
}
export interface Observation {
  id: string; // E-01, E-02, ... stable order within one run
  area: Area;
  key: string;
  status: Status;
  value: string | null;
  evidence: EvidenceRef[];
  limitations: string[];
}
export interface SampledPage {
  fetch: FetchResult;
  facts: PageFacts | null;
}
export interface Coverage {
  pagesRequested: number;
  pagesRead: number;
  pagesUnavailable: { url: string; outcome: FetchResult["outcome"]; reason: string | null }[];
  limitations: string[];
}
export interface ObservationSet {
  version: typeof OBSERVE_VERSION;
  observations: Observation[];
  coverage: Coverage;
}

const LIM = {
  sample: (n: number) => `Only ${n} sampled page${n === 1 ? " was" : "s were"} checked. This does not mean the whole website lacks it.`,
  shell: "This page appears to build its content with JavaScript. The reader only sees the raw HTML, so items that are missing here are unknown, not absent.",
  claim: "This is what the page says about itself. It has not been independently verified.",
  ranking: "Page titles, robots settings and structured data do not show whether or where the site ranks in search.",
  tag: "A tag in the HTML does not show that tracking is set up correctly or records anything.",
  notMeasured: "Not measured in this review. Speed, mobile usability and accessibility need a separate, approved measurement.",
  formNotSubmitted: "The form was read but never submitted. What happens after a visitor sends it is unknown.",
  truncated: "The page was larger than the read limit, so only the first part was checked.",
  instruction: "A page contains text that tries to give instructions to an AI. It was treated as ordinary page content and changed nothing about this review.",
  hidden: "Some pages contain hidden text. Each block is listed, with its page and what it says, under the 'hidden text' evidence record. It was not used as evidence of what visitors see.",
} as const;

const excerpt = (html: string | null, at: Span | null) => (html && at ? html.slice(at.start, Math.min(at.end, at.start + 240)) : null);

export function buildObservations(pages: SampledPage[]): ObservationSet {
  const read = pages.filter((p): p is SampledPage & { facts: PageFacts } => p.fetch.outcome === "ok" && p.facts !== null);
  const coverage: Coverage = {
    pagesRequested: pages.length,
    pagesRead: read.length,
    pagesUnavailable: pages
      .filter((p) => !(p.fetch.outcome === "ok" && p.facts))
      .map((p) => ({ url: p.fetch.requestedUrl, outcome: p.fetch.outcome, reason: p.fetch.reason })),
    limitations: [],
  };
  const obs: Omit<Observation, "id">[] = [];
  const urlOf = (p: SampledPage) => p.fetch.finalUrl ?? p.fetch.requestedUrl;
  const ref = (p: SampledPage, at: Span | null): EvidenceRef => ({ url: urlOf(p), at, excerpt: excerpt(p.fetch.body, at) });

  if (read.length === 0) {
    coverage.limitations.push("No page could be read, so no website observations are available.");
    for (const [area, key] of [["A01", "business_name"], ["A02", "http_status"], ["A03", "page_title"], ["A06", "inquiry_paths"]] as const) {
      obs.push({ area, key, status: "unavailable", value: null, evidence: [], limitations: coverage.pagesUnavailable.map((u) => `${u.url}: ${u.reason ?? u.outcome}`) });
    }
    return finish(obs, coverage);
  }

  const anyShell = read.some((p) => p.facts.appShell);
  if (anyShell) coverage.limitations.push(LIM.shell);
  if (read.some((p) => p.fetch.truncated)) coverage.limitations.push(LIM.truncated);
  if (read.some((p) => p.facts.instructionLike.length > 0)) coverage.limitations.push(LIM.instruction);
  if (read.some((p) => p.facts.hiddenText.length > 0)) coverage.limitations.push(LIM.hidden);
  if (coverage.pagesUnavailable.length > 0) coverage.limitations.push(`${coverage.pagesUnavailable.length} requested page(s) could not be read. Nothing is concluded about them.`);

  // "Missing" means unknown when any page was unreadable or JavaScript-built.
  const missingStatus: Status = anyShell ? "unavailable" : "not_detected_in_sample";
  const missingLims = (extra: string[] = []) => [anyShell ? LIM.shell : LIM.sample(read.length), ...extra];

  // A02 technical basics, per page.
  for (const p of read) {
    const f = p.fetch;
    obs.push({ area: "A02", key: "http_status", status: "observed", value: String(f.httpStatus), evidence: [ref(p, null)], limitations: [] });
    const finalHttps = (f.finalUrl ?? "").startsWith("https://");
    obs.push({ area: "A02", key: "final_url_https", status: "observed", value: finalHttps ? "yes" : "no", evidence: [ref(p, null)], limitations: [] });
    const vp = p.facts.viewport;
    obs.push(
      vp
        ? { area: "A02", key: "viewport_tag", status: "observed", value: vp.value, evidence: [ref(p, vp.at)], limitations: ["A viewport tag does not show that the page works well on phones."] }
        : { area: "A02", key: "viewport_tag", status: missingStatus, value: null, evidence: [ref(p, null)], limitations: missingLims() },
    );
  }
  for (const key of ["mobile_performance", "accessibility"]) obs.push({ area: "A02", key, status: "not_measured", value: null, evidence: [], limitations: [LIM.notMeasured] });

  // A03 search basics, per page.
  for (const p of read) {
    const t = p.facts.title;
    obs.push(t ? { area: "A03", key: "page_title", status: "observed", value: t.value, evidence: [ref(p, t.at)], limitations: [LIM.ranking] } : { area: "A03", key: "page_title", status: missingStatus, value: null, evidence: [ref(p, null)], limitations: missingLims([LIM.ranking]) });
    const h1 = p.facts.headings.filter((h) => h.level === 1);
    obs.push(
      h1.length
        ? { area: "A03", key: "main_heading", status: "observed", value: h1.map((h) => h.value).join(" | "), evidence: h1.map((h) => ref(p, h.at)), limitations: h1.length > 1 ? ["The page has more than one main heading."] : [] }
        : { area: "A03", key: "main_heading", status: missingStatus, value: null, evidence: [ref(p, null)], limitations: missingLims() },
    );
    const d = p.facts.metaDescription;
    obs.push(d ? { area: "A03", key: "meta_description", status: "observed", value: d.value, evidence: [ref(p, d.at)], limitations: [LIM.ranking] } : { area: "A03", key: "meta_description", status: missingStatus, value: null, evidence: [ref(p, null)], limitations: missingLims() });
    const r = p.facts.metaRobots;
    if (r) obs.push({ area: "A03", key: "robots_directives", status: "observed", value: r.value, evidence: [ref(p, r.at)], limitations: [LIM.ranking, "A noindex setting shows intent only; it does not confirm whether search engines indexed the page."] });
    const c = p.facts.canonical;
    if (c) obs.push({ area: "A03", key: "canonical", status: "observed", value: c.value, evidence: [ref(p, c.at)], limitations: [LIM.ranking] });
  }
  const sd = read.flatMap((p) => p.facts.structuredData.map((s) => ({ p, s })));
  obs.push(
    sd.length
      ? {
          area: "A03",
          key: "structured_data",
          status: "observed",
          value: sd.map(({ s }) => (s.valid ? s.types.join(", ") || "(no types)" : "(unreadable JSON)")).join(" | "),
          evidence: sd.map(({ p, s }) => ref(p, s.at)),
          limitations: [LIM.ranking, ...(sd.some(({ s }) => !s.valid) ? ["At least one structured data block could not be read as JSON."] : [])],
        }
      : { area: "A03", key: "structured_data", status: missingStatus, value: null, evidence: [], limitations: missingLims([LIM.ranking]) },
  );

  // A01 identity: name candidates and phone numbers across the sample.
  // The same business can be written "WindowWall" and "WindowWall | Florida contractor license 123":
  // names are compared by their first part, lowercased, without punctuation.
  const names = new Map<string, { display: string; refs: EvidenceRef[] }>();
  const nameKey = (v: string) =>
    v.split(/\s[|\u2013\u2014-]\s/)[0]!.toLowerCase().replace(/[^a-z0-9& ]+/g, " ").replace(/\s+/g, " ").trim();
  const addName = (v: string, e: EvidenceRef) => {
    const display = v.trim();
    const k = nameKey(display);
    if (!k) return;
    const cur = names.get(k);
    names.set(k, { display: cur?.display ?? display, refs: [...(cur?.refs ?? []), e] });
  };
  for (const p of read) {
    for (const s of p.facts.structuredData) for (const nm of s.names) addName(nm, ref(p, s.at));
    if (p.facts.siteName) addName(p.facts.siteName.value, ref(p, p.facts.siteName.at));
  }
  obs.push(
    names.size === 0
      ? { area: "A01", key: "business_name", status: missingStatus, value: null, evidence: [], limitations: missingLims(["No business name was stated in structured data or site name tags. The page title alone is not treated as the business name."]) }
      : names.size === 1
        ? { area: "A01", key: "business_name", status: "observed", value: [...names.values()][0]!.display, evidence: [...names.values()][0]!.refs, limitations: [LIM.claim] }
        : { area: "A01", key: "business_name", status: "conflicting", value: [...names.values()].map((n) => n.display).join(" | "), evidence: [...names.values()].flatMap((n) => n.refs), limitations: ["The pages state more than one business name. Both are kept; neither is assumed correct.", LIM.claim] },
  );

  const phones = new Map<string, EvidenceRef[]>();
  for (const p of read) for (const ph of p.facts.phones) phones.set(ph.normalized, [...(phones.get(ph.normalized) ?? []), ref(p, ph.at)]);
  const fmt = (d: string) => `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
  obs.push(
    phones.size === 0
      ? { area: "A01", key: "phone_numbers", status: missingStatus, value: null, evidence: [], limitations: missingLims() }
      : phones.size === 1
        ? { area: "A01", key: "phone_numbers", status: "observed", value: fmt([...phones.keys()][0]!), evidence: [...phones.values()][0]!, limitations: [] }
        : {
            area: "A01",
            key: "phone_numbers",
            status: "conflicting",
            value: [...phones.keys()].map(fmt).join(" | "),
            evidence: [...phones.values()].flat(),
            limitations: [
              "Different phone numbers appear. Possible explanations include separate locations or departments, a call tracking number, or an outdated number. Which one is correct is unknown.",
              "Nothing here shows that any calls were missed or that any leads were lost.",
            ],
          },
  );

  // A06 inquiry paths: what a visitor can see, never tested.
  const tel = read.flatMap((p) => p.facts.links.filter((l) => l.kind === "tel").map((l) => ({ p, l })));
  const mail = read.flatMap((p) => p.facts.links.filter((l) => l.kind === "mailto").map((l) => ({ p, l })));
  const sms = read.flatMap((p) => p.facts.links.filter((l) => l.kind === "sms").map((l) => ({ p, l })));
  const forms = read.flatMap((p) => p.facts.forms.map((f) => ({ p, f })));
  if (tel.length) obs.push({ area: "A06", key: "click_to_call_links", status: "observed", value: String(tel.length), evidence: tel.map(({ p, l }) => ref(p, l.at)), limitations: ["No call was placed."] });
  if (mail.length)
    obs.push({
      area: "A06",
      key: "email_links",
      status: "observed",
      value: mail.map(({ l }) => `${l.text || "(no link text)"} -> ${l.resolved ?? l.href}`).join(" | "),
      evidence: mail.map(({ p, l }) => ref(p, l.at)),
      limitations: ["These links open the visitor's own email program. No email was sent, and whether anyone replies is unknown."],
    });
  if (sms.length) obs.push({ area: "A06", key: "text_message_links", status: "observed", value: String(sms.length), evidence: sms.map(({ p, l }) => ref(p, l.at)), limitations: ["No text message was sent."] });
  if (forms.length)
    obs.push({
      area: "A06",
      key: "forms",
      status: "observed",
      value: forms.map(({ f }) => `${f.fields.length} field(s) [${f.fields.map((x) => x.name || x.type).join(", ")}], ${f.method.toUpperCase()}`).join(" | "),
      evidence: forms.map(({ p, f }) => ref(p, f.at)),
      limitations: [LIM.formNotSubmitted],
    });
  if (!tel.length && !mail.length && !sms.length && !forms.length) obs.push({ area: "A06", key: "inquiry_paths", status: missingStatus, value: null, evidence: [], limitations: missingLims(["Phone numbers shown as plain text are recorded under phone numbers."]) });

  // A07 trust claims as stated.
  const claims = read.flatMap((p) => p.facts.claims.map((c) => ({ p, c })));
  if (claims.length) obs.push({ area: "A07", key: "trust_claims", status: "observed", value: [...new Set(claims.map(({ c }) => c.value))].join(" | "), evidence: claims.map(({ p, c }) => ref(p, c.at)), limitations: [LIM.claim] });
  else obs.push({ area: "A07", key: "trust_claims", status: missingStatus, value: null, evidence: [], limitations: missingLims() });

  // A08 measurement: tags only.
  const tags = read.flatMap((p) => p.facts.tags.map((t) => ({ p, t })));
  obs.push(
    tags.length
      ? { area: "A08", key: "analytics_tags_in_html", status: "observed", value: [...new Set(tags.map(({ t }) => t.value))].join(", "), evidence: tags.map(({ p, t }) => ref(p, t.at)), limitations: [LIM.tag] }
      : { area: "A08", key: "analytics_tags_in_html", status: missingStatus, value: null, evidence: [], limitations: missingLims(["Tags can also be added in ways that do not appear in the HTML."]) },
  );
  // Hidden text: list where it is and what it says, so the owner can judge it.
  const hidden = read.flatMap((p) =>
    p.facts.hiddenText.map((h) => {
      const kind = looksAiDirected(h.value) ? "ai" : h.value.length <= 40 ? "short" : "long";
      return { p, h, kind };
    }),
  );
  if (hidden.length) {
    const count = (k: string) => hidden.filter((x) => x.kind === k).length;
    const pages = new Set(hidden.map((x) => urlOf(x.p))).size;
    const parts = [
      count("ai") ? `${count("ai")} that read like instructions to AI tools` : "",
      count("long") ? `${count("long")} longer block${count("long") === 1 ? "" : "s"}` : "",
      count("short") ? `${count("short")} short label${count("short") === 1 ? "" : "s"}` : "",
    ].filter(Boolean);
    const order = { ai: 0, long: 1, short: 2 } as const;
    const shown = [...hidden].sort((a, b) => order[a.kind as keyof typeof order] - order[b.kind as keyof typeof order]).slice(0, 12);
    obs.push({
      area: "A05",
      key: "hidden_text",
      status: "observed",
      value: `${hidden.length} hidden text block${hidden.length === 1 ? "" : "s"} on ${pages} page${pages === 1 ? "" : "s"}: ${parts.join(", ")}.`,
      evidence: shown.map((x) => ref(x.p, x.h.at)),
      limitations: [
        "This text is in the page code but hidden from visitors. Many uses are normal: mobile menus, pop-ups, and labels for screen readers. Longer blocks, keyword lists, or text aimed at AI tools are worth asking the site owner about.",
        ...(hidden.length > shown.length ? [`Only the first ${shown.length} blocks are listed.`] : []),
        "Only text hidden in the page itself (hidden or aria-hidden settings, inline display:none) is detected. Text hidden by style sheets is not.",
        "Hidden text was not used as evidence of what visitors see.",
      ],
    });
  }

  obs.push({ area: "A08", key: "conversion_rate", status: "not_measured", value: null, evidence: [], limitations: ["Public pages cannot show conversion rates, lead counts or revenue. That needs approved access to the business's own data."] });

  return finish(obs, coverage);
}

function finish(obs: Omit<Observation, "id">[], coverage: Coverage): ObservationSet {
  return { version: OBSERVE_VERSION, observations: obs.map((o, k) => ({ id: `E-${String(k + 1).padStart(2, "0")}`, ...o })), coverage };
}
