import type { Competitor, Snapshot } from "./model";

export function practicePicker(
  competitors: Competitor[],
  assignments: NonNullable<Snapshot["assignments"]>,
  userId: string | undefined,
  scoringType: "technical" | "performance",
  selectedId: string | null,
  selectedDivision: string,
) {
  const divisions = [...new Set(assignments.filter(a => a.user_id === userId && a.scoring_type === scoringType).map(a => a.division))].sort();
  const eligible = competitors.filter(c => !c.archived && divisions.includes(c.division));
  const selected = eligible.find(c => c.id === selectedId);
  const division = selected?.division ?? (divisions.includes(selectedDivision) ? selectedDivision : divisions[0] ?? "");
  return { divisions, eligible, selected, division, options: eligible.filter(c => c.division === division).sort((a, b) => a.position - b.position) };
}
