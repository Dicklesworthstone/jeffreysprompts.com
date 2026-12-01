//! Wire types shared by the embedded catalog, HTTP refresh, and SQLite.

use serde::{Deserialize, Serialize};

use super::Prompt;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogBundle {
    pub id: String,
    pub title: String,
    pub description: Option<String>,
    #[serde(rename = "promptIds")]
    pub prompt_ids: Vec<String>,
    #[serde(default)]
    pub workflow: Option<String>,
    #[serde(rename = "whenToUse", default)]
    pub when_to_use: Vec<String>,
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

/// Browser workflow imports check encoded file bytes separately from string lengths.
pub const MAX_WORKFLOW_FILE_BYTES: usize = 256 * 1024;

impl Workflow {
    /// Match the workflow builder's definition schema, including JS UTF-16 lengths.
    pub fn validate_file(&mut self) -> anyhow::Result<()> {
        fn length(value: &str, min: usize, max: usize) -> bool {
            (min..=max).contains(&value.encode_utf16().take(max + 1).count())
        }
        anyhow::ensure!(
            self.id.len() <= 100 && self.id.split('-').all(|part| !part.is_empty()
                && part.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())),
            "Workflow ID must be a lowercase slug of at most 100 characters"
        );
        // ECMAScript trim includes the byte order mark and excludes NEL.
        let title = self.title.trim_matches(|c: char| c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace()));
        anyhow::ensure!(length(title, 1, 200), "Workflow title must contain 1 to 200 characters");
        anyhow::ensure!(length(&self.description, 0, 2000), "Workflow description exceeds 2000 characters");
        anyhow::ensure!((1..=200).contains(&self.steps.len()), "Workflow must contain 1 to 200 steps");
        let mut ids = std::collections::HashSet::new();
        for step in &self.steps {
            anyhow::ensure!(length(&step.id, 1, 100), "Step ID must contain 1 to 100 characters");
            anyhow::ensure!(ids.insert(&step.id), "Workflow step IDs must be unique");
            anyhow::ensure!(length(&step.prompt_id, 1, 200), "Prompt ID must contain 1 to 200 characters");
            anyhow::ensure!(length(&step.note, 0, 4000), "Workflow step note exceeds 4000 characters");
        }
        anyhow::ensure!(
            self.when_to_use.len() <= 20 && self.when_to_use.iter().all(|use_case| length(use_case, 0, 1000)),
            "Workflow supports at most 20 use cases of up to 1000 characters"
        );
        if title.len() != self.title.len() {
            self.title = title.to_owned();
        }
        Ok(())
    }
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
    #[test]
    fn missing_or_malformed_prompt_lists_are_not_empty_snapshots() {
        for input in [
            json!({}), json!({"meta":{"promptCount":0}}),
            json!({"prompts":null}), json!({"prompts":{}}), json!({"prompts":[{}]}),
        ] {
            assert!(serde_json::from_value::<RegistryPayload>(input).is_err());
        }
    }

}
