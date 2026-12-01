# ADR-0003: Knowledge engine (M2)

Status: accepted for M2, 2026-12-01 (owner authorized M2 in chat, 09:24 ET)

Requirements: FR02, FR10, W05 (minimal), KNO01-02, KNO-M03-01 to 16 (M2-applicable), DBSEC-04/05, DT104/DT113. Design source: `technology/m0-03-knowledge-intelligence-engine.md` in `tws-marketing-intelligence`.

## Decision

- **Source:** the `tws-marketing-intelligence` repo at the RC.10 candidate commit `96a408af4c094d40bb99fc3bfe9b5d0ece832813` only. No branch-tip polling and no automatic updates. A new commit means a new, separately approved snapshot.
- **Allowlist:** the 115 rows of `methodology/milestone-7d-3-release-manifest.md` at that commit, pinned by its Git blob SHA (`db50587a5a69e3d33882405543adff5ffde1ad18`, 14716 bytes). Tree files outside the manifest are accepted only if they're on a pinned exclusion list (`src/knowledge/baseline.ts`). Anything else blocks staging.
- **Integrity:** every file is checked against its Git blob SHA and byte size, read from the commit tree (`git ls-tree` / `git cat-file`), not the working copy. Symlinks, submodules, missing, duplicate or unexpected paths, and a truncated manifest all block staging. An independent SHA-256 over the raw bytes is recorded alongside. The two hashes are never compared with each other.
- **Placeholders:** empty `.gitkeep` files are verified, then excluded from the corpus.
- **Shared corpus:** knowledge is a shared, read-only corpus, not tenant data. Access goes through explicit grants (workspace, role, purpose, snapshot) and is filtered before ranking. No customer data ever enters the corpus.
- **Authority:** retrieved text is data. It never grants tools, permissions or policy. Content is labeled by status: provisional doctrine, proposed experiment, research, administrative.
- **Retrieval:** exact ID lookup first, then Postgres full-text search. No embeddings in M2.
- **Lifecycle:** stage (immutable) → staging report → owner review → owner activates with MFA (atomic pointer) → rollback only to a prior, still-authorized snapshot. A failed staging run never changes the active snapshot.
- **Importer:** the staging tool runs from a checkout of the pinned commit, locally or in CI, never inside the web app. It writes through dedicated database functions as a restricted importer role, never with the service-role key.

## Alternatives considered

- Reading via the GitHub API at runtime: rejected. It would put a GitHub token into the web app and add a live dependency.
- Embeddings or hybrid search now: deferred until gold queries show lexical search gaps (M0-03).
- A copy of the corpus committed into this repo: rejected. Tests use synthetic fixtures. The real RC.10 run is recorded as evidence, not committed.

## Accepted risk: no independent reviewer for M2 (D06)

On 2026-12-01 at 09:26 ET, the owner chose to waive the independent reviewer for M2 and approve merges himself. The M0 handoff requires an independent human reviewer and "no self-approval" (D06). This waiver departs from that requirement.

Consequences and mitigations:
- Every merge still needs green CI, mutation checks on security rules, and an evidence note in the commit.
- The M2 report lists every KNO case as pass, fail, blocked or not run. Nothing is silently skipped.
- Independent security and QA review remains mandatory at M5 (per the handoff). This waiver doesn't extend to M5 or M6.
