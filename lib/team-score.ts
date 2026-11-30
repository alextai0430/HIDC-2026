import { z } from "zod";
import { TEAM_SCORE_MAXIMUM } from "./model";

export const teamScoreSchema = z.object({
  difficulty: z.number().finite().min(0).max(TEAM_SCORE_MAXIMUM),
  execution: z.number().finite().min(0).max(TEAM_SCORE_MAXIMUM),
  // The maximum is fixed by the rubric, never set by the judge.
  maximum: z.literal(TEAM_SCORE_MAXIMUM).default(TEAM_SCORE_MAXIMUM),
}).strict();
