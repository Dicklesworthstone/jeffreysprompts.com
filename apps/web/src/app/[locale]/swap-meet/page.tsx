"use client";

/**
 * Swap Meet - Community Prompts Marketplace
 *
 * Browse and discover community-contributed prompts.
 * Features: search, filtering, sorting, infinite scroll.
 */

import { useState, useMemo, useCallback } from "react";
import { useRouter } from "next/navigation";
import { useLocale } from "next-intl";
import {
  Bookmark,
  Search,
  SlidersHorizontal,
  TrendingUp,
  Clock,
  Star,
  Sparkles,
  Users,
  ArrowUpDown,
} from "lucide-react";
import { motion } from "framer-motion";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { CommunityPromptCard } from "@/components/swap-meet/CommunityPromptCard";
import type { CommunityPrompt } from "@/lib/swap-meet/types";
import { sortByTrending } from "@/lib/discovery/trending";
import { localizeHref } from "@/i18n/config";
import { useCommunityBookmarks } from "@/hooks/use-community-bookmarks";
import { useAllRatings } from "@/hooks/useAllRatings";
import { communityPrompts } from "@/lib/swap-meet/data";

const PAGE_SIZE = 12;
const contributorCount = new Set(communityPrompts.map((prompt) => prompt.author.id)).size;
const totalCopies = communityPrompts.reduce((total, prompt) => total + prompt.stats.copies, 0);

const categories = [
  { value: "all", label: "All Categories" },
  { value: "ideation", label: "Ideation" },
  { value: "documentation", label: "Documentation" },
  { value: "automation", label: "Automation" },
  { value: "refactoring", label: "Refactoring" },
  { value: "testing", label: "Testing" },
  { value: "debugging", label: "Debugging" },
  { value: "workflow", label: "Workflow" },
  { value: "communication", label: "Communication" },
];

const sortOptions = [
  { value: "trending", label: "Trending", icon: TrendingUp },
  { value: "newest", label: "Newest", icon: Clock },
  { value: "top-rated", label: "Top Rated", icon: Star },
  { value: "most-copied", label: "Most Copied", icon: Users },
];

export default function SwapMeetPage() {
  const router = useRouter();
  const locale = useLocale();
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedCategory, setSelectedCategory] = useState("all");
  const [sortBy, setSortBy] = useState("trending");
  const [showFilters, setShowFilters] = useState(false);

  const savedIds = useCommunityBookmarks();
  const { summaries: ratings, loading: ratingsLoading, error: ratingsError, refresh: refreshRatings } = useAllRatings({
    contentType: "community-prompt", fresh: true,
  });
  const [savedOnly, setSavedOnly] = useState(false);
  const [resultLimit, setResultLimit] = useState(PAGE_SIZE);

  // Filter and sort prompts
  const filteredPrompts = useMemo(() => {
    let results = savedOnly ? communityPrompts.filter((prompt) => savedIds.has(prompt.id)) : [...communityPrompts];

    // Filter by search query
    if (searchQuery.trim()) {
      const query = searchQuery.trim().toLowerCase();
      results = results.filter(
        (p) =>
          p.title.toLowerCase().includes(query) ||
          p.description.toLowerCase().includes(query) ||
          p.tags.some((t) => t.toLowerCase().includes(query))
      );
    }

    // Filter by category
    if (selectedCategory !== "all") {
      results = results.filter((p) => p.category === selectedCategory);
    }

    // Sort
    switch (sortBy) {
      case "trending":
        // The ranking's quality signal uses confirmed votes too. Its other
        // engagement inputs remain the published catalog's usage statistics.
        results = sortByTrending(results.map((prompt) => ({
          ...prompt,
          stats: {
            ...prompt.stats,
            rating: (ratings[prompt.id]?.approvalRate ?? 0) / 20,
            ratingCount: ratings[prompt.id]?.total ?? 0,
          },
        })));
        break;
      case "newest":
        results.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
        break;
      case "top-rated":
        results.sort((a, b) => {
          const left = ratings[a.id];
          const right = ratings[b.id];
          return Number(Boolean(right?.total)) - Number(Boolean(left?.total))
            || (right?.approvalRate ?? 0) - (left?.approvalRate ?? 0)
            || (right?.total ?? 0) - (left?.total ?? 0)
            || b.createdAt.localeCompare(a.createdAt)
            || a.id.localeCompare(b.id);
        });
        break;
      case "most-copied":
        results.sort((a, b) => b.stats.copies - a.stats.copies);
        break;
    }

    return results;
  }, [searchQuery, selectedCategory, sortBy, savedOnly, savedIds, ratings]);

  const visiblePrompts = filteredPrompts.slice(0, resultLimit);

  const featuredPrompts = useMemo(
    () => communityPrompts.filter((p) => p.featured),
    []
  );

  const handlePromptClick = useCallback(
    (prompt: CommunityPrompt) => {
      router.push(localizeHref(locale, `/swap-meet/${prompt.id}`));
    },
    [locale, router]
  );

  return (
    <div className="min-h-screen bg-gradient-to-b from-neutral-50 to-white dark:from-neutral-950 dark:to-neutral-900">
      {/* Hero Section */}
      <section className="relative overflow-hidden border-b border-neutral-200 dark:border-neutral-800">
        <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top,_var(--tw-gradient-stops))] from-violet-100/50 via-transparent to-transparent dark:from-violet-900/20" />
        <div className="relative mx-auto max-w-7xl px-4 py-16 sm:px-6 lg:px-8">
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5 }}
            className="text-center"
          >
            <div className="mb-4 inline-flex items-center gap-2 rounded-full bg-violet-100 px-4 py-1.5 text-sm font-medium text-violet-700 dark:bg-violet-900/30 dark:text-violet-300">
              <Users className="h-4 w-4" />
              Community Marketplace
            </div>
            <h1 className="mb-4 text-4xl font-bold tracking-tight text-neutral-900 dark:text-white sm:text-5xl">
              Swap Meet
            </h1>
            <p className="mx-auto max-w-2xl text-lg text-neutral-600 dark:text-neutral-400">
              Discover, share, and trade prompts with the community. Find the perfect prompt or share your own creations.
            </p>
          </motion.div>

          {/* Search Bar */}
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, delay: 0.1 }}
            className="mx-auto mt-8 max-w-2xl"
          >
            <div className="relative">
              <Search className="absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-neutral-400" />
              <Input
                type="search"
                placeholder="Search community prompts..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="h-14 w-full rounded-xl border-neutral-200 bg-white pl-12 pr-4 text-lg shadow-sm dark:border-neutral-700 dark:bg-neutral-800"
              />
            </div>
          </motion.div>

          {/* Quick Stats */}
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, delay: 0.2 }}
            className="mt-8 flex flex-wrap items-center justify-center gap-6 text-sm text-neutral-600 dark:text-neutral-400"
          >
            <div className="flex items-center gap-2">
              <span className="font-semibold text-neutral-900 dark:text-white">{communityPrompts.length}</span>
              Community Prompts
            </div>
            <div className="flex items-center gap-2">
              <span className="font-semibold text-neutral-900 dark:text-white">{contributorCount}</span>
              Contributors
            </div>
            <div className="flex items-center gap-2">
              <span className="font-semibold text-neutral-900 dark:text-white">{totalCopies.toLocaleString("en-US")}</span>
              Total Copies
            </div>
          </motion.div>
        </div>
      </section>

      {/* Featured Section */}
      {featuredPrompts.length > 0 && !savedOnly && !searchQuery && selectedCategory === "all" && (
        <section className="border-b border-neutral-200 bg-neutral-50/50 py-12 dark:border-neutral-800 dark:bg-neutral-900/50">
          <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
            <div className="mb-6 flex items-center gap-2">
              <Sparkles className="h-5 w-5 text-amber-500" />
              <h2 className="text-xl font-semibold text-neutral-900 dark:text-white">
                Editor&apos;s Picks
              </h2>
            </div>
            <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
              {featuredPrompts.slice(0, 3).map((prompt, index) => (
                <CommunityPromptCard
                  key={prompt.id}
                  prompt={prompt}
                  index={index}
                  onClick={handlePromptClick}
                  ratingSummary={ratings[prompt.id] ?? null}
                  ratingsLoading={ratingsLoading}
                  ratingsError={!!ratingsError}
                  featured
                />
              ))}
            </div>
          </div>
        </section>
      )}

      {/* Filter & Sort Bar */}
      <section className="sticky top-0 z-40 border-b border-neutral-200 bg-white/80 backdrop-blur-lg dark:border-neutral-800 dark:bg-neutral-900/80">
        <div className="mx-auto max-w-7xl px-4 py-4 sm:px-6 lg:px-8">
          <div className="flex flex-wrap items-center justify-between gap-4">
            {/* Category Pills */}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant={savedOnly ? "default" : "outline"}
                size="sm"
                aria-pressed={savedOnly}
                onClick={() => setSavedOnly((value) => !value)}
                className="rounded-full"
              >
                <Bookmark className="mr-2 h-4 w-4" />
                Saved on this device
              </Button>
              {categories.slice(0, 5).map((cat) => (
                <Button
                  key={cat.value}
                  variant={selectedCategory === cat.value ? "default" : "outline"}
                  size="sm"
                  onClick={() => setSelectedCategory(cat.value)}
                  className="rounded-full"
                >
                  {cat.label}
                </Button>
              ))}
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setShowFilters(!showFilters)}
                className="rounded-full"
              >
                <SlidersHorizontal className="mr-2 h-4 w-4" />
                More Filters
              </Button>
            </div>

            {/* Sort Dropdown */}
            <Select value={sortBy} onValueChange={setSortBy}>
              <SelectTrigger className="w-[160px]" aria-label="Sort community prompts">
                <ArrowUpDown className="mr-2 h-4 w-4" />
                <SelectValue placeholder="Sort by" />
              </SelectTrigger>
              <SelectContent>
                {sortOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    <div className="flex items-center gap-2">
                      <option.icon className="h-4 w-4" />
                      {option.label}
                    </div>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* Expanded Filters */}
          {showFilters && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              className="mt-4 border-t border-neutral-200 pt-4 dark:border-neutral-700"
            >
              <div className="flex flex-wrap gap-2">
                {categories.slice(5).map((cat) => (
                  <Button
                    key={cat.value}
                    variant={selectedCategory === cat.value ? "default" : "outline"}
                    size="sm"
                    onClick={() => setSelectedCategory(cat.value)}
                    className="rounded-full"
                  >
                    {cat.label}
                  </Button>
                ))}
              </div>
            </motion.div>
          )}
        </div>
      </section>

      {/* Results */}
      <section className="py-12" aria-label="Community prompt results">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
          {/* Results Header */}
          <div className="mb-6 flex items-center justify-between">
            <p className="text-sm text-neutral-600 dark:text-neutral-400">
              Showing <span className="font-medium text-neutral-900 dark:text-white">{visiblePrompts.length}</span> prompts
              {searchQuery && (
                <span>
                  {" "}for &quot;<span className="font-medium">{searchQuery}</span>&quot;
                </span>
              )}
            </p>
          </div>

          {ratingsLoading && <p role="status" className="mb-4 text-sm text-muted-foreground">Loading community votes…</p>}
          {ratingsError && (
            <div role="alert" className="mb-6 flex flex-wrap items-center gap-3 text-sm">
              <p>Community votes could not be refreshed. Retry to load current totals.</p>
              <Button variant="outline" size="sm" onClick={() => void refreshRatings()} disabled={ratingsLoading}>Retry ratings</Button>
            </div>
          )}
          {sortBy === "top-rated" && !ratingsLoading && !ratingsError && (
            <p className="mb-4 text-sm text-muted-foreground">Sorted by approval, then number of votes. Unrated prompts follow.</p>
          )}

          {/* Prompt Grid */}
          {filteredPrompts.length > 0 ? (
            <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
              {visiblePrompts.map((prompt, index) => (
                <CommunityPromptCard
                  key={prompt.id}
                  prompt={prompt}
                  index={index}
                  onClick={handlePromptClick}
                  ratingSummary={ratings[prompt.id] ?? null}
                  ratingsLoading={ratingsLoading}
                  ratingsError={!!ratingsError}
                />
              ))}
            </div>
          ) : (
            <div className="py-16 text-center">
              <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-neutral-100 dark:bg-neutral-800">
                <Search className="h-8 w-8 text-neutral-400" />
              </div>
              <h3 className="mb-2 text-lg font-semibold text-neutral-900 dark:text-white">
                {savedOnly && savedIds.size === 0 ? "No saved prompts on this device" : "No prompts found"}
              </h3>
              <p className="text-neutral-600 dark:text-neutral-400">
                {savedOnly && savedIds.size === 0
                  ? "Use the bookmark on a community prompt to find it here."
                  : "Try adjusting your search or filters to find what you're looking for."}
              </p>
              <Button
                variant="outline"
                className="mt-4"
                onClick={() => {
                  setSearchQuery("");
                  setSavedOnly(false);
                  setSelectedCategory("all");
                }}
              >
                Clear Filters
              </Button>
            </div>
          )}

          {visiblePrompts.length < filteredPrompts.length && (
            <div className="mt-12 text-center">
              <Button variant="outline" size="lg" onClick={() => setResultLimit((limit) => limit + PAGE_SIZE)}>
                Load More Prompts
              </Button>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
