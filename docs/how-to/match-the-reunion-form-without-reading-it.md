# How to match the reunion form without reading it

Use this page to match the reunion Google Form export (and the recovered-facts files) to the family tree. The matching runs on AWS in the Lambda `hfy-intake` (HFY-TSK-448, HFY-PLN-005); no agent reads a raw cell.

## The rule

No agent ever reads the raw strings of the form responses or any full file of personal data. A script on AWS reads them and returns **counts, ids and category labels only**. The response and the logs never carry a name, email, place, note or cell value, and an error is a fixed code string (`form_header_mismatch`, `s3_not_found`, `bad_key`, `unknown_action`, `internal_error` and the like). The values that are needed (the review list, the invitees) are written to the `out/` prefix of the intake bucket, for io to open. The function never writes to the site bucket and never changes the tree: it proposes, and a death found in a recovered fact is shown for review only.

## Before you start

- The stack is [`infrastructure/hfy-intake.yaml`](../../infrastructure/hfy-intake.yaml), a new stack. It does not touch `<app-stack>`, the site bucket's policy or the distribution. Its function reads `person/*` of `<site-bucket>` and the one object `config/userGrampsID.json` of `<config-bucket>` (the app stack's `ConfigBucket`), and reads, lists and writes only its own bucket. Everything in the intake bucket expires after 30 days.
- To deploy it, build the package with `bash scripts/intake/package.sh` (no `npm install`, no token). It prints `CodeKey`. Upload `dist/hfy-intake.zip` to `<code-bucket>/<CodeKey>`, then create the stack with the parameters `SiteBucket`, `ConfigBucket` (default `harrisonfamily`, as in the app stack), `CodeBucket` and `CodeKey` through a reviewed change set. A code change is a new key. The stack output `IntakeBucketName` is `<intake-bucket>`.
- Check the live state before you rely on it: `aws lambda get-function --function-name hfy-intake` answers, and its configuration names the two bucket variables.

## Steps

1. Export the form sheet ("Form Responses 1") as CSV. Keep the header row.
2. Upload it with a presigned URL, so the file never passes through an agent: `aws s3 presign` does not sign an upload, so use a short script or the console to create a presigned `PUT` for `s3://<intake-bucket>/in/form.csv`, then `curl -T form.csv "<url>"`. Do the same for each recovered-facts TSV (`in/facts-<name>.tsv`, header `source_kind, source_ref, person_as_written, relation_hint, event, date_text, date_precision, place, confidence, note`).
3. Summarize, to see the shape of the export (row count and how many rows fill each mapped field):

   ```json
   {"action": "summarize", "formKey": "in/form.csv"}
   ```

   A `form_header_mismatch` error means the export's columns have moved. The column map is by index, in [`scripts/intake/columns.mjs`](../../scripts/intake/columns.mjs), with the header text recorded in its comment: re-check it against the header row of the new export, and nothing else.
4. Match:

   ```json
   {"action": "match", "formKey": "in/form.csv", "factsKeys": ["in/facts-<name>.tsv"]}
   ```

   The response is counts: rows; respondents `exact`, `probable`, `ambiguous` and `none`; diff items `same`, `new`, `conflict` and `adds-birth-year`; emails total, matched, already on the allowlist and new; `allowlistMissing` (`1` when the allowlist object does not exist and was read as empty, so every matched email counts as new); facts rows by status (`adds-death-date`, `same`, `conflict`, `new-person`, `ambiguous`, `no-match`, `other-event`, `conflict-source`); and `names`, the name-layer telemetry (numbers only, see [How names are matched](#how-names-are-matched)).
5. Download the files from `out/` yourself (`aws s3 cp s3://<intake-bucket>/out/ . --recursive`). Do not hand them to an agent. They hold personal data and are for io only:
   - `review.csv`: one row per thing to decide (`row`, `source`, `kind`, `form_value`, `tree_value`, `candidate_id`, `confidence`, `status`, `why`, `covers`). Fill `status` with `accept` or `reject`. `why` lists the evidence labels of the match (for example `surname:exact+given:nickname+birth:equal`) and `covers` the number of source rows one fact review row stands for, because identical names in one source group resolve once and fan out.
   - `match.csv` (respondent row, Gramps ID, confidence), `invitees.csv` (email, Gramps ID, display name, on the allowlist, living), `gap.csv` (people mentioned who are not in the tree) and `allowlist-additions.json` (email to Gramps ID for matched respondents who are not on the allowlist).
6. Send the decisions back, either by row number or by uploading the marked file and naming it:

   ```json
   {"action": "decisions", "reviewKey": "out/review.csv", "acceptedRows": [1, 2, 7]}
   ```

   ```json
   {"action": "decisions", "reviewKey": "in/review-marked.csv"}
   ```

   Without `acceptedRows`, the rows whose `status` is `accept` are taken. The function writes `out/accepted.csv` and answers with the number of review rows, the number accepted and the number of unknown row numbers. The later fact-entry step reads `out/accepted.csv` on AWS too.
7. Invoke with `aws lambda invoke --function-name hfy-intake --cli-binary-format raw-in-base64-out --payload '<json>' /dev/stdout`. The output is the counts above.

## How names are matched

Every name string goes through one layer, in this order ([`namelayer.mjs`](../../scripts/intake/namelayer.mjs), [`resolver.mjs`](../../scripts/intake/resolver.mjs)):

1. Normalise: case, diacritics, quotes, doubled tokens and doubled token runs, honorifics and suffixes, placeholders (`n/a`, `na`, `no`, dashes, a trailing `N/A`). A Gramps ID in a name cell is a direct reference (`id:direct`). A bare four-digit year is not a name.
2. Parse into given tokens, surname candidates and the rest. Surname-first with a comma, a surname chain (every token is a candidate), slash spelling alternatives, a parenthesis read as a year, a maiden or alias surname, a relation phrase (`wife of`, `husband of`, `spouse of`) or a note, quoted nicknames and initials. A name that can be read in several ways keeps all of them.
3. Generate candidates: exact, phonetic (Soundex) and edit-distance surname variants, given-name nickname, initial and edit-distance variants. A surname alone never matches: a given name, an initial or a relation is always required.
4. Score the evidence and record it as labels: surname `exact`, `alias`, `inherited` or `phonetic`; given `exact`, `nickname`, `initial` or `fuzzy`; birth year `equal`, `near` or `conflict`; death year `equal`; relation `spouse`, `child`, `parent` or `sibling`; `sex`. `exact` is a strong name plus a year or a relation, `probable` is a strong name alone or a first name with a year or relation, `ambiguous` is two candidates within one point or a birth year conflict, and `none` is the rest.
5. Propagate context: the form's surname column and the matched parent and other parent give a given-only child its candidate surnames, and the people matched exactly in one source group (same `source_ref`) seed relation context for the group's other rows.
6. Output: one resolution per distinct normalised name and context, fanned out to the source rows. A person matched by id is never `new-person`; a death year equal to the tree is `same`; two source rows that give different days of one death year are `conflict-source`; a child row that matches a tree child with no birth year is `adds-birth-year`.

The `names` telemetry has `distinctStrings`, `classes`, `nonName`, `patterns` (strings parsed by each pattern), `layers` (strings whose class changed at each layer: `normalizeParse`, `candidates`, `scoring`, `context`), `features` (decisions each feature settled), `residual` (`none` and `ambiguous`), `direct`, `relationAnchored`, `contextRows` and `conflictSource`. Add `"compareLegacy": true` to the event to also run the previous classifier on every string: `names.legacy` then holds the number compared, the number that were `exact`, `exactLost` (previously exact strings that are no longer exact on the same person; the target is `0`) and the old-to-new class transitions.

## What this does not do

- It does not publish the allowlist. `allowlist-additions.json` is an artifact; publishing the allowlist needs io's own go-ahead ([Add or remove a family member's access](manage-family-access.md)).
- It does not enter facts into the tree, and it never writes a death.
- It does not run any ETL or `sync-admin` operation.

## If something looks wrong

- `s3_not_found`: the key is not in the intake bucket, or the site files are not rendered yet. Check the key you uploaded.
- `s3_get_failed`: S3 refused or failed a read (the role cannot tell a missing allowlist object from a denied one in the config bucket, so check that object exists with `aws s3api head-object`).
- `bad_key`: a key may use letters, digits and `. _ / = -`, with no `..`.
- A count that is not what you expect: open `review.csv` and `match.csv` yourself. Never paste a row into a session.
