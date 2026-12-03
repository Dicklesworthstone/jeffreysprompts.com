//! Literal discovery with bounded prefix, alias and typo recovery.
//!
//! Raw FTS queries remain in Database::search. This path treats user input as
//! text and fills spare result slots without displacing stronger matches.

use std::collections::{BTreeSet, HashMap, HashSet};

use anyhow::Result;
use rusqlite::Connection;

use crate::types::Prompt;

const MAX_EXPANSION_TOKENS: usize = 32;
const MAX_ALIASES: usize = 64;
const MAX_FUZZY_TOKENS: usize = 8;
const MAX_TOKEN_CHARS: usize = 64;
const MAX_VOCABULARY_ROWS: usize = 16_384;
const MAX_VARIANTS_PER_TOKEN: usize = 4;

// Match the curated, one-hop map used by packages/core/src/search/synonyms.ts.
const ALIASES: &[(&str, &[&str])] = &[
    ("fix", &["repair", "resolve", "debug", "patch", "correct"]),
    ("docs", &["documentation", "readme", "doc", "guide"]),
    ("perf", &["performance", "speed", "optimize", "fast"]),
    ("cli", &["command-line", "terminal", "shell", "console"]),
    ("api", &["interface", "endpoint", "service"]),
    ("brainstorm", &["ideate", "generate", "create", "think"]),
    ("improve", &["enhance", "optimize", "upgrade", "better"]),
    ("refactor", &["restructure", "clean", "reorganize", "rewrite"]),
    ("test", &["testing", "spec", "unit", "integration"]),
    ("debug", &["troubleshoot", "diagnose", "fix", "investigate"]),
    ("add", &["create", "insert", "include", "implement"]),
    ("remove", &["delete", "drop", "eliminate", "clear"]),
    ("update", &["modify", "change", "edit", "revise"]),
    ("agent", &["bot", "assistant", "ai", "llm"]),
    ("prompt", &["instruction", "query", "request"]),
    ("code", &["programming", "software", "implementation"]),
    ("nodejs", &["node", "js"]),
    ("reactjs", &["react"]),
];

pub(super) fn search_text(
    connection: &Connection,
    text: &str,
    limit: usize,
    search: impl Fn(&str, usize) -> Result<Vec<(Prompt, f64)>>,
) -> Result<Vec<(Prompt, f64)>> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    let tokens = tokenize(text);
    if tokens.is_empty() {
        return Ok(Vec::new());
    }
    let exact = literal_query(tokens.iter().map(String::as_str));
    let mut results = search(&exact, limit)?;
    if results.len() >= limit {
        return Ok(results);
    }

    for query in [prefix_query(&tokens), alias_query(&tokens)] {
        if !query.is_empty() {
            // At most every existing result can overlap the next tier. Fetch
            // enough to fill the remaining slots after deduplicating IDs.
            let candidates = search(&query, limit.saturating_add(results.len()))?;
            append_lower_tier(&mut results, candidates, limit);
        }
        if results.len() >= limit {
            return Ok(results);
        }
    }

    let variants = fuzzy_terms(connection, &tokens, |term| {
        Ok(!search(&literal_query([term]), 1)?.is_empty())
    })?;
    if !variants.is_empty() {
        let query = literal_query(variants.iter().map(String::as_str));
        let candidates = search(&query, limit.saturating_add(results.len()))?;
        append_lower_tier(&mut results, candidates, limit);
    }
    Ok(results)
}

fn tokenize(text: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    text.split(|character: char| !character.is_alphanumeric())
        .filter(|term| !term.is_empty())
        .map(str::to_lowercase)
        .filter(|term| seen.insert(term.clone()))
        .collect()
}

fn literal_query<'a>(terms: impl IntoIterator<Item = &'a str>) -> String {
    terms
        .into_iter()
        .map(|term| format!("\"{}\"", term.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" OR ")
}

fn prefix_query(tokens: &[String]) -> String {
    tokens
        .iter()
        .take(MAX_EXPANSION_TOKENS)
        .filter(|term| (2..=MAX_TOKEN_CHARS).contains(&term.chars().count()))
        // The star must be outside the quoted literal for FTS prefix matching.
        .map(|term| format!("\"{term}\"*"))
        .collect::<Vec<_>>()
        .join(" OR ")
}

fn alias_query(tokens: &[String]) -> String {
    let mut aliases = BTreeSet::new();
    for token in tokens.iter().take(MAX_EXPANSION_TOKENS) {
        for &(key, values) in ALIASES {
            if token == key {
                aliases.extend(values.iter().copied());
            }
            if values.contains(&token.as_str()) {
                aliases.insert(key);
            }
        }
    }
    aliases.retain(|term| !tokens.iter().any(|token| token.as_str() == *term));
    literal_query(aliases.into_iter().take(MAX_ALIASES))
}

fn append_lower_tier(
    results: &mut Vec<(Prompt, f64)>,
    candidates: Vec<(Prompt, f64)>,
    limit: usize,
) {
    let mut seen: HashSet<String> = results.iter().map(|(prompt, _)| prompt.id.clone()).collect();
    let mut additions: Vec<_> = candidates
        .into_iter()
        .filter(|(prompt, _)| seen.insert(prompt.id.clone()))
        .collect();
    if additions.is_empty() {
        return;
    }
    additions.sort_by(|(a, x), (b, y)| y.total_cmp(x).then_with(|| a.id.cmp(&b.id)));
    additions.truncate(limit.saturating_sub(results.len()));
    if additions.is_empty() {
        return;
    }

    if let Some(floor) = results.iter().map(|(_, score)| *score).reduce(f64::min) {
        // SQLite's negated BM25 scores are positive. Preserve every exact
        // score and the relative ranking within each additional tier. MCP
        // sorts by numeric score again, and semantic suggestions normalize it.
        let highest = additions[0].1;
        for (_, score) in &mut additions {
            *score = (*score / highest) * (floor * 0.5);
        }
    }
    results.extend(additions);
}

fn fuzzy_threshold(length: usize) -> usize {
    match length {
        4..=6 => 1,
        7..=MAX_TOKEN_CHARS => 2,
        _ => 0,
    }
}

fn fuzzy_terms(
    connection: &Connection,
    tokens: &[String],
    matches_selection: impl Fn(&str) -> Result<bool>,
) -> Result<Vec<String>> {
    let eligible: Vec<_> = tokens
        .iter()
        .map(|token| token.chars().collect::<Vec<_>>())
        .filter(|token| fuzzy_threshold(token.len()) > 0)
        .take(MAX_FUZZY_TOKENS)
        .collect();
    if eligible.is_empty() {
        return Ok(Vec::new());
    }
    // This virtual table reads the current FTS index, including imports and
    // local overrides. It adds no persistent schema or cached vocabulary.
    connection.execute_batch(
        "CREATE VIRTUAL TABLE IF NOT EXISTS temp.jfp_search_vocab
         USING fts5vocab(main, 'prompts_fts', 'row');",
    )?;
    let mut queries = Vec::new();
    let mut eligibility = HashMap::new();
    for token in eligible {
        let text: String = token.iter().collect();
        let exists = matches_selection(&text)?;
        eligibility.insert(text, exists);
        // A correctly spelled indexed term needs prefix/alias recovery only.
        if !exists {
            queries.push(token);
        }
    }
    if queries.is_empty() {
        return Ok(Vec::new());
    }

    let mut terms = BTreeSet::new();
    // Indexed ranges follow the query throughout the alphabet. Leading-edit
    // anchors recover common first-letter mistakes without scanning unrelated
    // vocabulary or making later-alphabet terms permanently unreachable.
    let mut statement = connection.prepare(
        "SELECT substr(term, 1, ?1), doc FROM temp.jfp_search_vocab
         WHERE term >= ?2 AND term < ?3 ORDER BY term LIMIT ?4",
    )?;
    for query in queries {
        let prefixes = candidate_prefixes(&query);
        let secondary_limit = ((MAX_VOCABULARY_ROWS / MAX_FUZZY_TOKENS - 256)
            / prefixes.len().saturating_sub(1).max(1)).clamp(1, 16);
        let mut seen = HashSet::new();
        let mut best = Vec::new();
        for (index, prefix) in prefixes.into_iter().enumerate() {
            let end = format!("{prefix}\u{10ffff}");
            let rows = statement.query_map(
                rusqlite::params![MAX_TOKEN_CHARS + 3, prefix, end, if index == 0 { 256 } else { secondary_limit }],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
            )?;
            for row in rows {
                let (term, documents) = row?;
                if !seen.insert(term.clone()) {
                    continue;
                }
                let characters: Vec<_> = term.chars().collect();
                if characters.len() > MAX_TOKEN_CHARS + 2 || characters.starts_with(&query) {
                    continue; // Overlong terms or matches already covered by prefixes.
                }
                if let Some(distance) = edit_distance(&query, &characters, fuzzy_threshold(query.len())) {
                    // The vocabulary is shared by all categories and tags.
                    // Excluded terms must not occupy the bounded variant slots
                    // or prevent correction to an eligible prompt's spelling.
                    let matches = match eligibility.get(&term) {
                        Some(matches) => *matches,
                        None => {
                            let matches = matches_selection(&term)?;
                            eligibility.insert(term.clone(), matches);
                            matches
                        }
                    };
                    if !matches {
                        continue;
                    }
                    best.push((distance, -documents, term));
                    best.sort();
                    best.truncate(MAX_VARIANTS_PER_TOKEN);
                }
            }
        }
        terms.extend(best.into_iter().map(|(_, _, term)| term));
    }
    Ok(terms.into_iter().collect())
}

fn candidate_prefixes(query: &[char]) -> Vec<String> {
    let primary: String = query.iter().take(2).collect();
    let mut prefixes = BTreeSet::new();
    for length in 3..=query.len().min(8) {
        prefixes.insert(query.iter().take(length).collect::<String>());
    }
    // English development terms dominate the curated synonym map. Include
    // authored leading characters as well, so existing non-ASCII prefixes work.
    let alphabet: BTreeSet<_> = ('a'..='z').chain(query.iter().take(3).copied()).collect();
    for position in 0..2 {
        for &character in &alphabet {
            let mut changed = query.to_vec();
            changed[position] = character;
            prefixes.insert(changed.iter().take(3).collect());
            let mut inserted = query.to_vec();
            inserted.insert(position, character);
            prefixes.insert(inserted.iter().take(3).collect());
        }
    }
    for position in 0..3 {
        let mut deleted = query.to_vec();
        deleted.remove(position);
        prefixes.insert(deleted.iter().take(3).collect());
    }
    for position in 0..2 {
        let mut swapped = query.to_vec();
        swapped.swap(position, position + 1);
        prefixes.insert(swapped.iter().take(3).collect());
    }
    prefixes.remove(&primary);
    std::iter::once(primary).chain(prefixes).collect()
}

/// Banded optimal-string-alignment distance: insertion, deletion, substitution
/// and adjacent transposition. Three bounded rows avoid quadratic allocation.
fn edit_distance(a: &[char], b: &[char], maximum: usize) -> Option<usize> {
    if a.len().abs_diff(b.len()) > maximum {
        return None;
    }
    let mut previous: Vec<_> = (0..=b.len()).collect();
    let mut older = vec![maximum + 1; b.len() + 1];
    for i in 1..=a.len() {
        let mut current = vec![maximum + 1; b.len() + 1];
        current[0] = i;
        let start = i.saturating_sub(maximum).max(1);
        let end = (i + maximum).min(b.len());
        for j in start..=end {
            current[j] = (previous[j] + 1)
                .min(current[j - 1] + 1)
                .min(previous[j - 1] + usize::from(a[i - 1] != b[j - 1]));
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                current[j] = current[j].min(older[j - 2] + 1);
            }
        }
        if current.iter().copied().min().unwrap_or(maximum + 1) > maximum {
            return None;
        }
        older = previous;
        previous = current;
    }
    (previous[b.len()] <= maximum).then_some(previous[b.len()])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expansion_is_literal_one_hop_and_bounded() {
        let tokens = tokenize("DOCS/docs + perf (OR) \"fix\"");
        assert_eq!(tokens, ["docs", "perf", "or", "fix"]);
        assert_eq!(prefix_query(&tokenize("brainst")), "\"brainst\"*");
        let aliases = alias_query(&tokenize("docs"));
        assert!(aliases.contains("\"documentation\""));
        assert!(aliases.contains("\"readme\""));
        assert_eq!(alias_query(&tokenize("documentation")), "\"docs\"");
        assert!(!alias_query(&tokenize("repair")).contains("\"debug\""));
        assert!(prefix_query(&tokenize("x")).is_empty());
        let long = "x".repeat(MAX_TOKEN_CHARS + 1);
        assert!(prefix_query(&[long]).is_empty());
        let many = (0..100).map(|n| format!("term{n}")).collect::<Vec<_>>();
        assert_eq!(prefix_query(&many).split(" OR ").count(), MAX_EXPANSION_TOKENS);
    }

    #[test]
    fn typo_distance_handles_boundaries_unicode_and_transposition() {
        for (left, right, maximum, expected) in [
            ("review", "review", 1, Some(0)),
            ("reviw", "review", 1, Some(1)),
            ("reviwe", "review", 1, Some(1)),
            ("erview", "review", 1, Some(1)),
            ("xeview", "review", 1, Some(1)),
            ("eview", "review", 1, Some(1)),
            ("documntation", "documentation", 2, Some(1)),
            ("résume", "résumé", 1, Some(1)),
            ("abc", "xyz", 2, None),
            ("abc", "abcdef", 2, None),
        ] {
            assert_eq!(edit_distance(&left.chars().collect::<Vec<_>>(), &right.chars().collect::<Vec<_>>(), maximum), expected, "{left} / {right}");
        }
        assert_eq!(fuzzy_threshold(3), 0);
        assert_eq!(fuzzy_threshold(4), 1);
        assert_eq!(fuzzy_threshold(7), 2);
        assert_eq!(fuzzy_threshold(MAX_TOKEN_CHARS + 1), 0);
    }

    #[test]
    fn lower_tiers_preserve_scores_and_survive_numeric_resorting() {
        let result = |id: &str, score| (Prompt::new(id, id, "body"), score);
        let mut results = vec![result("z-exact", 0.000002)];
        append_lower_tier(&mut results, vec![result("z-exact", 30.0), result("b-prefix", 10.0), result("a-prefix", 10.0)], 10);
        append_lower_tier(&mut results, vec![result("first-alias", 500.0)], 10);
        append_lower_tier(&mut results, vec![result("first-typo", 900.0)], 10);
        results.sort_by(|(a, x), (b, y)| y.total_cmp(x).then_with(|| a.id.cmp(&b.id)));
        assert_eq!(results.iter().map(|(prompt, _)| prompt.id.as_str()).collect::<Vec<_>>(), ["z-exact", "a-prefix", "b-prefix", "first-alias", "first-typo"]);
        assert_eq!(results[0].1, 0.000002);
        assert!(results.iter().all(|(_, score)| score.is_finite() && *score > 0.0));
        assert!(results[1].1 <= results[0].1 * 0.5);
        assert!(results[3].1 <= results[2].1 * 0.5);
        assert!(results[4].1 <= results[3].1 * 0.5);
    }

    #[test]
    fn vocabulary_shortlists_reach_late_terms_and_follow_live_index_updates() -> Result<()> {
        let connection = Connection::open_in_memory()?;
        connection.execute_batch("CREATE VIRTUAL TABLE prompts_fts USING fts5(content);")?;
        let earlier = (0..MAX_VOCABULARY_ROWS + 32)
            .map(|index| format!("aardvark{index:05}"))
            .collect::<Vec<_>>().join(" ");
        connection.execute("INSERT INTO prompts_fts(rowid, content) VALUES(1, ?1)", [earlier])?;
        connection.execute("INSERT INTO prompts_fts(rowid, content) VALUES(2, 'workflow review')", [])?;
        let matches_selection = |term: &str| -> Result<bool> {
            Ok(connection.query_row(
                "SELECT EXISTS(SELECT 1 FROM prompts_fts WHERE prompts_fts MATCH ?1)",
                [literal_query([term])],
                |row| row.get(0),
            )?)
        };
        for (query, expected) in [
            ("wrokflow", "workflow"), ("reviwe", "review"),
            ("xeview", "review"), ("eview", "review"),
            ("xreview", "review"), ("erview", "review"),
        ] {
            assert!(fuzzy_terms(&connection, &tokenize(query), &matches_selection)?.contains(&expected.to_string()), "{query}");
        }
        // The temp vocabulary already exists. Updating the same connection's
        // FTS rows must immediately retire old terms and expose the new ones.
        connection.execute("UPDATE prompts_fts SET content = 'documentation' WHERE rowid = 2", [])?;
        assert!(fuzzy_terms(&connection, &tokenize("reviwe"), &matches_selection)?.is_empty());
        assert_eq!(fuzzy_terms(&connection, &tokenize("documntation"), &matches_selection)?, ["documentation"]);
        Ok(())
    }
}
