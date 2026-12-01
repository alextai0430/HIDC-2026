import { z } from "zod";
import { identity, failure, HttpError } from "@/lib/server";
import { canViewOrganizerResults } from "@/lib/access";
import { requestHasPointAccess } from "@/lib/admin-unlock";
import { loadScoringConfiguration } from "@/lib/scoring-config";
import { stateSubmissionForProfile } from "@/lib/scoped";
import { rankGlobal, total } from "@/lib/scoring";
import type { Competitor, Submission, Snapshot } from "@/lib/model";

export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  try {
    const { client, profile } = await identity(req);
    const review = canViewOrganizerResults(profile);
    const points = requestHasPointAccess(req, profile.id);
    const mode = await client.from("competition_mode").select("practice,revision").single();
    if (mode.error) throw mode.error;
    const assignmentsResult = await client.from("division_judges").select("division,slot,user_id,scoring_type");
    if (assignmentsResult.error) throw assignmentsResult.error;
    const assignments = (assignmentsResult.data ?? []) as NonNullable<Snapshot["assignments"]>;
    const ownAssignments = assignments.filter(a => a.user_id === profile.id);
    const practicePoints = mode.data.practice && (review || ownAssignments.length > 0);
    const competitorResult = await client.from("competitors").select("*").eq("archived", false).order("position");
    if (competitorResult.error) throw competitorResult.error;
    const competitors = (competitorResult.data as Competitor[]).filter(c => review || ownAssignments.some(a => a.division === c.division)).map(c => ({ ...c, dq: false, status: "upcoming" as const }));
    let scores = client.from("practice_submissions").select("*");
    let feedback = client.from("practice_feedback").select("*").order("created_at", { ascending: false });
    const peerReview = !review && competitors.length > 0;
    if (!review) {
      scores = peerReview ? scores.in("competitor_id", competitors.map(c => c.id)) : scores.eq("user_id", profile.id);
      feedback = feedback.eq("user_id", profile.id);
    }
    const [saved, notes, config] = await Promise.all([scores, feedback, loadScoringConfiguration(client)]);
    if (saved.error) throw saved.error;
    if (notes.error) throw notes.error;
    const submissions = (saved.data as Submission[]).filter(s => competitors.some(c => c.id === s.competitor_id));
    const reviewAssignments = assignments.filter(a => review || ownAssignments.some(own => own.division === a.division));
    const reviewSubmissions = submissions.map(s => {
      const visible = stateSubmissionForProfile(profile, s, true, config.rules);
      if (!review && s.user_id !== profile.id && visible.team_score && "notes" in visible.team_score) {
        return { ...visible, team_score: { ...visible.team_score, notes: "" } };
      }
      return visible;
    });
    const reviewRankings = rankGlobal(competitors, submissions, config.rules, reviewAssignments);
    return Response.json({
      ...mode.data, viewerId: profile.id, competitors: review || mode.data.practice ? competitors : competitors.filter(c => submissions.some(s => s.competitor_id === c.id && s.user_id === profile.id)), assignments: review ? assignments : ownAssignments,
      practiceTotals: peerReview && mode.data.practice ? submissions.map(s => ({ competitor_id: s.competitor_id, slot: s.slot, scoring_type: s.scoring_type, total: total(s, config.rules) })) : [],
      practiceResults: peerReview && mode.data.practice ? reviewRankings.map(r => ({ competitor_id: r.competitor.id, rank: r.rank, final: r.final })) : [],
      review: { competitors, assignments: reviewAssignments, submissions: reviewSubmissions, rankings: reviewRankings },
      submissions: submissions.filter(s => review || s.user_id === profile.id).map(s => stateSubmissionForProfile(profile, s, points || practicePoints, config.rules)),
      rankings: review && points ? rankGlobal(competitors, submissions, config.rules, assignments) : [],
      feedback: notes.data, pointAccess: points,
      ...(points || practicePoints ? { scoringRules: config.rules } : {}),
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return failure(error); }
}
const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("mode"), practice: z.boolean() }),
  z.object({ action: z.literal("delete"), id: z.string().uuid(), confirmation: z.literal("DELETE PRACTICE") }),
  z.object({ action: z.literal("feedback"), user_id: z.string().uuid(), competitor_id: z.string().uuid().optional(), division: z.string().optional(), note: z.string().trim().min(1).max(4000) }),
]);
export async function POST(req: Request) {
  try {
    const { client, profile } = await identity(req);
    if (!canViewOrganizerResults(profile)) throw new HttpError("Organizer access required", 403);
    const action = actionSchema.parse(await req.json());
    if (action.action === "mode") {
      const result = await client.from("competition_mode").update({ practice: action.practice, revision: crypto.randomUUID() }).eq("id", true);
      if (result.error) throw result.error;
    } else if (action.action === "delete") {
      const result = await client.from("practice_submissions").delete().eq("id", action.id);
      if (result.error) throw result.error;
    } else {
      const { action: _, ...note } = action;
      const result = await client.from("practice_feedback").insert(note);
      if (result.error) throw result.error;
    }
    return Response.json({ ok: true });
  } catch (error) { return failure(error); }
}
