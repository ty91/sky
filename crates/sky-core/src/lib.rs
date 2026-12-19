pub mod client;
pub mod error;
pub mod secret_store;
pub mod types;

pub use client::{SkyClient, normalize_endpoint};
pub use error::CoreError;
pub use secret_store::{MemorySecretStore, SecretStore};
pub use types::{
    AdminGatewayError, AdminGatewayStatus, AgentStatus, ConnectionHealth, DEFAULT_TIMEOUT_MS,
    DaemonStatus, EndpointConfig, ProcessStatus, RecentError, RuntimeStatus, SlackStatus,
    SupervisionStatus,
};

pub fn core_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use tokio::{
        io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
        net::TcpListener,
    };

    const DAEMON_STATUS_FIXTURE: &str =
        include_str!("../../../protocol/fixtures/daemon-status.json");

    async fn spawn_http_mock(
        status_line: &'static str,
        body: String,
    ) -> (String, tokio::task::JoinHandle<(String, Vec<String>)>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut reader = BufReader::new(&mut stream);
            let mut request_line = String::new();
            reader.read_line(&mut request_line).await.unwrap();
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
                "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(response.as_bytes()).await.unwrap();
            stream.shutdown().await.unwrap();
            (request_line.trim_end().to_owned(), headers)
        });
        (format!("http://{addr}"), handle)
    }

    #[test]
    fn daemon_status_contract_fixture_roundtrips() {
        let expected: serde_json::Value = serde_json::from_str(DAEMON_STATUS_FIXTURE).unwrap();
        let parsed: DaemonStatus = serde_json::from_str(DAEMON_STATUS_FIXTURE).unwrap();
        assert_eq!(parsed.instance_id, "4f3b2a10-9c8d-4e7f-b6a5-1234567890ab");
        assert_eq!(parsed.process.pid, 4242);
        assert_eq!(parsed.process.state, "running");
        assert_eq!(parsed.runtime.state, "ready");
        assert_eq!(parsed.runtime.kind.as_deref(), Some("standalone"));
        assert_eq!(parsed.active_work_count, 2);
        assert_eq!(parsed.recent_errors.len(), 1);
        let serialized = serde_json::to_value(&parsed).unwrap();
        assert_eq!(serialized, expected);
    }

    #[test]
    fn rejects_invalid_endpoints() {
        assert!(matches!(
            normalize_endpoint(""),
            Err(CoreError::InvalidEndpoint(_))
        ));
        assert!(matches!(
            normalize_endpoint("ftp://example.com"),
            Err(CoreError::InvalidEndpoint(_))
        ));
        assert!(matches!(
            normalize_endpoint("not a url"),
            Err(CoreError::InvalidEndpoint(_))
        ));
        assert!(matches!(
            normalize_endpoint("https://example.com?foo=bar"),
            Err(CoreError::InvalidEndpoint(_))
        ));
        assert_eq!(
            normalize_endpoint("https://sky.example.com/api/")
                .unwrap()
                .as_str(),
            "https://sky.example.com/api"
        );
    }

    #[test]
    fn memory_secret_store_crud() {
        let store = MemorySecretStore::new();
        assert_eq!(store.get("token").unwrap(), None);
        store.set("token", "abc").unwrap();
        assert_eq!(store.get("token").unwrap(), Some("abc".into()));
        store.delete("token").unwrap();
        assert_eq!(store.get("token").unwrap(), None);
    }

    #[tokio::test]
    async fn fetch_status_injects_bearer_token_and_parses_fixture() {
        let (base_url, server) = spawn_http_mock("200 OK", DAEMON_STATUS_FIXTURE.to_owned()).await;
        let store = Arc::new(MemorySecretStore::new());
        store.set("sky-token", "test-secret-token").unwrap();
        let config = EndpointConfig {
            base_url: format!("{base_url}/"),
            auth_token_key: Some("sky-token".into()),
            timeout_ms: 5_000,
        };
        let client = SkyClient::new(config, Some(store)).unwrap();
        let status = client.fetch_status().await.unwrap();
        assert_eq!(status.instance_id, "4f3b2a10-9c8d-4e7f-b6a5-1234567890ab");
        assert_eq!(status.active_work_count, 2);
        let (request_line, headers) = server.await.unwrap();
        assert_eq!(request_line, "GET /status HTTP/1.1");
        assert!(
            headers.iter().any(
                |header| header.eq_ignore_ascii_case("authorization: Bearer test-secret-token")
            )
        );
    }

    #[tokio::test]
    async fn fetch_status_maps_unauthorized_and_http_errors() {
        let (unauth_url, unauth_server) =
            spawn_http_mock("401 Unauthorized", r#"{"error":"unauthorized"}"#.into()).await;
        let client = SkyClient::new(EndpointConfig::new(unauth_url), None).unwrap();
        assert!(matches!(
            client.fetch_status().await,
            Err(CoreError::Unauthorized)
        ));
        unauth_server.await.unwrap();

        let (error_url, error_server) = spawn_http_mock(
            "503 Service Unavailable",
            r#"{"error":{"code":"daemon_draining"}}"#.into(),
        )
        .await;
        let client = SkyClient::new(EndpointConfig::new(error_url), None).unwrap();
        match client.fetch_status().await {
            Err(CoreError::HttpStatus { status, body }) => {
                assert_eq!(status, 503);
                assert!(body.contains("daemon_draining"));
            }
            other => panic!("unexpected result: {other:?}"),
        }
        error_server.await.unwrap();
    }

    #[tokio::test]
    async fn check_connection_reports_health_and_unreachable_state() {
        let (ok_url, ok_server) = spawn_http_mock("200 OK", DAEMON_STATUS_FIXTURE.to_owned()).await;
        let client = SkyClient::new(EndpointConfig::new(ok_url), None).unwrap();
        let health = client.check_connection().await.unwrap();
        assert!(health.reachable);
        assert!(health.status.is_some());
        assert!(health.error.is_none());
        ok_server.await.unwrap();

        let (err_url, err_server) =
            spawn_http_mock("500 Internal Server Error", "boom".into()).await;
        let client = SkyClient::new(EndpointConfig::new(err_url), None).unwrap();
        let health = client.check_connection().await.unwrap();
        assert!(!health.reachable);
        assert!(health.status.is_none());
        assert!(health.error.as_deref().unwrap_or_default().contains("500"));
        err_server.await.unwrap();
    }
}
