import { test } from "node:test";
import assert from "node:assert/strict";
import { practicePicker } from "../lib/practice-picker";
import type { Competitor, Snapshot } from "../lib/model";

test("practice selectors filter by the judge's role, division, and competitor order", () => {
  const competitors: Competitor[] = [
    { id: "1", name: "One", division: "Team", position: 2, status: "locked", dq: false, archived: false, scoring_format: "team" },
    { id: "2", name: "Two", division: "Team", position: 1, status: "upcoming", dq: false, archived: false, scoring_format: "team" },
    { id: "3", name: "Three", division: "Open", position: 1, status: "upcoming", dq: false, archived: false, scoring_format: "solo" },
    { id: "4", name: "Four", division: "Unassigned", position: 1, status: "upcoming", dq: false, archived: false },
    { id: "5", name: "Archived", division: "Team", position: 3, status: "locked", dq: false, archived: true },
  ];
  const assignments: NonNullable<Snapshot["assignments"]> = [
    { division: "Team", slot: 1, user_id: "alex", scoring_type: "technical" },
    { division: "Open", slot: 2, user_id: "alex", scoring_type: "performance" },
    { division: "Unassigned", slot: 1, user_id: "other", scoring_type: "technical" },
  ];
  const technical = practicePicker(competitors, assignments, "alex", "technical", null, "Open");
  assert.deepEqual(technical.divisions, ["Team"]);
  assert.deepEqual(technical.options.map(c => c.id), ["2", "1"]);
  const performance = practicePicker(competitors, assignments, "alex", "performance", "1", "Team");
  assert.equal(performance.selected, undefined);
  assert.equal(performance.division, "Open");
  assert.deepEqual(performance.options.map(c => c.id), ["3"]);
  assert.equal(practicePicker(competitors, assignments, "alex", "technical", "2", "Open").selected?.id, "2");
});
