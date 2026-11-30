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
    #[serde(default)]
    meta: serde_json::Map<String, serde_json::Value>,
    pub prompts: Vec<Prompt>,
    #[serde(default)]
    pub bundles: Vec<CatalogBundle>,
    #[serde(default)]
    pub workflows: Vec<Workflow>,
}

impl RegistryPayload {
    /// Check the publisher's declared counts before replacing the installed catalog.
    pub fn into_snapshot(self, etag: Option<String>) -> anyhow::Result<RegistryResponse> {
        for (field, actual) in [
            ("promptCount", self.prompts.len()),
            ("totalPromptCount", self.prompts.len()),
            ("bundleCount", self.bundles.len()),
            ("workflowCount", self.workflows.len()),
        ] {
            if let Some(declared) = self.meta.get(field) {
                anyhow::ensure!(
                    declared.as_u64() == Some(actual as u64),
                    "Registry metadata {field} declares {declared}, but the response contains {actual}"
                );
            }
        }
        Ok(RegistryResponse::Snapshot {
            prompts: self.prompts,
            bundles: self.bundles,
            workflows: self.workflows,
            etag,
        })
    }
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

#[cfg(test)]
mod tests {
    use super::RegistryPayload;
    use serde_json::json;

    #[test]
    fn accepts_complete_catalogs_including_empty_and_legacy_feeds() {
        for input in [
            json!({"prompts": []}),
            json!({"prompts": [], "meta": {"promptCount": 0, "totalPromptCount": 0, "bundleCount": 0, "workflowCount": 0}}),
            json!({"prompts": [{"id":"one","title":"One","content":"body"}], "meta":{"promptCount":1, "totalPromptCount":1}}),
        ] {
            let payload: RegistryPayload = serde_json::from_value(input).unwrap();
            assert!(payload.into_snapshot(None).is_ok());
        }
    }

    #[test]
    fn rejects_snapshots_that_disagree_with_published_counts() {
        for (field, declared) in [
            ("promptCount", json!(1)), ("totalPromptCount", json!(2)), ("bundleCount", json!(1)),
            ("workflowCount", json!(1)), ("promptCount", json!(-1)), ("promptCount", json!("0")),
            ("promptCount", serde_json::Value::Null),
        ] {
            let input = json!({"prompts": [], "meta": {(field): declared}});
            let payload: RegistryPayload = serde_json::from_value(input).unwrap();
            assert!(payload.into_snapshot(Some("new".to_owned())).is_err(), "{field}");
        }
    }
}
