# 기존 설치 마이그레이션

[README](../README.md) · [설치](../README.md#설치와-초기-설정) · [운영](operations.md)

이 문서는 이전 Slack DM 대화 이력을 가져오거나, Homebrew v0.2.3 설치 또는 외부 cron으로 memory·dream을 실행하던 기존 환경을 전환할 때 적용합니다. 새 설치에는 필요하지 않습니다. 설치 스크립트와 `sky update`는 crontab을 읽거나 변경하지 않습니다.

## 기존 Slack DM 대화 마이그레이션

### 1. 자동 transcript 백필과 설정 호환

`skyd`는 시작할 때 `sky.db` 대화 저장소를 준비하면서 기존 Sky home의 `transcripts/` 파일에서 누락된 대화와 메시지를 자동으로 백필합니다. 별도 조작 없이 기존 대화 기록이 네이티브 앱의 대화 목록에 표시됩니다.

- 기존 `settings.json`에 `slack` 항목이 남아 있어도 설정 로더가 이를 무시하고 나머지 backend·model·workspace 설정을 정상적으로 불러옵니다.
- 기존 `secrets.json`에 저장된 `slack.botToken`은 유지되며, 아래 일회성 Slack DM 가져오기 명령에서 토큰 소스로 재사용할 수 있습니다.

### 2. 일회성 Slack DM 스레드 가져오기 (`sky import-slack-dm`)

로컬 transcript에 없는 과거 Slack DM 스레드와 답글까지 모두 `sky.db`로 가져오려면 호스트에서 `sky import-slack-dm`을 실행합니다.

```bash
sky import-slack-dm
```

토큰은 다음 우선순위로 해석합니다.

1. `--token <xoxb-...>` 옵션
2. `SLACK_BOT_TOKEN` 환경변수
3. Sky home `secrets.json`에 저장된 기존 `slack.botToken`

DM 외에 공개·비공개 채널 스레드까지 함께 가져오려면 `--include-channels` 옵션을 추가합니다.

```bash
sky import-slack-dm --token "$SLACK_BOT_TOKEN" --include-channels
```

명령은 중복 대화·메시지를 건너뛰므로 안전하게 다시 실행할 수 있으며, 가져온 대화는 `source: "slack_dm"`으로 저장되어 네이티브 macOS·iOS 앱에서 바로 조회하고 이어서 대화할 수 있습니다.

## v0.2.3 Homebrew 설치에서 마이그레이션

기존 Sky home은 Homebrew keg 밖의 `~/.sky` 또는 `SKY_HOME`에 있으므로 package를 제거해도 삭제되지 않습니다. Custom root를 사용한다면 기존 LaunchAgent와 같은 `SKY_HOME`을 명시한 상태에서 다음 절차를 실행합니다.

외부 memory·dream cron도 사용하고 있다면 아래 설치 명령을 실행하기 전에 [cron 전환 준비](#외부-cron에서-내장-스케줄러로-전환)를 먼저 마칩니다. `sky service install`은 새 데몬을 즉시 시작합니다.

```bash
sky_home="${SKY_HOME:-$HOME/.sky}"
sky_home_identity=$(stat -f '%d:%i' "$sky_home")
test "$(sky --version)" = '0.2.3'
brew uninstall sky
curl -fsSL https://raw.githubusercontent.com/ty91/sky/main/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
sky service install
sky restart
sky doctor
test "$(stat -f '%d:%i' "$sky_home")" = "$sky_home_identity"
```

`sky service install`은 기존 plist의 `/opt/homebrew/bin/skyd`를 `~/.local/bin/skyd`로 바꾸면서 같은 Sky home과 LaunchAgent label을 유지합니다. 마지막 `stat` 비교는 마이그레이션 전후 Sky home이 같은 directory인지 확인합니다.

## 외부 cron에서 내장 스케줄러로 전환

현재 `skyd`는 memory(`*/5 * * * *`, `Asia/Seoul`)와 dream(`0 2 * * *`, `Asia/Seoul`) 스케줄러를 모두 내장하고 있습니다. 외부 crontab에서 `sky memory` 또는 `sky dream`을 실행하던 환경이라면 데몬을 중지한 상태에서 Sky cron 항목을 백업·제거한 뒤 데몬을 시작합니다. 다른 cron 항목은 보존합니다. 외부 cron과 내장 스케줄러가 같은 작업을 동시에 실행하면 안 됩니다.

### 전환 절차

1. `sky stop`으로 데몬을 멈춘 상태에서 `crontab -l`을 확인하고 전체 crontab을 mode `0600`인 별도 파일에 백업합니다.
2. `crontab -e`에서 `sky memory`와 `sky dream` 항목만 제거합니다. 다른 사용자 cron 항목은 변경하지 않습니다.
3. `crontab -l`에 Sky maintenance 항목이 남아 있지 않은지 확인한 뒤 `sky start`로 데몬을 시작합니다.
4. 다음 5분 occurrence와 30초 tick 안에 `sky logs --json --follow`에서 `Scheduled memory operation submitted.` 레코드와 `operationId`를 확인하고, `sky operation watch <operation-id>`로 `succeeded` 완료를 검증합니다.
5. 첫 30초 tick 뒤 `maintenance-state.json`이 사용자 소유 regular file(`0600`)로 생성되고, 누락된 due date가 있으면 `Scheduled dream operation submitted.`와 `Dream maintenance watermark advanced.` 로그가 기록되는지 확인합니다.

### Rollback 절차

내장 스케줄러 실행을 검증하지 못했다면 다음 순서로 되돌립니다.

1. `sky stop`으로 데몬을 멈추고 종료를 확인합니다.
2. 내장 스케줄러가 없는 이전 빌드를 복원하되 아직 데몬을 시작하지 않습니다.
3. `crontab -e`에서 백업해 둔 Sky maintenance 항목만 복원합니다.
4. `crontab -l`을 확인한 뒤 이전 데몬을 시작합니다.
