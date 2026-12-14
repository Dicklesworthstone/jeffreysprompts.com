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
use sha2::{Digest, Sha256};

use crate::types::credentials::{Credentials, UserTier, valid_email};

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
    "The stored session changed. Check jfp whoami before retrying.",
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

const EXPIRED: Failure = Failure(
    "session_expired",
    "The stored session expired or was rejected. Run jfp logout, then jfp login.",
);
const REJECTED: Failure = Failure(
    "not_authenticated",
    "The server rejected this session. Run jfp logout, then jfp login, or replace JFP_TOKEN.",
);
const REFRESH_UNAVAILABLE: Failure = Failure(
    "refresh_unavailable",
    "Could not refresh the session. Check your connection and retry.",
);

/// Pin the initial account for all pages and the final result. A retry can
/// replace its access token only after validating the same account on disk.
#[derive(Clone, PartialEq)]
pub(super) struct Access {
    pub(super) token: String,
    user_id: Option<String>,
}

fn stored(path: &Path) -> Result<(Vec<u8>, Credentials)> {
    let bytes = read_session(path)?.ok_or(Failure(
        "not_authenticated",
        "Run jfp login or supply JFP_TOKEN to read your account library.",
    ))?;
    let creds: Credentials = serde_json::from_slice(&bytes).map_err(|_| INVALID_FILE)?;
    creds.validated_expiry().ok_or(INVALID_FILE)?;
    Ok((bytes, creds))
}

impl Access {
    fn from_creds(creds: &Credentials) -> Self {
        Self {
            token: creds.access_token.clone(),
            user_id: Some(creds.user_id.clone()),
        }
    }

    /// Offline reads use the selected local identity, even after its access
    /// token expires. They never refresh or infer an identity from cached data.
    pub(super) fn offline() -> Result<Self> {
        if env_token() {
            let token = std::env::var("JFP_TOKEN").map_err(|_| INVALID_FILE)?;
            if token.trim().is_empty() {
                return Err(INVALID_FILE);
            }
            return Ok(Self { token, user_id: None });
        }
        let (_, creds) = stored(&credential_path()?)?;
        Ok(Self::from_creds(&creds))
    }

    /// Bind a snapshot to its API and account without persisting credentials.
    /// Stored accounts retain their cache across normal token rotation; an
    /// opaque environment token deliberately has its own isolated cache.
    pub(super) fn cache_key(&self, base: &str) -> String {
        let mut hash = Sha256::new();
        hash.update(base.as_bytes());
        hash.update([0]);
        match &self.user_id {
            Some(id) => {
                hash.update(b"user:");
                hash.update(id.as_bytes());
            }
            None => {
                hash.update(b"token:");
                hash.update(self.token.as_bytes());
            }
        }
        hash.finalize().iter().map(|byte| format!("{byte:02x}")).collect()
    }

    pub(super) fn start(client: &Client, base: &str, deadline: Instant) -> Result<Self> {
        if env_token() {
            return Self::offline();
        }
        let (_, creds) = stored(&credential_path()?)?;
        let expiry = creds.validated_expiry().ok_or(INVALID_FILE)?;
        let access = Self::from_creds(&creds);
        if expiry > Utc::now() + chrono::Duration::minutes(5) {
            return Ok(access);
        }
        if creds.refresh_token.as_deref().is_none_or(str::is_empty) {
            return if expiry > Utc::now() {
                Ok(access)
            } else {
                Err(EXPIRED)
            };
        }
        access.refresh(client, base, deadline, false)
    }

    pub(super) fn check(&self) -> Result<()> {
        if self.user_id.is_none() {
            return if std::env::var("JFP_TOKEN").ok().as_deref() == Some(self.token.as_str()) {
                Ok(())
            } else {
                Err(CHANGED)
            };
        }
        if env_token() {
            return Err(CHANGED);
        }
        let (_, current) = stored(&credential_path()?).map_err(|_| CHANGED)?;
        if Self::from_creds(&current) == *self {
            Ok(())
        } else {
            Err(CHANGED)
        }
    }

    /// Local premium features need the entitlement of this exact stored
    /// session. An opaque environment token cannot borrow another login's tier.
    pub(super) fn check_premium(&self) -> Result<()> {
        self.check()?;
        let required = Failure(
            "premium_required",
            "This command requires a stored Premium sign-in. Run jfp login after subscribing at https://pro.jeffreysprompts.com/pricing.",
        );
        if self.user_id.is_none() { return Err(required); }
        let (_, current) = stored(&credential_path()?).map_err(|_| CHANGED)?;
        if Self::from_creds(&current) != *self { return Err(CHANGED); }
        if current.validated_expiry().ok_or(INVALID_FILE)? <= Utc::now() { return Err(EXPIRED); }
        if matches!(current.tier, crate::types::credentials::UserTier::Premium) {
            Ok(())
        } else { Err(required) }
    }

    pub(super) fn refresh(
        &self,
        client: &Client,
        base: &str,
        deadline: Instant,
        rejected: bool,
    ) -> Result<Self> {
        let Some(expected_user) = &self.user_id else {
            return Err(REJECTED);
        };
        let path = credential_path()?;
        // Serialize rotating-token use across both CLI processes. Login/logout
        // use a different, short-held write lock and can complete during HTTP.
        let _refresh = session_guard(
            &path,
            "refresh",
            deadline
                .saturating_duration_since(Instant::now())
                .min(Duration::from_secs(35)),
        )?;
        let (before, current) = stored(&path).map_err(|_| CHANGED)?;
        if &current.user_id != expected_user {
            return Err(CHANGED);
        }
        let expiry = current.validated_expiry().ok_or(INVALID_FILE)?;
        if current.access_token != self.token {
            // Proactive refresh may adopt a fresh session before an operation
            // starts. A rejected in-flight request must retain its pinned one.
            return if !rejected && expiry > Utc::now() {
                Ok(Self::from_creds(&current))
            } else {
                Err(CHANGED)
            };
        }
        let refresh = current
            .refresh_token
            .as_deref()
            .filter(|s| !s.is_empty())
            .ok_or(if rejected { REJECTED } else { EXPIRED })?;
        let timeout = deadline
            .saturating_duration_since(Instant::now())
            .min(Duration::from_secs(30));
        if timeout.is_zero() {
            return Err(REFRESH_UNAVAILABLE);
        }
        let result = client
            .post(format!("{base}/cli/token/refresh"))
            .timeout(timeout)
            .json(&json!({"refresh_token":refresh, "client_id":"jfp-cli"}))
            .send();
        // A successful logout or replacement wins even if the server is down.
        if read_session(&path)?.as_deref() != Some(before.as_slice()) {
            return Err(CHANGED);
        }
        let response = match result {
            Ok(res) if res.status().is_success() => res,
            Ok(res) if !matches!(res.status().as_u16(), 408 | 429 | 500..=599) => {
                return Err(EXPIRED);
            }
            _ if !rejected && expiry > Utc::now() => return Ok(Self::from_creds(&current)),
            _ => return Err(REFRESH_UNAVAILABLE),
        };
        let mut next: Credentials = read_response(response)?;
        if &next.user_id != expected_user
            || next.validated_expiry().ok_or(INVALID)? <= Utc::now()
            || next.refresh_token.as_deref().is_some_and(str::is_empty)
        {
            return Err(INVALID);
        }
        if next.refresh_token.is_none() {
            next.refresh_token = current.refresh_token;
        }
        persist(&path, Some(&before), &next)?;
        Ok(Self::from_creds(&next))
    }
}

// An empty SQLite transaction provides a portable, crash-released file lock.
// The Bun client uses the same filenames and BEGIN IMMEDIATE. No credentials
// enter SQLite, and readers of credentials.json see atomic replacements.
fn session_guard(path: &Path, purpose: &str, timeout: Duration) -> Result<rusqlite::Connection> {
    let dir = path.parent().ok_or(STORAGE)?;
    let db = rusqlite::Connection::open(dir.join(format!("credentials.{purpose}.sqlite3")))
        .map_err(|_| STORAGE)?;
    db.busy_timeout(timeout).map_err(|_| STORAGE)?;
    db.execute_batch("BEGIN IMMEDIATE")
        .map_err(|e| match e.sqlite_error_code() {
            Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked) => {
                Failure(
                    "session_busy",
                    "Another session operation is in progress. Retry shortly.",
                )
            }
            _ => STORAGE,
        })?;
    Ok(db)
}

fn credential_path() -> Result<PathBuf> {
    Ok(crate::config::config_dir()
        .ok_or(STORAGE)?
        .join("credentials.json"))
}

fn read_session(path: &Path) -> Result<Option<Vec<u8>>> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(STORAGE),
    };
    // Match the authentication response bound for local-only identity reads.
    const CAP: u64 = 64 * 1024;
    let mut bytes = Vec::new();
    file.take(CAP + 1).read_to_end(&mut bytes).map_err(|_| STORAGE)?;
    if bytes.len() as u64 > CAP {
        return Err(INVALID_FILE);
    }
    Ok(Some(bytes))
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
    let _write = session_guard(path, "write", Duration::from_secs(5))?;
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

const VERIFICATION_UNAVAILABLE: Failure = Failure(
    "verification_unavailable",
    "Could not verify this session with the account service. Check your connection and retry.",
);
const VERIFICATION_INVALID: Failure = Failure(
    "invalid_response",
    "The account service returned an invalid or different account profile.",
);
const VERIFICATION_REJECTED: Failure = Failure(
    "session_rejected",
    "The server rejected this session. Run jfp login again or replace JFP_TOKEN.",
);

#[derive(Deserialize)]
struct UserProfile {
    #[serde(rename = "userId")]
    user_id: String,
    email: String,
    tier: UserTier,
}

fn account_client() -> Result<Client> {
    Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(30))
        .user_agent(concat!(
            "jeffreysprompts.com/jfp-native/",
            env!("CARGO_PKG_VERSION")
        ))
        .build()
        .map_err(|_| VERIFICATION_UNAVAILABLE)
}

fn verify_identity() -> Result<(UserProfile, Access)> {
    let deadline = Instant::now() + Duration::from_secs(30);
    let base = super::library::base_url()?;
    let client = account_client()?;
    // Use the same proactive refresh and account guards as all library reads.
    let mut access = Access::start(&client, &base, deadline).map_err(|error| {
        if error.0 == "refresh_unavailable" {
            VERIFICATION_UNAVAILABLE
        } else {
            error
        }
    })?;
    let mut retried = false;
    let response = loop {
        access.check()?;
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(VERIFICATION_UNAVAILABLE);
        }
        let response = client
            .get(format!("{base}/cli/user"))
            .bearer_auth(&access.token)
            .timeout(remaining)
            .send();
        // Logout or another login wins even if the in-flight request failed.
        access.check()?;
        let response = response.map_err(|_| VERIFICATION_UNAVAILABLE)?;
        if response.status().as_u16() != 401 {
            break response;
        }
        if retried {
            return Err(VERIFICATION_REJECTED);
        }
        retried = true;
        access = access
            .refresh(&client, &base, deadline, true)
            .map_err(|error| match error.0 {
                "not_authenticated" | "session_expired" => VERIFICATION_REJECTED,
                "refresh_unavailable" => VERIFICATION_UNAVAILABLE,
                _ => error,
            })?;
    };
    if !response.status().is_success() {
        return Err(VERIFICATION_UNAVAILABLE);
    }
    let payload: Result<Value> = read_response(response);
    access.check()?;
    let mut payload = payload.map_err(|_| VERIFICATION_INVALID)?;
    if let Some(ok) = payload.get("ok") {
        if ok.as_bool() != Some(true) {
            return Err(VERIFICATION_INVALID);
        }
        payload = payload
            .get_mut("data")
            .map(Value::take)
            .ok_or(VERIFICATION_INVALID)?;
    }
    let profile: UserProfile = serde_json::from_value(payload).map_err(|_| VERIFICATION_INVALID)?;
    if profile.user_id.trim().is_empty()
        || !valid_email(&profile.email)
        || access
            .user_id
            .as_ref()
            .is_some_and(|id| id != &profile.user_id)
    {
        return Err(VERIFICATION_INVALID);
    }
    access.check()?;
    Ok((profile, access))
}

fn verified_whoami(use_json: bool) -> ExitCode {
    match verify_identity() {
        Ok((profile, access)) => {
            let status = json!({
                "authenticated":true, "verified":true,
                "source":if access.user_id.is_some() { "credentials_file" } else { "environment" },
                "email":profile.email, "tier":profile.tier, "user_id":profile.user_id,
            });
            show(
                use_json,
                status.clone(),
                &format!(
                    "Verified account: {} ({})",
                    profile.email,
                    status["tier"].as_str().unwrap_or_default()
                ),
            );
            ExitCode::SUCCESS
        }
        Err(Failure(code, message)) => {
            // An outage or malformed response cannot establish whether the
            // account is authenticated. Only definite local/remote rejection can.
            let authenticated = matches!(
                code,
                "not_authenticated" | "session_expired" | "session_rejected"
            )
            .then_some(false);
            if use_json {
                println!(
                    "{}",
                    json!({"error":true, "code":code, "message":message,
                    "authenticated":authenticated, "verified":false})
                );
            } else {
                eprintln!("{message}");
            }
            ExitCode::FAILURE
        }
    }
}

pub fn whoami(verify: bool, use_json: bool) -> ExitCode {
    if verify {
        return verified_whoami(use_json);
    }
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

enum RemovedSession {
    Absent,
    Valid(Credentials),
    Invalid,
}

fn clear_session() -> Result<RemovedSession> {
    if env_token() {
        return Err(Failure(
            "env_token",
            "Unset JFP_TOKEN to sign out of the environment session.",
        ));
    }
    let path = credential_path()?;
    let directory = path.parent().ok_or(STORAGE)?;
    if !directory.exists() {
        return Ok(RemovedSession::Absent);
    }
    let _lock = lock_session(directory)?;
    let _write = session_guard(&path, "write", Duration::from_secs(5))?;
    // Capture exactly the session removed under the shared write lock. Invalid
    // or unreadable credentials must never make local logout impossible.
    let previous = read_session(&path);
    match fs::remove_file(&path) {
        Ok(()) => (),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(RemovedSession::Absent),
        Err(_) => return Err(STORAGE),
    }
    if let Ok(Some(bytes)) = previous {
        if let Ok(creds) = serde_json::from_slice::<Credentials>(&bytes) {
            if creds.validated_expiry().is_some() {
                return Ok(RemovedSession::Valid(creds));
            }
        }
    }
    Ok(RemovedSession::Invalid)
}

fn revoke_refresh_token(token: &str) -> std::result::Result<(), String> {
    let base = super::library::base_url().map_err(|error| error.1.to_owned())?;
    let client =
        account_client().map_err(|_| "Could not initialize the revocation client.".to_owned())?;
    // Revocation accepts the signed-out refresh token directly, including after
    // access expires. Never refresh or use credentials from a subsequent login.
    let response = client
        .post(format!("{base}/cli/token/revoke"))
        .json(&json!({"token":token, "token_type_hint":"refresh_token"}))
        .send()
        .map_err(|_| "Could not reach the revocation service.".to_owned())?;
    if !response.status().is_success() {
        return Err(format!(
            "Revocation service returned HTTP {}.",
            response.status().as_u16()
        ));
    }
    let receipt: Value = read_response(response)
        .map_err(|_| "The revocation service did not acknowledge the request.".to_owned())?;
    if receipt.get("success").and_then(Value::as_bool) != Some(true) {
        return Err("The revocation service did not acknowledge the request.".to_owned());
    }
    Ok(())
}

pub fn logout(revoke: bool, use_json: bool) -> ExitCode {
    let removed = match clear_session() {
        Ok(removed) => removed,
        Err(error) => return finish(Err(error), use_json),
    };
    let mut output = json!({"logged_out":true});
    let mut message = "Signed out locally.".to_owned();
    if let RemovedSession::Valid(creds) = &removed {
        output["email"] = json!(creds.email);
    }
    let result = if revoke {
        output["revoked"] = json!(false);
        match &removed {
            RemovedSession::Valid(creds) => {
                if let Some(token) = creds
                    .refresh_token
                    .as_deref()
                    .filter(|token| !token.trim().is_empty())
                {
                    // clear_session released both locks before this network
                    // operation. A new login can finish and will remain intact.
                    revoke_refresh_token(token).map(|()| {
                        output["revoked"] = json!(true);
                        message.push_str(" Refresh-token revocation acknowledged. Existing access tokens expire normally.");
                    })
                } else {
                    Err(format!(
                        "No refresh token was stored. The access token expires at {}.",
                        creds.expires_at
                    ))
                }
            }
            RemovedSession::Invalid => Err(
                "Stored credentials were invalid; no refresh token could be revoked.".to_owned(),
            ),
            RemovedSession::Absent => {
                message = "Not logged in (nothing to do).".to_owned();
                Ok(())
            }
        }
    } else {
        Ok(())
    };
    if let Err(error) = &result {
        output["revoke_error"] = json!(error);
        if !use_json {
            eprintln!("Could not revoke the session: {error}");
        }
    }
    show(use_json, output, &message);
    if result.is_ok() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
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
