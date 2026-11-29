#!/usr/bin/env python3
"""Apply the intake plan to a Gramps tree (HFY-TSK-455, HFY-PLN-005).

Reads out/apply-plan.csv (written by scripts/intake/plan.mjs, downloaded from the intake bucket) and edits a Gramps tree
directly with the Gramps Python API. io then opens Gramps, runs Website sync Check and Apply, and the desktop push goes
through the sync API. See docs/how-to/apply-the-intake-plan-to-gramps.md.

    gramps/tests/gramps/gramps-shim.sh --script gramps/scripts/intake_apply.py --tree "<tree name>" --plan apply-plan.csv
    ... --apply --backup-dir <dir>

The default is a dry run. A dry run runs the same code as --apply over an in-memory overlay, so its counts are the apply's
counts, and the tree is opened read-only and never changed.

NO RAW STRINGS: everything this script prints is a fixed label or a number. It never prints a name, date, place, id, file
name from the plan, or any value read from the tree or the plan. (The backup file name is generated here from the clock.)

The apply is split in two (io's ruling, 2026-11-29). Part 1, `--apply --scope existing`, changes only people already in the tree and
creates no Person and no Family. Part 2 is a review: `--propose-new <csv>` (dry run) writes every new Person the plan would create for
io to approve or reject, and `--apply-new --review <csv>` creates only the approved ones. `--scope all` is the old all-in-one apply.

Phone scan (HFY-TSK-461): every free-text value written passes the sync add-on's own phone scan (fit_text). `--repair-holds` (a dry run;
`--apply --backup-dir <dir>` edits; no plan) rewrites tagged objects an earlier run left held.

The module imports without Gramps: the plan, date and key helpers are plain Python. Gramps is imported when a tree is opened.
"""
import argparse
import collections
import contextlib
import csv
import datetime
import hashlib
import os
import re
import sys

EXIT_OK, EXIT_USAGE, EXIT_TEMPORARY, EXIT_FAILED = 0, 64, 75, 1
KEY_ATTR = "hfy-intake-key"
DEFAULT_TAG = "hfy-intake"
CLASSES = ("noop", "proposal-event", "proposal-correction", "new-relative", "new-person-gramps", "manual-gramps", "allowlist-add", "allowlist-hold")
REQUIRED_COLUMNS = ("class", "kind")
OLD_BIRTH_YEARS = 110

SCOPES = ("existing", "all")
REVIEW_COLUMNS = ("proposal_key", "status", "gramps_class", "given", "surname", "alternate_names", "gender", "is_placeholder", "events", "citations",
                  "family_links", "plan_rows", "reason")
REASON_LABELS = (("no-match", "no match: the name is not in the tree"), ("no-fit", "no same-name person fits"), ("tie", "same-name tie"),
                 ("placeholder", "placeholder for an unknown parent"), ("family", "new family between people already in the tree"))


class Deferred(Exception):
    """The row needs a new Person or Family and the scope is existing: it is deferred to part 2."""


class NotApproved(Exception):
    """The row would create a person the review file does not approve."""


SKIP_LABELS = (
    ("allowlist", "allowlist"), ("manual-other", "manual kind not applied here"),
    ("unclassifiable", "unclassifiable"), ("person-not-in-tree", "person id not in tree"),
    ("ambiguous-duplicate", "ambiguous duplicate"), ("ambiguous-family", "ambiguous family"),
    ("event-not-found", "event to correct not found"), ("exists-in-tree", "event already in tree"),
    ("same-in-tree", "same value already in tree"), ("competing", "competing values"), ("same-name-tie", "same-name tie"),
    ("parent-not-in-tree", "parent not in tree"), ("implausible", "value implausible for the person"), ("merge-refused", "merge refused by Gramps"),
    ("not-approved", "proposal not approved"),
)
PARENT_KINDS = ("father_name", "mother_name", "father_year", "mother_year")
EVENT_TYPES = {"residence": "Residence", "census": "Census", "baptism": "Baptism", "christening": "Christening", "christen": "Christening",
               "military": "Military Service", "military service": "Military Service", "occupation": "Occupation", "burial": "Burial",
               "cremation": "Cremation", "probate": "Probate", "obituary": "Obituary", "funeral": "Funeral", "other": "Other"}
CUSTOM_EVENT_TYPES = ("Obituary", "Funeral", "Other")
PLACEHOLDER_ATTR, PLACEHOLDER_VALUE = "hfy-placeholder", "unknown-parent"
REMINDER_MERGE = "reminder: the sync add-on holds person merges until merges are enabled on the website (an admin switch that needs io's go-ahead)"
CREATE_LABELS = (("persons", "persons"), ("events", "events"), ("citations", "citations"), ("sources", "sources"),
                 ("families", "families"), ("tags", "tags"), ("notes", "notes"), ("alt_names", "alternate names"))


# ---------------------------------------------------------------- plain helpers (no Gramps)

def norm_name(*parts):
    """Case-folded, punctuation-free, single-spaced form of a name, for grouping and for comparing."""
    text = " ".join(p for p in parts if p).casefold()
    text = re.sub(r"[^\w\s]", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def make_key(*fields):
    """The stable marker of one planned object: a hash of the plan's own fields, never of the row number, so a regenerated plan keeps it."""
    blob = "\x1f".join(str(f if f is not None else "").strip().casefold() for f in fields)
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()[:20]


# ---------------------------------------------------------------- the add-on's phone scan (HFY-TSK-461)
# The sync add-on holds an outgoing free-text field when its phone scan finds a number (rule scan.phone). Folder names with a date and a
# photo number ("<folder> 08132011 203jpg") and file names with digit groups read as one, and so can a key hash that opens with seven
# digits. Every free-text value this script writes goes through fit_text, which asks the add-on's own scanner (hfygramps/scanner.py,
# loaded by path: `gramps` is also the Gramps package) until the verdict is clear.

_SCANNER = []
_MON = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
_DIGITS = re.compile(r"[0-9]+")
_DATE_GROUP = re.compile(r"(?<![0-9])[0-9]{6,8}(?![0-9])")
STORED_KEY_PREFIX = "k"
FIT_LABELS = ("no.", "file")


def _scan_text():
    if not _SCANNER:
        import importlib.util
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "hfygramps", "scanner.py")
        spec = importlib.util.spec_from_file_location("hfy_privacy_scanner", path)
        mod = importlib.util.module_from_spec(spec)
        sys.modules["hfy_privacy_scanner"] = mod
        spec.loader.exec_module(mod)
        _SCANNER.append(mod.scan_text)
    return _SCANNER[0]


def phone_spans(text):
    """[(start, end)] of every phone finding of the add-on's scanner in `text`."""
    if not text or not isinstance(text, str):
        return []
    return [(f["start"], f["end"]) for f in _scan_text()(text, kinds=("phone",))]


def phone_held(text):
    return bool(phone_spans(text))


def _date_readings(d):
    """The calendar dates a 6-to-8-digit group can mean: YYYYMMDD, MMDDYYYY, DDMMYYYY (a lost leading zero allowed)."""
    n, found = len(d), set()

    def ok(y, m, dd):
        if 1500 <= y <= 2099 and 1 <= m <= 12 and 1 <= dd <= 31 and _valid_ymd(y, m, dd):
            found.add((y, m, dd))
    if n == 8:
        ok(int(d[:4]), int(d[4:6]), int(d[6:]))
        ok(int(d[4:]), int(d[:2]), int(d[2:4]))
        ok(int(d[4:]), int(d[2:4]), int(d[:2]))
    elif n == 7:
        ok(int(d[3:]), int(d[0]), int(d[1:3]))
        ok(int(d[3:]), int(d[2]), int(d[:2]))
    elif n == 6:
        ok(int(d[2:]), int(d[0]), int(d[1]))
    return found


def _dates_to_words(text, spans):
    """Digit groups inside a held span that read as exactly one valid date become 'D Mon YYYY'. An ambiguous group stays."""
    def sub(m):
        if not any(a < m.end() and m.start() < b for a, b in spans):
            return m.group(0)
        readings = _date_readings(m.group(0))
        if len(readings) != 1:
            return m.group(0)
        y, mo, dd = next(iter(readings))
        return "%d %s %d" % (dd, _MON[mo - 1], y)
    return _DATE_GROUP.sub(sub, text)


def _separate(text, label, rounds=4):
    """Put a word between the digit groups of every held span (one group gets the word before it), until the scan passes."""
    for _ in range(rounds):
        spans = phone_spans(text)
        if not spans:
            break
        for a, b in sorted(spans, reverse=True):
            piece = text[a:b]
            groups = list(_DIGITS.finditer(piece))
            if not groups:
                continue
            if len(groups) == 1:
                new = piece[:groups[0].start()] + label + " " + piece[groups[0].start():]
            else:
                new = piece[:groups[0].end()] + "".join(" %s %s" % (label, g.group(0)) for g in groups[1:]) + piece[groups[-1].end():]
            text = text[:a] + new + text[b:]
    return text


def _count_ref(digits):
    letters = "".join(chr(97 + int(c, 16)) for c in hashlib.sha256(digits.encode("ascii")).hexdigest()[:4])
    return "%d-digit ref %s" % (len(digits), letters)


def _counted(text):
    """Last resorts: a held span becomes its digit count and a hash suffix in letters; then every digit group does."""
    for _ in range(5):
        spans = phone_spans(text)
        if not spans:
            return text
        for a, b in sorted(spans, reverse=True):
            digits = "".join(_DIGITS.findall(text[a:b]))
            text = text[:a] + (_count_ref(digits) if digits else "") + text[b:]
    return _DIGITS.sub(lambda m: _count_ref(m.group(0)), text)


def fit_text(text):
    """`text` rewritten, when the add-on's phone scan would hold it, until the scan passes; unchanged otherwise. Deterministic and idempotent.
    Order: valid 6-to-8-digit dates as 'D Mon YYYY'; a word ('no.', then 'file') between the digit groups; the digit count and a letter hash."""
    spans = phone_spans(text)
    if not spans:
        return text
    t = _dates_to_words(text, spans)
    for label in (None,) + FIT_LABELS:
        t = t if label is None else _separate(t, label)
        if not phone_held(t):
            return t
    return _counted(t)


def stored_key(key):
    """The value of the hfy-intake-key attribute: the key itself, or the key behind a letter when the scan would hold it (a 20-hex-digit hash
    can open with seven or more digits). The idempotency key stays the original; `plain_key` undoes this."""
    return STORED_KEY_PREFIX + key if phone_held(key) else key


def plain_key(value):
    if len(value) == 21 and value[0] == STORED_KEY_PREFIX and re.fullmatch(r"[0-9a-f]{20}", value[1:]):
        return value[1:]
    return value


MONTHS = {}
for _i, _names in enumerate((("jan", "january"), ("feb", "february"), ("mar", "march"), ("apr", "april"), ("may",), ("jun", "june"), ("jul", "july"),
                             ("aug", "august"), ("sep", "sept", "september"), ("oct", "october"), ("nov", "november"), ("dec", "december")), 1):
    for _n in _names:
        MONTHS[_n] = _i
_MOD_WORDS = (("about", "about"), ("abt", "about"), ("circa", "about"), ("ca", "about"), ("c", "about"), ("approx", "about"), ("approximately", "about"),
              ("before", "before"), ("bef", "before"), ("prior to", "before"), ("after", "after"), ("aft", "after"),
              ("estimated", "estimated"), ("est", "estimated"), ("calculated", "calculated"), ("calc", "calculated"))


class DateSpec(object):
    """A parsed date: year, month, day (0 when missing), modifier (none, about, before, after), quality, or text only."""
    def __init__(self, year=0, month=0, day=0, modifier="none", quality="none", text_only=False, text=""):
        self.year, self.month, self.day, self.modifier, self.quality, self.text_only, self.text = year, month, day, modifier, quality, text_only, text

    def key(self):
        return (self.year, self.month, self.day, self.modifier, self.quality, self.text if self.text_only else "")


def _valid_ymd(y, m, d):
    if not 1 <= y <= 9999 or not 0 <= m <= 12:
        return False
    if d and (m == 0 or not 1 <= d <= (31 if m in (1, 3, 5, 7, 8, 10, 12) else 30 if m != 2 else 29)):
        return False
    return True


def parse_date(text, precision=""):
    """A small tolerant parser: ISO (2001, 2001-02, 2001-02-03), numeric m/d/y and m/y, month names in either order, and the
    words about, before, after, estimated and calculated. A range, or anything else, becomes a text-only date. `precision`
    (the plan's column) adds about or before when the text carries no word, and cuts the date to year or month."""
    raw = re.sub(r"\s+", " ", (text or "").strip())
    spec = _parse_core(raw)
    if spec is None:
        return DateSpec(text_only=True, text=raw)
    precision = (precision or "").strip().lower()
    if precision in ("about", "before", "after") and spec.modifier == "none":
        spec.modifier = precision
    if precision == "year":
        spec.month = spec.day = 0
    elif precision == "month":
        spec.day = 0
    return spec


def _parse_core(raw):
    s = raw.casefold().strip().rstrip(".")
    if not s:
        return None
    if re.search(r"\b(between|from|to|and|through|thru)\b", s) or re.fullmatch(r"\d{4}\s*[-–/]\s*\d{4}", s) or len(re.findall(r"\b\d{4}\b", s)) > 1:
        return None
    modifier, quality = "none", "none"
    while True:
        m = re.match(r"^(<|>|~|prior to|[a-z]+)\.?\s*(.*)$", s) if s and not s[0].isdigit() else None
        if not m:
            break
        word, rest = m.group(1), m.group(2)
        hit = dict(_MOD_WORDS).get(word) or {"<": "before", ">": "after", "~": "about"}.get(word)
        if not hit:
            break
        if hit in ("estimated", "calculated"):
            quality = hit
        else:
            modifier = hit
        s = rest.strip()
    y = m_ = d = 0
    if (g := re.fullmatch(r"(\d{4})(?:[-/](\d{1,2})(?:[-/](\d{1,2}))?)?", s)):
        y, m_, d = int(g.group(1)), int(g.group(2) or 0), int(g.group(3) or 0)
    elif (g := re.fullmatch(r"(\d{1,2})/(\d{1,2})/(\d{4})", s)):
        a, b, y = int(g.group(1)), int(g.group(2)), int(g.group(3))
        m_, d = (b, a) if a > 12 >= b else (a, b)
    elif (g := re.fullmatch(r"(\d{1,2})/(\d{4})", s)):
        m_, y = int(g.group(1)), int(g.group(2))
    elif (g := re.fullmatch(r"([a-z]+)\.? (?:(\d{1,2})(?:st|nd|rd|th)?,? )?(\d{4})", s)) and g.group(1) in MONTHS:
        m_, d, y = MONTHS[g.group(1)], int(g.group(2) or 0), int(g.group(3))
    elif (g := re.fullmatch(r"(\d{1,2})(?:st|nd|rd|th)? ([a-z]+)\.?,? (\d{4})", s)) and g.group(2) in MONTHS:
        d, m_, y = int(g.group(1)), MONTHS[g.group(2)], int(g.group(3))
    else:
        return None
    if not _valid_ymd(y, m_, d):
        return None
    return DateSpec(y, m_, d, modifier, quality)


def source_title(source_key):
    """A generic Source title from the shape of the key (file part, colon, reference); never the key itself."""
    file_part = (source_key or "").split(":", 1)[0].casefold()
    if source_key.strip().casefold() == "form" or file_part.startswith("form"):
        return "Family form submission"
    if re.search(r"headstone|gravestone|cemetery|grave|stone|tomb", file_part):
        return "Cemetery headstone photograph"
    if re.search(r"death|certificate|index|record|obit", file_part):
        return "Death certificate index"
    return "Family notes"


def read_plan(path):
    """Plan rows as dicts. Raises ValueError (fixed text) when the file is not a plan."""
    with open(path, newline="", encoding="utf-8-sig") as fh:
        reader = csv.DictReader(fh)
        header = reader.fieldnames or []
        if any(c not in header for c in REQUIRED_COLUMNS):
            raise ValueError("the plan header is not recognized")
        return [{k: (v or "").strip() for k, v in row.items() if k is not None} for row in reader]


def _plan_sources(row):
    keys = [k.strip() for k in (row.get("source_key") or "").split(";") if k.strip()]
    pages = [p.strip() for p in (row.get("citation_page") or "").split(";")]
    return [(k, pages[i] if i < len(pages) else (pages[0] if len(pages) == 1 else "")) for i, k in enumerate(keys)]


def rownum(row):
    """The plan row number: the plan's own `plan_row` column, else the position in the file."""
    return str(row.get("plan_row") or row.get("_n") or "")


def _flags(row):
    return set(f for f in (row.get("flags") or "").split("+") if f)


# ---------------------------------------------------------------- the store: the tree, or an in-memory overlay on it

class Store(object):
    """Every read and write of the engine goes through here. With apply=False nothing reaches the database: new and changed
    objects live in an overlay that reads see first, so a dry run takes the same path as an apply."""
    KINDS = ("person", "event", "family", "citation", "source", "note", "tag")

    def __init__(self, db, apply_mode, gramps):
        self.db, self.apply_mode, self.g = db, apply_mode, gramps
        self.trans = None
        self.overlay = {k: {} for k in self.KINDS}
        self._seq = collections.Counter()

    @contextlib.contextmanager
    def txn(self, message):
        if not self.apply_mode:
            yield
            return
        with self.g.DbTxn(message, self.db) as trans:
            self.trans = trans
            try:
                yield
            finally:
                self.trans = None

    def get(self, kind, handle):
        if handle in self.overlay[kind]:
            return self.overlay[kind][handle]
        return getattr(self.db, "get_%s_from_handle" % kind)(handle)

    def person_by_gid(self, gid):
        for p in self.overlay["person"].values():
            if p.get_gramps_id() == gid:
                return p
        return self.db.get_person_from_gramps_id(gid)

    def add(self, kind, obj):
        if self.apply_mode:
            getattr(self.db, "add_%s" % kind)(obj, self.trans)
        else:
            self._seq[kind] += 1
            obj.set_handle(self.g.create_id())
            if hasattr(obj, "set_gramps_id"):
                obj.set_gramps_id("dry%s%d" % (kind[0], self._seq[kind]))
            self.overlay[kind][obj.get_handle()] = obj
        return obj

    def commit(self, kind, obj):
        if self.apply_mode:
            getattr(self.db, "commit_%s" % kind)(obj, self.trans)
        else:
            self.overlay[kind][obj.get_handle()] = obj

    def iter_all(self, kind):
        seen = set()
        for o in self.overlay[kind].values():
            seen.add(o.get_handle())
            yield o
        for o in getattr(self.db, "iter_%s" % {"family": "families", "person": "people"}.get(kind, kind + "s"))():
            if o.get_handle() not in seen:
                yield o


def _is_text(date):
    return date.get_modifier() == date.MOD_TEXTONLY


def _gramps():
    """The Gramps names the engine needs, imported only when a tree is opened."""
    from types import SimpleNamespace
    from gramps.gen.db import DbTxn
    from gramps.gen.lib import (Attribute, AttributeType, ChildRef, ChildRefType, Citation, Date, Event, EventRef, EventRoleType, EventType, Family,
                                FamilyRelType, Name, NameType, Note, NoteType, Person, Source, SrcAttribute, SrcAttributeType, Surname, Tag)
    from gramps.gen.utils.id import create_id
    from gramps.gen.datehandler import displayer
    return SimpleNamespace(**{k: v for k, v in locals().items() if k != "SimpleNamespace"})


# ---------------------------------------------------------------- the engine

class Engine(object):
    def __init__(self, store, tag_name, today, scope="all", approved=None, propose=False):
        """scope existing: no Person and no Family is created, such rows raise Deferred. approved (a set of proposal keys): only those
        people are created, the rest raise NotApproved. propose: record every creation in self.proposals (dry run overlay only)."""
        self.s, self.g, self.today, self.tag_name = store, store.g, today, tag_name
        self.scope, self.approved, self.propose = scope, approved, propose
        self.tie_creates = propose or approved is not None
        self.proposals = collections.OrderedDict()
        self.covers = collections.defaultdict(set)
        self.seen_keys = set()
        self.deferred_parent = set()
        self.cur_rows = []
        self.stats = collections.Counter()
        self.tag = None
        self.index = {k: {} for k in ("person", "event", "family", "citation", "source")}
        self.tree_names = set()
        self.by_name = collections.defaultdict(list)
        self.gen_cache = {}
        self.spouse_names = collections.defaultdict(list)
        self.new_person_events = {}
        self.cur_row = None
        self.outcomes = []

    # -- setup
    def prepare(self):
        s = self.s
        for kind in self.index:
            for obj in s.iter_all(kind):
                for key in self._keys_of(kind, obj):
                    self.index[kind][key] = obj.get_handle()
        for p in s.iter_all("person"):
            self.index_name(p)
        tag = s.db.get_tag_from_name(self.tag_name)
        if tag is None:
            with s.txn("HFY intake: create the %s tag" % self.tag_name):
                tag = self.g.Tag()
                tag.set_name(self.tag_name)
                tag.set_color("#8fbc8f")
                s.add("tag", tag)
            self.stats["tags"] += 1
        self.tag = tag

    def person_name_keys(self, p):
        return set(norm_name(n.get_first_name(), n.get_surname()) for n in [p.get_primary_name()] + list(p.get_alternate_names()))

    def index_name(self, p):
        for k in self.person_name_keys(p):
            self.tree_names.add(k)
            if p.get_handle() not in self.by_name[k]:
                self.by_name[k].append(p.get_handle())

    def _keys_of(self, kind, obj):
        attrs = obj.get_attribute_list()
        out = []
        for a in attrs:
            t = a.get_type()
            if t.xml_str() == KEY_ATTR:
                out.append(plain_key(a.get_value()))
        return out

    def _mark(self, kind, obj, key):
        if kind in ("citation", "source"):
            a = self.g.SrcAttribute()
            a.set_type(self.g.SrcAttributeType((self.g.SrcAttributeType.CUSTOM, KEY_ATTR)))
        else:
            a = self.g.Attribute()
            a.set_type(self.g.AttributeType((self.g.AttributeType.CUSTOM, KEY_ATTR)))
        a.set_value(self.fit_key(key))
        obj.add_attribute(a)
        self.index[kind][key] = obj.get_handle()

    def fit(self, text):
        """A free-text value as the add-on's phone scan accepts it (see fit_text); counted when it had to change."""
        out = fit_text(text)
        if out != text:
            self.stats["phone_rewritten"] += 1
        return out

    def fit_key(self, key):
        out = stored_key(key)
        if out != key:
            self.stats["phone_rewritten"] += 1
        return out

    def _tag(self, obj):
        if self.tag.get_handle() not in obj.get_tag_list():
            obj.add_tag(self.tag.get_handle())

    def _new(self, kind, obj, key=None):
        self._tag(obj)
        if key is not None:
            self._mark(kind, obj, key)
        self.s.add(kind, obj)
        if kind in ("person", "family"):      # the handle exists once the object is added
            self.covers[obj.get_handle()].update(rownum(r) for r in self.cur_rows)
            if key in self.proposals:
                self.proposals[key]["handle"] = obj.get_handle()
        if key is not None:
            self.index[kind][key] = obj.get_handle()
        return obj

    def _touch(self, kind, obj):
        self.gen_cache.clear()
        if kind in ("person", "family"):
            self.covers[obj.get_handle()].update(rownum(r) for r in self.cur_rows)
        self._tag(obj)
        self.s.commit(kind, obj)

    # -- the two parts: what may be created
    def permit(self, kind, key, code, reason):
        """True when the scope and the review allow creating this Person or Family. In scope existing nothing is created: raises Deferred."""
        if self.scope == "existing":
            raise Deferred()
        if self.approved is not None and key not in self.approved:
            return False
        self.seen_keys.add(key)
        if self.propose and key not in self.proposals:
            self.proposals[key] = {"kind": kind, "code": code, "reason": reason, "handle": None}
        return True

    def authorize(self, kind, key, code, reason):
        if not self.permit(kind, key, code, reason):
            raise NotApproved()

    def why(self, status, given, surname, lead=""):
        """(code, reason) of a new person: why no existing person is used."""
        code = "tie" if status == "tie" else "no-fit" if norm_name(given, surname) in self.tree_names else "no-match"
        text = dict(REASON_LABELS)[code]
        return code, (lead + "; " + text if lead else text)

    # -- dates
    def make_date(self, spec):
        d = self.g.Date()
        if spec.text_only:
            # set_text_value alone leaves the modifier at none, and Gramps then treats the date as empty
            d.set(modifier=d.MOD_TEXTONLY, text=spec.text)
            self.stats["text_dates"] += 1
            return d
        mod = {"about": d.MOD_ABOUT, "before": d.MOD_BEFORE, "after": d.MOD_AFTER}.get(spec.modifier, d.MOD_NONE)
        qual = {"estimated": d.QUAL_ESTIMATED, "calculated": d.QUAL_CALCULATED}.get(spec.quality, d.QUAL_NONE)
        d.set(quality=qual, modifier=mod, calendar=d.CAL_GREGORIAN, value=(spec.day, spec.month, spec.year, False))
        return d

    def birth_spec(self, spec, deceased):
        """Birth dates keep the day only for a person who is deceased or whose birth year is at least 110 years back."""
        if not spec.text_only and (spec.day or spec.month) and not (deceased or spec.year <= self.today.year - OLD_BIRTH_YEARS):
            spec.month = spec.day = 0
            self.stats["birth_year_only"] += 1
        return spec

    # -- sources and citations
    def source_for(self, key):
        h = self.index["source"].get(make_key("source", key))
        if h:
            return self.s.get("source", h)
        src = self.g.Source()
        src.set_title(self.fit(source_title(key)))
        src.set_abbreviation(self.fit(key.split(":", 1)[0][:60]))
        self._new("source", src, make_key("source", key))
        self.stats["sources"] += 1
        return src

    def cite(self, owner_event, event_key, row, changed):
        """Adds one Citation per planned source of the row to `owner_event`, once. Returns the number created."""
        n = 0
        for skey, page in _plan_sources(row):
            ckey = make_key("citation", event_key, skey, page)
            if ckey in self.index["citation"]:
                continue
            src = self.source_for(skey)
            cit = self.g.Citation()
            cit.set_reference_handle(src.get_handle())
            cit.set_page(self.fit(page))
            self._new("citation", cit, ckey)
            owner_event.add_citation(cit.get_handle())
            self.stats["citations"] += 1
            n += 1
        if n:
            changed.append(1)
        return n

    # -- events
    def person_events(self, person, etype):
        out = []
        for ref in person.get_event_ref_list():
            ev = self.s.get("event", ref.ref)
            if ev is not None and ev.get_type() == etype:
                out.append((ref, ev))
        return out

    def is_deceased(self, person, extra_death=False):
        if extra_death or person.get_death_ref() is not None:
            return True
        return any(self.person_events(person, t) for t in (self.g.EventType.DEATH, self.g.EventType.BURIAL))

    def etype(self, name):
        """The Gramps EventType of a plan event name: the mapped types, Obituary, Funeral and Other as Custom, any other name as Gramps reads it."""
        want = EVENT_TYPES.get((name or "").strip().casefold(), name)
        if want in CUSTOM_EVENT_TYPES:
            return self.g.EventType((self.g.EventType.CUSTOM, want))
        return self.g.EventType(want)

    def add_event(self, owner, kind, ev_type, date, key, role):
        ev = self.g.Event()
        ev.set_type(ev_type)
        ev.set_date_object(date)
        self._new("event", ev, key)
        ref = self.g.EventRef()
        ref.set_reference_handle(ev.get_handle())
        ref.set_role(self.g.EventRoleType(role))
        owner.add_event_ref(ref)
        if kind == "person":
            if int(ev_type) == self.g.EventType.BIRTH and owner.get_birth_ref() is None:
                owner.set_birth_ref(ref)
            if int(ev_type) == self.g.EventType.DEATH and owner.get_death_ref() is None:
                owner.set_death_ref(ref)
        self.stats["events"] += 1
        return ev

    def family_for_event(self, person, etype):
        """The one family of a marriage event: the person's only family where they are a partner."""
        fams = person.get_family_handle_list()
        return self.s.get("family", fams[0]) if len(fams) == 1 else (None if not fams else "many")

    def do_event(self, row, skip):
        pid = row["person_id"].upper()
        person = self.s.person_by_gid(pid)
        if person is None:
            return skip("person-not-in-tree")
        if "competing" in _flags(row):
            return skip("competing")
        etype_name = row.get("event_type", "")
        if not etype_name or not row.get("date_text"):
            return skip("unclassifiable")
        et = self.etype(etype_name)
        is_family = et == self.g.EventType.MARRIAGE
        correction = row["class"] == "proposal-correction"
        spec = parse_date(row["date_text"], row.get("precision", ""))
        if et == self.g.EventType.BIRTH:
            planned_death = bool(self.new_person_events.get(pid))
            spec = self.birth_spec(spec, self.is_deceased(person, planned_death))
        owner_kind, owner = "person", person
        if is_family:
            fam, st = self.choose_family(person, row, year=spec.year)
            if fam is None or st == "ambiguous":
                return skip("ambiguous-family")
            owner_kind, owner = "family", fam
        key = make_key("event", "corr" if correction else "new", pid, etype_name, row["date_text"], row.get("precision", ""))
        changed = []
        existing_h = self.index["event"].get(key)
        if existing_h:
            ev = self.s.get("event", existing_h)
            self.cite(ev, key, row, changed)
            if changed:
                self.s.commit("event", ev)
                self._touch(owner_kind, owner)
            return "applied" if changed else "already"
        found = self.person_events(person, et) if not is_family else [
            (r, self.s.get("event", r.ref)) for r in owner.get_event_ref_list() if self.s.get("event", r.ref).get_type() == et]
        if correction:
            if not found:
                return skip("event-not-found")
            if len(found) > 1:
                ref = person.get_birth_ref() if et == self.g.EventType.BIRTH else person.get_death_ref() if et == self.g.EventType.DEATH else None
                found = [(r, e) for r, e in found if ref is not None and r.ref == ref.ref]
                if len(found) != 1:
                    return skip("ambiguous-duplicate")
            ev = found[0][1]
            old_spec_text = self.describe(ev.get_date_object(), et == self.g.EventType.BIRTH)
            new_date = self.make_date(spec)
            if self.same_date(ev.get_date_object(), new_date):
                return skip("same-in-tree")
            ev.set_date_object(new_date)
            self._mark("event", ev, key)
            self._tag(ev)
            self.cite(ev, key, row, changed)
            note = self.g.Note()
            note.set(self.fit("HFY intake: date changed from %s to %s. A headstone supersedes the earlier value." % (
                old_spec_text, self.describe(new_date, et == self.g.EventType.BIRTH))))
            note.set_type(self.g.NoteType(self.g.NoteType.EVENT))
            self._new("note", note)
            ev.add_note(note.get_handle())
            self.stats["notes"] += 1
            self.s.commit("event", ev)
            self._touch(owner_kind, owner)
            self.stats["edited_events"] += 1
            return "applied"
        if found:
            same = any(self.same_date(e.get_date_object(), self.make_date(spec)) for _r, e in found)
            if same:
                return skip("same-in-tree")
            if et in (self.g.EventType.BIRTH, self.g.EventType.DEATH):
                return skip("exists-in-tree")
        ev = self.add_event(owner, owner_kind, et, self.make_date(spec), key, self.g.EventRoleType.FAMILY if is_family else self.g.EventRoleType.PRIMARY)
        self.cite(ev, key, row, changed)
        self.s.commit("event", ev)
        self._touch(owner_kind, owner)
        return "applied"

    def same_date(self, a, b):
        if _is_text(a) or _is_text(b):
            return _is_text(a) and _is_text(b) and a.get_text() == b.get_text()
        return (a.get_modifier(), a.get_quality(), a.get_year(), a.get_month(), a.get_day()) == (b.get_modifier(), b.get_quality(), b.get_year(), b.get_month(), b.get_day())

    def describe(self, date, year_only):
        """Old and new values for the note. A birth note carries the year only, so no birth date sits in a note."""
        if year_only and not _is_text(date) and date.get_year():
            return str(date.get_year())
        return self.g.displayer.display(date)

    # -- people, and telling same-name people apart
    def _year_of(self, ev):
        d = ev.get_date_object() if ev is not None else None
        return d.get_year() if d is not None and not _is_text(d) else 0

    def _life_year(self, p, ref, etype):
        if ref is not None:
            return self._year_of(self.s.get("event", ref.ref))
        found = self.person_events(p, etype)
        return self._year_of(found[0][1]) if found else 0

    def life(self, p):
        """(birth year, death year) of a person, 0 where unknown."""
        return self._life_year(p, p.get_birth_ref(), self.g.EventType.BIRTH), self._life_year(p, p.get_death_ref(), self.g.EventType.DEATH)

    def generation(self, p, _seen=None):
        """Ancestor steps from the tree's root families: 0 for a person with no parents, else 1 + the deepest parent."""
        h = p.get_handle()
        if h in self.gen_cache:
            return self.gen_cache[h]
        seen = _seen if _seen is not None else set()
        if h in seen:
            return 0
        seen.add(h)
        best = 0
        for fh in p.get_parent_family_handle_list():
            fam = self.s.get("family", fh)
            for ph in ((fam.get_father_handle(), fam.get_mother_handle()) if fam is not None else ()):
                par = self.s.get("person", ph) if ph else None
                if par is not None:
                    best = max(best, 1 + self.generation(par, seen))
        seen.discard(h)
        self.gen_cache[h] = best
        return best

    def plausible(self, cand, hint):
        """None when the rules rule the candidate out, else the number of positive matches. Hint keys: birth, death, event (years the
        row names), anchor and rel (how the candidate relates to the anchor: parent, child or spouse), gender."""
        b, d = self.life(cand)
        score = 0
        hb, hd, he = hint.get("birth", 0), hint.get("death", 0), hint.get("event", 0)
        if hb and b:
            if abs(hb - b) > 2:
                return None
            score += 1
        if hd and d:
            if abs(hd - d) > 2:
                return None
            score += 1
        if he and ((b and he < b) or (d and he > d + 1)):
            return None
        gender = hint.get("gender")
        if gender and cand.get_gender() not in (cand.UNKNOWN, gender):
            return None
        anchor, rel = hint.get("anchor"), hint.get("rel")
        if anchor is not None and rel:
            ab, ad = self.life(anchor)
            cb = b or hb
            ag, cg = self.generation(anchor), self.generation(cand)
            if rel == "parent":
                if ab and cb and not 14 <= ab - cb <= 60:
                    return None
                if ab and d and d < ab - 1:
                    return None
                if ag > 0 and cg >= ag:
                    return None
                score += 1 if ab and cb else 0
            elif rel == "child":
                if ab and cb and not 14 <= cb - ab <= 60:
                    return None
                if cb and ad and cb > ad + 1 and anchor.get_gender() != anchor.MALE:
                    return None
                if cand.get_parent_family_handle_list() and cg <= ag:
                    return None
                score += 1 if ab and cb else 0
            elif rel == "spouse":
                if ab and cb and abs(ab - cb) > 25:
                    return None
                if ag > 0 and cg > 0 and abs(ag - cg) > 1:
                    return None
                score += 1 if ab and cb else 0
        return score

    def resolve(self, given, surname, hint, exclude=(), only=None):
        """("one", person), ("none", None) or ("tie", None) among the tree's people of that name. A tie is never guessed."""
        scored = []
        for h in self.by_name.get(norm_name(given, surname), ()):
            if h in exclude or (only is not None and h not in only):
                continue
            c = self.s.get("person", h)
            sc = self.plausible(c, hint) if c is not None else None
            if sc is not None:
                scored.append((sc, c))
        if not scored:
            return "none", None
        if len(scored) == 1:
            return "one", scored[0][1]
        top = max(sc for sc, _c in scored)
        best = [c for sc, c in scored if sc == top]
        return ("one", best[0]) if top > 0 and len(best) == 1 else ("tie", None)

    def make_person(self, given, surname, gender, key):
        p = self.g.Person()
        name = self.g.Name()
        name.set_first_name(self.fit(given))
        sn = self.g.Surname()
        sn.set_surname(self.fit(surname))
        name.add_surname(sn)
        p.set_primary_name(name)
        p.set_gender({"male": p.MALE, "female": p.FEMALE}.get(gender, p.UNKNOWN))
        self._new("person", p, key)
        self.stats["persons"] += 1
        if norm_name(given, surname) in self.tree_names:
            self.stats["new_name_in_tree"] += 1
        self.index_name(p)
        return p

    def new_family(self, father, mother, key=None):
        f = self.g.Family()
        if father is not None:
            f.set_father_handle(father.get_handle())
        if mother is not None:
            f.set_mother_handle(mother.get_handle())
        f.set_relationship(self.g.FamilyRelType(self.g.FamilyRelType.UNKNOWN))
        self._new("family", f, key)
        self.stats["families"] += 1
        for parent in (father, mother):
            if parent is not None:
                parent.add_family_handle(f.get_handle())
        return f

    def add_child(self, fam, child):
        ref = self.g.ChildRef()
        ref.set_reference_handle(child.get_handle())
        fam.add_child_ref(ref)
        child.add_parent_family_handle(fam.get_handle())

    def other_partner(self, fam, person):
        h = fam.get_mother_handle() if fam.get_father_handle() == person.get_handle() else fam.get_father_handle()
        return self.s.get("person", h) if h else None

    def marriage_year(self, fam):
        for r in fam.get_event_ref_list():
            ev = self.s.get("event", r.ref)
            if ev is not None and ev.get_type() == self.g.EventType.MARRIAGE:
                return self._year_of(ev)
        return 0

    def choose_family(self, person, row, year=0, child_year=0):
        """(family, "ok") of the person's partner families: the only one; else by (a) the other parent named in the row or, for the
        same anchor, in a spouse row (name with plausibility), (b) years; else (None, "ambiguous"). (None, "none") when there is none."""
        fams = [f for f in (self.s.get("family", h) for h in person.get_family_handle_list()) if f is not None]
        if not fams:
            return None, "none"
        if len(fams) == 1:
            return fams[0], "ok"
        related = (row.get("related_id") or "").upper()
        named = list(self.spouse_names.get((row.get("person_id") or "").upper(), ()))
        hits = []
        for f in fams:
            other = self.other_partner(f, person)
            if other is None:
                continue
            if related and other.get_gramps_id() == related:
                hits.append(f)
            elif any(norm_name(g_, s_) in self.person_name_keys(other) for g_, s_ in named) and self.plausible(other, {"anchor": person, "rel": "spouse"}) is not None:
                hits.append(f)
        if len(hits) == 1:
            return hits[0], "ok"
        if child_year:
            pos = []
            for f in fams:
                my = self.marriage_year(f)
                ends = [self.life(x)[1] for x in (self.s.get("person", f.get_father_handle()) if f.get_father_handle() else None,
                                                  self.s.get("person", f.get_mother_handle()) if f.get_mother_handle() else None) if x is not None]
                if my and child_year >= my and all(not e or child_year <= e + 1 for e in ends):
                    pos.append(f)
            if len(pos) == 1:
                return pos[0], "ok"
            if not pos:
                fit = []
                for f in fams:
                    if self.marriage_year(f):
                        continue
                    ps = [self.s.get("person", h) for h in (f.get_father_handle(), f.get_mother_handle()) if h]
                    if all(not self.life(x)[0] or 14 <= child_year - self.life(x)[0] <= 60 for x in ps if x is not None and x.get_handle() != person.get_handle()):
                        fit.append(f)
                if len(fit) == 1:
                    return fit[0], "ok"
        if year:
            fit = []
            for f in fams:
                my = self.marriage_year(f)
                if my and my != year:
                    continue
                ps = [self.s.get("person", h) for h in (f.get_father_handle(), f.get_mother_handle()) if h]
                if all(not self.life(x)[0] or year - self.life(x)[0] >= 14 for x in ps if x is not None) and \
                   all(not self.life(x)[1] or year <= self.life(x)[1] for x in ps if x is not None):
                    fit.append(f)
            if len(fit) == 1:
                return fit[0], "ok"
        return None, "ambiguous"

    def parent_family(self, anchor, rel, given, surname, year):
        """(family, "ok"), (None, "none") or (None, "ambiguous"): the anchor's parent family, the birth relation first, then the
        one whose parent in that role matches the form's name (or year)."""
        fams = [f for f in (self.s.get("family", h) for h in anchor.get_parent_family_handle_list()) if f is not None]
        if not fams:
            return None, "none"
        if len(fams) > 1:
            birth = []
            for f in fams:
                for cr in f.get_child_ref_list():
                    if cr.ref == anchor.get_handle() and cr.get_father_relation() == self.g.ChildRefType.BIRTH and cr.get_mother_relation() == self.g.ChildRefType.BIRTH:
                        birth.append(f)
            fams = birth or fams
        if len(fams) > 1:
            hits = []
            for f in fams:
                ph = f.get_father_handle() if rel == "father" else f.get_mother_handle()
                par = self.s.get("person", ph) if ph else None
                if par is None:
                    continue
                if (given or surname) and norm_name(given, surname) in self.person_name_keys(par):
                    hits.append(f)
                elif year and self.life(par)[0] and abs(self.life(par)[0] - year) <= 2:
                    hits.append(f)
            fams = hits
        return (fams[0], "ok") if len(fams) == 1 else (None, "ambiguous")

    def set_birth_year(self, person, year, key, row):
        """Adds a year-only Birth to a person with none (or with an empty one). The caller has checked it is not a different year."""
        ev = self.add_event(person, "person", self.etype("Birth"), self.make_date(DateSpec(year)), key, self.g.EventRoleType.PRIMARY)
        changed = []
        self.cite(ev, key, row, changed)
        self.s.commit("event", ev)
        self._touch("person", person)

    def link_parent(self, anchor, fam, person, rel, fkey=None):
        if fam is None:
            fam = self.new_family(person if rel == "father" else None, person if rel == "mother" else None, fkey)
            self.add_child(fam, anchor)
        else:
            (fam.set_father_handle if rel == "father" else fam.set_mother_handle)(person.get_handle())
            person.add_family_handle(fam.get_handle())
        self.s.commit("person", person)
        self._touch("family", fam)
        self._touch("person", anchor)

    def do_parent(self, row, skip):
        """father_name, mother_name, father_year, mother_year and the new-relative father and mother rows. The parent is looked up
        from the anchor's parent family first; a second father or mother is never made."""
        pid = row["person_id"].upper()
        anchor = self.s.person_by_gid(pid)
        if anchor is None:
            return skip("person-not-in-tree")
        kind = row.get("kind", "")
        rel = row.get("relation") or ("father" if kind.startswith("father") else "mother" if kind.startswith("mother") else "")
        if rel not in ("father", "mother"):
            return skip("unclassifiable")
        given, surname = row.get("given", ""), row.get("surname", "")
        ym = re.search(r"\b(\d{4})\b", row.get("form_value", "") if kind.endswith("_year") else "")
        year = int(ym.group(1)) if ym else 0
        if kind.endswith("_year"):
            if not year:
                return skip("unclassifiable")
        elif not (given or surname):
            return skip("unclassifiable")
        fam, st = self.parent_family(anchor, rel, given, surname, year)
        if st == "ambiguous":
            return skip("ambiguous-family")
        ph = (fam.get_father_handle() if rel == "father" else fam.get_mother_handle()) if fam is not None else None
        parent = self.s.get("person", ph) if ph else None
        rkey = make_key("relative", pid, rel, norm_name(given), norm_name(surname), row.get("birth_year", ""))
        if kind.endswith("_year"):
            ekey = make_key("event", "parent-year", pid, rel, year)
            if ekey in self.index["event"]:
                return "already"
            if parent is None:
                if (pid, rel) in self.deferred_parent:
                    raise Deferred()      # the name row of this parent is deferred, and this year goes with it
                return skip("parent-not-in-tree")
            ab = self.life(anchor)[0]
            if ab and not 14 <= ab - year <= 60:
                return skip("implausible")
            births = self.person_events(parent, self.g.EventType.BIRTH)
            if births:
                if any(self._year_of(e) == year for _r, e in births):
                    return skip("same-in-tree")
                return skip("competing")
            self.set_birth_year(parent, year, ekey, row)
            return "applied"
        if rkey in self.index["person"]:
            return "already"
        if parent is not None:
            pn = parent.get_primary_name()
            g_eff, s_eff = given or pn.get_first_name(), surname or pn.get_surname()
            if norm_name(g_eff, s_eff) in self.person_name_keys(parent):
                return skip("same-in-tree")
            name = self.g.Name()
            name.set_first_name(self.fit(g_eff))
            sn = self.g.Surname()
            sn.set_surname(self.fit(s_eff))
            name.add_surname(sn)
            maiden = rel == "mother" and norm_name(s_eff) != norm_name(pn.get_surname())
            name.set_type(self.g.NameType(self.g.NameType.BIRTH if maiden else self.g.NameType.AKA))
            parent.add_alternate_name(name)
            self._mark("person", parent, rkey)
            self.index_name(parent)
            self._touch("person", parent)
            self.stats["alt_names"] += 1
            return "applied"
        hint = {"anchor": anchor, "rel": "parent", "gender": anchor.MALE if rel == "father" else anchor.FEMALE}
        status, cand = self.resolve(given, surname, hint, exclude={anchor.get_handle()})
        if status == "tie" and not self.tie_creates:
            return skip("same-name-tie")
        lead = "new %s of %s" % (rel, pid)
        fkey = make_key("family", "new", rkey)
        try:
            if status == "one":
                if fam is None:     # the parent is in the tree, but linking them makes a new family
                    self.authorize("family", fkey, "family", "new family: %s of %s is a person already in the tree" % (rel, pid))
            else:
                self.authorize("person", rkey, *self.why(status, given, surname, lead))
        except Deferred:
            self.deferred_parent.add((pid, rel))
            raise
        if status == "one":
            self._mark("person", cand, rkey)
            self.link_parent(anchor, fam, cand, rel, fkey)
            self.stats["existing_same_name"] += 1
            return "applied"
        person = self.make_person(given, surname, "male" if rel == "father" else "female", rkey)
        by = re.fullmatch(r"\d{4}", row.get("birth_year", ""))
        if by:
            ev = self.add_event(person, "person", self.etype("Birth"), self.make_date(DateSpec(int(by.group(0)))), make_key("event", "birth", rkey), self.g.EventRoleType.PRIMARY)
            self.s.commit("event", ev)
        self.s.commit("person", person)
        self.link_parent(anchor, fam, person, rel)
        return "applied"

    def do_relative(self, row, skip):
        """Child and spouse rows (new-relative, and the manual spouse and child kinds). A same-name person already in the tree is
        used when the rules pick one; a tie is skipped."""
        pid = row["person_id"].upper()
        anchor = self.s.person_by_gid(pid)
        if anchor is None:
            return skip("person-not-in-tree")
        rel = row.get("relation") or ("spouse" if row.get("kind") == "manual:new-spouse" else "")
        given, surname = row.get("given", ""), row.get("surname", "")
        if rel not in ("child", "spouse") or not (given or surname):
            return skip("unclassifiable")
        key = make_key("relative", pid, rel, norm_name(given), norm_name(surname), row.get("birth_year", ""))
        if key in self.index["person"]:
            return "already"
        by = int(row["birth_year"]) if re.fullmatch(r"\d{4}", row.get("birth_year", "")) else 0
        hint = {"anchor": anchor, "rel": rel, "birth": by}
        unknown_parent = False
        fams = [f for f in (self.s.get("family", h) for h in anchor.get_family_handle_list()) if f is not None]
        if rel == "child":
            kids = set(cr.ref for f in fams for cr in f.get_child_ref_list())
            status, cand = self.resolve(given, surname, dict(hint, rel=None), only=kids)
            if status == "tie":
                return skip("same-name-tie")
            if status == "one":
                if not by:
                    return skip("same-in-tree")
                births = self.person_events(cand, self.g.EventType.BIRTH)
                if births:
                    return skip("same-in-tree" if any(self._year_of(e) == by for _r, e in births) else "competing")
                self._mark("person", cand, key)
                self.set_birth_year(cand, by, make_key("event", "birth", key), row)
                return "applied"
            fam, st = self.choose_family(anchor, row, child_year=by)
            unknown_parent = st == "ambiguous"
            if unknown_parent:
                fam = None
        else:
            partners = set(h for f in fams for h in (f.get_father_handle(), f.get_mother_handle()) if h and h != anchor.get_handle())
            status, cand = self.resolve(given, surname, dict(hint, rel=None), only=partners)
            if status == "tie":
                return skip("same-name-tie")
            if status == "one":
                return skip("same-in-tree")
            if len(partners) == 1 and row.get("kind") in ("spouse", "manual:new-spouse"):
                only = self.s.get("person", next(iter(partners)))
                pn = only.get_primary_name()
                if given and surname and norm_name(given) == norm_name(pn.get_first_name()) and norm_name(surname) != norm_name(pn.get_surname()):
                    name = self.g.Name()
                    name.set_first_name(self.fit(given))
                    sn = self.g.Surname()
                    sn.set_surname(self.fit(surname))
                    name.add_surname(sn)
                    name.set_type(self.g.NameType(self.g.NameType.MARRIED))
                    only.add_alternate_name(name)
                    self._mark("person", only, key)
                    self.index_name(only)
                    self._touch("person", only)
                    self.stats["alt_names"] += 1
                    return "applied"
            fam = None
        status, cand = self.resolve(given, surname, hint, exclude={anchor.get_handle()})
        if status == "tie" and not self.tie_creates:
            return skip("same-name-tie")
        gender = {"father": "male", "mother": "female"}.get(rel, "")
        lead = "new %s of %s" % (rel, pid)
        fkey = make_key("family", "new", key)
        if unknown_parent and self.scope == "existing":
            raise Deferred()
        if status == "one":
            if rel == "spouse" or (rel == "child" and fam is None and not unknown_parent):   # the person is in the tree; the family is new
                self.authorize("family", fkey, "family", "new family: the %s of %s is a person already in the tree" % (rel, pid))
            person = cand
            self._mark("person", person, key)
            self.stats["existing_same_name"] += 1
        else:
            self.authorize("person", key, *self.why(status, given, surname, lead))
            person = self.make_person(given, surname, gender, key)
            if by:
                ev = self.add_event(person, "person", self.etype("Birth"), self.make_date(DateSpec(by)), make_key("event", "birth", key), self.g.EventRoleType.PRIMARY)
                self.s.commit("event", ev)
        if rel == "child" and unknown_parent:
            fam = self.unknown_parent_family(anchor, person, key)
        elif rel == "child":
            if fam is None:
                male = anchor.get_gender() != anchor.FEMALE
                fam = self.new_family(anchor if male else None, None if male else anchor, fkey if status == "one" else None)
            self.add_child(fam, person)
        else:
            male = anchor.get_gender() != anchor.FEMALE
            fam = self.new_family(anchor if male else person, person if male else anchor, fkey if status == "one" else None)
        self.s.commit("person", person)
        if fam is not None:
            self._touch("family", fam)
        self._touch("person", anchor)
        return "applied"

    def unknown_parent_family(self, anchor, child, key):
        """The other parent of a child of an anchor with several families cannot be told: a NEW family with the anchor as the known
        parent and a NEW placeholder person (Unknown Unknown, marked hfy-placeholder = unknown-parent) as the other partner. The child's
        relation to the placeholder is Unknown. Never one placeholder for two families; both carry the intake key.
        When the review does not approve the placeholder, the child is left without this family and the link is counted."""
        pkey = make_key("placeholder", key)
        if not self.permit("person", pkey, "placeholder", "placeholder for an unknown parent: %s has several families and the other parent of the child cannot be told" % anchor.get_gramps_id()):
            self.stats["links_skipped"] += 1
            return None
        placeholder = self.g.Person()
        name = self.g.Name()
        name.set_first_name("Unknown")
        sn = self.g.Surname()
        sn.set_surname("Unknown")
        name.add_surname(sn)
        placeholder.set_primary_name(name)
        placeholder.set_gender(placeholder.UNKNOWN)
        a = self.g.Attribute()
        a.set_type(self.g.AttributeType((self.g.AttributeType.CUSTOM, PLACEHOLDER_ATTR)))
        a.set_value(PLACEHOLDER_VALUE)
        placeholder.add_attribute(a)
        self._new("person", placeholder, pkey)
        self.stats["persons"] += 1
        note = self.g.Note()
        note.set(self.fit("placeholder for an unknown parent"))
        note.set_type(self.g.NoteType(self.g.NoteType.PERSON))
        self._new("note", note)
        placeholder.add_note(note.get_handle())
        self.stats["notes"] += 1
        self.s.commit("person", placeholder)
        male = anchor.get_gender() != anchor.FEMALE
        fam = self.new_family(anchor if male else placeholder, placeholder if male else anchor)
        self._mark("family", fam, make_key("family", "unknown-parent", key))
        ref = self.g.ChildRef()
        ref.set_reference_handle(child.get_handle())
        known, unknown = (ref.set_father_relation, ref.set_mother_relation) if male else (ref.set_mother_relation, ref.set_father_relation)
        known(self.g.ChildRefType(self.g.ChildRefType.BIRTH))
        unknown(self.g.ChildRefType(self.g.ChildRefType.UNKNOWN))
        fam.add_child_ref(ref)
        child.add_parent_family_handle(fam.get_handle())
        self._touch("person", placeholder)
        self.stats["unknown_parent_families"] += 1
        return fam

    def do_alias(self, row, skip):
        """manual:add-alias: an alternate name of type Married Name. The plan writes the alias in surname (a lone word in given)."""
        pid = row["person_id"].upper()
        person = self.s.person_by_gid(pid)
        if person is None:
            return skip("person-not-in-tree")
        surname, given = row.get("surname", ""), row.get("given", "")
        if not surname and given and "name-no-surname" in _flags(row):
            surname, given = given, ""
        if not surname:
            return skip("unclassifiable")
        given = given or person.get_primary_name().get_first_name()
        if norm_name(given, surname) in self.person_name_keys(person):
            return "already"
        name = self.g.Name()
        name.set_first_name(self.fit(given))
        sn = self.g.Surname()
        sn.set_surname(self.fit(surname))
        name.add_surname(sn)
        name.set_type(self.g.NameType(self.g.NameType.MARRIED))
        person.add_alternate_name(name)
        self.index_name(person)
        self._touch("person", person)
        self.stats["alt_names"] += 1
        return "applied"

    def do_merge(self, row, skip):
        """manual:merge-duplicate-person: person_id is kept, related_id is merged away, through Gramps' own merge query."""
        keep_id, away_id = row.get("person_id", "").upper(), row.get("related_id", "").upper()
        if not keep_id or not away_id or keep_id == away_id:
            return skip("unclassifiable")
        key = make_key("merge", keep_id, away_id)
        if key in self.index["person"]:
            return "already"
        keep, away = self.s.person_by_gid(keep_id), self.s.person_by_gid(away_id)
        if keep is None or away is None:
            return skip("person-not-in-tree")
        from gramps.gen.merge import MergePersonQuery
        from gramps.gen.errors import MergeError
        try:
            query = MergePersonQuery(self.s.db, keep, away)
        except MergeError:
            return skip("merge-refused")
        self.stats["merges"] += 1
        self.stats["notes"] += 1
        if not self.s.apply_mode:
            return "applied"
        query.execute(trans=self.s.trans)
        self.gen_cache.clear()
        kept = self.s.db.get_person_from_handle(keep.get_handle())
        note = self.g.Note()
        note.set(self.fit("HFY intake: a duplicate person was merged into this one, as approved."))
        note.set_type(self.g.NoteType(self.g.NoteType.PERSON))
        self._new("note", note)
        kept.add_note(note.get_handle())
        self._mark("person", kept, key)
        self._touch("person", kept)
        self.index_name(kept)
        return "applied"

    def new_person_hint(self, rows):
        hint = {}
        for r in rows:
            y = re.match(r"\d{4}", r.get("date_text", "") or "")
            if not y:
                continue
            et = r.get("event_type")
            hint["birth" if et == "Birth" else "death" if et == "Death" else "event"] = int(y.group(0))
        return hint

    def do_new_person(self, rows, skip):
        """One person for a cluster of rows (same name, event type and year); events and citations from every row. When the name is
        already in the tree: one plausible same-name person gets the rows; several is a tie, skipped; none plausible creates a person."""
        first = rows[0]
        given, surname = first.get("given", ""), first.get("surname", "")
        pkey = make_key("newperson", norm_name(given, surname), first.get("event_type", ""), (first.get("date_text", "") or "")[:4])
        status = "already"
        person = self.s.get("person", self.index["person"][pkey]) if pkey in self.index["person"] else None
        if person is None:
            found, cand = self.resolve(given, surname, self.new_person_hint(rows))
            if found == "tie" and not self.tie_creates:
                for r in rows:
                    self.cur_row = r
                    skip("same-name-tie")
                return "skipped"
            if found == "one":
                person = cand
                self.stats["existing_same_name"] += 1
                status = "already"
            else:
                self.authorize("person", pkey, *self.why(found, given, surname))
                person = self.make_person(given, surname, "", pkey)
                self.s.commit("person", person)
                status = "applied"
        for r in rows:
            if not r.get("event_type") or not r.get("date_text"):
                continue
            et = self.etype(r["event_type"])
            spec = parse_date(r["date_text"], r.get("precision", ""))
            if et == self.g.EventType.BIRTH:
                spec = self.birth_spec(spec, any(x.get("event_type") == "Death" for x in rows))
            key = make_key("event", pkey, r["event_type"], r["date_text"], r.get("precision", ""))
            changed = []
            h = self.index["event"].get(key)
            if h:
                ev = self.s.get("event", h)
            elif et == self.g.EventType.MARRIAGE:
                continue
            elif et in (self.g.EventType.BIRTH, self.g.EventType.DEATH) and self.person_events(person, et):
                continue
            else:
                ev = self.add_event(person, "person", et, self.make_date(spec), key, self.g.EventRoleType.PRIMARY)
                changed.append(1)
            self.cite(ev, key, r, changed)
            if changed:
                self.s.commit("event", ev)
                self._touch("person", person)
                status = "applied"
        return status


# ---------------------------------------------------------------- run

def _cluster_key(row):
    return ("n", norm_name(row.get("given", ""), row.get("surname", "")), row.get("event_type", ""), (row.get("date_text", "") or "")[:4])


def _priority(row):
    """Within one person's rows: parents named first (a year then has a parent to land on), parent years last."""
    kind = row.get("kind", "")
    if kind in ("father_year", "mother_year"):
        return 2
    return 0 if kind in ("father_name", "mother_name") or row.get("relation") in ("father", "mother") and row.get("class") == "new-relative" else 1


def _dispatch(engine, row, skip):
    cls, kind = row["class"], row.get("kind", "")
    if cls in ("proposal-event", "proposal-correction") or (cls == "manual-gramps" and kind.startswith("fact:")):
        return engine.do_event(row, skip)
    if kind in PARENT_KINDS or (cls == "new-relative" and row.get("relation") in ("father", "mother")):
        return engine.do_parent(row, skip)
    if cls == "new-relative" or kind in ("manual:new-spouse", "spouse", "child"):
        return engine.do_relative(row, skip)
    return engine.do_alias(row, skip)


def process(engine, rows, only=None):
    """Groups the rows, runs one transaction per group, then the merges, returns the counters. `only` (a set of plan row numbers)
    limits what runs to those rows (the apply of the approved proposals); every row is still read, so the family choice is the same."""
    res = collections.Counter()
    groups = collections.OrderedDict()
    merges = []

    def skip(reason):
        res["skip:" + reason] += 1
        engine.outcomes.append((engine.cur_row, "skipped: " + reason))
        return "skipped"

    for row in rows:
        engine.cur_row = row
        cls = row.get("class", "")
        if cls not in CLASSES:
            skip("unclassifiable")
            res["class:unknown"] += 1
            continue
        res["class:" + cls] += 1
        kind = row.get("kind", "")
        pid = row.get("person_id", "").upper()
        if cls == "noop":
            engine.outcomes.append((row, "nothing to do"))
            continue
        if (row.get("relation") == "spouse" or kind in ("spouse", "manual:new-spouse")) and pid and (row.get("given") or row.get("surname")):
            engine.spouse_names[pid].append((row.get("given", ""), row.get("surname", "")))
        if cls in ("allowlist-add", "allowlist-hold"):
            skip("allowlist")
        elif cls == "manual-gramps":
            if kind == "manual:merge-duplicate-person":
                merges.append(row)
            elif kind == "allowlist-conflict":
                skip("allowlist")
            elif not pid:
                skip("unclassifiable" if kind in PARENT_KINDS + ("spouse", "child", "manual:add-alias", "manual:new-spouse") or kind.startswith("fact:") else "manual-other")
            elif kind in ("manual:add-alias", "manual:new-spouse", "spouse", "child") + PARENT_KINDS or (kind.startswith("fact:") and row.get("event_type") and row.get("date_text")):
                groups.setdefault(("p", pid), []).append(row)
            else:
                skip("manual-other")
        elif cls == "new-person-gramps":
            if not (row.get("given") or row.get("surname")):
                skip("unclassifiable")
                res["missing:new-person-name"] += 1
            else:
                groups.setdefault(_cluster_key(row), []).append(row)
        elif not pid:
            skip("unclassifiable")
        else:
            groups.setdefault(("p", pid), []).append(row)
    # a person's planned deaths are known before any birth of theirs is dated
    for key, grp in groups.items():
        if key[0] == "p":
            engine.new_person_events[key[1]] = any(r.get("event_type") in ("Death", "Burial") for r in grp)
    if only is not None:
        merges = [r for r in merges if rownum(r) in only]
    total = len(groups) + (1 if merges else 0)

    def guarded(rows_, fn, *args):
        """Runs one step. A row that needs a new Person or Family in scope existing is deferred, a row that would create a person the
        review does not approve is skipped; neither has changed anything yet (the check comes before the first edit)."""
        engine.cur_rows = rows_
        try:
            return fn(*args)
        except Deferred:
            res["deferred"] += len(rows_)
            engine.outcomes.extend((r, "deferred to part 2") for r in rows_)
            return "deferred"
        except NotApproved:
            res["skip:not-approved"] += len(rows_)
            engine.outcomes.extend((r, "skipped: not-approved") for r in rows_)
            return "skipped"

    for n, (key, grp) in enumerate(groups.items(), 1):
        if only is not None:
            grp = [r for r in grp if rownum(r) in only]
            if not grp:
                continue
        with engine.s.txn("HFY intake apply: group %d of %d" % (n, total)):
            if key[0] == "n":
                engine.cur_row = grp[0]
                status = guarded(grp, engine.do_new_person, grp, skip)
                if status == "deferred":
                    continue
                res["row:" + status] += len(grp)
                if status != "skipped":
                    engine.outcomes.extend((r, "applied" if status == "applied" else "already applied") for r in grp)
                continue
            for row in sorted(grp, key=_priority):
                engine.cur_row = row
                status = guarded([row], _dispatch, engine, row, skip)
                if status in ("applied", "already"):
                    res["row:" + status] += 1
                    engine.outcomes.append((row, "applied" if status == "applied" else "already applied"))
    if merges:
        with engine.s.txn("HFY intake apply: person merges"):
            for row in merges:
                engine.cur_row = row
                status = guarded([row], engine.do_merge, row, skip)
                if status in ("applied", "already"):
                    res["row:" + status] += 1
                    engine.outcomes.append((row, "applied" if status == "applied" else "already applied"))
    return res


def report(out, mode_apply, rows_n, res, engine):
    out("mode: %s" % ("apply" if mode_apply else "dry run"))
    out("scope: %s" % engine.scope)
    out("rows read: %d" % rows_n)
    for c in CLASSES:
        out("class %s: %d" % (c, res["class:" + c]))
    out("rows with an unknown class: %d" % res["class:unknown"])
    verb = "created" if mode_apply else "would create"
    for k, label in CREATE_LABELS:
        out("%s %s: %d" % (verb, label, engine.stats[k]))
    out("%s events: %d" % ("edited" if mode_apply else "would edit", engine.stats["edited_events"]))
    out("%s person merges: %d" % ("performed" if mode_apply else "would perform", engine.stats["merges"]))
    out("dates kept as text only: %d" % engine.stats["text_dates"])
    out("free-text values rewritten for the phone scan: %d" % engine.stats["phone_rewritten"])
    out("birth dates cut to the year: %d" % engine.stats["birth_year_only"])
    out("new people whose name is in the tree but no same-name person fits (created, never merged): %d" % engine.stats["new_name_in_tree"])
    out("applied to existing same-name person: %d" % engine.stats["existing_same_name"])
    out("families created with an unknown parent: %d" % engine.stats["unknown_parent_families"])
    out("rows deferred to part 2 (they need a new person or family): %d" % res["deferred"])
    out("links skipped (the proposal is not approved): %d" % engine.stats["links_skipped"])
    out("rows applied: %d" % res["row:applied"])
    out("rows already applied: %d" % res["row:already"])
    for k, label in SKIP_LABELS:
        out("skipped, %s: %d" % (label, res["skip:" + k]))
    out("skipped, total: %d" % sum(v for k, v in res.items() if k.startswith("skip:")))
    out("rows with a person id still skipped: %d" % sum(1 for r, a in engine.outcomes if a.startswith("skipped") and r.get("person_id") and not r.get("class", "").startswith("allowlist")))
    if engine.stats["merges"]:
        out(REMINDER_MERGE)


def inside_repository(path):
    """True when `path` is the repository or inside it (the report holds ids per plan row and must stay out of Git)."""
    repo = os.path.realpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
    probe = os.path.realpath(path)
    return probe == repo or probe.startswith(repo + os.sep)


def write_report(path, engine):
    """A private CSV: plan row, class, kind, the person ids involved and the action. Never a name, date or value."""
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh)
        w.writerow(["plan_row", "class", "kind", "person_id", "related_id", "action"])
        for row, action in engine.outcomes:
            w.writerow([row.get("plan_row") or row.get("_n", ""), row.get("class", ""), row.get("kind", ""), row.get("person_id", ""), row.get("related_id", ""), action])


def write_backup(db, backup_dir, gramps_user, out):
    from gramps.plugins.export.exportxml import XmlWriter
    os.makedirs(backup_dir, exist_ok=True)
    name = "hfy-intake-backup-%s.gramps" % datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    path = os.path.join(backup_dir, name)
    XmlWriter(db, gramps_user, 0, compress=1).write(path)
    out("backup written: %s (%d bytes)" % (name, os.path.getsize(path)))


def open_tree(args):
    """(directory, db) of the tree, or an exit code. The lock check runs before Gramps is imported."""
    if args.tree_path:
        path = args.tree_path
        if not os.path.isdir(path):
            return EXIT_USAGE, "the tree path is not a directory"
    else:
        from gramps.gen.db.utils import lookup_family_tree
        data = lookup_family_tree(args.tree)
        if not data:
            return EXIT_USAGE, "no tree with that name in the Family Trees manager"
        path = data[0]
    if os.path.exists(os.path.join(path, "lock")):
        return EXIT_TEMPORARY, "the tree is open in Gramps (lock file present): close Gramps and run again"
    return EXIT_OK, path


def _text_fields(kind, obj):
    """[(value, setter, is_key)] of every free-text field of `obj` that the sync add-on scans and this script can have written."""
    out = []

    def add(value, setter, is_key=False):
        if isinstance(value, str) and value:
            out.append((value, setter, is_key))
    if kind == "citation":
        add(obj.get_page(), obj.set_page)
    elif kind == "source":
        add(obj.get_title(), obj.set_title)
        add(obj.get_abbreviation(), obj.set_abbreviation)
        add(obj.get_author(), obj.set_author)
        add(obj.get_publication_info(), obj.set_publication_info)
    elif kind == "event":
        add(obj.get_description(), obj.set_description)
    elif kind == "note":
        add(obj.get(), obj.set)
    elif kind == "person":
        for name in [obj.get_primary_name()] + list(obj.get_alternate_names()):
            for get, put in ((name.get_first_name, name.set_first_name), (name.get_call_name, name.set_call_name), (name.get_nick_name, name.set_nick_name),
                             (name.get_family_nick_name, name.set_family_nick_name), (name.get_title, name.set_title), (name.get_suffix, name.set_suffix)):
                add(get(), put)
            for sn in name.get_surname_list():
                add(sn.get_surname(), sn.set_surname)
    if kind in ("citation", "source", "event", "person"):
        for a in obj.get_attribute_list():
            add(a.get_value(), a.set_value, a.get_type().xml_str() == KEY_ATTR)
    return out


def repair_holds(db, real, g, tag_name, out):
    """Rewrites the text fields of objects carrying the intake tag that the add-on's phone scan would hold, with the same helper the apply
    uses. Counts only. Idempotent: a second run finds nothing to rewrite."""
    counts = collections.Counter()
    todo = []
    tag = db.get_tag_from_name(tag_name)
    if tag is not None:
        th = tag.get_handle()
        for kind, it in (("citation", db.iter_citations), ("source", db.iter_sources), ("event", db.iter_events), ("note", db.iter_notes),
                         ("person", db.iter_people)):
            for obj in it():
                if th not in obj.get_tag_list():
                    continue
                counts["examined"] += 1
                n = 0
                for value, setter, is_key in _text_fields(kind, obj):
                    new = stored_key(plain_key(value)) if is_key else fit_text(value)
                    if new != value:
                        setter(new)
                        n += 1
                    if phone_held(new):
                        counts["held"] += 1
                if n:
                    counts["fields"] += n
                    counts["objects"] += 1
                    todo.append((kind, obj))
    if real and todo:
        with g.DbTxn("HFY intake: rewrite text the phone scan holds", db) as trans:
            for kind, obj in todo:
                getattr(db, "commit_%s" % kind)(obj, trans)
    out("mode: %s" % ("repair holds, apply" if real else "repair holds, dry run"))
    out("tagged objects examined: %d" % counts["examined"])
    out("objects repaired: %d" % counts["objects"])
    out("fields rewritten: %d" % counts["fields"])
    out("still held after repair: %d" % counts["held"])
    return counts


def _debug():
    """HFY_INTAKE_DEBUG=1 prints the traceback to stderr. It can carry values, so it is for a throwaway tree only."""
    if os.environ.get("HFY_INTAKE_DEBUG") == "1":
        import traceback
        traceback.print_exc()


def fmt_date(d):
    """A date as the review file writes it: ISO-like, a leading about, before or after, or the text of a text-only date."""
    if _is_text(d):
        return d.get_text()
    y, m, dd = d.get_year(), d.get_month(), d.get_day()
    if not y:
        return ""
    word = {d.MOD_ABOUT: "about ", d.MOD_BEFORE: "before ", d.MOD_AFTER: "after "}.get(d.get_modifier(), "")
    return word + "%04d" % y + ("-%02d" % m if m else "") + ("-%02d" % dd if m and dd else "")


def date_precision(d):
    if _is_text(d):
        return "text"
    return "day" if d.get_day() else "month" if d.get_month() else "year" if d.get_year() else ""


def _cell(text):
    return str(text).replace(";", ",").replace("\n", " ").strip()


def proposal_table(engine):
    """One list of cells per proposal (REVIEW_COLUMNS), read from the dry-run overlay after the plan ran in full: the people and
    families the plan would create, with their events, citations and links, in Gramps terms."""
    s = engine.s
    keys = {v["handle"]: k for k, v in engine.proposals.items() if v["handle"]}

    def ref(handle):
        if handle in keys:
            return keys[handle]
        p = s.get("person", handle)
        return p.get_gramps_id() if p is not None else ""

    rows = []
    for key, prop in engine.proposals.items():
        h = prop["handle"]
        if not h:
            continue
        covered = ";".join(sorted(engine.covers.get(h, ()), key=lambda x: (not x.isdigit(), int(x) if x.isdigit() else 0, x)))
        if prop["kind"] == "family":
            fam = s.get("family", h)
            links = [("father:" + ref(fam.get_father_handle())) if fam.get_father_handle() else "", ("mother:" + ref(fam.get_mother_handle())) if fam.get_mother_handle() else ""]
            links += ["child:" + ref(cr.ref) for cr in fam.get_child_ref_list()]
            rows.append([key, "", "Family", "", "", "", "", "no", "", "", ";".join(x for x in links if x), covered, prop["reason"]])
            continue
        p = s.get("person", h)
        pn = p.get_primary_name()
        events, cites = [], []
        for er in p.get_event_ref_list():
            ev = s.get("event", er.ref)
            d = ev.get_date_object()
            events.append(_cell("%s:%s:%s" % (ev.get_type().xml_str(), fmt_date(d), date_precision(d))))
            for ch in ev.get_citation_list():
                cit = s.get("citation", ch)
                src = s.get("source", cit.get_reference_handle())
                c = _cell("%s:%s" % (src.get_title(), cit.get_page()))
                if c not in cites:
                    cites.append(c)
        alts = [_cell("%s %s:%s" % (n.get_first_name(), n.get_surname(), n.get_type().xml_str())) for n in p.get_alternate_names()]
        links = []
        for fh in p.get_parent_family_handle_list():
            f = s.get("family", fh)
            links += ["child-of:" + ref(x) for x in (f.get_father_handle(), f.get_mother_handle()) if x]
        for fh in p.get_family_handle_list():
            f = s.get("family", fh)
            other = f.get_mother_handle() if f.get_father_handle() == h else f.get_father_handle()
            if other:
                links.append("spouse-of:" + ref(other))
            links += ["parent-of:" + ref(cr.ref) for cr in f.get_child_ref_list()]
        gender = {p.MALE: "male", p.FEMALE: "female"}.get(p.get_gender(), "unknown")
        placeholder = any(a.get_type().xml_str() == PLACEHOLDER_ATTR for a in p.get_attribute_list())
        rows.append([key, "", "Person", pn.get_first_name(), pn.get_surname(), ";".join(alts), gender, "yes" if placeholder else "no", ";".join(events),
                     ";".join(cites), ";".join(links), covered, prop["reason"]])
    return rows


def write_proposals(path, engine):
    rows = proposal_table(engine)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh)
        w.writerow(REVIEW_COLUMNS)
        w.writerows(rows)
    return rows


def read_review(path):
    """(approved keys, plan rows the approved ones cover, counts) from io's completed file. Only the status 'approved' (any case) counts;
    a key whose rows are not all approved is not approved. Raises ValueError (fixed text) when the file is not a review file."""
    with open(path, newline="", encoding="utf-8-sig") as fh:
        reader = csv.DictReader(fh)
        if any(c not in (reader.fieldnames or []) for c in ("proposal_key", "status", "plan_rows")):
            raise ValueError("the review header is not recognized")
        statuses = collections.defaultdict(list)
        covered = collections.defaultdict(set)
        for r in reader:
            key = (r.get("proposal_key") or "").strip()
            if key:
                statuses[key].append((r.get("status") or "").strip().casefold())
                covered[key].update(x.strip() for x in (r.get("plan_rows") or "").split(";") if x.strip())
    approved = {k for k, v in statuses.items() if all(x == "approved" for x in v)}
    rejected = {k for k, v in statuses.items() if k not in approved and "rejected" in v}
    counts = {"approved": len(approved), "rejected": len(rejected), "undecided": len(statuses) - len(approved) - len(rejected)}
    rows = set()
    for k in approved:
        rows |= covered[k]
    return approved, rows, counts


def report_proposals(out, rows, engine):
    out("proposals written: %d" % len(rows))
    out("proposed new people: %d" % sum(1 for r in rows if r[2] == "Person"))
    out("of which placeholders for an unknown parent: %d" % sum(1 for r in rows if r[7] == "yes"))
    out("proposed new families between people already in the tree: %d" % sum(1 for r in rows if r[2] == "Family"))
    for code, label in REASON_LABELS:
        out("proposed, %s: %d" % (label, sum(1 for k, v in engine.proposals.items() if v["code"] == code and v["handle"])))
    out("plan rows covered by the proposals: %d" % len(set(x for r in rows for x in r[11].split(";") if x)))


def run(argv, out=print, today=None):
    ap = argparse.ArgumentParser(prog="intake_apply.py", description=__doc__.split("\n")[0])
    src = ap.add_mutually_exclusive_group(required=True)
    src.add_argument("--tree", help="tree name in the Family Trees manager")
    src.add_argument("--tree-path", help="tree directory (tests)")
    ap.add_argument("--plan", help="out/apply-plan.csv (every mode but --repair-holds)")
    ap.add_argument("--repair-holds", action="store_true", help="rewrite the text of tagged objects that the sync add-on's phone scan holds; a dry run "
                    "unless --apply, which needs --backup-dir; needs no plan")
    ap.add_argument("--backup-dir", help="directory for the .gramps backup written before --apply or --apply-new")
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="count only; the default")
    mode.add_argument("--apply", action="store_true", help="edit the tree (needs --scope)")
    ap.add_argument("--scope", choices=SCOPES, help="existing: change only people already in the tree, create no Person and no Family (part 1); all: everything. "
                    "Required with --apply; a dry run without it reports both")
    ap.add_argument("--propose-new", metavar="PATH", help="part 2, step 1 (a dry run): write the review CSV of every new person the plan would create")
    ap.add_argument("--apply-new", action="store_true", help="part 2, step 2: create the people the --review file approves (needs --backup-dir)")
    ap.add_argument("--review", metavar="PATH", help="io's completed review CSV, for --apply-new")
    ap.add_argument("--report", help="write a private CSV (plan row, class, kind, person ids, action) here; never inside the repository")
    ap.add_argument("--tag", default=DEFAULT_TAG)
    ap.add_argument("--today", help=argparse.SUPPRESS)
    try:
        args = ap.parse_args(argv)
    except SystemExit as e:
        return EXIT_USAGE if e.code else EXIT_OK
    real = args.apply or (args.apply_new and not args.dry_run)
    if args.repair_holds and (args.scope or args.propose_new or args.apply_new or args.review or args.report or args.plan):
        out("refused: --repair-holds takes only --apply, --backup-dir and the tree, and no plan, --scope, --propose-new, --apply-new, --review or --report")
        return EXIT_USAGE
    if not args.repair_holds and not args.plan:
        out("refused: --plan is required")
        return EXIT_USAGE
    if args.apply and not args.scope and not args.repair_holds:
        out("refused: --apply needs --scope existing or --scope all, so nothing is applied by accident")
        return EXIT_USAGE
    if args.apply_new and (args.apply or args.scope or args.propose_new or not args.review):
        out("refused: --apply-new takes --review and --backup-dir, and no --apply, --scope or --propose-new")
        return EXIT_USAGE
    if args.review and not args.apply_new:
        out("refused: --review belongs to --apply-new")
        return EXIT_USAGE
    if args.propose_new and (args.apply or args.scope):
        out("refused: --propose-new is a dry run: no --apply or --scope")
        return EXIT_USAGE
    if real and not args.backup_dir:
        out("refused: --apply and --apply-new need --backup-dir")
        return EXIT_USAGE
    for path, label in ((args.report, "report"), (args.propose_new, "proposal file"), (args.review, "review file")):
        if path and inside_repository(path):
            out("refused: the %s path is inside the repository" % label)
            return EXIT_USAGE
    try:
        rows = [] if args.repair_holds else read_plan(args.plan)
    except (OSError, ValueError, csv.Error, UnicodeDecodeError) as e:
        out("refused: %s" % ("the plan cannot be read" if not isinstance(e, ValueError) else "the plan header is not recognized"))
        return EXIT_USAGE
    approved = only = review_counts = None
    if args.apply_new:
        try:
            approved, only, review_counts = read_review(args.review)
        except (OSError, ValueError, csv.Error, UnicodeDecodeError) as e:
            out("refused: %s" % ("the review file cannot be read" if not isinstance(e, ValueError) else "the review header is not recognized"))
            return EXIT_USAGE
    try:
        code, info = open_tree(args)
    except ImportError:
        out("refused: Gramps cannot be imported; run through gramps/tests/gramps/gramps-shim.sh --script or Gramps' own Python")
        return EXIT_USAGE
    if code:
        out("refused: %s" % info)
        return code
    for i, r in enumerate(rows, 1):
        r["_n"] = str(i)
    today = today or (datetime.date.fromisoformat(args.today) if args.today else datetime.date.today())
    try:
        g = _gramps()
        from gramps.gen.db.utils import make_database
        from gramps.gen.db.dbconst import DBMODE_R, DBMODE_W
        db = make_database("sqlite")
        db.load(info, None, mode=DBMODE_W if real else DBMODE_R)
    except Exception as e:  # never print the message: it can carry a path or a value
        _debug()
        out("failed: the tree could not be opened (%s)" % type(e).__name__)
        return EXIT_FAILED
    try:
        if real:
            from gramps.cli.user import User
            write_backup(db, args.backup_dir, User(auto_accept=True, quiet=True), out)
        if args.repair_holds:
            counts = repair_holds(db, real, g, args.tag, out)
            out("next: open Gramps, run Website sync > Check, then Apply." if real else "dry run: the tree was not changed. Run again with --apply and --backup-dir to edit it.")
            return EXIT_FAILED if counts["held"] else EXIT_OK
        scopes = [args.scope] if args.scope else ["all"] if (args.apply_new or args.propose_new) else list(SCOPES)
        for scope in scopes:
            engine = Engine(Store(db, real, g), args.tag, today, scope=scope, approved=approved, propose=bool(args.propose_new))
            engine.prepare()
            before = set(engine.index["person"]) | set(engine.index["family"])
            res = process(engine, rows, only)
            report(out, real, len(rows), res, engine)
        if args.propose_new:
            report_proposals(out, write_proposals(args.propose_new, engine), engine)
            out("proposal file written: fill the status column (approved or rejected), then run --apply-new")
        if args.apply_new:
            out("review rows approved: %d" % review_counts["approved"])
            out("review rows rejected: %d" % review_counts["rejected"])
            out("review rows left undecided (not applied): %d" % review_counts["undecided"])
            out("approved proposals already in the tree: %d" % sum(1 for k in approved if k in before))
            out("approved proposals this plan no longer proposes: %d" % sum(1 for k in approved if k not in before and k not in engine.seen_keys))
        if args.report:
            write_report(args.report, engine)
            out("report written")
        if real:
            out("next: open Gramps, run Website sync > Check, then Apply. The add-on may hold some items; its status lists them.")
        elif args.propose_new:
            out("dry run: the tree was not changed.")
        else:
            out("dry run: the tree was not changed. Run again with --apply and --backup-dir to edit it.")
    except Exception as e:
        _debug()
        out("failed: %s while applying; the open group was rolled back" % type(e).__name__)
        return EXIT_FAILED
    finally:
        db.close()
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(run(sys.argv[1:]))
