import { test } from "node:test";
import assert from "node:assert/strict";
import { rankGlobal, teamTechnicalTotal } from "../lib/scoring";
import { DEFAULT_SCORING_RULES as rules } from "../lib/scoring-config";
import { teamScoreSchema } from "../lib/team-score";
import { rankDivisionView, rankingResultsExportRows, rankingResultsExportText, scoreDetailsExportContent, scoreDetailsForCompetitor } from "../lib/results";
import { stateSubmissionForProfile } from "../lib/scoped";
import type { Competitor, Submission, TeamScore, Profile } from "../lib/model";

const competitor: Competitor = { id: "team", division: "Independent Team", scoring_format: "team", name: "Team A", position: 1, status: "locked", archived: false, dq: false };
const assignments = [
  { division: competitor.division, slot: 1, user_id: "t1", scoring_type: "technical" as const },
  { division: competitor.division, slot: 2, user_id: "t2", scoring_type: "technical" as const },
  { division: competitor.division, slot: 3, user_id: "p1", scoring_type: "performance" as const },
  { division: competitor.division, slot: 4, user_id: "p2", scoring_type: "performance" as const },
];
const team = (difficulty: number, maximum: number): TeamScore => ({ difficulty, maximum, execution: "E0", deductions: [], notes: "" });
const submissions: Submission[] = assignments.map(a => ({
  id: a.user_id, user_id: a.user_id, competitor_id: competitor.id, slot: a.slot,
  scoring_type: a.scoring_type, events: [], performance: [4,4,4,4,4,4], finished: true, dq: false, version: 1, updated_at: "",
  ...(a.scoring_type === "technical" ? { team_score: a.slot === 1 ? team(40,50) : team(80,100) } : { score_maximum: 30 }),
}));
test("Team Technical normalizes each judge independently before weighting, without scaling the winner", () => {
  const result = rankGlobal([competitor], submissions, rules, assignments)[0];
  assert.deepEqual(result.technicalPercentages, [0.8, 0.8]);
  assert.equal(result.scaled, 56);
  assert.equal(result.average, 24);
  assert.equal(result.final, 80);
  assert.equal(result.complete, true);
  assert.equal(rankGlobal([competitor], submissions.slice(0, 3), rules, assignments)[0].complete, false);
  const rows = rankDivisionView([result], competitor.division, "overall");
  const judges = assignments.map(a => ({ ...a, roster_order: a.slot }));
  const csv = rankingResultsExportRows(rows, judges, "overall", true)[0];
  assert.equal(csv["Technical · Judge 1 maximum"], 50);
  assert.equal(csv["Technical · Judge 2 normalized %"], 80);
  assert.equal(csv["Performance · Judge 3 maximum"], 30);
  assert.equal(csv["Weighted Final /100"], 80);
  assert.match(rankingResultsExportText(rows, judges, "overall", true), /normalized %/);
  const organizer: Profile = { id: "organizer", role: "organizer", name: "Organizer", active: true };
  const visible = submissions.map(s => stateSubmissionForProfile(organizer, s, true, rules));
  const sections = [{ competitor, judgeRows: scoreDetailsForCompetitor(competitor.id, judges, visible), ranking: result }];
  for (const format of ["csv", "txt"] as const) {
    const output = scoreDetailsExportContent(sections, true, format);
    assert.match(output, /TEAM TECHNICAL SCORES/);
    assert.match(output, /Saved maximum/);
    assert.match(output, /Weighted Final \/100.*80/);
    assert.doesNotMatch(output, /\bt1\b|\bp1\b/);
    assert.doesNotMatch(scoreDetailsExportContent(sections, false, format), /Weighted Final \/100|Difficulty.*40/);
  }
});
test("Team execution and fixed deductions compose before normalization; range validation is strict", () => {
  assert.equal(teamTechnicalTotal({ ...team(80,100), execution: "E-4", deductions: ["Tangle"] }, rules), 47.5);
  assert.equal(teamTechnicalTotal({ ...team(1,50), deductions: ["Time Violation"] }, rules), 0);
  for (const value of [0, -1, NaN, Infinity, undefined, 30]) {
    assert.equal(teamScoreSchema.safeParse({ ...team(40,50), maximum: value }).success, false);
  }
  assert.equal(teamScoreSchema.safeParse(team(40,50)).success, true);
});
test("Performance normalization uses the saved maximum or historical fixed rubric; Solo Technical stays additive", () => {
  const solo = { ...competitor, scoring_format: "solo" as const };
  const rows = submissions.map(s => s.scoring_type === "technical" ? { ...s, team_score: undefined, events: [{ id: s.id, trick: "T 2D", level: 2, features: [], at: "" }] } : { ...s, score_maximum: s.slot === 3 ? null : 30 });
  const result = rankGlobal([solo], rows, rules, assignments)[0];
  assert.equal(result.raw, 2);
  assert.equal(result.scaled, 70);
  assert.equal(result.average, 24);
  assert.equal(result.final, 94);
  const otherRanges = submissions.map(s => s.slot === 3 ? { ...s, performance: [2,2,2,2,2,2], score_maximum: 15 } : s);
  assert.equal(rankGlobal([competitor], otherRanges, rules, assignments)[0].average, 24);
});
