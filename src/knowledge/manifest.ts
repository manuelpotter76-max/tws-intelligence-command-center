import { createHash } from "node:crypto";
import type { Baseline } from "./baseline";

/** One entry of `git ls-tree -r -l <commit>`. */
export interface TreeEntry {
  mode: string;
  type: string;
  sha: string;
  size: number;
  path: string;
}

export interface ManifestRow {
  path: string;
  blobSha: string;
  bytes: number;
  line: number;
}

export interface VerifiedFile {
  path: string;
  blobSha: string;
  bytes: number;
  /** Independent SHA-256 over the raw bytes (hex). Never compared to blobSha. */
  sha256: string;
  placeholder: boolean;
}

export type Problem =
  | { code: "manifest_missing" | "manifest_hash_mismatch" | "manifest_truncated" | "manifest_malformed"; detail: string }
  | { code: "duplicate_path" | "missing_file" | "hash_mismatch" | "size_mismatch" | "reader_mismatch"; path: string; detail: string }
  | { code: "unexpected_file" | "unsupported_type"; path: string; detail: string };

export interface StagingReport {
  ok: boolean;
  repo: string;
  commit: string;
  manifestPath: string;
  manifestBlobSha: string;
  declaredRows: number | null;
  parsedRows: number;
  files: VerifiedFile[];
  placeholders: string[];
  excludedPresent: string[];
  problems: Problem[];
  totals: { corpusFiles: number; corpusBytes: number };
}

/** Git's blob id: sha1("blob <len>\0" + bytes). */
export function gitBlobSha(bytes: Uint8Array): string {
  const h = createHash("sha1");
  h.update(`blob ${bytes.byteLength}\0`);
  h.update(bytes);
  return h.digest("hex");
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Parses `git ls-tree -r -l` output. */
export function parseLsTree(output: string): TreeEntry[] {
  const entries: TreeEntry[] = [];
  for (const raw of output.split("\n")) {
    if (!raw.trim()) continue;
    const m = /^(\d{6}) (\w+) ([0-9a-f]{40})\s+(-|\d+)\t(.+)$/.exec(raw);
    if (!m) throw new Error(`Unrecognized ls-tree line: ${raw.slice(0, 120)}`);
    entries.push({ mode: m[1]!, type: m[2]!, sha: m[3]!, size: m[4] === "-" ? -1 : Number(m[4]), path: m[5]! });
  }
  return entries;
}

const ROW = /^\| (?<path>[^|]+?) \| (?<sha>[0-9a-f]{40}) \| (?<bytes>\d+) \|\s*$/;
const DECLARED = /All (\d+) in-scope blobs/;

/** Extracts the pinned file inventory table and the declared row count. */
export function parseManifest(text: string): { rows: ManifestRow[]; declared: number | null; malformed: string[] } {
  const lines = text.split("\n");
  const rows: ManifestRow[] = [];
  const malformed: string[] = [];
  const declared = DECLARED.exec(text);
  let inTable = false;
  lines.forEach((line, i) => {
    if (/^\| Path \| Git blob SHA \| Bytes \|/.test(line)) {
      inTable = true;
      return;
    }
    if (!inTable) return;
    if (/^\|[-:| ]+\|\s*$/.test(line)) return; // separator
    if (!line.startsWith("|")) {
      inTable = false;
      return;
    }
    const m = ROW.exec(line);
    if (!m?.groups) {
      malformed.push(`line ${i + 1}`);
      return;
    }
    rows.push({ path: m.groups.path!.trim(), blobSha: m.groups.sha!, bytes: Number(m.groups.bytes), line: i + 1 });
  });
  return { rows, declared: declared ? Number(declared[1]) : null, malformed };
}

/**
 * KNO-M03-01/02, KNO01: verify a pinned commit tree against its manifest.
 * Pure: the caller supplies the tree listing and a blob reader for that commit.
 */
export function verifySnapshot(input: {
  baseline: Baseline;
  tree: TreeEntry[];
  readBlob: (sha: string) => Uint8Array;
}): StagingReport {
  const { baseline, tree, readBlob } = input;
  const problems: Problem[] = [];
  const byPath = new Map(tree.map((e) => [e.path, e]));

  for (const e of tree) {
    if (e.type !== "blob" || e.mode === "120000" || e.mode === "160000") {
      problems.push({ code: "unsupported_type", path: e.path, detail: `${e.mode} ${e.type}` });
    }
  }

  const report: StagingReport = {
    ok: false,
    repo: baseline.repo,
    commit: baseline.commit,
    manifestPath: baseline.manifestPath,
    manifestBlobSha: baseline.manifestBlobSha,
    declaredRows: null,
    parsedRows: 0,
    files: [],
    placeholders: [],
    excludedPresent: [],
    problems,
    totals: { corpusFiles: 0, corpusBytes: 0 },
  };

  const manifestEntry = byPath.get(baseline.manifestPath);
  if (!manifestEntry) {
    problems.push({ code: "manifest_missing", detail: baseline.manifestPath });
    return report;
  }
  const manifestBytes = readBlob(manifestEntry.sha);
  if (
    manifestEntry.sha !== baseline.manifestBlobSha ||
    gitBlobSha(manifestBytes) !== baseline.manifestBlobSha ||
    manifestBytes.byteLength !== baseline.manifestBytes
  ) {
    problems.push({ code: "manifest_hash_mismatch", detail: "manifest differs from the pinned, owner-approved version" });
    return report;
  }

  const { rows, declared, malformed } = parseManifest(new TextDecoder().decode(manifestBytes));
  report.declaredRows = declared;
  report.parsedRows = rows.length;
  for (const where of malformed) problems.push({ code: "manifest_malformed", detail: where });
  if (declared === null || declared !== rows.length || rows.length !== baseline.expectedRows) {
    problems.push({
      code: "manifest_truncated",
      detail: `declared ${declared ?? "none"}, parsed ${rows.length}, expected ${baseline.expectedRows}`,
    });
  }

  const listed = new Set<string>();
  for (const row of rows) {
    if (listed.has(row.path)) {
      problems.push({ code: "duplicate_path", path: row.path, detail: `line ${row.line}` });
      continue;
    }
    listed.add(row.path);
    const entry = byPath.get(row.path);
    if (!entry) {
      problems.push({ code: "missing_file", path: row.path, detail: "listed in manifest, absent from commit" });
      continue;
    }
    if (entry.sha !== row.blobSha) {
      problems.push({ code: "hash_mismatch", path: row.path, detail: `tree ${entry.sha} vs manifest ${row.blobSha}` });
      continue;
    }
    if (entry.size !== row.bytes) {
      problems.push({ code: "size_mismatch", path: row.path, detail: `tree ${entry.size} vs manifest ${row.bytes}` });
      continue;
    }
    const bytes = readBlob(entry.sha);
    if (gitBlobSha(bytes) !== row.blobSha || bytes.byteLength !== row.bytes) {
      problems.push({ code: "reader_mismatch", path: row.path, detail: "bytes read do not hash to the listed blob" });
      continue;
    }
    const placeholder = bytes.byteLength === 0;
    if (placeholder) report.placeholders.push(row.path);
    report.files.push({ path: row.path, blobSha: row.blobSha, bytes: row.bytes, sha256: sha256Hex(bytes), placeholder });
  }

  const excluded = new Set(baseline.excludedPaths);
  for (const e of tree) {
    if (listed.has(e.path) || e.path === baseline.manifestPath) continue;
    if (excluded.has(e.path)) {
      report.excludedPresent.push(e.path);
      continue;
    }
    problems.push({ code: "unexpected_file", path: e.path, detail: "in commit but not in manifest or exclusion list" });
  }

  const corpus = report.files.filter((f) => !f.placeholder);
  report.totals = { corpusFiles: corpus.length, corpusBytes: corpus.reduce((n, f) => n + f.bytes, 0) };
  report.ok = problems.length === 0;
  return report;
}
