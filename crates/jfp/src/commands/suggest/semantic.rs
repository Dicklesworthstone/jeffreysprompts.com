//! Offline projection used by the TypeScript CLI's semantic search fallback.
//! Hash whole tokens and character trigrams into a fixed-size unit vector.

pub(in crate::commands) type Embedding = [f64; 128];

fn hash(units: &[u16]) -> u32 {
    units.iter().fold(2166136261, |state, &unit| {
        (state ^ u32::from(unit)).wrapping_mul(16777619)
    })
}

pub(in crate::commands) fn embedding(text: &str) -> Embedding {
    let mut vector = [0.0_f64; 128];
    let text = text.to_lowercase();
    for word in text.split(|c: char| !c.is_alphanumeric() && c != '+' && c != '#') {
        if word.is_empty()
            || matches!(word, "a" | "an" | "the" | "and" | "or" | "but" | "of" | "is"
                | "are" | "was" | "were" | "be" | "been")
        {
            continue;
        }
        // JS hashes UTF-16 code units, including both halves of a surrogate pair.
        let units: Vec<_> = word.encode_utf16().collect();
        if units.len() == 1 && !matches!(word, "c" | "r" | "v" | "x" | "k") {
            continue;
        }
        vector[hash(&units) as usize % 128] += 2.0;
        for trigram in units.windows(3) {
            let h = hash(trigram);
            for shift in 0..3 {
                let index = h.wrapping_mul(shift + 1) as usize % 128;
                vector[index] += if h & (1 << shift) == 0 { -1.0 } else { 1.0 };
            }
        }
    }
    let magnitude = vector.iter().map(|v| v * v).sum::<f64>().sqrt();
    if magnitude > 0.0 {
        for v in &mut vector {
            *v /= magnitude;
        }
    }
    vector
}

pub(in crate::commands) fn similarity(left: &Embedding, right: &Embedding) -> f64 {
    left.iter().zip(right).map(|(a, b)| a * b).sum()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_core_hash_fallback_for_reference_vectors() {
        let query = embedding("Profiling storage");
        // Values from packages/core/src/search/semantic.ts hashEmbedding.
        for (text, expected) in [
            ("Storage Profile", 0.7726832945548977),
            ("Storage Recipes", 0.5292377467571568),
            ("管理工具", 0.04564354645876385),
        ] {
            assert!((similarity(&query, &embedding(text)) - expected).abs() < 1e-12);
        }
    }

    #[test]
    fn empty_vectors_are_finite_and_language_tokens_survive_filtering() {
        assert_eq!(embedding("the & is").iter().copied().sum::<f64>(), 0.0);
        let word = embedding("C");
        assert!((similarity(&word, &word) - 1.0).abs() < 1e-12);
    }
}
