// Verify the pinned knowledge commit against its manifest (KNO-M03-01/02).
// Usage: node --experimental-strip-types scripts/knowledge/verify.ts <path-to-tws-marketing-intelligence-clone> [report.json]
// Reads from the commit's tree via git, never from the working copy.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { RC10 } from "../../src/knowledge/baseline.ts";
import { parseLsTree, verifySnapshot } from "../../src/knowledge/manifest.ts";

const repo = process.argv[2];
const out = process.argv[3];
if (!repo) {
  console.error("Usage: verify.ts <clone-path> [report.json]");
  process.exit(2);
}
const git = (args: string[]) => execFileSync("git", ["-C", repo, ...args], { maxBuffer: 64 * 1024 * 1024 });

const resolved = git(["rev-parse", "--verify", `${RC10.commit}^{commit}`]).toString().trim();
if (resolved !== RC10.commit) throw new Error("pinned commit not found");

const tree = parseLsTree(git(["ls-tree", "-r", "-l", RC10.commit]).toString());
const report = verifySnapshot({
  baseline: RC10,
  tree,
  readBlob: (sha) => new Uint8Array(git(["cat-file", "blob", sha])),
});

const summary = {
  ok: report.ok,
  commit: report.commit,
  declaredRows: report.declaredRows,
  parsedRows: report.parsedRows,
  verifiedFiles: report.files.length,
  placeholders: report.placeholders.length,
  corpusFiles: report.totals.corpusFiles,
  corpusBytes: report.totals.corpusBytes,
  excludedPresent: report.excludedPresent,
  problems: report.problems,
};
console.log(JSON.stringify(summary, null, 2));
if (out) writeFileSync(out, JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 1);
