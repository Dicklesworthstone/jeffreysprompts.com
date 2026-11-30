import { createHash } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { getTrustedClientIp } from "@/lib/rate-limit";
import { RoadmapUnavailableError } from "./roadmap-repository";

export function getRoadmapVoteFingerprint(request: NextRequest): string {
  const userAgent = request.headers.get("user-agent")?.slice(0, 256) ?? "unknown";
  return createHash("sha256").update(`${getTrustedClientIp(request)}\n${userAgent}`).digest("hex");
}

export function withRoadmapStorage<T extends unknown[]>(handler: (...args: T) => Promise<NextResponse>) {
  return async (...args: T): Promise<NextResponse> => {
    try {
      return await handler(...args);
    } catch (error) {
      if (!(error instanceof RoadmapUnavailableError)) throw error;
      return NextResponse.json({ error: "roadmap_unavailable", message: error.message }, {
        status: 503, headers: { "Cache-Control": "no-store", "Retry-After": "60" },
      });
    }
  };
}
