import { handbooksForProfile } from "@/lib/handbook-access";
import { failure, HttpError, identity } from "@/lib/server";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const dynamic = "force-dynamic";

const handbookSources = {
  technical: {
    title: "Technical Handbook",
    directUrl: "https://docs.google.com/spreadsheets/d/1j2lmUFI7mbh29afxHwZxOXDy9lEWbj3Y8_eoK4pMvQE/edit?gid=0#gid=0",
    embedUrl: "https://docs.google.com/spreadsheets/d/1j2lmUFI7mbh29afxHwZxOXDy9lEWbj3Y8_eoK4pMvQE/preview?rm=minimal#gid=0",
  },
  "technical-card": {
    title: "Technical Judge Card",
    directUrl: "https://claude.ai/artifact/RwJK5mWJxSKjq3FrPZCvmX",
  },
  performance: {
    title: "Performance Handbook",
    directUrl: "https://docs.google.com/spreadsheets/d/1Fc4-lCVd-41fneLG4BWJ6ZVvl-a379orsRn7gmfAM8A/edit?gid=398159103#gid=398159103",
    embedUrl: "https://docs.google.com/spreadsheets/d/1Fc4-lCVd-41fneLG4BWJ6ZVvl-a379orsRn7gmfAM8A/preview?gid=398159103&rm=minimal",
  },
} as const;

export async function GET(req: Request) {
  try {
    const { profile } = await identity(req);
    const allowedHandbooks = handbooksForProfile(profile);
    if (!allowedHandbooks.length) {
      throw new HttpError("No handbook is available for this account.", 403);
    }
    const handbooks = await Promise.all(allowedHandbooks.map(async (key) => ({
      key, ...handbookSources[key],
      ...(key === "technical-card" ? { html: await readFile(join(process.cwd(), "lib", "handbooks", "technical-judge-card.html"), "utf8") } : {}),
    })));
    return Response.json(
      { handbooks },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return failure(error);
  }
}
