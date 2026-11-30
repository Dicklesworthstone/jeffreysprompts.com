//! Offline snapshot of the public TypeScript registry.
//! Regenerate with `bun crates/jfp/scripts/generate-catalog.ts`.

use std::sync::LazyLock;

use serde::Deserialize;

use crate::types::Prompt;

#[derive(Deserialize)]
pub struct CatalogBundle {
    pub id: String,
    pub title: String,
    pub description: Option<String>,
    #[serde(rename = "promptIds")]
    pub prompt_ids: Vec<String>,
}

#[derive(Deserialize)]
struct Catalog {
    prompts: Vec<Prompt>,
    bundles: Vec<CatalogBundle>,
}

static CATALOG: LazyLock<Catalog> = LazyLock::new(|| {
    serde_json::from_str(include_str!("catalog.json")).expect("valid embedded public catalog")
});

pub fn bundled_prompts() -> Vec<Prompt> {
    CATALOG.prompts.clone()
}

pub fn bundled_bundles() -> &'static [CatalogBundle] {
    &CATALOG.bundles
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_bundled_prompts_not_empty() {
        let prompts = bundled_prompts();
        assert!(!prompts.is_empty());
    }

    #[test]
    fn test_bundled_prompts_have_required_fields() {
        for prompt in bundled_prompts() {
            assert!(!prompt.id.is_empty());
            assert!(!prompt.title.is_empty());
            assert!(!prompt.content.is_empty());
        }
    }

    #[test]
    fn test_featured_prompts_exist() {
        let prompts = bundled_prompts();
        let featured: Vec<_> = prompts.iter().filter(|p| p.featured).collect();
        assert!(!featured.is_empty());
    }
}
