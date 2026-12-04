"use client";

import { useEffect, useState } from "react";
import { BookOpen, Plus, Save, X } from "lucide-react";
import { api } from "@/lib/supabase";
import { performanceHandbookSchema, type PerformanceHandbook, type PerformanceHandbookContent } from "@/lib/performance-handbook";

function usePublishedHandbook() {
  const [handbook, setHandbook] = useState<PerformanceHandbook | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    let pending = false;
    const refresh = async () => {
      if (pending || !navigator.onLine) return;
      pending = true;
      try {
        const { handbook } = await api<{ handbook: PerformanceHandbook }>("performance-handbook");
        if (active) {
          setHandbook(previous => !previous || handbook.revision >= previous.revision ? handbook : previous);
          setError("");
        }
      } catch (err) {
        if (active) setError((err as Error).message);
      } finally { pending = false; }
    };
    void refresh();
    const timer = window.setInterval(refresh, 5000);
    window.addEventListener("online", refresh);
    return () => { active = false; window.clearInterval(timer); window.removeEventListener("online", refresh); };
  }, []);
  return { handbook, setHandbook, error };
}

export function PerformanceHandbookPanel() {
  const { handbook, error } = usePublishedHandbook();
  return <aside className="panel performance-handbook-panel" aria-label="Performance Handbook">
    <div className="panel-heading"><h3><BookOpen size={17} /> Performance Handbook</h3></div>
    {error && <p className="handbook-status" role="status">{error}{handbook ? " · Showing last saved version" : ""}</p>}
    {handbook ? <div className="performance-handbook-content">
      <div className="performance-handbook-guidance">
        <h4>Scoring Scale</h4><p>{handbook.content.scale}</p>
        <h4>General Judging Notes</h4><p>{handbook.content.guidance}</p>
      </div>
      {handbook.content.criteria.map((criterion, index) => <details key={criterion.name} className="performance-handbook-criterion">
        <summary><span className="category-index">0{index + 1}</span> {criterion.name}</summary>
        <div className="performance-handbook-criterion-body">
          <p>{criterion.definition}</p>
          {criterion.notes.length > 0 && <ul>{criterion.notes.map((note, i) => <li key={i}>{note}</li>)}</ul>}
          {criterion.examples.length > 0 && <div className="performance-handbook-examples">
            <h5>Examples</h5>
            {criterion.examples.map((example, i) => <div key={i}><span>{example.description}</span><b>{example.points}</b></div>)}
          </div>}
        </div>
      </details>)}
      <small className="handbook-status muted">Published revision {handbook.revision}</small>
    </div> : !error && <p className="handbook-status" role="status">Loading handbook…</p>}
  </aside>;
}

export function PerformanceHandbookEditor() {
  const { handbook, setHandbook, error } = usePublishedHandbook();
  const [draft, setDraft] = useState<PerformanceHandbookContent | null>(null);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const dirty = !!draft && !!handbook && JSON.stringify(draft) !== JSON.stringify(handbook.content);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  const start = () => {
    if (!handbook) return;
    setDraft(handbook.content); setRevision(handbook.revision); setMessage(""); setFailed(false);
  };
  const changeCriterion = (index: number, change: Partial<PerformanceHandbookContent["criteria"][number]>) =>
    setDraft(previous => previous && { ...previous, criteria: previous.criteria.map((row, i) => i === index ? { ...row, ...change } : row) });
  const publish = async () => {
    if (!draft || busy) return;
    const parsed = performanceHandbookSchema.safeParse(draft);
    if (!parsed.success) { setFailed(true); setMessage("Complete all guidance, note, and example fields before publishing."); return; }
    setBusy(true); setMessage("Publishing…"); setFailed(false);
    try {
      const { handbook: saved } = await api<{ handbook: PerformanceHandbook }>("performance-handbook", { content: parsed.data, expectedRevision: revision });
      setHandbook(saved); setDraft(null); setMessage(`Published revision ${saved.revision} · synced`);
    } catch (err) { setFailed(true); setMessage((err as Error).message); }
    finally { setBusy(false); }
  };
  return <section className="panel performance-handbook-editor">
    <div className="panel-heading"><h3><BookOpen size={17} /> Performance Handbook</h3><span className="pill">{handbook ? `Revision ${handbook.revision}` : "Loading"}</span></div>
    <div className="performance-handbook-editor-body">
      {!draft ? <button type="button" onClick={start} disabled={!handbook}>Edit Performance Handbook</button> : <>
        <label>Scoring Scale<textarea rows={2} disabled={busy} value={draft.scale} onChange={e => setDraft({ ...draft, scale: e.target.value })} /></label>
        <label>General Judging Notes<textarea rows={3} disabled={busy} value={draft.guidance} onChange={e => setDraft({ ...draft, guidance: e.target.value })} /></label>
        {draft.criteria.map((criterion, index) => <details key={criterion.name} className="performance-handbook-criterion">
          <summary>{criterion.name}</summary>
          <div className="performance-handbook-criterion-body">
            <label>Definition<textarea rows={2} disabled={busy} value={criterion.definition} onChange={e => changeCriterion(index, { definition: e.target.value })} /></label>
            <h4>Notes</h4>
            {criterion.notes.map((note, i) => <div key={i} className="handbook-edit-note">
              <textarea aria-label={`${criterion.name} note ${i + 1}`} rows={2} disabled={busy} value={note} onChange={e => changeCriterion(index, { notes: criterion.notes.map((value, j) => j === i ? e.target.value : value) })} />
              <button type="button" disabled={busy} aria-label={`Remove note ${i + 1}`} onClick={() => changeCriterion(index, { notes: criterion.notes.filter((_, j) => j !== i) })}><X size={15} /></button>
            </div>)}
            <button type="button" disabled={busy || criterion.notes.length >= 30} onClick={() => changeCriterion(index, { notes: [...criterion.notes, ""] })}><Plus size={14} /> Add Note</button>
            <h4>Examples</h4>
            {criterion.examples.map((example, i) => <div className="handbook-edit-example" key={i}>
              <textarea rows={2} aria-label={`${criterion.name} example ${i + 1}`} value={example.description} disabled={busy} onChange={e => changeCriterion(index, { examples: criterion.examples.map((value, j) => j === i ? { ...value, description: e.target.value } : value) })} />
              <input aria-label={`Example ${i + 1} points`} value={example.points} disabled={busy} onChange={e => changeCriterion(index, { examples: criterion.examples.map((value, j) => j === i ? { ...value, points: e.target.value } : value) })} />
              <button type="button" disabled={busy} aria-label={`Remove example ${i + 1}`} onClick={() => changeCriterion(index, { examples: criterion.examples.filter((_, j) => j !== i) })}><X size={15} /></button>
            </div>)}
            <button type="button" disabled={busy || criterion.examples.length >= 40} onClick={() => changeCriterion(index, { examples: [...criterion.examples, { description: "", points: "" }] })}><Plus size={14} /> Add Example</button>
          </div>
        </details>)}
        {handbook && handbook.revision !== revision && <p className="error">A newer revision is published. Cancel and reopen the editor to load it.</p>}
        <div className="row-actions">
          <button type="button" disabled={busy} onClick={() => { if (!dirty || window.confirm("Discard unpublished handbook changes?")) { setDraft(null); setMessage(""); setFailed(false); } }}>Cancel</button>
          <button type="button" className="primary" disabled={busy || !dirty || handbook?.revision !== revision} onClick={() => void publish()}><Save size={15} /> Publish Handbook</button>
        </div>
      </>}
      <p className={failed || error ? "error" : "muted"} role="status">{message || error || (dirty ? "Unpublished changes" : handbook ? "Saved · synced" : "Loading…")}</p>
    </div>
  </section>;
}
