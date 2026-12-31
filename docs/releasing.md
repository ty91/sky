# CLI와 macOS 앱 배포

[README](../README.md) · [개발](development.md) · [Standalone acceptance](standalone-acceptance.md) · [macOS 서명](macos-signing.md)

## 빌드와 검증

개발 환경은 [개발 가이드](development.md)에 따라 준비합니다.

```bash
pnpm build:standalone
pnpm test:standalone
```

빌드는 `dist/standalone/darwin-arm64/`에 물리 실행 파일 `sky`와 `skyd` symlink를 만들고 `dist/standalone/darwin-arm64.metafile.json`에 Bun build metafile을 기록합니다.

패키징, 설치·업데이트, 실제 backend 검증의 명령과 통과 조건은 [standalone acceptance](standalone-acceptance.md)를 기준으로 합니다. 실제 LaunchAgent 검증은 테스트 전용 서비스 이름을 사용하므로 Sky가 실행 중인 Mac에서도 실행할 수 있습니다.

## 버전과 발행

Release version의 원본은 루트 `package.json`입니다. Version을 올리고 검증한 변경을 커밋한 뒤, 그 커밋에 동일한 `vX.Y.Z` tag를 붙여 push합니다.

```bash
pnpm version <version> --no-git-tag-version
pnpm test
pnpm release:check-tag -- v<version>
```

버전 변경 커밋을 만든 뒤 발행합니다.

```bash
git tag v<version>
git push origin v<version>
```

`Release Sky` workflow는 `mini`의 [self-hosted runner](#self-hosted-runner)에서 CLI와 앱을 별도 job으로 빌드합니다. CLI job은 tag와 `package.json` version 일치, lint, typecheck, 전체 테스트, standalone 실행과 실제 LaunchAgent lifecycle, archive·checksum 계약을 검증합니다. macOS 앱 job은 순수 Swift 패키지(`apple/SkyKit`)와 `apps/macos`를 빌드·검사하고 Developer ID 서명, 격리된 내장 호스트 실행, Apple 공증·stapling·Gatekeeper 검증을 수행합니다. 인증 설정은 [CI 서명 가이드](macos-signing.md#github-actions-배포-인증)를 따릅니다.

두 job이 모두 성공하면 checksum을 재검증하고 다음 네 파일을 하나의 GitHub Release에 발행합니다.

- `sky-<version>-darwin-arm64.tar.gz`와 `.tar.gz.sha256`
- `Sky-<version>-darwin-arm64.zip`과 `.zip.sha256`

발행 후 별도 job은 공개 앱 ZIP의 checksum·서명·공증·내장 호스트 실행을 검사합니다. CLI도 공개 release에서 install하고 낮은 version standalone을 `sky update`로 올린 뒤 service lifecycle과 `sky doctor`를 다시 검증합니다. 발행 후 검사 실패는 이미 공개된 Release를 자동 삭제하지 않으므로 해당 job을 진단하고 필요한 수정 버전을 배포합니다. 앱은 전체 번들로 교체하며 CLI의 `sky update`가 아닌 앱의 [모두 업데이트](operations.md#앱-업데이트)로 업데이트합니다. 같은 job이 낮은 version의 앱 번들을 공개 앱 ZIP으로 교체하는 업데이트도 검사합니다.

태그 발행 전에는 `main`의 현재 버전으로 배포 빌드와 공증까지 검증할 수 있습니다. 이 실행은 Release를 생성하지 않고 Actions artifact를 7일 보관합니다.

```bash
gh workflow run release-package.yml --ref main
```

Workflow 정의는 [release-package.yml](../.github/workflows/release-package.yml)에 있습니다. Tag 이름에 `-`가 있으면 prerelease로 발행합니다. Release candidate 등 특정 버전을 설치하려면 다음처럼 지정합니다.

```bash
curl -fsSL https://raw.githubusercontent.com/ty91/sky/main/install.sh | sh -s -- --version <version>
```

## Self-hosted runner

CI와 `Release Sky` workflow의 macOS job은 모두 `mini`의 runner에서 실행합니다. `mini-sky`(`~/Developer/runners/sky`)와 `mini-sky-2`(`~/Developer/runners/sky-2`)가 `sky-mini` label로 등록되어 있어 job 두 개를 동시에 처리합니다. 각각 로그인 사용자의 LaunchAgent로 실행되며, 도구는 `mise.toml`의 version을 runner 전용 `_mise`에 설치하고 Xcode는 `mini`에 설치된 version을 사용합니다.

```bash
cd ~/Developer/runners/sky
./svc.sh status
./svc.sh stop
./svc.sh start
```

공개 저장소의 코드가 `mini`에서 실행되므로 다음 두 가지를 유지합니다.

- 저장소의 Pull requests 설정을 **Collaborators only**로 둡니다.
- 각 runner의 `job-started.sh`는 `main`과 `v*` tag push, `main`의 수동 실행, 이 저장소 branch의 pull request만 허용하고 fork를 포함한 나머지는 시작 단계에서 거부합니다.

`mini`에서는 Sky가 실제로 실행 중입니다. Workflow에서 실행하는 검사는 `com.ty91.skyd` 서비스, `~/.sky`, `4815` 포트를 사용하지 않아야 합니다.

## 설치된 앱에 반영

정식 release를 발행하면 실행 중인 Sky 앱이 새 version을 확인해 사이드바에 표시합니다. 연결된 Mac까지 한 번에 올리려면 [모두 업데이트](operations.md#앱-업데이트)를 누릅니다. 다운로드와 설치는 버튼을 누를 때 시작합니다. Prerelease는 표시하지 않습니다.

앱은 version만 비교하므로 같은 version의 로컬 빌드를 설치한 Mac에는 업데이트가 표시되지 않습니다. 일상용 Mac에는 공개 release만 설치하고, 개발 중인 변경은 [개발용 Sky](development.md#개발용-sky)에서 확인합니다. `/v1/update`가 없는 version의 호스트는 “직접 업데이트 필요”로 표시되며 최신 앱 ZIP을 한 번 직접 설치해야 합니다.

## 서명과 기존 설치 전환

CI와 수동 배포의 인증서·공증 인증 및 복구 절차는 [macOS 서명 문서](macos-signing.md)에 있습니다. 기존 CLI 서비스에서 앱으로 옮길 때는 [서비스 인계 절차](macos.md#기존-cli-설치와-충돌)를 따릅니다. 릴리스 발행만으로는 설치된 호스트가 교체되지 않습니다.

Homebrew 또는 외부 maintenance cron을 사용하던 환경은 배포 전에 [마이그레이션 절차](migrations.md)를 확인합니다. Installer와 updater는 사용자 crontab을 수정하지 않습니다.
