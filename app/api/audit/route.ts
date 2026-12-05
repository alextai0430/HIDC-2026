import { identity, failure } from "@/lib/server";
import { canViewOrganizerResults } from "@/lib/access";
import { sanitizeAuditRows } from "@/lib/audit";
import { requestHasPointAccess } from "@/lib/point-visibility";
export async function GET(req: Request) {
  try {
    const { client, profile } = await identity(req);
    if (!canViewOrganizerResults(profile)) throw new Error("Organizer results access required");
    if (!requestHasPointAccess(req))
      throw new Error("Turn on Show Points to view score audit data.");
    const before = new URL(req.url).searchParams.get("before");
    if (!before || !/^\d+$/.test(before))
      throw new Error("Invalid audit cursor");
    const { data, error } = await client
      .from("audit")
      .select("*")
      .lt("id", before)
      .order("id", { ascending: false })
      .limit(250);
    if (error) throw new Error(error.message);
    return Response.json(sanitizeAuditRows(data ?? []), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (e) {
    return failure(e);
  }
}
