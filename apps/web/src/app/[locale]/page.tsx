"use client";

import dynamic from "next/dynamic";
import { Suspense, useMemo, useCallback, useState, useEffect, useLayoutEffect, useRef, useDeferredValue, type ComponentProps } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useLocale } from "next-intl";
import { AlertTriangle, ArrowRight, Sparkles, X } from "lucide-react";
import { useRegistry } from "@/contexts/registry-context";
import { searchPrompts } from "@jeffreysprompts/core/search/engine";
import { Hero } from "@/components/Hero";
import { PromptGrid } from "@/components/PromptGrid";
import { CategoryFilter } from "@/components/CategoryFilter";
import { TagFilter } from "@/components/TagFilter";
import { SortSelector } from "@/components/SortSelector";
import { RatingFilter } from "@/components/RatingFilter";
import { ActiveFilterChips } from "@/components/ActiveFilterChips";
import { Button } from "@/components/ui/button";
import { ErrorBoundary } from "@/components/ui/error-boundary";
import { useFilterState } from "@/hooks/useFilterState";
import { useAllRatings } from "@/hooks/useAllRatings";
import { useFeaturedPrompts } from "@/hooks/useFeaturedPrompts";
import { FeaturedPromptsSection, ForYouPromptsSection } from "@/components/landing";
import { AnimatedSection } from "@/components/AnimatedSection";
import { ReferralQueryProcessor } from "@/components/referral/ReferralQueryProcessor";
import { localizeHref } from "@/i18n/config";
import { trackEvent } from "@/lib/analytics";
import { trackHistoryView } from "@/lib/history/client";
import { useAnnounceCount } from "@/hooks/useAnnounce";
import type { Prompt, PromptCategory } from "@jeffreysprompts/core/prompts/types";

const PromptDetailModal = dynamic(() => import("@/components/PromptDetailModal").then(mod => mod.PromptDetailModal), { ssr: false });
const Leaderboard = dynamic(() => import("@/components/ratings/Leaderboard").then(mod => mod.Leaderboard), { 
  ssr: true, 
  loading: () => <div className="h-[400px] animate-pulse bg-neutral-100 dark:bg-neutral-800 rounded-xl" /> 
});
const RecentlyViewedSidebar = dynamic(() => import("@/components/history/RecentlyViewedSidebar").then(mod => mod.RecentlyViewedSidebar), { 
  ssr: false, // Relies on client-side localStorage
  loading: () => <div className="h-[300px] animate-pulse bg-neutral-100 dark:bg-neutral-800 rounded-xl" /> 
});

function PromptGridFallback({ onRefresh }: { onRefresh: () => void }) {
  return (
    <div className="rounded-xl border border-destructive/20 bg-destructive/5 p-6 text-center">
      <div className="flex items-center justify-center gap-2 text-destructive mb-2">
        <AlertTriangle className="h-5 w-5" />
        <span className="font-medium">Something went wrong loading prompts.</span>
      </div>
      <p className="text-sm text-muted-foreground mb-4">
        Try refreshing the page to reload the prompt list.
      </p>
      <Button variant="outline" size="sm" onClick={onRefresh}>
        Refresh
      </Button>
    </div>
  );
}

const PAGE_SIZE = 48;

function BrowsePromptGrid({ prompts, ...props }: ComponentProps<typeof PromptGrid>) {
  const [limit, setLimit] = useState(PAGE_SIZE);
  const visible = useMemo(() => prompts.slice(0, limit), [prompts, limit]);
  return (
    <>
      <PromptGrid prompts={visible} {...props} />
      {prompts.length > PAGE_SIZE && (
        <div className="mt-8 flex flex-col items-center gap-3">
          <p className="text-sm text-muted-foreground" role="status">
            Showing {visible.length} of {prompts.length} prompts
          </p>
          {limit < prompts.length && (
            <Button variant="outline" onClick={() => setLimit((count) => count + PAGE_SIZE)}>
              Show more prompts
            </Button>
          )}
        </div>
      )}
    </>
  );
}

const NO_ADDRESS = new URLSearchParams();

function HomeContent({ address }: { address: URLSearchParams | null }) {
  const locale = useLocale();
  const { prompts, categories, tags, promptsMap, scorerIndex } = useRegistry();
  const { filters, setQuery, setCategory, setTags, setSortBy, setMinRating, clearFilters, hasActiveFilters } =
    useFilterState(address ?? NO_ADDRESS);
  const { summaries: ratingSummaries, loading: ratingsLoading } = useAllRatings();
  const deferredQuery = useDeferredValue(filters.query);

  // Modal state for viewing prompt details
  const [selectedPrompt, setSelectedPrompt] = useState<Prompt | null>(null);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const modalCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previousFiltersRef = useRef<{
    query: string;
    category: PromptCategory | null;
    tags: string[];
  } | null>(null);

  // Screen reader announcements for filter results
  const announceResults = useAnnounceCount();

  // Shared search results to avoid calling searchPrompts multiple times per render
  const baseSearchResults = useMemo(() => {
    if (!deferredQuery.trim()) return null;
    // An unbounded limit selects the scorer’s full-sort path instead of inserting each match into a top-K list.
    return searchPrompts(deferredQuery.trim(), { limit: Infinity, promptsMap, scorerIndex }).map((r) => r.prompt);
  }, [deferredQuery, promptsMap, scorerIndex]);

  // Published curation takes precedence over the embedded discovery defaults.
  const featuredPrompts = useFeaturedPrompts(prompts);

  const featuredPromptIds = useMemo(() => new Set(featuredPrompts.map((prompt) => prompt.id)), [featuredPrompts]);

  // Counts respect every active filter except the facet being counted.
  // Keep the relevance order from search when no explicit sort is requested.
  const { filteredPrompts, categoryCounts, tagCounts } = useMemo(() => {
    const categoryCounts = Object.create(null) as Record<PromptCategory, number>;
    const tagCounts = Object.create(null) as Record<string, number>;
    const filteredPrompts: Prompt[] = [];

    for (const prompt of baseSearchResults ?? prompts) {
      const rating = ratingSummaries[prompt.id];
      if (filters.minRating > 0 && (!rating?.total || rating.approvalRate < filters.minRating)) continue;

      const matchesCategory = !filters.category || prompt.category === filters.category;
      const matchesTags = !filters.tags.length || filters.tags.some((tag) => prompt.tags.includes(tag));
      if (matchesTags) categoryCounts[prompt.category] = (categoryCounts[prompt.category] ?? 0) + 1;
      if (matchesCategory) {
        for (const tag of prompt.tags) tagCounts[tag] = (tagCounts[tag] ?? 0) + 1;
      }
      // Unfiltered landing pages already show these cards in the featured section.
      if (matchesCategory && matchesTags && (hasActiveFilters || !featuredPromptIds.has(prompt.id))) {
        filteredPrompts.push(prompt);
      }
    }

    if (filters.sortBy === "newest") {
      filteredPrompts.sort((a, b) => (b.updatedAt ?? b.created).localeCompare(a.updatedAt ?? a.created));
    } else if (filters.sortBy === "rating" || filters.sortBy === "votes") {
      filteredPrompts.sort((a, b) => {
        const first = ratingSummaries[a.id];
        const second = ratingSummaries[b.id];
        if (filters.sortBy === "rating") {
          const approval = (second?.approvalRate ?? 0) - (first?.approvalRate ?? 0);
          if (approval) return approval;
        }
        return (second?.total ?? 0) - (first?.total ?? 0);
      });
    }

    return { filteredPrompts, categoryCounts, tagCounts };
  }, [baseSearchResults, prompts, ratingSummaries, filters, hasActiveFilters, featuredPromptIds]);

  // Count active filters for badge
  const filterCount = useMemo(() => {
    let count = 0;
    if (filters.query) count++;
    if (filters.category) count++;
    if (filters.minRating > 0) count++;
    if (filters.sortBy !== "default") count++;
    count += filters.tags.length;
    return count;
  }, [filters.category, filters.minRating, filters.query, filters.sortBy, filters.tags.length]);

  const handlePromptClick = useCallback((prompt: Prompt) => {
    if (modalCloseTimerRef.current) {
      clearTimeout(modalCloseTimerRef.current);
      modalCloseTimerRef.current = null;
    }
    setSelectedPrompt(prompt);
    setIsModalOpen(true);
  }, []);

  const handleModalClose = useCallback(() => {
    setIsModalOpen(false);
    // Delay clearing selected prompt for exit animation
    if (modalCloseTimerRef.current) {
      clearTimeout(modalCloseTimerRef.current);
    }
    modalCloseTimerRef.current = setTimeout(() => {
      setSelectedPrompt(null);
      modalCloseTimerRef.current = null;
    }, 200);
  }, []);

  useEffect(() => {
    return () => {
      if (modalCloseTimerRef.current) {
        clearTimeout(modalCloseTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    // Filters that came with the address are not a change the visitor made.
    if (!address) return;
    if (!previousFiltersRef.current) {
      previousFiltersRef.current = filters;
      return;
    }

    const previous = previousFiltersRef.current;
    const categoryChanged = previous.category !== filters.category;
    const tagsChanged = previous.tags.join(",") !== filters.tags.join(",");
    const queryChanged = previous.query !== filters.query;

    if (categoryChanged || tagsChanged) {
      trackEvent("filter_apply", {
        category: filters.category ?? "all",
        tags: filters.tags.join(","),
        source: "browse",
      });
    }

    if (queryChanged && filters.query.trim()) {
      trackHistoryView({ resourceType: "search", searchQuery: filters.query.trim(), source: "browse" });
    }

    previousFiltersRef.current = filters;
  }, [address, filters]);

  const lastSearch = useRef("");
  useEffect(() => {
    // Wait for the displayed results to catch up with the URL before counting a search.
    if (filters.query !== deferredQuery) return;
    const query = deferredQuery.trim();
    if (lastSearch.current === query) return;
    lastSearch.current = query;
    if (query) trackEvent("search", { queryLength: query.length, resultCount: filteredPrompts.length, source: "browse" });
  }, [filters.query, deferredQuery, filteredPrompts.length]);

  // Announce filtered results count to screen readers
  useEffect(() => {
    // Only announce when filters are active (not on initial load)
    if (hasActiveFilters) {
      announceResults(filteredPrompts.length, "prompt", "prompts");
    }
  }, [filteredPrompts.length, hasActiveFilters, announceResults]);

  const handleRefresh = useCallback(() => {
    if (typeof window !== "undefined") {
      window.location.reload();
    }
  }, []);

  const handleCategorySelect = useCallback((category: PromptCategory | null) => {
    setCategory(category);
    if (category) {
      document.getElementById("prompts-section")?.scrollIntoView({ behavior: "smooth" });
    }
  }, [setCategory]);

  const handleSearch = useCallback((query: string) => {
    setQuery(query);
    if (query.trim()) {
      document.getElementById("prompts-section")?.scrollIntoView({ behavior: "smooth" });
    }
  }, [setQuery]);

  return (
    <div className="min-h-screen bg-neutral-50 dark:bg-neutral-950">
      {/* Hero Section */}
      <Hero
        promptCount={prompts.length}
        categoryCount={categories.length}
        categories={categories}
        query={filters.query}
        onSearch={handleSearch}
        onCategorySelect={handleCategorySelect}
        selectedCategory={filters.category}
      />

      {/* Featured Prompts Section - Hide when filtering */}
      {!hasActiveFilters && (
        <ErrorBoundary variant="inline">
          <FeaturedPromptsSection
            prompts={featuredPrompts}
            totalCount={prompts.length}
            onPromptClick={handlePromptClick}
            ratingSummaries={ratingSummaries}
          />
        </ErrorBoundary>
      )}

      {/* For You Section - Hide when filtering */}
      {!hasActiveFilters && (
        <ErrorBoundary variant="inline">
          <ForYouPromptsSection
            prompts={prompts}
            onPromptClick={handlePromptClick}
            ratingSummaries={ratingSummaries}
          />
        </ErrorBoundary>
      )}

      {/* Visual separator between Featured and Browse - Hide when filtering */}
      {!hasActiveFilters && (
        <div className="h-px bg-gradient-to-r from-transparent via-neutral-300 dark:via-neutral-700 to-transparent" />
      )}

      {/* Browse All Prompts Section */}
      <main id="prompts-section" className="container-wide px-4 sm:px-6 lg:px-8 py-12 overflow-x-hidden">
        {/* Section Header */}
        <AnimatedSection variant="fadeUp" delay={0.1} className="mb-8">
          <h2 className="text-xl font-semibold text-neutral-900 dark:text-white mb-2">
            Browse All Prompts
          </h2>
          <p className="text-sm text-neutral-500 dark:text-neutral-400">
            Use filters to find exactly what you need
          </p>
        </AnimatedSection>

        {/* Filters Section */}
        <div className="mb-8 space-y-4">
          <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-4">
            {/* Category Filter */}
            <CategoryFilter
              categories={categories}
              selected={filters.category}
              onChange={setCategory}
              counts={categoryCounts}
            />

            <div className="flex flex-wrap items-center gap-2">
              {/* Rating filter: without a single rating it could only empty the list */}
              {(filters.minRating > 0 || Object.keys(ratingSummaries).length > 0) && (
                <RatingFilter
                  value={filters.minRating}
                  onChange={setMinRating}
                  disabled={ratingsLoading}
                  className="w-full sm:w-[140px]"
                />
              )}

              {/* Sort selector */}
              <SortSelector
                value={filters.sortBy}
                onChange={setSortBy}
                disabled={ratingsLoading}
                className="w-full sm:w-[160px]"
              />

              {/* Clear all filters */}
              <Button
                variant="ghost"
                size="sm"
                onClick={clearFilters}
                disabled={!hasActiveFilters}
                aria-label={hasActiveFilters ? `Clear all ${filterCount} active filters` : "No active filters to clear"}
                className={
                  hasActiveFilters
                    ? "h-8 px-3 text-sm font-medium text-neutral-700 dark:text-neutral-300 hover:text-neutral-900 dark:hover:text-white"
                    : "h-8 px-3 text-sm font-medium text-neutral-400 dark:text-neutral-600 cursor-not-allowed opacity-50"
                }
              >
                <X className="w-3.5 h-3.5 mr-1.5" />
                Clear filters
                {hasActiveFilters && (
                  <span className="ml-1.5 text-xs bg-neutral-200 dark:bg-neutral-700 px-1.5 py-0.5 rounded-full">
                    {filterCount}
                  </span>
                )}
              </Button>
            </div>
          </div>

          {/* Tag Filter */}
          <TagFilter
            tags={tags}
            selected={filters.tags}
            onChange={setTags}
            counts={tagCounts}
            maxVisible={12}
          />
        </div>

        {/* Active Filter Chips */}
        <ActiveFilterChips
          query={filters.query}
          category={filters.category}
          tags={filters.tags}
          onRemoveQuery={() => setQuery("")}
          onRemoveCategory={() => setCategory(null)}
          onRemoveTag={(tag) => setTags(filters.tags.filter((t) => t !== tag))}
          onClearAll={clearFilters}
        />

        <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_320px]">
          <div>
            {/* Results count - contextual based on active filters */}
            <div className="flex items-center justify-between mb-8">
              <div>
                {hasActiveFilters ? (
                  <>
                    <h3 className="text-lg font-semibold text-neutral-900 dark:text-white">
                      {filters.category ? (
                        <span className="capitalize">{filters.category}</span>
                      ) : filters.query ? (
                        "Search Results"
                      ) : (
                        "Filtered Results"
                      )}
                    </h3>
                    <p className="text-sm text-neutral-500 dark:text-neutral-400 mt-1">
                      {filteredPrompts.length} prompt{filteredPrompts.length !== 1 ? "s" : ""}
                      {filters.category && ` in ${filters.category}`}
                      {filters.query && ` matching "${filters.query}"`}
                      {filters.tags.length > 0 && ` with tags: ${filters.tags.join(", ")}`}
                      {filters.minRating > 0 && ` with ${filters.minRating}%+ approval`}
                    </p>
                  </>
                ) : (
                  <p className="text-sm text-neutral-500 dark:text-neutral-400">
                    {filteredPrompts.length === 0 && featuredPrompts.length > 0
                      ? "All prompts are featured above"
                      : `${filteredPrompts.length} prompt${filteredPrompts.length === 1 ? "" : "s"} to browse`}
                  </p>
                )}
              </div>
            </div>

            {/* Prompt Grid */}
            <ErrorBoundary fallback={<PromptGridFallback onRefresh={handleRefresh} />}>
              {(hasActiveFilters || filteredPrompts.length > 0 || !featuredPrompts.length) && (
                <BrowsePromptGrid
                  key={JSON.stringify([deferredQuery, filters.category, filters.tags, filters.minRating, filters.sortBy])}
                  prompts={filteredPrompts}
                  ratingSummaries={ratingSummaries}
                  onPromptClick={handlePromptClick}
                />
              )}
            </ErrorBoundary>
          </div>

          <div className="lg:pt-12 space-y-8">
            {/* What Premium adds */}
            <section className="rounded-xl border border-indigo-200 bg-indigo-50/70 p-5 dark:border-indigo-800/60 dark:bg-indigo-950/30">
              <h3 className="text-base font-semibold text-neutral-900 dark:text-white">
                More than 80 prompts beyond these
              </h3>
              <p className="mt-2 text-sm text-neutral-600 dark:text-neutral-400">
                Premium packs for engineering, agent workflows, data pipelines, docs, UX and search.
                $10 a month, with a 30-day money-back guarantee.
              </p>
              <a
                href="https://pro.jeffreysprompts.com"
                className="mt-3 inline-flex items-center gap-1 text-sm font-medium text-indigo-700 hover:underline dark:text-indigo-300"
              >
                See what is in the packs
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </a>
            </section>

            <Leaderboard
              limit={5}
              minVotes={1}
              onPromptClick={handlePromptClick}
            />

            <RecentlyViewedSidebar />
          </div>
        </div>
      </main>

      {/* Minimal Footer */}
      <footer className="border-t border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900 overflow-x-hidden">
        <div className="container-wide px-4 sm:px-6 lg:px-8 py-8">
          <div className="flex flex-col sm:flex-row items-center justify-between gap-6">
            {/* Brand & Links */}
            <div className="flex flex-col sm:flex-row items-center gap-4 sm:gap-6 text-sm text-neutral-600 dark:text-neutral-400">
              <span className="font-medium text-neutral-900 dark:text-white">Jeffrey&apos;s Prompts</span>
              <a
                href="https://github.com/Dicklesworthstone/jeffreysprompts.com"
                target="_blank"
                rel="noopener noreferrer"
                className="hover:text-neutral-900 dark:hover:text-white transition-colors"
              >
                GitHub
              </a>
              <Link href={localizeHref(locale, "/help")} className="hover:text-neutral-900 dark:hover:text-white transition-colors">
                Help
              </Link>
              <Link href={localizeHref(locale, "/contribute")} className="hover:text-neutral-900 dark:hover:text-white transition-colors">
                Contribute
              </Link>
            </div>

            {/* Pro Badge (subtle) */}
            <a
              href="https://pro.jeffreysprompts.com"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-medium bg-indigo-100 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-200 dark:hover:bg-indigo-900/50 transition-colors"
            >
              <Sparkles className="w-3 h-3" />
              Try Pro
            </a>
          </div>

          {/* Copyright */}
          <div className="mt-6 pt-6 border-t border-neutral-200 dark:border-neutral-800 text-center text-xs text-neutral-500 dark:text-neutral-500">
            Free and open-source. Made by{" "}
            <a
              href="https://twitter.com/doodlestein"
              target="_blank"
              rel="noopener noreferrer"
              className="text-indigo-600 dark:text-indigo-400 hover:underline"
            >
              @doodlestein
            </a>
          </div>
        </div>
      </footer>

      {/* Prompt Detail Modal */}
      <PromptDetailModal
        prompt={selectedPrompt ? (promptsMap.get(selectedPrompt.id) ?? selectedPrompt) : null}
        open={isModalOpen}
        onClose={handleModalClose}
      />
    </div>
  );
}

function AddressReader({ onChange }: { onChange: (address: URLSearchParams) => void }) {
  const address = useSearchParams();
  useLayoutEffect(() => onChange(address), [address, onChange]);
  return null;
}

export default function Home() {
  // The page is built before anyone's address is known, and whatever reads the address is
  // left out of the HTML. So only parts that draw nothing do that, and the prompts are there
  // for everyone, search engines included, before any script runs.
  const [address, setAddress] = useState<URLSearchParams | null>(null);
  return (
    <>
      <HomeContent address={address} />
      <Suspense fallback={null}>
        <AddressReader onChange={setAddress} />
        <ReferralQueryProcessor />
      </Suspense>
    </>
  );
}
