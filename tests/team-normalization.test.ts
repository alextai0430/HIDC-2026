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
const team = (difficulty: number, execution: number): TeamScore => ({ difficulty, maximum: 50, execution });
const submissions: Submission[] = assignments.map(a => ({
  id: a.user_id, user_id: a.user_id, competitor_id: competitor.id, slot: a.slot,
  scoring_type: a.scoring_type, events: [], performance: [4,4,4,4,4,4], finished: true, dq: false, version: 1, updated_at: "",
  ...(a.scoring_type === "technical" ? { team_score: a.slot === 1 ? team(40,50) : team(50,40) } : { score_maximum: 30 }),
}));
test("Team Technical normalizes each judge independently before weighting, without scaling the winner", () => {
  const result = rankGlobal([competitor], submissions, rules, assignments)[0];
  assert.ok(result.technicalPercentages);
  assert.ok(Math.abs(result.technicalPercentages[0]! - 0.9146101038546527) < 1e-12);
  assert.ok(Math.abs(result.technicalPercentages[1]! - 0.8746896591546225) < 1e-12);
  assert.ok(Math.abs(result.scaled! - 62.625491705324634) < 1e-12);
  assert.equal(result.average, 24);
  assert.ok(Math.abs(result.final! - 86.62549170532463) < 1e-12);
  assert.equal(result.complete, true);
  assert.equal(rankGlobal([competitor], submissions.slice(0, 3), rules, assignments)[0].complete, false);
  const rows = rankDivisionView([result], competitor.division, "overall");
  const judges = assignments.map(a => ({ ...a, roster_order: a.slot }));
  const csv = rankingResultsExportRows(rows, judges, "overall", true)[0];
  assert.equal(csv["Technical · Judge 1 maximum"], 50);
  assert.equal(csv["Technical · Judge 2 normalized %"], 87.469);
  assert.equal(csv["Performance · Judge 3 maximum"], 30);
  assert.equal(csv["Weighted Final /100"], 86.625);
  assert.match(rankingResultsExportText(rows, judges, "overall", true), /normalized %/);
  const organizer: Profile = { id: "organizer", role: "organizer", name: "Organizer", active: true };
  const visible = submissions.map(s => stateSubmissionForProfile(organizer, s, true, rules));
  const sections = [{ competitor, judgeRows: scoreDetailsForCompetitor(competitor.id, judges, visible), ranking: result }];
  for (const format of ["csv", "txt"] as const) {
    const output = scoreDetailsExportContent(sections, true, format);
    assert.match(output, /TEAM TECHNICAL SCORES/);
    assert.match(output, /Saved maximum/);
    assert.match(output, /Weighted Final \/100.*86\.625/);
    assert.doesNotMatch(output, /\bt1\b|\bp1\b/);
    assert.doesNotMatch(scoreDetailsExportContent(sections, false, format), /Weighted Final \/100|Difficulty.*40/);
  }
});
test("Team weighted geometric mean favors execution while keeping the fixed maximum of 50", () => {
  assert.ok(Math.abs(teamTechnicalTotal(team(40,45), rules) - 42.929072433157664) < 1e-12);
  assert.equal(teamTechnicalTotal(team(25,25), rules), 25);
  assert.equal(teamTechnicalTotal(team(30,30), rules), 30);
  assert.ok(Math.abs(teamTechnicalTotal(team(20,50), rules) - 34.65724215775732) < 1e-12);
  assert.ok(teamTechnicalTotal(team(20,50), rules) > teamTechnicalTotal(team(30,30), rules));
  assert.ok(teamTechnicalTotal(team(25,40), rules) > teamTechnicalTotal(team(40,25), rules));
  assert.equal(teamTechnicalTotal(team(50,50), rules), 50);
  assert.equal(teamTechnicalTotal(team(50,0), rules), 0);
  assert.equal(teamTechnicalTotal(team(0,50), rules), 0);
  assert.equal(teamTechnicalTotal({ difficulty: 80, maximum: 100, execution: "E-4", deductions: ["Tangle"], notes: "" }, rules), 47.5, "historical legacy entries retain their old score");
  for (const value of [0, -1, NaN, Infinity, undefined, 30]) {
    if (value !== undefined) assert.equal(teamScoreSchema.safeParse({ ...team(40,50), maximum: value }).success, false);
  }
  for (const value of [-1, 50.01, NaN, Infinity, undefined]) {
    assert.equal(teamScoreSchema.safeParse({ ...team(40,50), execution: value }).success, false);
    assert.equal(teamScoreSchema.safeParse({ ...team(40,50), difficulty: value }).success, false);
  }
  assert.equal(teamScoreSchema.safeParse({ ...team(40,50), deductions: ["Tangle"] }).success, false);
  assert.equal(teamScoreSchema.safeParse({ ...team(40,50), execution: "E-1" }).success, false);
  assert.equal(teamScoreSchema.safeParse(team(40,50)).success, true);
  assert.deepEqual(teamScoreSchema.parse({ difficulty: 40, execution: 45 }), team(40,45));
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

test("Judge Z-score normalization equalizes generous and strict judges and exports the adjustment", () => {
  const competitors = [competitor, { ...competitor, id: "second", position: 2 }, { ...competitor, id: "pending", position: 3 }];
  const rows = competitors.slice(0, 2).flatMap((c, i) => submissions.map(s => ({
    ...s, competitor_id: c.id, id: `${c.id}-${s.id}`,
    ...(s.scoring_type === "technical" ? { team_score: team(s.slot === 1 ? 40 - i * 10 : 25 - i * 5, s.slot === 1 ? 40 - i * 10 : 25 - i * 5) }
      : { performance: Array(6).fill(s.slot === 3 ? 4 - i : 2 - i * .5) }),
  })));
  const result = rankGlobal(competitors, rows, rules, assignments);
  const first = result.find(r => r.competitor.id === competitor.id)!;
  const second = result.find(r => r.competitor.id === "second")!;
  for (const row of [first, second]) {
    assert.ok(Math.abs(row.technicalStandardization![0]!.adjusted - row.technicalStandardization![1]!.adjusted) < 1e-12);
    assert.ok(Math.abs(row.performanceStandardization![0]!.adjusted - row.performanceStandardization![1]!.adjusted) < 1e-12);
    assert.equal(row.technicalStandardization![0]!.count, 2);
  }
  assert.ok(first.final! > second.final!);
  assert.equal(result.find(r => r.competitor.id === "pending")!.final, null);
  const judges = assignments.map(a => ({ ...a, roster_order: a.slot }));
  const exported = rankingResultsExportRows(rankDivisionView(result, competitor.division, "overall"), judges, "overall", true)[0];
  assert.equal(exported["Technical · Judge 1 Z-score"], 1);
  assert.equal(exported["Performance · Judge 3 Z-score"], 1);
  assert.ok("Technical · Judge 1 adjusted %" in exported);
  const constant = rankGlobal(competitors, rows.map(s => s.slot === 3 ? { ...s, performance: Array(6).fill(3) } : s), rules, assignments)[0];
  assert.equal(constant.performanceStandardization![0]!.z, null);
  assert.equal(constant.performanceStandardization![0]!.adjusted, constant.performanceStandardization![0]!.referenceMean);
  const technicalOnly = rankGlobal(competitors, rows.filter(s => s.scoring_type === "technical"), rules, assignments);
  assert.ok(technicalOnly[0].technicalStandardization?.[0]);
  assert.ok(technicalOnly[0].scaled !== null);
  assert.equal(technicalOnly[0].final, null);
  const performanceOnly = rankGlobal(competitors, rows.filter(s => s.scoring_type === "performance"), rules, assignments);
  assert.ok(performanceOnly[0].performanceStandardization?.[0]);
  assert.ok(performanceOnly[0].average !== null);
  assert.equal(performanceOnly[0].final, null);
});

test("Practice displays judge statistics before the entire panel submits, without completing competitors", () => {
  const competitors = [competitor, { ...competitor, id: "second", position: 2 }];
  const rows = [
    { ...submissions[0], team_score: team(25, 25) },
    { ...submissions[0], id: "second-t1", competitor_id: "second", team_score: team(35, 35) },
    { ...submissions[2], performance: Array(6).fill(4) },
    { ...submissions[2], id: "second-p1", competitor_id: "second", performance: Array(6).fill(3) },
    { ...submissions[3], performance: Array(6).fill(2) },
    { ...submissions[3], id: "second-p2", competitor_id: "second", performance: Array(6).fill(1) },
  ];
  const result = rankGlobal(competitors, rows, rules, assignments, undefined, true);
  const first = result.find(r => r.competitor.id === competitor.id)!;
  assert.equal(first.complete, false);
  assert.equal(first.final, null);
  assert.equal(first.technicalStandardization![0]!.count, 2);
  assert.ok(Math.abs(first.technicalStandardization![0]!.z! + 1) < 1e-12);
  assert.equal(first.performanceStandardization![0]!.count, 2);
  assert.ok(Math.abs(first.performanceStandardization![0]!.adjusted - first.performanceStandardization![1]!.adjusted) < 1e-12);
  assert.ok(Math.abs(first.performanceStandardization![0]!.adjusted - 0.6) < 1e-12);
  const performanceJudges = assignments.filter(judge => judge.scoring_type === "performance").map(judge => ({ ...judge, roster_order: judge.slot }));
  const details = scoreDetailsExportContent([{
    competitor,
    judgeRows: scoreDetailsForCompetitor(competitor.id, performanceJudges, rows.filter(row => row.competitor_id === competitor.id && row.scoring_type === "performance")),
    ranking: first,
    practice: true,
  }], true, "txt");
  assert.match(details, /Adjusted percentage \| 60/);
  assert.doesNotMatch(details, /Saved maximum/);
  assert.equal(rankGlobal(competitors, rows, rules, assignments)[0].technicalStandardization, undefined);
});
