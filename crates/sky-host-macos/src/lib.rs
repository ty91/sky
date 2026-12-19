#[cfg(target_os = "macos")]
pub mod control;
#[cfg(target_os = "macos")]
pub mod service;

use serde::Deserialize;
use std::path::Path;
use thiserror::Error;

uniffi::setup_scaffolding!();

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum HostAction {
    Status,
    Register,
    Start,
    Stop,
    Restart,
    Unregister,
    OpenSettings,
    Recover,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum HostRegistration {
    NotRegistered,
    Enabled,
    RequiresApproval,
    NotFound,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum HostState {
    NotRegistered,
    ApprovalRequired,
    Running,
    Starting,
    Stopping,
    Stopped,
    StartupFailed,
    ConnectionFailed,
    Conflict,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct HostProcessStatus {
    pub pid: u32,
    pub state: String,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct HostRuntimeStatus {
    pub state: String,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct HostDaemonStatus {
    pub instance_id: String,
    pub process: HostProcessStatus,
    pub runtime: HostRuntimeStatus,
    pub active_work_count: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct HostSnapshot {
    pub registration: HostRegistration,
    pub host_state: HostState,
    pub daemon: Option<HostDaemonStatus>,
    pub detail: Option<String>,
    pub sky_home: String,
    pub can_manage: bool,
    pub can_recover: bool,
    pub recovery_detail: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct HostBuildInfo {
    pub app_version: String,
    pub host_version: String,
    pub target: String,
    pub revision: String,
    pub mode: String,
}

#[derive(Debug, Error, uniffi::Error)]
pub enum HostServiceError {
    #[error("{code}: {message}")]
    Service { code: String, message: String },
    #[error("build info error: {message}")]
    BuildInfo { message: String },
    #[error("unsupported platform")]
    UnsupportedPlatform,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostBuildFile {
    version: String,
    target: String,
    revision: String,
}

#[cfg(target_os = "macos")]
impl From<HostAction> for service::Action {
    fn from(action: HostAction) -> Self {
        match action {
            HostAction::Status => Self::Status,
            HostAction::Register => Self::Register,
            HostAction::Start => Self::Start,
            HostAction::Stop => Self::Stop,
            HostAction::Restart => Self::Restart,
            HostAction::Unregister => Self::Unregister,
            HostAction::OpenSettings => Self::OpenSettings,
            HostAction::Recover => Self::Recover,
        }
    }
}

#[cfg(target_os = "macos")]
impl From<service::Registration> for HostRegistration {
    fn from(registration: service::Registration) -> Self {
        match registration {
            service::Registration::NotRegistered => Self::NotRegistered,
            service::Registration::Enabled => Self::Enabled,
            service::Registration::RequiresApproval => Self::RequiresApproval,
            service::Registration::NotFound => Self::NotFound,
        }
    }
}

#[cfg(target_os = "macos")]
impl From<service::HostState> for HostState {
    fn from(state: service::HostState) -> Self {
        match state {
            service::HostState::NotRegistered => Self::NotRegistered,
            service::HostState::ApprovalRequired => Self::ApprovalRequired,
            service::HostState::Running => Self::Running,
            service::HostState::Starting => Self::Starting,
            service::HostState::Stopping => Self::Stopping,
            service::HostState::Stopped => Self::Stopped,
            service::HostState::StartupFailed => Self::StartupFailed,
            service::HostState::ConnectionFailed => Self::ConnectionFailed,
            service::HostState::Conflict => Self::Conflict,
        }
    }
}

#[cfg(target_os = "macos")]
impl From<control::DaemonStatus> for HostDaemonStatus {
    fn from(daemon: control::DaemonStatus) -> Self {
        Self {
            instance_id: daemon.instance_id,
            process: HostProcessStatus {
                pid: daemon.process.pid,
                state: daemon.process.state,
            },
            runtime: HostRuntimeStatus {
                state: daemon.runtime.state,
            },
            active_work_count: daemon.active_work_count,
        }
    }
}

#[cfg(target_os = "macos")]
impl From<service::Snapshot> for HostSnapshot {
    fn from(snapshot: service::Snapshot) -> Self {
        Self {
            registration: snapshot.registration.into(),
            host_state: snapshot.host_state.into(),
            daemon: snapshot.daemon.map(Into::into),
            detail: snapshot.detail,
            sky_home: snapshot.sky_home.to_string_lossy().into_owned(),
            can_manage: snapshot.can_manage,
            can_recover: snapshot.can_recover,
            recovery_detail: snapshot.recovery_detail,
        }
    }
}

#[cfg(target_os = "macos")]
impl From<service::ServiceError> for HostServiceError {
    fn from(error: service::ServiceError) -> Self {
        Self::Service {
            code: error.code.to_owned(),
            message: error.message,
        }
    }
}

#[uniffi::export]
pub fn host_service(action: HostAction) -> Result<HostSnapshot, HostServiceError> {
    #[cfg(target_os = "macos")]
    {
        service::run_host_service_action(action.into())
            .map(Into::into)
            .map_err(Into::into)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = action;
        Err(HostServiceError::UnsupportedPlatform)
    }
}

#[uniffi::export]
pub fn read_build_info(
    resource_path: String,
    app_version: String,
    is_dev: bool,
) -> Result<HostBuildInfo, HostServiceError> {
    let base = Path::new(&resource_path);
    let path = if base.is_file() {
        base.to_path_buf()
    } else {
        base.join("build-info.json")
    };
    let contents = std::fs::read(&path).map_err(|error| HostServiceError::BuildInfo {
        message: error.to_string(),
    })?;
    let host: HostBuildFile =
        serde_json::from_slice(&contents).map_err(|error| HostServiceError::BuildInfo {
            message: error.to_string(),
        })?;
    Ok(HostBuildInfo {
        app_version,
        host_version: host.version,
        target: host.target,
        revision: host.revision,
        mode: if is_dev { "development" } else { "bundle" }.to_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_build_info_from_directory_and_direct_file() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("build-info.json");
        std::fs::write(
            &file,
            r#"{"version":"0.2.0","target":"aarch64-apple-darwin","revision":"abc1234"}"#,
        )
        .unwrap();

        let from_dir = read_build_info(
            dir.path().to_string_lossy().into_owned(),
            "0.1.0".into(),
            false,
        )
        .unwrap();
        assert_eq!(
            from_dir,
            HostBuildInfo {
                app_version: "0.1.0".into(),
                host_version: "0.2.0".into(),
                target: "aarch64-apple-darwin".into(),
                revision: "abc1234".into(),
                mode: "bundle".into(),
            }
        );

        let from_file =
            read_build_info(file.to_string_lossy().into_owned(), "0.1.0".into(), true).unwrap();
        assert_eq!(from_file.mode, "development");
    }

    #[test]
    fn reports_missing_build_info_as_error() {
        let dir = tempfile::tempdir().unwrap();
        let error = read_build_info(
            dir.path().to_string_lossy().into_owned(),
            "0.1.0".into(),
            false,
        )
        .unwrap_err();
        assert!(matches!(error, HostServiceError::BuildInfo { .. }));
    }
}
