# macOS 앱 빌드와 내장 호스트

[README](../README.md) · [개발](development.md) · [서명과 공증](macos-signing.md) · [TCC 검증](macos-tcc-validation.md)

`apps/macos`는 네이티브 SwiftUI macOS 앱(`Sky.app`)입니다. 공통 Swift 패키지(`apple/SkyKit`, `apple/SkyCoreFFI`, `apple/SkyHostMacOSFFI`)와 Rust crate(`crates/sky-core`, `crates/sky-ffi`, `crates/sky-host-macos`)를 링크하며, `SMAppService`로 내장 `skyd` 호스트를 등록하고 UDS로 상태·생명주기를 제어합니다. 창을 닫거나 앱을 종료해도 호스트는 중지되지 않습니다.

## 대상과 준비

| 항목 | 값 |
| --- | --- |
| 앱 / bundle ID | `Sky.app` / `com.jakdo.sky` |
| 주 실행 파일 | `Contents/MacOS/Sky` (Swift arm64 Mach-O) |
| 내장 호스트 | `Contents/MacOS/skyd` (Bun standalone Mach-O) |
| 대상 / 최소 OS | `aarch64-apple-darwin` (Apple Silicon) / macOS 13.0 |
| 제품 버전 | 루트 `package.json` |
| 도구 | Xcode (또는 CLT), Rust 1.93.1 (`rust-toolchain.toml`), `mise.toml`의 Node.js·pnpm·Bun |

```sh
rustup show active-toolchain
mise install
mise exec -- pnpm install --frozen-lockfile
```

## 빌드와 검증

```sh
pnpm build:macos
pnpm test:macos
pnpm check:rust
pnpm check:apple
```

`pnpm build:macos`는 standalone 호스트(`pnpm build:standalone --desktop`), macOS용 UniFFI XCFramework(`node scripts/build-apple-ffi.mjs --macos-only`), `apps/macos` Swift release 바이너리를 빌드한 뒤 아래 번들을 조립하고 ad-hoc 서명합니다. Developer ID 서명·공증과 배포 ZIP 생성은 [서명 가이드](macos-signing.md#로컬-배포-빌드)를 따릅니다.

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

`pnpm test:macos`는 조립된 앱을 checkout 밖 공백 포함 경로로 복사해 임시 `HOME`·`SKY_HOME`과 `PATH=/usr/bin:/bin`으로 실행합니다. bundle ID, 최소 OS, arm64, 제품 버전, Claude helper, clipboard addon, 제어 소켓, 내장 admin 제공과 정상 종료를 검사합니다. `SKY_MACOS_APP=/절대/경로/Sky.app pnpm test:macos`로 다른 앱 번들도 검증할 수 있습니다.

## 로컬 서비스 제어

앱은 `SMAppService.agent`로 `Contents/Library/LaunchAgents/com.jakdo.sky.skyd.plist`를 등록합니다(`BundleProgram: Contents/MacOS/skyd`, `AssociatedBundleIdentifiers: ["com.jakdo.sky"]`). 호스트 제어와 상태 조회는 로그인 사용자의 `~/.sky/run/skyd.sock` UDS를 사용합니다.

- 등록·시작·재시작·중지·등록 해제는 설정, credential, DB, transcript, 로그를 삭제하지 않습니다.
- 창 닫기나 앱 종료는 호스트와 실행 중 작업을 유지합니다.
- PID 없는 기동 실패 시 앱 서명과 단일 번들 등록을 확인한 뒤 한 번의 등록 해제·재등록 복구를 제공합니다.

## 기존 CLI 설치와 충돌

앱과 CLI는 사용자 서비스 이름 `com.ty91.skyd`를 공유합니다. 기존 CLI `LaunchAgent`가 존재하거나 다른 경로의 호스트가 실행 중이면 앱은 서비스 변경을 차단합니다. 기존 CLI 설치에서 옮길 때는 먼저 `sky service uninstall`로 CLI 서비스만 해제하세요(데이터는 보존됩니다). 반대로 앱이 관리하는 서비스가 실행 중이면 CLI 생명주기 명령은 `app_managed_service`로 거부합니다.

## SMAppService 격리 검증

```sh
pnpm build:macos
node --test test/macos-service.smoke.mjs
```

로그인 GUI 세션에서 `~/Applications` 아래 임시 경로에 앱 복사본을 만들고, 고유한 테스트 bundle ID·service label과 임시 `SKY_HOME`으로 재서명한 뒤 실제 `SMAppService`를 검증합니다. 주 실행 파일을 `sky-host-macos` 테스트 바이너리로 교체해 등록, 앱 종료 후 호스트 유지, graceful restart, 중지, 시작, 기동 실패 복구, 등록 해제와 설정·DB 보존을 확인합니다. 일반 `pnpm test`에는 포함되지 않습니다.
