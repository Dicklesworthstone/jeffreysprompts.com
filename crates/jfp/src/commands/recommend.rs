//! Explainable recommendations from the installed catalog and saved library.

use std::collections::{BTreeMap, HashSet};
use std::process::ExitCode;

use chrono::{DateTime, Utc};
use serde::Serialize;

use super::auth::{self, Failure, Result};
use super::library::{Reader, Source};
use crate::storage::Database;
use crate::types::Prompt;

const MAX_LIMIT: usize = 50;

pub struct Options {
    pub limit: usize,
    pub prefer_tags: Vec<String>,
    pub prefer_categories: Vec<String>,
    pub exclude_tags: Vec<String>,
    pub exclude_categories: Vec<String>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Preferences {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    tags: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    categories: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    exclude_tags: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    exclude_categories: Vec<String>,
}

fn list(values: Vec<String>) -> Vec<String> {
    values
        .into_iter()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .collect()
}

impl Preferences {
    fn has_input(&self) -> bool {
        !self.tags.is_empty()
            || !self.categories.is_empty()
            || !self.exclude_tags.is_empty()
            || !self.exclude_categories.is_empty()
    }

    fn excludes(&self, prompt: &Prompt) -> bool {
        let category = normalize(prompt.category.as_deref().unwrap_or_default());
        self.exclude_categories
            .iter()
            .any(|item| normalize(item) == category)
            || prompt.tags.iter().any(|tag| {
                self.exclude_tags
                    .iter()
                    .any(|item| normalize(item) == normalize(tag))
            })
    }
}

#[derive(Serialize)]
struct Recommendation<'a> {
    id: &'a str,
    title: &'a str,
    description: &'a str,
    category: &'a str,
    score: f64,
    reasons: Vec<String>,
}

impl<'a> Recommendation<'a> {
    fn new(prompt: &'a Prompt, score: f64, reasons: Vec<String>) -> Self {
        Self {
            id: &prompt.id,
            title: &prompt.title,
            description: prompt.description.as_deref().unwrap_or_default(),
            category: prompt.category.as_deref().unwrap_or("uncategorized"),
            score,
            reasons,
        }
    }
}

fn ranked(mut results: Vec<Recommendation<'_>>, limit: usize) -> Vec<Recommendation<'_>> {
    results.sort_by(|a, b| b.score.total_cmp(&a.score).then_with(|| a.id.cmp(b.id)));
    results.truncate(limit);
    results
}

fn normalize(value: &str) -> String {
    value.trim().to_lowercase()
}

/// Keep the weights shared with packages/core/src/search/recommendations.ts.
fn related<'a>(seed: &Prompt, catalog: &'a [Prompt], limit: usize) -> Vec<Recommendation<'a>> {
    let seed_tags: HashSet<_> = seed.tags.iter().map(|tag| tag.to_lowercase()).collect();
    let mut results = Vec::new();
    for prompt in catalog.iter().filter(|prompt| prompt.id != seed.id) {
        let tags: HashSet<_> = prompt.tags.iter().map(|tag| tag.to_lowercase()).collect();
        let common = seed_tags.intersection(&tags).count();
        let union = seed_tags.union(&tags).count();
        let mut score = 0.0;
        let mut reasons = Vec::new();
        if common > 0 {
            score += 0.6 * common as f64 / union as f64;
            let labels: Vec<_> = seed
                .tags
                .iter()
                .filter(|tag| tags.contains(&tag.to_lowercase()))
                .take(3)
                .cloned()
                .collect();
            reasons.push(format!("Similar tags: {}", labels.join(", ")));
        }
        if let Some(category) = seed.category.as_deref().filter(|value| !value.is_empty()) {
            if prompt.category.as_deref() == Some(category) {
                score += 0.2;
                reasons.push(format!("Same category: {category}"));
            }
        }
        if let Some(author) = seed.author.as_deref().filter(|value| !value.is_empty()) {
            if prompt.author.as_deref() == Some(author) {
                score += 0.1;
                reasons.push(format!("By the same author: {author}"));
            }
        }
        if prompt.featured {
            score += 0.1;
            reasons.push("Featured prompt".into());
        }
        if score > 0.0 {
            results.push(Recommendation::new(prompt, score, reasons));
        }
    }
    ranked(results, limit)
}

#[derive(Default)]
struct Interest {
    saved: f64,
    preference: f64,
}

impl Interest {
    fn total(&self) -> f64 {
        self.saved + self.preference
    }
}

fn save_weight(prompt: &Prompt, now: DateTime<Utc>) -> f64 {
    let recency = prompt
        .saved_at
        .as_deref()
        .and_then(|date| DateTime::parse_from_rfc3339(date).ok())
        .map(|saved| {
            let days = (now.signed_duration_since(saved).num_seconds() as f64 / 86_400.0).max(0.0);
            (-std::f64::consts::LN_2 / 21.0 * days).exp()
        })
        .unwrap_or(1.0);
    2.0 * recency
}

fn for_you<'a>(
    catalog: &'a [Prompt],
    saved: &[&Prompt],
    preferences: &Preferences,
    limit: usize,
    now: DateTime<Utc>,
) -> Vec<Recommendation<'a>> {
    let saved_ids: HashSet<_> = saved.iter().map(|prompt| prompt.id.as_str()).collect();
    let candidates = || {
        catalog.iter().filter(|prompt| {
            !saved_ids.contains(prompt.id.as_str()) && !preferences.excludes(prompt)
        })
    };
    if saved.is_empty() && preferences.tags.is_empty() && preferences.categories.is_empty() {
        return ranked(
            candidates()
                .map(|prompt| {
                    Recommendation::new(
                        prompt,
                        if prompt.featured { 1.0 } else { 0.5 },
                        vec![
                            if prompt.featured {
                                "Featured prompt"
                            } else {
                                "Popular in the library"
                            }
                            .into(),
                        ],
                    )
                })
                .collect(),
            limit,
        );
    }

    let mut tags: BTreeMap<String, Interest> = BTreeMap::new();
    let mut categories: BTreeMap<String, Interest> = BTreeMap::new();
    for prompt in saved {
        let weight = save_weight(prompt, now);
        for tag in &prompt.tags {
            tags.entry(normalize(tag)).or_default().saved += weight;
        }
        if let Some(category) = &prompt.category {
            categories.entry(normalize(category)).or_default().saved += weight;
        }
    }
    for tag in &preferences.tags {
        tags.entry(normalize(tag)).or_default().preference += 0.9;
    }
    for category in &preferences.categories {
        categories
            .entry(normalize(category))
            .or_default()
            .preference += 0.6;
    }
    let max_tag = tags.values().map(Interest::total).fold(1.0_f64, f64::max);
    let max_category = categories
        .values()
        .map(Interest::total)
        .fold(1.0_f64, f64::max);
    let mut results = Vec::new();
    for prompt in candidates() {
        let mut score = 0.0;
        let mut reasons = Vec::new();
        let mut matched = Vec::new();
        let mut total = Interest::default();
        for tag in &prompt.tags {
            if let Some(interest) = tags
                .get(&normalize(tag))
                .filter(|interest| interest.total() > 0.0)
            {
                matched.push(tag.as_str());
                total.saved += interest.saved;
                total.preference += interest.preference;
            }
        }
        if !matched.is_empty() {
            score += 0.6 * total.total() / max_tag / prompt.tags.len().max(1) as f64;
            let reason = if total.saved >= total.preference {
                "Because you saved prompts tagged"
            } else {
                "Matches your preferences"
            };
            reasons.push(format!(
                "{reason}: {}",
                matched.into_iter().take(3).collect::<Vec<_>>().join(", ")
            ));
        }
        if let Some(category) = &prompt.category {
            if let Some(interest) = categories
                .get(&normalize(category))
                .filter(|interest| interest.total() > 0.0)
            {
                score += 0.2 * interest.total() / max_category;
                reasons.push(if interest.saved >= interest.preference {
                    format!("Because you saved prompts in {category}")
                } else {
                    format!("Preferred category: {category}")
                });
            }
        }
        if prompt.featured {
            score += 0.1;
            reasons.push("Featured prompt".into());
        }
        if score > 0.0 {
            results.push(Recommendation::new(prompt, score, reasons));
        }
    }
    ranked(results, limit)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Output<'a> {
    mode: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    seed_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preferences: Option<Preferences>,
    recommendations: Vec<Recommendation<'a>>,
    total: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    warning: Option<&'static str>,
}

fn execute(seed_id: Option<&str>, options: Options, use_json: bool) -> Result<()> {
    if options.limit == 0 {
        return Err(Failure(
            "invalid_limit",
            "Invalid --limit value. Provide a positive number.",
        ));
    }
    let limit = options.limit.min(MAX_LIMIT);
    let preferences = Preferences {
        tags: list(options.prefer_tags),
        categories: list(options.prefer_categories),
        exclude_tags: list(options.exclude_tags),
        exclude_categories: list(options.exclude_categories),
    };
    let reader = Reader::new()?;
    reader.access().check_premium()?;
    let db = Database::open_catalog().map_err(|_| {
        Failure(
            "database_error",
            "Could not open the installed prompt catalog.",
        )
    })?;
    let mut catalog = db.list_prompts().map_err(|_| {
        Failure(
            "database_error",
            "Could not read the installed prompt catalog.",
        )
    })?;
    // Legacy backups can contain unscoped private saves in the main database.
    // Only the account-bound native snapshot may supply personal library data.
    catalog.retain(|prompt| prompt.saved_at.is_none());
    let has_preferences = preferences.has_input();
    let (mode, recommendations, warning) = if let Some(id) = seed_id {
        let seed = catalog
            .iter()
            .find(|prompt| prompt.id == id)
            .ok_or(Failure(
                "prompt_not_found",
                "No installed prompt has this ID.",
            ))?;
        (
            "related",
            related(seed, &catalog, limit),
            has_preferences
                .then_some("Preference filters are ignored when a seed prompt is provided."),
        )
    } else {
        let cached = match super::sync::load() {
            Ok(cached) => {
                if &cached.access != reader.access() {
                    return Err(Failure(
                        "session_changed",
                        "The stored session changed. Check jfp whoami before retrying.",
                    ));
                }
                Some(cached)
            }
            Err(Failure("offline_scope_unavailable", _)) => None,
            Err(error) => return Err(error),
        };
        // Owned and pack membership alone is not a save signal. Personal
        // bookmark labels also remain separate from the prompt's authored tags.
        let saved: Vec<_> = cached
            .as_ref()
            .into_iter()
            .flat_map(|cached| &cached.records)
            .filter(|record| record.sources.contains(&Source::Saved))
            .map(|record| &record.prompt)
            .collect();
        let results = for_you(&catalog, &saved, &preferences, limit, Utc::now());
        let personalized = !saved.is_empty() || has_preferences;
        let warning = if has_preferences && results.is_empty() {
            Some("No recommendations matched your preference filters.")
        } else if !personalized {
            Some(if cached.is_some() {
                "No saved prompts found. Showing featured prompts instead."
            } else {
                "Run 'jfp sync' to enable personalized recommendations."
            })
        } else {
            None
        };
        (
            if personalized { "for_you" } else { "featured" },
            results,
            warning,
        )
    };
    // Check entitlement and account again after reading the snapshot. A
    // concurrent login/logout or tier change must not publish saved interests.
    reader.access().check_premium()?;
    let output = Output {
        mode,
        seed_id,
        preferences: has_preferences.then_some(preferences),
        total: recommendations.len(),
        recommendations,
        warning,
    };
    if use_json {
        println!("{}", serde_json::json!(output));
    } else {
        if options.limit > MAX_LIMIT {
            eprintln!("Limit capped to {MAX_LIMIT} recommendations.");
        }
        if let Some(warning) = warning {
            println!("{warning}\n");
        }
        println!(
            "{}\n",
            match mode {
                "related" => "Related recommendations:",
                "for_you" => "Recommendations for you:",
                _ => "Featured recommendations:",
            }
        );
        if output.recommendations.is_empty() {
            println!("No recommendations available.");
        }
        for result in output.recommendations {
            println!(
                "{} ({})\n{} — {}\nReason: {}\n",
                result.title,
                result.id,
                result.category,
                result.description,
                result.reasons.join("; ")
            );
        }
    }
    Ok(())
}

pub fn run(seed_id: Option<&str>, options: Options, use_json: bool) -> ExitCode {
    auth::finish(execute(seed_id, options, use_json), use_json)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn prompt(id: &str, tags: &[&str], category: &str) -> Prompt {
        let mut prompt = Prompt::new(id, id, "body");
        prompt.tags = tags.iter().map(|tag| (*tag).into()).collect();
        prompt.category = Some(category.into());
        prompt
    }

    #[test]
    fn related_scores_shared_tags_category_author_and_featured_without_missing_field_matches() {
        let mut seed = prompt("seed", &["Review", "code"], "testing");
        seed.author = Some("Author".into());
        let mut strong = prompt("strong", &["review", "code"], "testing");
        strong.author = seed.author.clone();
        strong.featured = true;
        let catalog = vec![
            seed.clone(),
            prompt("partial", &["review"], "workflow"),
            strong,
        ];
        let results = related(&seed, &catalog, 10);
        assert_eq!(
            results.iter().map(|item| item.id).collect::<Vec<_>>(),
            vec!["strong", "partial"]
        );
        assert!((results[0].score - 1.0).abs() < 1e-12);
        assert!((results[1].score - 0.3).abs() < 1e-12);
        assert_eq!(results[0].reasons.len(), 4);
        assert!(
            related(
                &Prompt::new("a", "a", "a"),
                &[Prompt::new("b", "b", "b")],
                10
            )
            .is_empty()
        );
    }

    #[test]
    fn saved_recency_and_preferences_choose_rationale_and_exclude_saved_ids() {
        let now = DateTime::parse_from_rfc3339("2026-12-01T00:00:00Z")
            .unwrap()
            .to_utc();
        let mut saved = prompt("saved", &["review"], "testing");
        saved.saved_at = Some("2026-11-10T00:00:00Z".into());
        assert!((save_weight(&saved, now) - 1.0).abs() < 1e-12);
        let catalog = vec![
            saved.clone(),
            prompt("match", &["REVIEW"], "testing"),
            prompt("hide", &["review", "private"], "testing"),
        ];
        let preferences = Preferences {
            tags: vec!["review".into()],
            exclude_tags: vec![" PRIVATE ".into()],
            ..Default::default()
        };
        let results = for_you(&catalog, &[&saved], &preferences, 10, now);
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].id, "match");
        assert!((results[0].score - 0.8).abs() < 1e-12);
        assert_eq!(
            results[0].reasons[0],
            "Because you saved prompts tagged: REVIEW"
        );
        saved.saved_at = Some("2026-09-08T00:00:00Z".into());
        assert_eq!(
            for_you(&catalog, &[&saved], &preferences, 10, now)[0].reasons[0],
            "Matches your preferences: REVIEW"
        );
    }

    #[test]
    fn fallback_honors_exclusions_and_stable_id_order_for_equal_scores() {
        let now = Utc::now();
        let mut featured = prompt("featured", &["review"], "testing");
        featured.featured = true;
        let catalog = vec![
            prompt("z", &["review"], "testing"),
            featured,
            prompt("a", &["code"], "automation"),
        ];
        let preferences = Preferences {
            exclude_categories: vec![" TESTING ".into()],
            ..Default::default()
        };
        assert_eq!(
            for_you(&catalog, &[], &preferences, 10, now)
                .iter()
                .map(|item| item.id)
                .collect::<Vec<_>>(),
            vec!["a"]
        );
        assert_eq!(
            for_you(&catalog, &[], &Preferences::default(), 3, now)
                .iter()
                .map(|item| item.id)
                .collect::<Vec<_>>(),
            vec!["featured", "a", "z"]
        );
    }
}
