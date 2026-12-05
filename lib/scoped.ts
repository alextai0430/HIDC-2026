import {
  categories,
  executionLabels,
  type Competitor,
  type Profile,
  type ScoringRules,
  type Submission,
} from "./model";
import { canManage, canViewOrganizerResults } from "./access";
import { eventScore, total, submissionMaximum, normalizedPercentage } from "./scoring";

export function ownSubmissions(profile: Profile, submissions: Submission[]) {
  return submissions.filter((s) => s.user_id === profile.id);
}

export function isPerformanceSubmission(submission: Submission) {
  return submission.scoring_type === "performance";
}

// Performance judges may see only their own live Performance score. Score
// Detailed results and exports remain protected by the organizer Show Points setting.
export function canViewOwnPerformancePoints(profile: Profile, submission: Submission) {
  return (profile.role === "performance_judge" || canViewOrganizerResults(profile)) &&
    submission.user_id === profile.id && isPerformanceSubmission(submission);
}

/**
 * Shape a submission for the authenticated state response. Performance Judges
 * may see their own category values; Technical Judges may see their own
 * Technical values for scoring. Other numeric values require organizer Show Points access.
 */
export function stateSubmissionForProfile(
  profile: Profile,
  submission: Submission,
  revealPoints: boolean,
  rules: ScoringRules,
  revealOwnTechnicalPoints = false,
  showOwnPoints = true,
): Submission {
  if (revealPoints) {
    const raw = total(submission, rules);
    const maximum = submissionMaximum(submission);
    return {
      ...submission,
      total: raw,
      score_maximum: maximum,
      normalized_percentage: normalizedPercentage(raw, maximum),
      ...(submission.team_score && "deductions" in submission.team_score ? {
        execution_multiplier: rules.executions[submission.team_score.execution],
        deduction_total: submission.team_score.deductions.reduce((sum, d) => sum + (rules.deductions[d] ?? 0), 0),
      } : {}),
      events: submission.events.map((event) => ({
        ...event,
        value: eventScore(event, rules),
      })),
    };
  }

  const ownPerformance = showOwnPoints && canViewOwnPerformancePoints(profile, submission);
  const ownTechnical = showOwnPoints && revealOwnTechnicalPoints && submission.user_id === profile.id && submission.scoring_type === "technical";
  const ownTeam = showOwnPoints && submission.user_id === profile.id && submission.scoring_type === "technical";
  return {
    ...submission,
    performance: ownPerformance ? submission.performance : [],
    events: ownTechnical
      ? submission.events.map((event) => ({ ...event, value: eventScore(event, rules) }))
      : submission.events.map(({ value: _value, ...event }) => event),
    total: ownPerformance || ownTechnical ? total(submission, rules) : undefined,
    team_score: ownTeam ? submission.team_score : undefined,
    score_maximum: ownPerformance || ownTeam ? submissionMaximum(submission) : undefined,
    normalized_percentage: undefined,
    execution_multiplier: undefined,
    deduction_total: undefined,
  };
}

export function detailSubmissions(profile: Profile, submissions: Submission[]) {
  return canManage(profile)
    ? submissions
    : ownSubmissions(profile, submissions);
}

export function detailExportRows(
  profile: Profile,
  submissions: Submission[],
  competitors: Competitor[],
  revealPoints = false,
  profiles: Profile[] = [],
) {
  return detailSubmissions(profile, submissions).map((s) => ({
    Competitor: competitors.find((c) => c.id === s.competitor_id)?.name,
    Judge: `Judge ${s.slot}`,
    Scoring: s.scoring_type ?? "Unknown",
    Status: s.finished ? "Submitted" : "Draft",
    DQ: s.dq,
    Updated: s.updated_at,
    Events: JSON.stringify(
      s.events.map((e) => ({
        ...(revealPoints && e.value !== undefined ? e : {
          id: e.id,
          trick: e.trick,
          level: e.level,
          features: e.features,
          at: e.at,
        }),
        execution: executionLabels[e.execution ?? "E0"],
      })),
    ),
    ...(revealPoints
      ? { Total: s.total, Performance: s.performance.join(" / ") }
      : {}),
  }));
}

export function personalScoreExportRows(
  profile: Profile,
  submissions: Submission[],
  competitors: Competitor[],
  revealPoints = false,
) {
  return ownSubmissions(profile, submissions).map((s) => {
    const type = s.scoring_type;
    return {
      Competitor: competitors.find((c) => c.id === s.competitor_id)?.name,
      Status: s.finished ? "Submitted" : "Draft",
      Total: revealPoints ? s.total ?? "—" : "***",
      ...(type === "technical"
        ? {
            Events: JSON.stringify(
              s.events.map((e) => ({
                trick: e.trick,
                level: e.level,
                features: e.features,
                execution: executionLabels[e.execution ?? "E0"],
                at: e.at,
                points: revealPoints ? e.value ?? "—" : "***",
              })),
            ),
          }
        : type === "performance"
          ? Object.fromEntries(categories.map((c, i) => [c, revealPoints ? s.performance[i] : "***"]))
          : {}),
    };
  });
}
