"use client";
import { useState } from "react";
import { TEAM_SCORE_MAXIMUM, type ScoringRules, type Submission, type TeamScore } from "@/lib/model";
import { teamTechnicalTotal } from "@/lib/scoring";
import { teamScoreSchema } from "@/lib/team-score";

const blank = { difficulty: "", execution: "" };
const fmt = (value?: number | null) => value == null ? "—" : Number(value.toFixed(3));

export default function TeamTechnical({ submission, editable, revealPoints, scoringRules, onSave, onSubmit }: {
  submission?: Submission; editable: boolean; revealPoints: boolean;
  scoringRules?: ScoringRules;
  onSave: (score: TeamScore) => void; onSubmit: () => void;
}) {
  const saved = submission?.team_score;
  const [draft, setDraft] = useState(saved && typeof saved.execution === "number"
    ? { difficulty: String(saved.difficulty), execution: String(saved.execution) } : blank);
  const parsed = teamScoreSchema.safeParse({
    ...draft, difficulty: draft.difficulty === "" ? NaN : Number(draft.difficulty),
    execution: draft.execution === "" ? NaN : Number(draft.execution),
  });
  const dirty = !parsed.success || !saved || parsed.data.difficulty !== saved.difficulty ||
    parsed.data.execution !== saved.execution;
  return <section className="panel team-technical-form">
    <div className="panel-heading"><h3>Team Technical</h3></div>
    {editable ? <div className="team-technical-fields">
      <div className="team-score-range">
        <label>Difficulty / 50<input type="number" min="0" max={TEAM_SCORE_MAXIMUM} step="any" value={draft.difficulty} onChange={e => setDraft(d => ({ ...d, difficulty: e.target.value }))} required /></label>
        <label>Execution / 50<input type="number" min="0" max={TEAM_SCORE_MAXIMUM} step="any" value={draft.execution} onChange={e => setDraft(d => ({ ...d, execution: e.target.value }))} required /></label>
      </div>
      {revealPoints && scoringRules && parsed.success && <p><strong>Technical Total: {fmt(teamTechnicalTotal(parsed.data, scoringRules))} / 50</strong></p>}
      {saved && typeof saved.execution !== "number" && <p className="muted">This is an older Team score. Enter both scores out of 50 to replace it.</p>}
      {!parsed.success && <p className="muted">Enter both scores between 0 and 50.</p>}
      <div className="team-choice-row"><button disabled={!parsed.success || !dirty} onClick={() => parsed.success && onSave(parsed.data)}>Save Team Score</button><button className="primary" disabled={dirty || !saved} onClick={onSubmit}>Submit</button></div>
      {dirty && parsed.success && <p className="muted">Save changes before submitting.</p>}
    </div> : <div className="team-technical-fields">
      {saved && revealPoints ? <TeamScoreDetails submission={submission!} /> : <p>{submission?.finished ? "Submitted — Waiting for the next competitor" : "No editable Team Technical submission."}</p>}
    </div>}
    <section className="team-scoring-explanation" aria-labelledby="team-scoring-explanation-title">
      <h4 id="team-scoring-explanation-title">How Team Technical is calculated</h4>
      <ol>
        <li>Score Difficulty and Execution independently, each out of 50. Difficulty carries 40% of the weight and Execution carries 60%.</li>
        <li>Raw Technical = Difficulty<sup>0.4</sup> × Execution<sup>0.6</sup> (weighted geometric mean).</li>
        <li>Divide each judge’s raw score by 50. For rankings, standardize each judge’s percentages across completed, non-DQ teams using Z-scores. Rescale to the group mean and pooled standard deviation, then average the adjusted percentages.</li>
        <li>Multiply that average by 70 for the Technical contribution. Add the Performance contribution (out of 30) for the final score out of 100.</li>
      </ol>
      <div className="team-scoring-example">
        <strong>Example (one Technical judge)</strong>
        <p>Difficulty 30, Execution 30 = 30 / 50.</p>
        <p>Difficulty 20, Execution 50 = 34.657 / 50.</p>
        <p>34.657 ÷ 50 ≈ 69.314% before judge adjustment.</p>
      </div>
      <p className="muted">Clean execution has greater influence. Equal Difficulty and Execution scores produce that same raw score out of 50. Judge adjustment requires at least two comparable teams; until then the raw percentages are used. Rankings remain provisional as teams finish.</p>
    </section>
  </section>;
}
export function TeamScoreDetails({ submission }: { submission: Submission }) {
  const score = submission.team_score;
  if (!score) return <p>No Team Technical score recorded.</p>;
  const legacy = "deductions" in score;
  return <div className="team-score-details">
    <p>Difficulty: {fmt(score.difficulty)} / {fmt(score.maximum)}</p>
    {legacy ? <><p>Legacy execution: {score.execution} × {fmt(submission.execution_multiplier)}</p>
    <p>Legacy deductions: {score.deductions.join(" · ") || "None"} ({fmt(submission.deduction_total)})</p></> :
      <p>Execution: {fmt(score.execution)} / 50</p>}
    <p>Raw total: {fmt(submission.total)} / {fmt(score.maximum)}</p>
    <p>Normalized: {submission.normalized_percentage == null ? "—" : `${fmt(submission.normalized_percentage * 100)}%`}</p>
    <p>Before judge adjustment /70: {fmt(submission.normalized_percentage == null ? null : submission.normalized_percentage * 70)}</p>
    {legacy && score.notes && <p className="team-notes">Legacy notes: {score.notes}</p>}
  </div>;
}
