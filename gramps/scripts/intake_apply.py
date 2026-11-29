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

SKIP_LABELS = (
    ("merge", "merge"), ("allowlist", "allowlist"), ("manual-other", "manual kind not applied here"),
    ("unclassifiable", "unclassifiable"), ("person-not-in-tree", "person id not in tree"),
    ("ambiguous-duplicate", "ambiguous duplicate"), ("ambiguous-family", "ambiguous family"),
    ("event-not-found", "event to correct not found"), ("exists-in-tree", "event already in tree"),
    ("same-in-tree", "same value already in tree"), ("competing", "competing values"), ("parent-exists", "parent already in tree"),
)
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
    from gramps.gen.lib import (Attribute, AttributeType, ChildRef, Citation, Date, Event, EventRef, EventRoleType, EventType, Family,
                                FamilyRelType, Name, NameType, Note, NoteType, Person, Source, SrcAttribute, SrcAttributeType, Surname, Tag)
    from gramps.gen.utils.id import create_id
    from gramps.gen.datehandler import displayer
    return SimpleNamespace(**{k: v for k, v in locals().items() if k != "SimpleNamespace"})


# ---------------------------------------------------------------- the engine

class Engine(object):
    def __init__(self, store, tag_name, today):
        self.s, self.g, self.today, self.tag_name = store, store.g, today, tag_name
        self.stats = collections.Counter()
        self.tag = None
        self.index = {k: {} for k in ("person", "event", "family", "citation", "source")}
        self.tree_names = set()
        self.new_person_events = {}

    # -- setup
    def prepare(self):
        s = self.s
        for kind in self.index:
            for obj in s.iter_all(kind):
                for key in self._keys_of(kind, obj):
                    self.index[kind][key] = obj.get_handle()
        for p in s.iter_all("person"):
            n = p.get_primary_name()
            self.tree_names.add(norm_name(n.get_first_name(), n.get_surname()))
        tag = s.db.get_tag_from_name(self.tag_name)
        if tag is None:
            with s.txn("HFY intake: create the %s tag" % self.tag_name):
                tag = self.g.Tag()
                tag.set_name(self.tag_name)
                tag.set_color("#8fbc8f")
                s.add("tag", tag)
            self.stats["tags"] += 1
        self.tag = tag

    def _keys_of(self, kind, obj):
        attrs = obj.get_attribute_list()
        out = []
        for a in attrs:
            t = a.get_type()
            if t.xml_str() == KEY_ATTR:
                out.append(a.get_value())
        return out

    def _mark(self, kind, obj, key):
        if kind in ("citation", "source"):
            a = self.g.SrcAttribute()
            a.set_type(self.g.SrcAttributeType((self.g.SrcAttributeType.CUSTOM, KEY_ATTR)))
        else:
            a = self.g.Attribute()
            a.set_type(self.g.AttributeType((self.g.AttributeType.CUSTOM, KEY_ATTR)))
        a.set_value(key)
        obj.add_attribute(a)
        self.index[kind][key] = obj.get_handle()

    def _tag(self, obj):
        if self.tag.get_handle() not in obj.get_tag_list():
            obj.add_tag(self.tag.get_handle())

    def _new(self, kind, obj, key=None):
        self._tag(obj)
        if key is not None:
            self._mark(kind, obj, key)
        self.s.add(kind, obj)
        if key is not None:
            self.index[kind][key] = obj.get_handle()
        return obj

    def _touch(self, kind, obj):
        self._tag(obj)
        self.s.commit(kind, obj)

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
        src.set_title(source_title(key))
        src.set_abbreviation(key.split(":", 1)[0][:60])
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
            cit.set_page(page)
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
            if ev is not None and int(ev.get_type()) == etype:
                out.append((ref, ev))
        return out

    def is_deceased(self, person, extra_death=False):
        if extra_death or person.get_death_ref() is not None:
            return True
        return any(self.person_events(person, t) for t in (self.g.EventType.DEATH, self.g.EventType.BURIAL))

    def etype(self, name):
        return self.g.EventType(name)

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
        is_family = int(et) == self.g.EventType.MARRIAGE
        correction = row["class"] == "proposal-correction"
        spec = parse_date(row["date_text"], row.get("precision", ""))
        if int(et) == self.g.EventType.BIRTH:
            planned_death = bool(self.new_person_events.get(pid))
            spec = self.birth_spec(spec, self.is_deceased(person, planned_death))
        owner_kind, owner = "person", person
        if is_family:
            fam = self.family_for_event(person, et)
            if fam is None or fam == "many":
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
        found = self.person_events(person, int(et)) if not is_family else [
            (r, self.s.get("event", r.ref)) for r in owner.get_event_ref_list() if self.s.get("event", r.ref).get_type() == et]
        if correction:
            if not found:
                return skip("event-not-found")
            if len(found) > 1:
                ref = person.get_birth_ref() if int(et) == self.g.EventType.BIRTH else person.get_death_ref() if int(et) == self.g.EventType.DEATH else None
                found = [(r, e) for r, e in found if ref is not None and r.ref == ref.ref]
                if len(found) != 1:
                    return skip("ambiguous-duplicate")
            ev = found[0][1]
            old_spec_text = self.describe(ev.get_date_object(), int(et) == self.g.EventType.BIRTH)
            new_date = self.make_date(spec)
            if self.same_date(ev.get_date_object(), new_date):
                return skip("same-in-tree")
            ev.set_date_object(new_date)
            self._mark("event", ev, key)
            self._tag(ev)
            self.cite(ev, key, row, changed)
            note = self.g.Note()
            note.set("HFY intake: date changed from %s to %s. A headstone supersedes the earlier value." % (
                old_spec_text, self.describe(new_date, int(et) == self.g.EventType.BIRTH)))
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
            if int(et) in (self.g.EventType.BIRTH, self.g.EventType.DEATH):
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

    # -- people
    def make_person(self, given, surname, gender, key):
        p = self.g.Person()
        name = self.g.Name()
        name.set_first_name(given)
        sn = self.g.Surname()
        sn.set_surname(surname)
        name.add_surname(sn)
        p.set_primary_name(name)
        p.set_gender({"male": p.MALE, "female": p.FEMALE}.get(gender, p.UNKNOWN))
        self._new("person", p, key)
        self.stats["persons"] += 1
        if norm_name(given, surname) in self.tree_names:
            self.stats["new_name_in_tree"] += 1
        return p

    def new_family(self, father, mother):
        f = self.g.Family()
        if father is not None:
            f.set_father_handle(father.get_handle())
        if mother is not None:
            f.set_mother_handle(mother.get_handle())
        f.set_relationship(self.g.FamilyRelType(self.g.FamilyRelType.UNKNOWN))
        self._new("family", f)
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

    def do_relative(self, row, skip):
        pid = row["person_id"].upper()
        anchor = self.s.person_by_gid(pid)
        if anchor is None:
            return skip("person-not-in-tree")
        rel = row.get("relation") or ("spouse" if row.get("kind") == "manual:new-spouse" else "")
        given, surname = row.get("given", ""), row.get("surname", "")
        if rel not in ("child", "spouse", "father", "mother") or not (given or surname):
            return skip("unclassifiable")
        key = make_key("relative", pid, rel, norm_name(given), norm_name(surname), row.get("birth_year", ""))
        if key in self.index["person"]:
            return "already"
        gender = {"father": "male", "mother": "female"}.get(rel, "")
        fam = None
        if rel == "child":
            fams = anchor.get_family_handle_list()
            if len(fams) > 1:
                return skip("ambiguous-family")
            fam = self.s.get("family", fams[0]) if fams else None
        elif rel in ("father", "mother"):
            fams = anchor.get_parent_family_handle_list()
            if len(fams) > 1:
                return skip("ambiguous-family")
            fam = self.s.get("family", fams[0]) if fams else None
            if fam is not None and (fam.get_father_handle() if rel == "father" else fam.get_mother_handle()):
                return skip("parent-exists")
        person = self.make_person(given, surname, gender, key)
        year = re.fullmatch(r"\d{4}", row.get("birth_year", ""))
        if year:
            ev = self.add_event(person, "person", self.etype("Birth"), self.make_date(DateSpec(int(year.group(0)))),
                                make_key("event", "birth", key), self.g.EventRoleType.PRIMARY)
            self.s.commit("event", ev)
        if rel == "child":
            if fam is None:
                male = anchor.get_gender() != anchor.FEMALE
                fam = self.new_family(anchor if male else None, None if male else anchor)
            self.add_child(fam, person)
        elif rel == "spouse":
            male = anchor.get_gender() != anchor.FEMALE
            fam = self.new_family(anchor if male else person, person if male else anchor)
        else:
            if fam is None:
                fam = self.new_family(person if rel == "father" else None, person if rel == "mother" else None)
                self.add_child(fam, anchor)
            else:
                (fam.set_father_handle if rel == "father" else fam.set_mother_handle)(person.get_handle())
                person.add_family_handle(fam.get_handle())
        self.s.commit("person", person)
        self._touch("family", fam)
        self._touch("person", anchor)
        return "applied"

    def do_alias(self, row, skip):
        pid = row["person_id"].upper()
        person = self.s.person_by_gid(pid)
        if person is None:
            return skip("person-not-in-tree")
        surname = row.get("surname", "")
        if not surname:
            return skip("unclassifiable")
        given = row.get("given") or person.get_primary_name().get_first_name()
        for n in person.get_alternate_names():
            if norm_name(n.get_first_name(), n.get_surname()) == norm_name(given, surname):
                return "already"
        name = self.g.Name()
        name.set_first_name(given)
        sn = self.g.Surname()
        sn.set_surname(surname)
        name.add_surname(sn)
        name.set_type(self.g.NameType(self.g.NameType.AKA))
        person.add_alternate_name(name)
        self._touch("person", person)
        self.stats["alt_names"] += 1
        return "applied"

    def do_new_person(self, rows, skip):
        """One person for a cluster of rows (same name, event type and year); events and citations from every row."""
        first = rows[0]
        given, surname = first.get("given", ""), first.get("surname", "")
        pkey = make_key("newperson", norm_name(given, surname), first.get("event_type", ""), (first.get("date_text", "") or "")[:4])
        status = "already"
        person = self.s.get("person", self.index["person"][pkey]) if pkey in self.index["person"] else None
        if person is None:
            person = self.make_person(given, surname, "", pkey)
            self.s.commit("person", person)
            status = "applied"
        for r in rows:
            if not r.get("event_type") or not r.get("date_text"):
                continue
            et = self.etype(r["event_type"])
            spec = parse_date(r["date_text"], r.get("precision", ""))
            if int(et) == self.g.EventType.BIRTH:
                spec = self.birth_spec(spec, any(x.get("event_type") == "Death" for x in rows))
            key = make_key("event", pkey, r["event_type"], r["date_text"], r.get("precision", ""))
            changed = []
            h = self.index["event"].get(key)
            if h:
                ev = self.s.get("event", h)
            elif int(et) == self.g.EventType.MARRIAGE:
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


def process(engine, rows):
    """Groups the rows, runs one transaction per group, returns the counters."""
    res = collections.Counter()
    groups = collections.OrderedDict()

    def skip(reason):
        res["skip:" + reason] += 1
        return "skipped"

    for row in rows:
        cls = row.get("class", "")
        if cls not in CLASSES:
            skip("unclassifiable")
            res["class:unknown"] += 1
            continue
        res["class:" + cls] += 1
        kind = row.get("kind", "")
        if cls == "noop":
            continue
        if cls in ("allowlist-add", "allowlist-hold"):
            skip("allowlist")
        elif cls == "manual-gramps":
            if kind == "manual:merge-duplicate-person":
                skip("merge")
            elif kind in ("manual:add-alias", "manual:new-spouse"):
                groups.setdefault(("p", row.get("person_id", "").upper()), []).append(row)
            else:
                skip("manual-other")
        elif cls == "new-person-gramps":
            if not (row.get("given") or row.get("surname")):
                skip("unclassifiable")
                res["missing:new-person-name"] += 1
            else:
                groups.setdefault(_cluster_key(row), []).append(row)
        elif not row.get("person_id"):
            skip("unclassifiable")
        else:
            groups.setdefault(("p", row["person_id"].upper()), []).append(row)
    # a person's planned deaths are known before any birth of theirs is dated
    for key, grp in groups.items():
        if key[0] == "p":
            engine.new_person_events[key[1]] = any(r.get("event_type") in ("Death", "Burial") for r in grp)
    total = len(groups)
    for n, (key, grp) in enumerate(groups.items(), 1):
        with engine.s.txn("HFY intake apply: group %d of %d" % (n, total)):
            if key[0] == "n":
                status = engine.do_new_person(grp, skip)
                res["row:" + status] += len(grp)
                continue
            for row in grp:
                cls, kind = row["class"], row.get("kind", "")
                if cls in ("proposal-event", "proposal-correction"):
                    status = engine.do_event(row, skip)
                elif cls == "new-relative" or kind == "manual:new-spouse":
                    status = engine.do_relative(row, skip)
                else:
                    status = engine.do_alias(row, skip)
                if status in ("applied", "already"):
                    res["row:" + status] += 1
    return res


def report(out, mode_apply, rows_n, res, engine):
    out("mode: %s" % ("apply" if mode_apply else "dry run"))
    out("rows read: %d" % rows_n)
    for c in CLASSES:
        out("class %s: %d" % (c, res["class:" + c]))
    out("rows with an unknown class: %d" % res["class:unknown"])
    verb = "created" if mode_apply else "would create"
    for k, label in CREATE_LABELS:
        out("%s %s: %d" % (verb, label, engine.stats[k]))
    out("%s events: %d" % ("edited" if mode_apply else "would edit", engine.stats["edited_events"]))
    out("dates kept as text only: %d" % engine.stats["text_dates"])
    out("birth dates cut to the year: %d" % engine.stats["birth_year_only"])
    out("new people whose name is already in the tree (still created, never merged): %d" % engine.stats["new_name_in_tree"])
    out("rows applied: %d" % res["row:applied"])
    out("rows already applied: %d" % res["row:already"])
    for k, label in SKIP_LABELS:
        out("skipped, %s: %d" % (label, res["skip:" + k]))
    out("skipped, total: %d" % sum(v for k, v in res.items() if k.startswith("skip:")))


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


def _debug():
    """HFY_INTAKE_DEBUG=1 prints the traceback to stderr. It can carry values, so it is for a throwaway tree only."""
    if os.environ.get("HFY_INTAKE_DEBUG") == "1":
        import traceback
        traceback.print_exc()


def run(argv, out=print, today=None):
    ap = argparse.ArgumentParser(prog="intake_apply.py", description=__doc__.split("\n")[0])
    src = ap.add_mutually_exclusive_group(required=True)
    src.add_argument("--tree", help="tree name in the Family Trees manager")
    src.add_argument("--tree-path", help="tree directory (tests)")
    ap.add_argument("--plan", required=True, help="out/apply-plan.csv")
    ap.add_argument("--backup-dir", help="directory for the .gramps backup written before --apply")
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="count only; the default")
    mode.add_argument("--apply", action="store_true", help="edit the tree")
    ap.add_argument("--tag", default=DEFAULT_TAG)
    ap.add_argument("--today", help=argparse.SUPPRESS)
    try:
        args = ap.parse_args(argv)
    except SystemExit as e:
        return EXIT_USAGE if e.code else EXIT_OK
    if args.apply and not args.backup_dir:
        out("refused: --apply needs --backup-dir")
        return EXIT_USAGE
    try:
        rows = read_plan(args.plan)
    except (OSError, ValueError, csv.Error, UnicodeDecodeError) as e:
        out("refused: %s" % ("the plan cannot be read" if not isinstance(e, ValueError) else "the plan header is not recognized"))
        return EXIT_USAGE
    try:
        code, info = open_tree(args)
    except ImportError:
        out("refused: Gramps cannot be imported; run through gramps/tests/gramps/gramps-shim.sh --script or Gramps' own Python")
        return EXIT_USAGE
    if code:
        out("refused: %s" % info)
        return code
    today = today or (datetime.date.fromisoformat(args.today) if args.today else datetime.date.today())
    try:
        g = _gramps()
        from gramps.gen.db.utils import make_database
        from gramps.gen.db.dbconst import DBMODE_R, DBMODE_W
        db = make_database("sqlite")
        db.load(info, None, mode=DBMODE_W if args.apply else DBMODE_R)
    except Exception as e:  # never print the message: it can carry a path or a value
        _debug()
        out("failed: the tree could not be opened (%s)" % type(e).__name__)
        return EXIT_FAILED
    try:
        if args.apply:
            from gramps.cli.user import User
            write_backup(db, args.backup_dir, User(auto_accept=True, quiet=True), out)
        store = Store(db, args.apply, g)
        engine = Engine(store, args.tag, today)
        engine.prepare()
        res = process(engine, rows)
        report(out, args.apply, len(rows), res, engine)
        if args.apply:
            out("next: open Gramps, run Website sync > Check, then Apply. The add-on may hold some items; its status lists them.")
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
