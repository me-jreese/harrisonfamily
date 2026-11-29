# How to apply the intake plan to the Gramps tree

Use this page to put the accepted intake rows into your Gramps tree from your own Mac, and then push them to the website with the Gramps sync add-on. The script is `gramps/scripts/intake_apply.py` (HFY-TSK-455, HFY-PLN-005). It reads `out/apply-plan.csv`, which the `hfy-intake` plan action writes (`scripts/intake/plan.mjs`), and edits the tree with the Gramps Python API, in two parts (io's ruling, 2026-11-29): part 1 changes only people already in the tree, and part 2 creates new people only after you have approved each one in a review file.

## Why this route

The web route sends each planned change as a proposal, and the website takes at most 50 proposals per 24 hours (`docs/reference/api.md`). This route does not touch that cap. The script changes your tree, and the add-on's desktop push goes through the sync API, which has no proposal cap: it is the same push you already use for your own edits. The add-on still applies its own rules to what the script made (below), and the website's merge rules still apply.

## Before you start

- **Gramps closed.** The script refuses a tree that has a `lock` file (exit `75`), exactly as the add-on does.
- **The plan file**, downloaded from the intake bucket: `out/apply-plan.csv`.
- **A folder for the backup**, outside the repository. The backup is the whole tree, so never put it in the repository or paste it anywhere.
- Gramps 6.0.6 on this Mac. The script needs the Python inside `Gramps.app`; use the shim, which also gives the run a throwaway `GRAMPSHOME` unless you set one.

## The two parts

| Part | What it does | Creates a Person or Family |
| --- | --- | --- |
| **1. Existing people** (`--apply --scope existing`) | Events and corrections, alternate names, parent years and names for parents already in the tree, the approved person merge, and new-person rows that resolve to one same-name person already in the tree. Sources, Citations, Events and Notes on those people. | Never. A row that needs a new Person or a new Family (a new child, spouse or parent, a new person, the placeholder for an unknown parent, or a new family between two people already in the tree) is counted as `rows deferred to part 2`. |
| **2. New people** (`--propose-new`, then `--apply-new`) | `--propose-new` writes a review file of every new person the plan would create. You approve or reject each in it. `--apply-new` creates only the approved ones, with their events, citations and family links. | Only the approved ones. |

`--scope all` is the old all-in-one apply: part 1 and part 2 together, with no review. `--apply` refuses to run without `--scope`, so nothing is applied by accident.

## Steps

Every command runs through the shim, from the repository root.

1. **Close Gramps**, including every edit window.
2. **Run a dry run.** It is the default, opens the tree read-only and changes nothing. Without `--scope` it reports both scopes, one block each (`scope: existing`, then `scope: all`), so you see what part 1 would do and what is left for part 2:

   ```bash
   GRAMPSHOME=<your Gramps home> gramps/tests/gramps/gramps-shim.sh --script gramps/scripts/intake_apply.py \
     --tree "<tree name>" --plan <path>/apply-plan.csv --report <private folder>/apply-report.csv
   ```

   `<tree name>` is the name in Gramps' Family Trees manager. Use the real `GRAMPSHOME` only for the dry runs and the applies, and only for your own tree. The dry run runs the same code as the apply over an in-memory copy, so its counts are the apply's counts. Read them: rows read, rows per class, what would be created (persons, events, citations, sources, families, tags, notes, alternate names), what would be edited, what is deferred to part 2, and what would be skipped and why.
3. **Part 1: apply to the people already in the tree**, with a backup folder:

   ```bash
   GRAMPSHOME=<your Gramps home> gramps/tests/gramps/gramps-shim.sh --script gramps/scripts/intake_apply.py \
     --tree "<tree name>" --plan <path>/apply-plan.csv \
     --apply --scope existing --backup-dir <backup folder>
   ```

   The script refuses `--apply` without `--scope` and without `--backup-dir`. It first writes a full `.gramps` export of the tree there and prints only the file name and its size, then edits the tree in one transaction per plan group. A transaction that fails is rolled back and the run stops. The run prints `created persons: 0` and `created families: 0`; read `rows deferred to part 2`.
4. **Part 2, step 1: write the review file.** A dry run that never edits the tree. It computes every new Person the plan would create (new children, spouses and parents, new-person groups with no same-name person in the tree, same-name ties, and the `Unknown Unknown` placeholders for an unknown parent), plus any new family that links only people already in the tree. The file path must be outside the repository:

   ```bash
   GRAMPSHOME=<your Gramps home> gramps/tests/gramps/gramps-shim.sh --script gramps/scripts/intake_apply.py \
     --tree "<tree name>" --plan <path>/apply-plan.csv \
     --propose-new <private folder>/proposed-new.csv
   ```

   It prints counts only: proposals written, new people, placeholders, new families, a count per reason, and the plan rows covered. Run it after part 1 so the file lists only what is left.
5. **Review the file.** Open `proposed-new.csv` in a spreadsheet or editor and fill the `status` column of each row with `approved` or `rejected`. See [The review file](#the-review-file). A blank or any other value is not approved, and nothing is created for it.
6. **Part 2, step 2: create the approved people**, with a backup folder:

   ```bash
   GRAMPSHOME=<your Gramps home> gramps/tests/gramps/gramps-shim.sh --script gramps/scripts/intake_apply.py \
     --tree "<tree name>" --plan <path>/apply-plan.csv \
     --apply-new --review <private folder>/proposed-new.csv --backup-dir <backup folder>
   ```

   It writes the backup first, then creates only the people whose rows say `approved` (any case), with their events, citations and family links, one transaction per plan group, and runs only the plan rows those people cover. Add `--dry-run` to see the counts without editing. It prints the review rows approved, rejected and undecided, `links skipped (the proposal is not approved)`, and `skipped, proposal not approved`.
7. **Open Gramps and run Website sync > Check, then Apply** ([Sync Gramps with the website](sync-gramps-with-the-website.md), [Install the add-on](install-the-gramps-sync-addon.md)). Read the Check first. The add-on may hold some items by its own rules: a person merge, a new record whose ID is in the website's block, a note that its text scan flags. A held item stays in Gramps until you fix it; that is the rule at work, not a fault of the script.
8. **Check the result** on the website with a signed-in view, as you would after any push.

## When the add-on holds text for a phone number

The add-on holds an outgoing free-text field when its phone scan finds a number: the status lists it as rule `scan.phone`, with the field's path (a Citation's `page`, a Source's `abbrev`, or an attribute's `value`). The scan reads digit groups joined by spaces or dashes whose total is seven or more as a phone number. Plan text such as a folder name with a date and a photo number (`<folder> 08132011 203jpg`) or file names with digit groups trips it, and so can a key hash that opens with seven digits.

The script no longer writes such text. Every free-text value it writes (a Citation page, a Source title and abbreviation, a Note, an alternate name) goes through the add-on's own scanner (`hfygramps/scanner.py`, so the verdict is the add-on's) and is rewritten until the scan passes:

1. A 6-to-8-digit group that is one valid date (`YYYYMMDD`, `MMDDYYYY` or `DDMMYYYY`) becomes `D Mon YYYY`. A group that reads as two different dates (`05062011`) is not guessed.
2. If the scan still holds the text, the digit groups are separated by a word (`no.`, then `file`).
3. As a last resort a held run becomes its digit count and four letters of a hash.

An `hfy-intake-key` that the scan would hold is stored behind a leading `k` (a hash is lowercase hex and never holds a `k`). The key itself, which decides whether a row was already applied, is always computed from the plan's own fields, and a rerun reads the stored value back, so rows stay recognised. The run prints `free-text values rewritten for the phone scan`.

**Repair what an earlier run left held.** `--repair-holds` finds every object that carries the `hfy-intake` tag (Citations, Sources, Events, Notes, and the names and attributes of Persons) whose text the scan would hold, and rewrites it with the same helper. It needs no plan. It is a dry run unless you add `--apply`, which needs `--backup-dir` exactly as the other modes do and refuses a tree that is open in Gramps (exit `75`). It prints counts only: `tagged objects examined`, `objects repaired`, `fields rewritten` and `still held after repair` (which must be `0`; the run exits `1` otherwise). A second run changes nothing.

```bash
GRAMPSHOME=<your Gramps home> gramps/tests/gramps/gramps-shim.sh --script gramps/scripts/intake_apply.py \
  --tree "<tree name>" --repair-holds                                   # dry run: counts only
GRAMPSHOME=<your Gramps home> gramps/tests/gramps/gramps-shim.sh --script gramps/scripts/intake_apply.py \
  --tree "<tree name>" --repair-holds --apply --backup-dir <backup folder>
```

Then run Website sync > Check again; the held objects are changed, so the add-on pushes them.

## The review file

`--propose-new` writes one row per proposed new person (and one per new family that links only people already in the tree), with these columns, in Gramps terms. The file holds names, so it is private: keep it out of the repository and out of any chat.

| Column | Holds |
| --- | --- |
| `proposal_key` | A stable hash. It is the `hfy-intake-key` the person would carry, so it does not change from run to run, and it does not depend on the row numbers. |
| `status` | Blank. You write `approved` or `rejected`. Only `approved` creates anything. |
| `gramps_class` | `Person`, or `Family` for a new family between people already in the tree. |
| `given`, `surname`, `alternate_names`, `gender` | The name and sex the person would get. Alternate names are `given surname:type`, separated by `;`. |
| `is_placeholder` | `yes` for the `Unknown Unknown` stand-in for an unknown parent (it carries the `hfy-placeholder` attribute). |
| `events` | `Type:date text:precision`, separated by `;`, for example `Birth:1950:year`. |
| `citations` | `source title:page`, separated by `;`. |
| `family_links` | `role:anchor`, separated by `;`. The anchor is a Gramps ID of a person in the tree, or the `proposal_key` of another new person: `child-of:I0005`, `spouse-of:<proposal_key>`, `parent-of:I0187`. A Family row lists `father:`, `mother:` and `child:`. |
| `plan_rows` | The plan row numbers the proposal covers, separated by `;`. `--apply-new` runs exactly these rows for an approved proposal. |
| `reason` | Why the person is new: no match (the name is not in the tree), no same-name person fits, a same-name tie, or a relative of an anchor (`new child of I0203; no match`). |

Only `proposal_key` and `status` are read for the decision (and `plan_rows` to pick the rows), so changing a name in the file changes nothing: fix a name in Gramps afterwards. Rules for `--apply-new`:

- A key counts as approved only when every row with that key says `approved`.
- A link to a person you did not approve is skipped and counted. The one such link is the placeholder: the placeholder family is created only when its child is approved and the placeholder is approved too. If the child is approved and the placeholder is not, the child is created without that family (the family link is counted as skipped). If the placeholder is approved and the child is not, nothing is created. Decide a child and its placeholder together: the run does not come back to a skipped link on a later run.
- A rerun creates nothing twice: each created person carries its `proposal_key` as `hfy-intake-key`, and the run reports `approved proposals already in the tree`.
- `approved proposals this plan no longer proposes` counts approved keys that the plan does not produce now (for example, a plan that was regenerated). Nothing is created for them.

### Move the file to and from the intake bucket

The review file is yours alone; if you keep your working copy in the intake bucket, use the AWS CLI with your own profile (never paste the file anywhere):

```bash
aws s3 cp <private folder>/proposed-new.csv s3://<intake-bucket>/out/proposed-new.csv --profile <profile>   # upload
aws s3 cp s3://<intake-bucket>/out/proposed-new.csv <private folder>/proposed-new.csv --profile <profile>   # download your completed copy
```

The bucket expires objects after 30 days (`infrastructure/hfy-intake.yaml`). The script reads only the local file.

## What it does

| Plan class | What the script does |
| --- | --- |
| `noop` | Counts the row. Nothing else. |
| `proposal-event` | Adds the event (Birth, Death, Burial, Marriage, or another type) to the person with that Gramps ID, with the parsed date, a Citation (page = `citation_page`) and one Source per `source_key`. A death or birth becomes the person's death or birth reference. A Marriage goes on the person's only family. |
| `proposal-correction` | Replaces the date of the person's existing event of that type (a headstone supersedes), adds the Citation, and adds a Note on the event with the old and the new value. A birth note holds the year only. |
| `new-relative` | Part 2 (`--scope all` too). `child` and `spouse` rows create the person and link them (see Family choice and Same-name people below); a `father` or `mother` row goes through the parent rules below. |
| `new-person-gramps` | Part 1 when the name resolves to one same-name person in the tree (the rows are added to them); otherwise part 2. Creates the person with their events and citations. Rows with the same normalised name, event type and year become one person. Needs `given` and `surname` in the row. When the name is already in the tree, the same-name rules below decide. |
| `manual-gramps` | Every kind that carries a person ID and a value is applied: `father_name`, `mother_name`, `father_year`, `mother_year`; `spouse` and `child` rows; `manual:add-alias`; `manual:new-spouse`; `fact:other-event` rows with an event type and a date; `manual:merge-duplicate-person`. A row with no person ID, an `allowlist-conflict`, or another kind is skipped and counted. |
| `allowlist-add`, `allowlist-hold` | Skipped and counted. The allowlist is not in Gramps. |

**Parent rows.** The script looks the parent up from the anchor (the respondent) first. It takes the anchor's parent family, the birth relation first; with several, the one whose parent in that role matches the form's name (or birth year); otherwise it skips the row as an ambiguous family. If the parent exists, a year row sets the parent's Birth year when there is none (a different year already there is counted as competing values, an equal one as the same value, a year more than 60 or fewer than 14 years from the anchor's birth as implausible) and a name row adds an alternate name only when the given name or surname differs (a Birth Name for a mother whose surname differs, otherwise Also Known As); an equal name is counted as the same value. If the parent does not exist, the person is created (given name and surname from the row, sex from the role) and added to that family, or to a new family with the anchor as the child. A year row for a parent who does not exist, with no name to create one from, is skipped as a parent not in the tree. The script never makes a second father or mother in a family; name rows run before year rows of the same person.

**Other events.** Residence, census, baptism, christening, military, occupation, burial, cremation and probate map to the Gramps event types of those names; obituary, funeral and other become custom event types. They attach to the person ID with the date and a Citation as a proposal event does.

**Aliases.** `manual:add-alias` adds an alternate name of type Married Name. The plan writes the alias in `surname`; an older plan that wrote a lone word in `given` (with the flag `name-no-surname`) is read as a surname.

**Family choice.** When the person is a partner in more than one family, the script picks (a) the family whose other partner is the spouse named in the plan (by `related_id`, or a spouse row of the same person, with the plausibility rules below), then (b) by years: a child's birth year at or after the family's marriage year and within the partners' lives, or a marriage year that fits both partners' lives. A Marriage event that cannot be placed is skipped as an ambiguous family.

**Unknown other parent.** When a child row's anchor is a partner in more than one family and the other parent cannot be told by those rules, the script creates a new Family with the anchor as the known parent and a new placeholder person as the other partner, and puts the child in it (birth relation to the anchor, relation `Unknown` to the placeholder). The placeholder is named `Unknown Unknown`, has unknown gender, carries the person attribute `hfy-placeholder` with the value `unknown-parent`, the run tag and a Note reading "placeholder for an unknown parent". There is one placeholder per new family, never reused. The family and the placeholder carry `hfy-intake-key`, so a rerun creates nothing. The run counts these as `families created with an unknown parent`. The site shows only the known parent in every view and hides placeholders: that is a separate task, and the `hfy-placeholder` attribute is the marker it reads.

**Same-name people.** Names were reused across generations without suffixes, so wherever the script finds a person by name (a new person, a parent, a child, a spouse, the family choice) it uses these rules: birth and death years equal or within 2; an event outside birth to death plus 1 rules a person out; a parent is 14 to 60 years older than the child and a spouse within 25 years; and generation, counted as the ancestor steps to the tree's root families (a parent must be of an earlier generation than the child, a spouse within one). One plausible person is used: the row is applied to them and counted as `applied to existing same-name person`. Several plausible people with the same evidence is a tie: in part 1 and with `--scope all` the row is skipped and counted as `same-name tie`, never guessed; `--propose-new` lists it as a proposed person with the reason `same-name tie`, and you decide. No plausible person means a new person is created; the run counts it as a name already in the tree with no same-name person that fits.

**Person merge.** `manual:merge-duplicate-person` rows (`person_id` is kept, `related_id` is merged away) run last, through Gramps' own merge query inside the apply transaction. The kept person gets the tag and a Note. Gramps refuses spouses and a parent with a child; that is counted as a merge refused by Gramps. After a merge the script prints a fixed reminder: the sync add-on holds person merges until merges are enabled on the website. That is an admin switch that needs io's go-ahead; until then the merge stays in Gramps and the add-on's status lists it as held.

**The report.** `--report <path>` writes a private CSV with one line per plan row: the plan row number, class, kind, the person IDs involved (`person_id` and `related_id`) and what happened (applied, already applied, nothing to do, or `skipped: <reason>`). It holds no name, date or value. The script refuses a path inside the repository and creates the file readable by you only. Keep it out of the repository and out of any chat. The run's output also prints `rows with a person id still skipped`, which counts the rows left for hand work (allowlist rows excluded), and one count per skip reason.

**Dates.** A small tolerant parser reads ISO (`1901`, `1901-02`, `1901-02-03`), numeric month/day/year, month names in either order, and the words about, before, after, estimated and calculated. The plan's `precision` column adds about or before and cuts a date to the year or month. A range, or anything else it cannot read, becomes a text-only date, and the run counts those. A birth date keeps its day only when the person is deceased (or a death is in the plan), or when the birth year is at least 110 years back; otherwise it is cut to the year, and the run counts that.

**What is skipped, and why.** Every skip is counted under one reason: the allowlist, another manual kind, a row with no usable data or an unknown class, a person ID that is not in the tree, an ambiguous duplicate (two events of the type, or no way to tell which), an ambiguous family (a Marriage event only), an event to correct that is not in the tree, an event already in the tree with another date, the same value already in the tree, competing values, a same-name tie, a parent not in the tree, a value implausible for the person, and a merge refused by Gramps.

## Run it again safely

The script marks everything it creates, or edits by correction, with the attribute `hfy-intake-key`, a hash of the planned fields (never the row number, so a regenerated plan keeps it). A second run finds the marks, creates nothing twice and reports `rows already applied`. Persons created by a relative or new-person row, and the Sources, Citations and Events, carry the mark; an alias is recognised by its name. A mark the phone scan would hold is stored behind a `k` and read back, so the rerun still finds it ([When the add-on holds text for a phone number](#when-the-add-on-holds-text-for-a-phone-number)).

## Undo

Everything the script created or edited carries the tag `hfy-intake` (change it with `--tag`). In Gramps, filter People, Events, Citations, Sources and Notes by that tag to review, or select them and delete. A corrected date is not restored by that: the Note on the event holds the old value, and the backup holds the whole tree. To go back in full, restore the backup the script printed ([Install the add-on: restore](install-the-gramps-sync-addon.md)); do that before the add-on has pushed, or the push has to be undone on the website too.

## No raw strings

The script prints counts and fixed labels only. It never prints a name, date, place, ID, file name or any value from the plan or the tree, so its output is safe to paste into an agent session. A failure prints the error class only. The same rule holds for the tests: they build a throwaway tree in a temporary directory from invented names and assert that no fixture value appears in the output. Never paste the plan, the backup or the tree.

## Limits

- The apply step needs the plan columns `related_id` and `form_value` that `scripts/intake/plan.mjs` writes (HFY-TSK-457): a plan written before that has no merge target and no parent year. Run the `plan` action again.
- `new-person-gramps` rows need the person's name, event type and date in the plan row. A row without a name is skipped as unclassifiable, and the run counts those under their own line, so a plan whose writer leaves the columns empty shows it at once.
- Sources are named from the shape of the key (headstone, death index, form, or family notes); the file part of the key goes into the Source's abbreviation, rewritten when the add-on's phone scan would hold it.
- The script has no place column to read, so it creates no places.

Tests: `python3 -m unittest discover gramps/tests/unit` runs `test_intake_apply_logic.py` (plain Python) everywhere, and `test_intake_apply_gramps.py`, `test_intake_apply_split.py`, `test_intake_apply_phone.py` (the phone scan and `--repair-holds`) and `test_intake_apply_rulings.py` (the rulings above, on invented people) through the bundled Gramps when `/Applications/Gramps.app` is present (it skips otherwise).
