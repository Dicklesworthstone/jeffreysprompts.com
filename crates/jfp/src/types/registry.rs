//! Wire types shared by the embedded catalog, HTTP refresh, and SQLite.

use serde::{Deserialize, Serialize};

use super::Prompt;

#[derive(Clone, Deserialize)]
pub struct CatalogBundle {
    pub id: String,
    pub title: String,
    pub description: Option<String>,
    #[serde(rename = "promptIds")]
    pub prompt_ids: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowStep {
    pub id: String,
    pub prompt_id: String,
    pub note: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Workflow {
    pub id: String,
    pub title: String,
    pub description: String,
    pub when_to_use: Vec<String>,
    pub steps: Vec<WorkflowStep>,
}

#[derive(Deserialize)]
pub struct RegistryPayload {
    pub prompts: Vec<Prompt>,
    #[serde(default)]
    pub bundles: Vec<CatalogBundle>,
    #[serde(default)]
    pub workflows: Vec<Workflow>,
}

pub enum RegistryResponse {
    Snapshot {
        prompts: Vec<Prompt>,
        bundles: Vec<CatalogBundle>,
        workflows: Vec<Workflow>,
        etag: Option<String>,
    },
    NotModified,
}
