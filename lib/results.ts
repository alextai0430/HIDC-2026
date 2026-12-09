import { categories, deductions, technicalEventLabel, technicalPenaltyCounts, type Competitor, type Event, type Ranking, type Submission, type JudgeNote } from "./model";
import { formatTechnicalLevel } from "./technical-controls";

export type ScoringType = "technical" | "performance";
export type ResultsJudge = {
  user_id: string;
  scoring_type: ScoringType;
  roster_order: number;
  public_label?: string;
};
export const publicJudgeLabel = (judge: ResultsJudge) => judge.public_label ?? `Judge ${judge.roster_order}`;
export type ResultsView = "overall" | "technical" | "performance" | `judge:${ScoringType}:${string}`;
export type ResultsRow = Ranking & { viewScore: number | null; viewRank: number | null };
export type ScoreDetailsJudgeRow = {
  judge: ResultsJudge;
  submission: Submission | null;
};

function compareJudges(a: ResultsJudge, b: ResultsJudge) {
  return a.roster_order - b.roster_order || a.scoring_type.localeCompare(b.scoring_type);
}

/** Gets the frozen roster for one division without returning judge names. */
export function divisionResultsJudges(
  division: string,
  judgeRoster: { competitor_id: string; user_id: string; scoring_type: ScoringType; roster_order: number; expected: boolean }[] = [],
  assignments: { division: string; slot: number; user_id: string; scoring_type?: ScoringType }[] = [],
  competitors: Pick<Competitor, "id" | "division">[] = [],
): ResultsJudge[] {
  const competitorIds = new Set(competitors.filter((row) => row.division === division).map((row) => row.id));
  const frozen = judgeRoster
    .filter((row) => competitorIds.has(row.competitor_id) && row.expected)
    .map((row) => ({ user_id: row.user_id, scoring_type: row.scoring_type, roster_order: row.roster_order }));
  const source = frozen.length ? frozen : assignments
    .filter((row) => row.division === division && (row.scoring_type === "technical" || row.scoring_type === "performance"))
    .map((row) => ({ user_id: row.user_id, scoring_type: row.scoring_type!, roster_order: row.slot }));
  const unique = new Map<string, ResultsJudge>();
  for (const row of source) unique.set(`${row.scoring_type}:${row.user_id}`, row);
  const ordered = [...unique.values()].sort(compareJudges);
  return ordered.map(judge => {
    const matching = ordered.filter(row => row.scoring_type === judge.scoring_type && row.roster_order === judge.roster_order);
    return matching.length > 1 ? { ...judge, public_label: `Judge ${judge.roster_order} (Roster ${matching.indexOf(judge) + 1})` } : judge;
  });
}

export function scoreForAssignedJudge(ranking: Ranking, judge: ResultsJudge): number | null {
  const ordered = (ranking.judges ?? [])
    .filter((row) => row.scoring_type === judge.scoring_type)
    .sort((a, b) => a.roster_order - b.roster_order);
  const index = ordered.findIndex((row) => row.user_id === judge.user_id);
  if (index < 0) return null;
  return (judge.scoring_type === "technical" ? ranking.technical[index] : ranking.performance[index]) ?? null;
}

export function judgeNormalization(ranking: Ranking, judge: ResultsJudge) {
  const index = (ranking.judges ?? []).filter(row => row.scoring_type === judge.scoring_type)
    .sort(compareJudges).findIndex(row => row.user_id === judge.user_id);
  const technical = judge.scoring_type === "technical";
  return {
    maximum: (technical ? ranking.technicalMaximums : ranking.performanceMaximums)?.[index] ?? null,
    percentage: (technical ? ranking.technicalPercentages : ranking.performancePercentages)?.[index] ?? null,
    standardization: (technical ? ranking.technicalStandardization : ranking.performanceStandardization)?.[index] ?? null,
  };
}
export function formatJudgeResult(ranking: Ranking, judge: ResultsJudge) {
  const score = scoreForAssignedJudge(ranking, judge);
  if (score === null) return "—";
  const { maximum, percentage, standardization } = judgeNormalization(ranking, judge);
  const fmt = (n: number) => Number(n.toFixed(3));
  const adjusted = standardization?.adjusted ?? percentage;
  return maximum === null ? String(fmt(score)) : `${fmt(score)} / ${fmt(maximum)}${adjusted === null ? "" : ` · Adjusted ${fmt(adjusted * 100)}%`}`;
}

function selectedScore(ranking: Ranking, view: ResultsView): number | null {
  if (ranking.dq) return 0;
  if (view === "overall") return ranking.final;
  if (view === "technical") return ranking.competitor.scoring_format === "team" ? ranking.technicalPercentage == null ? null : ranking.technicalPercentage * 70 : ranking.raw;
  if (view === "performance") return ranking.average;
  const [, scoringType, userId] = view.split(":") as [string, ScoringType, string];
  const judge = ranking.judges?.find((row) => row.user_id === userId && row.scoring_type === scoringType);
  if (!judge) return null;
  const { percentage, standardization } = judgeNormalization(ranking, judge);
  if (standardization) return standardization.adjusted * 100;
  return percentage === null ? scoreForAssignedJudge(ranking, judge) : percentage * 100;
}

/** Ranks just one division and the selected aggregate or individual score view. */
export function rankDivisionView(rankings: Ranking[], division: string, view: ResultsView): ResultsRow[] {
  const rows = rankings
    .filter((row) => row.competitor.division === division)
    .map((ranking) => ({ ...ranking, viewScore: selectedScore(ranking, view), viewRank: null as number | null }));
  const rankable = rows.filter((row) => row.dq || row.viewScore !== null)
    .sort((a, b) => Number(a.dq) - Number(b.dq) || (b.viewScore ?? 0) - (a.viewScore ?? 0) || a.competitor.position - b.competitor.position);
  let rank = 0;
  let previousScore: number | null = null;
  let previousDq: boolean | null = null;
  rankable.forEach((row, index) => {
    if (index === 0 || row.dq !== previousDq || row.viewScore !== previousScore) rank = index + 1;
    row.viewRank = rank;
    previousScore = row.viewScore;
    previousDq = row.dq;
  });
  return rows.sort((a, b) => {
    if (a.viewRank !== null && b.viewRank !== null) return a.viewRank - b.viewRank || a.competitor.position - b.competitor.position;
    if (a.viewRank !== null) return -1;
    if (b.viewRank !== null) return 1;
    return a.competitor.position - b.competitor.position;
  });
}

export function resultsViewLabel(view: ResultsView, judges: ResultsJudge[], team = false) {
  if (view === "overall") return "Overall · Weighted Final";
  if (view === "technical") return team ? "Technical · Weighted /70" : "Technical · Average raw";
  if (view === "performance") return "Performance · Weighted /30";
  const [, scoringType, userId] = view.split(":") as [string, ScoringType, string];
  const judge = judges.find((row) => row.user_id === userId && row.scoring_type === scoringType);
  return `${scoringType === "technical" ? "Technical" : "Performance"} · ${judge ? publicJudgeLabel(judge) : "Judge —"}`;
}

/** Export data mirrors the visible ranking table and deliberately omits judge identities. */
export function rankingResultsExportRows(rows: ResultsRow[], judges: ResultsJudge[], view: ResultsView, revealPoints: boolean): Record<string, unknown>[] {
  if (!revealPoints) return [];
  const rounded = (value: number | null) => value == null ? null : Number(value.toFixed(3));
  return rows.map((row) => ({
    Rank: row.viewRank ?? "Pending",
    Competitor: row.competitor.name,
    View: resultsViewLabel(view, judges, row.competitor.scoring_format === "team"),
    "View score": rounded(row.viewScore),
    ...Object.fromEntries(judges.flatMap((judge) => {
      const label = `${judge.scoring_type === "technical" ? "Technical" : "Performance"} · ${publicJudgeLabel(judge)}`;
      const { maximum, percentage, standardization: stat } = judgeNormalization(row, judge);
      return [
        [label, rounded(scoreForAssignedJudge(row, judge))],
        ...(judge.scoring_type === "performance" || row.competitor.scoring_format === "team"
          ? [[label + " maximum", rounded(maximum)], [label + " normalized %", rounded(percentage === null ? null : percentage * 100)],
            [label + " mean %", rounded(stat ? stat.mean * 100 : null)], [label + " SD (percentage points)", rounded(stat ? stat.deviation * 100 : null)],
            [label + " Z-score", rounded(stat?.z ?? null)], [label + " adjusted %", rounded(stat ? stat.adjusted * 100 : percentage == null ? null : percentage * 100)],
            [label + " reference mean %", rounded(stat ? stat.referenceMean * 100 : null)], [label + " reference SD", rounded(stat ? stat.referenceDeviation * 100 : null)], [label + " sample size", stat?.count ?? null]] : []),
      ];
    })),
    "Average Technical raw": rounded(row.raw),
    ...(row.competitor.scoring_format === "team" ? { "Average normalized Technical %": rounded(row.technicalPercentage == null ? null : row.technicalPercentage * 100) } : {}),
    "Normalized Technical /70": rounded(row.scaled),
    "Average normalized Performance %": rounded(row.performancePercentage == null ? null : row.performancePercentage * 100),
    "Average Performance /30": rounded(row.average),
    "Weighted Final /100": rounded(row.final),
    Status: row.dq ? "DQ" : row.complete ? "Complete" : "Pending",
  }));
}

/** Readable pipe table for the TXT rankings export; calculations remain untouched. */
export function rankingResultsExportText(rows: ResultsRow[], judges: ResultsJudge[], view: ResultsView, revealPoints: boolean) {
  const records = rankingResultsExportRows(rows, judges, view, revealPoints);
  if (!records.length) return "";

  const headers = Object.keys(records[0]);
  const textCell = (value: unknown) => {
    if (value == null) return "Pending";
    if (typeof value === "number" && Number.isFinite(value)) return String(Number(value.toFixed(3)));
    return String(value).replaceAll("|", "/").replace(/[\r\n]+/g, " ");
  };
  const tableRows = [
    headers,
    ...records.map((record) => headers.map((header) => textCell(record[header]))),
  ];
  const widths = headers.map((header, index) => Math.max(
    header.length,
    ...tableRows.slice(1).map((row) => row[index].length),
  ));
  const render = (row: string[]) => row.map((cell, index) => ` ${cell.padEnd(widths[index])} `).join("|");
  const rule = widths.map((width) => "-".repeat(width + 2)).join("+");

  return [render(tableRows[0]), rule, ...tableRows.slice(1).map(render)].join("\r\n");
}

export function scoreDetailsForCompetitor(
  competitorId: string,
  judges: ResultsJudge[],
  submissions: Submission[],
  notes: JudgeNote[] = [],
): ScoreDetailsJudgeRow[] {
  const roster = [...judges];
  for (const note of notes) {
    if (note.competitor_id === competitorId && !roster.some(judge => judge.user_id === note.user_id && judge.scoring_type === note.scoring_type)) {
      roster.push({ user_id: note.user_id, scoring_type: note.scoring_type, roster_order: note.roster_order });
    }
  }
  return roster.sort(compareJudges).map((judge) => ({
    judge,
    submission: submissions.find((row) => row.competitor_id === competitorId &&
      (row.user_id === judge.user_id || row.historical_user_id === judge.user_id) && row.scoring_type === judge.scoring_type) ?? null,
  }));
}

export function compactTechnicalNotation(event: Event) {
  if (deductions.includes(event.trick)) return `Deduction · ${technicalEventLabel(event.trick)}`;
  const [category, dimension] = event.trick.split(" ");
  return `${dimension ?? event.trick}${category ?? ""}L${formatTechnicalLevel(event.level)}${event.execution ?? "E0"}`;
}

export type ScoreDetailsExportSection = {
  competitor: Competitor;
  judgeRows: ScoreDetailsJudgeRow[];
  ranking?: Ranking;
  notes?: JudgeNote[];
  practice?: boolean;
};

/** Builds consistent CSV-style sections for one or many competitors and judges. */
export function scoreDetailsExportContent(
  sections: ScoreDetailsExportSection[],
  revealPoints: boolean,
  format: "csv" | "txt" = "csv",
) {
  const lines: string[] = [];
  const separator = format === "txt" ? "--------------------------------------------------" : "==================================================";
  const cell = (value: unknown) => {
    const numeric = typeof value === "number" && Number.isFinite(value);
    let text = value == null ? "" : String(value);
    if (!numeric && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    if (/[",\r\n]/.test(text)) return `"${text.replaceAll('"', '""')}"`;
    return text;
  };
  const row = (values: unknown[]) => values.map(cell).join(",");
  const pipeRow = (values: unknown[]) => values.map((value) => String(value ?? "").replaceAll("|", "/").replace(/[\r\n]+/g, " ")).join(" | ");
  const point = (value: number | null | undefined) => revealPoints
    ? value == null ? "" : Number(value.toFixed(3))
    : "***";
  sections.forEach(({ competitor, judgeRows, ranking, notes = [], practice = false }, sectionIndex) => {
    if (sectionIndex > 0 && lines.at(-1) !== separator) lines.push(separator);
    judgeRows.forEach(({ judge, submission }) => {
      const scoringLabel = judge.scoring_type === "technical" ? "Technical" : "Performance";
      const metadataRow = (label: string, value: string) => lines.push(
        format === "txt" ? pipeRow([label, value]) : row([`${label}: ${value}`]),
      );
      metadataRow("Competitor", competitor.name);
      metadataRow("Judge", `Judge ${judge.roster_order}`);
      metadataRow("Judge Category", scoringLabel);
      metadataRow("Division", competitor.division);
      metadataRow("Mode", practice ? "Practice" : "Competition");

      const metric = (label: string, value: unknown) => metadataRow(label, String(value ?? ""));
      if (judge.scoring_type === "technical" && competitor.scoring_format === "team") {
        lines.push("TEAM TECHNICAL SCORES");
        const team = submission?.team_score;
        if (submission) {
          metric("Difficulty", point(team?.difficulty));
          metric("Saved maximum", point(team?.maximum));
          if (team && "deductions" in team) {
            metric("Legacy execution", revealPoints ? `${team.execution} × ${point(submission.execution_multiplier)}` : "***");
            metric("Legacy deductions", revealPoints ? team.deductions.join(" + ") || "None" : "***");
            metric("Deduction total", point(submission.deduction_total));
            if (team.notes) metric("Legacy notes", revealPoints ? team.notes : "***");
          } else {
            metric("Execution /50", point(team?.execution as number | undefined));
          }
          metric("Technical Total", point(submission.total));
          metric("Normalized percentage", point(submission.normalized_percentage == null ? null : submission.normalized_percentage * 100));
          metric("Judge equivalent /70", point(submission.normalized_percentage == null ? null : submission.normalized_percentage * 70));
        } else metric("Technical Total", "Not submitted");
      } else if (judge.scoring_type === "technical") {
        lines.push("TECHNICAL SCORES");
        const events = submission?.events ?? [];
        if (format === "txt") lines.push(pipeRow(["#", "Trick / deduction", "Final"]));
        events.forEach((event, index) => {
          const isDeduction = deductions.includes(event.trick);
          const [trickType, difficulty] = event.trick.split(" ");
          const label = isDeduction
            ? technicalEventLabel(event.trick)
            : `${trickType}${difficulty ?? ""}L${formatTechnicalLevel(event.level)}${event.execution ?? "E0"}` +
              `${event.features.length ? ` [${event.features.join(" + ")}]` : ""}`;
          lines.push(format === "txt"
            ? pipeRow([index + 1, label, point(event.value)])
            : row([index + 1, ` ${label}: ${point(event.value)}`]));
        });
        const calculatedTotal = submission?.total ?? submission?.events.reduce((sum, event) => sum + (event.value ?? 0), 0);
        if (submission) {
          const penalties = technicalPenaltyCounts(events);
          lines.push(format === "txt"
            ? pipeRow(["Drops", penalties.drops, "Tangles", penalties.tangles])
            : `Drops: ${penalties.drops} · Tangles: ${penalties.tangles}`);
        }
        lines.push(format === "txt"
          ? pipeRow(["Technical Total", submission ? point(calculatedTotal) : "Not submitted"])
          : `Technical Total: ${submission ? point(calculatedTotal) : "Not submitted"}`);
      } else {
        lines.push("PERFORMANCE SCORES");
        if (format === "txt") lines.push(pipeRow(["Category", "Score"]));
        categories.forEach((category, index) => lines.push(
          format === "txt"
            ? pipeRow([category, submission ? point(submission.performance[index]) : ""])
            : `${category}: ${submission ? point(submission.performance[index]) : ""}`,
        ));
        const calculatedTotal = submission?.total ?? submission?.performance.reduce((sum, value) => sum + value, 0);
        lines.push(format === "txt"
          ? pipeRow(["Performance Total", submission ? point(calculatedTotal) : "Not submitted"])
          : `Performance Total: ${submission ? point(calculatedTotal) : "Not submitted"}`);
        if (submission) {
          metric("Normalized percentage", point(submission.normalized_percentage == null ? (calculatedTotal ?? 0) / (submission.score_maximum ?? 30) * 100 : submission.normalized_percentage * 100));
        }
      }
      const note = notes.find(n => n.user_id === judge.user_id && n.scoring_type === judge.scoring_type && n.practice === practice && n.competitor_id === competitor.id);
      const stat = ranking ? judgeNormalization(ranking, judge).standardization : null;
      if (stat && revealPoints) {
        metric("Judge sample size", stat.count);
        metric("Judge mean %", point(stat.mean * 100));
        metric("Judge SD (percentage points)", point(stat.deviation * 100));
        metric("Z-score", stat.z == null ? "N/A" : point(stat.z));
        metric("Reference mean %", point(stat.referenceMean * 100));
        metric("Reference SD", point(stat.referenceDeviation * 100));
        metric("Adjusted percentage", point(stat.adjusted * 100));
      }
      if (note?.note && revealPoints) {
        lines.push(practice ? "PRACTICE JUDGE NOTES" : "COMPETITION JUDGE NOTES");
        if (format === "txt") lines.push(...note.note.split(/\r?\n/).map(line => `  ${line}`));
        else lines.push(row(["Notes", note.note]));
      }
      lines.push(separator);
    });
    if (ranking && revealPoints) {
      lines.push("DIVISION RESULT");
      const summary = (label: string, value: number | null | undefined) => lines.push(format === "txt" ? pipeRow([label, point(value)]) : row([`${label}: ${point(value)}`]));
      if (competitor.scoring_format === "team") summary("Average normalized Technical %", ranking.technicalPercentage == null ? null : ranking.technicalPercentage * 100);
      summary("Technical component /70", ranking.scaled);
      summary("Average normalized Performance %", ranking.performancePercentage == null ? null : ranking.performancePercentage * 100);
      summary("Performance component /30", ranking.average);
      summary("Weighted Final /100", ranking.final);
      lines.push(separator);
    }
  });
  return lines.join("\r\n");
}
