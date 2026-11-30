import { z } from "zod";
import { deductions, executionOptions } from "./model";

export const teamScoreSchema = z.object({
  difficulty: z.number().finite().min(0),
  maximum: z.number().finite().positive(),
  execution: z.enum(executionOptions),
  deductions: z.array(z.enum(deductions as [string, ...string[]])),
  notes: z.string().max(4000),
}).strict().refine(score => score.difficulty <= score.maximum, {
  message: "Difficulty must be between zero and the saved maximum.",
  path: ["difficulty"],
});
