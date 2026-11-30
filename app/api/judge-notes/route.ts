import { z } from "zod";
import { identity, failure, HttpError } from "@/lib/server";
import { canViewOrganizerResults } from "@/lib/access";

export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  try {
    const { client, profile } = await identity(req);
    const practice = new URL(req.url).searchParams.get("practice") === "true";
    let query = client.from("judge_notes").select("competitor_id,user_id,practice,scoring_type,roster_order,note,revision").eq("practice", practice);
    if (!canViewOrganizerResults(profile)) query = query.eq("user_id", profile.id);
    const { data, error } = await query;
    if (error) throw error;
    return Response.json({ notes: data ?? [] }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return failure(error); }
}
export async function POST(req: Request) {
  try {
    const { client, profile } = await identity(req);
    if (!profile.active || (!["technical_judge", "performance_judge"].includes(profile.role) && !canViewOrganizerResults(profile))) throw new HttpError("Only assigned judges can edit their own notes", 403);
    const input = z.object({
      competitor_id: z.string().uuid(), practice: z.boolean(), mode_revision: z.string().uuid(),
      note: z.string().max(8000), expected_revision: z.number().int().nonnegative(),
    }).strict().parse(await req.json());
    const { data, error } = await client.rpc("save_judge_note", {
      p_user: profile.id, p_competitor: input.competitor_id, p_practice: input.practice,
      p_mode_revision: input.mode_revision, p_note: input.note, p_expected_revision: input.expected_revision,
    });
    if (error) throw new Error(error.message);
    return Response.json({ note: data }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return failure(error); }
}
