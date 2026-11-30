//! Wire types shared by the embedded catalog, HTTP refresh, and SQLite.

use serde::Deserialize;

use super::Prompt;

#[derive(Clone, Deserialize)]
pub struct CatalogBundle {
    pub id: String,
    pub title: String,
    pub description: Option<String>,
    #[serde(rename = "promptIds")]
    pub prompt_ids: Vec<String>,
}

#[derive(Deserialize)]
pub struct RegistryPayload {
    pub prompts: Vec<Prompt>,
    #[serde(default)]
    pub bundles: Vec<CatalogBundle>,
}

pub enum RegistryResponse {
    Snapshot {
        prompts: Vec<Prompt>,
        bundles: Vec<CatalogBundle>,
        etag: Option<String>,
    },
    NotModified,
}
