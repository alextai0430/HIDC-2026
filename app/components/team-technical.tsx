"use client";
import { useState } from "react";
import { deductions, executionOptions, type Execution, type Submission, type TeamScore } from "@/lib/model";
import { teamScoreSchema } from "@/lib/team-score";

const blank = { difficulty: "", maximum: "", execution: "E0" as Execution, deductions: [] as string[], notes: "" };
const fmt = (value?: number | null) => value == null ? "—" : Number(value.toFixed(3));

export default function TeamTechnical({ submission, editable, revealPoints, onSave, onSubmit }: {
  submission?: Submission; editable: boolean; revealPoints: boolean;
  onSave: (score: TeamScore) => void; onSubmit: () => void;
}) {
  const saved = submission?.team_score;
  const [draft, setDraft] = useState(saved ? { ...saved, difficulty: String(saved.difficulty), maximum: String(saved.maximum) } : blank);
  const parsed = teamScoreSchema.safeParse({
    ...draft, difficulty: draft.difficulty === "" ? NaN : Number(draft.difficulty),
    maximum: draft.maximum === "" ? NaN : Number(draft.maximum),
  });
  const dirty = !parsed.success || !saved || JSON.stringify(parsed.data) !== JSON.stringify({
    difficulty: saved.difficulty, maximum: saved.maximum, execution: saved.execution, deductions: saved.deductions, notes: saved.notes,
  });
  return <section className="panel team-technical-form">
    <div className="panel-heading"><h3>Team Technical</h3></div>
    {editable ? <div className="team-technical-fields">
      <div className="team-score-range">
        <label>Difficulty score<input type="number" min="0" step="any" value={draft.difficulty} onChange={e => setDraft(d => ({ ...d, difficulty: e.target.value }))} required /></label>
        <label>Maximum possible difficulty<input type="number" min="0.001" step="any" value={draft.maximum} onChange={e => setDraft(d => ({ ...d, maximum: e.target.value }))} required /></label>
      </div>
      <div><h4>Execution</h4><div className="team-choice-row">{executionOptions.map(option => <button type="button" key={option} className={draft.execution === option ? "selected" : ""} aria-pressed={draft.execution === option} onClick={() => setDraft(d => ({ ...d, execution: option }))}>{option}</button>)}</div></div>
      <div><h4>Major Deductions</h4><div className="team-choice-row">{deductions.map(deduction => <button className="danger-quiet" type="button" key={deduction} onClick={() => setDraft(d => ({ ...d, deductions: [...d.deductions, deduction] }))}>+ {deduction}</button>)}</div>
      {draft.deductions.map((deduction, index) => <div className="team-deduction-entry" key={index}><span>{index + 1}. {deduction}</span><button type="button" onClick={() => setDraft(d => ({ ...d, deductions: d.deductions.filter((_, i) => i !== index) }))}>Remove</button></div>)}</div>
      {!parsed.success && <p className="muted">Enter a difficulty score between zero and a positive maximum.</p>}
      <div className="team-choice-row"><button disabled={!parsed.success || !dirty} onClick={() => parsed.success && onSave(parsed.data)}>Save Team Score</button><button className="primary" disabled={dirty || !saved} onClick={onSubmit}>Submit</button></div>
      {dirty && parsed.success && <p className="muted">Save changes before submitting.</p>}
    </div> : <div className="team-technical-fields">
      {saved && revealPoints ? <TeamScoreDetails submission={submission!} /> : <p>{submission?.finished ? "Submitted — Waiting for the next competitor" : "No editable Team Technical submission."}</p>}
    </div>}
  </section>;
}
export function TeamScoreDetails({ submission }: { submission: Submission }) {
  const score = submission.team_score;
  if (!score) return <p>No Team Technical score recorded.</p>;
  return <div className="team-score-details">
    <p>Difficulty: {fmt(score.difficulty)} / {fmt(score.maximum)}</p>
    <p>Execution: {score.execution} × {fmt(submission.execution_multiplier)}</p>
    <p>Deductions: {score.deductions.join(" · ") || "None"} ({fmt(submission.deduction_total)})</p>
    <p>Raw total: {fmt(submission.total)} / {fmt(score.maximum)}</p>
    <p>Normalized: {submission.normalized_percentage == null ? "—" : `${fmt(submission.normalized_percentage * 100)}%`}</p>
    <p>Judge equivalent /70: {fmt(submission.normalized_percentage == null ? null : submission.normalized_percentage * 70)}</p>
    {score.notes && <p className="team-notes">Notes: {score.notes}</p>}
  </div>;
}
