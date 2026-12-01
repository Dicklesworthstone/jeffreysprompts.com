//! Native CLI settings shared by commands and their runtime consumers.

use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail, ensure};
use directories::ProjectDirs;
use serde::{Deserialize, Serialize};

use crate::registry::DEFAULT_REGISTRY_URL;

const MAX_CACHE_TTL: u64 = 30 * 24 * 60 * 60;
const CONFIG_KEYS: &[&str] = &[
    "registry.url",
    "registry.remote",
    "registry.timeoutMs",
    "registry.cacheTtl",
    "localPrompts.enabled",
    "localPrompts.dir",
    "output.color",
    "output.json",
];

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Config {
    pub registry: RegistryConfig,
    pub output: OutputConfig,
    #[serde(rename = "localPrompts")]
    pub local_prompts: LocalPromptsConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct RegistryConfig {
    pub url: String,
    pub remote: String,
    #[serde(rename = "timeoutMs")]
    pub timeout_ms: u64,
    #[serde(rename = "cacheTtl")]
    pub cache_ttl: u64,
}

impl Default for RegistryConfig {
    fn default() -> Self {
        Self {
            url: DEFAULT_REGISTRY_URL.to_owned(),
            remote: DEFAULT_REGISTRY_URL.to_owned(),
            timeout_ms: 2000,
            cache_ttl: 3600,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct OutputConfig {
    pub color: bool,
    pub json: bool,
}

impl Default for OutputConfig {
    fn default() -> Self {
        Self { color: true, json: false }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct LocalPromptsConfig {
    pub enabled: bool,
    pub dir: PathBuf,
}

impl Default for LocalPromptsConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            dir: config_dir().unwrap_or_else(|| PathBuf::from(".")).join("local"),
        }
    }
}

impl Config {
    fn validate(&self) -> Result<()> {
        ensure!(!self.local_prompts.dir.as_os_str().is_empty(), "localPrompts.dir must be a nonempty path");
        for url in [&self.registry.url, &self.registry.remote] {
            let endpoint = reqwest::Url::parse(url)
                .context("registry.url/remote must be an absolute HTTP(S) URL")?;
            ensure!(matches!(endpoint.scheme(), "http" | "https") && endpoint.host_str().is_some(),
                "registry.url/remote must be an absolute HTTP(S) URL");
        }
        ensure!((100..=60_000).contains(&self.registry.timeout_ms),
            "registry.timeoutMs must be an integer between 100 and 60000");
        ensure!(self.registry.cache_ttl <= MAX_CACHE_TTL,
            "registry.cacheTtl must be an integer between 0 and {MAX_CACHE_TTL}");
        Ok(())
    }
}

/// Share the documented home/XDG resolution with the Bun CLI. The native
/// settings remain in config.toml; they never overwrite Bun's config.json.
pub fn config_dir() -> Option<PathBuf> {
    if let Some(path) = nonempty_env_path("XDG_CONFIG_HOME") {
        return Some(path.join("jfp"));
    }
    if let Some(path) = nonempty_env_path("JFP_HOME") {
        return Some(path.join(".config").join("jfp"));
    }
    dirs::home_dir().map(|path| path.join(".config").join("jfp"))
}

/// Keep the installed database at its existing native cache location.
pub fn cache_dir() -> Option<PathBuf> {
    if let Some(path) = nonempty_env_path("JFP_HOME") {
        return Some(path.join(".cache").join("jfp"));
    }
    ProjectDirs::from("com", "jeffreysprompts", "jfp")
        .map(|dirs| dirs.cache_dir().to_path_buf())
}

fn nonempty_env_path(name: &str) -> Option<PathBuf> {
    std::env::var_os(name).filter(|value| !value.is_empty()).map(PathBuf::from)
}

pub fn config_path() -> Result<PathBuf> {
    Ok(config_dir().context("Could not determine the configuration directory")?.join("config.toml"))
}

/// Read disk settings strictly. A malformed file must never select the default
/// registry silently, and environment overrides must never leak into a write.
pub fn load_stored() -> Result<Config> {
    decode_table(&mut read_table(&config_path()?)?)
}

pub fn load() -> Result<Config> {
    let mut config = load_stored()?;
    if let Some(value) = std::env::var_os("JFP_REGISTRY_URL") {
        let value = value.into_string().map_err(|_| anyhow::anyhow!("JFP_REGISTRY_URL must be valid UTF-8"))?;
        config.registry.url = value.clone();
        config.registry.remote = value;
    }
    if let Some(value) = std::env::var_os("JFP_CACHE_TTL") {
        config.registry.cache_ttl = value.to_str().and_then(|value| value.parse().ok())
            .context("JFP_CACHE_TTL must be an integer between 0 and 2592000")?;
    }
    if std::env::var_os("JFP_NO_COLOR").is_some() || std::env::var_os("NO_COLOR").is_some() {
        config.output.color = false;
    }
    config.validate()?;
    Ok(config)
}

fn read_table(path: &Path) -> Result<toml::Table> {
    match fs::read_to_string(path) {
        Ok(source) => source.parse().with_context(|| format!("Could not parse {}", path.display())),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(toml::Table::new()),
        Err(error) => Err(error).with_context(|| format!("Could not read {}", path.display())),
    }
}

fn table_value<'a>(table: &'a toml::Table, key: &str) -> Option<&'a toml::Value> {
    let (section, name) = key.split_once('.')?;
    table.get(section)?.as_table()?.get(name)
}

fn put_value(table: &mut toml::Table, key: &str, value: toml::Value) -> Result<()> {
    let (section, name) = key.split_once('.').context("Expected a section.key setting")?;
    let section = table.entry(section.to_owned()).or_insert_with(|| toml::Value::Table(toml::Table::new()));
    section.as_table_mut().context("Configuration section must be a table")?.insert(name.to_owned(), value);
    Ok(())
}

fn decode_table(table: &mut toml::Table) -> Result<Config> {
    // Older native config set wrote quoted keys such as "registry.url".
    // Normalize them on the same read/write path as proper TOML tables.
    for key in CONFIG_KEYS {
        if let Some(flat) = table.remove(*key) {
            if let Some(nested) = table_value(table, key) {
                ensure!(nested == &flat, "Conflicting flat and nested setting for {key}");
            } else {
                put_value(table, key, flat)?;
            }
        }
    }
    let mut config: Config = toml::Value::Table(table.clone()).try_into()
        .context("Invalid native CLI configuration")?;
    config.validate()?;
    // Match the Bun CLI's aliases: retain a custom URL beside a stale default,
    // while remote remains authoritative when both custom URLs disagree.
    if table_value(table, "registry.url").is_some()
        && (table_value(table, "registry.remote").is_none() || config.registry.remote == DEFAULT_REGISTRY_URL)
    {
        config.registry.remote = config.registry.url.clone();
    }
    config.registry.url = config.registry.remote.clone();
    if table.contains_key("registry") {
        put_value(table, "registry.url", toml::Value::String(config.registry.url.clone()))?;
        put_value(table, "registry.remote", toml::Value::String(config.registry.remote.clone()))?;
    }
    Ok(config)
}

pub fn known_key(key: &str) -> bool {
    CONFIG_KEYS.contains(&key)
}

pub fn parse_value(key: &str, value: &str) -> Result<toml::Value> {
    let value = match key {
        "registry.url" | "registry.remote" | "localPrompts.dir" => toml::Value::String(value.to_owned()),
        "registry.timeoutMs" | "registry.cacheTtl" => toml::Value::Integer(value.parse()
            .with_context(|| format!("{key} must be an integer"))?),
        "output.json" | "output.color" | "localPrompts.enabled" => match value.to_ascii_lowercase().as_str() {
            "true" => toml::Value::Boolean(true),
            "false" => toml::Value::Boolean(false),
            _ => bail!("{key} must be true or false"),
        },
        _ => bail!("Unknown configuration key: {key}"),
    };
    let mut table = toml::Table::new();
    put_value(&mut table, key, value.clone())?;
    decode_table(&mut table)?;
    Ok(value)
}

fn lock_config(path: &Path) -> Result<File> {
    let parent = path.parent().context("Configuration path has no parent")?;
    fs::create_dir_all(parent).context("Could not create the configuration directory")?;
    let lock = OpenOptions::new().create(true).truncate(false).read(true).write(true)
        .open(parent.join("config.lock")).context("Could not open the configuration lock")?;
    lock.lock().context("Could not lock the configuration")?;
    Ok(lock)
}

fn write_config(path: &Path, table: &toml::Table) -> Result<()> {
    let parent = path.parent().context("Configuration path has no parent")?;
    // A unique temporary file avoids collisions and never opens a stale or
    // symlinked config.toml.tmp file.
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    temporary.write_all(toml::to_string_pretty(table)?.as_bytes())?;
    temporary.as_file().sync_all()?;
    temporary.persist(path).map_err(|error| error.error)?;
    if let Ok(directory) = File::open(parent) {
        let _ = directory.sync_all();
    }
    Ok(())
}

pub fn set_value(key: &str, value: toml::Value) -> Result<()> {
    ensure!(known_key(key), "Unknown configuration key: {key}");
    let path = config_path()?;
    let _lock = lock_config(&path)?;
    let mut table = read_table(&path)?;
    // Refuse to overwrite malformed existing settings even for unrelated keys.
    // Config reset remains an explicit recovery operation.
    decode_table(&mut table)?;
    put_value(&mut table, key, value.clone())?;
    if key == "registry.url" || key == "registry.remote" {
        put_value(&mut table, "registry.url", value.clone())?;
        put_value(&mut table, "registry.remote", value)?;
    }
    decode_table(&mut table)?;
    write_config(&path, &table).context("Could not save the configuration")
}

pub fn reset() -> Result<()> {
    let path = config_path()?;
    let _lock = lock_config(&path)?;
    let defaults = toml::Value::try_from(Config::default())?;
    write_config(&path, defaults.as_table().context("Expected configuration defaults")?)
}
