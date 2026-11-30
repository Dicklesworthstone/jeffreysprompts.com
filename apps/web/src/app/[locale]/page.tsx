"use client";

import dynamic from "next/dynamic";
import { Suspense, useMemo, useCallback, useState, useEffect, useRef, useDeferredValue } from "react";
import Link from "next/link";
import { useLocale } from "next-intl";
import { AlertTriangle, Sparkles, X } from "lucide-react";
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

function HomeContent() {
  const locale = useLocale();
  const { prompts, categories, tags, promptsMap, scorerIndex } = useRegistry();
  const { filters, setQuery, setCategory, setTags, setSortBy, setMinRating, clearFilters, hasActiveFilters } =
    useFilterState();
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
    return searchPrompts(deferredQuery.trim(), { limit: 500, promptsMap, scorerIndex }).map((r) => r.prompt);
  }, [deferredQuery, promptsMap, scorerIndex]);

  // Compute category and tag counts in a single pass based on current filters
  const { categoryCounts, tagCounts } = useMemo(() => {
    const categories: Record<PromptCategory, number> = {} as Record<PromptCategory, number>;
    const tagsMap: Record<string, number> = {};
    
    const results = baseSearchResults ?? prompts;
    
    // For category counts, we apply tag filters but ignore the category filter itself
    const hasTags = filters.tags.length > 0;
    
    for (let i = 0; i < results.length; i++) {
      const prompt = results[i];
      
      // Determine if this prompt matches tag filters (for category counts)
      const matchesTags = !hasTags || filters.tags.some(t => prompt.tags.includes(t));
      if (matchesTags) {
        categories[prompt.category] = (categories[prompt.category] ?? 0) + 1;
      }
      
      // Determine if this prompt matches category filters (for tag counts)
      const matchesCategory = !filters.category || prompt.category === filters.category;
      if (matchesCategory) {
        for (let j = 0; j < prompt.tags.length; j++) {
          const tag = prompt.tags[j];
          tagsMap[tag] = (tagsMap[tag] ?? 0) + 1;
        }
      }
    }
    
    return { categoryCounts: categories, tagCounts: tagsMap };
  }, [baseSearchResults, filters.tags, filters.category, prompts]);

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

  // Get featured prompts (featured first, then by creation date)
  const featuredPrompts = useMemo(() => {
    const featured = prompts.filter((p) => p.featured);
    if (featured.length >= 6) return featured.slice(0, 6);
    // Fill with non-featured prompts if not enough featured
    const nonFeatured = prompts.filter((p) => !p.featured);
    return [...featured, ...nonFeatured].slice(0, 6);
  }, [prompts]);

  const featuredPromptIds = useMemo(() => new Set(featuredPrompts.map(p => p.id)), [featuredPrompts]);

  // Filter and sort prompts based on search, category, tags, and sort option
  const filteredPrompts = useMemo(() => {
    let results: Prompt[];

    if (baseSearchResults) {
      results = baseSearchResults;
      if (filters.category) {
        results = results.filter((p) => p.category === filters.category);
      }
      if (filters.tags.length > 0) {
        results = results.filter((p) =>
          filters.tags.some((tag) => p.tags.includes(tag))
        );
      }
      results = results.slice(0, 40);
    } else {
      // Exclude featured prompts from the main grid if no filters are active to avoid duplication
      const baseResults = hasActiveFilters 
        ? prompts 
        : prompts.filter(p => !featuredPromptIds.has(p.id));

      results = baseResults;

      if (filters.category) {
        results = results.filter((p) => p.category === filters.category);
      }

      if (filters.tags.length > 0) {
        results = results.filter((p) =>
          filters.tags.some((tag) => p.tags.includes(tag))
        );
      }
      
      // Limit total non-search results to keep grid performant
      if (!hasActiveFilters) {
        results = results.slice(0, 48);
      }
    }

    // Apply minimum rating filter
    if (filters.minRating > 0) {
      results = results.filter((p) => {
        const summary = ratingSummaries[p.id];
        // Include prompts with no ratings if minRating is low, or exclude if they don't meet threshold
        if (!summary || summary.total === 0) {
          return false; // Exclude unrated prompts when filtering by rating
        }
        return summary.approvalRate >= filters.minRating;
      });
    }

    // Apply sorting
    if (filters.sortBy !== "default") {
      results = [...results].sort((a, b) => {
        if (filters.sortBy === "rating") {
          const ratingA = ratingSummaries[a.id]?.approvalRate ?? 0;
          const ratingB = ratingSummaries[b.id]?.approvalRate ?? 0;
          // Higher rating first, then by votes as tiebreaker
          if (ratingB !== ratingA) return ratingB - ratingA;
          const votesA = ratingSummaries[a.id]?.total ?? 0;
          const votesB = ratingSummaries[b.id]?.total ?? 0;
          return votesB - votesA;
        }

        if (filters.sortBy === "votes") {
          const votesA = ratingSummaries[a.id]?.total ?? 0;
          const votesB = ratingSummaries[b.id]?.total ?? 0;
          return votesB - votesA;
        }

        if (filters.sortBy === "newest") {
          const dateA = a.updatedAt ?? a.created ?? "";
          const dateB = b.updatedAt ?? b.created ?? "";
          return dateB.localeCompare(dateA);
        }

        return 0;
      });
    }

    return results;
  }, [filters, ratingSummaries, hasActiveFilters, baseSearchResults, featuredPromptIds, prompts]);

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
      trackEvent("search", { query: filters.query.trim(), source: "browse" });
      trackHistoryView({ resourceType: "search", searchQuery: filters.query.trim(), source: "browse" });
    }

    previousFiltersRef.current = filters;
  }, [filters]);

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
      <ReferralQueryProcessor />

      {/* Hero Section */}
      <Hero
        promptCount={prompts.length}
        categoryCount={categories.length}
        categories={categories}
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
              {/* Rating filter */}
              <RatingFilter
                value={filters.minRating}
                onChange={setMinRating}
                disabled={ratingsLoading}
                className="w-full sm:w-[140px]"
              />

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
                    Showing {filteredPrompts.length} prompts
                  </p>
                )}
              </div>
            </div>

            {/* Prompt Grid */}
            <ErrorBoundary fallback={<PromptGridFallback onRefresh={handleRefresh} />}>
              <PromptGrid
                prompts={filteredPrompts}
                ratingSummaries={ratingSummaries}
                onPromptClick={handlePromptClick}
              />
            </ErrorBoundary>
          </div>

          <div className="lg:pt-12 space-y-8">
            {/* Top Rated Prompts */}
            <div>
              <h3 className="text-sm font-semibold text-neutral-900 dark:text-white mb-4 flex items-center gap-2">
                <span className="text-yellow-500">🏆</span> Top Rated
              </h3>
              <Leaderboard
                limit={5}
                minVotes={1}
                onPromptClick={handlePromptClick}
              />
            </div>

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

export default function Home() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-neutral-50 dark:bg-neutral-950" />}>
      <HomeContent />
    </Suspense>
  );
}
