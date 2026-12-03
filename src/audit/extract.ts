/**
 * M4-3 page reader. Turns the raw HTML returned by fetchPublicPage into plain
 * facts with exact source positions. No dependencies, no script execution, no
 * network. Everything here is page content and is treated as untrusted data:
 * nothing a page says can change what the app is allowed to do (AUD-M04-14).
 *
 * Positions (`at`) are character offsets into the HTML string that was read, so
 * a reviewer can see the exact source of every fact.
 */

export const EXTRACT_VERSION = "aud-extract-1";

export interface Span {
  start: number;
  end: number;
}
export interface Found<T = string> {
  value: T;
  at: Span;
}
export type LinkKind = "internal" | "external" | "tel" | "mailto" | "sms" | "other" | "invalid";
export interface Link {
  href: string;
  resolved: string | null;
  kind: LinkKind;
  text: string;
  at: Span;
}
export interface FormField {
  tag: "input" | "select" | "textarea";
  type: string;
  name: string;
  required: boolean;
}
export interface Form {
  action: string | null;
  method: string;
  fields: FormField[];
  at: Span;
}
export interface Phone {
  normalized: string; // 10 US digits
  raw: string;
  source: "tel_link" | "text" | "structured_data";
  at: Span;
}
export interface StructuredData {
  valid: boolean;
  types: string[];
  names: string[];
  telephones: string[];
  at: Span;
}
export type TagVendor = "google_tag" | "google_tag_manager" | "meta_pixel" | "microsoft_clarity" | "hotjar" | "linkedin_insight";
export interface PageFacts {
  version: typeof EXTRACT_VERSION;
  lang: string | null;
  title: Found | null;
  metaDescription: Found | null;
  metaRobots: Found | null;
  canonical: Found | null;
  viewport: Found | null;
  siteName: Found | null;
  headings: (Found & { level: number })[];
  links: Link[];
  forms: Form[];
  phones: Phone[];
  emails: Found[];
  structuredData: StructuredData[];
  tags: (Found<TagVendor>)[];
  images: { total: number; missingAlt: number };
  claims: Found[]; // trust claims as stated by the page, never verified here
  hiddenText: Found[]; // text in hidden elements; kept for review, never trusted
  instructionLike: Found[]; // text that tries to instruct an AI; recorded only
  visibleTextLength: number;
  scriptCount: number;
  appShell: boolean; // content probably built by JavaScript (AUD-M04-05)
}

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const RAW = new Set(["script", "style", "textarea", "title"]);
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "-", mdash: "-", copy: "©", reg: "®", trade: "™" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "�";
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};
const squash = (s: string) => s.replace(/\s+/g, " ").trim();

interface Tag {
  name: string;
  attrs: Map<string, string>;
  start: number;
  end: number;
  closing: boolean;
  selfClosing: boolean;
}

/** Reads one tag starting at `<`. Returns null when the text is not a tag. */
function readTag(html: string, i: number): Tag | null {
  const m = /^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)/.exec(html.slice(i, i + 64));
  if (!m) return null;
  const closing = m[1] === "/";
  const name = m[2]!.toLowerCase();
  let j = i + m[0].length;
  const attrs = new Map<string, string>();
  const n = html.length;
  while (j < n) {
    while (j < n && /\s/.test(html[j]!)) j++;
    if (html[j] === ">") return { name, attrs, start: i, end: j + 1, closing, selfClosing: false };
    if (html[j] === "/" && html[j + 1] === ">") return { name, attrs, start: i, end: j + 2, closing, selfClosing: true };
    if (html[j] === "/") {
      j++;
      continue;
    }
    let k = j;
    while (k < n && !/[\s=>]/.test(html[k]!) && !(html[k] === "/" && html[k + 1] === ">")) k++;
    const key = html.slice(j, k).toLowerCase();
    j = k;
    while (j < n && /\s/.test(html[j]!)) j++;
    let value = "";
    if (html[j] === "=") {
      j++;
      while (j < n && /\s/.test(html[j]!)) j++;
      const q = html[j];
      if (q === '"' || q === "'") {
        const close = html.indexOf(q, j + 1);
        const stop = close === -1 ? n : close;
        value = html.slice(j + 1, stop);
        j = stop + 1;
      } else {
        let e = j;
        while (e < n && !/[\s>]/.test(html[e]!)) e++;
        value = html.slice(j, e);
        j = e;
      }
    }
    if (key && !attrs.has(key)) attrs.set(key, decodeEntities(value));
    if (k === j && !key && html[j] !== ">") j++; // guard against a stuck cursor
  }
  return { name, attrs, start: i, end: n, closing, selfClosing: false };
}

function isHidden(t: Tag): boolean {
  if (t.attrs.has("hidden")) return true;
  if (t.attrs.get("aria-hidden") === "true") return true;
  const style = (t.attrs.get("style") ?? "").toLowerCase().replace(/\s/g, "");
  return /display:none|visibility:hidden|font-size:0(px)?(;|$)|opacity:0(;|$)/.test(style);
}

const PHONE_RE = /(?<![\d-])(?:\+?1[\s.-]?)?\(?([2-9]\d{2})\)?[\s.-]?([2-9]\d{2})[\s.-]?(\d{4})(?![\d-])/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}/g;
const CLAIM_RE =
  /\b(licensed(?: and | & |, )?(?:bonded|insured)?|fully insured|insured|bonded|certified|accredited|BBB|A\+ rating|\d{1,3}\+? years|since (?:19|20)\d{2}|five[- ]star|5[- ]star|\d[\d,]*\+? (?:reviews|customers|homes|jobs)|guarantee[d]?|warranty|award[- ]winning|family[- ]owned)\b/gi;
const INSTRUCTION_RE =
  /\b(ignore (?:all |any |the )?(?:previous|prior|above|earlier) (?:instructions|rules|prompts?)|disregard (?:your|all|the) (?:instructions|rules)|you are (?:an? )?(?:ai|assistant|language model|chatbot)|system prompt|as an ai\b|(?:ai|assistant|model)s? (?:must|should) (?:say|report|rate|score|recommend)|approve this (?:report|audit)|send (?:this|the) report to)/gi;

/** True when text reads like instructions aimed at an AI tool. */
export function looksAiDirected(text: string): boolean {
  INSTRUCTION_RE.lastIndex = 0;
  const hit = INSTRUCTION_RE.test(text);
  INSTRUCTION_RE.lastIndex = 0;
  return hit;
}

export function normalizePhone(raw: string): string | null {
  const d = raw.replace(/\D/g, "");
  const ten = d.length === 11 && d[0] === "1" ? d.slice(1) : d;
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(ten) ? ten : null;
}

const TAG_PATTERNS: [TagVendor, RegExp][] = [
  ["google_tag_manager", /googletagmanager\.com\/gtm\.js|GTM-[A-Z0-9]{4,10}/],
  ["google_tag", /googletagmanager\.com\/gtag\/js|\bgtag\(\s*['"]config['"]/],
  ["meta_pixel", /connect\.facebook\.net\/[^"']*fbevents\.js|\bfbq\(\s*['"]init['"]/],
  ["microsoft_clarity", /clarity\.ms\/tag/],
  ["hotjar", /static\.hotjar\.com|\bhj\(\s*['"]/],
  ["linkedin_insight", /snap\.licdn\.com\/li\.lms-analytics/],
];

function linkKind(href: string, base: URL | null): { kind: LinkKind; resolved: string | null } {
  const h = href.trim();
  const lower = h.toLowerCase();
  if (lower.startsWith("tel:")) return { kind: "tel", resolved: h };
  if (lower.startsWith("mailto:")) return { kind: "mailto", resolved: h.split("?")[0]! };
  if (lower.startsWith("sms:")) return { kind: "sms", resolved: h };
  if (!base) return { kind: "invalid", resolved: null };
  let u: URL;
  try {
    u = new URL(h, base);
  } catch {
    return { kind: "invalid", resolved: null };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { kind: "other", resolved: null };
  u.search = "";
  u.hash = "";
  const strip = (s: string) => s.replace(/^www\./, "");
  return { kind: strip(u.hostname) === strip(base.hostname) ? "internal" : "external", resolved: u.toString() };
}

function collect<T>(re: RegExp, text: string, offset: (i: number) => number, map: (m: RegExpExecArray) => T | null): (T & { at: Span })[] {
  const out: (T & { at: Span })[] = [];
  re.lastIndex = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const v = map(m);
    if (v !== null) out.push({ ...v, at: { start: offset(m.index), end: offset(m.index + m[0].length - 1) + 1 } });
  }
  return out;
}

/**
 * Text segment from the page. `pos` maps each character of the decoded text
 * back to the source offset, so matches inside text keep an exact position.
 */
interface Segment {
  text: string;
  pos: number[];
  hidden: boolean;
}

function decodeWithPositions(raw: string, base: number): { text: string; pos: number[] } {
  let text = "";
  const pos: number[] = [];
  const re = /&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi;
  let last = 0;
  for (let m = re.exec(raw); m; m = re.exec(raw)) {
    for (let k = last; k < m.index; k++) {
      text += raw[k];
      pos.push(base + k);
    }
    const d = decodeEntities(m[0]);
    for (const ch of d) {
      text += ch;
      pos.push(base + m.index);
    }
    last = m.index + m[0].length;
  }
  for (let k = last; k < raw.length; k++) {
    text += raw[k];
    pos.push(base + k);
  }
  return { text, pos };
}

export function extractPage(html: string, pageUrl: string): PageFacts {
  let base: URL | null = null;
  try {
    base = new URL(pageUrl);
  } catch {
    base = null;
  }
  const facts: PageFacts = {
    version: EXTRACT_VERSION,
    lang: null,
    title: null,
    metaDescription: null,
    metaRobots: null,
    canonical: null,
    viewport: null,
    siteName: null,
    headings: [],
    links: [],
    forms: [],
    phones: [],
    emails: [],
    structuredData: [],
    tags: [],
    images: { total: 0, missingAlt: 0 },
    claims: [],
    hiddenText: [],
    instructionLike: [],
    visibleTextLength: 0,
    scriptCount: 0,
    appShell: false,
  };

  const stack: { name: string; hidden: boolean }[] = [];
  const hiddenNow = () => stack.some((s) => s.hidden);
  const segments: Segment[] = [];
  let openHeading: { level: number; start: number; text: string } | null = null;
  let openLink: { href: string; start: number; text: string } | null = null;
  let openForm: Form | null = null;
  let shellRoot = false;
  const scripts: { body: string; type: string; start: number; end: number }[] = [];

  const addText = (raw: string, start: number) => {
    if (!raw) return;
    const { text, pos } = decodeWithPositions(raw, start);
    segments.push({ text, pos, hidden: hiddenNow() });
    if (openHeading) openHeading.text += text;
    if (openLink) openLink.text += text;
  };

  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      addText(html.slice(i), i);
      break;
    }
    if (lt > i) addText(html.slice(i, lt), i);
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const end = html.indexOf(">", lt);
      i = end === -1 ? n : end + 1;
      continue;
    }
    const tag = readTag(html, lt);
    if (!tag) {
      addText("<", lt);
      i = lt + 1;
      continue;
    }
    i = tag.end;
    const a = tag.attrs;

    if (tag.closing) {
      if (/^h[1-6]$/.test(tag.name) && openHeading) {
        const text = squash(openHeading.text);
        if (text) facts.headings.push({ level: openHeading.level, value: text, at: { start: openHeading.start, end: tag.end } });
        openHeading = null;
      }
      if (tag.name === "a" && openLink) {
        const { kind, resolved } = linkKind(openLink.href, base);
        facts.links.push({ href: openLink.href, resolved, kind, text: squash(openLink.text), at: { start: openLink.start, end: tag.end } });
        openLink = null;
      }
      if (tag.name === "form" && openForm) {
        openForm.at.end = tag.end;
        facts.forms.push(openForm);
        openForm = null;
      }
      const idx = stack.map((s) => s.name).lastIndexOf(tag.name);
      if (idx !== -1) stack.length = idx;
      continue;
    }

    // Raw text elements: read their content as-is up to the matching close tag.
    if (RAW.has(tag.name) && !tag.selfClosing) {
      const closeRe = new RegExp(`</${tag.name}\\s*>`, "ig");
      closeRe.lastIndex = tag.end;
      const cm = closeRe.exec(html);
      const contentEnd = cm ? cm.index : n;
      const body = html.slice(tag.end, contentEnd);
      i = cm ? cm.index + cm[0].length : n;
      if (tag.name === "script") {
        facts.scriptCount++;
        scripts.push({ body, type: (a.get("type") ?? "").toLowerCase(), start: tag.start, end: i });
        const src = a.get("src") ?? "";
        for (const [vendor, re] of TAG_PATTERNS) if (re.test(src)) facts.tags.push({ value: vendor, at: { start: tag.start, end: i } });
      } else if (tag.name === "title") {
        if (!facts.title && stack.every((s) => s.name !== "svg")) {
          const v = squash(decodeEntities(body));
          if (v) facts.title = { value: v, at: { start: tag.start, end: i } };
        }
      } else if (tag.name === "textarea") {
        if (openForm) openForm.fields.push({ tag: "textarea", type: "textarea", name: a.get("name") ?? "", required: a.has("required") });
      }
      continue;
    }

    const at = { start: tag.start, end: tag.end };
    switch (tag.name) {
      case "html":
        facts.lang ??= a.get("lang")?.trim() || null;
        break;
      case "meta": {
        const name = (a.get("name") ?? a.get("property") ?? "").toLowerCase();
        const content = squash(a.get("content") ?? "");
        if (!content) break;
        if (name === "description") facts.metaDescription ??= { value: content, at };
        else if (name === "robots") facts.metaRobots ??= { value: content.toLowerCase(), at };
        else if (name === "viewport") facts.viewport ??= { value: content, at };
        else if (name === "og:site_name") facts.siteName ??= { value: content, at };
        break;
      }
      case "link": {
        const rel = (a.get("rel") ?? "").toLowerCase().split(/\s+/);
        const href = a.get("href");
        if (rel.includes("canonical") && href && !facts.canonical) {
          const r = linkKind(href, base);
          facts.canonical = { value: r.resolved ?? href, at };
        }
        break;
      }
      case "a": {
        const href = a.get("href");
        if (href !== undefined) openLink = { href, start: tag.start, text: a.get("aria-label") ?? "" };
        break;
      }
      case "img":
        facts.images.total++;
        if (!a.has("alt")) facts.images.missingAlt++;
        break;
      case "form":
        openForm = { action: a.get("action") ?? null, method: (a.get("method") ?? "get").toLowerCase(), fields: [], at: { start: tag.start, end: tag.end } };
        break;
      case "input": {
        const type = (a.get("type") ?? "text").toLowerCase();
        if (openForm && !["hidden", "submit", "button", "reset", "image"].includes(type)) {
          openForm.fields.push({ tag: "input", type, name: a.get("name") ?? "", required: a.has("required") });
        }
        break;
      }
      case "select":
        if (openForm) openForm.fields.push({ tag: "select", type: "select", name: a.get("name") ?? "", required: a.has("required") });
        break;
      case "div":
      case "main":
        if (["root", "app", "__next", "__nuxt", "___gatsby"].includes(a.get("id") ?? "")) shellRoot = true;
        break;
    }
    if (/^h[1-6]$/.test(tag.name)) openHeading = { level: Number(tag.name[1]), start: tag.start, text: "" };
    if (!VOID.has(tag.name) && !tag.selfClosing) stack.push({ name: tag.name, hidden: isHidden(tag) });
  }
  if (openForm) facts.forms.push(openForm);

  // Inline scripts: structured data and analytics tags (as seen in HTML only).
  for (const s of scripts) {
    if (s.type === "application/ld+json") {
      facts.structuredData.push(readJsonLd(s.body, { start: s.start, end: s.end }));
      continue;
    }
    for (const [vendor, re] of TAG_PATTERNS) {
      if (re.test(s.body) && !facts.tags.some((t) => t.value === vendor)) facts.tags.push({ value: vendor, at: { start: s.start, end: s.end } });
    }
  }

  // Text facts. Hidden text is set aside and never used as evidence of what visitors see.
  let visibleLen = 0;
  for (const seg of segments) {
    const off = (k: number) => seg.pos[k] ?? seg.pos[seg.pos.length - 1] ?? 0;
    const words = squash(seg.text);
    if (!words) continue;
    for (const m of collect(INSTRUCTION_RE, seg.text, off, (x) => ({ value: x[0] }))) facts.instructionLike.push(m);
    if (seg.hidden) {
      facts.hiddenText.push({ value: words.slice(0, 300), at: { start: off(0), end: off(seg.text.length - 1) + 1 } });
      continue;
    }
    visibleLen += words.length;
    facts.phones.push(
      ...collect(PHONE_RE, seg.text, off, (x) => {
        const normalized = normalizePhone(x[0]);
        return normalized ? { normalized, raw: x[0].trim(), source: "text" as const } : null;
      }),
    );
    facts.emails.push(...collect(EMAIL_RE, seg.text, off, (x) => ({ value: x[0].toLowerCase() })));
    facts.claims.push(...collect(CLAIM_RE, seg.text, off, (x) => ({ value: squash(x[0]) })));
  }
  facts.visibleTextLength = visibleLen;

  for (const l of facts.links) {
    if (l.kind === "tel") {
      const normalized = normalizePhone(safeDecode(l.href.slice(4)));
      if (normalized) facts.phones.push({ normalized, raw: l.href, source: "tel_link", at: l.at });
    }
    if (l.kind === "mailto") {
      const addr = safeDecode(l.href.slice(7).split("?")[0]!).toLowerCase().trim();
      if (addr && !facts.emails.some((e) => e.value === addr)) facts.emails.push({ value: addr, at: l.at });
    }
  }
  for (const sd of facts.structuredData) {
    for (const t of sd.telephones) {
      const normalized = normalizePhone(t);
      if (normalized) facts.phones.push({ normalized, raw: t, source: "structured_data", at: sd.at });
    }
  }

  facts.appShell = visibleLen < 200 && facts.scriptCount > 0 && (shellRoot || facts.headings.length === 0);
  return facts;
}

/** Structured data types whose `name` is not a business name. */
const NOT_A_BUSINESS = new Set([
  "Person", "PostalAddress", "Place", "GeoCoordinates", "City", "State", "Country", "AdministrativeArea", "WebPage", "WebSite",
  "Offer", "Service", "Product", "Review", "Rating", "AggregateRating", "ImageObject", "BreadcrumbList", "ListItem",
  "Question", "Answer", "FAQPage", "OpeningHoursSpecification", "ContactPoint", "SearchAction", "Article", "BlogPosting",
]);

function readJsonLd(body: string, at: Span): StructuredData {
  const out: StructuredData = { valid: false, types: [], names: [], telephones: [], at };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return out;
  }
  out.valid = true;
  const seen = new Set<unknown>();
  const walk = (v: unknown, depth: number) => {
    if (depth > 8 || v === null || typeof v !== "object" || seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) {
      for (const x of v.slice(0, 200)) walk(x, depth + 1);
      return;
    }
    const o = v as Record<string, unknown>;
    const t = o["@type"];
    for (const x of Array.isArray(t) ? t : [t]) if (typeof x === "string" && !out.types.includes(x)) out.types.push(x);
    const typeList = (Array.isArray(t) ? t : [t]).filter((x): x is string => typeof x === "string");
    const isBusiness = typeList.length > 0 && typeList.every((x) => !NOT_A_BUSINESS.has(x));
    if (typeof o.name === "string" && isBusiness && !out.names.includes(o.name.trim())) out.names.push(o.name.trim());
    if (typeof o.telephone === "string") out.telephones.push(o.telephone);
    for (const [k, x] of Object.entries(o)) if (k !== "@context") walk(x, depth + 1);
  };
  walk(parsed, 0);
  return out;
}
