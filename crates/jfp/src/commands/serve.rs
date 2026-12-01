//! Native MCP access to the installed SQLite catalog. Only protocol messages
//! reach stdout; tool inputs are strings, never host filenames or commands.

use std::collections::BTreeMap;
use std::hash::{Hash, Hasher};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, ErrorCode, ErrorData,
    GetPromptRequestParams, GetPromptResponse, GetPromptResult, Implementation, ListPromptsResult,
    ListResourcesResult, ListToolsResult, PaginatedRequestParams, Prompt as McpPrompt,
    PromptArgument, PromptMessage, ReadResourceRequestParams, ReadResourceResponse,
    ReadResourceResult, Resource, ResourceContents, Role, ServerCapabilities, ServerConfig, Tool,
    ToolAnnotations,
};
use rmcp::service::{QuitReason, RequestContext, ServerInitializeError};
use rmcp::transport::{async_rw::AsyncRwTransport, io::stdio_pipes};
use rmcp::{RoleServer, ServerHandler, ServiceExt};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};

use crate::commands::export::format_bundle;
use crate::commands::render::{DEFAULT_MAX_CONTEXT, compile_text};
use crate::commands::workflows::{compile_literal, markdown, parse_inputs};
use crate::storage::{Database, db_path};
use crate::types::{CatalogBundle, Prompt, Workflow};

const PAGE_SIZE: usize = 100;
const MAX_REQUEST_BYTES: usize = 2 * 1024 * 1024;

struct Catalog {
    path: PathBuf,
    prompts: Vec<Prompt>,
    bundles: Vec<CatalogBundle>,
    workflows: Vec<Workflow>,
    revision: String,
    search: Database,
}

impl Catalog {
    fn load() -> Result<Self> {
        let db = Database::open_installed_catalog()?;
        let (prompts, bundles, workflows) = Self::read_snapshot(&db, false)?;
        Self::from_snapshot(db_path(), prompts, bundles, workflows)
    }

    fn read_snapshot(db: &Database, strict: bool) -> Result<(Vec<Prompt>, Vec<CatalogBundle>, Vec<Workflow>)> {
        let (mut prompts, mut bundles, mut workflows) = db.snapshot_catalog()?;
        // MCP already maintains its own in-memory search index. Merge the
        // current scratchpad directly into this snapshot on startup and reload.
        let locals = crate::registry::local::read_catalog(strict)?;
        workflows = crate::registry::local::merge_workflows(workflows, &locals.workflows);
        if !locals.prompts.is_empty() {
            let mut merged = BTreeMap::new();
            for prompt in prompts.into_iter().chain(locals.prompts) {
                merged.insert(prompt.id.clone(), prompt);
            }
            prompts = merged.into_values().collect();
        } else {
            prompts.sort_by(|left, right| left.id.cmp(&right.id));
        }
        // Advertise only resources whose complete contents exist in this snapshot.
        bundles.retain(|bundle| {
            !bundle.prompt_ids.is_empty() && bundle.prompt_ids.iter().all(|id| {
                prompts.binary_search_by(|prompt| prompt.id.cmp(id)).is_ok()
            })
        });
        bundles.sort_by(|left, right| left.id.cmp(&right.id));
        workflows.retain(|workflow| {
            workflow.steps.iter().all(|step| {
                prompts
                    .binary_search_by(|prompt| prompt.id.cmp(&step.prompt_id))
                    .is_ok()
            })
        });
        workflows.sort_by(|left, right| left.id.cmp(&right.id));
        Ok((prompts, bundles, workflows))
    }

    fn from_snapshot(
        path: PathBuf,
        prompts: Vec<Prompt>,
        bundles: Vec<CatalogBundle>,
        workflows: Vec<Workflow>,
    ) -> Result<Self> {
        let revision = Self::revision(&prompts, &bundles, &workflows)?;
        let mut search = Database::in_memory()?;
        search.bulk_upsert_prompts(&prompts)?;
        Ok(Self {
            path,
            prompts,
            bundles,
            workflows,
            revision,
            search,
        })
    }

    fn revision(prompts: &[Prompt], bundles: &[CatalogBundle], workflows: &[Workflow]) -> Result<String> {
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        serde_json::to_vec(&(prompts, bundles, workflows))?.hash(&mut hasher);
        Ok(format!("{:016x}", hasher.finish()))
    }

    fn reload(&mut self) -> Result<()> {
        // A removed or unreadable catalog must not silently resurrect bundled
        // records. Only first startup is allowed to seed a brand-new store.
        ensure!(
            self.path.is_file(),
            "The installed prompt database is unavailable"
        );
        let db = Database::open_at(&self.path)?;
        let (prompts, bundles, workflows) = Self::read_snapshot(&db, true)?;
        if prompts != self.prompts {
            // Publish data and its search index together, including an explicit
            // empty import. Failed reads/rebuilds leave this snapshot untouched.
            *self = Self::from_snapshot(self.path.clone(), prompts, bundles, workflows)?;
        } else if bundles != self.bundles || workflows != self.workflows {
            self.revision = Self::revision(&prompts, &bundles, &workflows)?;
            self.bundles = bundles;
            self.workflows = workflows;
        }
        Ok(())
    }

    fn prompt(&self, id: &str) -> Option<&Prompt> {
        self.prompts
            .binary_search_by(|prompt| prompt.id.as_str().cmp(id))
            .ok()
            .map(|index| &self.prompts[index])
    }

    fn page(
        &self,
        request: Option<PaginatedRequestParams>,
        count: usize,
    ) -> Result<(usize, usize, Option<String>), ErrorData> {
        let offset = match request.and_then(|params| params.cursor) {
            None => 0,
            Some(cursor) => {
                let (revision, offset) = cursor.split_once(':').ok_or_else(invalid_cursor)?;
                if revision != self.revision {
                    return Err(ErrorData::invalid_params(
                        "The catalog changed; restart discovery without a cursor",
                        None,
                    ));
                }
                let offset = offset.parse::<usize>().map_err(|_| invalid_cursor())?;
                if offset > count || offset % PAGE_SIZE != 0 {
                    return Err(invalid_cursor());
                }
                offset
            }
        };
        let end = offset.saturating_add(PAGE_SIZE).min(count);
        let next = (end < count).then(|| format!("{}:{end}", self.revision));
        Ok((offset, end, next))
    }
}

fn invalid_cursor() -> ErrorData {
    ErrorData::invalid_params("Invalid discovery cursor", None)
}

#[derive(Clone)]
struct PromptServer {
    catalog: Arc<Mutex<Catalog>>,
}

impl PromptServer {
    fn new() -> Result<Self> {
        Ok(Self {
            catalog: Arc::new(Mutex::new(Catalog::load()?)),
        })
    }

    async fn with_catalog<T: Send + 'static>(
        &self,
        action: impl FnOnce(&Catalog) -> Result<T, ErrorData> + Send + 'static,
    ) -> Result<T, ErrorData> {
        let catalog = Arc::clone(&self.catalog);
        // SQLite reads may wait briefly for a writer. Keep them off the protocol
        // event loop so cancellation, EOF and other messages remain responsive.
        tokio::task::spawn_blocking(move || {
            let mut catalog = catalog.lock().map_err(|_| {
                ErrorData::internal_error("Prompt catalog lock is unavailable", None)
            })?;
            catalog.reload().map_err(|error| {
                eprintln!("MCP catalog reload failed: {error:#}");
                ErrorData::internal_error(
                    "The installed prompt catalog could not be read; try again after recovery",
                    None,
                )
            })?;
            action(&catalog)
        })
        .await
        .map_err(|error| ErrorData::internal_error(error.to_string(), None))?
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SearchInput {
    #[serde(default)]
    query: String,
    category: Option<String>,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default = "default_limit")]
    limit: usize,
}

fn default_limit() -> usize {
    5
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RenderInput {
    id: String,
    #[serde(default)]
    variables: BTreeMap<String, String>,
    context: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RenderWorkflowInput {
    id: String,
    variables: Option<Value>,
    steps: Option<Value>,
}

fn parse_arguments<T: DeserializeOwned>(
    arguments: Option<Map<String, Value>>,
) -> Result<T, CallToolResult> {
    let arguments = arguments.unwrap_or_default();
    if arguments.values().any(Value::is_null) {
        return Err(tool_error(
            "invalid_arguments",
            "Arguments must have the types declared in the tool schema",
        ));
    }
    serde_json::from_value(Value::Object(arguments))
        .map_err(|error| tool_error("invalid_arguments", &error.to_string()))
}

fn tool_error(code: &str, message: &str) -> CallToolResult {
    CallToolResult::structured_error(json!({ "error": code, "message": message }))
}

fn tool_definitions() -> Vec<Tool> {
    let search = json!({
        "type": "object",
        "properties": {
            "query": { "type": "string", "description": "Natural-language search query (up to 4096 UTF-8 bytes)", "maxLength": 4096 },
            "category": { "type": "string", "description": "Filter by category" },
            "tags": { "type": "array", "items": { "type": "string" }, "description": "Match any listed tag" },
            "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 5 }
        },
        "additionalProperties": false
    });
    let render = json!({
        "type": "object",
        "properties": {
            "id": { "type": "string", "minLength": 1, "description": "Prompt ID" },
            "variables": { "type": "object", "additionalProperties": { "type": "string" }, "description": "Literal variable values. Supply file contents, never a filename to read." },
            "context": { "type": "string", "description": "Literal context to append; capped at 204800 UTF-8 bytes" }
        },
        "required": ["id"],
        "additionalProperties": false
    });
    let workflow = json!({
        "type": "object",
        "properties": {
            "id": { "type": "string", "minLength": 1, "description": "Workflow ID to compile" },
            "variables": {
                "type": "object", "additionalProperties": { "type": "string" },
                "description": "Shared literal variable values. Per-step values take precedence. Supply file contents, never a filename to read."
            },
            "steps": {
                "type": "object", "description": "Overrides keyed by Step ID from workflow:// resources. Combined inputs must be at most 256 KiB.",
                "additionalProperties": {
                    "type": "object",
                    "properties": {
                        "variables": { "type": "object", "additionalProperties": { "type": "string" } },
                        "context": { "type": "string", "description": "Literal context appended to this step, at most 200 KiB." }
                    },
                    "additionalProperties": false
                }
            }
        },
        "required": ["id"],
        "additionalProperties": false
    });
    [
        ("search_prompts", "Search the installed JeffreysPrompts catalog by query, category or tags.", search),
        ("render_prompt", "Render an installed prompt using supplied text and authored defaults. Does not access host files or execute commands.", render),
        ("render_workflow", "Compile a complete ordered workflow with shared variables, per-step overrides and context. Repeated prompts keep independent inputs. No host file or environment access.", workflow),
    ].into_iter().map(|(name, description, schema)| {
        Tool::new(name, description, schema.as_object().expect("static object schema").clone())
            .with_annotations(ToolAnnotations::new().read_only(true).destructive(false).idempotent(true).open_world(false))
    }).collect()
}

fn resource_uri(scheme: &str, id: &str) -> String {
    let mut uri = format!("{scheme}://");
    for byte in id.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            uri.push(char::from(byte));
        } else {
            use std::fmt::Write;
            write!(&mut uri, "%{byte:02X}").expect("writing to String cannot fail");
        }
    }
    uri
}

fn search_catalog(catalog: &Catalog, input: SearchInput) -> Result<CallToolResult, ErrorData> {
    if !(1..=100).contains(&input.limit) || input.query.len() > 4096 {
        return Ok(tool_error(
            "invalid_arguments",
            "limit must be an integer from 1 to 100; query must not exceed 4096 UTF-8 bytes",
        ));
    }
    let query = input.query.trim();
    let mut results = if query.is_empty() {
        catalog
            .prompts
            .iter()
            .cloned()
            .map(|prompt| (prompt, 0.0))
            .collect()
    } else {
        catalog
            .search
            .search_text(query, catalog.prompts.len())
            .map_err(|error| ErrorData::internal_error(error.to_string(), None))?
    };
    results.retain(|(prompt, _)| {
        input
            .category
            .as_ref()
            .is_none_or(|category| prompt.matches_category(category))
            && (input.tags.is_empty() || input.tags.iter().any(|tag| prompt.has_tag(tag)))
    });
    results.sort_by(|(left, left_score), (right, right_score)| {
        right_score
            .total_cmp(left_score)
            .then_with(|| left.id.cmp(&right.id))
    });
    let total = results.len();
    let results: Vec<_> = results
        .into_iter()
        .take(input.limit)
        .map(|(prompt, score)| {
            json!({
                "id": prompt.id, "title": prompt.title, "description": prompt.description,
                "category": prompt.category, "tags": prompt.tags, "score": score
            })
        })
        .collect();
    Ok(CallToolResult::structured(
        json!({ "results": results, "total": total }),
    ))
}

fn render_catalog(catalog: &Catalog, input: RenderInput) -> CallToolResult {
    if input.id.is_empty() {
        return tool_error("invalid_arguments", "id must not be empty");
    }
    let Some(prompt) = catalog.prompt(&input.id) else {
        return tool_error("not_found", &format!("Prompt not found: {}", input.id));
    };
    let mut compiled = match compile_text(prompt, &input.variables) {
        Ok(compiled) => compiled,
        Err(error) => return CallToolResult::structured_error(json!(error)),
    };
    let mut output = json!({ "id": input.id });
    if let Some(context) = input.context.filter(|context| !context.is_empty()) {
        let mut end = context.len().min(DEFAULT_MAX_CONTEXT);
        while !context.is_char_boundary(end) {
            end -= 1;
        }
        let truncated = end < context.len();
        compiled.rendered.push_str("\n\n---\n\n**Context:**\n");
        compiled.rendered.push_str(&context[..end]);
        if truncated {
            compiled.rendered.push_str(&format!(
                "\n\n[Context truncated to {DEFAULT_MAX_CONTEXT} bytes]"
            ));
        }
        output["context"] = json!({ "bytes": end, "truncated": truncated });
    }
    output["rendered"] = json!(compiled.rendered);
    let mut result = CallToolResult::success(vec![ContentBlock::text(compiled.rendered)]);
    result.structured_content = Some(output);
    result
}

fn render_workflow_catalog(catalog: &Catalog, input: RenderWorkflowInput) -> CallToolResult {
    if input.id.trim().is_empty() {
        return tool_error("invalid_arguments", "id must not be empty");
    }
    let mut raw = Map::new();
    if let Some(variables) = input.variables {
        raw.insert("variables".into(), variables);
    }
    if let Some(steps) = input.steps {
        raw.insert("steps".into(), steps);
    }
    let inputs = match parse_inputs(Value::Object(raw)) {
        Ok(inputs) => inputs,
        Err(error) => {
            return CallToolResult::structured_error(json!({
                "error": if error.code == "invalid_inputs" { "invalid_arguments" } else { "workflow_compilation_failed" },
                "message": error.message,
                "issues": [{"stepId": "", "code": error.code, "message": error.message}],
            }));
        }
    };
    let Some(workflow) = catalog.workflows.iter().find(|workflow| workflow.id == input.id) else {
        return tool_error("not_found", &format!("Workflow not found: {}", input.id));
    };
    let compiled = match compile_literal(workflow, |id| catalog.prompt(id), inputs) {
        Ok(compiled) => compiled,
        Err(error) => {
            let mut payload = error.payload();
            payload["error"] = json!(error.code);
            return CallToolResult::structured_error(payload);
        }
    };
    let rendered = match compiled.markdown(workflow) {
        Ok(rendered) => rendered,
        Err(error) => return tool_error("workflow_compilation_failed", &error.to_string()),
    };
    let output = json!({"id": input.id, "rendered": rendered, "steps": compiled.steps});
    let mut result = CallToolResult::success(vec![ContentBlock::text(rendered)]);
    result.structured_content = Some(output);
    result
}

impl ServerHandler for PromptServer {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().enable_prompts().enable_resources().build())
            .with_server_info(Implementation::new("jeffreysprompts", env!("CARGO_PKG_VERSION")))
            .with_instructions("Search and render installed prompts. Read ordered workflows and Step IDs from workflow:// resources; prepare complete chains with render_workflow. Run jfp refresh or import-jsonl outside MCP to update it; subsequent requests observe the new SQLite snapshot. File variables and context are literal text. No filesystem access is provided to MCP clients.")
    }

    async fn list_tools(
        &self,
        request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        if request.and_then(|request| request.cursor).is_some() {
            return Err(invalid_cursor());
        }
        Ok(ListToolsResult::with_all_items(tool_definitions()))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        match request.name.as_ref() {
            "search_prompts" => {
                let input = match parse_arguments::<SearchInput>(request.arguments) {
                    Ok(input) => input,
                    Err(error) => return Ok(error.into()),
                };
                self.with_catalog(move |catalog| search_catalog(catalog, input))
                    .await
                    .map(Into::into)
            }
            "render_prompt" => {
                let input = match parse_arguments::<RenderInput>(request.arguments) {
                    Ok(input) => input,
                    Err(error) => return Ok(error.into()),
                };
                self.with_catalog(move |catalog| Ok(render_catalog(catalog, input)))
                    .await
                    .map(Into::into)
            }
            "render_workflow" => {
                let input = match parse_arguments::<RenderWorkflowInput>(request.arguments) {
                    Ok(input) => input,
                    Err(error) => return Ok(error.into()),
                };
                self.with_catalog(move |catalog| Ok(render_workflow_catalog(catalog, input)))
                    .await
                    .map(Into::into)
            }
            name => Err(ErrorData::new(
                ErrorCode::METHOD_NOT_FOUND,
                format!("Unknown tool: {name}"),
                None,
            )),
        }
    }

    async fn list_prompts(
        &self,
        request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListPromptsResult, ErrorData> {
        self.with_catalog(move |catalog| {
            let (start, end, next) = catalog.page(request, catalog.prompts.len())?;
            let prompts = catalog.prompts[start..end]
                .iter()
                .map(|prompt| {
                    let arguments = prompt
                        .variables
                        .iter()
                        .map(|variable| {
                            let mut argument = PromptArgument::new(&variable.name).with_required(
                                variable.required
                                    && variable
                                        .default
                                        .as_ref()
                                        .is_none_or(|value| value.trim().is_empty()),
                            );
                            argument.description = variable.description.clone();
                            argument
                        })
                        .collect();
                    McpPrompt::new(&prompt.id, prompt.description.clone(), Some(arguments))
                        .with_title(&prompt.title)
                })
                .collect();
            let mut result = ListPromptsResult::with_all_items(prompts);
            result.next_cursor = next;
            Ok(result)
        })
        .await
    }

    async fn get_prompt(
        &self,
        request: GetPromptRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<GetPromptResponse, ErrorData> {
        self.with_catalog(move |catalog| {
            let prompt = catalog.prompt(&request.name).ok_or_else(|| {
                ErrorData::invalid_params(format!("Unknown prompt: {}", request.name), None)
            })?;
            let arguments: BTreeMap<String, String> =
                serde_json::from_value(Value::Object(request.arguments.unwrap_or_default()))
                    .map_err(|_| {
                        ErrorData::invalid_params("Prompt arguments must be strings", None)
                    })?;
            let compiled = compile_text(prompt, &arguments).map_err(|error| {
                ErrorData::invalid_params(error.message().to_owned(), Some(json!(error)))
            })?;
            let mut result =
                GetPromptResult::new(vec![PromptMessage::new_text(Role::User, compiled.rendered)]);
            result.description = prompt.description.clone();
            Ok(result.into())
        })
        .await
    }

    async fn list_resources(
        &self,
        request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListResourcesResult, ErrorData> {
        self.with_catalog(move |catalog| {
            let prompt_count = catalog.prompts.len();
            let workflow_end = prompt_count + catalog.workflows.len();
            let (start, end, next) =
                catalog.page(request, workflow_end + catalog.bundles.len())?;
            let mut resources = Vec::with_capacity(end - start);
            for prompt in &catalog.prompts[start.min(prompt_count)..end.min(prompt_count)] {
                let mut resource = Resource::new(resource_uri("prompt", &prompt.id), &prompt.title)
                    .with_mime_type("text/plain")
                    .with_size(prompt.content.len() as u64);
                resource.description = prompt.description.clone();
                resources.push(resource);
            }
            for workflow in &catalog.workflows
                [start.saturating_sub(prompt_count).min(catalog.workflows.len())
                    ..end.saturating_sub(prompt_count).min(catalog.workflows.len())]
            {
                let mut resource =
                    Resource::new(resource_uri("workflow", &workflow.id), &workflow.title)
                        .with_mime_type("text/markdown");
                resource.description = Some(workflow.description.clone());
                resources.push(resource);
            }
            for bundle in &catalog.bundles
                [start.saturating_sub(workflow_end)..end.saturating_sub(workflow_end)]
            {
                let mut resource = Resource::new(resource_uri("bundle", &bundle.id), &bundle.title)
                    .with_mime_type("text/markdown");
                resource.description = bundle.description.clone();
                resources.push(resource);
            }
            let mut result = ListResourcesResult::with_all_items(resources);
            result.next_cursor = next;
            Ok(result)
        })
        .await
    }

    async fn read_resource(
        &self,
        request: ReadResourceRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<ReadResourceResponse, ErrorData> {
        let kind: &'static str = match request.uri.split_once("://") {
            Some(("prompt", _)) => "prompt",
            Some(("workflow", _)) => "workflow",
            Some(("bundle", _)) => "bundle",
            _ => {
                return Err(ErrorData::invalid_params(
                    "Expected a prompt://, workflow://, or bundle:// resource URI",
                    None,
                ));
            }
        };
        self.with_catalog(move |catalog| {
            let missing = || {
                ErrorData::new(
                    ErrorCode(-32002),
                    "Catalog resource not found",
                    Some(json!({ "uri": request.uri })),
                )
            };
            let content = if kind == "workflow" {
                let workflow = catalog
                    .workflows
                    .iter()
                    .find(|workflow| resource_uri("workflow", &workflow.id) == request.uri)
                    .ok_or_else(missing)?;
                let document = markdown(workflow, |step| catalog.prompt(&step.prompt_id))
                    .map_err(|error| ErrorData::internal_error(error.to_string(), None))?;
                ResourceContents::text(document, request.uri).with_mime_type("text/markdown")
            } else if kind == "bundle" {
                let bundle = catalog.bundles.iter()
                    .find(|bundle| resource_uri("bundle", &bundle.id) == request.uri)
                    .ok_or_else(missing)?;
                let prompts = bundle.prompt_ids.iter().map(|id| catalog.prompt(id))
                    .collect::<Option<Vec<_>>>().ok_or_else(missing)?;
                let document = format_bundle(&bundle.id, Some(bundle), &prompts);
                ResourceContents::text(document, request.uri).with_mime_type("text/markdown")
            } else {
                let prompt = catalog
                    .prompts
                    .iter()
                    .find(|prompt| resource_uri("prompt", &prompt.id) == request.uri)
                    .ok_or_else(missing)?;
                ResourceContents::text(&prompt.content, request.uri)
            };
            Ok(ReadResourceResult::new(vec![content]).into())
        })
        .await
    }
}

async fn shutdown_signal() -> std::io::Result<()> {
    #[cfg(unix)]
    {
        let mut terminate =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        tokio::select! {
            result = tokio::signal::ctrl_c() => result,
            _ = terminate.recv() => Ok(()),
        }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c().await
}

async fn serve(server: PromptServer) -> Result<()> {
    let (read, write) = stdio_pipes();
    let transport =
        AsyncRwTransport::new_server(read, write).with_max_line_length(MAX_REQUEST_BYTES);
    let signal = shutdown_signal();
    tokio::pin!(signal);
    let service = tokio::select! {
        result = server.serve(transport) => match result {
            Ok(service) => service,
            Err(ServerInitializeError::ConnectionClosed(_)) => return Ok(()),
            Err(error) => return Err(error.into()),
        },
        result = &mut signal => { result?; return Ok(()); }
    };
    let cancellation = service.cancellation_token();
    let waiting = service.waiting();
    tokio::pin!(waiting);
    let reason = tokio::select! {
        result = &mut waiting => result?,
        result = &mut signal => {
            result?;
            cancellation.cancel();
            tokio::time::timeout(Duration::from_secs(3), &mut waiting).await
                .context("Timed out closing the MCP transport")??
        }
    };
    match reason {
        QuitReason::Closed | QuitReason::Cancelled => Ok(()),
        QuitReason::JoinError(error) => Err(error.into()),
        other => bail!("MCP server stopped unexpectedly: {other:?}"),
    }
}

pub fn run(show_config: bool) -> ExitCode {
    if show_config {
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "mcpServers": { "jeffreysprompts": { "command": "jfp", "args": ["serve"] } }
            }))
            .expect("static MCP configuration")
        );
        return ExitCode::SUCCESS;
    }
    let result = (|| -> Result<()> {
        let server = PromptServer::new().context("Failed to load the installed prompt catalog")?;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let result = runtime.block_on(serve(server));
        // The cross-platform stdio fallback can have an uncancellable blocking
        // stdin read. Do not let runtime teardown hang after client cancellation.
        runtime.shutdown_timeout(Duration::from_secs(1));
        result
    })();
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("MCP server failed: {error:#}");
            ExitCode::FAILURE
        }
    }
}
