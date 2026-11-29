# How to apply the intake plan to the Gramps tree

Use this page to put the accepted intake rows into your Gramps tree from your own Mac, and then push them to the website with the Gramps sync add-on. The script is `gramps/scripts/intake_apply.py` (HFY-TSK-455, HFY-PLN-005). It reads `out/apply-plan.csv`, which the `hfy-intake` plan action writes (`scripts/intake/plan.mjs`), and edits the tree with the Gramps Python API.

## Why this route

The web route sends each planned change as a proposal, and the website takes at most 50 proposals per 24 hours (`docs/reference/api.md`). This route does not touch that cap. The script changes your tree, and the add-on's desktop push goes through the sync API, which has no proposal cap: it is the same push you already use for your own edits. The add-on still applies its own rules to what the script made (below), and the website's merge rules still apply.

## Before you start

- **Gramps closed.** The script refuses a tree that has a `lock` file (exit `75`), exactly as the add-on does.
- **The plan file**, downloaded from the intake bucket: `out/apply-plan.csv`.
- **A folder for the backup**, outside the repository. The backup is the whole tree, so never put it in the repository or paste it anywhere.
- Gramps 6.0.6 on this Mac. The script needs the Python inside `Gramps.app`; use the shim, which also gives the run a throwaway `GRAMPSHOME` unless you set one.

## Steps

1. **Close Gramps**, including every edit window.
2. **Run a dry run.** It is the default, opens the tree read-only and changes nothing:

   ```bash
   GRAMPSHOME=<your Gramps home> gramps/tests/gramps/gramps-shim.sh --script gramps/scripts/intake_apply.py \
     --tree "<tree name>" --plan <path>/apply-plan.csv
   ```

   `<tree name>` is the name in Gramps' Family Trees manager. Use the real `GRAMPSHOME` only for this step and the next, and only for your own tree. The dry run runs the same code as the apply over an in-memory copy, so its counts are the apply's counts. Read them: rows read, rows per class, what would be created (persons, events, citations, sources, families, tags, notes, alternate names), what would be edited, and what would be skipped and why.
3. **Apply**, with a backup folder:

   ```bash
   GRAMPSHOME=<your Gramps home> gramps/tests/gramps/gramps-shim.sh --script gramps/scripts/intake_apply.py \
     --tree "<tree name>" --plan <path>/apply-plan.csv --apply --backup-dir <backup folder>
   ```

   The script refuses `--apply` without `--backup-dir`. It first writes a full `.gramps` export of the tree there and prints only the file name and its size, then edits the tree in one transaction per plan group (one person with their events and relatives, or one new person). A transaction that fails is rolled back and the run stops.
4. **Open Gramps and run Website sync > Check, then Apply** ([Sync Gramps with the website](sync-gramps-with-the-website.md), [Install the add-on](install-the-gramps-sync-addon.md)). Read the Check first. The add-on may hold some items by its own rules: a person merge, a new record whose ID is in the website's block, a note that its text scan flags. A held item stays in Gramps until you fix it; that is the rule at work, not a fault of the script.
5. **Check the result** on the website with a signed-in view, as you would after any push.

## What it does

| Plan class | What the script does |
| --- | --- |
| `noop` | Counts the row. Nothing else. |
| `proposal-event` | Adds the event (Birth, Death, Burial, Marriage, or another type) to the person with that Gramps ID, with the parsed date, a Citation (page = `citation_page`) and one Source per `source_key`. A death or birth becomes the person's death or birth reference. A Marriage goes on the person's only family. |
| `proposal-correction` | Replaces the date of the person's existing event of that type (a headstone supersedes), adds the Citation, and adds a Note on the event with the old and the new value. A birth note holds the year only. |
| `new-relative` | Creates the person (gender unknown unless the relation implies it) and links them: a child joins the anchor's family or a new one is made; a spouse gets a new Family with the anchor; a father or mother goes into the anchor's parent family or a new one. |
| `new-person-gramps` | Creates the person with their events and citations. Rows with the same normalised name, event type and year become one person. It never merges with a person already in the tree; when the name is already in the tree it still creates the person and counts it. Needs `given` and `surname` in the row. |
| `manual-gramps` | `manual:add-alias` adds an alternate name with the surname given. `manual:new-spouse` works as a new spouse. Everything else is skipped and counted. |
| `allowlist-add`, `allowlist-hold` | Skipped and counted. The allowlist is not in Gramps. |

**Dates.** A small tolerant parser reads ISO (`1901`, `1901-02`, `1901-02-03`), numeric month/day/year, month names in either order, and the words about, before, after, estimated and calculated. The plan's `precision` column adds about or before and cuts a date to the year or month. A range, or anything else it cannot read, becomes a text-only date, and the run counts those. A birth date keeps its day only when the person is deceased (or a death is in the plan), or when the birth year is at least 110 years back; otherwise it is cut to the year, and the run counts that.

**What is skipped, and why.** Every skip is counted under one reason: a person merge (you do merges by hand in Gramps), the allowlist, another manual kind, a row with no usable data or an unknown class, a person ID that is not in the tree, an ambiguous duplicate (two events of the type, or no way to tell which), an ambiguous family (more than one family where the person is a partner or a child), an event to correct that is not in the tree, an event already in the tree with another date, the same value already in the tree, competing values (the plan flags two dates for one event), and a parent already in the tree.

## Run it again safely

The script marks everything it creates, or edits by correction, with the attribute `hfy-intake-key`, a hash of the planned fields (never the row number, so a regenerated plan keeps it). A second run finds the marks, creates nothing twice and reports `rows already applied`. Persons created by a relative or new-person row, and the Sources, Citations and Events, carry the mark; an alias is recognised by its name.

## Undo

Everything the script created or edited carries the tag `hfy-intake` (change it with `--tag`). In Gramps, filter People, Events, Citations, Sources and Notes by that tag to review, or select them and delete. A corrected date is not restored by that: the Note on the event holds the old value, and the backup holds the whole tree. To go back in full, restore the backup the script printed ([Install the add-on: restore](install-the-gramps-sync-addon.md)); do that before the add-on has pushed, or the push has to be undone on the website too.

## No raw strings

The script prints counts and fixed labels only. It never prints a name, date, place, ID, file name or any value from the plan or the tree, so its output is safe to paste into an agent session. A failure prints the error class only. The same rule holds for the tests: they build a throwaway tree in a temporary directory from invented names and assert that no fixture value appears in the output. Never paste the plan, the backup or the tree.

## Limits

- `new-person-gramps` rows need the person's name, event type and date in the plan row. A row without a name is skipped as unclassifiable, and the run counts those under their own line, so a plan whose writer leaves the columns empty shows it at once.
- Sources are named from the shape of the key (headstone, death index, form, or family notes); the key itself goes into the Source's abbreviation.
- The script has no place column to read, so it creates no places.

Tests: `python3 -m unittest discover gramps/tests/unit` runs `test_intake_apply_logic.py` (plain Python) everywhere, and `test_intake_apply_gramps.py` through the bundled Gramps when `/Applications/Gramps.app` is present (it skips otherwise).
