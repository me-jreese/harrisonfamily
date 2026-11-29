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

   Add `"resolutionsKey": "in/resolutions.csv"` to apply your own answers to the ambiguous rows ([Resolve the ambiguous rows](#resolve-the-ambiguous-rows)). The response is counts: rows; respondents `exact`, `probable`, `ambiguous` and `none`; diff items `same`, `new`, `conflict` and `adds-birth-year`; emails total, matched, already on the allowlist and new; `allowlistMissing` (`1` when the allowlist object does not exist and was read as empty, so every matched email counts as new); facts rows by status (`adds-death-date`, `same`, `conflict`, `new-person`, `ambiguous`, `no-match`, `other-event`, `conflict-source`); `reviewRows` and `ambiguousRows` (the rows of the two files below); `names`, the name-layer telemetry; and `dates`, the date telemetry (numbers and shape labels only, see [How dates are read](#how-dates-are-read)). With a resolutions file the response also holds `resolutionsApplied`, `resolutionsRows`, `resolutionsUnknownKey` and `resolutionsUnknownId`.
5. Download the files from `out/` yourself (`aws s3 cp s3://<intake-bucket>/out/ . --recursive`). Do not hand them to an agent. They hold personal data and are for io only:
   - `review-ambiguous.csv`: the respondents and recovered facts whose name still fits two or more people (see [Resolve the ambiguous rows](#resolve-the-ambiguous-rows)). Columns: `row`, `source_group`, `string`, `event`, `parsed_date` (`year/month/day/precision`), `candidate_ids`, `candidate_names`, `candidate_years` (`birth/death` per candidate, `-` when unknown), `candidate_evidence` (the `why` labels per candidate) and `covers`. Semicolons separate the candidates in each list column.
   - `review.csv`: one row per thing to decide, every status except `ambiguous` (`row`, `source`, `kind`, `form_value`, `tree_value`, `candidate_id`, `confidence`, `status`, `why`, `covers`). Fill `status` with `accept` or `reject`. `why` lists the evidence labels of the match (for example `surname:exact+given:nickname+birth:equal`) and `covers` the number of source rows one fact review row stands for, because identical names in one source group resolve once and fan out.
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

## Resolve the ambiguous rows

Open `out/review-ambiguous.csv`, decide each row yourself, and upload a resolutions CSV (`in/resolutions.csv`) with two columns, `rowKey` and `grampsId`:

```csv
rowKey,grampsId
<source group>|<normalized string>|<normalized event>,<Gramps ID or none>
```

- `rowKey` is the `source_group` column, a `|`, the `string` column normalized (lower case, no diacritics or punctuation, single spaces: the same `norm` the matcher uses), a `|`, and the `event` column normalized. The `source_group` of a recovered fact is `<file name>:<normalized source_ref>`; a form respondent's is `form` with the event `respondent`. The whole key is compared in lower case.
- `grampsId` is the person the row is, or `none` when the person is not in the tree (a new person). An id that is not in the tree is skipped and counted in `resolutionsUnknownId`.
- A resolution overrides the class of every row with that key: the row is `resolved`, and its status is worked out against the chosen person as usual (`same`, `conflict`, `adds-death-date`, `other-event`), or `new-person` for `none`. A resolution never writes to the tree.
- The response counts `resolutionsApplied` (keys that matched a row), `resolutionsRows` (rows overridden) and `resolutionsUnknownKey` (keys that matched no row).

## How dates are read

The `date_text` of a recovered fact goes through [`dates.mjs`](../../scripts/intake/dates.mjs) (`parseDate`), a pure parser that returns year, month, day, precision (`day`, `month`, `year`, `about`, `before`, `after`, `none`), `approx` (a `?`, `about`, `c.`, `ca.`, `abt`), `derived` (the year came from an age), `censusYear`, `aliveYear` and a `shapeLabel` for telemetry. It reads: a year with a `(m/d)`, `(xx/xx)`, register citation or age in brackets; month-name dates in either order, with weekday, clock time and ordinals dropped; numeric `m d y`, `d.m.y` and ISO; `m/d/yy` (kept as the 1800s, 1900s and, when it is not in the future, 2000s alternatives, so the candidate's tree year picks the century); a Roman-numeral year written in capitals; `c.`, `about`, `before`, `after`, ranges and decades; an age with the year of its note (a weak, derived year, used for a birth only); and a census line, where the ages belong to named people and give a derived birth year only for the one name that matches the row's `person_as_written` (otherwise the census year only says "alive in that year").

The date is evidence in the name score, as labels in `why`: `date:year-equal` (strong), `date:day-equal` (small, when the tree holds the month and day), `date:near` (one year apart), `date:derived` (an age-derived year within two), `date:range` (a `before` or `after` that the tree year satisfies), `date:alive` (a census year inside the tree lifespan), `date:conflict` (the tree contradicts an explicit year, which lowers the score), `date:weak-conflict` (the same for a derived or approximate year) and `date:none`. A name that fits several people now resolves when exactly one of them fits the year and the others do not. Rows with the same normalized name and the same parsed date from several sources are one review row, and `covers` counts them.

The `dates` telemetry holds `strings` (distinct date texts), `gainedYear` (rows where the parser found a year the old four-digit rule did not), `ambiguousResolved` (rows the date settled that were ambiguous without it) and `byShape`, the same three counts per shape label. Labels only, never a value.

## What this does not do

- It does not publish the allowlist. `allowlist-additions.json` is an artifact; publishing the allowlist needs io's own go-ahead ([Add or remove a family member's access](manage-family-access.md)).
- It does not enter facts into the tree, and it never writes a death.
- It does not run any ETL or `sync-admin` operation.

## If something looks wrong

- `s3_not_found`: the key is not in the intake bucket, or the site files are not rendered yet. Check the key you uploaded.
- `s3_get_failed`: S3 refused or failed a read (the role cannot tell a missing allowlist object from a denied one in the config bucket, so check that object exists with `aws s3api head-object`).
- `bad_key`: a key may use letters, digits and `. _ / = -`, with no `..`.
- A count that is not what you expect: open `review.csv` and `match.csv` yourself. Never paste a row into a session.
