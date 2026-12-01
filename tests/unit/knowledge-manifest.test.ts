import { describe, expect, it } from "vitest";
import type { Baseline } from "@/knowledge/baseline";
import { gitBlobSha, parseLsTree, verifySnapshot, type TreeEntry } from "@/knowledge/manifest";

// Synthetic fixture only (no corpus content). KNO-M03-01/02, KNO01.
const enc = new TextEncoder();
type Files = Record<string, string>;

function build(files: Files, opts: { manifestRows?: string[]; declared?: number; extraTree?: TreeEntry[] } = {}) {
  const blobs = new Map<string, Uint8Array>();
  const tree: TreeEntry[] = [];
  const add = (path: string, text: string) => {
    const bytes = enc.encode(text);
    const sha = gitBlobSha(bytes);
    blobs.set(sha, bytes);
    tree.push({ mode: "100644", type: "blob", sha, size: bytes.byteLength, path });
    return { sha, size: bytes.byteLength };
  };
  const rows: string[] = [];
  for (const [path, text] of Object.entries(files)) {
    const { sha, size } = add(path, text);
    rows.push(`| ${path} | ${sha} | ${size} |`);
  }
  const tableRows = opts.manifestRows ?? rows;
  const manifest = [
    "# Fixture manifest",
    `All ${opts.declared ?? tableRows.length} in-scope blobs from nontruncated tree.`,
    "| Path | Git blob SHA | Bytes |",
    "|---|---|---:|",
    ...tableRows,
    "",
    "## Release controls",
  ].join("\n");
  const m = add("manifest.md", manifest);
  for (const e of opts.extraTree ?? []) tree.push(e);
  const baseline: Baseline = {
    repo: "fixture/repo",
    commit: "0".repeat(40),
    manifestPath: "manifest.md",
    manifestBlobSha: m.sha,
    manifestBytes: m.size,
    expectedRows: opts.declared ?? tableRows.length,
    excludedPaths: ["CHANGELOG.md"],
    expectedCounts: { doctrine: 0, experiment: 0, research: 0, tool: 0 },
  };
  const readBlob = (sha: string) => {
    const b = blobs.get(sha);
    if (!b) throw new Error("no blob");
    return b;
  };
  return { tree, baseline, readBlob, rows, blobs };
}

const FILES: Files = {
  "doctrine/doc.md": "# Doctrine\n- D-001 example\n",
  "research/r1.md": "# Research 001\ntext\n",
  "governance/.gitkeep": "",
};

describe("git blob hashing", () => {
  it("matches git's id for the empty blob", () => {
    expect(gitBlobSha(new Uint8Array())).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
  });

  it("parses ls-tree output and flags symlinks and submodules", () => {
    const out = [
      "100644 blob e69de29bb2d1d6434b8b29ae775ad8c2e48c5391       0\ta/.gitkeep",
      "120000 blob 1111111111111111111111111111111111111111      10\tlink",
      "160000 commit 2222222222222222222222222222222222222222       -\tsub",
    ].join("\n");
    const t = parseLsTree(out);
    expect(t.map((e) => e.path)).toEqual(["a/.gitkeep", "link", "sub"]);
    expect(t[2]!.size).toBe(-1);
  });
});

describe("verifySnapshot (KNO-M03-01)", () => {
  it("accepts a tree that matches its manifest and excludes placeholders", () => {
    const f = build(FILES);
    const r = verifySnapshot(f);
    expect(r.problems).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.parsedRows).toBe(3);
    expect(r.placeholders).toEqual(["governance/.gitkeep"]);
    expect(r.totals.corpusFiles).toBe(2);
    expect(r.files.every((x) => /^[0-9a-f]{64}$/.test(x.sha256))).toBe(true);
  });

  it("allows tree files on the pinned exclusion list, and records them", () => {
    const f = build({ ...FILES, "CHANGELOG.md": "log" }, {});
    // CHANGELOG is listed by build(); rebuild manifest without it
    const g = build(FILES, { extraTree: [f.tree.find((e) => e.path === "CHANGELOG.md")!] });
    const r = verifySnapshot(g);
    expect(r.ok).toBe(true);
    expect(r.excludedPresent).toEqual(["CHANGELOG.md"]);
  });
});

describe("verifySnapshot blocks (KNO-M03-02, KNO01)", () => {
  const codes = (r: ReturnType<typeof verifySnapshot>) => r.problems.map((p) => p.code);

  it("tampered file: tree content differs from the manifest hash", () => {
    const f = build(FILES);
    const e = f.tree.find((x) => x.path === "research/r1.md")!;
    const bytes = enc.encode("# Research 001\nEDITED\n");
    e.sha = gitBlobSha(bytes);
    e.size = bytes.byteLength;
    f.blobs.set(e.sha, bytes);
    const r = verifySnapshot(f);
    expect(r.ok).toBe(false);
    expect(codes(r)).toContain("hash_mismatch");
  });

  it("reader returns bytes that do not match the listed blob", () => {
    const f = build(FILES);
    const e = f.tree.find((x) => x.path === "research/r1.md")!;
    f.blobs.set(e.sha, enc.encode("# Research 001\ntexT\n"));
    expect(codes(verifySnapshot(f))).toContain("reader_mismatch");
  });

  it("missing file listed in the manifest", () => {
    const f = build(FILES);
    f.tree = f.tree.filter((x) => x.path !== "doctrine/doc.md");
    expect(codes(verifySnapshot(f))).toContain("missing_file");
  });

  it("unexpected file not in manifest or exclusion list", () => {
    const f = build(FILES, {
      extraTree: [{ mode: "100644", type: "blob", sha: "a".repeat(40), size: 3, path: "doctrine/secret-notes.md" }],
    });
    const r = verifySnapshot(f);
    expect(codes(r)).toContain("unexpected_file");
    expect(r.ok).toBe(false);
  });

  it("truncated inventory: a row is gone but the declared count is not", () => {
    const f0 = build(FILES);
    const f = build(FILES, { manifestRows: f0.rows.slice(0, 2), declared: 3 });
    expect(codes(verifySnapshot(f))).toContain("manifest_truncated");
  });

  it("duplicate path in the manifest", () => {
    const f0 = build(FILES);
    const f = build(FILES, { manifestRows: [...f0.rows, f0.rows[0]!] });
    expect(codes(verifySnapshot(f))).toContain("duplicate_path");
  });

  it("manifest itself differs from the pinned version", () => {
    const f = build(FILES);
    f.baseline = { ...f.baseline, manifestBlobSha: "b".repeat(40) };
    const r = verifySnapshot(f);
    expect(codes(r)).toEqual(["manifest_hash_mismatch"]);
    expect(r.files).toEqual([]);
  });

  it("manifest missing from the commit", () => {
    const f = build(FILES);
    f.tree = f.tree.filter((x) => x.path !== "manifest.md");
    expect(codes(verifySnapshot(f))).toEqual(["manifest_missing"]);
  });

  it("symlink or submodule anywhere in the tree", () => {
    const f = build(FILES, {
      extraTree: [
        { mode: "120000", type: "blob", sha: "c".repeat(40), size: 9, path: "CHANGELOG.md" },
        { mode: "160000", type: "commit", sha: "d".repeat(40), size: -1, path: "vendor" },
      ],
    });
    const c = codes(verifySnapshot(f));
    expect(c.filter((x) => x === "unsupported_type")).toHaveLength(2);
  });

  it("malformed row inside the inventory table", () => {
    const f0 = build(FILES);
    const f = build(FILES, { manifestRows: [...f0.rows, "| broken row | nothex | 12 |"] , declared: 3 });
    expect(codes(verifySnapshot(f))).toContain("manifest_malformed");
  });
});
