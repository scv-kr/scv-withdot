# scv-withdot

**한국어** · [English](README.en.md)

Dot이 로컬 Git 프로젝트에서 검토와 수정을 수행하도록 연결하는 MCP 서버입니다. 로컬 클라이언트는 stdio로 작업을 맡기고, Dot은 MCP Events 알림을 받은 뒤 HTTPS로 작업을 가져옵니다.

## npx로 시작하기

Linux에서 Node.js 22.13 이상, npm, Git이 필요합니다. 아래 명령은 npm 12 기준입니다. GitHub에서 받은 소스를 설치 중에 빌드하므로 신뢰하는 저장소에만 Git 설치를 허용하세요.

```sh
npx --yes --allow-git=root github:scv-kr/scv-withdot setup
npx --yes --allow-git=root github:scv-kr/scv-withdot --help
```

두 명령은 서버를 시작하거나 설정을 저장하지 않습니다. 로컬 MCP 클라이언트에 다음과 같이 등록하세요. 서버 인수에는 `setup`을 넣지 않습니다.

```json
{
  "mcpServers": {
    "scv-withdot": {
      "command": "npx",
      "args": ["--yes", "--allow-git=root", "github:scv-kr/scv-withdot"]
    }
  }
}
```

Multiple clients share one HTTP server and tunnel. The last disconnect stops both. See [Multiple local clients](README.en.md#multiple-local-clients).

## Dot 연결하기

1. 기본 Quick Tunnel을 쓰려면 `cloudflared`를 설치하세요. 재시작하면 주소가 바뀝니다. 고정 주소를 쓰려면 HTTPS 도메인을 `http://127.0.0.1:18788`로 연결하고 서버 환경 변수에 `DOT_PUBLIC_ORIGIN=https://dot.example.com`을 지정하세요. 여기에 `/mcp`는 붙이지 않습니다. 포트가 겹치면 `DOT_LOCAL_PORT`와 터널 대상 포트를 함께 바꾸세요.
2. 로컬 클라이언트를 시작합니다. `~/.scv-withdot/connection.json`의 `url` 전체를 Dot 커넥터에 등록하세요. 이번에는 `/mcp`까지 포함합니다. OAuth 승인 화면의 콜백 호스트를 확인하고 `approvalKey`를 입력하세요. 키는 채팅에 공유하지 마세요.
3. Dot에 아래 지시를 전달하고 구독 상태를 확인하세요.

> MCP Events의 `task.dispatched`를 `events/subscribe` 웹훅으로 구독하고 `refreshBefore` 전에 갱신해 주세요. 이벤트가 오면 `get_assignment`를 호출하세요. 작업이 없으면 종료하고, 있으면 `task.id`를 `task_id`로 사용해 지시와 규칙을 따르세요. 매 응답에서 `owner_updates`를 확인하세요. `more` 또는 `more_owner_updates`가 참이면 `get_assignment`를 다시 호출하세요. `submit_result`로 결과를 제출한 뒤 `get_assignment`로 다음 작업을 확인하세요.

```sh
npx --yes --allow-git=root github:scv-kr/scv-withdot events status
```

구독은 최대 7일입니다. `warning`이 `no_active_subscription`이면 구독을 요청하고, `renew_within_24h`이면 만료 전에 갱신하세요. `renewed_at`은 마지막으로 확인된 갱신 시각입니다. 서버가 대신 갱신하지는 않습니다.

## 업데이트와 도구 갱신

On the first MCP start after all clients exit, the launcher checks the latest stable GitHub release. It verifies the SHA-256 digest of `scv-withdot-<version>.tgz` against the release asset metadata, installs it with npm scripts disabled, and checks `--help` before activation. The launcher uses the newest verified copy in `~/.scv-withdot/updates/` if it is newer than the base installation. The launcher waits up to 3 seconds for another updater to release its lock. On timeout or installation failure it keeps the previously available version. If the cached launcher fails to load before server initialization, the base installation starts. Once initialization begins, the launcher reports any startup failure without starting a second server. CLI commands do not initiate updates.

Install a launcher with this feature once. Global, npx and local builds use the same cache. To pin a version or test a local build, set `SCV_AUTO_UPDATE=0` in the MCP environment as well as selecting the desired revision. This skips both the release check and cached copies.

- **최신 main 사용** 위 설정은 서버가 새로 시작될 때 npx가 GitHub 기본 브랜치에서 패키지를 확인합니다. 변경 사항을 받으려면 모든 로컬 MCP 클라이언트를 재시작하세요. 실행 중인 서버에는 즉시 반영되지 않습니다.
- **버전 고정** 패키지 이름 뒤에 `#v0.1.9`이나 커밋 SHA를 붙이세요. `SCV_AUTO_UPDATE=0`을 함께 설정하세요.
- **도구 갱신** 도구 변경이 표시된 버전을 거쳐 업데이트하면 첫 서버 실행 때 stderr에 한 번 안내합니다. 안내가 보이면 Dot 커넥터를 다시 연결하고 새 대화를 시작하세요. 로그가 숨겨지면 `events status`의 `tool_refresh.last_notice`와 시각을 확인하세요. 마지막 안내는 재연결 후에도 기록으로 남습니다. 첫 실행은 비교 기준을 저장합니다. v0.1.0에서 올라온 경우에는 `git fetch`를 사용하기 전에 한 번 재연결하세요.

빌드된 v0.1.9을 바로 확인하려면 다음 명령을 사용하세요.

```sh
pkg=https://github.com/scv-kr/scv-withdot/releases/download/v0.1.9/scv-withdot-0.1.9.tgz
npx --yes --allow-remote=root --package="$pkg" scv-withdot --help
```

## 작업과 상태 확인

Start the MCP client and CLI in the project directory. The first startup assigns existing tasks to their projects. Set rules again in each project with `scv-withdot rules set`. See [project scope, moves and queue indicators](README.en.md#working-across-projects) and [file ranges, search and diffs](README.en.md#reading-files-and-diffs).

로컬 클라이언트에서 `task_create`에 다음 인수를 전달하세요.

```json
{"assistant":"dot","kind":"review","workspace":"/absolute/project","instructions":"최신 커밋을 검토해 주세요."}
```

기본 작업 공간은 `.scv-withdot/dot`입니다. 작업을 처음 수락할 때 `.scv-withdot/mirror.git`을 통해 원격 변경을 가져오고, 변경 사항이 없는 복제본만 fast-forward합니다. 로컬 수정, 브랜치 분기, upstream 누락, 가져오기 실패 여부는 작업 이력에서 확인하세요. 작업 중 `git`의 `fetch`는 파일을 건드리지 않고 `origin/*`만 갱신합니다. `workspace_exact: true`는 지정한 폴더를 직접 사용하며 자동 갱신과 수동 fetch를 모두 건너뜁니다. `edit` 작업은 해당 폴더에 쓸 수 있습니다.

| 확인할 내용 | 방법 |
| --- | --- |
| 최근 진행 중인 작업 | `task_list`에 `{"state":"active","summary":true,"limit":10}` 전달 |
| 알림과 수락 | `wake_delivered`는 웹훅 전달 성공입니다. `task_get`에서 `accepted_at`과 `delivery_to_claim_ms`를 확인하세요. 5분간 미수락이면 `stale_wake`가 참입니다. |
| 접수 | `task_create`, `task_wake` → `compact: true` → `task_id`, `state`, `wake` |
| 수락·재개 | `get_assignment` → `compact: true` → `known_task_id`, `message_limit` (1–32) → `more`, `more_owner_updates` |
| 추가 조회 | `task_get` → `updates_only: true`, `after: next_cursor`, `activity_limit: 1–500` → `task` (summary), `activity.lines`, `messages`, `more` |
| 진행 상황 | `task_get`에 `compact: true`를 지정하고 `next_cursor`를 다음 요청의 `after`로 전달하세요. 메시지는 최대 32개씩 반환됩니다. |
| 전달 실패 | CLI의 `task send`와 `task wake`는 전달 실패 시 종료 코드 2를 반환합니다. 메시지는 이미 저장되므로 `task wake ID`로만 재시도하세요. |

In the CLI, `task list --limit N` requires a positive integer. Omit the option to list all matching tasks. For `task watch ID --timeout-secs N`, use finite non-negative seconds without a unit suffix. The minimum wait is one second. Separate each option from its value with a space.

Call `task_wait` with `{"task_id":"…","timeout_secs":5}` to receive the state and result directly. Direct calls wait 10 seconds by default. Values from 31 to 600 seconds are capped at 30 seconds. Leave room for polling and transport latency below your client's RPC deadline. If `timed_out` is true, the job continues. To check progress, call `task_get` with `{"id":"…","compact":true}`. Omit `updates_only` to read the full `task.result` instead of the `result_head` preview.

MCP Tasks clients can send `{"name":"task_wait","arguments":{"task_id":"…"},"task":{}}` as `tools/call` parameters to receive a handle immediately. These waits default to 300 seconds and accept 0–600 seconds. Use the returned `task.taskId` for `tasks/get` and `tasks/result`.

## 권한과 데이터

`DOT_LOCK_REGISTRATION=1`은 새 OAuth 등록을 막습니다. `DOT_ALLOW_CHECKS=1`은 등록된 검사를, `DOT_ALLOW_SHELL=1`은 셸 명령을 편집 작업에 허용합니다. 모두 기본값은 꺼짐입니다. 환경 변수를 바꾸면 서버를 재시작하세요. 파일 도구는 민감한 경로와 링크를 제한하지만 셸 명령을 격리하지 않습니다. 신뢰하는 프로젝트에만 실행 권한을 켜세요. 감사 로그는 stderr로 출력됩니다.

업그레이드 전 서버와 CLI를 종료하고 `~/.scv-withdot/`을 안전하게 백업하세요. v0.1.2부터 최초 이벤트 작업에서 `subscriptions.json`을 `events.sqlite`로 한 번 가져옵니다. 기존 파일은 남지만 이후 변경은 반영되지 않습니다. 최신 이벤트 500건이 유지됩니다. 작업은 `tasks.sqlite`, 고정 주소의 OAuth 상태는 `oauth.json`에 저장됩니다. 이전 버전으로 복원하려면 모든 클라이언트를 종료하고 해당 시점의 백업을 사용하세요.

로컬 개발은 `npm ci`, `npm test` 후 `node dist/index.js`로 실행합니다. 릴리즈에서 Dot 도구 갱신이 필요할 때만 `package.json`의 `dotToolsChangedIn`을 해당 버전으로 바꾸세요.
