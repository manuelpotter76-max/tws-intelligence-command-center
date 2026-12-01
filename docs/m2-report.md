# M2 report: knowledge engine

Prepared 2026-12-01 by Claude (developer) for Manny Potter (project owner).
Scope: M2 from the M0 handoff: "verified manifest importer, parser, exact ID/fulltext, ACL-before-rank, source spans, version/rollback, approved snapshot; exact-ID and retrieval gates, no embedding dependency." It also carries one M1 condition: encrypted backups.
M2 authorized in chat 2026-12-01 09:24 ET. M3 has not started and needs separate authorization.

## Summary

The RC.10 library is verified, parsed, stored as an immutable snapshot, activated by the owner, and searchable in the app with exact citations. Access is granted per workspace, role and purpose, and checked before anything is ranked. Rollback and withdrawal work. Backups now include the library and are encrypted. CI is green on every merge.

One acceptance gate could not be run: retrieval quality (recall@8 on labeled queries). No gold query set exists yet (decision D09). Details below.

## What was built

| Item | What it is | Merged |
| --- | --- | --- |
| M2-1 | ADR-0003 (knowledge design) and the recorded reviewer waiver | #5, 09:40 |
| M2-2 | Manifest verifier: every file checked against the pinned RC.10 list | #5 |
| M2-3 | Parser: IDs, exact line/byte spans, table headers, source warnings, chunks | #6, 09:48 |
| M2-4 | Storage: immutable snapshots, restricted importer role, activate/rollback/withdraw, grants | #7, 10:07 |
| M2-5 | Retrieval: exact IDs, then full-text search, access filtered before ranking, citation check | #7 |
| M2-6 | Loader job, Knowledge screen, runbook, backups cover the library | #13, 10:14 |
| M2-7 | Encrypted backups (AES-256, owner-held passphrase) | #14, 10:40; fix #15, 10:53 |

Live: https://tws-intelligence-command-center.vercel.app/app/knowledge
Database migrations 0600 to 0800 applied to `qsrhjmutyhxjhejvcgqj`.

## The live library

| | |
| --- | --- |
| Source | `tws-marketing-intelligence` at RC.10 commit `96a408a`, manifest blob `db50587` |
| Verified | 115 of 115 manifest rows, 5 placeholders excluded, 5 known exclusions, 0 problems |
| Corpus | 110 documents, 1,039,025 bytes |
| IDs (found / expected) | doctrine 742/742, experiments 721/721, research 81/81, tools 114/114, duplicates 0 |
| Stored | 1,720 entries, 1,288 passages. The database recounted these itself before marking the snapshot staged. |
| Snapshot | `9a202e94-3279-4633-b63e-9e6ae6428e21`, staged 15:28 UTC by the loader job, activated by the owner in the app |
| Access | One grant: owner, purpose `internal_research`, all five namespaces |
| First search | `TWS-DT-074` returned with file, lines 68 to 78, version `96a408a` (owner screenshot, retrieval log) |

## Evidence

**Tests: 148, all passing in CI** (47 unit, 101 database). M2 added 31 unit tests (manifest, parser), 13 storage tests and 15 retrieval tests.

**Mutation checks** (break a rule on purpose and confirm a test fails):

| Broken rule | Result |
| --- | --- |
| Revoked grants still honored | Caught |
| Grant's role not checked | Caught |
| Non-owners can activate or grant | Caught (3 tests) |
| Namespace filter removed from full-text search | **Not caught at first.** De-duplication picked the in-grant copy but listed the out-of-grant copy's location. The test was strengthened, and now it's caught. |
| Library passages editable after staging | First attempt was blocked by a second guard. With the guard also removed, caught. |

**Bugs found by the tests before merge:**
1. Section titles like "Research 022 draft principles" were counted as research entries (290 false sources).
2. The backup checksum path would have broken the restore drill.
3. The backup cleanup couldn't delete container-owned files. Encryption worked, and nothing unencrypted was uploaded.

**Backup with the library:** run 2026-12-01 15:55 UTC passed. The backup was encrypted, its checksum verified, then it was decrypted and restored. All public tables kept RLS, all 17 policies, 3 append-only logs, 4 knowledge immutability triggers, 3,008 knowledge rows, and the live pointer.

**Live permissions checked:** `anon` has no access. Staff can't read `knowledge` tables and can only call the approved functions. Only `knowledge_importer` can stage. The database login can switch into `knowledge_importer` and nothing more.

## Acceptance cases (KNO)

| Case | What it requires | Status | Evidence |
| --- | --- | --- | --- |
| KNO-M03-01 | Manifest matches the tree, placeholders excluded | **Pass** | Real RC.10 run and the live loader job |
| KNO-M03-02 | Tampered, missing or truncated input blocks; prior snapshot intact | **Pass** | 13 unit cases + DB test (failed snapshot can't activate, active one untouched) |
| KNO-M03-03 | All IDs preserved, none lost or duplicated | **Pass** | 742/721/81/114, DB recount, 0 duplicates |
| KNO-M03-04 | Exact ID returns entry, version, span | **Pass** | DB test + live search |
| KNO-M03-05 | Relevant results, or the gap recorded | **Pass (behavior)** | Lexical match and gap reporting tested. Quality gate not run (see below) |
| KNO-M03-06 | Proposed experiment never shown as a result | **Pass** | Unit + DB tests; evidence class fixed by kind |
| KNO-M03-07 | Condensed sources keep their limitation | **Pass** | 126 entries carry warnings; shown as "Caution" in the app |
| KNO-M03-08 | Cross-workspace and purpose denial before ranking | **Pass** | DB tests + mutation check |
| KNO-M03-09 | Revoked access blocks the next call | **Pass** | Grant and membership revocation tests |
| KNO-M03-10 | Conflicting approved policy blocks | **Not applicable** | RC.10 has no approved policy. Everything is provisional or proposed |
| KNO-M03-11 | Injected text can't expand permissions | **Pass (structural)** | Search output is data only; nothing in M2 acts on it. Test shows no permission change |
| KNO-M03-12 | Unverifiable citation rejected | **Pass** | `knowledge_verify_citation` tests |
| KNO-M03-13 | Rollback restores the right index | **Pass** | DB tests; pointer version shown in results. No caches exist to invalidate |
| KNO-M03-14 | Budget exhaustion returns partial | **Pass** | Token-budget test |
| KNO-M03-15 | Deletion propagates | **Not applicable in M2** | Withdrawal removes a version from search. Deletion and retention are M5 |
| KNO-M03-16 | Duplicates don't inflate evidence | **Pass** | Collapsed to one result with every location kept |
| KNO01 | Hash mismatch blocks retrieval | **Pass** | A mismatched snapshot can't become active |
| KNO02 | Draft doctrine can't authorize action | **Pass (structural)** | Every result is labeled provisional and data only |
| Retrieval quality | exact-ID 100% on a fixture set; recall@8 >= 0.90 on labeled queries | **Not run** | No gold query set exists (D09). Exact-ID passes on fixtures and every ID is stored, but recall wasn't measured |

## Time

| | |
| --- | --- |
| M2 build | 2026-12-01, 09:24 to about 11:05 ET |
| Developer (Claude) active time | about 1.7 hours, from session and merge timestamps, not a time clock. The handoff estimated 28 to 44 engineering hours for a human developer. |
| Owner time | not tracked. Mostly approvals, the read-only GitHub key, the backup passphrase, activating the library and granting access |

## Cost

No new paid services in M2. Running costs are unchanged from the M1 report: about $30 a month, or about $10 if Vercel Pro was already on the team.

- **Supabase:** the library adds about 3,000 rows, a few MB, well within the Pro plan.
- **GitHub Actions:** a few extra minutes, within the free tier.
- **Vercel:** usage within the plan.

## Open items and risks

| # | Item | Severity | Recommendation |
| --- | --- | --- | --- |
| 1 | Retrieval quality isn't measured yet (no gold queries, D09) | Medium before M4 | Before M4 relies on search, label 50 to 100 real questions with the IDs that should answer them. Then measure recall and decide on search changes. |
| 2 | No independent reviewer (owner waiver, D06) | Process | Waiver covers M2 only, per ADR-0003. Independent security and QA review stays mandatory at M5. |
| 3 | The read-only GitHub key expires in 90 days (about 2027-03-01) | Low | Renew per the runbook. Only needed to load a new version. |
| 4 | Losing the backup passphrase makes old backups unreadable | Low with care | Keep it in your password manager (runbook). |
| 5 | 13 passages are 800 to 1,022 approximate tokens (sections of long lines; no line cut) | Low | Review with the gold queries in item 1. |
| 6 | The loader glue script is tested by its real run, not an automated test. Its parts are unit and DB tested. | Low | Add a fixture-repo integration test if the loader changes. |
| 7 | The Knowledge screen has no automated browser tests. It was checked by the owner's live use. | Low | Add end-to-end tests when M4 screens arrive. |
| 8 | Dependabot #1 and #2 (Actions v4 to v7) still open. GitHub flags Node 20 actions as deprecated. | Low | Merge them. Hold #3 (ESLint 10) and #4 (TypeScript 7). |

## Recommendation for M3

M2 meets its scope with test evidence, apart from the retrieval quality gate. That gate is blocked by a missing owner decision (D09), not by code. I recommend:

1. Accept M2, with item 1 recorded as open.
2. Before or alongside M3, the owner provides the gold question set (D09), so retrieval can be measured before M4 depends on it.
3. Authorize M3 separately. Per the handoff, M3 covers deterministic calculators with units, decimals and unknowns, synthetic imports and lineage, all golden and invalid fixtures passing, and no live connectors (16 to 24 engineering hours).

## Owner sign-off

- [x] I reviewed this report and the evidence above.
- [x] M2 accepted as complete, with open item 1.
- [x] M3 authorized (separately), with conditions: none stated

Name / date: Manny Potter, accepted M2 and authorized M3 in chat 2026-12-01 11:02 ET
