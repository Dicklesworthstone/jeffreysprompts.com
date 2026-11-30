//! View and change the same native settings that runtime commands consume.

use std::process::ExitCode;

use serde_json::{Value, json};

use crate::config;

fn fail(code: &str, message: &str, use_json: bool) -> ExitCode {
    if use_json {
        println!("{}", json!({"error": code, "message": message}));
    } else {
        eprintln!("Configuration error: {message}");
    }
    ExitCode::FAILURE
}

fn emit(output: Value) -> ExitCode {
    match serde_json::to_string_pretty(&output) {
        Ok(output) => {
            println!("{output}");
            ExitCode::SUCCESS
        }
        Err(error) => fail("serialization_error", &error.to_string(), true),
    }
}

fn get_value<'a>(config: &'a Value, key: &str) -> Option<&'a Value> {
    let mut value = config;
    for segment in key.split('.') {
        value = value.as_object()?.get(segment)?;
    }
    Some(value)
}

fn display(value: &Value) -> String {
    match value {
        Value::String(value) => value.clone(),
        _ => value.to_string(),
    }
}

fn print_values(value: &Value, prefix: &str) {
    if let Value::Object(values) = value {
        for (name, value) in values {
            let key = if prefix.is_empty() { name.clone() } else { format!("{prefix}.{name}") };
            print_values(value, &key);
        }
    } else {
        println!("{prefix} = {}", display(value));
    }
}

pub fn run(action: &str, key: Option<String>, value: Option<String>, use_json: bool) -> ExitCode {
    let path = match config::config_path() {
        Ok(path) => path,
        Err(error) => return fail("no_config_path", &error.to_string(), use_json),
    };
    match action {
        "path" => {
            if use_json {
                emit(json!({"action": "path", "path": path}))
            } else {
                println!("{}", path.display());
                ExitCode::SUCCESS
            }
        }
        "reset" => {
            if let Err(error) = config::reset() {
                return fail("config_error", &error.to_string(), use_json);
            }
            if use_json {
                emit(json!({"action": "reset", "path": path, "config": config::Config::default()}))
            } else {
                println!("Config reset to defaults: {}", path.display());
                ExitCode::SUCCESS
            }
        }
        "set" => {
            let (Some(key), Some(value)) = (key, value) else {
                return fail("missing_key_or_value", "set requires a key and a value", use_json);
            };
            if !config::known_key(&key) {
                return fail("invalid_key", &format!("Unknown configuration key: {key}"), use_json);
            }
            let value = match config::parse_value(&key, &value) {
                Ok(value) => value,
                Err(error) => return fail("invalid_value", &error.to_string(), use_json),
            };
            if let Err(error) = config::set_value(&key, value.clone()) {
                return fail("config_error", &error.to_string(), use_json);
            }
            if use_json {
                emit(json!({"action": "set", "key": key, "value": value, "path": path}))
            } else {
                println!("Set {key} = {value}");
                ExitCode::SUCCESS
            }
        }
        "list" | "get" => {
            let settings = match config::load() {
                Ok(settings) => settings,
                Err(error) => return fail("config_error", &error.to_string(), use_json),
            };
            let use_json = use_json || settings.output.json;
            let settings = match serde_json::to_value(settings) {
                Ok(settings) => settings,
                Err(error) => return fail("serialization_error", &error.to_string(), use_json),
            };
            if action == "list" {
                if use_json {
                    emit(json!({"action": "list", "path": path, "config": settings}))
                } else {
                    print_values(&settings, "");
                    println!("\nConfig file: {}", path.display());
                    ExitCode::SUCCESS
                }
            } else {
                let Some(key) = key else {
                    return fail("missing_key", "get requires a key", use_json);
                };
                let Some(value) = get_value(&settings, &key) else {
                    return fail("not_found", &format!("Configuration key not found: {key}"), use_json);
                };
                if use_json {
                    emit(json!({"action": "get", "key": key, "value": value}))
                } else {
                    println!("{}", display(value));
                    ExitCode::SUCCESS
                }
            }
        }
        _ => fail("invalid_action", &format!("Unknown action: {action}. Use list, get, set, reset or path."), use_json),
    }
}
