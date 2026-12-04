import { z } from "zod";
import { categories } from "./model";

const text = z.string().trim().min(1).max(4000);
export const performanceHandbookSchema = z.object({
  scale: text,
  guidance: text,
  criteria: z.array(z.object({
    name: z.string(),
    definition: text,
    notes: z.array(text).max(30),
    examples: z.array(z.object({ description: text, points: z.string().trim().min(1).max(80) }).strict()).max(40),
  }).strict()).length(categories.length).refine(rows => rows.every((row, index) => row.name === categories[index]), "Keep the six Performance categories in scoring order"),
}).strict();

export type PerformanceHandbookContent = z.infer<typeof performanceHandbookSchema>;
export type PerformanceHandbook = { content: PerformanceHandbookContent; revision: number; updated_at: string };
