# sky

Pi coding agent 또는 Claude Agent SDK 기반 에이전트를 개인 Mac에서 실행하고 네이티브 Apple 앱(macOS·iOS)으로 대화하는 **독립 실행형 개인 AI 호스트 + 앱**입니다.

- Mac mini의 `Sky.app`(로컬 호스트 모드) 또는 standalone `skyd` 데몬이 에이전트 런타임과 대화 저장소를 운영합니다.
- MacBook Air의 `Sky.app`(원격 모드)과 iPhone의 iOS `Sky` 앱이 Tailscale로 호스트에 연결해 실시간 스트리밍 대화를 이어갑니다.
- 단일 메인 대화 스레드와 즉석 질문·분기를 위한 사이드챗 모델을 제공하며, 메인 스레드는 유휴 시간 기반 자동 세그먼트 롤오버와 3계층 프롬프트로 컨텍스트와 KV 캐시를 유지합니다.
- Workspace의 prompt와 L1-L4 메모리 계층(`sky.db` FTS5, `_working.md`, 일간 dream, 주간·월간 reflection), 격리된 백그라운드 워커, 프로액티브 리마인더를 데몬에서 자동 실행합니다.
- 앱 내 운영 시트와 CLI로 설정, 페어링된 기기, 진단, 실시간 로그를 관리합니다.

## 구성과 아키텍처

- **Mac mini (호스트)**: `Sky.app`을 로컬 호스트 모드로 실행하면 내장 `skyd` 데몬을 `SMAppService`로 등록·관리합니다. CLI 전용 설치에서는 `sky service install`로 사용자 `LaunchAgent`를 실행할 수 있습니다.
- **MacBook Air (원격 macOS 클라이언트)**: `Sky.app`을 원격 호스트 모드로 전환해 Tailscale 주소(`http://<tailscale-ip>:4815` 또는 `tailscale serve` HTTPS)와 페어링 코드로 연결합니다.
- **iPhone (원격 iOS 클라이언트)**: iOS `Sky` 앱에서 QR 코드를 스캔하거나 페어링 코드를 입력해 호스트에 연결합니다.

## 준비물

- Apple Silicon macOS (호스트 및 macOS 앱)
- 선택한 에이전트 backend의 모델 인증
- 원격 기기 접속 시 호스트와 클라이언트가 같은 Tailscale tailnet에 연결되어 있어야 합니다.

설치에는 Node.js, Bun, GitHub CLI가 필요하지 않습니다.

## 설치와 초기 설정

### 1. 호스트 설치

`Sky.app` 배포 ZIP을 받아 `/Applications`로 옮겨 실행하거나, CLI로 standalone 바이너리를 설치합니다.

```bash
curl -fsSL https://raw.githubusercontent.com/ty91/sky/main/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
sky --version
sky service install
```

CLI 실행 파일은 `~/.local/bin`, 설정과 데이터는 기본적으로 `~/.sky`에 보관합니다. 이후 터미널에서도 명령을 사용하려면 `~/.local/bin`을 셸의 `PATH`에 추가하세요.

### 2. 에이전트 설정

다음 명령에서 backend, model, workspace와 인증 정보를 설정합니다.

```bash
sky init
sky status
```

`sky init`은 설정을 저장하고 데몬을 재시작합니다. 인증 방식과 사용자 지정 workspace는 [설정 가이드](docs/configuration.md)를 참고하세요.

### 3. 원격 기기 페어링

호스트 Mac에서 일회용 페어링 코드를 발급해 MacBook Air 또는 iPhone을 연결합니다.

- **Mac mini `Sky.app`**: 상단 호스트 시트에서 **페어링 코드 생성**을 누르면 QR 코드, 1회용 코드, Tailscale 접속 주소가 표시됩니다.
- **CLI**: 호스트에서 다음 명령을 실행합니다.

```bash
sky pair --label "iPhone"
```

원격 기기에서 `http://<tailscale-ip>:4815` 또는 `tailscale serve` HTTPS 주소와 발급된 코드를 입력(또는 QR 스캔)하면 기기별 bearer 토큰이 발급되어 Keychain에 저장됩니다. `skyd`는 기본적으로 `127.0.0.1`과 Tailscale IPv4(`100.64.0.0/10`) 인터페이스에만 바인딩합니다.

### 4. 기존 Slack DM 대화 가져오기 (선택)

이전 설치에서 사용하던 로컬 transcript는 데몬이 시작될 때 자동으로 대화 저장소(`sky.db`)로 백필됩니다. Slack DM 스레드 이력 전체를 한 번에 가져오려면 호스트에서 다음 명령을 실행합니다.

```bash
sky import-slack-dm
```

자세한 절차와 옵션은 [마이그레이션 가이드](docs/migrations.md#기존-slack-dm-대화-마이그레이션)를 참고하세요.

## 자주 쓰는 명령

| 명령 | 용도 |
| --- | --- |
| `sky status` | 데몬, 호스트 API 바인딩, backend 상태 확인 |
| `sky pair` | 원격 클라이언트용 일회용 페어링 코드 발급 |
| `sky push` | iOS 푸시 알림용 APNs 키 등록, 상태 확인과 테스트 |
| `sky import-slack-dm` | 기존 Slack DM 스레드를 로컬 대화 저장소로 일회성 가져오기 |
| `sky logs --follow` | 실시간 로그 보기 |
| `sky doctor` | 설치·설정·인증 metadata 진단 |
| `sky memory` / `sky dream` / `sky reflect` | L2 작업 기억, L3 일간 dream, L4 주간·월간 reflection 수동 실행 |
| `sky restart` | 데몬 재시작과 저장한 설정 적용 |
| `sky update` | 최신 release로 standalone CLI/데몬 업데이트 |

문제 진단, 서비스 관리, Tailscale 접속과 예약 작업의 복구 동작은 [운영 가이드](docs/operations.md)에 정리되어 있습니다.

## 문서

| 문서 | 내용 |
| --- | --- |
| [설정](docs/configuration.md) | Backend·인증, Sky home, workspace와 대화 복원 |
| [운영](docs/operations.md) | 서비스, Tailscale·페어링, 진단·로그, memory·dream과 리마인더 |
| [마이그레이션](docs/migrations.md) | Slack DM 대화 전환, Homebrew와 외부 cron 전환 |
| [개발](docs/development.md) | 개발 환경, 모노레포, 빌드와 테스트 |
| [macOS 앱](docs/macos.md) | 네이티브 Swift macOS 앱 빌드, 듀얼 모드와 내장 호스트 |
| [배포](docs/releasing.md) | Standalone 빌드, 버전과 release 발행 |
| [Standalone acceptance](docs/standalone-acceptance.md) | 배포물과 실제 backend 검증 |
| [macOS 서명](docs/macos-signing.md) | 인증서·공증 인증과 복구 |
| [제어 API](docs/control-api.md) | 로컬 UDS와 v1 네트워크 호스트 API·WebSocket 계약 |
