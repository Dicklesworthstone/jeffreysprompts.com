import { z } from "zod";

// Browser-safe response contract. Queue previews intentionally omit customer
// identities, ticket access tokens, review bodies and moderation notes.
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const timestamp = z.iso.datetime();
const reportCounts = z.object({
  pending: count, reviewed: count, actioned: count, dismissed: count,
});
const supportCounts = z.object({
  open: count, pending: count, resolved: count, closed: count,
});

function source<T extends z.ZodType>(data: T) {
  return z.discriminatedUnion("status", [
    z.object({ status: z.literal("available"), data }),
    z.object({ status: z.literal("unavailable"), data: z.null() }),
  ]);
}

export const adminDashboardSchema = z.object({
  status: z.enum(["ok", "degraded"]),
  generatedAt: timestamp,
  catalog: z.object({ prompts: count, bundles: count, workflows: count }),
  queues: z.object({
    reports: source(z.object({
      counts: reportCounts,
      recent: z.array(z.object({
        id: z.string().min(1),
        title: z.string(),
        contentType: z.string().min(1),
        reason: z.string(),
        priority: z.enum(["critical", "high", "medium", "low"]),
        createdAt: timestamp,
      })).max(5),
    })),
    reviews: source(z.object({
      pending: count,
      oldest: z.array(z.object({
        contentId: z.string().min(1),
        contentType: z.string().min(1),
        title: z.string(),
        reportedAt: timestamp,
      })).max(5),
    })),
    support: source(z.object({
      counts: supportCounts,
      recent: z.array(z.object({
        ticketNumber: z.string().min(1),
        subject: z.string(),
        status: z.enum(["open", "pending", "resolved", "closed"]),
        priority: z.enum(["low", "normal", "high", "urgent"]),
        updatedAt: timestamp,
      })).max(5),
    })),
  }),
});

export type AdminDashboardData = z.infer<typeof adminDashboardSchema>;
export type DashboardSource<T> =
  | { status: "available"; data: T }
  | { status: "unavailable"; data: null };
