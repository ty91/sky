use sky_core::{
    ConnectionHealth, CoreError, DaemonStatus, EndpointConfig, ProcessStatus, RuntimeStatus,
    SecretStore, SkyClient,
};
use std::sync::Arc;
use thiserror::Error;

uniffi::setup_scaffolding!();

#[derive(Debug, Error, uniffi::Error)]
pub enum FfiError {
    #[error("invalid endpoint: {message}")]
    InvalidEndpoint { message: String },
    #[error("transport error: {message}")]
    Transport { message: String },
    #[error("unexpected HTTP status {status}: {body}")]
    HttpStatus { status: u16, body: String },
    #[error("serialization error: {message}")]
    Serialization { message: String },
    #[error("unauthorized")]
    Unauthorized,
    #[error("storage error: {message}")]
    Storage { message: String },
}

impl From<CoreError> for FfiError {
    fn from(error: CoreError) -> Self {
        match error {
            CoreError::InvalidEndpoint(message) => Self::InvalidEndpoint { message },
            CoreError::Transport(message) => Self::Transport { message },
            CoreError::HttpStatus { status, body } => Self::HttpStatus { status, body },
            CoreError::Serialization(message) => Self::Serialization { message },
            CoreError::Unauthorized => Self::Unauthorized,
            CoreError::Storage(message) => Self::Storage { message },
        }
    }
}

impl From<uniffi::UnexpectedUniFFICallbackError> for FfiError {
    fn from(error: uniffi::UnexpectedUniFFICallbackError) -> Self {
        Self::Storage {
            message: error.reason,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct FfiEndpointConfig {
    pub base_url: String,
    pub auth_token_key: Option<String>,
    pub timeout_ms: u64,
}

impl From<FfiEndpointConfig> for EndpointConfig {
    fn from(config: FfiEndpointConfig) -> Self {
        Self {
            base_url: config.base_url,
            auth_token_key: config.auth_token_key,
            timeout_ms: config.timeout_ms,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct FfiProcessStatus {
    pub pid: u32,
    pub state: String,
    pub started_at: Option<String>,
    pub uptime_ms: Option<u64>,
}

impl From<ProcessStatus> for FfiProcessStatus {
    fn from(status: ProcessStatus) -> Self {
        Self {
            pid: status.pid,
            state: status.state,
            started_at: status.started_at,
            uptime_ms: status.uptime_ms,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct FfiRuntimeStatus {
    pub kind: Option<String>,
    pub state: String,
}

impl From<RuntimeStatus> for FfiRuntimeStatus {
    fn from(status: RuntimeStatus) -> Self {
        Self {
            kind: status.kind,
            state: status.state,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct FfiDaemonStatus {
    pub instance_id: String,
    pub process: FfiProcessStatus,
    pub runtime: FfiRuntimeStatus,
    pub product_version: Option<String>,
    pub active_work_count: u64,
}

impl From<DaemonStatus> for FfiDaemonStatus {
    fn from(status: DaemonStatus) -> Self {
        Self {
            instance_id: status.instance_id,
            process: status.process.into(),
            runtime: status.runtime.into(),
            product_version: status.product_version,
            active_work_count: status.active_work_count,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct FfiConnectionHealth {
    pub reachable: bool,
    pub endpoint: String,
    pub status: Option<FfiDaemonStatus>,
    pub error: Option<String>,
}

impl From<ConnectionHealth> for FfiConnectionHealth {
    fn from(health: ConnectionHealth) -> Self {
        Self {
            reachable: health.reachable,
            endpoint: health.endpoint,
            status: health.status.map(Into::into),
            error: health.error,
        }
    }
}

#[uniffi::export(callback_interface)]
pub trait FfiSecretStore: Send + Sync {
    fn get(&self, key: String) -> Result<Option<String>, FfiError>;
    fn set(&self, key: String, value: String) -> Result<(), FfiError>;
    fn delete(&self, key: String) -> Result<(), FfiError>;
}

struct SecretStoreBridge {
    inner: Box<dyn FfiSecretStore>,
}

impl SecretStore for SecretStoreBridge {
    fn get(&self, key: &str) -> Result<Option<String>, CoreError> {
        self.inner
            .get(key.to_owned())
            .map_err(|error| CoreError::Storage(error.to_string()))
    }

    fn set(&self, key: &str, value: &str) -> Result<(), CoreError> {
        self.inner
            .set(key.to_owned(), value.to_owned())
            .map_err(|error| CoreError::Storage(error.to_string()))
    }

    fn delete(&self, key: &str) -> Result<(), CoreError> {
        self.inner
            .delete(key.to_owned())
            .map_err(|error| CoreError::Storage(error.to_string()))
    }
}

#[derive(uniffi::Object)]
pub struct SkyCoreClient {
    inner: SkyClient,
}

#[uniffi::export(async_runtime = "tokio")]
impl SkyCoreClient {
    #[uniffi::constructor]
    pub fn new(
        config: FfiEndpointConfig,
        secret_store: Option<Box<dyn FfiSecretStore>>,
    ) -> Result<Arc<Self>, FfiError> {
        let store: Option<Arc<dyn SecretStore>> =
            secret_store.map(|inner| Arc::new(SecretStoreBridge { inner }) as Arc<dyn SecretStore>);
        let inner = SkyClient::new(config.into(), store)?;
        Ok(Arc::new(Self { inner }))
    }

    pub fn endpoint(&self) -> String {
        self.inner.endpoint().to_string()
    }

    pub async fn fetch_status(&self) -> Result<FfiDaemonStatus, FfiError> {
        self.inner
            .fetch_status()
            .await
            .map(Into::into)
            .map_err(Into::into)
    }

    pub async fn check_connection(&self) -> Result<FfiConnectionHealth, FfiError> {
        self.inner
            .check_connection()
            .await
            .map(Into::into)
            .map_err(Into::into)
    }
}

#[uniffi::export]
pub fn core_version() -> String {
    sky_core::core_version().to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{collections::HashMap, sync::RwLock};
    use tokio::{
        io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
        net::TcpListener,
    };

    const DAEMON_STATUS_FIXTURE: &str =
        include_str!("../../../protocol/fixtures/daemon-status.json");

    #[derive(Default)]
    struct TestSecretStore {
        entries: RwLock<HashMap<String, String>>,
    }

    impl FfiSecretStore for TestSecretStore {
        fn get(&self, key: String) -> Result<Option<String>, FfiError> {
            Ok(self.entries.read().unwrap().get(&key).cloned())
        }

        fn set(&self, key: String, value: String) -> Result<(), FfiError> {
            self.entries.write().unwrap().insert(key, value);
            Ok(())
        }

        fn delete(&self, key: String) -> Result<(), FfiError> {
            self.entries.write().unwrap().remove(&key);
            Ok(())
        }
    }

    #[test]
    fn converts_core_types_and_exposes_version() {
        assert!(!core_version().is_empty());
        let core_status = DaemonStatus {
            instance_id: "inst-1".into(),
            supervision: None,
            process: ProcessStatus {
                pid: 100,
                state: "running".into(),
                started_at: Some("2026-04-01T00:00:00.000Z".into()),
                uptime_ms: Some(42),
            },
            runtime: RuntimeStatus {
                kind: Some("standalone".into()),
                state: "ready".into(),
            },
            product_version: Some("0.1.0".into()),
            slack: None,
            agent: None,
            admin: None,
            active_work_count: 5,
            recent_errors: Vec::new(),
        };
        let ffi_status: FfiDaemonStatus = core_status.into();
        assert_eq!(ffi_status.instance_id, "inst-1");
        assert_eq!(ffi_status.process.pid, 100);
        assert_eq!(ffi_status.runtime.state, "ready");
        assert_eq!(ffi_status.active_work_count, 5);
    }

    #[tokio::test]
    async fn sky_core_client_fetches_status_with_callback_secret_store() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut reader = BufReader::new(&mut stream);
            let mut headers = Vec::new();
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).await.unwrap();
                if line == "\r\n" || line.is_empty() {
                    break;
                }
                headers.push(line.trim_end().to_owned());
            }
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                DAEMON_STATUS_FIXTURE.len(),
                DAEMON_STATUS_FIXTURE
            );
            stream.write_all(response.as_bytes()).await.unwrap();
            stream.shutdown().await.unwrap();
            headers
        });

        let store = TestSecretStore::default();
        store.set("api-key".into(), "ffi-token".into()).unwrap();
        let client = SkyCoreClient::new(
            FfiEndpointConfig {
                base_url: format!("http://{addr}"),
                auth_token_key: Some("api-key".into()),
                timeout_ms: 5_000,
            },
            Some(Box::new(store)),
        )
        .unwrap();

        let status = client.fetch_status().await.unwrap();
        assert_eq!(status.instance_id, "4f3b2a10-9c8d-4e7f-b6a5-1234567890ab");
        assert_eq!(status.active_work_count, 2);

        let headers = server.await.unwrap();
        assert!(
            headers
                .iter()
                .any(|header| header.eq_ignore_ascii_case("authorization: Bearer ffi-token"))
        );
    }
}
