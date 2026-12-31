# macOS 배포 서명과 공증 인증

[README](../README.md) · [배포](releasing.md)

Sky 배포물은 GitHub Actions에 연결된 `mini`의 [self-hosted runner](releasing.md#self-hosted-runner)에서 빌드·서명·공증한다. 로컬 수동 서명·배포에서도 상시 서명용 Keychain을 유지하지 않고, 실행 시마다 난수 암호의 임시 Keychain을 생성해 작업 직후 삭제한다. 설치 대상 Mac에는 서명용 개인 키를 상시 보관하지 않는다. 앱 업데이트는 이 서명의 Team ID와 bundle ID로 내려받은 앱을 검증하므로 둘 중 하나를 바꾸면 기존 설치에서 업데이트할 수 없다.

## GitHub Actions 배포 인증

`Release Sky` workflow의 `macos` job은 `desktop-release` environment를 사용한다. 이 environment는 `main` branch와 `v*` tag만 허용하며 일반 PR 작업에 서명 자료를 제공하지 않는다. 태그 push는 앱과 CLI 검증이 모두 성공한 뒤 GitHub Release를 발행한다. `main`에서 수동 실행하면 같은 빌드·공증을 수행하지만 Release를 발행하지 않는다.

| GitHub 설정 | 값의 출처와 용도 |
| --- | --- |
| Secret `SKY_CERTIFICATE_BASE64` | 아래 인증서 백업의 `certificate p12 base64` |
| Secret `SKY_CERTIFICATE_PASSWORD` | 같은 백업의 `p12 password` |
| Secret `SKY_NOTARY_PRIVATE_KEY` | 아래 공증 백업의 `private key` |
| Variable `SKY_NOTARY_KEY_ID` | 공증 API Key ID |
| Variable `SKY_NOTARY_ISSUER_ID` | 공증 API Issuer ID |

설정할 때 백업 항목 JSON의 정확한 필드 label을 선택하고 비밀 값을 로그나 명령행 인자로 출력하지 않는다. GitHub CLI의 표준 입력으로 environment secret을 등록한다. CI에는 1Password service account나 `mini` Keychain 암호를 제공하지 않는다.

실행기는 작업마다 난수 암호의 임시 Keychain을 생성한다. 인증서를 가져오고 Apple 서명 도구 접근을 설정한 뒤 공증 프로필을 검증·저장한다. `SKY_SIGNING_KEYCHAIN`과 `SKY_NOTARY_PROFILE`로 기존 배포 스크립트를 사용하며, 인증서·공증 키 임시 파일과 Keychain은 실패 시에도 정리한다. 동일 Developer ID와 bundle ID를 유지하며 Claude helper의 공급자 서명도 보존한다.

배포 ZIP과 checksum, 공증 요청·결과·진단 JSON은 Actions artifact로 7일 보관한다. 개인 키나 Keychain, 공증 제출용 ZIP은 artifact에 포함하지 않는다. 발행 후 별도 macOS job에서 공개 ZIP을 내려받아 checksum·서명·공증 티켓·Gatekeeper와 내장 호스트 실행을 다시 검사한다. GUI 승인과 실제 TCC 권한은 CI 검사 범위가 아니며 설치 대상 Mac에서 확인한다.

## 운영 식별 정보

| 항목 | 값 |
| --- | --- |
| 개발자 팀 | Studio Jakdo |
| Team ID | `RY355N72WN` |
| 서명 환경 | `mini` self-hosted runner / 로컬 1Password 기반 임시 Keychain |
| 인증서 | `Developer ID Application: Studio Jakdo (RY355N72WN)` |
| 인증서 종류 | Developer ID Application, G2 중간 인증 기관 |
| 인증서 SHA-1 식별자 | `DA0731BD463A75EEA2D0B4876C053E917F3434F1` |
| 인증서 만료 | 2031-09-17 00:00 UTC |
| 서명 Keychain | 작업별 임시 Keychain (`SKY_SIGNING_KEYCHAIN` 미지정 시 자동 생성·삭제) |
| 공증 인증 | App Store Connect 팀 API 키, Developer 권한 |
| API 키 이름 | `Sky Notarization mini` |
| API Key ID | `4C3845KB23` |
| API Issuer ID | `1ada73ce-7b1a-49c0-98d6-d9560ad2a796` |
| notarytool 프로필 | `sky-notary` |

팀 API 키의 Developer 권한은 팀 전체 앱에 적용되며 Sky 하나로 제한되지 않는다. 기존 Expo용 관리자 키와 별도로 관리한다. API 키는 만료되지 않으므로 필요가 없어지거나 유출된 경우 명시적으로 폐기한다.

## 서명 세션

로컬에서 `SKY_SIGNING_KEYCHAIN`을 지정하지 않고 `scripts/release-macos.mjs`의 `sign`, `notarize`, `release`를 실행하면 스크립트가 권한 `0700`인 임시 디렉터리에 난수 암호의 임시 Keychain을 생성한다. 필요한 자격 증명만 1Password `agents` vault에서 읽어 임시 Keychain에 가져온 뒤 임시 `.p12`/`.p8` 파일을 즉시 삭제하고, 서명·공증이 끝나면 성공·실패와 무관하게 `security delete-keychain`과 임시 디렉터리 삭제를 수행한다.

- 사용자 기본 Keychain 검색 목록(`login.keychain-db`)은 수정하지 않으며, 상시 잠긴 서명용 Keychain을 검색 목록에 추가하지 않는다.
- 셸 tracing, 명령 기록, 전체 환경 출력, 비밀 값이 포함된 오류 출력은 사용하지 않는다.
- Developer ID G2 중간 인증서는 시스템/로그인 Keychain에 공개 인증서로 설치되어 있어야 체인 검증이 통과한다.
- CI나 별도 준비된 Keychain을 직접 사용할 때는 `SKY_SIGNING_KEYCHAIN` 환경 변수로 경로를 지정한다. 이 경우 스크립트는 1Password를 조회하거나 Keychain을 생성·삭제하지 않는다.

## 보관과 자격 증명

서명 인증서와 공증 키 원본은 1Password `agents` vault에 보관한다. 로컬 스크립트는 `OP_LOAD_DESKTOP_APP_SETTINGS=false`, `OP_BIOMETRIC_UNLOCK_ENABLED=false` 환경과 non-interactive stdin으로 service account 경로만 사용해 정확한 필드 `label`에서 값을 추출한다.

| 1Password 항목 | 필드 | 용도 |
| --- | --- | --- |
| `Sky Developer ID Application (mini)` | `certificate p12 base64` | 인증서와 개인 키를 포함한 암호화 PKCS#12 |
| 같은 항목 | `p12 password` | PKCS#12 복호화 암호 |
| 같은 항목 | `team id`, `certificate sha1` | 인증서 식별 |
| `Sky Notarization (mini)` | `private key` | API 개인 키 PEM |
| 같은 항목 | `key id`, `issuer id`, `keychain profile` | 공증 인증 설정 |

항목 이름이나 vault를 바꾸어야 할 때는 `SKY_OP_VAULT`, `SKY_OP_SIGNING_ITEM`, `SKY_OP_NOTARY_ITEM`, `SKY_NOTARY_PROFILE` 환경 변수로 재정의할 수 있다. 단일 `--field` 조회에 의존하지 않고 항목 JSON에서 정확한 `label`로 필드를 선택한다.

## 교체와 유출 대응

인증서 만료 전 새 개인 키·CSR로 Developer ID Application 인증서를 발급하고, 별도 백업과 테스트 서명을 검증한 뒤 빌드의 서명 식별자를 교체한다. API 키 교체 시에도 새 Developer 키를 발급하고 별도 프로필로 인증을 확인한 뒤 사용 프로필을 전환한다. 위 운영 식별 정보와 1Password 항목을 함께 갱신한다.

일반 인증서 교체 때문에 기존 Developer ID 인증서를 즉시 폐기하지 않는다. 폐기는 기존 배포 앱의 실행과 설치에 영향을 줄 수 있다. 유출되면 배포를 중지하고 Apple의 인증서 폐기 절차와 영향 범위를 확인한다. API 키 유출은 해당 키를 즉시 폐기하고 새 키로 교체한다. API 개인 키는 Apple에서 다시 다운로드할 수 없으므로 백업까지 잃었다면 새 키가 필요하다.

## 참고

- [TY-62: 서명 인증서와 공증 인증 준비](https://linear.app/jakdo/issue/TY-62)
- [TY-65: 서명·공증 빌드 구성](https://linear.app/jakdo/issue/TY-65)
- [Apple Developer ID 인증서](https://developer.apple.com/help/account/certificates/create-developer-id-certificates)
- [Apple App Store Connect API](https://developer.apple.com/help/app-store-connect/get-started/app-store-connect-api)
- [Apple 공증 워크플로](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)

## 로컬 배포 빌드

[macOS 앱 가이드](macos.md)의 고정 도구와 의존성을 설치한 뒤 저장소 루트에서 실행한다. `SKY_SIGNING_KEYCHAIN`을 지정하지 않으면 1Password `agents` vault에서 인증서·공증 키를 읽어 임시 Keychain을 만들고 종료 시 자동으로 삭제한다.

```sh
pnpm install --frozen-lockfile
node scripts/release-macos.mjs release
```

로컬 재설치용으로 서명만 필요한 경우에는 아래 순서로 실행한다.

```sh
node scripts/build-macos.mjs --no-sign
node scripts/release-macos.mjs sign dist/macos/Sky.app
```

`release`는 `node scripts/build-macos.mjs --no-sign`으로 서명 전 번들을 조립한 뒤 Developer ID 정체성과 Hardened Runtime으로 서명하고 `sky-notary` 프로필로 공증한다. 기본 `pnpm build:macos`는 인증서 없는 ad-hoc 개발 빌드다. 미리 준비한 Keychain 경로나 다른 공증 프로필은 `SKY_SIGNING_KEYCHAIN`과 `SKY_NOTARY_PROFILE`로 지정한다.

조립된 앱을 `dist/macos-release/<UTC 시각>/Sky.app`에 복사한 뒤 다음 순서로 처리한다.

1. 번들 전체를 스캔해 예상한 Mach-O 4개(`Contents/MacOS/Sky`, `Contents/MacOS/skyd`, `Contents/Helpers/claude`, `Contents/Frameworks/clipboard.darwin-arm64.node`)만 있는지 확인한다. 추가 실행 코드나 symlink는 실패시킨다.
2. `Contents/Helpers/claude`의 Anthropic 팀 `Q6L2SF6YDW`, Developer ID 인증서, identifier, 유효한 서명·timestamp·Hardened Runtime을 확인하고 보존한다.
3. `Contents/Frameworks/clipboard.darwin-arm64.node`를 Sky 팀으로 서명한다. 별도 entitlement를 부여하지 않는다.
4. `Contents/MacOS/skyd`를 `com.jakdo.sky.skyd`로 서명하며 `apps/macos/Resources/entitlements-host.plist`의 `allow-jit`만 적용한다.
5. `com.jakdo.sky` 앱을 마지막에 서명한다. 네이티브 주 실행 파일에는 entitlement를 부여하지 않는다. `--deep`은 검증에만 사용하고 재귀 재서명에 사용하지 않는다.
6. 서명된 앱의 격리 실행 스모크(`test/macos-bundle.smoke.mjs`)를 수행하고 제출용 ZIP을 만든다. Apple 공증 요청 ID를 저장한 다음 최대 30분 동안 결과를 기다린다.
7. `Accepted`인 경우에만 앱에 티켓을 staple하고 `stapler validate`, `codesign --verify --deep --strict`, Gatekeeper `spctl --assess`를 통과한 후 최종 ZIP과 SHA-256 파일을 생성한다.

최종 배포 파일은 `Sky-<제품 버전>-darwin-arm64.zip`과 `.zip.sha256`이다. `submission.zip`은 티켓 첨부 전 제출용이므로 배포하지 않는다. `submission.json`, `notary-result.json`, `notary-log.json`은 요청·진단 기록이다. 서명 후 plist, 실행 코드, 자원을 바꾸면 서명이 무효화되므로 전체 서명·공증을 다시 수행한다. 티켓 첨부 외에는 완성된 앱 내용을 수정하지 않는다. 사용자 설정과 DB는 앱 밖의 기존 Sky home에 유지한다.

## 분리 실행과 실패 복구

다른 Mac에서 개발용 앱을 빌드한 경우 번들 전체를 서명 Mac으로 복사한 뒤 동일 checkout의 아래 명령을 실행할 수 있다. 인증서의 개인 키는 복사하지 않는다. `APP`과 `OUTPUT`은 절대 경로로 지정한다.

```sh
node scripts/release-macos.mjs sign "$APP"
SKY_MACOS_APP="$APP" pnpm test:macos
node scripts/release-macos.mjs notarize "$APP" "$OUTPUT"
node scripts/release-macos.mjs verify "$APP"
```

`sign`은 공급자 서명을 먼저 검사하고 native addon → 호스트 → 앱 순서로 처리한다. 중간 실패 시 배포하지 않고 원본 빌드 또는 작업 복사본에서 `sign`부터 재시도한다. 서명이나 실행 검증을 생략하고 제출하지 않는다.

공증 대기 시간 초과나 연결 종료는 거부를 뜻하지 않는다. `submission.json`의 `id`를 확인하고 **제출했던 동일한 앱**으로 다음 명령을 실행한다. 이미 승인된 요청은 결과·로그 조회와 티켓 첨부부터 완료한다. 공증 요청을 중복 생성할 필요는 없다.

```sh
node scripts/release-macos.mjs notarize "$APP" "$OUTPUT" "$SUBMISSION_ID"
```

`Invalid` 또는 `Rejected`는 `notary-log.json`의 경로·진단을 확인해 수정하고 다시 빌드·서명·제출한다. Apple 연결 또는 인증 오류는 `notarytool info`·`log`를 같은 프로필로 직접 실행해 진단할 수 있다. 요청 ID가 저장되기 전에 연결이 끊겼다면 `notarytool history`로 최근 제출을 확인한다. stapler나 Gatekeeper 실패도 최종 ZIP 생성을 중단한다. 승인 상태에서 네트워크 오류가 난 경우 동일 요청 ID로 재개한다. `codesign` 실패는 코드 목록, 공급자 서명, 팀·identifier, timestamp와 entitlement를 먼저 확인한다.

## 다른 Mac에서 설치·실행 확인

최종 ZIP과 checksum을 다른 Mac으로 내려받아 checksum을 검증하고 압축을 푼다. 기존 앱이나 운영 호스트를 자동 교체하지 않는다. 앱을 최종 설치 위치에 옮긴 뒤 다음 검사를 실행하고 Finder에서 연다. 격리 속성(`com.apple.quarantine`)은 제거하지 않는다.

```sh
shasum -a 256 -c Sky-<제품 버전>-darwin-arm64.zip.sha256
ditto -x -k Sky-<제품 버전>-darwin-arm64.zip "$INSTALL_DIRECTORY"
node scripts/release-macos.mjs verify "$INSTALL_DIRECTORY/Sky.app"
SKY_MACOS_APP="$INSTALL_DIRECTORY/Sky.app" pnpm test:macos
open "$INSTALL_DIRECTORY/Sky.app"
```

`verify`와 스모크는 개발 checkout의 검증 도구이며 설치된 앱 자체는 Node.js·Bun·checkout을 요구하지 않는다. 배포 ZIP은 다른 Mac에서 Gatekeeper로 검사하고, 스모크는 서명된 호스트의 Bun 런타임으로 Pi native addon을 로드하며 Claude `--version`, UDS와 v1 호스트 API(`/v1/identity`) 응답을 확인한다. 모델 인증을 쓰는 실제 turn은 [backend acceptance](standalone-acceptance.md)의 별도 검증이다.

서비스 등록·기동은 [SMAppService 격리 검증](macos.md#smappservice-격리-검증)을 따른다. 서명 전 고유 테스트 식별자·Sky home을 지정한 fixture를 위 `sign` 명령으로 서명할 수 있다. 이 fixture는 배포 앱 식별자와 달라 `notarize` 대상이 아니다. 실제 다운로드 앱의 서비스 등록은 기존 운영 설치와 충돌하지 않는 별도 로그인 사용자에서 확인한다. 재로그인, 실제 Pi·Claude 도구의 TCC 귀속, 두 버전 교체 후 권한 유지는 별도 검증이며 코드 서명이나 공증 성공만으로 통과했다고 간주하지 않는다.
