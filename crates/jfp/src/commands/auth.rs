//! Native device login and local identity, sharing credentials.json with Bun.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::{Duration, Instant};

use chrono::Utc;
use reqwest::{Url, blocking::Client, redirect::Policy};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};

use crate::types::credentials::Credentials;

pub(super) struct Failure(pub(super) &'static str, pub(super) &'static str);
pub(super) type Result<T> = std::result::Result<T, Failure>;

const STORAGE: Failure = Failure(
    "credentials_error",
    "Could not read or write the local session.",
);
const INVALID: Failure = Failure(
    "invalid_response",
    "The authentication server returned invalid credentials or device information.",
);
const INVALID_FILE: Failure = Failure(
    "invalid_credentials",
    "The stored session is invalid. Run jfp logout to clear it.",
);
const TIMEOUT: Failure = Failure("timeout", "Device login timed out.");
const CHANGED: Failure = Failure(
    "session_changed",
    "The stored session changed during login. Check jfp whoami before retrying.",
);

fn show(use_json: bool, data: Value, message: &str) {
    if use_json {
        println!("{data}");
    } else {
        println!("{message}");
    }
}

pub(super) fn finish(result: Result<()>, use_json: bool) -> ExitCode {
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(Failure(code, message)) => {
            if use_json {
                println!("{}", json!({"error":true, "code":code, "message":message}));
            } else {
                eprintln!("{message}");
            }
            ExitCode::FAILURE
        }
    }
}

fn env_token() -> bool {
    std::env::var_os("JFP_TOKEN").is_some_and(|s| !s.is_empty())
}

/// Keep one identity and access token for the whole paginated read. Never
/// refresh mid-request or mix records from different signed-in accounts.
#[derive(PartialEq)]
pub(super) struct Access {
    pub(super) token: String,
    user_id: Option<String>,
}

impl Access {
    pub(super) fn current() -> Result<Self> {
        if env_token() {
            let token = std::env::var("JFP_TOKEN").map_err(|_| INVALID_FILE)?;
            return Ok(Self {
                token,
                user_id: None,
            });
        }
        let bytes = read_session(&credential_path()?)?.ok_or(Failure(
            "not_authenticated",
            "Run jfp login or supply JFP_TOKEN to read your account library.",
        ))?;
        let creds: Credentials = serde_json::from_slice(&bytes).map_err(|_| INVALID_FILE)?;
        if creds.validated_expiry().ok_or(INVALID_FILE)? <= Utc::now() {
            return Err(Failure(
                "session_expired",
                "The stored session expired. Run jfp login again.",
            ));
        }
        Ok(Self {
            token: creds.access_token,
            user_id: Some(creds.user_id),
        })
    }

    pub(super) fn check(&self) -> Result<()> {
        if Self::current().is_ok_and(|current| &current == self) {
            Ok(())
        } else {
            Err(Failure(
                "session_changed",
                "The account session changed while reading the library. Retry for the current account.",
            ))
        }
    }
}

fn credential_path() -> Result<PathBuf> {
    Ok(crate::config::config_dir()
        .ok_or(STORAGE)?
        .join("credentials.json"))
}

fn read_session(path: &Path) -> Result<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(STORAGE),
    }
}

// Native mutations share this lock. A pending login doesn't block other local
// commands: concurrent login/logout receives an immediate busy result.
fn lock_session(directory: &Path) -> Result<File> {
    let mut dirs = fs::DirBuilder::new();
    dirs.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        dirs.mode(0o700);
    }
    dirs.create(directory).map_err(|_| STORAGE)?;
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(directory.join("credentials.lock"))
        .map_err(|_| STORAGE)?;
    lock.try_lock().map_err(|_| {
        Failure(
            "session_busy",
            "Another native login or logout is in progress.",
        )
    })?;
    Ok(lock)
}

fn persist(path: &Path, previous: Option<&[u8]>, session: &Credentials) -> Result<()> {
    let parent = path.parent().ok_or(STORAGE)?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent).map_err(|_| STORAGE)?;
    serde_json::to_writer(tmp.as_file_mut(), session).map_err(|_| STORAGE)?;
    tmp.as_file().sync_all().map_err(|_| STORAGE)?;
    // Bun uses atomic replacement but does not take the native lock. Never
    // knowingly overwrite a different session that appeared while polling.
    if read_session(path)?.as_deref() != previous {
        return Err(CHANGED);
    }
    if previous.is_none() {
        tmp.persist_noclobber(path).map_err(|e| {
            if e.error.kind() == io::ErrorKind::AlreadyExists {
                CHANGED
            } else {
                STORAGE
            }
        })?;
    } else {
        tmp.persist(path).map_err(|_| STORAGE)?;
    }
    Ok(())
}

fn print_identity(bytes: &[u8], use_json: bool) -> Result<bool> {
    let creds: Credentials = serde_json::from_slice(bytes).map_err(|_| INVALID_FILE)?;
    let expiry = creds.validated_expiry().ok_or(INVALID_FILE)?;
    let now = Utc::now();
    let expired = expiry <= now;
    let mut status = json!({
        "authenticated": !expired, "source":"credentials_file", "email":creds.email,
        "tier":creds.tier, "expires_at":creds.expires_at, "user_id":creds.user_id,
        "expires_in":(expiry - now).num_seconds().max(0), "expired":expired,
    });
    let message = if expired {
        status["error"] = json!(true);
        status["code"] = json!("session_expired");
        format!(
            "The stored session for {} has expired. Run jfp login.",
            creds.email
        )
    } else {
        format!(
            "Signed in as {} ({}) until {}.",
            creds.email,
            status["tier"].as_str().unwrap_or_default(),
            creds.expires_at
        )
    };
    show(use_json, status, &message);
    Ok(!expired)
}

fn print_environment(use_json: bool) {
    show(
        use_json,
        json!({"authenticated":true,"source":"environment"}),
        "Using the token supplied by JFP_TOKEN.",
    );
}

pub fn whoami(use_json: bool) -> ExitCode {
    if env_token() {
        print_environment(use_json);
        return ExitCode::SUCCESS;
    }
    match credential_path().and_then(|path| read_session(&path)) {
        Ok(Some(bytes)) => match print_identity(&bytes, use_json) {
            Ok(true) => ExitCode::SUCCESS,
            Ok(false) => ExitCode::FAILURE,
            Err(error) => finish(Err(error), use_json),
        },
        Ok(None) => finish(
            Err(Failure(
                "not_authenticated",
                "No stored session. Run jfp login.",
            )),
            use_json,
        ),
        Err(error) => finish(Err(error), use_json),
    }
}

pub fn logout(use_json: bool) -> ExitCode {
    finish(
        (|| {
            if env_token() {
                return Err(Failure(
                    "env_token",
                    "Unset JFP_TOKEN to sign out of the environment session.",
                ));
            }
            let path = credential_path()?;
            let directory = path.parent().ok_or(STORAGE)?;
            if directory.exists() {
                let _lock = lock_session(directory)?;
                match fs::remove_file(&path) {
                    Ok(()) => (),
                    Err(e) if e.kind() == io::ErrorKind::NotFound => (),
                    Err(_) => return Err(STORAGE),
                }
            }
            show(use_json, json!({"logged_out":true}), "Signed out locally.");
            Ok(())
        })(),
        use_json,
    )
}

#[derive(Deserialize)]
struct DeviceCode {
    device_code: String,
    user_code: String,
    verification_url: String,
    expires_in: u64,
    interval: Option<u64>,
}

#[derive(Deserialize)]
struct DeviceError {
    error: String,
}

pub(super) fn secure_web_url(raw: &str) -> Option<Url> {
    let url = Url::parse(raw).ok()?;
    let host = url.host_str()?;
    let loopback = host.eq_ignore_ascii_case("localhost")
        || host
            .trim_start_matches('[')
            .trim_end_matches(']')
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback());
    ((url.scheme() == "https" || (url.scheme() == "http" && loopback))
        && url.username().is_empty()
        && url.password().is_none())
    .then_some(url)
}

fn read_response<T: DeserializeOwned>(response: reqwest::blocking::Response) -> Result<T> {
    const CAP: u64 = 64 * 1024;
    let mut bytes = Vec::new();
    response
        .take(CAP + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| INVALID)?;
    if bytes.len() as u64 > CAP {
        return Err(INVALID);
    }
    serde_json::from_slice(&bytes).map_err(|_| INVALID)
}

struct Deadline {
    end: Instant,
    device_limited: bool,
}

impl Deadline {
    fn remaining(&self) -> Result<Duration> {
        let left = self.end.saturating_duration_since(Instant::now());
        if !left.is_zero() {
            return Ok(left);
        }
        if self.device_limited {
            Err(Failure(
                "expired_token",
                "Device code expired. Run jfp login again.",
            ))
        } else {
            Err(TIMEOUT)
        }
    }

    fn received<T>(&self, response: Result<T>) -> Result<T> {
        self.remaining()?;
        response
    }
}

fn device_login(timeout_ms: u64, use_json: bool) -> Result<()> {
    if env_token() {
        print_environment(use_json);
        return Ok(());
    }
    let path = credential_path()?;
    let _lock = lock_session(path.parent().ok_or(STORAGE)?)?;
    let previous = read_session(&path)?;
    if let Some(bytes) = &previous {
        let existing: Credentials = serde_json::from_slice(bytes).map_err(|_| INVALID_FILE)?;
        if existing.validated_expiry().ok_or(INVALID_FILE)? > Utc::now() {
            print_identity(bytes, use_json)?;
            return Ok(());
        }
    }

    let raw_url = std::env::var("JFP_PREMIUM_URL")
        .unwrap_or_else(|_| "https://pro.jeffreysprompts.com".into());
    let base = secure_web_url(&raw_url)
        .filter(|u| u.query().is_none() && u.fragment().is_none())
        .ok_or(Failure(
            "invalid_url",
            "JFP_PREMIUM_URL must be an HTTPS base URL (or loopback HTTP).",
        ))?;
    let prefix = base.as_str().trim_end_matches('/');
    let client = Client::builder()
        .redirect(Policy::none())
        .user_agent(concat!(
            "jeffreysprompts.com/jfp-native/",
            env!("CARGO_PKG_VERSION")
        ))
        .build()
        .map_err(|_| {
            Failure(
                "network_error",
                "Could not initialize the authentication client.",
            )
        })?;
    let start = Instant::now();
    let mut deadline = Deadline {
        end: start + Duration::from_millis(timeout_ms),
        device_limited: false,
    };
    let response = client
        .post(format!("{prefix}/api/cli/device-code"))
        .timeout(deadline.remaining()?)
        .json(&json!({"client_id":"jfp-cli"}))
        .send();
    let response = deadline.received(
        response.map_err(|_| Failure("network_error", "Could not start device authentication.")),
    )?;
    if !response.status().is_success() {
        return Err(Failure(
            "device_code_failed",
            "The authentication server refused device login.",
        ));
    }
    let device: DeviceCode = deadline.received(read_response(response))?;
    let interval = device.interval.unwrap_or(5);
    if device.device_code.trim().is_empty()
        || device.user_code.is_empty()
        || !device
            .user_code
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        || device.expires_in == 0
        || interval == 0
    {
        return Err(INVALID);
    }
    let url = secure_web_url(&device.verification_url)
        .filter(|u| u.origin() == base.origin())
        .ok_or(INVALID)?;
    if let Some(expiry) = start.checked_add(Duration::from_secs(device.expires_in))
        && expiry < deadline.end
    {
        deadline.end = expiry;
        deadline.device_limited = true;
    }
    deadline.remaining()?;
    let code = if device.user_code.len() == 8 && !device.user_code.contains('-') {
        format!("{}-{}", &device.user_code[..4], &device.user_code[4..])
    } else {
        device.user_code
    };
    show(
        use_json,
        json!({"status":"pending","authenticated":false,"verification_url":url.as_str(),"user_code":code}),
        &format!("Visit {url} and enter {code} to sign in."),
    );
    io::stdout()
        .flush()
        .map_err(|_| Failure("output_error", "Could not display the device code."))?;

    let mut delay = Duration::from_secs(interval);
    loop {
        std::thread::sleep(delay.min(deadline.remaining()?));
        let response = client
            .post(format!("{prefix}/api/cli/device-token"))
            .timeout(deadline.remaining()?)
            .json(&json!({"device_code":device.device_code,"client_id":"jfp-cli"}))
            .send();
        let response = match response {
            Ok(response) => response,
            Err(_) => {
                deadline.remaining()?;
                delay = delay.saturating_mul(2);
                continue;
            }
        };
        if response.status().is_success() {
            let session: Credentials = deadline.received(read_response(response))?;
            if session.validated_expiry().ok_or(INVALID)? <= Utc::now() {
                return Err(INVALID);
            }
            persist(&path, previous.as_deref(), &session)?;
            show(
                use_json,
                json!({"authenticated":true,"email":session.email,"tier":session.tier}),
                &format!("Signed in as {}.", session.email),
            );
            return Ok(());
        }
        let failure: DeviceError = deadline.received(read_response(response))?;
        match failure.error.as_str() {
            "authorization_pending" => (),
            "slow_down" => delay = delay.saturating_add(Duration::from_secs(5)),
            "expired_token" => {
                return Err(Failure(
                    "expired_token",
                    "Device code expired. Run jfp login again.",
                ));
            }
            "access_denied" => {
                return Err(Failure("access_denied", "The sign-in request was denied."));
            }
            _ => {
                return Err(Failure(
                    "login_failed",
                    "The authentication server rejected the sign-in request.",
                ));
            }
        }
    }
}

pub fn login(timeout_ms: u64, use_json: bool) -> ExitCode {
    finish(device_login(timeout_ms, use_json), use_json)
}
