//! Prompt types
//!
//! From EXISTING_JFP_STRUCTURE.md section 7:
//! SyncedPrompt: { id, title, content, description?, category?, tags?, saved_at }

use serde::{Deserialize, Serialize};

/// Variable definition within a prompt template
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PromptVariable {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(rename = "type", default)]
    pub var_type: VariableType,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub default: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<String>,
}

/// Variable types supported by prompts
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "lowercase")]
pub enum VariableType {
    #[default]
    Text,
    Multiline,
    File,
    Path,
    Select,
}

/// Authored guidance and discovery fields shared with the web registry.
/// Flattened into the prompt's top-level JSON representation.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PromptMetadata {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub twitter: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub difficulty: Option<PromptDifficulty>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimated_tokens: Option<serde_json::Number>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub when_to_use: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tips: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub examples: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub changelog: Vec<PromptChange>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum PromptDifficulty {
    Beginner,
    Intermediate,
    Advanced,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PromptChange {
    pub version: String,
    pub date: String,
    #[serde(rename = "type")]
    pub change_type: PromptChangeType,
    pub summary: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum PromptChangeType {
    Improvement,
    Fix,
    Breaking,
}

/// Core prompt structure
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Prompt {
    pub id: String,
    pub title: String,
    pub content: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub variables: Vec<PromptVariable>,
    #[serde(default)]
    pub featured: bool,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(flatten)]
    pub metadata: PromptMetadata,
    /// For synced/saved prompts
    #[serde(default)]
    pub saved_at: Option<String>,
    /// Local prompt indicator
    #[serde(default)]
    pub is_local: bool,
}

impl Prompt {
    /// Create a new prompt with required fields
    pub fn new(id: impl Into<String>, title: impl Into<String>, content: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            title: title.into(),
            content: content.into(),
            description: None,
            category: None,
            tags: Vec::new(),
            variables: Vec::new(),
            featured: false,
            version: None,
            author: None,
            metadata: PromptMetadata::default(),
            saved_at: None,
            is_local: false,
        }
    }

    /// Get content preview (first N lines)
    #[allow(dead_code)]
    pub fn preview(&self, lines: usize) -> String {
        self.content
            .lines()
            .take(lines)
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// Check if prompt matches a category filter
    pub fn matches_category(&self, category: &str) -> bool {
        self.category
            .as_ref()
            .is_some_and(|c| c.eq_ignore_ascii_case(category))
    }

    /// Check if prompt has a specific tag
    pub fn has_tag(&self, tag: &str) -> bool {
        self.tags.iter().any(|t| t.eq_ignore_ascii_case(tag))
    }
}

/// Summary view of a prompt for list output
#[derive(Debug, Serialize)]
pub struct PromptSummary {
    pub id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    pub featured: bool,
}

impl From<&Prompt> for PromptSummary {
    fn from(p: &Prompt) -> Self {
        Self {
            id: p.id.clone(),
            title: p.title.clone(),
            description: p.description.clone(),
            category: p.category.clone(),
            tags: p.tags.clone(),
            featured: p.featured,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_prompt_new() {
        let p = Prompt::new("test-id", "Test Title", "Test content");
        assert_eq!(p.id, "test-id");
        assert_eq!(p.title, "Test Title");
        assert_eq!(p.content, "Test content");
        assert!(!p.featured);
        assert!(p.tags.is_empty());
    }

    #[test]
    fn test_matches_category() {
        let mut p = Prompt::new("id", "title", "content");
        p.category = Some("Testing".to_string());
        assert!(p.matches_category("testing"));
        assert!(p.matches_category("Testing"));
        assert!(!p.matches_category("other"));
    }

    #[test]
    fn test_has_tag() {
        let mut p = Prompt::new("id", "title", "content");
        p.tags = vec!["rust".to_string(), "CLI".to_string()];
        assert!(p.has_tag("rust"));
        assert!(p.has_tag("cli"));
        assert!(!p.has_tag("python"));
    }

    #[test]
    fn authored_metadata_roundtrips_without_changing_the_wire_shape() {
        let original = serde_json::json!({
            "id": "full-prompt", "title": "Full prompt", "content": "Template {{PROJECT}}",
            "twitter": "@author", "difficulty": "advanced", "estimatedTokens": 42.5,
            "created": "2026-11-01", "updatedAt": "2026-11-02",
            "whenToUse": ["Before a release"], "tips": ["Read the output"],
            "examples": ["Review this project"],
            "changelog": [{"version": "1.1.0", "date": "2026-11-02", "type": "fix", "summary": "Clearer guidance"}],
            "variables": [{"name": "PROJECT", "label": "Project name", "type": "text"}]
        });
        let prompt: Prompt = serde_json::from_value(original.clone()).unwrap();
        let result = serde_json::to_value(&prompt).unwrap();
        for (key, value) in original.as_object().unwrap() {
            if key != "variables" {
                assert_eq!(&result[key], value, "lost field {key}");
            }
        }
        assert_eq!(result["variables"][0]["label"], "Project name");
        assert!(result.get("metadata").is_none());
        assert_eq!(serde_json::from_value::<Prompt>(result).unwrap(), prompt);
    }

    #[test]
    fn older_prompts_keep_optional_metadata_absent() {
        let prompt: Prompt = serde_json::from_value(serde_json::json!({
            "id": "old", "title": "Old", "content": "Old content",
            "variables": [{"name": "NAME"}]
        })).unwrap();
        assert_eq!(prompt.metadata, PromptMetadata::default());
        assert_eq!(prompt.variables[0].label, None);
        let result = serde_json::to_value(prompt).unwrap();
        for key in ["twitter", "difficulty", "estimatedTokens", "created", "updatedAt", "whenToUse", "tips", "examples", "changelog"] {
            assert!(result.get(key).is_none(), "unexpected field {key}");
        }
        assert!(result["variables"][0].get("label").is_none());
    }
}
