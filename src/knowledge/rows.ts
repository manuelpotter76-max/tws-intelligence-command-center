import type { VerifiedFile } from "./manifest";
import type { ParsedDocument } from "./parse";

/** Row payloads for the knowledge.stage_* functions. Shared by the importer and the tests. */

export function documentRows(files: Pick<VerifiedFile, "path" | "blobSha" | "sha256" | "bytes">[], docs: ParsedDocument[]) {
  const byPath = new Map(files.map((f) => [f.path, f]));
  return docs.map((d) => {
    const f = byPath.get(d.path);
    if (!f) throw new Error(`No verified file for ${d.path}`);
    return {
      path: d.path,
      blob_sha: f.blobSha,
      sha256: f.sha256,
      bytes: f.bytes,
      title: d.title,
      doc_status: d.docStatus,
      namespace: d.evidence,
    };
  });
}

export function entryRows(docs: ParsedDocument[]) {
  return docs.flatMap((d) =>
    d.entries.map((e) => ({
      entry_id: e.id,
      kind: e.kind,
      namespace: e.evidence,
      path: e.path,
      heading_path: e.headingPath,
      start_line: e.startLine,
      end_line: e.endLine,
      start_byte: e.startByte,
      end_byte: e.endByte,
      body: e.text,
      table_header: e.tableHeader ?? null,
      limitations: e.limitations,
    })),
  );
}

export function chunkRows(docs: ParsedDocument[]) {
  return docs.flatMap((d) =>
    d.chunks.map((k) => ({
      chunk_id: k.chunkId,
      path: k.path,
      heading_path: k.headingPath,
      start_line: k.startLine,
      end_line: k.endLine,
      start_byte: k.startByte,
      end_byte: k.endByte,
      body: k.text,
      approx_tokens: k.approxTokens,
      entry_ids: k.entryIds,
      mentions: k.mentions,
    })),
  );
}

export function batches<T>(rows: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}
