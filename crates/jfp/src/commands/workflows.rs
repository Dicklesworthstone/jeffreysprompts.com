//! Discover and render ordered workflows from the active catalog.

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet},
    fmt::Write as _,
    fs::File,
    io::{self, IsTerminal, Read, Write as _},
    path::Path,
    process::ExitCode,
};

use crate::commands::render::{compile_cli_values, compile_text, dynamic_defaults, prompt_variables, valid_variable_name};
use crate::registry::bundled_workflows;
use crate::storage::Database;
use crate::types::{Prompt, VariableType, Workflow, WorkflowStep};

pub const MAX_INPUT_BYTES: usize = 256 * 1024;
pub const MAX_VALUE_BYTES: usize = 200 * 1024;

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct WorkflowInputs {
    #[serde(default)]
    variables: BTreeMap<String, String>,
    #[serde(default)]
    steps: BTreeMap<String, StepInputs>,
}

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct StepInputs {
    #[serde(default)]
    variables: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    context: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompilationIssue {
    step_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    prompt_id: Option<String>,
    code: &'static str,
    message: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    missing: Vec<String>,
}

#[derive(Debug)]
pub struct WorkflowError {
    pub code: &'static str,
    pub message: String,
    pub issues: Vec<CompilationIssue>,
    exit_code: u8,
}

impl WorkflowError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), issues: Vec::new(), exit_code: 1 }
    }

    fn compilation(issues: Vec<CompilationIssue>) -> Self {
        Self {
            code: "workflow_compilation_failed",
            message: issues.iter().map(|issue| issue.message.as_str()).collect::<Vec<_>>().join(" "),
            issues,
            exit_code: 1,
        }
    }

    pub fn payload(&self) -> Value {
        let mut value = json!({"error": true, "code": self.code, "message": self.message});
        if !self.issues.is_empty() {
            value["issues"] = json!(self.issues);
        }
        value
    }

    pub fn report(&self, use_json: bool) -> ExitCode {
        if use_json {
            println!("{}", self.payload());
        } else {
            eprintln!("{}", self.message);
        }
        ExitCode::from(self.exit_code)
    }
}

fn validate_value(value: &str, label: &str) -> Result<(), WorkflowError> {
    if value.len() > MAX_VALUE_BYTES {
        return Err(WorkflowError::new("inputs_too_large", format!("{label} must be 200 KiB or smaller.")));
    }
    Ok(())
}

fn validate_variables(values: &BTreeMap<String, String>, label: &str) -> Result<(), WorkflowError> {
    for (name, value) in values {
        if name.len() > 100 || !valid_variable_name(name) {
            return Err(WorkflowError::new("invalid_inputs", format!("Invalid variable name in {label}: {name}")));
        }
        validate_value(value, &format!("{label}.{name}"))?;
    }
    Ok(())
}

fn blank_step_id(id: &str) -> bool {
    // Match JavaScript trim for portable workflow input documents.
    id.trim_matches(|ch: char| ch == '\u{feff}' || (ch != '\u{85}' && ch.is_whitespace())).is_empty()
}

/// Parse the same bounded, literal-value document accepted by the browser and
/// TypeScript CLI. No path resolution or environment access occurs here.
pub fn parse_inputs(value: Value) -> Result<WorkflowInputs, WorkflowError> {
    // Serde structs also accept positional arrays. The public input contract
    // requires dictionaries, even when all of a struct's fields have defaults.
    if !value.is_object() {
        return Err(WorkflowError::new("invalid_inputs", "Workflow inputs must be an object."));
    }
    // Option<String> normally accepts null, but an explicit context must be text.
    if let Some(steps) = value.get("steps").and_then(Value::as_object) {
        for (id, step) in steps {
            if !step.is_object() {
                return Err(WorkflowError::new("invalid_inputs", format!("Step {id} must be an object.")));
            }
            if step.get("context").is_some_and(|context| !context.is_string()) {
                return Err(WorkflowError::new("invalid_inputs", format!("Step {id} context must be a string.")));
            }
        }
    }
    let encoded_bytes = serde_json::to_vec(&value)
        .map_err(|error| WorkflowError::new("invalid_inputs", error.to_string()))?.len();
    let inputs: WorkflowInputs = serde_json::from_value(value)
        .map_err(|error| WorkflowError::new("invalid_inputs", error.to_string()))?;
    validate_variables(&inputs.variables, "variables")?;
    for (id, step) in &inputs.steps {
        if blank_step_id(id) || id.encode_utf16().count() > 100 {
            return Err(WorkflowError::new("invalid_inputs", "Workflow step IDs must be nonempty and at most 100 characters."));
        }
        validate_variables(&step.variables, &format!("Step {id} variables"))?;
        if let Some(context) = &step.context {
            validate_value(context, &format!("Step {id} context"))?;
        }
    }
    if encoded_bytes > MAX_INPUT_BYTES {
        return Err(WorkflowError::new("inputs_too_large", "Combined workflow inputs must be 256 KiB or smaller."));
    }
    Ok(inputs)
}

fn read_inputs(path: &Path) -> Result<WorkflowInputs, WorkflowError> {
    let read = || -> Result<_, WorkflowError> {
        let file_error = |error: io::Error| WorkflowError::new("invalid_inputs", error.to_string());
        if !path.metadata().map_err(file_error)?.is_file() {
            return Err(WorkflowError::new("invalid_inputs", "Inputs path must be a regular JSON file."));
        }
        let file = File::open(path).map_err(file_error)?;
        let metadata = file.metadata().map_err(file_error)?;
        if !metadata.is_file() {
            return Err(WorkflowError::new("invalid_inputs", "Inputs path must be a regular JSON file."));
        }
        if metadata.len() > MAX_INPUT_BYTES as u64 {
            return Err(WorkflowError::new("inputs_too_large", "Workflow input files must be 256 KiB or smaller."));
        }
        let mut bytes = Vec::new();
        file.take((MAX_INPUT_BYTES + 1) as u64).read_to_end(&mut bytes).map_err(file_error)?;
        if bytes.len() > MAX_INPUT_BYTES {
            return Err(WorkflowError::new("inputs_too_large", "Workflow input files must be 256 KiB or smaller."));
        }
        let value = serde_json::from_slice(&bytes)
            .map_err(|error| WorkflowError::new("invalid_inputs", error.to_string()))?;
        parse_inputs(value)
    };
    read().map_err(|mut error| {
        error.message = format!("Cannot read workflow inputs from {}: {}", path.display(), error.message);
        error
    })
}

#[derive(Debug, Serialize)]
pub struct CompiledStep {
    #[serde(flatten)]
    pub step: WorkflowStep,
    pub prompt: Prompt,
    pub variables: BTreeMap<String, String>,
}

#[derive(Debug)]
pub struct CompiledWorkflow {
    pub steps: Vec<CompiledStep>,
}

impl CompiledWorkflow {
    pub fn markdown(&self, workflow: &Workflow) -> Result<String> {
        let prompts: BTreeMap<_, _> = self.steps.iter().map(|step| (step.step.id.as_str(), &step.prompt)).collect();
        markdown(workflow, |step| prompts.get(step.id.as_str()).copied())
    }
}

fn issue(step: &WorkflowStep, code: &'static str, message: impl Into<String>) -> CompilationIssue {
    CompilationIssue {
        step_id: step.id.clone(), prompt_id: Some(step.prompt_id.clone()),
        code, message: message.into(), missing: Vec::new(),
    }
}

fn fill_values(
    step: &WorkflowStep,
    prompt: &Prompt,
    explicit: &BTreeMap<String, String>,
    values: &mut BTreeMap<String, String>,
) -> Result<(), WorkflowError> {
    for variable in &prompt.variables {
        let current = values.get(&variable.name);
        let missing = current.is_none()
            || (variable.required && current.is_some_and(|value| value.trim().is_empty()))
            || (!explicit.contains_key(&variable.name) && current.is_some_and(String::is_empty));
        let invalid = variable.var_type == VariableType::Select && !variable.options.is_empty()
            && current.is_some_and(|value| !value.is_empty() && !variable.options.contains(value));
        if !missing && !invalid {
            continue;
        }
        if !io::stdin().is_terminal() {
            let mut error = WorkflowError::new("interactive_required", format!(
                "Step {} needs {}. Interactive variable entry requires a terminal; provide --inputs <path> instead.",
                step.id, variable.name,
            ));
            error.exit_code = 2;
            return Err(error);
        }
        let choices = if variable.options.is_empty() { String::new() }
            else { format!(" [{}]", variable.options.join(", ")) };
        eprint!("{} — {}{}: ", step.id, variable.label.as_deref().unwrap_or(&variable.name), choices);
        io::stderr().flush().map_err(|error| WorkflowError::new("input_error", error.to_string()))?;
        let mut input = String::new();
        if io::stdin().read_line(&mut input).map_err(|error| WorkflowError::new("input_error", error.to_string()))? == 0 {
            let mut error = WorkflowError::new("cancelled", "Workflow input cancelled.");
            error.exit_code = 130;
            return Err(error);
        }
        values.insert(variable.name.clone(), input.trim_end_matches(['\r', '\n']).to_string());
    }
    Ok(())
}

/// Compile against one catalog snapshot. Each occurrence of a prompt receives
/// independent values, and no caller can publish a partially compiled chain.
fn compile<'a>(
    workflow: &Workflow,
    lookup: impl Fn(&str) -> Option<&'a Prompt>,
    inputs: WorkflowInputs,
    cli_fill: Option<bool>,
) -> Result<CompiledWorkflow, WorkflowError> {
    let mut issues = Vec::new();
    if workflow.steps.is_empty() {
        issues.push(CompilationIssue {
            step_id: String::new(), prompt_id: None, code: "invalid_workflow",
            message: "Add at least one step before preparing this workflow.".into(), missing: Vec::new(),
        });
    }
    let mut step_ids = HashSet::new();
    for step in &workflow.steps {
        if blank_step_id(&step.id) || !step_ids.insert(step.id.as_str()) {
            issues.push(issue(step, "invalid_workflow", "Workflow step IDs must be nonempty and unique."));
        }
    }
    for id in inputs.steps.keys() {
        if !step_ids.contains(id.as_str()) {
            issues.push(CompilationIssue {
                step_id: id.clone(), prompt_id: None, code: "unknown_step",
                message: format!("Inputs refer to an unknown workflow step: {id}"), missing: Vec::new(),
            });
        }
    }
    if !issues.is_empty() {
        return Err(WorkflowError::compilation(issues));
    }

    let defaults = if cli_fill.is_some() { dynamic_defaults() } else { BTreeMap::new() };
    let mut steps = Vec::with_capacity(workflow.steps.len());
    let mut expanded = WorkflowInputs::default();
    for step in &workflow.steps {
        let Some(source) = lookup(&step.prompt_id) else {
            issues.push(issue(step, "missing_prompt", format!("Step {} uses an unavailable prompt: {}", step.id, step.prompt_id)));
            continue;
        };
        let mut template = source.clone();
        let definitions = prompt_variables(source);
        template.variables = definitions.clone();
        let step_inputs = inputs.steps.get(&step.id);
        let mut explicit = inputs.variables.clone();
        if let Some(step_inputs) = step_inputs {
            explicit.extend(step_inputs.variables.clone());
        }
        let mut values = defaults.clone();
        for variable in &definitions {
            if let Some(value) = &variable.default {
                values.insert(variable.name.clone(), value.clone());
            }
        }
        values.extend(explicit.clone());
        if cli_fill == Some(true) {
            fill_values(step, &template, &explicit, &mut values)?;
        }
        // Defaults are resolved exactly once. An explicit empty string clears
        // an optional default, including a file path, rather than reviving it.
        for variable in &mut template.variables {
            variable.default = None;
        }
        let result = if cli_fill.is_some() {
            compile_cli_values(&template, values)
        } else {
            compile_text(&template, &values)
        };
        match result {
            Ok(mut compiled) => {
                let context = step_inputs.and_then(|input| input.context.clone());
                if let Some(context) = context.as_ref().filter(|context| !context.trim().is_empty()) {
                    compiled.rendered.push_str("\n\n---\n\n**Context:**\n");
                    compiled.rendered.push_str(context);
                }
                if cli_fill.is_some() {
                    expanded.steps.insert(step.id.clone(), StepInputs { variables: compiled.variables.clone(), context });
                }
                template.variables = definitions;
                template.content = compiled.rendered;
                steps.push(CompiledStep { step: step.clone(), prompt: template, variables: compiled.variables });
            }
            Err(error) => {
                let mut problem = issue(step, "invalid_variables", format!("Step {}: {}", step.id, error.message()));
                problem.missing = error.missing().to_vec();
                issues.push(problem);
            }
        }
    }
    if !issues.is_empty() {
        return Err(WorkflowError::compilation(issues));
    }
    if cli_fill.is_some() {
        // File expansion and terminal answers must fit the same bounded input
        // contract as literal MCP values, before any output file is created.
        let expanded = serde_json::to_value(expanded)
            .map_err(|error| WorkflowError::new("invalid_inputs", error.to_string()))?;
        parse_inputs(expanded)?;
    }
    Ok(CompiledWorkflow { steps })
}

pub fn compile_cli<'a>(
    workflow: &Workflow,
    lookup: impl Fn(&str) -> Option<&'a Prompt>,
    path: Option<&Path>,
    fill: bool,
) -> Result<CompiledWorkflow, WorkflowError> {
    let inputs = path.map(read_inputs).transpose()?.unwrap_or_default();
    compile(workflow, lookup, inputs, Some(fill))
}

pub fn compile_literal<'a>(
    workflow: &Workflow,
    lookup: impl Fn(&str) -> Option<&'a Prompt>,
    inputs: WorkflowInputs,
) -> Result<CompiledWorkflow, WorkflowError> {
    compile(workflow, lookup, inputs, None)
}

fn source_url(workflow: &Workflow) -> String {
    let base = "https://jeffreysprompts.com/workflows";
    let published = bundled_workflows().iter().any(|curated| {
        curated.id == workflow.id
            && curated.title == workflow.title
            && curated.description == workflow.description
            && curated.when_to_use == workflow.when_to_use
            && curated
                .steps
                .iter()
                .map(|s| (&s.prompt_id, &s.note))
                .eq(workflow.steps.iter().map(|s| (&s.prompt_id, &s.note)))
    });
    if published {
        format!("{base}/{}", workflow.id)
    } else {
        base.to_owned()
    }
}

/// Render every step in the publisher's order, including repeated prompts.
pub fn markdown<'a>(
    workflow: &Workflow,
    lookup: impl Fn(&WorkflowStep) -> Option<&'a Prompt>,
) -> Result<String> {
    let mut text = format!("# {}\n\n> {}\n", workflow.title, workflow.description);
    if !workflow.when_to_use.is_empty() {
        text.push_str("\n## When to Use\n\n");
        for reason in &workflow.when_to_use {
            writeln!(text, "- {reason}")?;
        }
    }
    text.push_str("\n## Steps\n\n");
    for (index, step) in workflow.steps.iter().enumerate() {
        let prompt = lookup(step)
            .with_context(|| format!("Workflow contains unavailable prompt: {}", step.prompt_id))?;
        let longest = prompt
            .content
            .split(|c| c != '`')
            .map(str::len)
            .max()
            .unwrap_or(0);
        let fence = "`".repeat(3.max(longest + 1));
        writeln!(text, "### Step {}: {}\n", index + 1, prompt.title)?;
        writeln!(text, "**Step ID:** `{}`", step.id)?;
        writeln!(text, "**Prompt ID:** `{}`", step.prompt_id)?;
        writeln!(text, "**Handoff note:** {}\n", step.note)?;
        writeln!(text, "{fence}\n{}\n{fence}\n", prompt.content)?;
    }
    writeln!(
        text,
        "---\n\n*From [JeffreysPrompts.com]({})*",
        source_url(workflow)
    )?;
    Ok(text)
}

pub fn missing_prompts(workflow: &Workflow, available: impl Fn(&str) -> bool) -> Vec<&str> {
    let mut seen = HashSet::new();
    workflow
        .steps
        .iter()
        .map(|step| step.prompt_id.as_str())
        .filter(|id| !available(id) && seen.insert(*id))
        .collect()
}

fn fail(use_json: bool, code: &str, message: String, missing: &[&str]) -> ExitCode {
    if use_json {
        let mut error = json!({"error": true, "code": code, "message": message});
        if !missing.is_empty() {
            error["missing"] = json!(missing);
        }
        println!("{error}");
    } else {
        eprintln!("{message}");
    }
    ExitCode::FAILURE
}

pub fn list(use_json: bool) -> ExitCode {
    let (workflows, titles) = match Database::open_catalog().and_then(|db| db.workflow_summaries())
    {
        Ok(result) => result,
        Err(err) => return fail(use_json, "database_error", err.to_string(), &[]),
    };
    if use_json {
        let summaries: Vec<_> = workflows
            .iter()
            .map(|w| {
                json!({
                    "id": w.id, "title": w.title, "description": w.description,
                    "stepCount": w.steps.len(), "whenToUse": w.when_to_use,
                    "missing": missing_prompts(w, |id| titles.contains_key(id)),
                })
            })
            .collect();
        println!("{:#}", Value::Array(summaries));
    } else if workflows.is_empty() {
        println!("No workflows available.");
    } else {
        for workflow in workflows {
            println!(
                "{}  {} ({} steps)",
                workflow.id,
                workflow.title,
                workflow.steps.len()
            );
            println!("  {}", workflow.description);
            let missing = missing_prompts(&workflow, |id| titles.contains_key(id));
            if !missing.is_empty() {
                println!("  Unavailable prompts: {}", missing.join(", "));
            }
        }
        println!("\nUse 'jfp workflow <id>' to read a complete workflow.");
    }
    ExitCode::SUCCESS
}

pub fn show(id: &str, inputs: Option<&Path>, fill: bool, use_json: bool) -> ExitCode {
    let (workflow, prompts) = match Database::open_catalog().and_then(|db| db.workflow_details(id))
    {
        Ok(Some(detail)) => detail,
        Ok(None) => {
            return fail(
                use_json,
                "not_found",
                format!("Workflow not found: {id}"),
                &[],
            );
        }
        Err(err) => return fail(use_json, "database_error", err.to_string(), &[]),
    };
    let missing = missing_prompts(&workflow, |id| prompts.contains_key(id));
    if !missing.is_empty() {
        return fail(
            use_json,
            "incomplete_workflow",
            format!(
                "Workflow contains unavailable prompts: {}",
                missing.join(", ")
            ),
            &missing,
        );
    }
    let compiled = if inputs.is_some() || fill {
        match compile_cli(&workflow, |id| prompts.get(id), inputs, fill) {
            Ok(compiled) => Some(compiled),
            Err(error) => return error.report(use_json),
        }
    } else {
        None
    };
    if use_json {
        let mut detail = json!(workflow);
        if let Some(compiled) = compiled {
            detail["compiled"] = json!(true);
            detail["steps"] = json!(compiled.steps);
        } else {
            let steps = workflow
            .steps
            .iter()
            .map(|step| {
                let mut expanded = json!(step);
                expanded["prompt"] = json!(prompts[&step.prompt_id]);
                expanded
            })
            .collect();
            detail["steps"] = Value::Array(steps);
        }
        println!("{detail:#}");
    } else {
        let document = match compiled {
            Some(compiled) => compiled.markdown(&workflow),
            None => markdown(&workflow, |step| prompts.get(&step.prompt_id)),
        };
        match document {
            Ok(text) => print!("{text}"),
            Err(err) => return fail(use_json, "incomplete_workflow", err.to_string(), &[]),
        }
    }
    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markdown_preserves_fenced_prompt_bodies_and_registry_provenance() -> Result<()> {
        let mut workflow = bundled_workflows()[0].clone();
        let prompt = Prompt::new("example", "Example", "````rust\nbody\n````");
        let published = markdown(&workflow, |_| Some(&prompt))?;
        assert!(published.contains("\n`````\n````rust\nbody\n````\n`````\n"));
        assert!(published.ends_with("/workflows/new-feature)*\n"));
        workflow.steps[1].note = "A custom second pass".into();
        let mirror = markdown(&workflow, |_| Some(&prompt))?;
        assert!(mirror.contains("**Handoff note:** A custom second pass"));
        assert!(mirror.ends_with("/workflows)*\n"));
        assert!(markdown(&workflow, |_| None).is_err());
        Ok(())
    }

    #[test]
    fn invalid_step_structure_fails_before_resolving_or_reading_prompt_inputs() {
        let mut workflow = bundled_workflows()[0].clone();
        let inputs = parse_inputs(json!({"steps":{"unknown":{"variables":{"FILE":"private.txt"}}}})).unwrap();
        let error = compile_literal(&workflow, |_| panic!("must reject unknown steps first"), inputs).unwrap_err();
        assert_eq!(error.issues[0].code, "unknown_step");
        workflow.steps[1].id = workflow.steps[0].id.clone();
        let error = compile_literal(&workflow, |_| panic!("must reject duplicate IDs first"), WorkflowInputs::default()).unwrap_err();
        assert_eq!(error.issues[0].code, "invalid_workflow");
        workflow.steps.clear();
        let error = compile_literal(&workflow, |_| panic!("empty workflow has no steps"), WorkflowInputs::default()).unwrap_err();
        assert_eq!(error.issues[0].code, "invalid_workflow");
    }

    #[test]
    fn input_documents_and_steps_require_objects() {
        for value in [
            json!([]),
            json!([{}, {}]),
            json!({"variables": []}),
            json!({"steps": []}),
            json!({"steps": {"draft": []}}),
            json!({"steps": {"draft": [{}, "Context"]}}),
        ] {
            assert_eq!(parse_inputs(value).unwrap_err().code, "invalid_inputs");
        }
    }

    #[test]
    fn input_limits_measure_utf8_bytes_and_portable_step_ids() {
        assert!(parse_inputs(json!({"variables":{"VALUE":"é".repeat(MAX_VALUE_BYTES / 2)}})).is_ok());
        assert_eq!(parse_inputs(json!({"variables":{"VALUE":"é".repeat(MAX_VALUE_BYTES / 2 + 1)}})).unwrap_err().code, "inputs_too_large");
        assert_eq!(parse_inputs(json!({"steps":{"\u{feff}":{}}})).unwrap_err().code, "invalid_inputs");
        let id = "😀".repeat(51);
        assert_eq!(parse_inputs(json!({"steps":{id:{}}})).unwrap_err().code, "invalid_inputs");
    }
}
