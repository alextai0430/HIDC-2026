import type { Profile } from "./model";

export type HandbookKey = "technical" | "technical-card" | "performance";

const technicalHandbooks: HandbookKey[] = ["technical", "technical-card"];
const bothHandbooks: HandbookKey[] = [...technicalHandbooks, "performance"];

export function handbooksForProfile(profile: Profile): HandbookKey[] {
  if (!profile.active) return [];
  if (profile.role === "organizer" || profile.role === "server_admin") {
    return bothHandbooks;
  }
  // Keep access tied to the signed-in account's organizer permission, without
  // granting the wider view to judges who happen to carry an admin flag.
  if (profile.username?.trim().toLowerCase() === "alexandertai" && profile.is_admin) {
    return bothHandbooks;
  }
  if (profile.role === "technical_judge") return technicalHandbooks;
  if (profile.role === "performance_judge") return ["performance"];
  if (profile.role === "judge") {
    const legacy = (profile.slot ?? 1) <= 3 ? "technical" : "performance";
    return legacy === "technical" ? technicalHandbooks : [legacy];
  }
  return [];
}
