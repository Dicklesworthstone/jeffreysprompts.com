//! Export the installed prompt catalog as a dependency graph.

use std::collections::{BTreeSet, HashMap};
use std::fmt::Write;
use std::process::ExitCode;

use serde::Serialize;
use serde_json::json;

use crate::storage::{Database, DependencyCatalog};

#[derive(PartialEq, Eq, PartialOrd, Ord, Serialize)]
struct Node {
    #[serde(rename = "type")]
    kind: &'static str,
    id: String,
    title: String,
}

#[derive(PartialEq, Eq, PartialOrd, Ord, Serialize)]
struct Edge {
    #[serde(rename = "type")]
    kind: String,
    from: String,
    to: String,
    #[serde(skip)]
    target_kind: &'static str,
}

#[derive(Default)]
struct Graph {
    nodes: BTreeSet<Node>,
    edges: BTreeSet<Edge>,
}

impl Graph {
    fn from_catalog(catalog: DependencyCatalog) -> Self {
        let mut graph = Graph::default();
        for bundle in catalog.bundles {
            for id in bundle.prompt_ids {
                if catalog.titles.contains_key(&id) {
                    graph.edge(id, "bundle", &bundle.id);
                }
            }
            graph.node("bundle", bundle.id, bundle.title);
        }
        for workflow in catalog.workflows {
            for step in workflow.steps {
                if catalog.titles.contains_key(&step.prompt_id) {
                    graph.edge(step.prompt_id, "workflow", &workflow.id);
                }
            }
            graph.node("workflow", workflow.id, workflow.title);
        }
        for (kind, pairs) in [("category", catalog.categories), ("tag", catalog.tags)] {
            for (id, value) in pairs {
                graph.edge(id, kind, &value);
                graph.node(kind, value.clone(), value);
            }
        }
        for (id, title) in catalog.titles {
            graph.node("prompt", id, title);
        }
        graph
    }

    fn node(&mut self, kind: &'static str, id: String, title: String) {
        self.nodes.insert(Node { kind, id, title });
    }

    fn edge(&mut self, from: String, kind: &'static str, to: &str) {
        self.edges.insert(Edge {
            kind: format!("prompt->{kind}"),
            from,
            to: to.to_owned(),
            target_kind: kind,
        });
    }

    fn diagram(&self, mermaid: bool) -> String {
        let mut output = if mermaid {
            String::from("graph TD\n")
        } else {
            String::from(
                "digraph PromptGraph {\n  rankdir=LR;\n  node [shape=box, style=rounded];\n",
            )
        };
        // Numeric identifiers avoid collisions between typed IDs and keep registry text out of the syntax.
        let mut identifiers = HashMap::new();
        for (index, node) in self.nodes.iter().enumerate() {
            identifiers.insert((node.kind, node.id.as_str()), index);
            let kind = node.kind;
            let title = node.title.split_whitespace().collect::<Vec<_>>().join(" ");
            let label = format!("{}{}: {title}", kind[..1].to_uppercase(), &kind[1..]);
            if mermaid {
                let escaped = label
                    .replace('#', "#35;")
                    .replace('&', "#38;")
                    .replace('"', "#quot;")
                    .replace('<', "#lt;")
                    .replace('>', "#gt;")
                    .replace(char::from(96), "#96;");
                writeln!(output, "  n{index}[\"{escaped}\"]").unwrap();
            } else {
                let escaped = label.replace('\\', "\\\\").replace('"', "\\\"");
                writeln!(output, "  n{index} [label=\"{escaped}\"];").unwrap();
            }
        }
        for edge in &self.edges {
            let from = identifiers[&("prompt", edge.from.as_str())];
            let to = identifiers[&(edge.target_kind, edge.to.as_str())];
            let kind = edge.target_kind;
            if mermaid {
                writeln!(output, "  n{from} -->|{kind}| n{to}").unwrap();
            } else {
                writeln!(output, "  n{from} -> n{to} [label=\"{kind}\"];").unwrap();
            }
        }
        if !mermaid {
            output.push_str("}\n");
        }
        output
    }
}

pub fn run(
    action: &str,
    format: &str,
    include_meta: bool,
    explicit_json: bool,
    use_json: bool,
) -> ExitCode {
    let fail = |code: &str, message: String| {
        if use_json {
            println!(
                "{}",
                json!({ "error": true, "code": code, "message": message })
            );
        } else {
            eprintln!("{message}");
        }
        ExitCode::FAILURE
    };
    if action != "export" {
        return fail(
            "unknown_action",
            format!("Unknown graph action: {action}. Available: export"),
        );
    }
    let format = format.to_ascii_lowercase();
    if !matches!(format.as_str(), "json" | "dot" | "mermaid") {
        return fail(
            "invalid_format",
            format!("Unsupported format: {format}. Supported: json, dot, mermaid"),
        );
    }

    let graph = match Database::open_catalog().and_then(|db| db.dependency_catalog(include_meta)) {
        Ok(catalog) => Graph::from_catalog(catalog),
        Err(e) => return fail("database_error", e.to_string()),
    };
    let diagram = (format != "json").then(|| graph.diagram(format == "mermaid"));
    if explicit_json || (format == "json" && use_json) {
        let mut payload = json!({
            "generatedAt": chrono::Utc::now().to_rfc3339(),
            "nodes": graph.nodes, "edges": graph.edges,
            "totals": {"nodes": graph.nodes.len(), "edges": graph.edges.len()}
        });
        if let Some(diagram) = diagram {
            payload["graph"] = diagram.trim_end().into();
            payload["format"] = format.into();
        }
        println!("{payload}");
    } else if let Some(diagram) = diagram {
        print!("{diagram}");
    } else {
        println!(
            "Prompt Dependency Graph\n\nNodes: {}\nEdges: {}\nUse --json to export the full graph.",
            graph.nodes.len(),
            graph.edges.len()
        );
    }
    ExitCode::SUCCESS
}
