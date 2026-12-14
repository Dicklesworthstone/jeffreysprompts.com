//! Shared wire and disk format for native and Bun CLI sessions.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UserTier {
    Free,
    Premium,
}

/// Keep tokens out of diagnostic formatting and omit absent refresh tokens:
/// the Bun credential reader accepts a missing optional field, but not null.
#[derive(Serialize, Deserialize)]
pub struct Credentials {
    pub access_token: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<String>,
    pub expires_at: String,
    pub email: String,
    pub tier: UserTier,
    pub user_id: String,
}

impl Credentials {
    pub fn validated_expiry(&self) -> Option<DateTime<Utc>> {
        if self.access_token.trim().is_empty()
            || self.user_id.trim().is_empty()
            || !valid_email(&self.email)
        {
            return None;
        }
        Some(
            DateTime::parse_from_rfc3339(&self.expires_at)
                .ok()?
                .to_utc(),
        )
    }
}

// Match the email accepted by the Bun credential schema. Publishing a token
// that its schema rejects would report a successful but unusable shared login.
pub(crate) fn valid_email(address: &str) -> bool {
    let Some((local, domain)) = address.split_once('@') else {
        return false;
    };
    let Some((labels, suffix)) = domain.rsplit_once('.') else {
        return false;
    };
    !local.ends_with('\'')
        && local.split('.').all(|word| {
            !word.is_empty()
                && word
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"'_+-".contains(&b))
        })
        && labels.split('.').all(|label| {
            label
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric)
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
        && suffix.len() >= 2
        && suffix.bytes().all(|b| b.is_ascii_alphabetic())
}
