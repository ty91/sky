# 제어 API 참고

[README](../README.md) · [운영](operations.md) · [설정](configuration.md) · [개발](development.md)

이 문서는 CLI, macOS 로컬 호스트 앱, 원격 Apple 클라이언트가 `skyd`와 통신할 때 사용하는 주요 계약을 정리합니다. 전체 구현은 [UDS adapter](../apps/sky/src/skyd/control-uds.ts), [v1 HTTP adapter](../apps/sky/src/skyd/host-http.ts), [v1 WebSocket handler](../apps/sky/src/skyd/host-ws.ts), 공유 타입은 [host-types](../apps/sky/src/skyd/host-types.ts)를 참고하세요.

## 로컬 control socket (UDS)

`skyd`는 Sky home의 `run/skyd.sock`에 HTTP/JSON 인터페이스를 제공합니다. 소켓은 현재 OS 사용자만 접근할 수 있도록 mode `0600`으로 유지합니다.

```bash
curl --unix-socket "${SKY_HOME:-$HOME/.sky}/run/skyd.sock" http://localhost/status
curl --unix-socket "${SKY_HOME:-$HOME/.sky}/run/skyd.sock" http://localhost/host/identity
```

### 상태·설정·진단·로그

| Endpoint | 계약 |
| --- | --- |
| `GET /status` | Daemon instance, supervision·runtime·host 리스너 상태, uptime, backend·model, 활성 작업 수, 최근 오류 code |
| `GET /configuration` | 설정과 credential metadata, `activeRevision`, `restartRequired`로 저장 상태와 실행 상태 구분 |
| `PATCH /configuration` | `expectedRevision` 기반 낙관적 잠금으로 다음 실행 설정 갱신 |
| `PUT /secrets/:name` | 저장 secret 등록·교체 |
| `DELETE /secrets/:name` | 저장 secret 삭제 |
| `GET /diagnostics` | 안정적인 check ID와 `pass`·`warn`·`fail`, summary 및 선택적인 detail·remediation |
| `POST /restart` | Graceful restart 요청 (`202 Accepted`) |
| `GET /logs` | Structured log history (`cursor`, `limit`) |
| `GET /logs/stream` | Live log stream (`application/x-ndjson`) |

### 호스트 식별과 기기 페어링 (UDS 전용)

| Endpoint | 계약 |
| --- | --- |
| `GET /host/identity` | 호스트 프로토콜 버전, `hostId`, `hostname`, `productVersion`, `port`, Tailscale IP 및 MagicDNS 정보 |
| `POST /host/local-token` | 로컬 `Sky.app`용 bearer 토큰 발급 (`201 Created`, 선택적 `name`) |
| `POST /host/pairing-codes` | 원격 클라이언트용 일회용 페어링 코드 발급 (`201 Created`, 선택적 `label`) |
| `GET /host/devices` | 페어링된 기기 목록 조회 |
| `DELETE /host/devices/:id` | 특정 기기의 인증 토큰 폐기 및 활성 WebSocket 연결 해제 |

### Maintenance operation (UDS)

- `POST /operations`: `{"type":"memory"}`, `{"type":"dream","date":"YYYY-MM-DD","step":"digest|synthesize|tidy"}`, 또는 `{"type":"reflection","period":"weekly|monthly","targetKey":"YYYY-Www|YYYY-MM"}`를 받아 `202`와 operation ID를 반환합니다.
- `GET /operations/:id`: 상태, 입력, 시각, 결과 또는 오류 코드를 반환합니다.
- `GET /operations/:id/events`: 완료될 때까지 `application/x-ndjson` event stream을 반환합니다.

설정 파일의 물리 형식은 public interface가 아닙니다. 설정 변경과 secret의 유지·교체·삭제 규칙은 [설정 문서](configuration.md)를 따릅니다.

## v1 네트워크 호스트 API

`skyd`는 네이티브 macOS·iOS 클라이언트를 위해 HTTP/WebSocket 호스트 서버를 실행합니다.

- **바인딩 정책**: 명시적 호스트 지정이 없으면 `127.0.0.1`과 감지된 Tailscale IPv4(`100.64.0.0/10`) 인터페이스에만 바인딩합니다. 기본 포트는 `4815`이며 `skyd --foreground --host-port <port>`로 재정의할 수 있습니다.
- **전송 계층**: Tailscale tailnet 내부에서는 `http://<tailscale-ip>:4815`로 직접 접속하거나, 호스트에서 `tailscale serve`를 구성해 `https://<magic-dns>`로 접속할 수 있습니다.
- **응답 헤더**: 모든 JSON 응답에 `x-content-type-options: nosniff`와 `cache-control: no-store`를 설정합니다.

### HTTP endpoints

| Endpoint | 인증 | 계약 |
| --- | --- | --- |
| `GET /v1/identity` | 없음 | 호스트 식별 정보(`protocolVersion`, `hostId`, `hostname`, `productVersion`, `port`, `tailscaleIps`, `magicDnsName`) |
| `POST /v1/pair` | 없음 (일회용 코드) | `{ code, deviceName, platform }`으로 일회용 페어링 코드를 기기별 bearer 토큰으로 교환 (`201 Created`) |
| `GET /v1/status` | `Authorization: Bearer <token>` | 현재 데몬 상태 스냅샷 |
| `GET /v1/update` | `Authorization: Bearer <token>` | 앱 업데이트 상태 (`supported`, `currentVersion`, `state`, `targetVersion`, `error`, `activeWorkCount`). `state`는 `idle`, `downloading`, `verifying`, `installing`, `restarting`, `failed` 중 하나 |
| `POST /v1/update` | `Authorization: Bearer <token>` | `{ version }`의 공개 release로 `Sky.app`을 교체하고 재시작 (`202 Accepted`). 완료는 재시작 후 `currentVersion`으로 확인. 다른 version을 업데이트 중이거나, 더 높은 version이 아니거나, 지원하지 않는 설치이면 `409` |
| `GET /v1/conversations/:id/messages` | `Authorization: Bearer <token>` | 대화 메시지 페이지네이션 조회 (`beforeSeq`, `afterSeq`, `limit`) 및 첨부 메타데이터 포함 |
| `POST /v1/attachments` | `Authorization: Bearer <token>` | 첨부 파일 업로드 (최대 25 MiB). JSON(`conversationId`, `filename`, `mimeType`, `dataBase64`) 또는 raw body + `x-sky-conversation-id`, `x-sky-filename` 헤더 지원 (`201 Created`) |
| `GET /v1/attachments/:id` | `Authorization: Bearer <token>` | 저장된 첨부 파일 바이너리 다운로드 |

### WebSocket (`/v1/ws`)

클라이언트는 `Authorization: Bearer <token>` 헤더(또는 `?token=<token>` 쿼리 파라미터)로 `/v1/ws`에 업그레이드합니다. 연결 직후 서버는 `hello` 프레임(`protocolVersion`, `hostId`, `hostname`, `productVersion`, `deviceId`, `latestSeq`)을 전송합니다.

#### 2단계 구독 모델과 로그 스트림

- **Shell 구독 (`subscribe_shell`)**: 연결 직후 싱글톤 메인 대화(`mainConversation`), 사이드챗 목록(`sideChats`), 백그라운드 작업 목록(`activeTasks`), 데몬 상태, 예약 작업 스냅샷(`shell_snapshot`)을 받고, 이후 대화 생성·수정·삭제, 턴 시작·완료·중단·실패, 백그라운드 작업 갱신(`task_updated`), 예약 작업 변경(`shell_event`)을 실시간 수신합니다.
- **Thread 구독 (`subscribe_thread` / `unsubscribe_thread`)**: 열린 대화(`conversationId`, 선택적 `afterSeq`, `limit`)의 메시지·활성 턴·대기 큐 스냅샷(`thread_snapshot`)을 받고, 해당 대화의 메시지 생성·갱신, `text_delta`, `tool_activity`, 큐·턴 상태 이벤트(`thread_event`)만 수신합니다. 클라이언트는 메인 스레드와 사이드챗을 동시에 구독할 수 있습니다.
- **로그 구독 (`subscribe_logs` / `unsubscribe_logs`)**: 구조화 로그 이력(`logs_snapshot`)을 받은 뒤 새 로그(`log_record`)를 스트리밍합니다. cursor가 만료된 경우 최신 이력으로 복구하며 `expired: true`를 표시합니다.
- **Keepalive**: 클라이언트의 `ping`에 서버가 `pong`과 `serverTime`으로 응답합니다.

#### 명령 프레임 (`command`)

클라이언트는 `{ type: "command", requestId, command, payload }`를 전송하고 서버는 `{ type: "command_result", requestId, ok, result | error }`로 응답합니다.

| 분류 | 지원 명령 |
| --- | --- |
| 메인·사이드챗·메시지 | `create_side_chat`, `create_conversation`, `send_message`, `update_queued_message`, `cancel_queued_message`, `promote_queued_message`, `abort_turn`, `update_conversation`, `delete_conversation`, `mark_read`, `promote_side_chat`, `rollover_main_segment`, `search_messages` |
| 기억·백그라운드 작업 | `get_memory_overview`, `get_memory_file`, `list_background_tasks`, `cancel_background_task` |
| 상태·설정·시크릿 | `get_status`, `get_configuration`, `patch_configuration`, `set_secret`, `delete_secret`, `get_prompts`, `get_diagnostics`, `request_restart`, `get_logs` |
| 예약 작업 | `list_scheduled_jobs`, `cancel_scheduled_job` |
| 기기·페어링 | `list_devices`, `revoke_device`, `create_pairing_code` |
| 푸시 알림 | `register_push_token`, `unregister_push_token`, `set_presence` |

`register_push_token`은 `{ token, environment }`(`environment`는 `sandbox` 또는 `production`)로 연결된 기기의 APNs token을 저장합니다. `set_presence`는 `{ conversationIds, revision }`으로 사용자가 현재 보고 있는 대화를 알립니다. `revision`은 연결마다 증가해야 하며 이전 값은 무시됩니다(`accepted: false`). 상태는 25초 뒤 만료되므로 대화를 보는 동안 주기적으로 갱신합니다.

`send_message`는 선택적 `commandId`를 받아 네트워크 재전송 시 중복 실행을 방지합니다(`deduplicated: true`). 기기 토큰이 `revoke_device` 또는 UDS `DELETE /host/devices/:id`로 폐기되면 해당 기기의 활성 WebSocket 연결은 코드 `4001`(`device_revoked`)로 즉시 종료됩니다.
