import { z } from "zod";
import { failure, HttpError, identity } from "@/lib/server";
import { canViewOrganizerResults, profileCanScoreType } from "@/lib/access";
import { performanceHandbookSchema } from "@/lib/performance-handbook";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };
const fields = "content,revision,updated_at";

export async function GET(req: Request) {
  try {
    const { client, profile } = await identity(req);
    if (!profileCanScoreType(profile, "performance")) throw new HttpError("Performance Handbook access required", 403);
    const { data, error } = await client.from("performance_handbook").select(fields).eq("id", true).single();
    if (error) throw new Error(error.message);
    return Response.json({ handbook: data }, { headers });
  } catch (error) { return failure(error); }
}

export async function POST(req: Request) {
  try {
    const { client, profile } = await identity(req);
    if (!canViewOrganizerResults(profile)) throw new HttpError("Organizer access required", 403);
    const input = z.object({ content: performanceHandbookSchema, expectedRevision: z.number().int().positive() }).strict().parse(await req.json());
    const { data, error } = await client.from("performance_handbook").update({
      content: input.content, revision: input.expectedRevision + 1, updated_at: new Date().toISOString(),
    }).eq("id", true).eq("revision", input.expectedRevision).select(fields).maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) throw new HttpError("The handbook was updated in another session. Reload the saved version before publishing.", 409);
    return Response.json({ handbook: data }, { headers });
  } catch (error) { return failure(error); }
}
