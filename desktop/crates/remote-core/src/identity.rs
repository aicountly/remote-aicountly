//! Signing in through the person's own browser: the central AICOUNTLY
//! identity portal's native-app flow (one-time code + PKCE).
//!
//! The portal (`my.aicountly.com`, `AgentConfig::portal_url`) already serves
//! this flow to every AICountly native app (its
//! `AICOUNTLY_AUTH_WORKFLOW.md` §18.8.4), and this is Remote's side of it:
//!
//! ```text
//!   1  verifier, challenge (S256), state     generated here, kept in memory
//!   2  the default browser opens             /login/authentication_jump/remote
//!                                            ?returnUrl=aicountlyremote:///auth/callback
//!                                            &response_type=code&code_challenge=…&state=…
//!   3  the person signs in there             password, Google, Microsoft, MFA, reset:
//!                                            whatever the portal offers, in their browser
//!   4  the browser hands the app             aicountlyremote:///auth/callback?sso_code=…&state=…
//!   5  POST /api/sso/exchange                { sso_code, redirect_uri, code_verifier }
//!                                            → auth_token (once, within 60 s)
//!   6  POST /api/seskey                      Bearer auth_token → ses_key (15 min)
//!   7  POST /v1/remote/devices/enrol         Bearer ses_key, this machine's PUBLIC key
//! ```
//!
//! No client secret exists: the app is a public client, and what binds the
//! one-time code to this process is the PKCE verifier, which never leaves it.
//! Another application that registered the same URL scheme and caught the
//! callback holds a code it cannot redeem.
//!
//! Nothing here logs a code, a verifier, a state, a token or a callback URL.
//! Every secret-bearing type prints a placeholder from `Debug`.

use base64::Engine as _;
use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::AgentConfig;

/// The URL scheme the portal returns to. Registered with the operating system
/// by the installer (Windows) and the application bundle (macOS), and on the
/// portal's `ProductRegistry` entry for `remote` with `native_pkce => required`.
pub const CALLBACK_SCHEME: &str = "aicountlyremote";

/// The callback, byte for byte — the exchange compares it exactly.
pub const CALLBACK_URL: &str = "aicountlyremote:///auth/callback";

/// The portal's key for this product.
pub const PRODUCT_KEY: &str = "remote";

/// What the person asked for on the welcome screen. Remembered so "Try again"
/// starts the same thing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Intent {
    /// Sign in with an existing AICountly account.
    SignIn,
    /// Create an account, then come back signed in.
    Register,
    /// Pick which of the accounts signed in on the browser to use — the
    /// portal's account chooser (`prompt=select_account`). The workspace's
    /// "Switch account" and "Choose an account".
    ChooseAccount,
    /// Sign one more account in on the browser, then use it (`add=1`). The
    /// workspace's "Add account".
    AddAccount,
}

/// One attempt's secrets: the PKCE verifier and the `state` nonce.
///
/// Fresh for every attempt, 32 random bytes each, base64url without padding
/// (43 characters — inside RFC 7636's 43–128, and ≥128 bits of state).
pub struct AttemptSecrets {
    verifier: String,
    state: String,
}

impl std::fmt::Debug for AttemptSecrets {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("AttemptSecrets(<redacted>)")
    }
}

impl AttemptSecrets {
    /// New random secrets.
    #[must_use]
    pub fn generate() -> Self {
        Self {
            verifier: random_token(),
            state: random_token(),
        }
    }

    /// The `code_challenge` for the verifier: `BASE64URL(SHA256(verifier))`.
    #[must_use]
    pub fn challenge(&self) -> String {
        pkce_challenge(&self.verifier)
    }

    /// Whether a callback's `state` is this attempt's, compared in constant
    /// time so the comparison says nothing about how close a guess was.
    #[must_use]
    pub fn state_matches(&self, candidate: &str) -> bool {
        constant_time_eq(self.state.as_bytes(), candidate.as_bytes())
    }

    /// The verifier, for the exchange only.
    #[must_use]
    pub fn verifier(&self) -> &str {
        &self.verifier
    }

    /// The state, for building the authorize URL only.
    #[must_use]
    pub fn state(&self) -> &str {
        &self.state
    }
}

fn random_token() -> String {
    let bytes: [u8; 32] = rand::random();
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// RFC 7636 S256.
#[must_use]
pub fn pkce_challenge(verifier: &str) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Errors from the identity side.
#[derive(Debug, thiserror::Error)]
pub enum IdentityError {
    /// The configured portal is not an https origin this build will talk to.
    #[error("the sign-in address is not a secure (https) address")]
    InsecurePortal,
    /// The network, TLS or a timeout.
    #[error("could not reach the AICountly sign-in service: {0}")]
    Transport(String),
    /// The one-time code was refused: expired, already used, or not this
    /// attempt's. Never retryable with the same code.
    #[error("the sign-in link expired or was already used")]
    InvalidGrant,
    /// The portal is up but could not answer (503).
    #[error("the AICountly sign-in service is temporarily unavailable")]
    Unavailable,
    /// Any other refusal.
    #[error("the AICountly sign-in service refused the request ({0})")]
    Refused(u16),
    /// An answer this build does not understand.
    #[error("the AICountly sign-in service answered in a way this version does not understand")]
    Malformed,
}

/// The portal origin, refusing anything that is not https.
fn portal_origin(config: &AgentConfig) -> Result<reqwest::Url, IdentityError> {
    let url = reqwest::Url::parse(config.portal_url.trim_end_matches('/'))
        .map_err(|_| IdentityError::InsecurePortal)?;
    if url.scheme() != "https" || url.host_str().is_none() {
        return Err(IdentityError::InsecurePortal);
    }
    Ok(url)
}

/// The URL to open in the default browser for this attempt.
///
/// Sign-in goes through `/login/authentication_jump/remote`, which hands an
/// existing browser session straight back and shows the login page otherwise.
/// Registration opens the portal's own registration page with the same
/// parameters, which it keeps through verification and then completes the
/// same hand-off.
///
/// # Errors
/// When the configured portal is not https.
pub fn authorize_url(
    config: &AgentConfig,
    intent: Intent,
    secrets: &AttemptSecrets,
) -> Result<String, IdentityError> {
    let mut url = portal_origin(config)?;
    let challenge = secrets.challenge();

    match intent {
        Intent::SignIn | Intent::ChooseAccount | Intent::AddAccount => {
            url.set_path(&format!("/login/authentication_jump/{PRODUCT_KEY}"));
        }
        Intent::Register => url.set_path("/login/register"),
    }

    {
        let mut query = url.query_pairs_mut();
        query
            .append_pair("returnUrl", CALLBACK_URL)
            .append_pair("response_type", "code")
            .append_pair("code_challenge", &challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("state", secrets.state());
        match intent {
            Intent::Register => {
                query.append_pair("jumpto", PRODUCT_KEY);
            }
            Intent::ChooseAccount => {
                query.append_pair("prompt", "select_account");
            }
            Intent::AddAccount => {
                query.append_pair("add", "1");
            }
            Intent::SignIn => {}
        }
    }

    Ok(url.into())
}

/// What arrived on the callback.
#[derive(PartialEq, Eq)]
pub enum Callback {
    /// A one-time code.
    Code {
        /// The `sso_code`.
        code: String,
        /// The `state` it came with.
        state: String,
    },
    /// The portal reported an error (`sso_error`).
    Error {
        /// `invalid_request`, `temporarily_unavailable`, `access_denied`, …
        error: String,
        /// The `state` it came with, if any.
        state: Option<String>,
    },
}

impl std::fmt::Debug for Callback {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Code { .. } => f.write_str("Callback::Code(<redacted>)"),
            Self::Error { error, .. } => write!(f, "Callback::Error({error})"),
        }
    }
}

/// Parse a URL the operating system handed this application.
///
/// Strict: the scheme must be [`CALLBACK_SCHEME`], the path `/auth/callback`,
/// with no host; anything else is `None` and is ignored. Parameters that occur
/// twice are refused rather than guessed between.
#[must_use]
pub fn parse_callback(raw: &str) -> Option<Callback> {
    let url = reqwest::Url::parse(raw.trim()).ok()?;

    if !url.scheme().eq_ignore_ascii_case(CALLBACK_SCHEME)
        || url.host_str().is_some_and(|host| !host.is_empty())
        || url.path() != "/auth/callback"
    {
        return None;
    }

    let mut code = None;
    let mut state = None;
    let mut error = None;

    for (key, value) in url.query_pairs() {
        let slot = match key.as_ref() {
            "sso_code" => &mut code,
            "state" => &mut state,
            "sso_error" | "error" => &mut error,
            _ => continue,
        };
        if slot.is_some() {
            return None;
        }
        *slot = Some(value.into_owned());
    }

    match (error, code, state) {
        (Some(error), _, state) => Some(Callback::Error { error, state }),
        (None, Some(code), Some(state)) if !code.is_empty() && !state.is_empty() => {
            Some(Callback::Code { code, state })
        }
        _ => None,
    }
}

/// The portal's sign-in credential for one person, held in memory only.
pub struct AuthToken(String);

impl std::fmt::Debug for AuthToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("AuthToken(<redacted>)")
    }
}

impl AuthToken {
    /// Give the token up, to hand to the workspace view.
    #[must_use]
    pub fn into_inner(self) -> String {
        self.0
    }

    /// A token for another crate's tests.
    #[cfg(feature = "test-support")]
    #[must_use]
    pub fn for_test(value: &str) -> Self {
        Self(value.to_owned())
    }

    /// Borrow it, to mint a `ses_key`.
    #[must_use]
    pub fn expose(&self) -> &str {
        &self.0
    }
}

/// Headers that ask the portal for JSON, as the web sign-in client does. A
/// request without them can be answered by a web firewall's HTML challenge
/// page instead of the portal (docs/auth/SIGN_IN_WAF_INTERCEPTION.md).
fn json_headers() -> reqwest::header::HeaderMap {
    use reqwest::header::{HeaderMap, HeaderName, HeaderValue, ACCEPT};

    let mut headers = HeaderMap::new();
    headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
    headers.insert(
        HeaderName::from_static("x-requested-with"),
        HeaderValue::from_static("XMLHttpRequest"),
    );
    headers
}

/// Talks to the identity portal. No credential is ever kept on it.
pub struct IdentityClient {
    origin: reqwest::Url,
    http: reqwest::Client,
}

impl IdentityClient {
    /// A client for the configured portal.
    ///
    /// # Errors
    /// When the portal is not https, or the HTTP client cannot be built.
    pub fn new(config: &AgentConfig) -> Result<Self, IdentityError> {
        let origin = portal_origin(config)?;
        let http = reqwest::Client::builder()
            .default_headers(json_headers())
            .timeout(std::time::Duration::from_secs(30))
            .user_agent(format!(
                "AicountlyRemote/{} ({})",
                crate::AGENT_VERSION,
                std::env::consts::OS
            ))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|error| IdentityError::Transport(error.to_string()))?;
        Ok(Self { origin, http })
    }

    fn endpoint(&self, path: &str) -> reqwest::Url {
        let mut url = self.origin.clone();
        url.set_path(path);
        url.set_query(None);
        url
    }

    /// Swap the one-time code for the person's `auth_token`.
    ///
    /// No `Origin` header is sent: a custom-scheme callback has no web origin
    /// (the portal's §18.8.4).
    ///
    /// # Errors
    /// [`IdentityError::InvalidGrant`] for a used, expired or foreign code —
    /// the code is spent either way; start again.
    pub async fn exchange(&self, code: &str, verifier: &str) -> Result<AuthToken, IdentityError> {
        #[derive(Deserialize)]
        struct Body {
            status: Option<i64>,
            #[serde(alias = "aic_auth_token")]
            auth_token: Option<String>,
        }

        let response = self
            .http
            .post(self.endpoint("/api/sso/exchange"))
            .json(&serde_json::json!({
                "sso_code": code,
                "redirect_uri": CALLBACK_URL,
                "code_verifier": verifier,
                "product": PRODUCT_KEY,
            }))
            .send()
            .await
            .map_err(|error| IdentityError::Transport(error.to_string()))?;

        let status = response.status().as_u16();
        match status {
            200 => {}
            400 | 401 => return Err(IdentityError::InvalidGrant),
            503 => return Err(IdentityError::Unavailable),
            other => return Err(IdentityError::Refused(other)),
        }

        let body: Body = response
            .json()
            .await
            .map_err(|_| IdentityError::Malformed)?;
        match (body.status, body.auth_token) {
            (Some(1) | None, Some(token)) if !token.is_empty() => Ok(AuthToken(token)),
            _ => Err(IdentityError::Malformed),
        }
    }

    /// Mint a 15-minute `ses_key` from the `auth_token`.
    ///
    /// # Errors
    /// When the portal refuses the token or cannot be reached.
    pub async fn ses_key(&self, token: &AuthToken) -> Result<SesKey, IdentityError> {
        #[derive(Deserialize)]
        struct Body {
            ses_key: Option<String>,
        }

        let response = self
            .http
            .post(self.endpoint("/api/seskey"))
            .bearer_auth(token.expose())
            .send()
            .await
            .map_err(|error| IdentityError::Transport(error.to_string()))?;

        match response.status().as_u16() {
            200 => {}
            401 | 403 => return Err(IdentityError::InvalidGrant),
            503 => return Err(IdentityError::Unavailable),
            other => return Err(IdentityError::Refused(other)),
        }

        let body: Body = response
            .json()
            .await
            .map_err(|_| IdentityError::Malformed)?;
        body.ses_key
            .filter(|key| !key.is_empty())
            .map(SesKey)
            .ok_or(IdentityError::Malformed)
    }
}

/// A short-lived portal session key, used once to enrol this machine.
pub struct SesKey(String);

impl std::fmt::Debug for SesKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SesKey(<redacted>)")
    }
}

impl SesKey {
    /// A key for another crate's tests.
    #[cfg(feature = "test-support")]
    #[must_use]
    pub fn for_test(value: &str) -> Self {
        Self(value.to_owned())
    }

    /// The key, for the enrolment call's `Authorization` header.
    #[must_use]
    pub fn expose(&self) -> &str {
        &self.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(portal: &str) -> AgentConfig {
        AgentConfig {
            portal_url: portal.into(),
            ..AgentConfig::default()
        }
    }

    #[test]
    fn the_challenge_is_base64url_sha256_without_padding() {
        // Expected value computed independently:
        // base64.urlsafe_b64encode(hashlib.sha256(v).digest()).rstrip(b"=")
        assert_eq!(
            pkce_challenge("dBjftJeZ4CVP-mJ92ZQSKA8uB8QcIHH8qOIOCbqAxcpS"),
            "iYEJPs2iYw8TUcSPiDi45p7ceMXojdJjw2A6WHwX4X8"
        );
        assert!(!pkce_challenge("x").contains('='));
    }

    #[test]
    fn every_attempt_has_fresh_secrets_of_the_right_length() {
        let a = AttemptSecrets::generate();
        let b = AttemptSecrets::generate();
        assert_eq!(a.verifier().len(), 43);
        assert_eq!(a.state().len(), 43);
        assert_ne!(a.verifier(), b.verifier());
        assert_ne!(a.state(), b.state());
        assert!(a
            .verifier()
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_'));
        assert!(!format!("{a:?}").contains(a.verifier()));
    }

    #[test]
    fn state_is_compared_exactly() {
        let a = AttemptSecrets::generate();
        let state = a.state().to_owned();
        assert!(a.state_matches(&state));
        assert!(!a.state_matches(&state[..42]));
        assert!(!a.state_matches(""));
        assert!(!a.state_matches(&format!("{state}x")));
    }

    #[test]
    fn the_sign_in_url_carries_the_challenge_and_state() {
        let secrets = AttemptSecrets::generate();
        let url = authorize_url(
            &config("https://my.aicountly.com"),
            Intent::SignIn,
            &secrets,
        )
        .unwrap();
        let parsed = reqwest::Url::parse(&url).unwrap();
        assert_eq!(parsed.host_str(), Some("my.aicountly.com"));
        assert_eq!(parsed.path(), "/login/authentication_jump/remote");
        let pairs: std::collections::HashMap<_, _> = parsed.query_pairs().into_owned().collect();
        assert_eq!(pairs["returnUrl"], CALLBACK_URL);
        assert_eq!(pairs["response_type"], "code");
        assert_eq!(pairs["code_challenge_method"], "S256");
        assert_eq!(pairs["code_challenge"], secrets.challenge());
        assert_eq!(pairs["state"], secrets.state());
        assert!(
            !url.contains(secrets.verifier()),
            "the verifier never leaves the app"
        );
    }

    #[test]
    fn registration_opens_the_register_page_with_the_same_hand_off() {
        let secrets = AttemptSecrets::generate();
        let url = authorize_url(
            &config("https://my.aicountly.com/"),
            Intent::Register,
            &secrets,
        )
        .unwrap();
        let parsed = reqwest::Url::parse(&url).unwrap();
        assert_eq!(parsed.path(), "/login/register");
        let pairs: std::collections::HashMap<_, _> = parsed.query_pairs().into_owned().collect();
        assert_eq!(pairs["jumpto"], "remote");
        assert_eq!(pairs["returnUrl"], CALLBACK_URL);
        assert_eq!(pairs["code_challenge"], secrets.challenge());
    }

    #[test]
    fn an_insecure_portal_is_refused() {
        let secrets = AttemptSecrets::generate();
        for portal in ["http://my.aicountly.com", "file:///c:/x", "not a url", ""] {
            assert!(
                authorize_url(&config(portal), Intent::SignIn, &secrets).is_err(),
                "{portal}"
            );
        }
    }

    #[test]
    fn a_good_callback_parses() {
        assert_eq!(
            parse_callback("aicountlyremote:///auth/callback?sso_code=abc123&state=xyz"),
            Some(Callback::Code {
                code: "abc123".into(),
                state: "xyz".into()
            })
        );
        // Windows may hand the scheme in another case.
        assert!(parse_callback("AicountlyRemote:///auth/callback?sso_code=a&state=b").is_some());
    }

    #[test]
    fn an_error_callback_parses_with_its_state() {
        assert_eq!(
            parse_callback("aicountlyremote:///auth/callback?sso_error=access_denied&state=s1"),
            Some(Callback::Error {
                error: "access_denied".into(),
                state: Some("s1".into())
            })
        );
    }

    #[test]
    fn anything_else_is_ignored() {
        for raw in [
            "https://my.aicountly.com/auth/callback?sso_code=a&state=b",
            "aicountlyremotex:///auth/callback?sso_code=a&state=b",
            "aicountlyremote://evil.example/auth/callback?sso_code=a&state=b",
            "aicountlyremote:///auth/other?sso_code=a&state=b",
            "aicountlyremote:///auth/callback?sso_code=a",
            "aicountlyremote:///auth/callback?state=b",
            "aicountlyremote:///auth/callback?sso_code=&state=b",
            "aicountlyremote:///auth/callback?sso_code=a&sso_code=c&state=b",
            "aicountlyremote:///auth/callback?sso_code=a&state=b&state=c",
            "--background",
            "",
        ] {
            assert_eq!(parse_callback(raw), None, "{raw}");
        }
    }

    #[test]
    fn account_choices_carry_their_prompt_and_the_same_hand_off() {
        let secrets = AttemptSecrets::generate();
        let choose =
            authorize_url(&AgentConfig::default(), Intent::ChooseAccount, &secrets).unwrap();
        let add = authorize_url(&AgentConfig::default(), Intent::AddAccount, &secrets).unwrap();

        for url in [&choose, &add] {
            assert!(url.contains("/login/authentication_jump/remote?"), "{url}");
            assert!(url.contains("code_challenge_method=S256"), "{url}");
            assert!(url.contains(&format!("state={}", secrets.state())), "{url}");
        }
        assert!(choose.contains("prompt=select_account"));
        assert!(add.contains("add=1"));
    }

    #[test]
    fn portal_requests_ask_for_json() {
        let headers = json_headers();
        assert_eq!(headers["accept"], "application/json");
        assert_eq!(headers["x-requested-with"], "XMLHttpRequest");
    }

    #[test]
    fn secrets_never_print() {
        let callback =
            parse_callback("aicountlyremote:///auth/callback?sso_code=SECRET&state=STATE").unwrap();
        let printed = format!("{callback:?}");
        assert!(!printed.contains("SECRET") && !printed.contains("STATE"));
        assert!(!format!("{:?}", AuthToken("tok".into())).contains("tok"));
        assert!(!format!("{:?}", SesKey("ses".into())).contains("ses"));
    }
}
