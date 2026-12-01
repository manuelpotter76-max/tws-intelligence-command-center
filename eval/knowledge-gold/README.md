# Knowledge library test questions (development set, draft v0.1)

`dev-v0.json` holds 60 questions used to check whether the knowledge search finds the right entries. It follows M0-07 section 2: exact IDs, concepts, missing or conflicting topics, and status or permission cases.

**This is a draft written by Claude for the owner to correct.** The expected answers are Claude's judgment of which entries are relevant. Until the owner (or a reviewer the owner picks) has checked them, they are not an accepted standard.

## How to correct a question

Each question looks like this:

```json
{ "id": "KQ-015", "stratum": "concept", "query": "lead response time", "ids": [],
  "expected_ids": ["TWS-DT-080", "RES-056"], "expected_outcome": "answer", "note": "" }
```

- To add a missing correct answer, add its ID to `expected_ids`.
- To remove a wrong one, delete it from `expected_ids`.
- To change the wording, edit `query`.
- Leave a reason in `note`.

You can also just send the changes in chat ("KQ-015 should also include TWS-DT-079") and Claude will make them.

## What the outcomes mean

| expected_outcome | Correct behavior |
|---|---|
| answer | The expected IDs appear in the top 8 results |
| abstain | The library does not cover this. Nothing should be cited as support |
| missing | The requested ID does not exist and is listed as missing |
| partial | Some requested IDs were found and the rest are listed as missing |
| unauthorized | The purpose has no grant, so nothing is returned |

## The holdout set is not here, on purpose

M0-07 also calls for 40 locked holdout questions. They must be written by the owner or reviewer and kept outside this repository, so the search and prompts are never tuned on them. Claude should not see them before the final evaluation.

## Scope of the labels

Expected IDs cover tools (TWS-DT) and research (RES) entries. Doctrine (TWS-) and experiment (EXP-) entries are labeled only in exact-ID and status questions. Adding doctrine labels to concept questions is a good correction to make.

See `baseline-2026-12-01.md` for how the current search scores on this draft.
