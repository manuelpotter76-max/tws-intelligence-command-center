/**
 * M4-6: run one L01 audit from start to "waiting for review".
 *
 * Everything outside this function is passed in (database, fetcher, model), so
 * the whole flow is tested with fakes. The database functions enforce the hard
 * rules (lease, cancel, revoked access, page limit, budget); this code stops
 * as soon as any of them says no.
 */
import { extractPage, EXTRACT_VERSION } from "../audit/extract";
import { robotsAllows, type FetchResult } from "../audit/fetch";
import { draftFindings, FINDINGS_VERSION, type DraftResult, type KnowledgeRef } from "../audit/findings";
import type { ModelProvider } from "../audit/model";
import { checkPublicUrl, sameScope } from "../audit/net";
import { buildObservations, OBSERVE_VERSION, type SampledPage } from "../audit/observe";

export interface Claim {
  tenantId: string;
  taskId: string;
  fence: string;
  kind: string;
  payload: { mode?: string; url?: string; max_pages?: number };
  reservedCents: number;
}

/** Raised by the database layer when the worker must stop writing. */
export class WorkerStop extends Error {
  readonly why: "canceled" | "stale" | "revoked";
  constructor(why: "canceled" | "stale" | "revoked") {
    super(`worker stopped: ${why}`);
    this.name = "WorkerStop";
    this.why = why;
  }
}

export interface WorkerDb {
  /** false: the requester lost access and the task is now blocked. */
  savePage(c: Claim, page: FetchResult & { extractVersion: string | null }): Promise<boolean>;
  methods(c: Claim): Promise<{ refs: KnowledgeRef[]; snapshotId: string | null }>;
  /** Remaining cents after recording, or -1 when the reservation is exhausted (task blocked). */
  recordUsage(c: Claim, cents: number, note: string): Promise<number>;
  saveDraft(c: Claim, outcome: "full" | "partial" | "blocked", content: object, snapshotId: string | null): Promise<boolean>;
  complete(c: Claim, status: "review" | "completed" | "failed" | "canceled", reason?: string): Promise<void>;
  /** L02 update: the stored report and the owner's answers. null when the requester lost access. */
  followupInput(c: Claim): Promise<FollowupInput | null>;
  /** L02 update: save the next version. false when the requester lost access. */
  saveFollowup(c: Claim, outcome: "full" | "partial" | "blocked", content: object, snapshotId: string | null): Promise<boolean>;
}

export interface FollowupInput {
  parentTask: string;
  baseVersion: number;
  baseOutcome: "full" | "partial" | "blocked";
  content: unknown;
  answers: { id: string; question: string; answer: string }[];
}

export interface WorkerDeps {
  db: WorkerDb;
  fetchPage: (url: string) => Promise<FetchResult>;
  fetchRobots: (origin: string) => Promise<FetchResult>;
  provider: ModelProvider;
  signal?: AbortSignal;
}

export type RunResult =
  | { status: "review"; outcome: "full" | "partial" | "blocked"; pages: number; cents: number; draft: DraftResult["outcome"] }
  | { status: "stopped"; why: WorkerStop["why"] | "budget" }
  | { status: "failed"; reason: string };

const PRIORITY = /\/(?:contact|about|services?|schedule|book|booking|quote|estimate|request|appointment)s?(?:[-_/][^/]*)?\/?$/i;

/** Pick extra pages from the homepage's own links: same site, likely to show contact and services. */
export function choosePages(home: URL, links: { kind: string; resolved: string | null }[], extra: number): string[] {
  const out: string[] = [];
  const seen = new Set([home.toString()]);
  const candidates = links
    .filter((l) => l.kind === "internal" && l.resolved)
    .map((l) => new URL(l.resolved!))
    .filter((u) => sameScope(home, u) && !/\.(?:pdf|jpe?g|png|gif|webp|svg|zip|docx?|xlsx?)$/i.test(u.pathname));
  for (const u of [...candidates.filter((u) => PRIORITY.test(u.pathname)), ...candidates]) {
    if (out.length >= extra) break;
    const k = u.toString();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(k);
  }
  return out;
}

export async function runAudit(claim: Claim, deps: WorkerDeps): Promise<RunResult> {
  const { db } = deps;
  try {
    if (claim.kind !== "w01_review" || claim.payload.mode !== "L01") {
      await db.complete(claim, "failed", "unsupported audit kind or mode");
      return { status: "failed", reason: "unsupported audit kind or mode" };
    }
    const start = checkPublicUrl(claim.payload.url ?? "");
    if (!start.ok) {
      await db.complete(claim, "failed", `address refused: ${start.reason}`);
      return { status: "failed", reason: start.reason };
    }
    const home = start.url;
    const maxPages = Math.min(Math.max(claim.payload.max_pages ?? 3, 1), 10);

    // robots.txt: if it cannot be read, no restrictions were published.
    const robots = await deps.fetchRobots(home.origin);
    const rules = robots.outcome === "ok" ? (robots.body ?? "") : "";

    const pages: SampledPage[] = [];
    const visit = async (url: string): Promise<SampledPage | "stop"> => {
      const u = new URL(url);
      let result: FetchResult;
      if (!robotsAllows(rules, u.pathname)) {
        result = {
          outcome: "blocked", requestedUrl: url, finalUrl: null, fetchedAt: new Date().toISOString(), hops: [], httpStatus: null,
          contentType: null, bytes: 0, truncated: false, sha256: null, body: null, reason: "the site's robots.txt asks automated readers not to visit this page",
        };
      } else {
        result = await deps.fetchPage(url);
      }
      const facts = result.outcome === "ok" && result.body !== null ? extractPage(result.body, result.finalUrl ?? url) : null;
      if (!(await db.savePage(claim, { ...result, extractVersion: facts ? EXTRACT_VERSION : null }))) return "stop";
      const page = { fetch: result, facts };
      pages.push(page);
      return page;
    };

    const first = await visit(home.toString());
    if (first === "stop") return { status: "stopped", why: "revoked" };
    if (first.facts && maxPages > 1) {
      for (const url of choosePages(new URL(first.fetch.finalUrl ?? home.toString()), first.facts.links, maxPages - 1)) {
        if ((await visit(url)) === "stop") return { status: "stopped", why: "revoked" };
      }
    }

    const observations = buildObservations(pages);
    const readOk = pages.filter((p) => p.fetch.outcome === "ok");
    const fullyRead = readOk.length === pages.length && pages.every((p) => !p.fetch.truncated);

    let draft: DraftResult = { outcome: "provider_error", draft: null, calls: [], reason: "no page could be read, so no AI draft was requested" };
    let snapshotId: string | null = null;
    let spent = 0;
    const charged = { refused: false };
    if (readOk.length > 0) {
      const m = await db.methods(claim);
      snapshotId = m.snapshotId;
      const remaining = await db.recordUsage(claim, 0, "remaining before model call");
      if (remaining < 0) return { status: "stopped", why: "budget" };
      draft = await draftFindings({
        observations,
        knowledge: m.refs,
        provider: deps.provider,
        remainingCents: remaining,
        signal: deps.signal,
        charge: async (cents, note) => {
          spent += cents;
          charged.refused = (await db.recordUsage(claim, cents, note)) < 0;
          return !charged.refused;
        },
      });
      if (charged.refused) return { status: "stopped", why: "budget" }; // the database has blocked the task
    }

    const outcome = readOk.length === 0 ? "blocked" : fullyRead && draft.outcome === "drafted" ? "full" : "partial";
    const content = {
      mode: "L01",
      url: home.toString(),
      versions: { extract: EXTRACT_VERSION, observe: OBSERVE_VERSION, findings: FINDINGS_VERSION },
      pages: pages.map((p) => ({ url: p.fetch.requestedUrl, final_url: p.fetch.finalUrl, outcome: p.fetch.outcome, reason: p.fetch.reason, truncated: p.fetch.truncated })),
      coverage: observations.coverage,
      observations: observations.observations,
      draft: draft.draft,
      draft_status: draft.outcome,
      draft_note: draft.reason,
      model: { provider: deps.provider.name, calls: draft.calls },
      limitations: [
        ...(draft.outcome === "drafted" ? [] : [`The AI draft is not available: ${draft.reason ?? draft.outcome}. The evidence above was still collected.`]),
        "Internal first-pass review. Not reviewed yet. Not for sending to anyone.",
      ],
    };
    if (!(await db.saveDraft(claim, outcome, content, snapshotId))) return { status: "stopped", why: "revoked" };
    await db.complete(claim, "review");
    return { status: "review", outcome, pages: pages.length, cents: spent, draft: draft.outcome };
  } catch (e) {
    if (e instanceof WorkerStop) {
      if (e.why === "canceled") await db.complete(claim, "canceled").catch(() => undefined);
      return { status: "stopped", why: e.why };
    }
    const reason = e instanceof Error ? e.message.slice(0, 200) : "unexpected error";
    await db.complete(claim, "failed", reason).catch(() => undefined);
    return { status: "failed", reason };
  }
}
