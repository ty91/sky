# 개발 가이드

[README](../README.md) · [macOS 앱](macos.md) · [배포](releasing.md) · [제어 API](control-api.md)

## 개발 환경

JavaScript/standalone toolchain은 [mise.toml](../mise.toml)에, Rust toolchain과 Apple 대상은 루트 [rust-toolchain.toml](../rust-toolchain.toml)에 고정되어 있습니다.

```bash
git clone https://github.com/ty91/sky.git
cd sky
mise install
mise exec -- pnpm install --frozen-lockfile
```

네이티브 Rust/Apple 작업이 필요하면 `rustup show active-toolchain`으로 고정 Rust toolchain을 설치합니다. 아래 명령은 mise toolchain이 활성화된 셸에서 실행하며 필요하면 `mise exec --`를 붙입니다.

## 모노레포 구조

| 위치 | 책임 |
| --- | --- |
| `apps/sky` (`@ty91/sky`) | CLI, 데몬, 에이전트, Slack 연결과 테스트 |
| `apps/admin` (`@ty91/sky-admin`) | React 관리 화면과 UI 테스트 |
| `apps/macos` | 네이티브 SwiftUI macOS 앱 (`Sky.app`) |
| `apps/ios` | 네이티브 SwiftUI iOS 앱 (`Sky.xcodeproj`) |
| `crates/sky-core` | 플랫폼 독립 Rust 클라이언트·프로토콜 코어 |
| `crates/sky-ffi` | UniFFI Apple 바인딩 crate |
| `crates/sky-host-macos` | macOS `SMAppService`·로컬 호스트 제어 Rust crate |
| `apple/` | Swift 패키지 (`SkyKit`, `SkyCoreFFI`, `SkyHostMacOSFFI`) |
| `protocol/` | 언어 간 공유 JSON Schema와 계약 fixture |
| `scripts`, `test` | 제품 빌드·패키징·릴리스 스크립트와 통합·계약 검증 |
| 루트 `package.json`, `Cargo.toml` | 공통 명령, 제품 버전, Rust workspace 정의 |

JavaScript 의존성은 루트 `pnpm-lock.yaml`, Rust 의존성은 루트 `Cargo.lock`으로 고정합니다. 앱 패키지는 private이며 제품 버전은 루트 `package.json` 한 곳에서 관리합니다. Admin은 `@ty91/sky/admin-types`에서 `import type`으로만 관리 API 타입을 가져옵니다. 타입 의존성 보정은 [pnpm-workspace.yaml](../pnpm-workspace.yaml)의 `packageExtensions`에서 관리합니다.

루트의 `pnpm build`, `pnpm typecheck`, `pnpm test`는 JavaScript·TypeScript workspace와 공유 프로토콜 계약 테스트(`test/protocol-contract.test.mjs`)를 검증하며 Rust 설치를 요구하지 않습니다. Rust·Apple 네이티브 빌드와 검증은 별도 명령으로 분리되어 있습니다.

## 실행과 검증

```bash
pnpm dev
pnpm build
pnpm lint
pnpm typecheck
pnpm test
```

개별 앱·네이티브 명령:

```bash
pnpm --filter @ty91/sky test
pnpm test:admin
pnpm dev:admin
pnpm check:rust
pnpm build:ffi
pnpm check:apple
pnpm build:macos
pnpm test:macos
pnpm build:ios
```

`apps/sky` 개별 테스트는 빌드된 JavaScript를 사용하므로 먼저 `pnpm build`를 실행합니다. macOS 앱 번들 구조와 `SMAppService` 격리 검증은 [macOS 앱 가이드](macos.md), standalone 배포는 [배포 가이드](releasing.md), 실제 backend 검증은 [standalone acceptance](standalone-acceptance.md)를 참고하세요.

실제 backend smoke는 인증과 로컬 설정이 필요하므로 기본 테스트에서는 skip됩니다. 수동 검증할 때만 실행하세요:

```bash
SKY_RUN_AGENT_BACKEND_SMOKE=1 \
SKY_CLAUDE_AGENT_BACKEND_SMOKE_MODEL=anthropic/claude-opus-4-7 \
pnpm --filter @ty91/sky exec node --test test/agent-session-contract.test.mjs
```

필요하면 `SKY_PI_AGENT_BACKEND_SMOKE_MODEL`, `SKY_AGENT_BACKEND_SMOKE_WORKSPACE`로 smoke 전용 model과 workspace를 지정할 수 있습니다.

## Slack manifest 변경

manifest의 scope와 event 목록은 [apps/sky/src/slack/manifest.ts](../apps/sky/src/slack/manifest.ts) 한 곳에서 정의되며 루트의 `slack-app-manifest.json`과 Slack 연결 검사가 같은 목록을 사용합니다. source를 수정한 뒤 `pnpm manifest:sync`로 재생성하세요.
