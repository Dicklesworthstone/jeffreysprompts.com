//! Deterministic metadata analysis shared with core/prompts/metadata.ts.
//! Each document is tokenized and embedded once. Duplicate scanning retains
//! only the requested best pairs, rather than every pair in the catalog.

use std::cmp::{Ordering, Reverse};
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::fmt;

use serde::de::{MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use unicode_general_category::{GeneralCategory, get_general_category};
use unicode_normalization::UnicodeNormalization;

use crate::commands::suggest::semantic::{self, Embedding};
use crate::types::Prompt;

#[derive(Default)]
pub(super) struct TagMappings(HashMap<String, String>);

impl<'de> Deserialize<'de> for TagMappings {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct MappingVisitor;
        impl<'de> Visitor<'de> for MappingVisitor {
            type Value = TagMappings;
            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("an object containing tag aliases")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut mappings = HashMap::new();
                // Read in JSON order: the last case-insensitive alias wins,
                // as it does in the JavaScript mapping normalizer.
                while let Some((alias, canonical)) = map.next_entry::<String, Value>()? {
                    if let Some(canonical) = canonical.as_str() {
                        let alias = alias.trim();
                        let canonical = canonical.trim();
                        if !alias.is_empty() && !canonical.is_empty() {
                            mappings.insert(alias.to_lowercase(), canonical.to_lowercase());
                        }
                    }
                }
                Ok(TagMappings(mappings))
            }
        }
        deserializer.deserialize_map(MappingVisitor)
    }
}

impl TagMappings {
    pub(super) fn parse(value: &str) -> Self {
        serde_json::from_str(value).unwrap_or_default()
    }

    fn tags(&self, tags: &[String]) -> Vec<String> {
        if self.0.is_empty() {
            return tags.to_vec();
        }
        unique(tags.iter().map(|tag| {
            self.0
                .get(&tag.to_lowercase())
                .cloned()
                .unwrap_or_else(|| tag.clone())
        }))
    }
}

fn unique(items: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    items
        .into_iter()
        .filter(|item| seen.insert(item.clone()))
        .collect()
}

fn letter_or_number(character: char) -> bool {
    matches!(
        get_general_category(character),
        GeneralCategory::UppercaseLetter
            | GeneralCategory::LowercaseLetter
            | GeneralCategory::TitlecaseLetter
            | GeneralCategory::ModifierLetter
            | GeneralCategory::OtherLetter
            | GeneralCategory::DecimalNumber
            | GeneralCategory::LetterNumber
            | GeneralCategory::OtherNumber
    )
}

/// Match core/search/tokenize.ts, including NFC and JavaScript UTF-16 lengths.
fn tokens(text: &str) -> Vec<String> {
    text.nfc()
        .collect::<String>()
        .to_lowercase()
        .split(|character| !letter_or_number(character) && character != '+' && character != '#')
        .filter(|word| {
            (word.encode_utf16().count() > 1 || matches!(*word, "c" | "r" | "v" | "x" | "k"))
                && !matches!(
                    *word,
                    "a" | "an"
                        | "the"
                        | "and"
                        | "or"
                        | "but"
                        | "of"
                        | "is"
                        | "are"
                        | "was"
                        | "were"
                        | "be"
                        | "been"
                )
        })
        .map(str::to_owned)
        .collect()
}

fn prompt_text(prompt: &Prompt) -> String {
    let tags = prompt.tags.join(" ");
    [
        prompt.title.as_str(),
        prompt.description.as_deref().unwrap_or_default(),
        prompt.content.as_str(),
        tags.as_str(),
    ]
    .into_iter()
    .filter(|value| !value.is_empty())
    .collect::<Vec<_>>()
    .join("\n")
}

fn title_key(title: &str) -> String {
    title
        .to_lowercase()
        .split(|character: char| !character.is_ascii_lowercase() && !character.is_ascii_digit())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

struct Features<'a> {
    prompt: &'a Prompt,
    embedding: Embedding,
    title: String,
    title_tokens: HashSet<String>,
    tags: Vec<String>,
    tag_set: HashSet<String>,
    tokens: Vec<String>,
    token_set: HashSet<String>,
}

impl<'a> Features<'a> {
    fn new(prompt: &'a Prompt, mappings: &TagMappings) -> Self {
        let tokens = tokens(&prompt_text(prompt));
        // The existing hash projection can consume the normalized token
        // stream without changing suggest's current behavior.
        let embedding = semantic::embedding(&tokens.join(" "));
        let tags = mappings.tags(&prompt.tags);
        Self {
            prompt,
            embedding,
            title: title_key(&prompt.title),
            title_tokens: self::tokens(&prompt.title).into_iter().collect(),
            tag_set: tags.iter().cloned().collect(),
            tags,
            token_set: tokens.iter().cloned().collect(),
            tokens,
        }
    }
}

fn jaccard(left: &HashSet<String>, right: &HashSet<String>) -> f64 {
    let intersection = left.intersection(right).count();
    let union = left.len() + right.len() - intersection;
    if union == 0 {
        0.0
    } else {
        intersection as f64 / union as f64
    }
}

fn similarity(left: &Features<'_>, right: &Features<'_>) -> (f64, bool) {
    let content = semantic::similarity(&left.embedding, &right.embedding);
    let tags = jaccard(&left.tag_set, &right.tag_set);
    let titles = jaccard(&left.title_tokens, &right.title_tokens);
    // Non-Latin or punctuation-only titles must not match merely because
    // both ASCII-normalized keys are empty.
    let title_match = !left.title.is_empty() && left.title == right.title;
    let mut score = (0.7 * content + 0.2 * tags + 0.1 * titles).max(content);
    if title_match {
        score = score.max(0.98);
    }
    (score.min(1.0), title_match)
}

fn shared(items: &[String], other: &HashSet<String>, limit: usize) -> Vec<String> {
    let mut seen = HashSet::new();
    items
        .iter()
        .filter(|item| other.contains(*item) && seen.insert((*item).clone()))
        .take(limit)
        .cloned()
        .collect()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Similar<'a> {
    pub id: &'a str,
    pub title: &'a str,
    pub score: f64,
    pub shared_tags: Vec<String>,
    pub shared_tokens: Vec<String>,
    pub title_match: bool,
}

fn describe<'a>(
    left: &Features<'_>,
    right: &Features<'a>,
    score: f64,
    title_match: bool,
) -> Similar<'a> {
    Similar {
        id: &right.prompt.id,
        title: &right.prompt.title,
        score,
        title_match,
        shared_tags: shared(&left.tags, &right.tag_set, usize::MAX),
        shared_tokens: shared(&left.tokens, &right.token_set, 8),
    }
}

#[derive(Serialize)]
pub(super) struct TagSuggestion {
    pub tag: String,
    pub score: f64,
    pub reasons: Vec<String>,
}

#[derive(Serialize)]
pub(super) struct CategorySuggestion {
    pub category: String,
    pub score: f64,
    pub reasons: Vec<String>,
}

#[derive(Serialize)]
pub(super) struct DescriptionSuggestion {
    pub description: String,
    pub reason: String,
}

#[derive(Serialize)]
pub(super) struct Suggestions {
    pub tags: Vec<TagSuggestion>,
    pub categories: Vec<CategorySuggestion>,
    pub descriptions: Vec<DescriptionSuggestion>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Metadata<'a> {
    pub prompt_id: &'a str,
    pub prompt_title: &'a str,
    pub suggestions: Suggestions,
    pub similar: Vec<Similar<'a>>,
}

struct Weighted {
    value: String,
    score: f64,
    count: usize,
}

fn add_weight(
    items: &mut Vec<Weighted>,
    index: &mut HashMap<String, usize>,
    value: &str,
    score: f64,
) {
    if let Some(&position) = index.get(value) {
        items[position].score += score;
        items[position].count += 1;
    } else {
        index.insert(value.to_owned(), items.len());
        items.push(Weighted {
            value: value.to_owned(),
            score,
            count: 1,
        });
    }
}

fn js_space(character: char) -> bool {
    matches!(character, '\t'..='\r' | ' ' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
        | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

fn utf16_prefix(text: &str, limit: usize) -> &str {
    let mut units = 0;
    for (position, character) in text.char_indices() {
        units += character.len_utf16();
        if units > limit {
            return &text[..position];
        }
    }
    text
}

fn summarize(text: &str) -> Option<String> {
    let text = text
        .split(js_space)
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if text.is_empty() {
        return None;
    }
    if text.encode_utf16().count() <= 140 {
        return Some(text);
    }
    let prefix = utf16_prefix(&text, 141);
    if let Some(space) = prefix.rfind(' ') {
        if prefix[..space].encode_utf16().count() > 40 {
            return Some(format!("{}...", &prefix[..space]));
        }
    }
    // Preserve valid Unicode even when the cutoff would split a surrogate pair.
    Some(format!("{}...", utf16_prefix(&text, 140)))
}

pub(super) fn suggest<'a>(
    prompts: &'a [Prompt],
    seed: usize,
    max_tags: usize,
    max_similar: usize,
    threshold: f64,
    mappings: &TagMappings,
) -> Metadata<'a> {
    let features: Vec<_> = prompts
        .iter()
        .map(|prompt| Features::new(prompt, mappings))
        .collect();
    let base = &features[seed];
    let mut matches: Vec<_> = features
        .iter()
        .enumerate()
        .filter(|(_, candidate)| candidate.prompt.id != base.prompt.id)
        .filter_map(|(index, candidate)| {
            let (score, title_match) = similarity(base, candidate);
            (score >= threshold).then_some((index, score, title_match))
        })
        .collect();
    // Stable ties preserve catalog order, matching the shared core's sort.
    matches.sort_by(|a, b| b.1.total_cmp(&a.1));
    matches.truncate(max_similar);

    let mut tag_scores = Vec::new();
    let mut tag_index = HashMap::new();
    let mut category_scores = Vec::new();
    let mut category_index = HashMap::new();
    for &(index, score, _) in &matches {
        let candidate = &features[index];
        for tag in &candidate.tags {
            if !base.tag_set.contains(tag) {
                add_weight(&mut tag_scores, &mut tag_index, tag, score);
            }
        }
        if let Some(category) = &candidate.prompt.category {
            add_weight(&mut category_scores, &mut category_index, category, score);
        }
    }
    tag_scores.sort_by(|a, b| b.score.total_cmp(&a.score));
    category_scores.sort_by(|a, b| b.score.total_cmp(&a.score));
    let tags: Vec<_> = tag_scores
        .into_iter()
        .take(max_tags)
        .map(|item| TagSuggestion {
            tag: item.value,
            score: item.score,
            reasons: vec![format!("Appears in {} similar prompts", item.count)],
        })
        .collect();
    let categories = category_scores
        .into_iter()
        .take(3)
        .map(|item| CategorySuggestion {
            category: item.value,
            score: item.score,
            reasons: vec![format!("Matches {} similar prompts", item.count)],
        })
        .collect();

    let mut descriptions = Vec::new();
    let derived = summarize(&base.prompt.content).or_else(|| {
        (!tags.is_empty()).then(|| {
            format!(
                "{} - {}",
                base.prompt.title,
                tags.iter()
                    .take(3)
                    .map(|tag| tag.tag.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        })
    });
    if let Some(description) = derived {
        descriptions.push(DescriptionSuggestion {
            description,
            reason: "Derived from prompt content and top tags".into(),
        });
    }
    if let Some(&(index, _, _)) = matches.first() {
        let candidate = features[index].prompt;
        if let Some(description) = candidate
            .description
            .as_ref()
            .filter(|value| !value.is_empty())
        {
            if !descriptions
                .iter()
                .any(|item| &item.description == description)
            {
                descriptions.push(DescriptionSuggestion {
                    description: description.clone(),
                    reason: format!(
                        "Matches description style from similar prompt \"{}\"",
                        candidate.title
                    ),
                });
            }
        }
    }

    Metadata {
        prompt_id: &base.prompt.id,
        prompt_title: &base.prompt.title,
        suggestions: Suggestions {
            tags,
            categories,
            descriptions,
        },
        similar: matches
            .into_iter()
            .map(|(index, score, title_match)| describe(base, &features[index], score, title_match))
            .collect(),
    }
}

#[derive(Clone, Copy)]
struct Pair {
    a: usize,
    b: usize,
    score: f64,
    title_match: bool,
}

impl Ord for Pair {
    fn cmp(&self, other: &Self) -> Ordering {
        self.score
            .total_cmp(&other.score)
            .then_with(|| other.a.cmp(&self.a))
            .then_with(|| other.b.cmp(&self.b))
    }
}
impl PartialOrd for Pair {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl PartialEq for Pair {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other).is_eq()
    }
}
impl Eq for Pair {}

#[derive(Serialize)]
pub(super) struct PromptRef<'a> {
    pub id: &'a str,
    pub title: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Duplicate<'a> {
    pub prompt_a: PromptRef<'a>,
    pub prompt_b: PromptRef<'a>,
    pub score: f64,
    pub reasons: Vec<String>,
    pub shared_tags: Vec<String>,
    pub shared_tokens: Vec<String>,
    pub title_match: bool,
}

pub(super) fn duplicates<'a>(
    prompts: &'a [Prompt],
    min_score: f64,
    max_pairs: usize,
    mappings: &TagMappings,
) -> Vec<Duplicate<'a>> {
    if max_pairs == 0 {
        return Vec::new();
    }
    let features: Vec<_> = prompts
        .iter()
        .map(|prompt| Features::new(prompt, mappings))
        .collect();
    let mut best = BinaryHeap::<Reverse<Pair>>::new();
    for a in 0..features.len() {
        for b in a + 1..features.len() {
            let (score, title_match) = similarity(&features[a], &features[b]);
            if score < min_score && !title_match {
                continue;
            }
            let pair = Pair {
                a,
                b,
                score,
                title_match,
            };
            if best.len() < max_pairs {
                best.push(Reverse(pair));
            } else if best.peek().is_some_and(|worst| pair > worst.0) {
                best.pop();
                best.push(Reverse(pair));
            }
        }
    }
    let mut pairs: Vec<_> = best.into_iter().map(|pair| pair.0).collect();
    pairs.sort_by(|a, b| b.cmp(a));
    pairs
        .into_iter()
        .map(|pair| {
            let left = &features[pair.a];
            let right = &features[pair.b];
            let matched = describe(left, right, pair.score, pair.title_match);
            let mut reasons = Vec::new();
            if pair.title_match {
                reasons.push("Titles normalize to the same text".into());
            }
            if !matched.shared_tags.is_empty() {
                reasons.push(format!(
                    "Shared tags: {}",
                    matched
                        .shared_tags
                        .iter()
                        .take(3)
                        .cloned()
                        .collect::<Vec<_>>()
                        .join(", ")
                ));
            }
            if !matched.shared_tokens.is_empty() {
                reasons.push(format!(
                    "Shared tokens: {}",
                    matched
                        .shared_tokens
                        .iter()
                        .take(5)
                        .cloned()
                        .collect::<Vec<_>>()
                        .join(", ")
                ));
            }
            Duplicate {
                prompt_a: PromptRef {
                    id: &left.prompt.id,
                    title: &left.prompt.title,
                },
                prompt_b: PromptRef {
                    id: &right.prompt.id,
                    title: &right.prompt.title,
                },
                score: pair.score,
                title_match: pair.title_match,
                reasons,
                shared_tags: matched.shared_tags,
                shared_tokens: matched.shared_tokens,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unicode_tokenization_matches_the_core_and_empty_title_keys_do_not_match() {
        assert_eq!(
            tokens("The C++ C# C r V X k, Cafe\u{301} 你好 \u{10400} İ"),
            [
                "c++",
                "c#",
                "c",
                "r",
                "v",
                "x",
                "k",
                "café",
                "你好",
                "\u{10428}"
            ]
        );
        let prompts = [
            Prompt::new("one", "你好", "代码审查"),
            Prompt::new("two", "世界", "晚餐食谱"),
        ];
        assert!(duplicates(&prompts, 0.98, 50, &TagMappings::default()).is_empty());
        assert!(
            !similarity(
                &Features::new(&prompts[0], &TagMappings::default()),
                &Features::new(&prompts[1], &TagMappings::default())
            )
            .1
        );
    }

    #[test]
    fn aliases_preserve_json_order_and_do_not_duplicate_canonical_tags() {
        let mappings =
            TagMappings::parse(r#"{"doc":"docs","DOC":"documentation","empty":" ","ignore":1}"#);
        assert_eq!(
            mappings.tags(&["DOC".into(), "doc".into(), "other".into()]),
            ["documentation", "other"]
        );
        assert!(TagMappings::parse("[]").0.is_empty());
        assert!(TagMappings::parse("{broken").0.is_empty());
    }

    #[test]
    fn bounded_duplicate_selection_keeps_the_best_late_pairs_and_stable_ties() {
        let prompts = [
            Prompt::new("a", "Kitchen", "Prepare dinner from fresh vegetables."),
            Prompt::new("b", "Review Code", "Review Rust code for safety."),
            Prompt::new("c", "review-code!", "Review Rust code for safety."),
            Prompt::new("d", "Review code", "Review Rust code for safety."),
        ];
        let all = duplicates(&prompts, 0.0, 100, &TagMappings::default());
        for limit in 1..=all.len() {
            let limited = duplicates(&prompts, 0.0, limit, &TagMappings::default());
            assert_eq!(
                serde_json::to_value(limited).unwrap(),
                serde_json::to_value(&all[..limit]).unwrap()
            );
        }
        let high = duplicates(&prompts, 1.0, 2, &TagMappings::default());
        assert_eq!(high.len(), 2);
        assert_eq!((high[0].prompt_a.id, high[0].prompt_b.id), ("b", "c"));
        assert!(
            high.iter()
                .all(|pair| pair.title_match
                    && pair.reasons[0] == "Titles normalize to the same text")
        );
    }

    #[test]
    fn descriptions_collapse_whitespace_and_respect_utf16_without_splitting_characters() {
        assert_eq!(
            summarize("  Review\u{feff} the\n code. ").as_deref(),
            Some("Review the code.")
        );
        assert_eq!(summarize(" \n\t "), None);
        let summary = summarize(&"🦀".repeat(100)).unwrap();
        assert_eq!(summary, format!("{}...", "🦀".repeat(70)));
        let summary = summarize(&"review code ".repeat(30)).unwrap();
        assert!(summary.ends_with("...") && !summary.contains("  "));
        assert!(summary.encode_utf16().count() <= 143);
    }
}
