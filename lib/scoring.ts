import { Competitor, Event, Ranking, Submission, PERFORMANCE_MAXIMUM, TEAM_SCORE_MAXIMUM, TeamScore, LegacyTeamScore } from "./model";
import type { ScoringRules, JudgeStandardization } from "./model";

const averageOf = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

// Compare submitted scores within one division and scoring group, independently
// of whether the opposite scoring group has finished.
// Rescale each judge's z-score onto a common mean and pooled within-judge spread.
function standardizeJudges(group: Ranking[], type: "technical" | "performance", practice: boolean) {
  const percentages = (row: Ranking) => type === "technical" ? row.technicalPercentages : row.performancePercentages;
  const eligible = group.filter(row => !row.dq && (type === "performance" || row.competitor.scoring_format === "team") &&
    (practice || !!percentages(row)?.length && percentages(row)!.every(value => value !== null)));
  const judges = (row: Ranking) => (row.judges ?? []).filter(judge => judge.scoring_type === type);
  const samples = new Map<string, number[]>();
  for (const row of eligible) judges(row).forEach((judge, index) => {
    const value = percentages(row)?.[index];
    if (value != null) samples.set(judge.user_id, [...(samples.get(judge.user_id) ?? []), value]);
  });
  const stats = new Map([...samples].map(([id, values]) => {
    const mean = averageOf(values);
    return [id, { count: values.length, mean, deviation: Math.sqrt(averageOf(values.map(value => (value - mean) ** 2))) }];
  }));
  const comparable = [...stats.values()].filter(stat => stat.count >= 2);
  if (!stats.size || (!practice && !comparable.length)) return;
  const reference = comparable.length ? comparable : [...stats.values()];
  const referenceMean = averageOf(reference.map(stat => stat.mean));
  const referenceDeviation = Math.sqrt(averageOf(reference.map(stat => stat.deviation ** 2)));
  for (const row of eligible) {
    const raw = percentages(row) ?? [];
    const details: (JudgeStandardization | null)[] = judges(row).map((judge, index) => {
      const stat = stats.get(judge.user_id);
      const value = raw[index];
      if (!stat || (!practice && stat.count < 2) || value == null) return null;
      const z = stat.count >= 2 && stat.deviation > 1e-12 ? (value - stat.mean) / stat.deviation : null;
      const adjusted = stat.count < 2 ? value : Math.min(1, Math.max(0, referenceMean + (z ?? 0) * referenceDeviation));
      return { ...stat, z, adjusted, referenceMean, referenceDeviation };
    });
    if (type === "technical") row.technicalStandardization = details;
    else row.performanceStandardization = details;
    const adjusted = raw.map((value, index) => details[index]?.adjusted ?? value);
    if (!adjusted.length || adjusted.some(value => value == null)) continue;
    const mean = averageOf(adjusted as number[]);
    if (type === "technical") {
      row.technicalStandardization = details;
      row.technicalPercentage = mean;
    } else {
      row.performanceStandardization = details;
      row.performancePercentage = mean;
      row.average = mean * 30;
    }
  }
}

export function eventScore(e: Event, rules: ScoringRules) {
  if (Object.hasOwn(rules.deductions, e.trick)) return rules.deductions[e.trick];
  const [type, dimension] = e.trick.split(" ");
  const base = rules.bases[type]?.[dimension];
  const level = rules.levels[String(e.level)];
  if (base === undefined || level === undefined) return 0;
  const execution = rules.executions?.[e.execution ?? "E0"] ?? 1;
  return base * level * e.features.reduce((value, feature) => value * (rules.features[feature] ?? 1), 1) * execution;
}
export function total(s: Submission, rules: ScoringRules) {
  if (s.dq) return 0;
  if (s.scoring_type === "technical" && s.team_score) return teamTechnicalTotal(s.team_score, rules);
  if (s.scoring_type === "technical") return s.events.reduce((v, e) => v + eventScore(e, rules), 0);
  if (s.scoring_type === "performance") return s.performance.reduce((a, b) => a + b, 0);
  return 0;
}
export function teamTechnicalTotal(score: TeamScore | LegacyTeamScore, rules: ScoringRules) {
  if (typeof score.execution === "number") {
    if (score.difficulty === score.execution) return score.difficulty;
    const difficulty = score.difficulty / TEAM_SCORE_MAXIMUM;
    const execution = score.execution / TEAM_SCORE_MAXIMUM;
    return TEAM_SCORE_MAXIMUM * difficulty ** 0.4 * execution ** 0.6;
  }
  // Historical practice scores from the old form retain their calculation.
  const legacy = score as LegacyTeamScore;
  return Math.min(score.maximum, Math.max(0,
    score.difficulty * rules.executions[legacy.execution] +
    legacy.deductions.reduce((sum, deduction) => sum + (rules.deductions[deduction] ?? 0), 0)));
}
export function submissionMaximum(s: Submission): number | null {
  return s.scoring_type === "performance" ? (s.score_maximum ?? PERFORMANCE_MAXIMUM)
    : s.team_score?.maximum ?? null;
}
export function normalizedPercentage(raw: number, maximum: number | null): number | null {
  return maximum !== null && Number.isFinite(maximum) && maximum > 0 &&
    Number.isFinite(raw) && raw >= 0 && raw <= maximum ? raw / maximum : null;
}
export function rankGlobal(
  competitors: Competitor[],
  submissions: Submission[],
  rules: ScoringRules,
  assignments?: { division: string; slot: number; user_id: string; scoring_type?: "technical" | "performance" }[],
  judgeRoster?: { competitor_id: string; user_id: string; scoring_type: "technical" | "performance"; roster_order: number; display_name: string; role_snapshot?: string; expected: boolean }[],
  practice = false,
): Ranking[] {
  const rows = competitors
    .filter((c) => !c.archived && c.division !== "Exhibition")
    .map((c) => {
      const officialRoster = judgeRoster?.filter((judge) => judge.competitor_id === c.id && judge.expected)
        .sort((a, b) => a.roster_order - b.roster_order);
      const divisionAssignments: { division: string; slot: number; user_id: string; scoring_type?: "technical" | "performance"; expected?: boolean }[] = officialRoster
        ? officialRoster.map((judge) => ({
            division: c.division, slot: judge.roster_order, user_id: judge.user_id, scoring_type: judge.scoring_type, expected: judge.expected,
          }))
        : assignments
        ? assignments.filter((assignment) => assignment.division === c.division).sort((a, b) => a.slot - b.slot)
        : [...new Map(submissions
            .filter((submission) => competitors.find((candidate) => candidate.id === submission.competitor_id)?.division === c.division)
            .filter((submission) => submission.historical_user_id || submission.user_id)
            .map((submission) => [submission.historical_user_id ?? submission.user_id!, {
              division: c.division,
              slot: submission.slot,
              user_id: submission.historical_user_id ?? submission.user_id!,
              scoring_type: submission.scoring_type,
            }])).values()];
      const typedAssignments = divisionAssignments.filter(
        (assignment) => assignment.scoring_type === "technical" || assignment.scoring_type === "performance",
      );
      const slots = typedAssignments.map((assignment) => assignment.expected === false ? undefined : submissions.find(
        (s) => s.competitor_id === c.id && (s.user_id === assignment.user_id || s.historical_user_id === assignment.user_id) &&
          s.scoring_type === assignment.scoring_type && s.finished,
      ));
      const values = slots.map((s) => (s ? total(s, rules) : null));
      const maxima = slots.map(s => s ? submissionMaximum(s) : null);
      const percentages = values.map((value, index) => value === null ? null : normalizedPercentage(value, maxima[index]));
      const technicalIndexes = typedAssignments.flatMap((assignment, index) =>
        assignment.scoring_type === "technical" ? [index] : [],
      );
      const performanceIndexes = typedAssignments.flatMap((assignment, index) =>
        assignment.scoring_type === "performance" ? [index] : [],
      );
      const technicalValues = technicalIndexes.map((index) => values[index]);
      const performanceValues = performanceIndexes.map((index) => values[index]);
      const eligibleIndexes = typedAssignments.flatMap((assignment, index) => assignment.expected === false ? [] : [index]);
      const complete = eligibleIndexes.length >= 2 && eligibleIndexes.length <= 10 &&
        technicalIndexes.some((index) => typedAssignments[index].expected !== false) &&
        performanceIndexes.some((index) => typedAssignments[index].expected !== false) &&
        eligibleIndexes.every((index) => Boolean(slots[index]) &&
          (typedAssignments[index].scoring_type === "technical" && c.scoring_format !== "team" || percentages[index] !== null || slots[index]?.dq));
      const mean = (scores: (number | null)[]) => scores.length && scores.every((score) => score !== null)
        ? scores.reduce<number>((sum, score) => sum + (score ?? 0), 0) / scores.length
        : null;
      return {
        competitor: c,
        judges: typedAssignments.map((assignment) => {
          const snapshot = officialRoster?.find((judge) => judge.user_id === assignment.user_id);
          const historical = submissions.find((submission) => submission.competitor_id === c.id &&
            (submission.user_id === assignment.user_id || submission.historical_user_id === assignment.user_id));
          return {
            user_id: assignment.user_id,
            scoring_type: assignment.scoring_type,
            roster_order: assignment.slot,
            display_name: snapshot?.display_name ?? historical?.judge_name_snapshot ?? "Former judge",
          };
        }),
        technical: technicalValues,
        performance: performanceValues,
        technicalMaximums: technicalIndexes.map(index => maxima[index]),
        performanceMaximums: performanceIndexes.map(index => maxima[index]),
        technicalPercentages: technicalIndexes.map(index => percentages[index]),
        performancePercentages: performanceIndexes.map(index => percentages[index]),
        technicalPercentage: c.scoring_format === "team" ? mean(technicalIndexes.map(index => percentages[index])) : null,
        performancePercentage: mean(performanceIndexes.map(index => percentages[index])),
        raw: mean(technicalIndexes.flatMap((index) => typedAssignments[index].expected === false ? [] : [values[index]])),
        scaled: null,
        average: (() => {
          const percentage = mean(performanceIndexes.flatMap((index) => typedAssignments[index].expected === false ? [] : [percentages[index]]));
          return percentage === null ? null : percentage * 30;
        })(),
        final: null,
        complete,
        dq: c.dq || submissions.some((s) => s.competitor_id === c.id && s.dq),
        rank: null,
      } as Ranking;
    });
  for (const division of new Set(rows.map((r) => r.competitor.division))) {
    const group = rows.filter((r) => r.competitor.division === division);
    standardizeJudges(group, "technical", practice);
    standardizeJudges(group, "performance", practice);
    const max = Math.max(
      0,
      ...group.filter((r) => r.competitor.scoring_format !== "team" && !r.dq && r.raw !== null).map((r) => r.raw!),
    );
    for (const r of group) {
      if (r.dq) {
        r.final = 0;
        r.scaled = 0;
      } else {
        if (r.competitor.scoring_format === "team") {
          r.scaled = r.technicalPercentage === null || r.technicalPercentage === undefined ? null : r.technicalPercentage * 70;
        } else if (r.raw !== null) {
          r.scaled = max > 0 ? (Math.max(0, r.raw) / max) * 70 : 0;
        }
        if (r.complete) r.final = (r.scaled ?? 0) + (r.average ?? 0);
      }
    }
    const sorted = group
      .filter((r) => r.final !== null)
      .sort(
        (a, b) =>
          Number(a.dq) - Number(b.dq) ||
          b.final! - a.final! ||
          a.competitor.position - b.competitor.position,
      );
    sorted.forEach(
      (r, i) =>
        (r.rank =
          i > 0 && r.dq === sorted[i - 1].dq && r.final === sorted[i - 1].final
            ? sorted[i - 1].rank
            : i + 1),
    );
  }
  return rows.sort(
    (a, b) =>
      a.competitor.division.localeCompare(b.competitor.division) ||
      (a.rank ?? 999) - (b.rank ?? 999),
  );
}
