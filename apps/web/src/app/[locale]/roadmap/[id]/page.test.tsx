import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createUserIdCookieValue } from "@/lib/user-id";
import { submitFeature, voteForFeature } from "@/lib/roadmap/roadmap-store";
import FeatureDetailPage from "./page";

const cookie = vi.hoisted(() => ({ value: undefined as string | undefined }));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: () => cookie.value === undefined ? undefined : { value: cookie.value },
  }),
}));

vi.mock("./FeatureCommentForm", () => ({ FeatureCommentForm: () => null }));

vi.mock("./FeatureVotePanel", () => ({
  FeatureVotePanel: ({ initialHasVoted }: { initialHasVoted: boolean }) => (
    <span>{initialHasVoted ? "Your vote is recorded" : "No personal vote"}</span>
  ),
}));

describe("public roadmap detail during identity outages", () => {
  beforeEach(() => {
    cookie.value = undefined;
    delete (globalThis as unknown as Record<string, unknown>).__jfp_roadmap_store__;
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("JFP_USER_ID_SECRET", undefined);
    vi.stubEnv("JFP_ANON_ID_SECRET", undefined);
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "jeffreysprompts.com");
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([undefined, "visitor.public-hostname-signature"])(
    "keeps public feature details readable with cookie %j and no signing configuration",
    async (value) => {
      cookie.value = value;
      const feature = submitFeature({
        title: "Readable public feature",
        description: "Public feature details should remain readable during identity outages.",
      });
      const page = await FeatureDetailPage({
        params: Promise.resolve({ locale: "en", id: feature.id }),
      });
      render(page);
      expect(screen.getByRole("heading", { name: feature.title })).toBeInTheDocument();
      expect(screen.getByText(feature.description)).toBeInTheDocument();
      expect(screen.getByText("No personal vote")).toBeInTheDocument();
    }
  );

  it("preserves the owner's voting state with a configured private key", async () => {
    vi.stubEnv("JFP_USER_ID_SECRET", "test-private-roadmap-page-key");
    const feature = submitFeature({
      title: "A feature with my vote",
      description: "Authenticated voting state is preserved for configured deployments.",
    });
    voteForFeature(feature.id, "visitor");
    cookie.value = createUserIdCookieValue("visitor");
    render(await FeatureDetailPage({
      params: Promise.resolve({ locale: "en", id: feature.id }),
    }));
    expect(screen.getByText("Your vote is recorded")).toBeInTheDocument();
  });
});
