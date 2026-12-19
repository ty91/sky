use crate::{
    error::CoreError,
    secret_store::SecretStore,
    types::{ConnectionHealth, DEFAULT_TIMEOUT_MS, DaemonStatus, EndpointConfig},
};
use reqwest::header::{AUTHORIZATION, HeaderValue};
use std::{sync::Arc, time::Duration};
use url::Url;

pub fn normalize_endpoint(raw: &str) -> Result<Url, CoreError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(CoreError::InvalidEndpoint("endpoint URL is empty".into()));
    }
    let mut url =
        Url::parse(trimmed).map_err(|error| CoreError::InvalidEndpoint(error.to_string()))?;
    match url.scheme() {
        "http" | "https" => {}
        scheme => {
            return Err(CoreError::InvalidEndpoint(format!(
                "unsupported URL scheme: {scheme}"
            )));
        }
    }
    if url.host_str().is_none() {
        return Err(CoreError::InvalidEndpoint(
            "endpoint URL must include a host".into(),
        ));
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err(CoreError::InvalidEndpoint(
            "endpoint URL must not contain query or fragment".into(),
        ));
    }
    let normalized_path = url.path().trim_end_matches('/').to_owned();
    url.set_path(&normalized_path);
    Ok(url)
}

pub struct SkyClient {
    http: reqwest::Client,
    base_url: Url,
    auth_token_key: Option<String>,
    secret_store: Option<Arc<dyn SecretStore>>,
}

impl SkyClient {
    pub fn new(
        config: EndpointConfig,
        secret_store: Option<Arc<dyn SecretStore>>,
    ) -> Result<Self, CoreError> {
        let base_url = normalize_endpoint(&config.base_url)?;
        let timeout_ms = if config.timeout_ms == 0 {
            DEFAULT_TIMEOUT_MS
        } else {
            config.timeout_ms
        };
        let http = reqwest::Client::builder()
            .timeout(Duration::from_millis(timeout_ms))
            .build()
            .map_err(|error| CoreError::Transport(error.to_string()))?;
        let auth_token_key = config
            .auth_token_key
            .map(|key| key.trim().to_owned())
            .filter(|key| !key.is_empty());
        Ok(Self {
            http,
            base_url,
            auth_token_key,
            secret_store,
        })
    }

    pub fn endpoint(&self) -> &Url {
        &self.base_url
    }

    fn status_url(&self) -> Result<Url, CoreError> {
        let mut url = self.base_url.clone();
        let base_path = url.path().trim_end_matches('/');
        let path = if base_path.is_empty() {
            "/status".to_owned()
        } else {
            format!("{base_path}/status")
        };
        url.set_path(&path);
        Ok(url)
    }

    fn resolve_bearer_token(&self) -> Result<Option<String>, CoreError> {
        let (Some(store), Some(key)) = (&self.secret_store, &self.auth_token_key) else {
            return Ok(None);
        };
        Ok(store.get(key)?.filter(|token| !token.is_empty()))
    }

    pub async fn fetch_status(&self) -> Result<DaemonStatus, CoreError> {
        let url = self.status_url()?;
        let mut request = self.http.get(url);
        if let Some(token) = self.resolve_bearer_token()? {
            let value = HeaderValue::from_str(&format!("Bearer {token}"))
                .map_err(|error| CoreError::Transport(error.to_string()))?;
            request = request.header(AUTHORIZATION, value);
        }
        let response = request
            .send()
            .await
            .map_err(|error| CoreError::Transport(error.to_string()))?;
        let status = response.status().as_u16();
        let body = response
            .bytes()
            .await
            .map_err(|error| CoreError::Transport(error.to_string()))?;
        if status == 401 || status == 403 {
            return Err(CoreError::Unauthorized);
        }
        if !(200..300).contains(&status) {
            return Err(CoreError::HttpStatus {
                status,
                body: String::from_utf8_lossy(&body).into_owned(),
            });
        }
        serde_json::from_slice(&body).map_err(|error| CoreError::Serialization(error.to_string()))
    }

    pub async fn check_connection(&self) -> Result<ConnectionHealth, CoreError> {
        match self.fetch_status().await {
            Ok(status) => Ok(ConnectionHealth {
                reachable: true,
                endpoint: self.base_url.to_string(),
                status: Some(status),
                error: None,
            }),
            Err(CoreError::Storage(message)) => Err(CoreError::Storage(message)),
            Err(error) => Ok(ConnectionHealth {
                reachable: false,
                endpoint: self.base_url.to_string(),
                status: None,
                error: Some(error.to_string()),
            }),
        }
    }
}
