// Column layout of the reunion form export ("Form Responses 1", 111 columns A..DG), learned ONLY from the header row.
// Each field lists its 0-based column indices in priority order; the value is the first non-empty cell. Headers repeat and some are empty,
// so columns are mapped by index. Header text recorded here so the layout can be re-checked against a new export (header row only):
//   0 Timestamp | 1 Email Address | 2 given name(s) as on birth certificate | 3 maiden surname | 4 family nickname | 5 city and state born | 6 year born
//   7 city and state live now | 8 year moved to current region | 9 university | 10 university graduation year | 11 other degrees | 12 institution(s) | 13 year(s)
//   14 ever married | 15 year married | 16 city and state married | 17 children from this marriage | 18 year married | 19 Marriage 1: year | 20 Marriage 1: city and state
//   21 city and state married | 22 children from these marriages | 23 children from this marriage | 24,25 image or video of ceremony | 26 year marriage ended
//   27 had any children | 28 Marriage 2: year | 29 Marriage 2: city and state | 30 Marriage 3: year | 31 Marriage 3: city and state
//   32,33 first and maiden last name of spouse | 34 Marriage 1: spouse | 35 Marriage 2: spouse | 36 Marriage 3: spouse | 37-39 Marriage 1-3: image or video
//   40 all children biological | 41 Child 1 given | 42 Child 2 | 43 Child 3 | 44 Child 4 | 45 name of the other parent | 46,47 Child 1 year of birth
//   48 Child 2 given | 49 Child 2 year | 50 Child 3 given | 51 Child 3 year | 52 Child 4 given | 53 Child 4 year | 54 Child 5 given | 55 Child 5 year | 56 Child 6 given | 57 Child 6 year
//   58 Child 1 given | 59 Child 1 year | 60 Child 1 surname | 61 Child 1 other parent | 62 gender
//   63 Child 2 other parent | 64 Child 2 given | 65 Child 2 surname | 66 Child 2 year | 67 Child 3 other parent | 68 Child 3 given | 69 Child 3 surname | 70 Child 3 year
//   71 Child 4 other parent | 72 Child 4 given | 73 Child 4 surname | 74 Child 4 year | 75 Child 5 other parent | 76 Child 5 given | 77 Child 5 surname | 78 Child 5 year
//   79 Child 6 other parent | 80 Child 6 given | 81 Child 6 surname | 82 Child 6 year | 83 adopted by one or both parents | 84 full name of father | 85 (empty header)
//   86 year father born | 87 full maiden name of mother | 88 year mother born | 89 Event 1 | 90 Event 1 date | 91 Event 1 location | 92 Event 2 | 93 Event 2 date | 94 Event 2 location
//   95 Event 2 date | 96 Event 3 location | 97 Event 3 | 98 Event 2 date | 99 Event 3 date | 100 Personal Notes | 101 (empty header) | 102 Event 2 date | 103 Event 1 location
//   104..110 trailing columns with empty headers (ignored).
// Unmapped columns are ignored.

export const FIELDS = {
  timestamp: [0], email: [1], given: [2], maiden: [3], nickname: [4], birthPlace: [5], birthYear: [6], residence: [7], movedYear: [8],
  university: [9], universityYear: [10], gender: [62], adopted: [83],
  everMarried: [14], marriageEndYear: [26], anyChildren: [27], allBiological: [40], otherParent: [45],
  marriage1Year: [19, 15, 18], marriage1Place: [20, 16, 21], marriage1Spouse: [34, 32, 33],
  marriage2Year: [28], marriage2Place: [29], marriage2Spouse: [35],
  marriage3Year: [30], marriage3Place: [31], marriage3Spouse: [36],
  child1Given: [58, 41], child1Surname: [60], child1Year: [59, 46, 47], child1OtherParent: [61],
  child2Given: [64, 48, 42], child2Surname: [65], child2Year: [66, 49], child2OtherParent: [63],
  child3Given: [68, 50, 43], child3Surname: [69], child3Year: [70, 51], child3OtherParent: [67],
  child4Given: [72, 52, 44], child4Surname: [73], child4Year: [74, 53], child4OtherParent: [71],
  child5Given: [76, 54], child5Surname: [77], child5Year: [78, 55], child5OtherParent: [75],
  child6Given: [80, 56], child6Surname: [81], child6Year: [82, 57], child6OtherParent: [79],
  fatherName: [84], fatherYear: [86], motherMaiden: [87], motherYear: [88],
  event1: [89], event1Date: [90], event1Place: [91, 103],
  event2: [92], event2Date: [93, 95, 98, 102], event2Place: [94],
  event3: [97], event3Date: [99], event3Place: [96],
  notes: [100],
};
export const FIELD_NAMES = Object.keys(FIELDS);

const MIN_COLUMNS = 104;

/** Guards against a shifted export by checking a few header anchors. The header is survey questions, not personal data. Returns true or false. */
export function headerLooksRight(header) {
  if (!Array.isArray(header) || header.length < MIN_COLUMNS) return false;
  const h = (i) => String(header[i] ?? "").toLowerCase();
  return h(0).startsWith("timestamp") && h(1).includes("email") && h(6).includes("year") && h(62).includes("gender") && h(89).startsWith("event 1") && h(100).includes("note");
}

/** The mapped row as { field: trimmed string }. Fields with no value are "". */
export function mapRow(cells) {
  const out = {};
  for (const [f, idxs] of Object.entries(FIELDS)) {
    let v = "";
    for (const i of idxs) { const c = String(cells[i] ?? "").trim(); if (c) { v = c; break; } }
    out[f] = v;
  }
  return out;
}

export const CHILD_SLOTS = [1, 2, 3, 4, 5, 6];
export const MARRIAGE_SLOTS = [1, 2, 3];
