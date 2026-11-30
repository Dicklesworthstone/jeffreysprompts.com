//! Offline snapshot of the public TypeScript registry.
//! Regenerate with `bun crates/jfp/scripts/generate-catalog.ts`.

use std::sync::LazyLock;

use crate::types::{CatalogBundle, Prompt, RegistryPayload, Workflow};

static CATALOG: LazyLock<RegistryPayload> = LazyLock::new(|| {
    serde_json::from_str(include_str!("catalog.json")).expect("valid embedded public catalog")
});

pub fn bundled_prompts() -> Vec<Prompt> {
    CATALOG.prompts.clone()
}

pub fn bundled_bundles() -> &'static [CatalogBundle] {
    &CATALOG.bundles
}

pub fn bundled_workflows() -> &'static [Workflow] {
    &CATALOG.workflows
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
