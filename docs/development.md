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

pnpm 설치가 `artifact attestations verification failed`로 실패하면 mise를 업데이트한 뒤 다시 설치합니다. 2026.10.20에서 실패하고 2026.12.15에서 설치되는 것을 확인했습니다.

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

## 개발용 Sky

개발용 호스트와 앱은 설치된 `Sky.app`과 동시에 실행할 수 있습니다. Mac mini와 MacBook Air에서 방법이 같으며, 각 Mac은 자기 checkout과 `~/.sky-dev`를 사용합니다.

| 항목 | 운영 | 개발 |
| --- | --- | --- |
| 호스트 데이터 | `~/.sky` | `~/.sky-dev` |
| 호스트 포트 | `4815` | `4816` |
| 앱 / bundle ID | `Sky.app` / `com.jakdo.sky` | `Sky Dev.app` / `com.jakdo.sky.dev` |
| 앱 캐시 | `~/Library/Application Support/Sky` | `~/Library/Application Support/Sky Dev` |
| 앱 접속 토큰 | Keychain | `Sky Dev/secrets/credentials.json` (`0600`) |
| 호스트 실행 | launchd 서비스 | 터미널 foreground |

### 처음 한 번

터미널에서 개발용 호스트를 실행합니다.

```bash
pnpm dev
```

다른 터미널에서 backend, model, 인증을 설정합니다. workspace는 `~/.sky-dev/workspace`를 사용합니다.

```bash
pnpm dev:cli init
```

`pnpm dev`를 `Ctrl-C`로 종료하고 다시 실행해 설정을 적용한 다음 앱을 연결합니다.

```bash
pnpm dev:cli pair --label "Sky Dev"
pnpm dev:app
```

앱에 채워진 `http://127.0.0.1:4816`과 발급된 코드로 연결합니다. 이후에는 페어링이 유지됩니다.

### 수정과 반영

| 수정한 곳 | 반영 방법 |
| --- | --- |
| `apps/sky` | `pnpm dev`를 종료하고 다시 실행 |
| `apps/macos`, `apple/SkyKit` | `pnpm dev:app` (빌드 후 앱 재실행) |

MacBook Air의 앱을 Mac mini의 개발용 호스트에 붙이려면 mini에서 `pnpm dev`와 `pnpm dev:cli pair`를 실행하고, Air의 Sky Dev에 `http://<mini의 Tailscale IP>:4816`과 코드를 입력합니다.

동시에 여러 호스트를 띄울 때는 호스트와 CLI 명령에 같은 값을 지정합니다.

```bash
SKY_DEV_HOME="$HOME/.sky-dev-feature" SKY_DEV_PORT=4817 pnpm dev
SKY_DEV_HOME="$HOME/.sky-dev-feature" SKY_DEV_PORT=4817 pnpm dev:cli pair
```

### 알아둘 점

- 개발 명령은 상속된 `SKY_HOME`과 `SKY_HOST_PORT`를 무시하고, `~/.sky`와 `4815`를 거부합니다.
- 루트의 `pnpm start`, `stop`, `restart`, `foreground`와 설치된 `sky`는 운영 환경을 대상으로 합니다. 서비스 명령은 `SKY_HOME`을 바꿔도 운영 서비스 `com.ty91.skyd`를 제어하므로 개발용으로 사용하지 않습니다. `pnpm dev:cli`는 이 명령들을 차단합니다.
- 데이터와 연결은 분리되지만 에이전트의 파일 접근 권한은 분리되지 않습니다. 개발용 에이전트도 현재 사용자 권한으로 실제 파일을 수정할 수 있습니다.
- Pi와 Antigravity 로그인은 운영 환경과 공유합니다. Claude 토큰은 `~/.sky-dev`에 따로 설정합니다.
- 개발용 호스트의 memory·dream 작업도 실행되어 모델 사용량이 발생합니다. 사용하지 않을 때는 종료합니다.
- 운영 `sky.db`를 복사하지 않습니다. 예약 작업이 양쪽에서 중복 실행될 수 있습니다.
- Sky Dev는 원격 모드 전용이며 `skyd`를 포함하지 않습니다. 로컬 호스트 모드와 서비스 등록은 [macOS 앱 가이드](macos.md)의 번들 검증을 사용합니다.
- `pnpm build`, `pnpm test`, `pnpm clean`은 `dist`를 비우므로 Sky Dev 앱도 삭제합니다. `pnpm dev:app`으로 다시 만듭니다. 설정과 페어링은 유지됩니다.

초기화하려면 Sky Dev와 개발용 호스트를 종료한 뒤 `~/.sky-dev`, `~/Library/Application Support/Sky Dev`를 삭제하고 `defaults delete com.jakdo.sky.dev`를 실행합니다.

## 실행과 검증

```bash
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
