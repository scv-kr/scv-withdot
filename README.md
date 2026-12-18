# scv-withdot

로컬 `agy` stdio 클라이언트와 원격 **Dot**을 연결하는 독립 실행형 TypeScript MCP 서버입니다.

```text
agy (stdio MCP)
  └─ scv-withdot (127.0.0.1:18788)
       ├─ HTTPS 엔드포인트 (/mcp, OAuth PKCE)     ──▶ Dot 커스텀 MCP 커넥터
       └─ MCP Events (task.dispatched webhook)    ──▶ Dot 자동 wake 구독
```

- `agy`가 서버 프로세스 수명을 관리합니다.
- Dot은 Streamable HTTP(OAuth 2.0 + PKCE, JSON 응답)로 연결되며 `events/subscribe`로 `task.dispatched` 웹훅을 구독해 자동으로 깨어납니다.
- 기본 포트가 `18788`이므로 `scv-withgemini`(`18787`)와 같은 머신에서 동시에 실행할 수 있습니다.

## 요구 사항 및 설치 (Linux)

Install Node.js 22.13+, npm, Git and either Codex or `agy` on your `PATH`. `cloudflared`는 Quick Tunnel 또는 Cloudflare Named Tunnel을 사용할 때만 필요합니다.

### Install or upgrade to v0.1.2

This release stores subscriptions and events in SQLite, waits for CLI webhook delivery and reports unclaimed tasks and subscription expiry. Stop older clients before opening the event store. Run `scv-withdot setup` or `scv-withdot --help` for offline guidance.

Use the [prebuilt release](https://github.com/scv-kr/scv-withdot/releases/tag/v0.1.2) with npm 12. Choose one stdio client. The first command checks local subscription status without starting a tunnel.

```sh
pkg=https://github.com/scv-kr/scv-withdot/releases/download/v0.1.2/scv-withdot-0.1.2.tgz
npx --yes --allow-remote=root --package="$pkg" scv-withdot events status

# Codex
codex mcp add scv-withdot -- npx --yes --allow-remote=root --package="$pkg" scv-withdot

# agy
agy mcp add scv-withdot npx --yes --allow-remote=root --package="$pkg" scv-withdot
```

For an existing installation, update the version in both parts of the package URL in your client configuration. If the client uses a globally installed executable, run `npm install -g --allow-remote=root "$pkg"` instead. Preserve existing environment settings, especially `DOT_LOCAL_PORT` and `DOT_PUBLIC_ORIGIN`. Restart the client and refresh Dot's tool list. Create a new managed task to use fetch.

### Build from GitHub with npx

The Git install builds TypeScript through `prepare`. With npm 12.2.0, the command-scoped `--allow-git=root` flag permits the direct Git dependency when npm reports `EALLOWGIT`.

```sh
npx --yes --allow-git=root github:scv-kr/scv-withdot events status
agy mcp add scv-withdot npx --yes --allow-git=root github:scv-kr/scv-withdot
```

For reproducible installs, append `#<full-commit-sha>` to the GitHub package spec in both commands. Use a trusted revision because installation executes its build script.

### Build from a local checkout

```sh
npm ci
npm test
agy mcp add scv-withdot node "$PWD/dist/index.js"
```

사용자당 하나의 인스턴스만 실행하세요. HTTP 서버는 기본적으로 `127.0.0.1:18788`에 바인딩됩니다(`DOT_LOCAL_PORT`로 변경 가능).

## 연결 방식 선택

| 방식 | 적합한 용도 | 설정 | 재시작 후 유지 |
| --- | --- | --- | --- |
| **방식 A: Quick Tunnel** (기본값) | 도메인 없이 빠른 초기 테스트 | 추가 설정 없음 | 아니요 — 재시작마다 URL과 OAuth 초기화 |
| **방식 B: 고정 도메인** (권장) | 재등록 없이 일상적으로 사용 | `DOT_PUBLIC_ORIGIN` 설정 + `127.0.0.1:18788`로 HTTPS 포워딩 | 예 — URL 고정, `oauth.json`·`subscriptions.json` 영구 저장 |

### 방식 B: 고정 도메인 + 영구 OAuth (권장) — Cloudflare Tunnel

1. Cloudflare Named Tunnel(또는 기존 TLS 리버스 프록시)로 `https://dot.example.com` → `http://127.0.0.1:18788`을 포워딩합니다:
   ```yaml
   ingress:
     - hostname: dot.example.com
       service: http://127.0.0.1:18788
     - service: http_status:404
   ```
2. `scv-withdot` MCP 서버 환경 변수에 `DOT_PUBLIC_ORIGIN=https://dot.example.com`(`/mcp` 제외)을 설정하고 `agy`를 재시작합니다.

## 1단계: Dot 커스텀 커넥터 연결 및 `task.dispatched` 구독

1. 서버 시작 후 `~/.scv-withdot/connection.json`에서 `url`(`.../mcp`)과 `approvalKey`를 확인합니다(`approvalKey`는 채팅에 붙여넣지 마세요).
2. Dot 앱에서 커스텀 MCP 서버로 `url`을 추가하고 OAuth 승인 페이지에서 `approvalKey`를 입력해 승인합니다.
3. 연결이 완료되면 Dot 채팅에 아래 안내를 전달해 `task.dispatched` 웹훅을 구독시킵니다:

> 연결된 `dot-workspace` MCP 서버의 `task.dispatched` 이벤트를 `events/subscribe` (webhook)로 구독하고 만료(`refreshBefore`) 전에 갱신해 주세요.
> 1. `task.dispatched` 이벤트를 받으면 즉시 `get_assignment`를 호출합니다.
> 2. 반환된 `task`가 `null`이면 종료합니다.
> 3. `task`가 있으면 `task.id`를 `task_id`로 넘겨 `task.instructions`(및 `rules`)대로 수행하고 매 응답의 `owner_updates`를 확인합니다.
> 4. 완료 시 `submit_result`로 결과를 제출합니다.

4. 구독 등록 여부는 로컬 CLI로 확인할 수 있습니다:
   ```sh
   scv-withdot events status
   ```

## 2단계: 작업 할당

`agy`에서 `task_create`를 호출합니다:

```json
{
  "assistant": "dot",
  "kind": "review",
  "workspace": "/absolute/path/to/repository",
  "instructions": "README를 검토하고 개선점을 요약해 주세요."
}
```

## 설정 및 로컬 파일

| 환경 변수 | 기본값 | 설명 |
| --- | --- | --- |
| `DOT_LOCAL_PORT` | `18788` | 로컬 HTTP 서버의 `127.0.0.1` 루프백 포트 |
| `DOT_PUBLIC_ORIGIN` | _(미설정)_ | 고정 `https://host` origin. 설정 시 Quick Tunnel을 건너뛰고 `oauth.json` 영구 저장 활성화 |
| `DOT_LOCK_REGISTRATION` | _(꺼짐)_ | `1` 또는 `true`로 설정 시 신규 `/register` 차단(페어링 완료 후 권장) |
| `DOT_ALLOW_CHECKS` | _(꺼짐)_ | `1` 또는 `true`로 설정 시 원격 `run_check` 도구 노출(기본 꺼짐) |
| `DOT_ALLOW_SHELL` | _(꺼짐)_ | `1` 또는 `true`로 설정 시 원격 `run_command` 셸 도구 노출(기본 꺼짐) |

모든 런타임 상태는 `~/.scv-withdot/`(`0700`)에 저장됩니다:
`connection.json`, `oauth.json`, `events.sqlite`, `tasks.sqlite` (`0600`).

### Event storage and delivery checks

Stop the previous server and CLI before upgrading. The first event operation imports `subscriptions.json` into `events.sqlite` in a single transaction. It leaves the private JSON file untouched as a rollback snapshot. Older versions cannot see later changes to subscriptions or event history. Keep both files private. The server and CLI share the latest 500 events and a single cursor.

- `scv-withdot events status` reports `no_active_subscription` or `renew_within_24h` when action is needed. Check `refreshBefore` and `renewed_at` for each active subscription. A null renewal time means no renewal has been recorded since migration or initial registration. Dot must renew through `events/subscribe`. The maximum lifetime is seven days.
- `task wake ID` and `task send ID MESSAGE` wait for delivery. Exit code 0 means at least one webhook accepted the event. Exit code 2 means delivery failed. A sent message is already stored, so retry with `task wake ID` to avoid duplicating it. MCP calls continue to queue delivery asynchronously.
- `task status ID`, `task_get` and `task_list` show `unclaimed_secs` after delivery. At five minutes `stale_wake` becomes true. The CLI list marks these tasks as unclaimed. The first acceptance records `accepted_at` and, when delivery was confirmed first, `delivery_to_claim_ms`. Check the final task result to verify completion. These indicators do not trigger automatic retries.

### Task database upgrade

Before upgrading, stop the server and CLI clients and back up `~/.scv-withdot/tasks.sqlite` privately. The first task database open migrates existing jobs, messages and activity in one transaction. Use matching server and CLI versions. To roll back, stop all clients and restore the pre-upgrade backup with the previous version. The backup excludes later writes.

### Efficient task reads

Use `task_list` with `{"state":"active","summary":true,"limit":10}` to read the latest ten active jobs in chronological order. For `task_get`, set `compact: true` to keep metadata only under `task`. Pass the returned `next_cursor` unchanged as `after` for subsequent reads. Activity uses UTF-8 byte offsets and messages are paged in groups of up to 32. Continue while `more` is true.

## 인터페이스

- **`agy` 도구 (stdio):** `task_create`, `task_list`, `task_get`, `task_wait`, `task_send`, `task_wake`, `task_cancel`, `session`
- **Dot 도구 (원격 `/mcp`):** `get_assignment`, `list_dir`, `glob_files`, `search_files`, `read_files`, `git`, `write_file`, `edit_file`, `post_message`, `submit_result` (옵트인: `run_check`, `run_command`)
- **Dot MCP Events RPC:** `server/discover`, `events/list`, `events/subscribe`, `events/unsubscribe`, `events/poll`
- **로컬 CLI:** `task` (`list`/`status`/`result`/`send`/`wake`/`cancel`/`watch`), `check` (`set`/`list`/`remove`), `rules` (`show`/`set`), `events status`

### Refresh a managed Git checkout

For a project with an origin, leave `workspace_exact` unset to work in `.scv-withdot/dot`. Each new task fetches branches through the persistent bare mirror at `.scv-withdot/mirror.git`. A clean checkout can fast-forward to its upstream. Local edits, diverged history, missing upstreams and fetch failures leave the checkout in place. Check the first activity entry before reviewing a task that needs the latest commit.

During an accepted task, Dot can call `git` with `{"task_id":"<id>","action":"fetch"}` to refresh `origin/*` without changing the current branch or files. The server uses the project's origin and checks the local configuration of both repositories. Use HTTPS, SSH or a local path. Fetch requires a task created as managed by this version. Tasks created with `workspace_exact: true` skip automatic refresh and cannot request a fetch.

## 워크스페이스 및 보안

- 원격 `origin`이 있는 저장소에서는 `workspace_exact: false`(기본값, `.scv-withdot/dot` 분리 체크아웃)를 권장합니다.
- 경로 탐색(`..`), 심볼릭 링크, 하드 링크, 민감 파일(`.git`, `.env*`, `.ssh`, `.npmrc`, `.scv-withdot`, `.scv-codegraph`, `.aws`, `.gnupg`, `.netrc`, `.pypirc`, `id_rsa*`, `id_ed25519*`, `*client_secret*.json`, `*.pem`, `*.key`)을 차단합니다.
- `/approve`는 `timingSafeEqual`과 5분당 10회 실패 제한(`429`)이 적용되며, `/register`·`/approve`·`/mcp` 인증 실패 및 도구 호출은 `[audit]` 로그로 기록됩니다.
- Cloudflare 대시보드(**Security → WAF → Rate limiting rules**)에서 `/register`, `/approve`, `/token`에 IP당 분당 5~10회 제한을 추가하는 것을 권장합니다.
