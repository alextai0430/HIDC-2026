"use client";
import { useCallback, useEffect, useRef, useState } from "react";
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
  const savingRef = useRef(false);
  const retryBlockedRef = useRef(false);
  const draftRef = useRef(draft);
  useEffect(() => { draftRef.current = draft; }, [draft]);
  const persist = useCallback((next: Draft) => {
    draftRef.current = next;
    setDraft(next);
    try { localStorage.setItem(key, JSON.stringify(next)); }
    catch { setMessage("Local storage is unavailable. Keep this page open until the note syncs."); }
  }, [key]);

  useEffect(() => {
    let active = true;
    let cached = empty;
    try { cached = JSON.parse(localStorage.getItem(key) ?? "null") ?? empty; } catch {}
    draftRef.current = cached;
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
      setMessage(cached.dirty ? "Unsynced draft saved locally · syncing automatically" : "Notes synced");
      setReady(true);
    }).catch(error => {
      if (active) { setReady(true); setMessage(error.message + " · local draft retained"); }
    });
    return () => { active = false; };
  }, [key, practice, competitorId, userId, persist]);

  const save = useCallback(async () => {
    const current = draftRef.current;
    if (!ready || !current.dirty || savingRef.current) return;
    if (demo) {
      persist({ ...current, dirty: false, queued: false });
      setMessage("Saved locally · demo");
      return;
    }
    if (!navigator.onLine || !modeRevision) {
      persist({ ...current, queued: true });
      setMessage("Saved locally · waiting for connection");
      return;
    }
    const submittedText = current.text;
    savingRef.current = true;
    setSaving(true);
    setConflict(false);
    persist({ ...current, queued: true });
    setMessage("Syncing notes…");
    try {
      const { note } = await api<{ note: JudgeNote }>("judge-notes", {
        competitor_id: competitorId, practice, mode_revision: modeRevision,
        note: submittedText, expected_revision: current.revision,
      });
      const latest = draftRef.current;
      const changedWhileSaving = latest.text !== submittedText;
      persist({ text: changedWhileSaving ? latest.text : note.note, revision: note.revision, dirty: changedWhileSaving, queued: changedWhileSaving });
      setMessage(changedWhileSaving ? "Newer changes · syncing…" : "Notes synced");
    } catch (error) {
      retryBlockedRef.current = true;
      setConflict((error as Error).message.includes("another session"));
      setMessage(`Notes not synced · ${(error as Error).message}. Your draft is retained.`);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [ready, modeRevision, competitorId, practice, persist]);

  // Save a moment after typing stops; drafts are always written locally first.
  useEffect(() => {
    if (!ready || !draft.dirty || saving || retryBlockedRef.current) return;
    const timer = window.setTimeout(() => void save(), draft.queued ? 100 : 700);
    return () => window.clearTimeout(timer);
  }, [ready, draft.text, draft.revision, draft.dirty, draft.queued, saving, save]);

  // Resume an offline draft as soon as the browser reconnects.
  useEffect(() => {
    const retry = () => {
      const current = draftRef.current;
      if (current.queued && current.dirty) {
        retryBlockedRef.current = false;
        void save();
      }
    };
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [save]);

  return <aside className="panel judge-notes-panel">
    <div className="panel-heading"><h3>{practice ? "Practice Notes" : "Judge Notes"}</h3></div>
    <div className="judge-notes-body">
      <label htmlFor="judge-notes-text">Private notes for this competitor</label>
      <textarea id="judge-notes-text" rows={9} maxLength={8000} disabled={!ready} value={draft.text} onChange={event => {
        retryBlockedRef.current = false;
        persist({ ...draftRef.current, text: event.target.value, dirty: true, queued: false });
        setMessage("Draft saved on this device · syncing automatically");
      }} />
      {conflict && <button type="button" disabled={saving} onClick={async () => {
        // Preserve the unsynced text, but adopt the latest revision so autosave can safely retry.
        try {
          const { notes } = await api<{ notes: JudgeNote[] }>(`judge-notes?practice=${practice}`);
          const latest = notes.find(n => n.competitor_id === competitorId && n.user_id === userId);
          if (!window.confirm(`Saved note from the other session:\n\n${latest?.note ?? "(empty)"}\n\nKeep your current draft and automatically save it over that note?`)) return;
          retryBlockedRef.current = false;
          persist({ ...draftRef.current, revision: latest?.revision ?? 0, dirty: true, queued: false });
          setConflict(false);
          setMessage("Latest revision loaded · your draft will auto-save");
        } catch (error) { setMessage((error as Error).message); }
      }}>Review conflicting note</button>}
      <small role="status" aria-live="polite">{saving ? "Syncing notes…" : message}</small>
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
