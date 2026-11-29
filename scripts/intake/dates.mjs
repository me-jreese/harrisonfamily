// Date-text parser and date evidence for the recovered-facts `date_text` column (HFY-TSK-451). Pure functions over strings.
// parseDate returns structure and a shapeLabel (a fixed vocabulary, safe for telemetry); nothing here logs and no label carries a value.
import { norm, tokenEq, splitFullName } from "./names.mjs";

export const SHAPES = [
  "empty", "unparsed", "year", "year-paren-md", "year-unknown-md", "year-register", "year-age", "year-range", "decade", "approx-year", "before-year", "after-year",
  "ymd-iso", "mdy-numeric", "dmy-numeric", "mdy-2digit", "month-day-year", "day-month-year", "month-year", "ordinal-day-month-year", "roman-year",
  "census-ages", "census-year", "derived-age", "age-only",
];
const MONTH_FULL = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const monthOf = (w) => {
  const t = String(w).toLowerCase().replace(/\./g, "");
  if (t === "sept") return 9;
  if (t.length < 3) return 0;
  const i = MONTH_FULL.findIndex((m) => m.startsWith(t));
  return i < 0 ? 0 : i + 1;
};
const YMIN = 1500, YMAX = 2099;
const okYear = (y) => Number.isInteger(y) && y >= YMIN && y <= YMAX;
const WEEKDAY = /\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tues|tue|wed|thurs|thur|thu|fri|sat)\b\.?/g;
const ROMAN = { m: 1000, d: 500, c: 100, l: 50, x: 10, v: 5, i: 1 };
function romanValue(t) {
  const s = t.toLowerCase();
  if (!/^[mdclxvi]+$/.test(s) || !/^m{0,3}(cm|cd|d?c{0,3})(xc|xl|l?x{0,3})(ix|iv|v?i{0,3})$/.test(s)) return null;
  let v = 0;
  for (let i = 0; i < s.length; i++) { const a = ROMAN[s[i]], b = ROMAN[s[i + 1]] || 0; v += a < b ? -a : a; }
  return v;
}

const blank = () => ({ year: null, alts: null, month: null, day: null, precision: "none", approx: false, derived: false, censusYear: null, aliveYear: null, age: null, ageAt: null, impliedBirth: null, shapeLabel: "unparsed" });
const finish = (o, ctx) => {
  if (o.age != null) {
    if (o.ageAt != null) o.impliedBirth = o.ageAt - o.age;
    else if (o.derived && o.year != null) o.impliedBirth = o.year;
    else if (ctx.event === "death" && o.year != null) o.impliedBirth = o.year - o.age;
    else if (ctx.noteYear != null) o.impliedBirth = ctx.noteYear - o.age;
    if (o.impliedBirth != null && !okYear(o.impliedBirth)) o.impliedBirth = null;
  }
  return o;
};

/** ctx: { person: name as written (for census ages), noteYear: year of the note the date comes from (for ages), event: birth|death|other }. */
export function parseDate(text, ctx = {}) {
  const raw = String(text ?? "").normalize("NFKC").trim();
  const o = blank();
  if (!raw) return { ...o, shapeLabel: "empty" };
  let s = raw;
  // roman year (upper-case in the source, range 1500..2099)
  s = s.replace(/\b[MDCLXVI]{3,}\b/g, (t) => { const v = romanValue(t); if (v && okYear(v)) { o.roman = true; return String(v); } return t; });
  const roman = !!o.roman; delete o.roman;
  s = s.toLowerCase();

  // census: "1900 census: Jack 17, Hattie 16" / "1910 census"
  if (/\bcensus\b/.test(s)) {
    const cy = Number(/\b(1[5-9]\d\d|20\d\d)\b/.exec(s)?.[1]);
    if (okYear(cy)) {
      o.censusYear = cy; o.aliveYear = cy; o.shapeLabel = "census-year";
      const list = s.split(/census\s*(?:of\s*\d{4})?\s*[:;-]?/).slice(1).join(" ");
      const items = list.split(/[,;]/).map((x) => /^\s*([a-z][a-z.'\- ]*?)\s+(\d{1,3})\s*$/.exec(x)).filter(Boolean).map((m) => ({ first: norm(m[1]).split(" ")[0], age: Number(m[2]) }));
      const me = splitFullName(ctx.person ?? "").given[0];
      const hit = me ? items.filter((i) => i.first && tokenEq(i.first, me)) : [];
      if (hit.length === 1 && hit[0].age > 0 && hit[0].age < 110) {
        o.year = cy - hit[0].age; o.derived = true; o.approx = true; o.precision = "about"; o.age = hit[0].age; o.ageAt = cy; o.shapeLabel = "census-ages";
      }
      return finish(o, ctx);
    }
  }

  // parentheses: age, unknown month/day, month/day, register citation, uncertainty
  let md = null, unknownMd = false, register = false;
  s = s.replace(/\(([^()]*)\)?/g, (_, p) => {
    const t = p.trim();
    let m;
    if (/^\?+$/.test(t)) o.approx = true;
    else if (/^x{1,2}\s*[\/-]\s*x{1,2}$/.test(t)) unknownMd = true;
    else if ((m = /^(\d{1,2})\s*[\/-]\s*(\d{1,2})$/.exec(t))) md = [Number(m[1]), Number(m[2])];
    else if (/\b(vol|volume|page|pg|p|reel|book|film|cert|certificate|register|line|entry)\b/.test(t)) register = true;
    else if ((m = /\bage\b\s*(?:about|abt|approx|c|ca|~)?\.?\s*~?\s*(\d{1,3})(?:\s*(?:in|at)\s*(\d{4}))?/.exec(t) || /(\d{1,3})\s*(?:yrs?|years?)\s*old(?:\s*(?:in|at)\s*(\d{4}))?/.exec(t))) { o.age = Number(m[1]); if (m[2]) o.ageAt = Number(m[2]); }
    return " ";
  });
  s = s.replace(/\bage\b\s*(?:about|abt|c|ca|~)?\.?\s*~?\s*(\d{1,3})\b/, (_, a) => { o.age = Number(a); return " "; });
  // weekday, clock time, ordinals, filler words
  s = s.replace(WEEKDAY, " ").replace(/\b\d{1,2}(?::\d{2})?\s*[ap]\.?\s?m\b\.?/g, " ").replace(/\bnoon\b/g, " ");
  let ordinal = false;
  s = s.replace(/\b(\d{1,2})(st|nd|rd|th)\b/g, (_, n) => { ordinal = true; return n; }).replace(/\b(the|of|day)\b/g, " ");
  // markers
  let precision = null;
  if (/\?/.test(s)) { o.approx = true; s = s.replace(/\?/g, " "); }
  if (/(^|[\s(])(about|abt|approx(?:imately)?|circa|around|est(?:imated)?|ca|c)\.?(?=[\s\d]|$)|~/.test(s)) { o.approx = true; precision = "about"; s = s.replace(/(^|[\s(])(about|abt|approx(?:imately)?|circa|around|est(?:imated)?|ca|c)\.?(?=[\s\d]|$)|~/g, "$1 "); }
  if (/\b(before|bef|prior to|pre)\b\.?/.test(s)) { precision = "before"; s = s.replace(/\b(before|bef|prior to|pre)\b\.?/g, " "); }
  else if (/\b(after|aft|post|since)\b\.?/.test(s)) { precision = "after"; s = s.replace(/\b(after|aft|post|since)\b\.?/g, " "); }
  s = s.replace(/\b(born|died|baptized|baptised|buried|christened|bapt|bur)\b\.?/g, " ").replace(/\s+/g, " ").trim();
  const t = s.replace(/^[\s,;.:-]+|[\s,;:-]+$/g, "");

  const setYmd = (y, m, d) => { o.year = y; o.month = m >= 1 && m <= 12 ? m : null; o.day = o.month && d >= 1 && d <= 31 ? d : null; o.precision = o.day ? "day" : o.month ? "month" : "year"; };
  let shape = null, m;
  if ((m = /^(\d{4})[\/.\- ]+(\d{1,2})[\/.\- ]+(\d{1,2})$/.exec(t)) && okYear(Number(m[1])) && Number(m[2]) <= 12 && Number(m[3]) <= 31) { setYmd(Number(m[1]), Number(m[2]), Number(m[3])); shape = "ymd-iso"; }
  else if ((m = /^(\d{1,2})[\/.\- ]+(\d{1,2})[\/.\- ]+(\d{4})$/.exec(t)) && okYear(Number(m[3]))) {
    const a = Number(m[1]), b = Number(m[2]);
    if (a > 12 && b <= 12 && a <= 31) { setYmd(Number(m[3]), b, a); shape = "dmy-numeric"; }
    else if (a >= 1 && a <= 12 && b >= 1 && b <= 31) { setYmd(Number(m[3]), a, b); shape = "mdy-numeric"; }
  } else if ((m = /^(\d{1,2})[\/.\- ]+(\d{1,2})[\/.\- ]+(\d{2})$/.exec(t))) {
    const a = Number(m[1]), b = Number(m[2]), yy = Number(m[3]);
    if (a >= 1 && a <= 12 && b >= 1 && b <= 31) {
      const alts = [1800 + yy, 1900 + yy]; if (2000 + yy <= (ctx.noteYear ?? 2026)) alts.push(2000 + yy);
      o.alts = alts; o.month = a; o.day = b; o.precision = "day"; shape = "mdy-2digit";
    }
  }
  if (!shape) {
    const toks = t.split(/[\s,;./-]+/).filter(Boolean);
    const mi = toks.findIndex((w) => /^[a-z.]+$/.test(w) && monthOf(w));
    const years = toks.filter((w) => /^\d{4}$/.test(w) && okYear(Number(w)));
    if (mi >= 0 && years.length) {
      const nums = toks.map((w, i) => ({ w, i })).filter((x) => /^\d{1,2}$/.test(x.w) && Number(x.w) >= 1 && Number(x.w) <= 31);
      const dayTok = nums.find((x) => Math.abs(x.i - mi) === 1) || nums[0] || null;
      setYmd(Number(years[years.length > 1 && toks.indexOf(years[0]) < mi ? years.length - 1 : 0]), monthOf(toks[mi]), dayTok ? Number(dayTok.w) : 0);
      shape = !dayTok ? "month-year" : ordinal ? "ordinal-day-month-year" : dayTok.i < mi ? "day-month-year" : "month-day-year";
    }
  }
  if (!shape) {
    let y;
    if ((m = /\b(1[5-9]\d\d|20\d\d)\s*[-–\/]\s*(\d{2,4})\b/.exec(t)) && !/\d{4}\s*[-\/]\s*\d{1,2}\s*[-\/]\s*\d{1,2}/.test(t)) { y = Number(m[1]); shape = "year-range"; o.approx = true; precision = precision || "about"; }
    else if ((m = /\b(1[5-9]\d\d|20\d\d)s\b/.exec(t))) { y = Number(m[1]); shape = "decade"; o.approx = true; precision = precision || "about"; }
    else if ((m = /\b(1[5-9]\d\d|20\d\d)\b/.exec(t))) { y = Number(m[1]); shape = "year"; }
    if (y != null) { o.year = y; o.precision = "year"; }
  }
  if (o.year != null || o.alts) {
    if (o.precision === "year" || o.precision === "none") {
      if (md && shape === "year") { o.month = md[0] >= 1 && md[0] <= 12 ? md[0] : null; o.day = o.month && md[1] >= 1 && md[1] <= 31 ? md[1] : null; if (o.day) o.precision = "day"; shape = o.day ? "year-paren-md" : "year"; }
      else if (unknownMd && shape === "year") shape = "year-unknown-md";
    }
    if (register && shape === "year") shape = "year-register";
    if (o.age != null && shape === "year") shape = "year-age";
    if (precision && ["day", "month"].indexOf(o.precision) < 0) o.precision = precision;
    if (shape === "year" && o.approx) shape = precision === "before" ? "before-year" : precision === "after" ? "after-year" : "approx-year";
    else if (shape === "year" && (precision === "before" || precision === "after")) shape = precision + "-year";
    if (roman) shape = "roman-year";
    o.shapeLabel = shape || "year";
    if (o.shapeLabel === "year" && (precision === "before" || precision === "after")) o.shapeLabel = precision + "-year";
    return finish(o, ctx);
  }
  // no year: an age and the note's year derive a (weak) year
  if (o.age != null) {
    if (ctx.noteYear != null && okYear(ctx.noteYear - o.age)) { o.year = ctx.noteYear - o.age; o.derived = true; o.approx = true; o.precision = "about"; o.shapeLabel = "derived-age"; }
    else o.shapeLabel = "age-only";
    return finish(o, ctx);
  }
  return o;
}

/** True when a parsed date is no firm year-or-better statement. */
export const isWeak = (d) => !!(d.derived || d.approx || d.precision === "about" || d.precision === "before" || d.precision === "after");
/** The year of a parsed date nearest a tree year (alternatives from a 2-digit year), or null. */
export function pickYear(d, near) {
  const ys = d.alts || (d.year != null ? [d.year] : []);
  if (!ys.length) return null;
  if (near == null || ys.length === 1) return ys[ys.length === 1 ? 0 : 1];
  return ys.slice().sort((a, b) => Math.abs(a - near) - Math.abs(b - near))[0];
}
/** A stable signature of the date facts of a parse, for caching and for "same date from several sources". */
export const dateSig = (d) => [d.year, d.alts?.join("/"), d.month, d.day, d.precision, d.derived ? "d" : "", d.approx ? "a" : "", d.aliveYear, d.impliedBirth].map((x) => x ?? "").join("|");
/** The date part of a resolutions rowKey: `<year>/<month>/<day>` with empty parts left empty ('1899/2/16', '1937//', '//'). A year with several century
 *  alternatives (a 2-digit year) is written `a~b~c`. No precision, no separators other than `/` and `~`. */
export const dateKey = (d) => `${d?.year ?? (d?.alts ? d.alts.join("~") : "")}/${d?.month ?? ""}/${d?.day ?? ""}`;
/** True when the parse holds any year evidence. */
export const hasYearEvidence = (d) => d.year != null || !!d.alts || d.aliveYear != null || d.impliedBirth != null;

/** Evidence labels of a parsed date against a tree person. ev: { event: birth|death|other, date }. Returns labels only (date:year-equal, date:day-equal, date:near, date:derived,
 *  date:range, date:alive, date:conflict, date:weak-conflict, date:none). */
export function dateEvidence(p, ev) {
  const labels = [];
  const add = (l) => { if (!labels.includes(l)) labels.push(l); };
  const d = ev?.date;
  if (!d) return [];
  const ty = ev.event === "birth" ? p.birthYear : ev.event === "death" ? p.deathYear : null;
  const weak = isWeak(d);
  const bad = (w) => add(w ? "date:weak-conflict" : "date:conflict");
  const usable = (d.year != null || d.alts) && !(d.derived && ev.event !== "birth");
  if (usable && (ev.event === "birth" || ev.event === "death")) {
    const ys = d.alts || [d.year];
    if (ty != null) {
      const diff = Math.min(...ys.map((y) => Math.abs(y - ty)));
      const y0 = ys[0];
      if (d.precision === "before" || d.precision === "after") (d.precision === "before" ? ty <= y0 : ty >= y0) ? add("date:range") : bad(true);
      else if (d.derived) diff <= 2 ? add("date:derived") : bad(true);
      else if (diff === 0) add("date:year-equal");
      else if (diff === 1 || (weak && diff <= 2)) add("date:near");
      else bad(weak);
      if (diff === 0 && d.month && d.day) {
        const td = ev.event === "birth" ? p.birthDate : p.deathDate;
        if (td?.month && td?.day && td.month === d.month && td.day === d.day) add("date:day-equal");
      }
    } else {
      const y = ys[0];
      if (ev.event === "birth" && p.deathYear != null && y > p.deathYear + 1) bad(weak);
      if (ev.event === "death" && p.birthYear != null && y < p.birthYear) bad(weak);
    }
  }
  if (d.aliveYear != null && !(d.year != null && usable && ev.event === "birth" && d.derived)) {
    const a = d.aliveYear;
    if ((p.birthYear != null && p.birthYear > a + 1) || (p.deathYear != null && p.deathYear < a)) add("date:conflict");
    else if (p.birthYear != null || p.deathYear != null) add("date:alive");
  }
  if (d.impliedBirth != null && p.birthYear != null && !(ev.event === "birth" && d.derived)) {
    const diff = Math.abs(d.impliedBirth - p.birthYear);
    if (diff <= 2) add("date:derived"); else if (diff > 5) add("date:weak-conflict");
  }
  return labels.length ? labels : ["date:none"];
}

/** The year gap between a firm, explicit date of a birth or death row and the tree person's recorded year (the smallest over a 2-digit-year's alternatives); 0 when the date is
 *  weak, derived, a bound or of another event, or the tree holds no year. */
export function yearGap(p, ev) {
  const d = ev?.date;
  if (!d || (ev.event !== "birth" && ev.event !== "death") || isWeak(d)) return 0;
  const ys = d.alts || (d.year != null ? [d.year] : []);
  const ty = ev.event === "birth" ? p.birthYear : p.deathYear;
  return ys.length && ty != null ? Math.min(...ys.map((y) => Math.abs(y - ty))) : 0;
}
