// Stage the pinned knowledge commit into the Command Center database (M2, ADR-0003).
// Usage: KNOWLEDGE_DB_URL=... node --experimental-strip-types scripts/knowledge/stage.ts <source-clone> [report.json]
//
// 1. Verifies the commit against its manifest (KNO-M03-01/02). Any problem: stop, nothing written.
// 2. Parses every corpus file and checks ID counts (KNO-M03-03). Any problem: stop, nothing written.
// 3. In ONE transaction, as the restricted knowledge_importer role, stages documents, entries
//    and chunks, then asks the database to recount. A failure rolls everything back.
// The new snapshot is only "staged". An owner must activate it in the app.
// Prints counts and hashes only, never corpus text.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import pg from "pg";
import { RC10 } from "../../src/knowledge/baseline.ts";
import { parseLsTree, verifySnapshot } from "../../src/knowledge/manifest.ts";
import { checkCounts, parseDocument, PARSER_VERSION } from "../../src/knowledge/parse.ts";
import { batches, chunkRows, documentRows, entryRows } from "../../src/knowledge/rows.ts";

const EXPECTED_DB_REF = "qsrhjmutyhxjhejvcgqj";
const repo = process.argv[2];
const url = process.env.KNOWLEDGE_DB_URL;
if (!repo || !url) {
  console.error("Usage: KNOWLEDGE_DB_URL=... stage.ts <source-clone> [report.json]");
  process.exit(2);
}
if (url.includes("upiviyzekrvwkwsdrunj")) {
  console.error("Refusing: that is the TampaWebsiteServices.com database.");
  process.exit(1);
}
if (process.env.ALLOW_LOCAL_DB !== "1" && !url.includes(EXPECTED_DB_REF)) {
  console.error(`Refusing: connection string is not for project ${EXPECTED_DB_REF}.`);
  process.exit(1);
}

const git = (args: string[]) => execFileSync("git", ["-C", repo, ...args], { maxBuffer: 64 * 1024 * 1024 });
const blob = (sha: string) => new Uint8Array(git(["cat-file", "blob", sha]));

if (git(["rev-parse", "--verify", `${RC10.commit}^{commit}`]).toString().trim() !== RC10.commit) {
  console.error("Pinned commit not found in the source clone.");
  process.exit(1);
}
const verified = verifySnapshot({ baseline: RC10, tree: parseLsTree(git(["ls-tree", "-r", "-l", RC10.commit]).toString()), readBlob: blob });
if (!verified.ok) {
  console.error("Manifest verification failed; nothing was written.");
  console.error(JSON.stringify(verified.problems, null, 2));
  process.exit(1);
}
const corpus = verified.files.filter((f) => !f.placeholder);
const docs = corpus.map((f) => parseDocument(f.path, f.blobSha, new TextDecoder("utf-8", { fatal: true }).decode(blob(f.blobSha))));
const counts = checkCounts(docs, RC10.expectedCounts);
if (!counts.ok) {
  console.error("Parse check failed; nothing was written.");
  console.error(JSON.stringify(counts.problems, null, 2));
  process.exit(1);
}

const report = {
  verified: {
    commit: verified.commit,
    manifestBlobSha: verified.manifestBlobSha,
    rows: verified.parsedRows,
    placeholders: verified.placeholders.length,
    corpusFiles: verified.totals.corpusFiles,
    corpusBytes: verified.totals.corpusBytes,
    excludedPresent: verified.excludedPresent,
  },
  parsed: { parserVersion: PARSER_VERSION, documents: counts.documents, entries: counts.entries, chunks: counts.chunks, distinct: counts.distinct },
  stagedAt: new Date().toISOString(),
};

const client = new pg.Client({ connectionString: url });
await client.connect();
let snapshot = "";
let state = "";
try {
  await client.query("begin");
  await client.query("set local role knowledge_importer");
  const begin = await client.query("select knowledge.stage_begin($1, $2, $3, $4, $5, $6) as id", [
    RC10.repo,
    RC10.commit,
    RC10.manifestBlobSha,
    PARSER_VERSION,
    JSON.stringify(RC10.expectedCounts),
    JSON.stringify(report),
  ]);
  snapshot = begin.rows[0].id as string;
  await client.query("select knowledge.stage_documents($1, $2)", [snapshot, JSON.stringify(documentRows(corpus, docs))]);
  for (const part of batches(entryRows(docs), 250)) {
    await client.query("select knowledge.stage_entries($1, $2)", [snapshot, JSON.stringify(part)]);
  }
  for (const part of batches(chunkRows(docs), 150)) {
    await client.query("select knowledge.stage_chunks($1, $2)", [snapshot, JSON.stringify(part)]);
  }
  state = (await client.query("select knowledge.stage_finish($1) as s", [snapshot])).rows[0].s as string;
  await client.query("commit");
} catch (err) {
  await client.query("rollback").catch(() => undefined);
  console.error("Staging failed and was rolled back; the database is unchanged.");
  console.error((err as Error).message);
  process.exit(1);
} finally {
  await client.end();
}

const summary = { snapshot, state, ...report };
console.log(JSON.stringify(summary, null, 2));
if (process.argv[3]) writeFileSync(process.argv[3], JSON.stringify(summary, null, 2));
process.exit(state === "staged" ? 0 : 1);
