# macOS 앱 빌드와 내장 호스트

[README](../README.md) · [개발](development.md) · [서명과 공증](macos-signing.md) · [TCC 검증](macos-tcc-validation.md)

`apps/macos`는 순수 SwiftUI 기반 네이티브 macOS 앱(`Sky.app`)입니다. 공통 Swift 패키지(`apple/SkyKit`)를 사용하며, 실행 역할을 **로컬 호스트 모드**와 **원격 호스트 모드** 중 선택해 동작합니다.

- **로컬 호스트 모드 (예: Mac mini)**: 앱 번들에 내장된 `skyd`를 Apple `SMAppService`로 등록하고 UDS(`~/.sky/run/skyd.sock`)로 상태·생명주기를 제어합니다. 로컬 접속 토큰을 자동 발급받아 `http://127.0.0.1:<port>`에 연결하며, 다른 기기를 위한 QR 코드와 페어링 코드를 생성합니다. 창을 닫거나 앱을 종료해도 호스트는 중지되지 않습니다.
- **원격 호스트 모드 (예: MacBook Air)**: 내장 `skyd`를 실행하지 않고 Tailscale 주소(`http://<tailscale-ip>:4815` 또는 `tailscale serve` HTTPS)와 페어링 코드로 원격 호스트에 연결합니다.

## 대상과 준비

| 항목 | 값 |
| --- | --- |
| 앱 / bundle ID | `Sky.app` / `com.jakdo.sky` |
| 주 실행 파일 | `Contents/MacOS/Sky` (Swift arm64 Mach-O) |
| 내장 호스트 | `Contents/MacOS/skyd` (Bun standalone Mach-O) |
| 공통 Swift 패키지 | `apple/SkyKit` |
| 대상 / 최소 OS | `aarch64-apple-darwin` (Apple Silicon) / macOS 13.0 |
| 제품 버전 | 루트 `package.json` |
| 도구 | Xcode (또는 CLT), `mise.toml`의 Node.js·pnpm·Bun |

```sh
mise install
mise exec -- pnpm install --frozen-lockfile
```

## 빌드와 검증

```sh
pnpm build:macos
pnpm test:macos
pnpm check:apple
```

`pnpm build:macos`는 standalone 호스트(`pnpm build:standalone --desktop`)와 `apps/macos` Swift release 바이너리를 빌드한 뒤 아래 번들을 조립하고 ad-hoc 서명합니다. Developer ID 서명·공증과 배포 ZIP 생성은 [서명 가이드](macos-signing.md#로컬-배포-빌드)를 따릅니다.

```text
dist/macos/Sky.app
  Contents/Info.plist
  Contents/MacOS/Sky
  Contents/MacOS/skyd
  Contents/Helpers/claude
  Contents/Frameworks/clipboard.darwin-arm64.node
  Contents/Library/LaunchAgents/com.jakdo.sky.skyd.plist
  Contents/Resources/build-info.json
  Contents/Resources/icon.icns
```

`pnpm test:macos`는 조립된 앱을 checkout 밖 공백 포함 경로로 복사해 임시 `HOME`·`SKY_HOME`과 `PATH=/usr/bin:/bin`으로 실행합니다. bundle ID, 최소 OS, arm64, 제품 버전, Claude helper, clipboard addon, 제어 소켓, v1 호스트 API(`/v1/identity`) 응답과 정상 종료를 검사합니다. `SKY_MACOS_APP=/절대/경로/Sky.app pnpm test:macos`로 다른 앱 번들도 검증할 수 있습니다.

## 로컬 서비스 제어

로컬 호스트 모드에서 앱은 `apps/macos/Sources/Sky/LocalHostService.swift`를 통해 `SMAppService.agent`로 `Contents/Library/LaunchAgents/com.jakdo.sky.skyd.plist`를 등록합니다(`BundleProgram: Contents/MacOS/skyd`, `AssociatedBundleIdentifiers: ["com.jakdo.sky"]`). 호스트 제어와 상태 조회, 로컬 토큰·페어링 코드 발급, 페어링 기기 목록·폐기는 로그인 사용자의 `~/.sky/run/skyd.sock` UDS를 사용합니다.

- 등록·시작·재시작·중지·등록 해제는 설정, credential, DB, transcript, 로그를 삭제하지 않습니다.
- 창 닫기나 앱 종료는 호스트와 실행 중 작업을 유지합니다.
- PID 없는 기동 실패 시 앱 서명과 단일 번들 등록을 확인한 뒤 한 번의 등록 해제·재등록 복구를 제공합니다.

## 앱 업데이트

내장 `skyd`가 다운로드·검증·번들 교체를 담당합니다. 원격 호스트는 `/v1/update` 요청을 받아 실행 중인 `skyd`가 자신의 앱을 교체하고 재시작하며, 로컬 Mac은 앱이 `skyd --install-app-update <version>`을 실행한 뒤 다시 열립니다. 개발용 `Sky Dev`는 자신을 업데이트하지 않습니다. 사용 방법과 문제 해결은 [운영 가이드](operations.md#앱-업데이트)를 참고하세요.

`SKY_RELEASE_BASE_URL`로 `https://github.com/ty91/sky/releases`를 대신할 테스트 서버를 지정할 수 있습니다. 서버는 `latest`에서 `tag/v<version>`으로 redirect하고 `download/v<version>/`에서 앱 ZIP과 checksum을 제공해야 합니다. 앱과 호스트가 각각 이 환경 변수를 읽습니다.

## 기존 CLI 설치와 충돌

앱과 CLI는 사용자 서비스 이름 `com.ty91.skyd`를 공유합니다. 기존 CLI `LaunchAgent`가 존재하거나 다른 경로의 호스트가 실행 중이면 앱은 서비스 변경을 차단합니다. 기존 CLI 설치에서 옮길 때는 먼저 `sky service uninstall`로 CLI 서비스만 해제하세요(데이터는 보존됩니다). 반대로 앱이 관리하는 서비스가 실행 중이면 CLI 생명주기 명령은 `app_managed_service`로 거부합니다.

## 서비스 번들 계약 검증

```sh
pnpm build:macos
node --test test/macos-service.smoke.mjs
```

조립된 `Sky.app`을 임시 경로로 복사해 `Info.plist`, `ServiceManagement.framework` 링크, `LaunchAgents/com.jakdo.sky.skyd.plist` 계약을 검증합니다. 고유한 테스트 bundle ID·service label과 임시 `SKY_HOME`으로 재서명한 뒤 내장 `skyd`의 제어 소켓(`/status`, `/host/local-token`, `/host/pairing-codes`, `/host/devices`)과 종료 후 `settings.json`·`sky.db` 보존을 확인합니다. 일반 `pnpm test`에는 포함되지 않습니다.
