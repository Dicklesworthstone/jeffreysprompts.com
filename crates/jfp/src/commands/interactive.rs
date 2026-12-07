//! Search, prepare, copy, and export prompts from a terminal.

mod picker;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{self, BufRead, IsTerminal, Write};
use std::path::Path;
use std::process::ExitCode;

use super::copy::copy_to_clipboard;
use super::export::write_prompt_markdown;
use super::render::{compile_cli_values, dynamic_defaults, prompt_variables};
use crate::storage::Database;
use crate::types::{Prompt, PromptVariable, VariableType};

fn prompt_line(input: &mut impl BufRead, output: &mut impl Write, prompt: &str) -> io::Result<Option<String>> {
    write!(output, "{prompt}")?;
    output.flush()?;
    let mut value = String::new();
    if input.read_line(&mut value)? == 0 {
        return Ok(None);
    }
    // Values are literal text. Only menu and search input should be trimmed.
    Ok(Some(value.trim_end_matches(['\r', '\n']).to_string()))
}

fn filter_prompts<'a>(
    db: &Database,
    prompts: &'a [Prompt],
    query: &str,
) -> anyhow::Result<Vec<&'a Prompt>> {
    let normalized = query.trim().to_lowercase();
    if normalized.is_empty() {
        return Ok(prompts.iter().collect());
    }

    let by_id: HashMap<_, _> = prompts.iter().map(|prompt| (prompt.id.as_str(), prompt)).collect();
    let mut matches: Vec<_> = db.search_text(query, prompts.len())?
        .iter()
        .filter_map(|(prompt, _)| by_id.get(prompt.id.as_str()).copied())
        .collect();
    let mut seen: HashSet<_> = matches.iter().map(|prompt| prompt.id.as_str()).collect();
    // Keep category browsing available alongside the same ranked content,
    // prefix, alias and typo search used by the CLI and MCP.
    matches.extend(prompts.iter().filter(|prompt| {
        prompt.category.as_ref().is_some_and(|category| category.to_lowercase().contains(&normalized))
            && seen.insert(prompt.id.as_str())
    }));
    Ok(matches)
}

fn render_prompt_details(prompt: &Prompt) -> String {
    let description = prompt
        .description
        .clone()
        .unwrap_or_else(|| "No description provided.".to_string());
    let category = prompt
        .category
        .clone()
        .unwrap_or_else(|| "uncategorized".to_string());
    let tags = if prompt.tags.is_empty() {
        "none".to_string()
    } else {
        prompt.tags.join(", ")
    };

    format!(
        "\n{} ({})\n{}\nCategory: {}\nTags: {}\n{}\n{}\n",
        prompt.title,
        prompt.id,
        description,
        category,
        tags,
        "-".repeat(72),
        prompt.content
    )
}

#[derive(Debug, PartialEq)]
enum NextAction {
    Back,
    Quit,
}

enum VariableInput {
    Value(String),
    Cancelled,
    EndOfInput,
}

fn read_variable(
    variable: &PromptVariable,
    current: Option<&str>,
    input: &mut impl BufRead,
    output: &mut impl Write,
) -> io::Result<VariableInput> {
    let label = variable.label.as_deref().unwrap_or(&variable.name);
    writeln!(output, "\n{label} ({}){}", variable.name, if variable.required { " — required" } else { "" })?;
    if let Some(description) = &variable.description {
        writeln!(output, "{description}")?;
    }
    if !variable.options.is_empty() {
        writeln!(output, "Choices: {}", variable.options.join(", "))?;
    }
    if variable.var_type == VariableType::File {
        writeln!(output, "Enter a file path; its contents are read when you view, copy, or export.")?;
    }
    if let Some(value) = current.filter(|value| !value.is_empty()) {
        let preview: String = value.chars().take(100).collect();
        writeln!(output, "Current: {}{}", preview.replace('\n', "\\n"), if value.chars().count() > 100 { "…" } else { "" })?;
    }

    loop {
        let value = if variable.var_type == VariableType::Multiline {
            writeln!(output, "Enter text, then '.' on its own line to finish ('..' inserts a literal '.').")?;
            writeln!(output, "An initial '.' keeps the current value; /clear clears it; /cancel returns to actions.")?;
            let mut lines = Vec::new();
            loop {
                let Some(line) = prompt_line(input, output, "> ")? else {
                    return Ok(VariableInput::EndOfInput);
                };
                if line == "/cancel" {
                    return Ok(VariableInput::Cancelled);
                }
                if line == "." {
                    break;
                }
                if lines.is_empty() && line == "/clear" {
                    lines.push(String::new());
                    break;
                }
                lines.push(if line == ".." { ".".to_string() } else { line });
            }
            if lines.is_empty() { current.unwrap_or("").to_string() } else { lines.join("\n") }
        } else {
            let Some(value) = prompt_line(input, output, "Value (Enter keeps current, /clear clears, /cancel returns): ")? else {
                return Ok(VariableInput::EndOfInput);
            };
            match value.as_str() {
                "/cancel" => return Ok(VariableInput::Cancelled),
                "/clear" => String::new(),
                "" => current.unwrap_or("").to_string(),
                _ => value,
            }
        };
        if variable.required && value.trim().is_empty() {
            writeln!(output, "{} is required. Enter a value or /cancel.", variable.name)?;
        } else if variable.var_type == VariableType::Select && !value.is_empty()
            && !variable.options.is_empty() && !variable.options.contains(&value)
        {
            writeln!(output, "Choose one of: {}", variable.options.join(", "))?;
        } else {
            return Ok(VariableInput::Value(value));
        }
    }
}

enum Preparation {
    Ready(Prompt),
    Cancelled,
    EndOfInput,
}

/// Keep raw values, especially file paths, separate from the compiled prompt.
/// Each action rereads files and compiles once without re-expanding their text.
fn prepare_prompt(
    prompt: &Prompt,
    values: &mut BTreeMap<String, String>,
    edit_all: bool,
    input: &mut impl BufRead,
    output: &mut impl Write,
) -> io::Result<Preparation> {
    let mut pending = values.clone();
    for variable in &prompt.variables {
        let current = pending.get(&variable.name);
        let missing = current.is_none()
            || (variable.required && current.is_some_and(|value| value.trim().is_empty()));
        let invalid = variable.var_type == VariableType::Select && !variable.options.is_empty()
            && current.is_some_and(|value| !value.is_empty() && !variable.options.contains(value));
        if !edit_all && !missing && !invalid {
            continue;
        }
        match read_variable(variable, current.map(String::as_str), input, output)? {
            VariableInput::Value(value) => { pending.insert(variable.name.clone(), value); }
            VariableInput::Cancelled => return Ok(Preparation::Cancelled),
            VariableInput::EndOfInput => return Ok(Preparation::EndOfInput),
        }
    }
    // Preserve entered values on a file-read error so Customize can correct
    // the path. Cancelling entry above leaves the previous selection untouched.
    *values = pending;
    match compile_cli_values(prompt, values.clone()) {
        Ok(compiled) => {
            let mut prepared = prompt.clone();
            prepared.content = compiled.rendered;
            Ok(Preparation::Ready(prepared))
        }
        Err(error) => {
            writeln!(output, "Could not prepare prompt: {}", error.message())?;
            writeln!(output, "Choose Customize to change the inputs, or retry the action.")?;
            Ok(Preparation::Cancelled)
        }
    }
}

fn prompt_actions(
    source: &Prompt,
    input: &mut impl BufRead,
    output: &mut impl Write,
    clipboard: &mut impl FnMut(&str) -> Result<(), String>,
    output_dir: &Path,
) -> io::Result<NextAction> {
    let mut prompt = source.clone();
    prompt.variables = prompt_variables(source);
    let mut values = dynamic_defaults();
    for variable in &prompt.variables {
        if let Some(default) = &variable.default {
            values.insert(variable.name.clone(), default.clone());
        }
    }
    writeln!(output, "\n{} ({})", prompt.title, prompt.id)?;
    if let Some(description) = &prompt.description {
        writeln!(output, "{description}")?;
    }
    loop {
        writeln!(output, "\nActions: v = view, c = copy, e = export Markdown, x = customize, b = back, q = quit")?;
        let Some(action) = prompt_line(input, output, "Action (Enter = view): ")? else {
            return Ok(NextAction::Quit);
        };
        let action = action.trim().to_ascii_lowercase();
        match action.as_str() {
            "b" | "back" => return Ok(NextAction::Back),
            "q" | "quit" => return Ok(NextAction::Quit),
            "" | "v" | "view" | "c" | "copy" | "e" | "export" | "x" | "customize" => {}
            _ => {
                writeln!(output, "Unknown action. Choose v, c, e, x, b, or q.")?;
                continue;
            }
        }
        let customize = matches!(action.as_str(), "x" | "customize");
        if customize && prompt.variables.is_empty() {
            writeln!(output, "This prompt has no variables to customize.")?;
            continue;
        }
        let prepared = match prepare_prompt(&prompt, &mut values, customize, input, output)? {
            Preparation::Ready(prepared) => prepared,
            Preparation::Cancelled => continue,
            Preparation::EndOfInput => return Ok(NextAction::Quit),
        };
        match action.as_str() {
            "c" | "copy" => match clipboard(&prepared.content) {
                Ok(()) => writeln!(output, "Copied '{}' to clipboard!", prepared.title)?,
                Err(error) => {
                    writeln!(output, "Could not copy to clipboard: {error}")?;
                    writeln!(output, "Prepared content:\n{}", prepared.content)?;
                }
            },
            "e" | "export" => match write_prompt_markdown(&prepared, output_dir) {
                Ok(path) => writeln!(output, "Exported to {path}")?,
                Err(error) => writeln!(output, "Could not export prompt: {error}")?,
            },
            _ => writeln!(output, "{}", render_prompt_details(&prepared))?,
        }
    }
}

fn browse_prompts(
    db: &Database,
    prompts: &[Prompt],
    input: &mut impl BufRead,
    output: &mut impl Write,
    clipboard: &mut impl FnMut(&str) -> Result<(), String>,
    output_dir: &Path,
) -> anyhow::Result<()> {
    writeln!(output, "jfp interactive mode\nType a search query and pick a prompt by number.\nType `q` to quit.\n")?;
    loop {
        let Some(query) = prompt_line(input, output, "Search query (blank = all, q = quit): ")? else {
            break;
        };
        let query = query.trim();
        if query.eq_ignore_ascii_case("q") || query.eq_ignore_ascii_case("quit") {
            break;
        }
        let matches = filter_prompts(db, prompts, query)?;
        if matches.is_empty() {
            writeln!(output, "No prompts matched \"{query}\".\n")?;
            continue;
        }
        writeln!(output, "\nMatches:")?;
        for (index, prompt) in matches.iter().enumerate() {
            let category = prompt.category.as_deref().unwrap_or("uncategorized");
            writeln!(output, "{:>2}. {} [{}]", index + 1, prompt.title, category)?;
        }
        let Some(selection) = prompt_line(input, output, "\nSelect # (b = back, q = quit): ")? else {
            break;
        };
        let selection = selection.trim();
        if selection.eq_ignore_ascii_case("q") || selection.eq_ignore_ascii_case("quit") {
            break;
        }
        if selection.eq_ignore_ascii_case("b") || selection.eq_ignore_ascii_case("back") {
            continue;
        }
        let selected = match selection.parse::<usize>() {
            Ok(number) if number >= 1 && number <= matches.len() => matches[number - 1],
            _ => {
                writeln!(output, "Invalid selection.\n")?;
                continue;
            }
        };
        if prompt_actions(selected, input, output, clipboard, output_dir)? == NextAction::Quit {
            break;
        }
    }
    writeln!(output, "Goodbye.")?;
    Ok(())
}

fn browse_terminal(db: &Database, prompts: &[Prompt]) -> anyhow::Result<()> {
    let mut picker = picker::Picker::default();
    if std::env::var("TERM").as_deref() != Ok("dumb") {
        loop {
            match picker.choose(db, prompts)? {
                picker::Choice::Plain => break,
                picker::Choice::Exit => return Ok(()),
                picker::Choice::Prompt(prompt) => {
                    let action = prompt_actions(prompt, &mut io::stdin().lock(), &mut io::stdout().lock(),
                        &mut copy_to_clipboard, Path::new("."))?;
                    if action == NextAction::Quit {
                        return Ok(());
                    }
                }
            }
        }
    }
    browse_prompts(db, prompts, &mut io::stdin().lock(), &mut io::stdout().lock(),
        &mut copy_to_clipboard, Path::new("."))
}

pub fn run(use_json: bool) -> ExitCode {
    if use_json {
        println!(
            r#"{{"error":"interactive_requires_tty","message":"Interactive mode requires a terminal and cannot be used with --json"}}"#
        );
        return ExitCode::FAILURE;
    }

    if !io::stdin().is_terminal() || !io::stdout().is_terminal() {
        eprintln!("Interactive mode requires a TTY.");
        eprintln!("Use `jfp search <query> --json` for non-interactive usage.");
        return ExitCode::FAILURE;
    }

    let (db, mut prompts) = match Database::open_catalog().and_then(|db| {
        let prompts = db.list_prompts()?;
        Ok((db, prompts))
    }) {
        Ok(catalog) => catalog,
        Err(error) => {
            eprintln!("Could not load the prompt catalog: {error}");
            return ExitCode::FAILURE;
        }
    };
    if prompts.is_empty() {
        eprintln!("No prompts available.");
        return ExitCode::FAILURE;
    }
    prompts.sort_by_cached_key(|prompt| prompt.title.to_lowercase());
    let result = browse_terminal(&db, &prompts);
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("Interactive mode failed: {error:#}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{browse_prompts, filter_prompts, prompt_actions, render_prompt_details, NextAction};
    use crate::storage::Database;
    use crate::types::Prompt;
    use std::{fs, io::Cursor};
    use serde_json::{json, Value};
    use tempfile::tempdir;

    fn template(content: &str, variables: Value) -> Prompt {
        serde_json::from_value(json!({
            "id": "template", "title": "Template", "content": content,
            "variables": variables,
            "whenToUse": ["Before a review"], "tips": ["Read the result"]
        })).unwrap()
    }

    fn sample_prompts() -> Vec<Prompt> {
        let mut prompt_a = Prompt::new("idea-wizard", "Idea Wizard", "Generate ideas");
        prompt_a.description = Some("Brainstorming helper".to_string());
        prompt_a.category = Some("ideation".to_string());
        prompt_a.tags = vec!["brainstorm".to_string()];

        let mut prompt_b = Prompt::new("debug-helper", "Debug Helper", "Debug issues");
        prompt_b.description = Some("Troubleshoot errors".to_string());
        prompt_b.category = Some("debugging".to_string());
        prompt_b.tags = vec!["bugfix".to_string(), "errors".to_string()];

        vec![prompt_a, prompt_b]
    }

    fn sample_catalog() -> (Database, Vec<Prompt>) {
        let db = Database::in_memory().unwrap();
        let prompts = sample_prompts();
        for prompt in &prompts {
            db.upsert_prompt(prompt).unwrap();
        }
        (db, prompts)
    }

    #[test]
    fn filter_prompts_returns_all_for_blank_query() {
        let (db, prompts) = sample_catalog();
        let matches = filter_prompts(&db, &prompts, "").unwrap();
        assert_eq!(matches.len(), 2);
    }

    #[test]
    fn filter_prompts_matches_tags_case_insensitively() {
        let (db, prompts) = sample_catalog();
        let matches = filter_prompts(&db, &prompts, "BUGFIX").unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].id, "debug-helper");
    }

    #[test]
    fn picker_uses_ranked_content_prefix_alias_and_typo_search() {
        let (db, prompts) = sample_catalog();
        for (query, expected) in [
            ("issues", "debug-helper"),
            ("brainst", "idea-wizard"),
            ("brainstrm", "idea-wizard"),
            ("fix", "debug-helper"),
            ("brainstorm unrelatedword", "idea-wizard"),
        ] {
            let matches = filter_prompts(&db, &prompts, query).unwrap();
            let ranked = db.search_text(query, prompts.len()).unwrap();
            assert_eq!(matches[0].id, expected, "{query}");
            assert_eq!(matches.iter().map(|prompt| &prompt.id).collect::<Vec<_>>(),
                ranked.iter().map(|(prompt, _)| &prompt.id).collect::<Vec<_>>(), "{query}");
        }
    }

    #[test]
    fn picker_preserves_category_browsing_and_empty_results() {
        let (db, prompts) = sample_catalog();
        let matches = filter_prompts(&db, &prompts, "IDEATION").unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].id, "idea-wizard");
        assert!(filter_prompts(&db, &prompts, "nevermatchingword").unwrap().is_empty());
    }

    #[test]
    fn render_prompt_details_includes_metadata_and_content() {
        let prompts = sample_prompts();
        let rendered = render_prompt_details(&prompts[0]);
        assert!(rendered.contains("Idea Wizard (idea-wizard)"));
        assert!(rendered.contains("Category: ideation"));
        assert!(rendered.contains("Tags: brainstorm"));
        assert!(rendered.contains("Generate ideas"));
    }

    #[test]
    fn browsing_prepares_copy_and_export_with_live_files_and_literal_replacements() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("context.txt");
        fs::write(&file, "File uses {{NAME}} literally").unwrap();
        let prompt = template("Review {{NAME}} with {{STYLE}}.\n{{SOURCE}}\n{{EXTRA}}", json!([
            {"name":"NAME", "type":"text", "required":true},
            {"name":"STYLE", "type":"select", "default":"brief", "options":["brief","detailed"]},
            {"name":"SOURCE", "type":"file"}
        ]));
        let db = Database::in_memory().unwrap();
        db.upsert_prompt(&prompt).unwrap();
        let prompts = vec![prompt.clone()];
        let mut input = Cursor::new(format!("Template\n1\nc\nTeam\n{}\n{{{{STYLE}}}}\ne\nc\nb\nq\n", file.display()));
        let mut output = Vec::new();
        let mut copied = Vec::new();
        browse_prompts(&db, &prompts, &mut input, &mut output, &mut |content| {
            copied.push(content.to_string());
            fs::write(&file, "Updated {{NAME}} context").unwrap();
            Ok(())
        }, dir.path()).unwrap();

        assert_eq!(copied, [
            "Review Team with brief.\nFile uses {{NAME}} literally\n{{STYLE}}",
            "Review Team with brief.\nUpdated {{NAME}} context\n{{STYLE}}",
        ]);
        let exported = fs::read_to_string(dir.path().join("template.md")).unwrap();
        assert!(exported.contains("Review Team with brief.\nUpdated {{NAME}} context\n{{STYLE}}"));
        assert!(exported.contains("## When to Use\n\n- Before a review"));
        assert!(exported.contains("## Tips\n\n- Read the result"));
        assert_eq!(db.get_prompt("template").unwrap().unwrap(), prompt);
        assert_eq!(prompts[0], prompt);
        let output = String::from_utf8(output).unwrap();
        assert_eq!(output.matches("Copied 'Template'").count(), 2);
        assert_eq!(output.matches("SOURCE (SOURCE)").count(), 1);
        assert!(output.contains("Exported to"));
        assert_eq!(output.matches("Goodbye.").count(), 1);
    }

    #[test]
    fn required_and_select_values_retry_before_any_action_runs() {
        let dir = tempdir().unwrap();
        let prompt = template("Review {{NAME}} with {{STYLE}}.", json!([
            {"name":"NAME", "required":true},
            {"name":"STYLE", "type":"select", "required":true, "options":["brief","detailed"]}
        ]));
        let mut copied = Vec::new();
        let mut output = Vec::new();
        let next = prompt_actions(&prompt, &mut Cursor::new("c\n\nTeam\nwrong\nbrief\nq\n"), &mut output,
            &mut |content| { copied.push(content.to_string()); Ok(()) }, dir.path()).unwrap();
        assert_eq!(next, NextAction::Quit);
        assert_eq!(copied, ["Review Team with brief."]);
        let output = String::from_utf8(output).unwrap();
        assert!(output.contains("NAME is required"));
        assert!(output.contains("Choose one of: brief, detailed"));
    }

    #[test]
    fn customize_replaces_defaults_and_can_clear_optional_values() {
        let dir = tempdir().unwrap();
        let prompt = template("{{PROJECT_NAME}}: {{STYLE}}", json!([
            {"name":"PROJECT_NAME", "default":"Authored"},
            {"name":"STYLE", "type":"select", "default":"brief", "options":["brief","detailed"]}
        ]));
        let mut copied = Vec::new();
        let mut output = Vec::new();
        prompt_actions(&prompt, &mut Cursor::new("c\nx\nChosen\ndetailed\nc\nx\n/clear\n\nc\nq\n"), &mut output,
            &mut |content| { copied.push(content.to_string()); Ok(()) }, dir.path()).unwrap();
        assert_eq!(copied, ["Authored: brief", "Chosen: detailed", ": detailed"]);
        assert!(String::from_utf8(output).unwrap().contains("Current: detailed"));
    }

    #[test]
    fn cancelling_customization_keeps_the_previous_input_values() {
        let dir = tempdir().unwrap();
        let prompt = template("{{NAME}} {{STYLE}}", json!([
            {"name":"NAME", "default":"Original"},
            {"name":"STYLE", "default":"brief"}
        ]));
        let mut copied = Vec::new();
        let mut output = Vec::new();
        prompt_actions(&prompt, &mut Cursor::new("c\nx\nChanged\n/cancel\nc\nq\n"), &mut output,
            &mut |content| { copied.push(content.to_string()); Ok(()) }, dir.path()).unwrap();
        assert_eq!(copied, ["Original brief", "Original brief"]);
    }

    #[test]
    fn invalid_files_do_not_copy_or_export_and_can_be_corrected() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("source.txt");
        fs::write(&file, "Prepared source").unwrap();
        let missing = dir.path().join("missing.txt");
        let prompt = template("Review {{SOURCE}}", json!([
            {"name":"SOURCE", "type":"file", "required":true}
        ]));
        let mut output = Vec::new();
        let mut copied = Vec::new();
        let script = format!("e\n{}\nc\nx\n{}\ne\nc\nq\n", missing.display(), file.display());
        prompt_actions(&prompt, &mut Cursor::new(script), &mut output,
            &mut |content| { copied.push(content.to_string()); Ok(()) }, dir.path()).unwrap();
        assert_eq!(copied, ["Review Prepared source"]);
        assert!(fs::read_to_string(dir.path().join("template.md")).unwrap().contains("Review Prepared source"));
        let output = String::from_utf8(output).unwrap();
        assert_eq!(output.matches("Could not prepare prompt:").count(), 2);
        assert_eq!(output.matches("Exported to").count(), 1);
    }

    #[test]
    fn clipboard_failure_shows_prepared_text_and_leaves_the_action_retryable() {
        let dir = tempdir().unwrap();
        let prompt = template("Prepared prompt", json!([]));
        let mut calls = 0;
        let mut output = Vec::new();
        prompt_actions(&prompt, &mut Cursor::new("c\nc\nq\n"), &mut output, &mut |content| {
            assert_eq!(content, "Prepared prompt");
            calls += 1;
            if calls == 1 { Err("Clipboard unavailable".into()) } else { Ok(()) }
        }, dir.path()).unwrap();
        assert_eq!(calls, 2);
        let output = String::from_utf8(output).unwrap();
        assert!(output.contains("Could not copy to clipboard: Clipboard unavailable"));
        assert!(output.contains("Prepared content:\nPrepared prompt"));
        assert_eq!(output.matches("Copied 'Template'").count(), 1);
    }

    #[test]
    fn multiline_inputs_keep_newlines_and_dots_without_reexpansion() {
        let dir = tempdir().unwrap();
        let prompt = template("Context:\n{{CONTEXT}}", json!([
            {"name":"CONTEXT", "type":"multiline", "required":true}
        ]));
        let mut copied = Vec::new();
        let mut output = Vec::new();
        prompt_actions(&prompt, &mut Cursor::new("c\nFirst line\n..\n  {{CONTEXT}} is literal\n.\nc\nq\n"), &mut output,
            &mut |content| { copied.push(content.to_string()); Ok(()) }, dir.path()).unwrap();
        assert_eq!(copied, [
            "Context:\nFirst line\n.\n  {{CONTEXT}} is literal",
            "Context:\nFirst line\n.\n  {{CONTEXT}} is literal",
        ]);
    }

    #[test]
    fn eof_exits_at_search_selection_actions_and_variable_entry_without_side_effects() {
        let dir = tempdir().unwrap();
        let prompt = template("Review {{NAME}}", json!([{"name":"NAME", "required":true}]));
        let db = Database::in_memory().unwrap();
        db.upsert_prompt(&prompt).unwrap();
        for script in ["", "\n", "\n1\n", "\n1\nc\n", "\n1\ne\n", "\n1\nx\n"] {
            let mut output = Vec::new();
            browse_prompts(&db, std::slice::from_ref(&prompt), &mut Cursor::new(script), &mut output,
                &mut |_| panic!("EOF must not copy an unfinished prompt"), dir.path()).unwrap();
            assert!(String::from_utf8(output).unwrap().ends_with("Goodbye.\n"));
            assert!(!dir.path().join("template.md").exists());
        }
    }

    #[test]
    fn interactive_export_uses_safe_names_and_recovers_from_a_rejected_path() {
        let dir = tempdir().unwrap();
        let mut prompt = template("Ready to copy", json!([]));
        prompt.id = "../outside".into();
        let mut copied = Vec::new();
        let mut output = Vec::new();
        prompt_actions(&prompt, &mut Cursor::new("e\nc\nb\n"), &mut output,
            &mut |content| { copied.push(content.to_string()); Ok(()) }, dir.path()).unwrap();
        assert_eq!(copied, ["Ready to copy"]);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
        assert!(String::from_utf8(output).unwrap().contains("Could not export prompt: prompt id must be a single path segment"));
    }

    #[cfg(unix)]
    #[test]
    fn interactive_export_does_not_follow_an_existing_symlink() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("original.md");
        fs::write(&target, "Keep existing contents").unwrap();
        std::os::unix::fs::symlink(&target, dir.path().join("template.md")).unwrap();
        let prompt = template("New contents", json!([]));
        let mut output = Vec::new();
        prompt_actions(&prompt, &mut Cursor::new("e\nq\n"), &mut output,
            &mut |_| panic!("Export must not copy"), dir.path()).unwrap();
        assert_eq!(fs::read_to_string(target).unwrap(), "Keep existing contents");
        assert!(String::from_utf8(output).unwrap().contains("refusing to overwrite symlink export target"));
    }
}
