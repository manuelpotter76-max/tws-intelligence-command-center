import { createHash } from "node:crypto";

/**
 * KNO-M03-03/07: Markdown parser for the knowledge corpus.
 * Keeps original text, exact line and byte spans, heading paths, table
 * headers and source limitations. Never rewrites claims or invents IDs.
 */
export const PARSER_VERSION = "kno-parse-1";

export type EntryKind = "doctrine" | "experiment" | "research" | "tool";
export type EvidenceClass =
  | "provisional_doctrine"
  | "proposed_experiment"
  | "provisional_research"
  | "provisional_framework"
  | "reference";

export interface Span {
  startLine: number; // 1-based, inclusive
  endLine: number; // inclusive
  startByte: number; // 0-based UTF-8 offset, inclusive
  endByte: number; // exclusive
}

export interface Entry extends Span {
  id: string;
  kind: EntryKind;
  evidence: EvidenceClass;
  path: string;
  headingPath: string[];
  text: string;
  /** Header line for entries that are table rows, kept for context. */
  tableHeader?: string;
  /** Status or limitation notes that travel with the entry. */
  limitations: string[];
}

export interface Chunk extends Span {
  chunkId: string;
  path: string;
  headingPath: string[];
  text: string;
  approxTokens: number;
  entryIds: string[];
  mentions: string[];
}

export interface ParsedDocument {
  path: string;
  title: string | null;
  docStatus: string | null;
  evidence: EvidenceClass;
  entries: Entry[];
  chunks: Chunk[];
}

const ID_MENTION = /\b(TWS-DT-\d{3}|TWS-\d{3,4}|EXP-\d{3,4})\b|\bResearch (\d{3})\b/g;

/** Canonical ID strings used everywhere (search, citations). */
export function canonicalResearchId(n: string): string {
  return `RES-${n}`;
}

export function mentionsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(ID_MENTION)) out.add(m[1] ?? canonicalResearchId(m[2]!));
  return [...out].sort();
}

function docEvidence(path: string): EvidenceClass {
  if (path.startsWith("doctrine/")) return "provisional_doctrine";
  if (path.startsWith("experiments/")) return "proposed_experiment";
  if (path.startsWith("research/") || path.startsWith("knowledge-library/")) return "provisional_research";
  if (path.startsWith("frameworks/") || /milestone-6[a-i]-\d/.test(path)) return "provisional_framework";
  return "reference";
}

const EVIDENCE_BY_KIND: Record<EntryKind, EvidenceClass> = {
  doctrine: "provisional_doctrine",
  experiment: "proposed_experiment",
  research: "provisional_research",
  tool: "provisional_framework",
};

const LIMITATION = /\[([^\]]*(?:recovered|paraphrase|pending|condensed|partial|unverified|missing)[^\]]*)\]/gi;

interface Line {
  n: number;
  text: string;
  start: number;
  end: number; // exclusive, excludes newline
  inFence: boolean;
}

function splitLines(text: string): Line[] {
  const enc = new TextEncoder();
  const lines: Line[] = [];
  let offset = 0;
  let fence = false;
  text.split("\n").forEach((t, i) => {
    const len = enc.encode(t).byteLength;
    const isFence = /^\s*(```|~~~)/.test(t);
    lines.push({ n: i + 1, text: t, start: offset, end: offset + len, inFence: fence || isFence });
    if (isFence) fence = !fence;
    offset += len + 1;
  });
  return lines;
}

const heading = (l: Line) => (l.inFence ? null : /^(#{1,6}) (.+?)\s*$/.exec(l.text));

function span(lines: Line[], from: number, to: number): Span {
  return { startLine: lines[from]!.n, endLine: lines[to]!.n, startByte: lines[from]!.start, endByte: lines[to]!.end };
}

function slice(lines: Line[], from: number, to: number): string {
  return lines.slice(from, to + 1).map((l) => l.text).join("\n");
}

function limitationsOf(text: string): string[] {
  return [...text.matchAll(LIMITATION)].map((m) => m[1]!.trim());
}

export function parseDocument(path: string, blobSha: string, text: string, maxTokens = 800): ParsedDocument {
  const lines = splitLines(text);
  const evidence = docEvidence(path);
  const titleLine = lines.find((l) => /^# /.test(l.text) && !l.inFence);
  const statusLine = lines.slice(0, 12).find((l) => /\bStatus:/i.test(l.text));
  const docStatus = statusLine ? statusLine.text.slice(statusLine.text.search(/Status:/i)).trim() : null;

  // Heading path for every line.
  const pathAt: string[][] = [];
  const stack: { level: number; title: string }[] = [];
  for (const l of lines) {
    const h = heading(l);
    if (h) {
      const level = h[1]!.length;
      while (stack.length && stack[stack.length - 1]!.level >= level) stack.pop();
      stack.push({ level, title: h[2]! });
    }
    pathAt.push(stack.map((s) => s.title));
  }

  const entries: Entry[] = [];
  let tableHeader: string | undefined;
  lines.forEach((l, i) => {
    if (l.inFence) return;
    if (/^\|/.test(l.text) && lines[i + 1] && /^\|[-:| ]+\|\s*$/.test(lines[i + 1]!.text)) tableHeader = l.text;
    // A header applies to continuation rows after blank lines, until the next heading.
    if (heading(l)) tableHeader = undefined;

    const push = (id: string, kind: EntryKind, to: number, header?: string) => {
      const body = slice(lines, i, to);
      entries.push({
        id,
        kind,
        evidence: EVIDENCE_BY_KIND[kind],
        path,
        headingPath: pathAt[i]!,
        text: body,
        tableHeader: header,
        limitations: limitationsOf(body),
        ...span(lines, i, to),
      });
    };

    if (path.startsWith("doctrine/")) {
      const d = /^(?:- |\| )(TWS-\d{3,4})(?::| \|)/.exec(l.text);
      if (d) push(d[1]!, "doctrine", i, /^\|/.test(l.text) ? tableHeader : undefined);
    }
    if (path.startsWith("experiments/")) {
      const e = /^\| (EXP-\d{3,4}) \|/.exec(l.text);
      if (e) push(e[1]!, "experiment", i, tableHeader);
    }

    const h = heading(l);
    if (!h) return;
    const level = h[1]!.length;
    let end = lines.length - 1;
    for (let j = i + 1; j < lines.length; j++) {
      const hj = heading(lines[j]!);
      if (hj && hj[1]!.length <= level) {
        end = j - 1;
        break;
      }
    }
    while (end > i && lines[end]!.text.trim() === "") end--;
    const r = /^Research (\d{3}):/.exec(h[2]!); // "Research 022 draft principles" is a doctrine section, not research
    if (r) push(canonicalResearchId(r[1]!), "research", end);
    const t = /^(TWS-DT-\d{3})\b/.exec(h[2]!);
    if (t) push(t[1]!, "tool", end);
  });

  // Research sections carry their own "Status:" line as a limitation.
  for (const e of entries) {
    if (e.kind !== "research") continue;
    const s = /\bStatus: ([^\n]+)/.exec(e.text);
    if (s) e.limitations.push(`Status: ${s[1]!.trim()}`);
    if (docStatus && /condensed|recovery|not verbatim|partial/i.test(docStatus)) e.limitations.push(docStatus);
  }
  // Table-row entries: keep cells that flag recovery or pending wording.
  for (const e of entries) {
    if (!e.text.startsWith("|")) continue;
    for (const cell of e.text.split("|").map((c) => c.trim())) {
      if (/recover|paraphrase|pending|partial|condensed|unverified/i.test(cell)) e.limitations.push(cell);
    }
  }
  for (const e of entries) e.limitations = [...new Set(e.limitations)];

  return {
    path,
    title: titleLine ? titleLine.text.replace(/^# /, "").trim() : null,
    docStatus,
    evidence,
    entries,
    chunks: chunk(path, blobSha, lines, pathAt, entries, maxTokens),
  };
}

const approxTokens = (s: string) => Math.ceil(s.length / 4);

/**
 * Chunks follow sections. A section that is too large is split at blank
 * lines or table-row boundaries; a table chunk always repeats its header.
 * Nothing is truncated: a single oversized block stays whole.
 */
function chunk(path: string, blobSha: string, lines: Line[], pathAt: string[][], entries: Entry[], maxTokens: number): Chunk[] {
  const chunks: Chunk[] = [];
  const sectionStarts: number[] = [0];
  lines.forEach((l, i) => {
    if (i > 0 && heading(l)) sectionStarts.push(i);
  });

  const emit = (from: number, to: number, header?: string) => {
    while (to > from && lines[to]!.text.trim() === "") to--;
    while (from < to && lines[from]!.text.trim() === "") from++;
    const body = slice(lines, from, to);
    if (!body.trim()) return;
    const sp = span(lines, from, to);
    const text = header && !body.startsWith(header) ? `${header}\n${body}` : body;
    const ids = entries.filter((e) => e.startByte >= sp.startByte && e.startByte < sp.endByte).map((e) => e.id);
    chunks.push({
      chunkId: createHash("sha256").update(`${blobSha}:${PARSER_VERSION}:${sp.startByte}-${sp.endByte}`).digest("hex").slice(0, 32),
      path,
      headingPath: pathAt[from]!,
      text,
      approxTokens: approxTokens(text),
      entryIds: [...new Set(ids)],
      mentions: mentionsIn(text),
      ...sp,
    });
  };

  sectionStarts.forEach((start, k) => {
    const end = (sectionStarts[k + 1] ?? lines.length) - 1;
    let from = start;
    let tokens = 0;
    let header: string | undefined;
    let chunkHeader: string | undefined;
    for (let i = start; i <= end; i++) {
      const l = lines[i]!;
      if (/^\|/.test(l.text) && lines[i + 1] && /^\|[-:| ]+\|\s*$/.test(lines[i + 1]!.text)) header = l.text;
      const isSeparator = /^\|[-:| ]+\|\s*$/.test(l.text);
      const boundary =
        !l.inFence &&
        (l.text.trim() === "" ||
          /^\s*(?:[-*+]|\d+\.) /.test(l.text) ||
          (/^\|/.test(l.text) && l.text !== header && !isSeparator));
      // Past 1.25x the target, any line start is acceptable: a line is never cut.
      const overflow = !l.inFence && tokens >= maxTokens * 1.25;
      if (tokens >= maxTokens && (boundary || overflow) && i > from) {
        emit(from, i - 1, chunkHeader);
        from = l.text.trim() === "" ? i + 1 : i;
        tokens = 0;
        chunkHeader = header && /^\|/.test(lines[from]?.text ?? "") ? header : undefined;
      }
      tokens += approxTokens(l.text) + 1;
    }
    if (from <= end) emit(from, end, chunkHeader);
  });
  return chunks;
}

export interface CorpusCounts {
  doctrine: number;
  experiment: number;
  research: number;
  tool: number;
}

export interface ParseReport {
  ok: boolean;
  parserVersion: string;
  documents: number;
  entries: number;
  chunks: number;
  distinct: CorpusCounts;
  expected: CorpusCounts;
  duplicates: { id: string; locations: string[] }[];
  researchSources: Record<string, number>;
  problems: string[];
}

/** KNO-M03-03: every expected ID present exactly once (research may have several sources). */
export function checkCounts(docs: ParsedDocument[], expected: CorpusCounts): ParseReport {
  const by: Record<EntryKind, Map<string, string[]>> = {
    doctrine: new Map(),
    experiment: new Map(),
    research: new Map(),
    tool: new Map(),
  };
  for (const d of docs) {
    for (const e of d.entries) {
      const loc = `${e.path}:${e.startLine}`;
      by[e.kind].set(e.id, [...(by[e.kind].get(e.id) ?? []), loc]);
    }
  }
  const distinct: CorpusCounts = {
    doctrine: by.doctrine.size,
    experiment: by.experiment.size,
    research: by.research.size,
    tool: by.tool.size,
  };
  const problems: string[] = [];
  for (const k of Object.keys(expected) as EntryKind[]) {
    if (distinct[k] !== expected[k]) problems.push(`${k}: expected ${expected[k]} distinct IDs, found ${distinct[k]}`);
  }
  const duplicates: ParseReport["duplicates"] = [];
  for (const k of ["doctrine", "experiment", "tool"] as const) {
    for (const [id, locations] of by[k]) if (locations.length > 1) duplicates.push({ id, locations });
  }
  for (const d of duplicates) problems.push(`duplicate definition ${d.id} at ${d.locations.join(", ")}`);
  const researchSources = Object.fromEntries([...by.research].map(([id, l]) => [id, l.length]));
  return {
    ok: problems.length === 0,
    parserVersion: PARSER_VERSION,
    documents: docs.length,
    entries: docs.reduce((n, d) => n + d.entries.length, 0),
    chunks: docs.reduce((n, d) => n + d.chunks.length, 0),
    distinct,
    expected,
    duplicates,
    researchSources,
    problems,
  };
}
