// /me/bulk-edit/, /me/bulk-edit/deceased/ and /me/bulk-edit/living/: the admin "bulk edit" pages (HFY-TSK-446; flag lifeStateV1; io 2026-11-28). One island,
// the view read from the path: the chooser (two big options), or a paste box for person ids with a count, then an in-page confirm step, then ONE
// POST /api/life-state/bulk {state, ids} and the result in plain words. feature-flags.js loads this bundle only with lifeStateV1 on, so with the flag
// off nothing here is requested and each static page keeps its "not available yet" line. A non-admin sees one line and no form; the server re-checks.
import "./bulk-edit.css";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { api } from "../lib/api.js";
import { getMe } from "../lib/me.js";
import { memberSub, useEdgeSession } from "../lib/edge-session.js";
import { mountIsland } from "../lib/mount.jsx";
import { BASE, CHOICES, COPY, bulkBody, choiceFor, confirmQuestion, errorText, listProblem, liveLine, parseIds, resultLines, viewForPath } from "../lib/bulk-edit-model.js";

const signInHref = () => `/auth/login?returnTo=${encodeURIComponent(window.location.pathname)}`;

function Chooser() {
  return (
    <div className="hfy-bulk">
      <p className="hfy-bulk__lead">{COPY.chooserLead}</p>
      <ul className="hfy-bulk__choices">
        {CHOICES.map((c) => (
          <li key={c.state}>
            <a className="hfy-bulk__choice" href={c.href} data-bulk-choice={c.state}>
              <span className="hfy-bulk__choice-label">{c.label}</span>
              <span className="hfy-bulk__choice-line">{c.does}</span>
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Flow({ state }) {
  const id = useId();
  const choice = choiceFor(state);
  const [text, setText] = useState("");
  const [phase, setPhase] = useState("edit"); // edit | confirm | busy | done
  const [problem, setProblem] = useState("");
  const [result, setResult] = useState(null);
  const confirmRef = useRef(null);
  const doneRef = useRef(null);
  const parsed = useMemo(() => parseIds(text), [text]);

  useEffect(() => { if (phase === "confirm") confirmRef.current?.focus(); if (phase === "done") doneRef.current?.focus(); }, [phase]);

  function submit(e) {
    e.preventDefault();
    const p = listProblem(parsed);
    if (p) { setProblem(p); return; }
    setProblem("");
    setPhase("confirm");
  }

  async function send() {
    setPhase("busy");
    setProblem("");
    try {
      const res = await api.post("/life-state/bulk", bulkBody(state, parsed.ids));
      setResult(res);
      setPhase("done");
    } catch (err) {
      setProblem(errorText(err)); // the list stays in the box
      setPhase("edit");
    }
  }

  function again() { setText(""); setResult(null); setProblem(""); setPhase("edit"); }

  const back = <a className="hfy-bulk__back" href={BASE}>{COPY.back}</a>;
  if (phase === "done") {
    return (
      <div className="hfy-bulk">
        <h2 className="hfy-bulk__h" tabIndex={-1} ref={doneRef} data-bulk="result-title">done</h2>
        <div role="status" data-bulk="result"><ul className="hfy-bulk__result">
          {resultLines(state, result).map((l) => (
            <li key={l.key} data-bulk-result={l.key}>
              {l.text}
              {l.ids && <span className="hfy-bulk__ids"> {l.ids.join(", ")}</span>}
            </li>
          ))}
        </ul></div>
        <div className="hfy-bulk__actions">
          <button type="button" className="hfy-bulk__btn hfy-bulk__btn--primary" onClick={again} data-bulk="more">{COPY.markMore}</button>
          {back}
        </div>
      </div>
    );
  }

  const confirming = phase === "confirm" || phase === "busy";
  return (
    <div className="hfy-bulk">
      <p className="hfy-bulk__lead" data-bulk="does">{choice.does}</p>
      <form className="hfy-bulk__form" noValidate onSubmit={submit}>
        <label className="hfy-bulk__label" htmlFor={`${id}-ids`}>{COPY.label}</label>
        <p className="hfy-bulk__hint" id={`${id}-hint`}>{COPY.hint}</p>
        <textarea
          id={`${id}-ids`} className="hfy-bulk__box" rows={8} value={text} readOnly={confirming} spellCheck={false} autoCapitalize="characters" autoComplete="off"
          aria-describedby={`${id}-hint ${id}-count`} aria-invalid={problem ? "true" : undefined} onChange={(e) => { setText(e.target.value); if (problem) setProblem(""); }}
          data-bulk="ids"
        />
        <p className="hfy-bulk__count" id={`${id}-count`} role="status" data-bulk="count">{liveLine(parsed)}</p>
        {problem && <p className="hfy-bulk__problem" role="alert" data-bulk="problem">{problem}</p>}
        {!confirming && <button type="submit" className="hfy-bulk__btn hfy-bulk__btn--primary" data-bulk="submit">{COPY.submit}</button>}
      </form>
      {confirming && (
        <div className="hfy-bulk__confirm" role="group" aria-labelledby={`${id}-q`} data-bulk="confirm">
          <p className="hfy-bulk__q" id={`${id}-q`} tabIndex={-1} ref={confirmRef}>{confirmQuestion(state, parsed.count)}</p>
          <div className="hfy-bulk__actions">
            <button type="button" className="hfy-bulk__btn hfy-bulk__btn--primary" disabled={phase === "busy"} onClick={send} data-bulk="confirm-yes">{phase === "busy" ? COPY.working : COPY.confirm}</button>
            <button type="button" className="hfy-bulk__btn" disabled={phase === "busy"} onClick={() => setPhase("edit")} data-bulk="confirm-no">{COPY.cancel}</button>
          </div>
        </div>
      )}
      {!confirming && back}
    </div>
  );
}

function Page() {
  const session = useEdgeSession();
  const sub = memberSub(session);
  const [me, setMe] = useState(undefined);
  useEffect(() => {
    if (!sub) return undefined;
    let live = true;
    getMe().then((m) => { if (live) setMe(m); });
    return () => { live = false; };
  }, [sub]);
  const view = viewForPath(window.location.pathname);
  if (session === undefined || (sub && me === undefined)) return <p className="hfy-bulk__note" role="status">{COPY.loading}</p>;
  if (!sub) return <p className="hfy-bulk__note" data-bulk="signin">{COPY.signIn} <a href={signInHref()}>{COPY.signInLink}</a></p>;
  if (me.admin !== true) return <p className="hfy-bulk__note" data-bulk="not-admin">{COPY.notAdmin}</p>;
  if (view === "chooser") return <Chooser />;
  if (view === "deceased" || view === "living") return <Flow state={view} />;
  return null;
}

const off = document.querySelector("[data-bulk-off]");
if (off) off.remove();
mountIsland("bulk-edit", Page);
