# 운영과 문제 해결

[README](../README.md) · [설정](configuration.md) · [마이그레이션](migrations.md) · [제어 API](control-api.md)

## 상태 확인과 서비스 관리

아래 CLI 명령은 CLI 설치의 LaunchAgent를 관리합니다. `Sky.app`에 등록한 호스트는 [앱의 로컬 서비스 제어](macos.md#로컬-서비스-제어)를 사용합니다. 실행 중인 앱 서비스를 CLI로 변경하려 하면 `app_managed_service` 오류를 반환하며 자동 인계하지 않습니다.

```bash
sky status
sky service status
sky start
sky stop
sky restart
sky service uninstall
```

`sky status`는 LaunchAgent 설치·load 상태와 PID, control socket 도달 여부, runtime 상태, v1 호스트 리스너 주소·포트, product version과 backend·model을 보여줍니다. `sky start`, `sky stop`, `sky status`, `sky service install`, `sky service uninstall`은 `--json`을 지원합니다.

`sky service install`은 `~/Library/LaunchAgents/com.ty91.skyd.plist`를 생성하거나 PATH에서 해석된 `skyd` 실행 파일과 환경 계약에 맞게 reconcile하고 즉시 시작합니다. plist가 이미 같다면 실행 중인 데몬을 재시작하지 않습니다. `sky stop`은 등록을 보존한 채 job만 내리고, `sky service uninstall`은 plist만 제거하므로 settings, DB, transcript와 logs는 유지됩니다.

`skyd`는 detach하거나 PID 파일을 만들지 않으며 종료할 때까지 foreground에 머뭅니다. 설치 환경에서는 macOS 사용자 LaunchAgent(또는 `Sky.app`의 `SMAppService`)가 process lifecycle의 유일한 권위자입니다. `sky restart`는 진행 중인 에이전트 턴과 scheduler dispatch를 최대 120초 drain한 뒤 종료하고, launchd가 시작한 새 데몬이 startup 상태에 도달할 때까지 기다립니다. 데몬이 응답하지 않을 때는 자동으로 강제 교체하지 않으며, 사용자가 `sky restart --force`를 명시한 경우에만 `launchctl kickstart -k`를 사용합니다.

설정이 없거나 잘못된 경우에도 `skyd`는 종료되지 않고 `needs_configuration` 상태로 control interface와 호스트 API를 유지합니다. 에이전트 설정과 대화 실행 준비가 끝나면 runtime은 `ready`가 됩니다. `ready`는 모델 제공자에 대한 실제 요청 성공을 보장하지 않습니다.

`skyd --foreground`는 supervisor가 없으므로 control restart를 거부합니다. `sky status`의 `supervision` 항목에서 현재 데몬이 `launchd` 또는 `foreground`로 실행 중인지 확인할 수 있습니다.

LaunchAgent plist에는 `HOME`, PATH에서 해석된 `skyd` 디렉터리와 표준 시스템 경로로 구성한 `PATH`, override 사용 시 `SKY_HOME`, 명시적으로 활성화한 비밀 아닌 진단 플래그만 들어가며 Claude/provider credential은 복사하지 않습니다.

Foreground 실행은 다음과 같습니다.

```bash
skyd --foreground
skyd --foreground --host-port 4815
```

## Tailscale 접속과 기기 페어링

`skyd`는 기본적으로 `127.0.0.1`과 감지된 Tailscale IPv4(`100.64.0.0/10`) 인터페이스의 `4815` 포트에 바인딩합니다. 일반 LAN 인터페이스(`0.0.0.0`)에는 기본적으로 열지 않습니다.

- **Tailscale 직접 접속**: 같은 tailnet 안의 MacBook Air 또는 iPhone에서 `http://<tailscale-ip>:4815`로 접속합니다.
- **HTTPS (`tailscale serve`)**: 호스트에서 `tailscale serve --bg 4815`를 설정하면 `https://<magic-dns>`로 TLS 암호화 접속할 수 있습니다. 호스트가 Tailscale MagicDNS 이름을 감지하면 페어링 안내 주소에도 함께 표시됩니다.

원격 기기를 페어링하려면 호스트에서 일회용 페어링 코드를 발급합니다.

```bash
sky pair --label "MacBook Air"
sky pair --json
```

호스트 Mac의 `Sky.app` 호스트 시트에서도 **페어링 코드 생성**으로 QR 코드와 페어링 코드를 발급할 수 있습니다. 원격 클라이언트가 `POST /v1/pair`로 코드를 교환하면 기기별 bearer 토큰이 발급되어 Keychain에 저장됩니다.

페어링된 기기 목록 확인과 접근 폐기는 네이티브 앱의 운영 시트 또는 로컬 UDS(`/host/devices`)에서 수행합니다. 기기를 폐기하면 해당 기기의 활성 WebSocket 연결이 즉시 종료되고 이후 요청이 거부됩니다.

## iOS 푸시 알림

`skyd`는 에이전트 메시지가 확정되면 Apple Push Notification service(APNs)로 직접 알림을 보냅니다. 별도 릴레이 서버나 외부에서 들어오는 포트는 필요 없으며, 호스트에서 `api.push.apple.com`과 `api.sandbox.push.apple.com`의 443 포트로 나가는 연결만 필요합니다.

호스트에서 APNs 인증 키(`.p8`)를 한 번 등록합니다.

```bash
sky push configure --key-file AuthKey_XXXXXXXXXX.p8 --key-id XXXXXXXXXX --team-id XXXXXXXXXX
sky push status
sky push test
sky push remove
```

`--key-file -`는 표준 입력에서 키를 읽습니다. 키는 Sky home의 `push.json`에 mode `0600`으로 저장되며 데몬을 재시작하지 않아도 적용됩니다. iOS 앱은 호스트에 연결한 뒤 알림 권한을 요청하고, 연결할 때마다 기기 token을 등록합니다. `sky push test`는 데몬이 실행 중이고 등록된 기기가 있어야 합니다.

- **알림 대상**: 완료된 답변, 리마인더, 백그라운드 작업 완료, 주간 체크인, 답변 실패와 리마인더 실패를 알립니다. 사용자가 중단한 턴과 사이드챗 승격은 알리지 않습니다.
- **보고 있는 대화**: iOS 또는 macOS 앱에서 해당 대화를 보고 있으면 알림을 보류하고, 앱이 계속 응답하면 폐기합니다. 앱의 신호가 25초 동안 없거나 연결이 끊기면 보류한 알림을 보냅니다. macOS 앱은 최근 60초 안에 입력이 있을 때만 보고 있는 것으로 판단합니다.
- **내용**: 대화 제목과 본문 앞 160자가 Apple 서버를 거쳐 전달됩니다.
- **실패 처리**: 일시적인 오류는 최대 3회 재시도하고, APNs가 거부한 기기 token은 삭제합니다. 결과는 `sky logs`의 `push` scope에서 확인합니다.
- **해제**: 기기를 폐기하거나 앱에서 호스트 연결을 해제하면 token도 삭제됩니다.

Xcode로 설치한 앱은 sandbox, TestFlight와 App Store 앱은 production 환경을 사용하며 앱이 자동으로 판별합니다.

## 설치와 업데이트

설치 스크립트는 최신 release의 Apple Silicon macOS artifact와 checksum을 내려받아 검증한 뒤 `~/.local/bin/sky`와 같은 executable을 가리키는 `~/.local/bin/skyd` symlink를 설치합니다. `~/.local/bin`이 PATH에 없으면 추가 방법을 출력합니다. LaunchAgent는 `sky service install`이 소유합니다.

```bash
sky update
```

`sky update`는 최신 release와 현재 version을 비교하고 checksum과 architecture를 검증한 뒤 executable을 원자적으로 교체하고 데몬을 재시작합니다. 이미 최신이면 파일이나 데몬을 바꾸지 않습니다. 검증이나 재시작이 실패하면 기존 executable과 데몬을 보존하거나 복원합니다.

### 앱 업데이트

`Sky.app`은 실행할 때, 1시간마다, 그리고 앱을 다시 활성화했을 때 최신 정식 release를 확인합니다. 이 Mac이나 연결된 호스트가 오래된 version이면 사이드바 하단에 업데이트가 표시됩니다. 여기서 **모두 업데이트**를 누르면 각 Mac이 GitHub Release에서 앱을 직접 내려받아 설치합니다.

- 원격 호스트를 동시에 먼저 업데이트하고, 모두 끝나면 이 Mac을 마지막에 업데이트한 뒤 앱을 다시 엽니다. 실패한 호스트가 있어도 나머지는 계속 진행합니다.
- 각 Mac은 checksum, Developer ID 서명과 Team ID, bundle ID, version을 검증한 뒤 앱 번들을 통째로 교체합니다. 교체 전에 실패하면 기존 앱을 그대로 두고, 교체가 실패하면 되돌립니다.
- 호스트는 진행 중인 작업을 최대 120초 기다린 뒤 다시 시작합니다. 새 version으로 다시 연결되어야 완료로 표시합니다.
- 원격 호스트의 `Sky.app` 창은 열려 있지 않아도 됩니다. 열려 있으면 새 version으로 다시 열립니다.
- 앱과 내장 호스트의 version이 다르면 앱이 호스트를 다시 시작해 맞춥니다.

| 표시 | 조치 |
| --- | --- |
| 직접 업데이트 필요 | 원격 업데이트를 지원하지 않는 설치입니다. CLI 설치는 해당 Mac에서 `sky update`를, 앱은 최신 ZIP 설치를 사용합니다. |
| 연결 안 됨 | 해당 Mac의 전원과 Tailscale 연결을 확인합니다. |
| 다시 연결 필요 | 기기 연결이 해제되었습니다. 다시 페어링합니다. |
| 앱이 설치된 폴더에 쓸 수 없습니다 | 로그인 사용자가 앱 폴더에 쓸 수 있는지 확인합니다. |

실패 원인은 해당 호스트의 `sky logs`에서 `app-update` 항목으로 확인합니다.

### 데이터베이스 백업과 복원

대화 데이터베이스의 schema를 올리기 직전에 `~/.sky/sky.db.schema-<이전 schema>.backup`을 만듭니다. 이전 version은 더 높은 schema를 열 수 없으므로, 되돌릴 때는 호스트를 중지하고 현재 `sky.db`, `sky.db-wal`, `sky.db-shm`을 다른 곳으로 옮긴 뒤 백업을 `sky.db`로 복사하고 이전 앱을 설치합니다. 백업 이후의 대화는 복원되지 않습니다.

기존 Slack DM 대화 가져오기, Homebrew 설치와 외부 cron 전환은 [마이그레이션](migrations.md)을 참고하세요.

## 문제 진단

`sky doctor`는 하나의 구조화된 check 목록에서 사람용 출력과 `--json` 출력을 만듭니다. 각 check는 안정적인 `id`, `pass`/`warn`/`fail` status, summary, 선택적 detail과 remediation을 가집니다. 설치된 Sky runtime/version과 PATH의 `skyd` executable, LaunchAgent, control socket, daemon runtime 상태, 최근 stable error code, 설정·credential metadata, managed path의 owner/mode/type, SQLite sidecar, workspace와 네 prompt file을 검사합니다.

`installation.drift`는 CLI와 실행 중인 데몬의 version 차이를 확인합니다. 실패하면 `sky restart`로 데몬을 갱신합니다.

```bash
sky doctor
sky doctor --json
```

데몬이 응답하면 CLI는 `GET /diagnostics`를 사용해 active runtime과 disk configuration의 차이까지 확인합니다. control socket에 연결할 수 없으면 같은 diagnostics module의 read-only local fallback이 service, Sky home, configuration metadata와 workspace를 검사합니다. fallback은 directory를 만들거나 mode를 바꾸거나 migration을 실행하지 않으며, runtime-only check는 실패 대신 `warn`과 unavailable detail로 표시합니다.

Exit code는 다음과 같습니다.

- `0`: fail이 없음. warning은 있을 수 있습니다.
- `1`: 하나 이상의 check가 fail입니다.
- `2`: daemon diagnostics 자체의 내부 오류 등으로 진단을 완료하지 못했습니다.

Doctor는 secret 값·길이, 대화 메시지, prompt 또는 transcript 내용을 출력하지 않습니다. remediation도 `chmod`, 삭제, migration을 자동 실행하지 않고 검토할 명령과 위험만 안내합니다. 기본 doctor는 local backend 설정과 데몬 상태만 읽으며 비용이 생기는 agent turn을 실행하지 않습니다.

`sky doctor --json`은 `schemaVersion`, `mode`(`daemon`/`local-fallback`), `overall`과 check 배열을 반환합니다.

## 로그

```bash
sky logs
sky logs --json
sky logs --follow
sky logs --cursor <cursor> --limit 500
```

데몬이 살아 있으면 CLI는 `GET /logs` history와 `GET /logs/stream` live stream을 사용합니다. 각 app log record의 cursor는 daemon instance ID와 process-local sequence로 구성됩니다. follow stream이 끊기고 LaunchAgent job이 계속 loaded 상태면 마지막 cursor로 새 control socket에 재접속합니다. job이 unload되면 rotation archive까지 마지막 record를 읽고 종료합니다.

데몬 control socket에 연결할 수 없으면 Sky home의 `logs/skyd.jsonl`과 최대 5개 archive, `logs/launchd.stderr.log`를 read-only fallback으로 조회합니다. `--json`은 record 하나당 JSON 한 줄을 출력합니다. 외부 `tail` process는 사용하지 않습니다.

`skyd` structured app log는 Sky home의 `logs/skyd.jsonl`에 기록되며 10 MiB 단위, archive 5개로 rotation됩니다.

LaunchAgent가 daemon entrypoint를 시작하지 못한 오류는 Sky home의 `logs/launchd.stderr.log`에 남으며 daemon down 상태의 `sky logs` fallback에 포함됩니다.

structured app log에는 대화 메시지 본문, agent prompt, token을 기록하지 않고 operation 종류/상태와 안전한 데몬 진단만 기록합니다.

### Claude SDK 진단

Claude query의 진행 단계는 `claude-query` scope에 기록됩니다. 첫 SDK 응답이 지연되면 제한된 shell·locale·TTY metadata를 포함한 warning이 남습니다. Prompt, 메시지 본문, token과 전체 환경은 구조화 로그에 기록하지 않습니다.

SDK raw stderr/debug는 기본 비활성입니다. LaunchAgent 조사 때만 `SKY_CLAUDE_DIAGNOSTICS=1 sky service install`로 활성화할 수 있으며 Sky home의 `logs/claude-agent-sdk.debug.log`를 mode `0600`, 데몬 실행당 최대 10 MiB로 기록합니다. raw debug에는 민감한 실행 정보가 포함될 수 있으므로 공유하지 말고 조사 후 플래그 없이 `sky service install`을 다시 실행해 비활성화합니다.

## L1-L4 메모리, dream과 reflection

`sky memory`, `sky dream`, `sky reflect`는 CLI 안에서 agent runtime을 만들지 않고 실행 중인 데몬에 operation을 요청합니다. CLI는 operation ID를 첫 줄에 출력하고 기본적으로 완료까지 event stream을 지켜봅니다. `Ctrl-C`는 operation을 취소하지 않고 화면만 분리합니다. 처음부터 기다리지 않으려면 `--detach`를 사용합니다.

```bash
sky memory --detach
sky dream --date 2026-08-01 --step digest
sky reflect --period weekly
sky operation status <operation-id> --json
sky operation watch <operation-id>
```

메모리 계층은 SQLite `sky.db`의 `conversation_messages` + FTS5를 단일 L1 원천으로 삼아 4계층으로 동작합니다.

- **L1 (Raw Archive & FTS5)**: `sky.db`의 영구 메시지 이력과 한국어·영어 FTS5 인덱스. 에이전트가 `list_conversations`, `list_segments`, `search_history`, `read_history_window` 도구로 메인·사이드챗(아카이브 포함)과 세그먼트 요약을 직접 조회합니다.
- **L2 (Working State & Segment Handoff)**: `memory_policy = 'include'` 대화(메인 스레드 및 기억 포함 사이드챗)에 새 메시지가 쌓인 뒤 메인 스레드가 10분 이상 유휴 상태이거나 세그먼트 롤오버가 일어날 때 실행되어 `memory/_working.md`(Open Loops·Active Handoff·Decision Ledger)와 세그먼트 핸드오프 요약을 갱신합니다.
- **L3 (Dream)**: 매일 `02:00` (`Asia/Seoul`)에 세그먼트 단위 Map(`digest`) → 일간 요약·지식 갱신(`synthesize`) → 모순 점검 및 `MEMORY.md` 6KB 정제(`tidy`) 3단계로 실행합니다.
- **L4 (Reflection)**: 매주 월요일 `03:00` (`weekly`)과 매월 1일 `03:30` (`monthly`)에 다일간 패턴·장기 미해결 안건·볼트 정리를 수행해 `memory/episodes/weekly/`, `monthly/`를 작성합니다. 주간 회고에 체크인 메시지가 있으면 메인 스레드에 프로액티브로 전달됩니다.

maintenance operation(`memory`, `dream`, `reflection`)은 합쳐서 한 번에 하나만 실행됩니다. 이미 실행 중이면 새 요청은 active operation ID와 함께 거부됩니다. 완료 record는 최대 100개이면서 완료 후 24시간 이내인 것만, event는 operation당 최근 1,000개만 데몬 메모리에 남습니다. 데몬을 재시작하면 operation registry는 복원되지 않습니다.

Dream과 reflection의 각 실행이 `succeeded`가 된 뒤에만 Sky home의 `maintenance-state.json` watermark가 원자적으로 전진합니다. 이 private state는 versioned JSON document이며 mode `0600`인 regular file이어야 합니다. 실패, timeout 또는 active-operation 충돌은 watermark를 전진시키지 않고 5분 cooldown 뒤 재시도합니다.

외부 cron을 사용하던 설치는 [전환과 rollback 절차](migrations.md#외부-cron에서-내장-스케줄러로-전환)를 따릅니다. 외부 cron과 내장 스케줄러가 같은 작업을 동시에 실행하면 안 됩니다.

## 예약 리마인더와 프로액티브 깔때기

예약된 리마인더는 Sky home의 `sky.db`에 저장되며 데몬의 30초 ticker가 실행합니다. 모든 예약 리마인더는 기본적으로 싱글톤 메인 스레드(`threadStrategy: "main"`)로 전달됩니다.

- **`deliveryMode: "direct"`**: LLM 호출 없이(0토큰) 예약 텍스트를 메인 스레드에 프로액티브 메시지로 기록하고 `main_pending_deltas`에 적재합니다.
- **`deliveryMode: "agent"`**: 메인 세션을 건드리지 않는 격리된 워커 세션에서 점검·브리핑을 수행합니다. 전달할 내용이 없으면 `NOTHING_NEW` 또는 `SKIP`으로 조용히 종료하며, 알릴 내용이 있을 때만 메인 스레드에 결과를 기록하고 `main_pending_deltas`에 브리지를 남겨 사용자가 바로 이어서 답장할 수 있게 합니다.
- 일회성 리마인더의 실행 실패는 60초 간격으로 최대 3회 시도하며, 반복 예약은 실패를 기록한 뒤 다음 회차로 넘어갑니다.
- 예약 목록 조회와 취소는 에이전트 도구(`list_scheduled`, `cancel_scheduled`) 또는 네이티브 앱의 `예약 · 루틴` 화면에서 수행할 수 있습니다.
