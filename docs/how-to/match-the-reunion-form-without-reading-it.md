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

   Add `"resolutionsKey": "in/resolutions.csv"` to apply your own answers to the ambiguous rows ([Resolve the ambiguous rows](#resolve-the-ambiguous-rows)). The response is counts: rows; respondents `exact`, `probable`, `ambiguous` and `none`; diff items `same`, `new`, `conflict` and `adds-birth-year`; emails total, matched, already on the allowlist and new; `allowlistMissing` (`1` when the allowlist object does not exist and was read as empty, so every matched email counts as new); facts rows by status (`adds-death-date`, `same`, `conflict`, `new-person`, `ambiguous`, `no-match`, `other-event`, `conflict-source`); `reviewRows` and `ambiguousRows` (the rows of the two files below); `names`, the name-layer telemetry; and `dates`, the date telemetry (numbers and shape labels only, see [How dates are read](#how-dates-are-read)). With a resolutions file the response also holds `resolutionsApplied`, `resolutionsAccepted`, `resolutionsRows`, `resolutionsUnknownKey` and `resolutionsUnknownId`. `headstoneSupersedes`, `headstoneSuperseded` and `headstoneSupersedesTree` count the headstone decisions ([Headstone precedence](#headstone-precedence)); `"headstonePrecedence": false` in the event turns the rule off.
5. Download the files from `out/` yourself (`aws s3 cp s3://<intake-bucket>/out/ . --recursive`). Do not hand them to an agent. They hold personal data and are for io only:
   - `review-ambiguous.csv`: the respondents and recovered facts whose name still fits two or more people (see [Resolve the ambiguous rows](#resolve-the-ambiguous-rows)). Columns: `row`, `source_group`, `string`, `event`, `parsed_date` (`year/month/day/precision`), `candidate_ids`, `candidate_names`, `candidate_years` (`birth/death` per candidate, `-` when unknown), `candidate_evidence` (the `why` labels per candidate), `covers` and `rowKey` (the four-part resolutions key to copy, see below; a row that stands for several source rows lists each distinct key, separated by `;`). Semicolons separate the candidates in each list column.
   - `review.csv`: one row per thing to decide, every status except `ambiguous` (`row`, `source`, `kind`, `form_value`, `tree_value`, `candidate_id`, `confidence`, `status`, `why`, `covers`, `rowKey`). Fill `status` with `accept` or `reject`; the rows that a resolution or the headstone rule decided arrive already filled in (see below), and `rowKey` is the four-part key of the row. `why` lists the evidence labels of the match (for example `surname:exact+given:nickname+birth:equal`) and `covers` the number of source rows one fact review row stands for, because identical names in one source group resolve once and fan out.
   - `dup-persons.csv`: pairs of tree records that look like one person (see [Duplicate persons](#duplicate-persons)).
   - `match.csv` (respondent row, Gramps ID, confidence), `invitees.csv` (email, Gramps ID, display name, on the allowlist, living), `gap.csv` (people mentioned who are not in the tree) and `allowlist-additions.json` (email to Gramps ID for matched respondents who are not on the allowlist).
6. Send the decisions back, either by row number or by uploading the marked file and naming it:

   ```json
   {"action": "decisions", "reviewKey": "out/review.csv", "acceptedRows": [1, 2, 7]}
   ```

   ```json
   {"action": "decisions", "reviewKey": "in/review-marked.csv"}
   ```

   Without `acceptedRows`, the rows whose `status` is `accept` are taken. The function writes `out/accepted.csv` and answers with the number of review rows, the number accepted and the number of unknown row numbers. The later fact-entry step reads `out/accepted.csv` on AWS too. To see what that step would do before anything is submitted, run [`plan`](#plan-what-the-accepted-rows-would-change).
7. Invoke with `aws lambda invoke --function-name hfy-intake --cli-binary-format raw-in-base64-out --payload '<json>' /dev/stdout`. The output is the counts above.

## How names are matched

Every name string goes through one layer, in this order ([`namelayer.mjs`](../../scripts/intake/namelayer.mjs), [`resolver.mjs`](../../scripts/intake/resolver.mjs)):

1. Normalise: case, diacritics, quotes, doubled tokens and doubled token runs, honorifics and suffixes, placeholders (`n/a`, `na`, `no`, `none`, `nil`, `unknown`, `single`, `nobody`, `not married`, dashes, a trailing `N/A`; in any name field, a spouse or child cell included, where they produce no rows). A Gramps ID in a name cell is a direct reference (`id:direct`). A bare four-digit year is not a name.
2. Parse into given tokens, surname candidates and the rest. Surname-first with a comma, a surname chain (every token is a candidate), slash spelling alternatives, a parenthesis read as a year, a maiden or alias surname, a relation phrase (`wife of`, `husband of`, `spouse of`) or a note, quoted nicknames and initials. A name that can be read in several ways keeps all of them.
3. Generate candidates: exact, phonetic (Soundex) and edit-distance surname variants, given-name nickname, initial and edit-distance variants. A surname alone never matches: a given name, an initial or a relation is always required. Three rules keep weak evidence out (HFY-TSK-453): the `given:initial` feature fires only when the written string's own given token is a single letter (a tree person's middle initial never matches a written name); a given name plus a relation (spouse, child, parent, sibling) never matches without surname evidence (exact, alias or maiden, phonetic), unless the written string has no surname at all (a given-name-only string leans on the relation); and a candidate whose recorded birth or death year is more than 15 years from the row's explicit, firm year is dropped for that row (the row becomes the next candidate or a new person; 2 to 15 years stays a conflict).
4. Score the evidence and record it as labels: surname `exact`, `alias`, `inherited` or `phonetic`; given `exact`, `nickname`, `initial` or `fuzzy`; birth year `equal`, `near` or `conflict`; death year `equal`; relation `spouse`, `child`, `parent` or `sibling`; `sex`. `exact` is a strong name plus a year or a relation, `probable` is a strong name alone or a first name with a year or relation, `ambiguous` is two candidates within one point or a birth year conflict, and `none` is the rest.
5. Propagate context: the form's surname column and the matched parent and other parent give a given-only child its candidate surnames, and the people matched exactly in one source group (same `source_ref`) seed relation context for the group's other rows.
6. Output: one resolution per distinct normalised name and context, fanned out to the source rows. A person matched by id is never `new-person`; a death year equal to the tree is `same`; a death or birth one year off the tree on a firm date is `same` with `date:near` in `why` (two to 15 years stays `conflict`); source rows that agree on a death year and differ only in month or day are `same` (or `adds-death-date`) with `day-differs` in `why`, since the tree stores years; `conflict-source` is for rows of different years across sources where the tree holds no death year; a burial row is compared only with other burial rows, never with a death row, and a burial 0 to 14 days after a recorded death day carries `burial:after-death`; a child row that matches a tree child with no birth year is `adds-birth-year`.

### Same names across generations

First and last names were reused many times across generations without suffixes or middle names, so a name alone never decides between two people who share it (io's ruling of 2026-11-28, HFY-TSK-458). Three checks tell them apart by years, relation and generation ([`plausible.mjs`](../../scripts/intake/plausible.mjs)); a candidate any of them rules out is dropped for that row, and the row falls to the next candidate or to a new person:

- Lifespan, `life:plausible` or `life:impossible` in `why`. The row's event year is compared with the candidate's recorded birth and death years: an event before the birth, or more than one year after the death, is impossible (a burial may follow the death by one year). A birth row is judged only against the death and a death row only against the birth, because a birth or death year that merely differs is the date evidence's `date:conflict`. With only one of the two years known, a 110-year life window applies. A weak date (about, before, after, derived) gets two years of room.
- Generation, `gen:match` or `gen:conflict`. The candidate's `generation` (from `person/graph.json`; computed from the unions when missing: the depth below the root ancestors of each connected group, partners on one level) is compared with the row's context: child of X is generation(X)+1, parent of X is -1, spouse and sibling the same; for a recovered-fact row with no stated relation, the generations of the other people matched in the same source group give a range. Equal adds one point; a difference of 1 is neutral; 2 or more rules the candidate out. Generations compare only inside one component.
- Age gaps, `age:implausible`: for a relation the row itself states (a relation phrase, or a form relative), a parent 14 to 60 years older than the child and spouses within 25 years; a candidate outside that is ruled out. A relation the tree already holds is not re-judged.

When two or more same-name candidates survive with equal evidence the row stays `ambiguous` and is never picked (counted in `sameNameTies`). When exactly one survives it is `exact` or `probable` as the class rules above allow, and carries `sameName:resolved-by-years`, `sameName:resolved-by-relation` or `sameName:resolved-by-generation` in `why`.

The `names` telemetry has `distinctStrings`, `classes`, `nonName`, `patterns` (strings parsed by each pattern), `layers` (strings whose class changed at each layer: `normalizeParse`, `candidates`, `scoring`, `context`), `features` (decisions each feature settled), `residual` (`none` and `ambiguous`), `direct`, `relationAnchored`, `contextRows` and `conflictSource`. Add `"compareLegacy": true` to the event to also run the previous classifier on every string: `names.legacy` then holds the number compared, the number that were `exact`, `exactLost` (previously exact strings that are no longer exact on the same person; the target is `0`) and the old-to-new class transitions.

## Resolve the ambiguous rows

Open `out/review-ambiguous.csv`, decide each row yourself, and upload a resolutions CSV (`in/resolutions.csv`) with two columns, `rowKey` and `grampsId`:

```csv
rowKey,grampsId
<source group>|<normalized string>|<normalized event>|<parsed date>,<Gramps ID or none>
```

- Copy the `rowKey` column of `review-ambiguous.csv`. It has four parts: the `source_group` column, a `|`, the `string` column normalized (lower case, no diacritics or punctuation, single spaces: the same `norm` the matcher uses), a `|`, the `event` column normalized, a `|`, and the parsed date as `year/month/day` with empty parts left empty: `1899/2/16` (a full day), `1901/3/` (month only), `1937//` (year only) and `//` (no date). A two-digit year that has several century readings writes them with `~` (`1879~1979/5/22`). The date has no precision. The `source_group` of a recovered fact is `<file name>:<normalized source_ref>`; a form respondent's is `form` with the event `respondent` and the form's birth year as the date (`1950//`). The whole key is compared in lower case.
- The four-part key matches only the rows with that exact parsed date, so two rows that differ only in date resolve separately. The legacy three-part key (the first three parts) still works and matches every row sharing the source group, string and event. When both match a row, the four-part key wins.
- `grampsId` is the person the row is, or `none` when the person is not in the tree (a new person). An id that is not in the tree is skipped and counted in `resolutionsUnknownId`.
- A resolution overrides the class of every row with that key: the row is `resolved`, and its status is worked out against the chosen person as usual (`same`, `conflict`, `adds-death-date`, `other-event`), or `new-person` for `none`. A resolution never writes to the tree.
- Every recovered-fact row resolved this way is written to `review.csv` (a `same` row too) with `status` `accept` and `resolution:accepted` in `why`, so the decision column is already filled: only high and medium confidence resolutions are uploaded. A `none` resolution is accepted as a new person. A row whose status against the chosen person is `conflict` keeps that label in `kind` and `confidence` and is still pre-accepted; a conflict between sources is decided by headstone precedence below, and a superseded row becomes `reject` instead. The diff items of a resolved form respondent stay blank: they are separate decisions.
- The response counts `resolutionsApplied` (keys that matched a row, a three-part key that a four-part key shadows included), `resolutionsRows` (rows overridden), `resolutionsAccepted` (recovered-fact rows pre-accepted) and `resolutionsUnknownKey` (keys that matched no row).

## Spouse rows

Each spouse string of the form (one per marriage) is matched on its own, not attached to the respondent's existing tree spouse ([`match.mjs`](../../scripts/intake/match.mjs)): given name, plus the respondent's surname (a married name) or the tree spouse's own surname, plus a spouse link to the matched respondent.

- `same`: the string is one of the respondent's tree partners. When only the respondent's surname was written, `why` is `alias:married-name` (the row appears in `review.csv` so the alias is visible, with no decision to make).
- `new`: the tree holds no such spouse in that marriage slot. `why` is `spouse:in-tree-unlinked` when the name exists elsewhere in the tree but is not this respondent's partner.
- `conflict`: only when the tree records a different spouse in the same marriage slot (the first form marriage against the first tree partner, and so on).
- The response counts `rules.spouseMarriedName` and `rules.spouseInTreeUnlinked`.

## Duplicate persons

The match writes `out/dup-persons.csv` (always, header only when there are none) and reports `dupPersons`. A pair is two tree records with the same given-name tokens (exact) and the same birth year (both present) that either have different surnames or differ in connectedness (one has no parents, spouse or child while the other has relatives). Columns: `idA`, `idB`, `nameA`, `nameB`, `birthA`, `deathA`, `birthB`, `deathB`, `parentsA`, `partnersA`, `childrenA`, the same three for B, and `reason` (`surname-differs`, `one-isolated`, or both joined by `+`). Two isolated records with one surname are not a pair: they stay ambiguous.

When the allowlist maps an email to one record of a pair and the form match is the other, the `allowlist-conflict` row of `review.csv` has `why` `allowlist-dup` and `allowlistDup` counts it (it is still counted in `emails.allowlistMismatch`).

## Manual rows

Add `"manualKey": "in/manual-rows.csv"` to the `match` event to append rows you or an agent worked out by hand. The file is CSV with the header `kind,candidate_id,related_id,form_value,tree_value,status,note` (the `kind` and `candidate_id` columns must exist, else `manual_header_mismatch`). Each row goes to the end of `out/review.csv`, after every matcher row, with `source` `manual`, `why` `manual:agent` plus `+<note>` when a note is given, `status` as written (blank is allowed), numbering continuing from the last matcher row, and `candidate_id` holding `candidate_id;related_id` (the related id only when given). A non-blank `candidate_id` or `related_id` that is not a Gramps ID in the tree skips the row and counts in `manualUnknownId`; the rows kept count in `manualRows`. Both keys appear only when `manualKey` is given.

## Headstone precedence

A headstone scrape supersedes other records when the person is probably the same (io, 2026-11-28). On by default; `"headstonePrecedence": false` in the `match` event turns it off. It only fills the `status` and `why` columns of `review.csv`; the matcher never writes the tree or a fact.

- It applies to a person matched `exact` or `probable`, or chosen by a resolution, one event type at a time (birth, death, marriage, any other event by its normalized text). An ambiguous, new-person or unmatched row never triggers it and is never rejected.
- A stone is a row whose `source_kind` is `cemetery`, with one firm parsed year: not approximate, not derived from an age, not a `before` or `after` bound, not a two-digit-year reading, and not marked `unreadable` in `date_precision` or `date_text`. Any other cemetery row never supersedes.
- When the stone's year differs from other (non-cemetery) rows for the same person and event, or from the tree's recorded birth or death year, the stone row gets `status` `accept` and `headstone:supersedes` in `why` (`headstone:supersedes-tree` for the tree year; both when both differ). Each differing non-cemetery row gets `status` `reject` and `headstone:superseded`. A row that agrees with the stone is left alone. A weak date (approximate, derived) differs only beyond its tolerance of one year (two for a derived year).
- The tree year is never changed. The stone row keeps its `conflict` label in `confidence`, so you see it differs from the tree.
- Stones of one person and event that disagree with each other do not supersede anything; they stay as they are (`day-differs` when they give different days of one year).
- The response counts `headstoneSupersedes` (stone rows accepted over other sources), `headstoneSuperseded` (rows rejected) and `headstoneSupersedesTree` (stone rows accepted over the tree year), as recovered-fact rows.

## How dates are read

The `date_text` of a recovered fact goes through [`dates.mjs`](../../scripts/intake/dates.mjs) (`parseDate`), a pure parser that returns year, month, day, precision (`day`, `month`, `year`, `about`, `before`, `after`, `none`), `approx` (a `?`, `about`, `c.`, `ca.`, `abt`), `derived` (the year came from an age), `censusYear`, `aliveYear` and a `shapeLabel` for telemetry. It reads: a year with a `(m/d)`, `(xx/xx)`, register citation or age in brackets; month-name dates in either order, with weekday, clock time and ordinals dropped; numeric `m d y`, `d.m.y` and ISO; `m/d/yy` (kept as the 1800s, 1900s and, when it is not in the future, 2000s alternatives, so the candidate's tree year picks the century); a Roman-numeral year written in capitals; `c.`, `about`, `before`, `after`, ranges and decades; an age with the year of its note (a weak, derived year, used for a birth only); and a census line, where the ages belong to named people and give a derived birth year only for the one name that matches the row's `person_as_written` (otherwise the census year only says "alive in that year").

The date is evidence in the name score, as labels in `why`: `date:year-equal` (strong), `date:day-equal` (small, when the tree holds the month and day), `date:near` (one year apart), `date:derived` (an age-derived year within two), `date:range` (a `before` or `after` that the tree year satisfies), `date:alive` (a census year inside the tree lifespan), `date:conflict` (the tree contradicts an explicit year, which lowers the score), `date:weak-conflict` (the same for a derived or approximate year) and `date:none`. A name that fits several people now resolves when exactly one of them fits the year and the others do not. Rows with the same normalized name and the same parsed date from several sources are one review row, and `covers` counts them.

The `dates` telemetry holds `strings` (distinct date texts), `gainedYear` (rows where the parser found a year the old four-digit rule did not), `ambiguousResolved` (rows the date settled that were ambiguous without it) and `byShape`, the same three counts per shape label. Labels only, never a value.

## Rule counters

The response carries `rules`: `yearGapDropped` (distinct strings that lost a candidate to the 15-year gap), `dateNear` (fact rows one year off the tree, counted as `same`), `dayDiffers`, `burialConsistent`, `spouseMarriedName` and `spouseInTreeUnlinked`. The same-name rules add `lifeImpossible`, `genConflict` and `ageImplausible` (candidates each rule ruled out, summed over distinct strings), `genMatch` (strings whose chosen candidate has `gen:match`), `sameNameResolved` (`years`, `relation` and `generation`: strings told apart from a same-name rival) and `sameNameTies` (strings left ambiguous between same-name candidates); `names` carries the same counts. A match the earlier rules made and these rules refuse is counted in `rulesDemoted`, not in `exactLost`. With `compareLegacy`, `rulesDemoted` (also in `names.legacy`) counts strings the earlier rules matched exact or probable and the initial, surname-evidence and year-gap rules now refuse or change; those are deliberate, so they are not counted in `exactLost`, which stays 0 on synthetic data. Rows with `date:near` or `day-differs` appear in `review.csv` as `fact:same` with the label in `why` and a blank status.

## Plan what the accepted rows would change

`plan` turns the accepted rows into a list of the changes a later submit step would make, and counts them against the API caps. It changes nothing: it writes no tree record, no app-table item and no allowlist, and its one output is `out/apply-plan.csv` in the intake bucket. Every row of that file has `state` `planned`; none is submitted.

```json
{"action": "plan", "reviewKey": "out/review.csv"}
```

It reads the rows of `reviewKey` (default `out/review.csv`) whose `status` is `accept`, through the same reader as `decisions`, and `out/invitees.csv` (override with `inviteesKey`; a missing file is counted as `allowlist.inviteesMissing`, not an error). Run it after the decisions are filled in.

| Class | Meaning | Rows it takes |
| --- | --- | --- |
| `noop` | Nothing to change. | `same`, a respondent match, a married-name spouse, a burial 0 to 14 days after a recorded death (`burial:after-death`), and a weak date beside an existing year. |
| `proposal-event` | A person in the tree and a fact to add: a Birth (year only, a day is dropped: `dob_not_allowed`), Death, Burial or Marriage event with its source. | `adds-death-date`, `conflict-source`, a birth year the tree lacks, a Marriage, a birth from a recovered fact where the tree has none. A Marriage belongs to a Family, so its row carries the flag `family-event`. |
| `proposal-correction` | The tree holds another value. | `conflict` rows, a form birth year that differs, and a headstone row that supersedes the tree (`headstone:supersedes-tree`). The row carries the tree's year in `existing_value`, and the submit step needs the existing Event's handle. |
| `new-relative` | A parent, spouse or child of a known anchor who is not in the tree, creatable by `POST /api/relationships` (a stub person). | A form `father_name`, `mother_name`, `spouse` or `child` row with an empty `tree_value`. The columns hold the anchor id, relation, given name, surname and (for a child) birth year. A parent's year is not in the review file (flag `birth-year-not-in-review`). |
| `new-person-gramps` | A recovered-record person with no tree match and no anchor. A generic Person create is refused for members and admins, so it needs Gramps desktop or the relationship wizard. | `fact:new-person`, grouped by source file. |
| `manual-gramps` | Everything the plan cannot classify, with a fixed `reason` label. | The manual rows (`merge-duplicate-person`, `add-alias`, `new-spouse`, `drop-placeholder`, any other kind as `manual:other`), `allowlist-conflict`, `no-match`, a relative's year (the relative's id is not in the row), a form child already in the tree (its id is not in the row), a spouse in the tree but unlinked, a different spouse or parent in the same slot, a burial that differs from the death year, a headstone-superseded row that was accepted anyway (`headstone-superseded-accepted`), an event type the plan does not cover (residence, baptism and the like), and a date that is missing or has several century readings. |
| `allowlist-add` | A respondent of `invitees.csv` who is matched and not on the allowlist. Listed with the email in `apply-plan.csv`; never published ([Add or remove a family member's access](manage-family-access.md)). | A matched respondent whose match review row is accepted or needed no review. A probable match with no decision yet is class `allowlist-hold`, reason `match-undecided`. |

`apply-plan.csv` columns: `plan_row`, `review_row`, `class`, `kind`, `person_id`, `relation`, `event_type` (`Birth`, `Death`, `Marriage`, `Burial` or `Other`), `date_text` (a proposed Event: normalized `YYYY`, `YYYY-MM` or `YYYY-MM-DD`; a `new-person-gramps` row: the text as written), `precision` (`day`, `month`, `year`, `about`, `before`, `after`), `source_key`, `citation_page`, `given`, `surname`, `birth_year`, `email`, `existing_value`, `reason`, `flags` (joined by `+`) and `state`. `source_key` is the source group (file name, colon, normalized `source_ref`), or `form`; the submit step creates each Source once per source key and cites it by handle, with `citation_page` as the Citation's page text. Rows that give the same person, event type, date and precision are one planned Event with several citations. `competing` in `flags` means one person has several different dates for one event type among the accepted rows: decide before submitting. Every row that has a name string fills `given` and `surname` through the name layer: `Last, First` is surname-first when a comma is present, otherwise the last word is the surname; a parenthesized maiden or alias, quoted nickname, honorific and suffix are dropped, each noted as a label in `flags` (`name-alias`, `name-suffix`, `name-no-surname`, `name-unparsed`). A `new-person-gramps` row carries `given`, `surname`, `event_type`, `date_text` and `precision` (from the date parser), `source_key` and `citation_page`; `Other` (`event-other` in `flags`) covers residence, baptism and the like. A relative's row cites the `form` source.

The response is counts only: `reviewRows`, `accepted`, `byClass`, `byClassKind` (class, then review kind; a manual kind outside the four known ones counts as `other`), `newPersonBySourceFile` (rows and distinct source groups per file), `personsAffected` (distinct tree people in proposal and new-relative rows), `sources` (Sources that would be created), `proposalRows`, `proposalEvents` (planned Events), `competingEvents`, `newRelatives`, `relationshipRequests`, `caps`, `submissions` (`sources`, `events`, `relationships`, `total`), `over24hCap`, `daysAtCap`, `overSubmissionCaps`, `allowlist` (`listed`, `held`, `inviteesMissing`), `planGaps` (per class: `rows` and how many of them have an empty `given`, `surname`, `eventType` or `dateText`; a live run must show zero of each for `new-person-gramps`) and `planRows`.

How the caps are counted (documented in [Editing API changes](../reference/api.md#editing-api-changes) and the relationship routes: 50 proposals per principal per 24 hours, and per submission 50 ops and 10 new objects). Each submission is one proposal. The model is conservative: an Event is 2 ops (create, add to the person's or family's `event_ref_list`) and 1 new object, plus 1 op and 1 new object per distinct Citation; a Source is 1 op and 1 new object, created in its own submissions first (10 per submission) so later submissions cite its handle. Events are packed in order until a cap is reached. Children go through `POST /api/relationships`: at most 10 per request, and each dated child is 2 new objects (Person and Birth) beside the new Family, so a request holds at most 4 dated children; a `parents` request and a `spouse` request are one each. `over24hCap` is the number of submissions beyond 50 in one day, and `daysAtCap` is the days the whole list takes at 50 a day. A direct `life_dates` suggestion has its own bucket of 300 per member per 24 hours and may serve the Death and Birth rows better than `POST /api/changes`; the plan does not assume it.

## What this does not do

- It does not publish the allowlist. `allowlist-additions.json` is an artifact; publishing the allowlist needs io's own go-ahead ([Add or remove a family member's access](manage-family-access.md)).
- It does not enter facts into the tree, and it never writes a death. `plan` only proposes: it submits nothing and publishes nothing.
- It does not run any ETL or `sync-admin` operation.

## If something looks wrong

- `s3_not_found`: the key is not in the intake bucket, or the site files are not rendered yet. Check the key you uploaded.
- `s3_get_failed`: S3 refused or failed a read (the role cannot tell a missing allowlist object from a denied one in the config bucket, so check that object exists with `aws s3api head-object`).
- `bad_key`: a key may use letters, digits and `. _ / = -`, with no `..`.
- A count that is not what you expect: open `review.csv` and `match.csv` yourself. Never paste a row into a session.
