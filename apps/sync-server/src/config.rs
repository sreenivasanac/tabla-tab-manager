use std::fmt;

/// Everything the server reads from its environment. Built once at start-up; a missing or
/// malformed access-token hash is an error, so the server never runs open.
#[derive(Clone, Debug)]
pub struct Config {
    pub port: u16,
    pub database_url: String,
    /// SHA-256 of the bearer token. The token itself is never on this machine.
    pub token_hash: [u8; 32],
    /// What share links start with, e.g. `https://tabla.pragnyalabs.com` (no trailing slash).
    pub public_base_url: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ConfigError {
    MissingTokenHash,
    MalformedTokenHash,
    BadPort(String),
    BadBaseUrl(String),
}

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingTokenHash => write!(f, "TABLA_AUTH_TOKEN_HASH is not set: refusing to start without an access token"),
            Self::MalformedTokenHash => write!(f, "TABLA_AUTH_TOKEN_HASH must be the 64 hex characters of a SHA-256 digest"),
            Self::BadPort(v) => write!(f, "PORT is not a port number: {v}"),
            Self::BadBaseUrl(v) => write!(f, "PUBLIC_BASE_URL must be an http:// or https:// URL with a host and no query string: {v}"),
        }
    }
}
impl std::error::Error for ConfigError {}

pub const DEFAULT_PORT: u16 = 8070;
pub const DEFAULT_DATABASE_URL: &str = "sqlite://data/tabla.db";
pub const DEFAULT_PUBLIC_BASE_URL: &str = "https://tabla.pragnyalabs.com";

impl Config {
    /// Reads the configuration through `get` (the process environment in production).
    pub fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Result<Self, ConfigError> {
        let raw_hash = get("TABLA_AUTH_TOKEN_HASH").map(|v| v.trim().to_owned()).filter(|v| !v.is_empty()).ok_or(ConfigError::MissingTokenHash)?;
        let token_hash = parse_token_hash(&raw_hash).ok_or(ConfigError::MalformedTokenHash)?;
        let port = match get("PORT") {
            Some(v) => v.trim().parse::<u16>().ok().filter(|p| *p != 0).ok_or(ConfigError::BadPort(v))?,
            None => DEFAULT_PORT,
        };
        let public_base_url = get("PUBLIC_BASE_URL").unwrap_or_else(|| DEFAULT_PUBLIC_BASE_URL.to_owned()).trim().trim_end_matches('/').to_owned();
        let uri = public_base_url.parse::<axum::http::Uri>().map_err(|_| ConfigError::BadBaseUrl(public_base_url.clone()))?;
        if !matches!(uri.scheme_str(), Some("http" | "https")) || !uri.host().is_some_and(|h| !h.is_empty()) || uri.query().is_some() {
            return Err(ConfigError::BadBaseUrl(public_base_url));
        }
        let database_url = get("DATABASE_URL").unwrap_or_else(|| DEFAULT_DATABASE_URL.to_owned());
        Ok(Self { port, database_url, token_hash, public_base_url })
    }

    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_lookup(|key| std::env::var(key).ok())
    }
}

/// Exactly 64 hex characters, either case. Anything else (a shorter digest, a pasted token) is refused.
pub fn parse_token_hash(raw: &str) -> Option<[u8; 32]> {
    if raw.len() != 64 || !raw.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let mut out = [0u8; 32];
    hex::decode_to_slice(raw, &mut out).ok()?;
    Some(out)
}
