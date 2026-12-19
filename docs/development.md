# 개발 가이드

[README](../README.md) · [macOS 앱](macos.md) · [배포](releasing.md) · [제어 API](control-api.md)

## 개발 환경

JavaScript·standalone toolchain은 [mise.toml](../mise.toml)에 고정되어 있습니다. Apple 네이티브 앱과 Swift 패키지는 Xcode(또는 Command Line Tools)를 사용합니다.

```bash
git clone https://github.com/ty91/sky.git
cd sky
mise install
mise exec -- pnpm install --frozen-lockfile
```

아래 명령은 mise toolchain이 활성화된 셸에서 실행하며 필요하면 `mise exec --`를 붙입니다.

## 모노레포 구조

| 위치 | 책임 |
| --- | --- |
| `apps/sky` (`@ty91/sky`) | CLI, `skyd` 데몬, 에이전트 런타임, 대화 저장소, v1 호스트 API·WebSocket과 테스트 |
| `apps/macos` | 네이티브 SwiftUI macOS 앱 (`Sky.app`, 로컬 호스트 / 원격 모드) |
| `apps/ios` | 네이티브 SwiftUI iOS 앱 (`Sky.xcodeproj`) |
| `apple/SkyKit` | macOS·iOS 공용 Swift 프로토콜 클라이언트, 상태 저장소, Keychain, 로컬 캐시와 UI 컴포넌트 |
| `protocol/` | 언어 간 공유 JSON Schema와 계약 fixture |
| `scripts`, `test` | 제품 빌드·패키징·릴리스 스크립트와 통합·계약 검증 |
| 루트 `package.json` | 공통 명령과 제품 버전 정의 |

JavaScript 의존성은 루트 `pnpm-lock.yaml`로 고정합니다. 앱 패키지는 private이며 제품 버전은 루트 `package.json` 한 곳에서 관리합니다. 타입 의존성 보정은 [pnpm-workspace.yaml](../pnpm-workspace.yaml)의 `packageExtensions`에서 관리합니다.

루트의 `pnpm build`, `pnpm typecheck`, `pnpm test`는 TypeScript workspace와 공유 프로토콜 계약 테스트(`test/protocol-contract.test.mjs`)를 검증합니다. Apple 네이티브 빌드와 테스트는 별도 명령으로 분리되어 있습니다.

## 실행과 검증

```bash
pnpm dev
pnpm build
pnpm lint
pnpm typecheck
pnpm test
```

개별 패키지·네이티브 명령:

```bash
pnpm --filter @ty91/sky test
pnpm check:apple
pnpm build:macos
pnpm test:macos
pnpm build:ios
```

`apps/sky` 개별 테스트는 빌드된 JavaScript를 사용하므로 먼저 `pnpm build`를 실행합니다. macOS 앱 번들 구조와 서비스 검증은 [macOS 앱 가이드](macos.md), standalone 배포는 [배포 가이드](releasing.md), 실제 backend 검증은 [standalone acceptance](standalone-acceptance.md)를 참고하세요.

실제 backend smoke는 인증과 로컬 설정이 필요하므로 기본 테스트에서는 skip됩니다. 수동 검증할 때만 실행하세요:

```bash
SKY_RUN_AGENT_BACKEND_SMOKE=1 \
SKY_CLAUDE_AGENT_BACKEND_SMOKE_MODEL=anthropic/claude-opus-4-7 \
pnpm --filter @ty91/sky exec node --test test/agent-session-contract.test.mjs
```

필요하면 `SKY_PI_AGENT_BACKEND_SMOKE_MODEL`, `SKY_AGENT_BACKEND_SMOKE_WORKSPACE`로 smoke 전용 model과 workspace를 지정할 수 있습니다.
