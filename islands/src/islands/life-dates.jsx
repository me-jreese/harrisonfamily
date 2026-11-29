// Life dates on the person page (HFY-TSK-388-0D, flag lifeDatesV1; BRD 5.7, D-17..D-28; board B5). LifeDatesLine is one plain line under the
// name; LifeDatesEditor opens in place with Born and Died rows. Both are HFY app islands, not kit packages. Saves go through
// POST /api/life-dates under an Idempotency-Key and are always proposals (D-24), so after a save the sender sees "pending review" and
// everyone else keeps the old line. Signed out, the line is all there is. The page rebuilds its hero on every render, so the block is put
// back after the lifespan line on each hfy:person-rendered. How exact each date on file is comes from GET /api/life-dates (ruling P4-R29), read
// once a signed-in member's page is up: until it answers (and if it fails or sends something unreadable) only the plain line shows, with no edit
// button, so the block never invites an edit it may not be able to make.
import "./life-dates.css";
import { useEffect, useId, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { api } from "../lib/api.js";
import { CHANGED_EVENT, commitMark, flagOn, loadLifeState } from "../lib/life-state-client.js";
import { HELP_FILL_IN_HREF, lifeView } from "../lib/life-state-copy.js";
import { getMe } from "../lib/me.js";
import { newIdempotencyKey } from "../lib/editor-save.js";
import { editHref } from "../lib/editor-model.js";
import { COPY, buildBody, draftFrom, errorText, lineText, readClasses, readLife, readReply, rowsFrom, sureText, validate, withPending } from "../lib/life-dates-model.js";

const pendingKey = (id) => `hfy:lifedates:pending:${id}`;
function loadPending(id) {
  try { return JSON.parse(sessionStorage.getItem(pendingKey(id)) || "null"); } catch { return null; }
}
function savePending(id, value) {
  try { sessionStorage.setItem(pendingKey(id), JSON.stringify(value)); } catch { /* the line still shows it for this view */ }
}

export function LifeDatesLine({ shown, pending, unknown = false, deceasedUnknown = false, neutral = false, hide = false, children }) {
  return (
    <div className="hfy-ld__lines">
      {!hide && <p className="hfy-ld__line" data-ld="line">{lineText(shown, { unknown, deceasedUnknown, neutral })}</p>}
      {pending && <span className="hfy-ld__pend" data-ld="pending">{COPY.pending}</span>}
      {children}
    </div>
  );
}

function Row({ name, label, draft, setDraft, current, error, inputRef }) {
  const id = useId();
  const isDied = name === "death";
  const row = draft[name];
  const locked = Boolean(current && current.locked);
  const unknown = isDied && row.unknown;
  const errId = `${id}-err`;
  const set = (patch) => setDraft({ ...draft, [name]: { ...row, ...patch } });
  return (
    <div className="hfy-ld__row" role="group" aria-label={label}>
      <span className="hfy-ld__rowname" aria-hidden="true">{label}</span>
      {locked ? (
        <div className="hfy-ld__ro">
          <span className="hfy-ld__yr hfy-ld__yr--ro" data-ld={`${name}-ro`}>{current.year}</span>
          <span className="hfy-ld__note">{current.shared ? COPY.sharedNote : COPY.preciseNote}</span>
          <a className="hfy-ld__link" href={editHref("Person", draft.__id)}>{COPY.suggest}</a>
        </div>
      ) : (
        <>
          <div className="hfy-ld__inputs">
            <input ref={inputRef} className={`hfy-ld__yr${error ? " hfy-ld__yr--err" : ""}`} type="text" inputMode="numeric" autoComplete="off" maxLength={4} pattern="[0-9]*"
              aria-label={isDied ? COPY.yearDied : COPY.yearBorn} aria-invalid={error ? "true" : undefined} aria-describedby={error ? errId : undefined}
              disabled={unknown} value={unknown ? "" : row.year} onChange={(e) => set({ year: e.target.value.replace(/[^0-9]/g, "") })} data-ld={`${name}-year`} />
            <label className="hfy-ld__check">
              <input type="checkbox" role="switch" aria-label={isDied ? COPY.aboutDied : COPY.aboutBorn} disabled={unknown} checked={!unknown && row.about} onChange={(e) => set({ about: e.target.checked })} data-ld={`${name}-about`} />
              <span>{COPY.about}</span>
            </label>
          </div>
          {isDied && (
            <label className="hfy-ld__check">
              <input type="checkbox" checked={row.unknown} onChange={(e) => set({ unknown: e.target.checked })} data-ld="death-unknown" />
              <span>{COPY.unknown}</span>
            </label>
          )}
        </>
      )}
      {error && <p className="hfy-ld__err" id={errId} role="alert" data-ld={`${name}-error`}>{error}</p>}
    </div>
  );
}

/**
 * HFY-TSK-445 (lifeStateV1, admins only): "confirmed living" and "confirmed deceased, year unknown" for a profile with no recorded death. The two are
 * exclusive (ticking one unticks the other at once); each change saves at once through POST /api/life-state/mark {person, state} (state "none" when the
 * active one is unticked), rolls back on a failure, and tells the page through commitMark so the header line follows without a reload.
 */
export function LifeMarks({ personId, ls }) {
  const base = ls && ls.deceased && ls.deceased[personId] ? "deceased" : ls && ls.confirmed && ls.confirmed[personId] ? "living" : "none";
  const [mark, setMark] = useState(base);
  const [status, setStatus] = useState({ kind: "", text: "" });
  const busy = useRef(false);
  useEffect(() => { if (!busy.current) setMark(base); }, [base]);
  async function toggle(which) {
    if (busy.current) return;
    const prev = mark;
    const next = prev === which ? "none" : which;
    busy.current = true;
    setMark(next);
    setStatus({ kind: "busy", text: COPY.markSaving });
    try {
      const res = await api.post("/life-state/mark", { person: personId, state: next });
      await commitMark(personId, next, res && res.at);
      setStatus({ kind: "ok", text: COPY.markSaved });
    } catch (err) {
      setMark(prev);
      setStatus({ kind: "err", text: err && err.status === 409 ? COPY.markChanged : COPY.markFailed });
    } finally { busy.current = false; }
  }
  return (
    <fieldset className="hfy-ld__marks" data-ld="marks" aria-describedby="hfy-ld-marks-status">
      <legend className="hfy-ld__rowname">{COPY.marksLabel}</legend>
      <label className="hfy-ld__check">
        <input type="checkbox" checked={mark === "living"} onChange={() => toggle("living")} data-ld="mark-living" />
        <span>{COPY.markLiving}</span>
      </label>
      <label className="hfy-ld__check">
        <input type="checkbox" checked={mark === "deceased"} onChange={() => toggle("deceased")} data-ld="mark-deceased" />
        <span>{COPY.markDeceased}</span>
      </label>
      <p id="hfy-ld-marks-status" className={`hfy-ld__note${status.kind === "err" ? " hfy-ld__err" : ""}`} role="status" aria-live="polite" data-ld="mark-status">{status.text}</p>
    </fieldset>
  );
}

export function LifeDatesEditor({ personId, handle, current, onClose, onSaved, marks = null }) {
  const [draft, setDraft] = useState(() => ({ ...draftFrom(current), __id: personId }));
  const [errors, setErrors] = useState({});
  const [sure, setSure] = useState(null); // years, when the "are you sure?" step is showing
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const first = useRef(null);
  const attempt = useRef({ json: "", key: "" });
  useEffect(() => { first.current?.focus(); }, []);

  async function send(confirm) {
    const clean = { birth: draft.birth, death: draft.death };
    const v = validate(clean, current);
    setErrors(v.errors);
    setMessage("");
    if (Object.keys(v.errors).length) return;
    if (v.needsSure && !confirm) { setSure(v.years); return; }
    setBusy(true);
    try {
      const body = buildBody(handle, clean, current, { confirm });
      if (!body) { setMessage(COPY.noChange); setBusy(false); return; }
      const json = JSON.stringify(body);
      if (attempt.current.json !== json) attempt.current = { json, key: newIdempotencyKey() };
      const res = await api.post("/life-dates", body, { headers: { "Idempotency-Key": attempt.current.key } });
      const reply = readReply(res, body);
      if (reply.confirm) { setSure(reply.years || v.years || MAX_FALLBACK); setBusy(false); return; }
      onSaved(reply);
    } catch (err) {
      setMessage(errorText(err));
      setBusy(false);
    }
  }

  return (
    <form className="hfy-ld__editor" aria-label={COPY.label} noValidate onSubmit={(e) => { e.preventDefault(); send(sure !== null); }}>
      <Row name="birth" label={COPY.born} draft={draft} setDraft={setDraft} current={current.birth} error={errors.birth} inputRef={first} />
      <Row name="death" label={COPY.died} draft={draft} setDraft={setDraft} current={current.death} error={errors.death} />
      {marks}
      {sure !== null && (
        <div className="hfy-ld__sure" role="group" aria-label="are you sure?">
          <p className="hfy-ld__err" role="alert" data-ld="sure">{sureText(sure)}</p>
          <button type="button" className="hfy-ld__btn hfy-ld__btn--primary" disabled={busy} onClick={() => send(true)} data-ld="sure-yes">{COPY.sureYes}</button>
          <button type="button" className="hfy-ld__btn" disabled={busy} onClick={() => setSure(null)} data-ld="sure-no">{COPY.sureNo}</button>
        </div>
      )}
      {message && <p className="hfy-ld__err" role="alert" data-ld="message">{message}</p>}
      {sure === null && (
        <div className="hfy-ld__actions">
          <button type="submit" className="hfy-ld__btn hfy-ld__btn--primary" disabled={busy} data-ld="save">{busy ? COPY.saving : COPY.save}</button>
          <button type="button" className="hfy-ld__btn" disabled={busy} onClick={onClose} data-ld="cancel">{COPY.cancel}</button>
        </div>
      )}
    </form>
  );
}
const MAX_FALLBACK = 121;

/** The person's handle, then the precision classes of the dates on file. Throws when either cannot be read. */
async function loadLife(personId) {
  const rec = await api.get(`/records/Person/by-id/${encodeURIComponent(personId)}`);
  const handle = rec && typeof rec.handle === "string" ? rec.handle : null;
  if (!handle) throw new Error("no handle");
  const classes = readClasses(await api.get(`/life-dates?target=${encodeURIComponent(`Person:${handle}`)}`));
  if (!classes) throw new Error("unreadable classes");
  return { handle, classes };
}

export function LifeDates({ personId, person }) {
  const [me, setMe] = useState(null);
  const [life, setLife] = useState({ status: "idle" }); // idle | loading | ready | failed
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(() => loadPending(personId));
  const [notes, setNotes] = useState([]);
  const btn = useRef(null);
  const back = useRef(false);
  useEffect(() => { if (!open && back.current) { back.current = false; btn.current?.focus(); } }, [open]);
  useEffect(() => { let live = true; getMe().then((m) => { if (live) setMe(m); }); return () => { live = false; }; }, []);
  const member = Boolean(me && me.id);
  useEffect(() => {
    if (!member) return undefined;
    let live = true;
    setLife({ status: "loading" });
    loadLife(personId).then((l) => { if (live) setLife({ status: "ready", ...l }); }, () => { if (live) setLife({ status: "failed" }); });
    return () => { live = false; };
  }, [member, personId]);
  const [ls, setLs] = useState(null); // lifeStateV1: the evidence, or {enabled: false} (no request) with the flag off
  useEffect(() => { let live = true; loadLifeState().then((v) => { if (live) setLs(v); }); return () => { live = false; }; }, []);
  useEffect(() => { // an admin's tick box (here or elsewhere) changed the marks
    const on = (e) => { if (e.detail && e.detail.ls) setLs(e.detail.ls); };
    document.addEventListener(CHANGED_EVENT, on);
    return () => document.removeEventListener(CHANGED_EVENT, on);
  }, []);
  const [helpOn, setHelpOn] = useState(false); // lifeDatesV1: the "help fill in" link (the island itself only runs with it on, the flag read keeps the rule explicit)
  useEffect(() => { let live = true; flagOn("lifeDatesV1").then((v) => { if (live) setHelpOn(v); }); return () => { live = false; }; }, []);
  const lp = person && person.lifespan;
  const view = lifeView(ls, { id: personId, living: person && person.isLiving === true, birthYear: lp && lp.birth && lp.birth.year, deathYear: null });
  const ready = life.status === "ready";
  const current = ready ? rowsFrom(life.classes) : readLife(person);
  const shown = withPending(current, pending);
  // HFY-TSK-445: with lifeStateV1 on, a person with no death shown never reads a death word. Until the state is read, that line is not drawn at all.
  const noDeath = !shown.death;
  const unknown = Boolean(view) && view.state === "unknown";
  const deceasedUnknown = Boolean(view) && view.state === "deceased" && view.yearUnknown === true && noDeath;
  const neutral = Boolean(view) && view.state === "living" && noDeath;
  const hide = ls === null && person && person.isLiving === true && noDeath;
  const admin = Boolean(me && me.admin === true);
  const showMarks = admin && ready && ls && ls.enabled === true && person && person.isLiving === true && !current.death;
  const empty = !current.birth && !current.death;
  function close() { back.current = true; setOpen(false); }
  function saved(reply) {
    setNotes(reply.notes);
    if (Object.keys(reply.saved).length) {
      const next = { ...(pending || {}), ...reply.saved };
      setPending(next);
      savePending(personId, next);
      setNotes([COPY.pendingNote, ...reply.notes]);
    }
    close();
  }
  return (
    <section className="hfy-ld" aria-label={COPY.label} data-ld="block">
      <LifeDatesLine shown={shown} pending={Boolean(pending)} unknown={unknown && !(shown.death && shown.death.year)} deceasedUnknown={deceasedUnknown} neutral={neutral} hide={hide}>
        {neutral && helpOn && member && <a className="hfy-ld__link" href={HELP_FILL_IN_HREF} data-ld="help">{COPY.helpFillIn}</a>}
        {ready && !open && <button ref={btn} type="button" className="hfy-ld__btn" onClick={() => { setNotes([]); setOpen(true); }} data-ld="open">{empty && !pending ? COPY.add : COPY.edit}</button>}
      </LifeDatesLine>
      {ready && open && <LifeDatesEditor personId={personId} handle={life.handle} current={current} onClose={close} onSaved={saved} marks={showMarks ? <LifeMarks personId={personId} ls={ls} /> : null} />}
      {notes.length > 0 && <div className="hfy-ld__notes" role="status" data-ld="notes">{notes.map((n) => <p key={n} className="hfy-ld__note">{n}</p>)}</div>}
    </section>
  );
}

let mounted = null; // { host, root, personId }

function fill(personId, person) {
  if (!personId || !person) return;
  const hero = document.getElementById("person-hero");
  if (!hero) return;
  let host = hero.querySelector('[data-slot="life-dates"]');
  if (!host) {
    host = document.createElement("div");
    host.setAttribute("data-slot", "life-dates");
    const anchor = hero.querySelector(".person-lifespan") || hero.querySelector("h1");
    if (anchor) anchor.insertAdjacentElement("afterend", host);
    else hero.appendChild(host);
  }
  if (!mounted || mounted.host !== host || !host.isConnected) {
    if (mounted) { try { mounted.root.unmount(); } catch { /* the old hero is gone */ } }
    mounted = { host, root: createRoot(host), personId };
  }
  mounted.root.render(<LifeDates personId={personId} person={person} />);
}

document.addEventListener("hfy:person-rendered", (e) => e.detail && fill(e.detail.personId, e.detail.person));
// The loader can run after the first render: read the person once for that case. Nothing shows if it cannot be read.
(function initial() {
  const id = new URLSearchParams(location.search).get("id");
  if (!id) return;
  setTimeout(() => {
    if (mounted) return;
    fetch(`/person/${encodeURIComponent(id)}.json`, { credentials: "same-origin" }).then((r) => (r.ok ? r.json() : null)).then((p) => { if (p && !mounted) fill(id, p); }, () => {});
  }, 0);
})();
