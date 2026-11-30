"use client";
import { useEffect, useRef, useState } from "react";
import type { JudgeNote } from "@/lib/model";
import { api, demo } from "@/lib/supabase";

type Draft = { text: string; revision: number; dirty: boolean; queued: boolean };
const empty: Draft = { text: "", revision: 0, dirty: false, queued: false };
export default function JudgeNotesPanel({ userId, competitorId, practice, modeRevision }: {
  userId: string; competitorId: string; practice: boolean; modeRevision?: string;
}) {
  const key = `hidc-judge-note:${userId}:${competitorId}:${practice ? "practice" : "competition"}`;
  const [draft, setDraft] = useState<Draft>(empty);
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("Loading notes…");
  const [conflict, setConflict] = useState(false);
  const attemptedResume = useRef(false);
  const persist = (next: Draft) => {
    setDraft(next);
    try { localStorage.setItem(key, JSON.stringify(next)); }
    catch { setMessage("Local storage is unavailable. Keep this page open until the note syncs."); }
  };
  useEffect(() => {
    let active = true;
    let cached = empty;
    try { cached = JSON.parse(localStorage.getItem(key) ?? "null") ?? empty; } catch {}
    setDraft(cached);
    if (demo || !navigator.onLine) {
      setReady(true);
      setMessage(cached.dirty ? "Unsynced draft saved locally" : "Offline · saved note on this device");
      return;
    }
    void api<{ notes: JudgeNote[] }>(`judge-notes?practice=${practice}`).then(({ notes }) => {
      if (!active) return;
      const saved = notes.find(n => n.competitor_id === competitorId && n.user_id === userId);
      if (!cached.dirty) persist({ text: saved?.note ?? "", revision: saved?.revision ?? 0, dirty: false, queued: false });
      setMessage(cached.dirty ? "Unsynced draft saved locally" : "Notes synced");
      setReady(true);
    }).catch(error => {
      if (active) { setReady(true); setMessage(error.message + " · local draft retained"); }
    });
    return () => { active = false; };
  }, [key]);
  async function save() {
    if (!ready || !draft.dirty || saving) return;
    if (demo) { persist({ ...draft, dirty: false, queued: false }); setMessage("Saved locally · demo"); return; }
    if (!navigator.onLine || !modeRevision) {
      persist({ ...draft, queued: true });
      setMessage("Saved locally · waiting for connection");
      return;
    }
    setSaving(true);
    setConflict(false);
    persist({ ...draft, queued: true });
    setMessage("Syncing notes…");
    try {
      const { note } = await api<{ note: JudgeNote }>("judge-notes", {
        competitor_id: competitorId, practice, mode_revision: modeRevision,
        note: draft.text, expected_revision: draft.revision,
      });
      persist({ text: note.note, revision: note.revision, dirty: false, queued: false });
      setMessage("Notes synced");
    } catch (error) {
      setConflict((error as Error).message.includes("another session"));
      setMessage(`Notes not synced · ${(error as Error).message}. Your draft is retained.`);
    } finally { setSaving(false); }
  }
  useEffect(() => {
    if (ready && draft.queued && draft.dirty && modeRevision && navigator.onLine && !attemptedResume.current) {
      attemptedResume.current = true;
      void save();
    }
    const retry = () => { if (draft.queued && draft.dirty && modeRevision) void save(); };
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  });
  return <aside className="panel judge-notes-panel">
    <div className="panel-heading"><h3>{practice ? "Practice Notes" : "Judge Notes"}</h3></div>
    <div className="judge-notes-body">
      <label htmlFor="judge-notes-text">Private notes for this competitor</label>
      <textarea id="judge-notes-text" rows={9} maxLength={8000} disabled={!ready || saving} value={draft.text} onChange={event => {
        persist({ ...draft, text: event.target.value, dirty: true, queued: false });
        setMessage("Unsaved changes · draft stored on this device");
      }} />
      <button type="button" disabled={!ready || saving || !draft.dirty} onClick={() => void save()}>{saving ? "Saving…" : "Save Notes"}</button>
      {conflict && <button type="button" disabled={saving} onClick={async () => {
        // Preserve the unsynced text, but let the judge review the server copy
        // and explicitly save against the new revision.
        try {
          const { notes } = await api<{ notes: JudgeNote[] }>(`judge-notes?practice=${practice}`);
          const latest = notes.find(n => n.competitor_id === competitorId && n.user_id === userId);
          if (!window.confirm(`Saved note from the other session:\n\n${latest?.note ?? "(empty)"}\n\nKeep your current draft and allow it to replace this saved note when you press Save Notes?`)) return;
          persist({ ...draft, revision: latest?.revision ?? 0, queued: false });
          setConflict(false);
          setMessage("Reviewed latest saved note · press Save Notes to replace it");
        } catch (error) { setMessage((error as Error).message); }
      }}>Review conflicting note</button>}
      <small role="status" aria-live="polite">{message}</small>
    </div>
  </aside>;
}

export function ReadOnlyJudgeNotes({ practice, note, message }: {
  practice: boolean; note?: string; message: string;
}) {
  return <aside className="panel judge-notes-panel">
    <div className="panel-heading"><h3>{practice ? "Practice Notes" : "Judge Notes"}</h3></div>
    <div className="judge-notes-body">
      {note ? <p className="judge-note-text">{note}</p> : <p className="muted">{message}</p>}
    </div>
  </aside>;
}
