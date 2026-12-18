# scv-withdot

[한국어](README.md) · **English**

An MCP server for reviewing and editing local Git projects with Dot. Your local client assigns work over stdio. Dot receives a webhook through MCP Events and retrieves the assignment over HTTPS.

## Start with npx

On Linux, install Node.js 22.13 or later, npm and Git. The examples use npm 12. Installing from GitHub runs the project's build script, so allow Git installation only for a repository you trust.

```sh
npx --yes --allow-git=root github:scv-kr/scv-withdot setup
npx --yes --allow-git=root github:scv-kr/scv-withdot --help
```

These commands print the setup guide or help without starting the server or saving settings. Register the server in your local MCP client as shown below. Leave `setup` out of the server arguments.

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

## Multiple local clients

Local MCP clients under the same Linux home directory share one HTTP server and one tunnel. Each keeps its own stdio connection. Use the same package version, origin, port, and permission flags in all clients. Close all clients before upgrading or changing settings. The first client starts the shared service. Its environment supplies the tunnel and command execution settings.

Each client allows up to two seconds for pending webhook deliveries on shutdown. If delivery fails, check the task status before retrying with `task wake ID`. The last disconnect stops the service and tunnel and removes `connection.json`. The next Quick Tunnel gets a new URL.

The service tracks clients through `~/.scv-withdot/service.sock`. Keep this path within the Linux socket limit of 107 bytes. The files `startup.sqlite` and `service.sqlite` coordinate startup and service ownership. Their presence after shutdown is normal.

## Connect Dot

1. Install `cloudflared` for the default Quick Tunnel. Its URL changes on restart. For a stable address, forward an HTTPS domain to `http://127.0.0.1:18788` and set `DOT_PUBLIC_ORIGIN=https://dot.example.com` in the server environment. Omit `/mcp` here. If the port is busy, change both `DOT_LOCAL_PORT` and the tunnel destination.
2. Start the local client. Register the full `url` from `~/.scv-withdot/connection.json` in Dot, including `/mcp`. Verify the callback host on the OAuth approval page before entering the `approvalKey`. Keep the key out of chat.
3. Give Dot the following instructions and check the subscription status.

> Subscribe to the `task.dispatched` MCP event through `events/subscribe` in webhook mode. Renew before `refreshBefore`. When an event arrives, call `get_assignment`. Stop if no task is available. Otherwise, use `task.id` as `task_id`, follow the instructions and rules, and check `owner_updates` on every response. Repeat `get_assignment` while `more` or `more_owner_updates` is true. After `submit_result`, call `get_assignment` for the next task.

```sh
npx --yes --allow-git=root github:scv-kr/scv-withdot events status
```

Subscriptions last up to seven days. If `warning` is `no_active_subscription`, ask Dot to subscribe. If it is `renew_within_24h`, renew before expiry. The `renewed_at` field shows the last observed renewal. Dot handles renewal.

## Updates and tool refresh

On the first MCP start after all clients exit, the launcher checks the latest stable GitHub release. It verifies the SHA-256 digest of `scv-withdot-<version>.tgz` against the release asset metadata, installs it with npm scripts disabled, and checks `--help` before activation. The launcher uses the newest verified copy in `~/.scv-withdot/updates/` if it is newer than the base installation. The launcher waits up to 3 seconds for another updater to release its lock. On timeout or installation failure it keeps the previously available version. If the cached launcher fails to load before server initialization, the base installation starts. Once initialization begins, the launcher reports any startup failure without starting a second server. CLI commands do not initiate updates.

Install a launcher with this feature once. Global, npx and local builds use the same cache. To pin a version or test a local build, set `SCV_AUTO_UPDATE=0` in the MCP environment as well as selecting the desired revision. This skips both the release check and cached copies.

- **Follow main.** With the configuration above, npx checks the GitHub default branch when launching the server. Restart all local MCP clients to pick up changes. A running process keeps its existing code.
- **Pin a version.** Append `#v0.1.9` or a commit SHA to the package spec. Set `SCV_AUTO_UPDATE=0` to keep the selected version.
- **Refresh tools.** If an upgrade crosses a release marked as requiring a tool refresh, the server prints a one-time notice to stderr on first startup. Reconnect the Dot connector and start a new chat. If your client hides logs, check the message and timestamp under `tool_refresh.last_notice` in `events status`. The last notice remains as history after reconnection. The first tracked startup establishes a baseline. If upgrading from v0.1.0, reconnect once to use `git fetch`.

To try the prebuilt v0.1.9 package, run the following command.

```sh
pkg=https://github.com/scv-kr/scv-withdot/releases/download/v0.1.9/scv-withdot-0.1.9.tgz
npx --yes --allow-remote=root --package="$pkg" scv-withdot --help
```

## Working across projects

Start your MCP client and the CLI in the project directory. The closest ancestor containing `.git` defines the project, including when you start in a subdirectory. Outside Git, the launch directory defines the project. Managed clones belong to their original project.

- Local task lists, lookups, changes and rules are scoped to the current project. Other projects’ IDs return `Unknown task`. Create tasks and register checks from the matching project.
- On first use, the server assigns existing tasks to projects using their workspace paths. Legacy global rules stay in the database and no longer apply automatically. Run `scv-withdot rules set --text "Project rules"` in each project and verify with `scv-withdot rules show`.
- Dot shares one connection and processes the queue one task at a time. Accepted work must finish or be cancelled before the next project can proceed. Project scoping applies to local tools. It does not sandbox filesystem or shell access by the same OS user.

Git and workspace file operations run asynchronously. File edits and result submission for each task run in order. When the task or event database is busy, the server retries the database operation asynchronously for up to five seconds. Retrying a database write does not repeat a command or webhook delivery.

### Moving a project

Stop active commands and existing clients, move the directory, then run these commands from the new project root.

```sh
scv-withdot project move --from /absolute/previous/project
scv-withdot task list
scv-withdot rules show
```

The previous path must be absent and the destination must have no existing tasks, rules or checks. A single transaction remaps workspace paths, rules and check registrations while preserving task IDs and history. Move nested Git projects separately from each nested root. The command leaves files, Git remotes and absolute paths embedded in command arguments untouched.

### Queue and idle warnings

Use `task_list`, `task_get`, or CLI `task list` and `task status`. The one-based `queue_position` includes accepted work. Pending work exposes `waiting_secs` and `waiting_reason`. A reason of `assistant_busy` indicates an accepted task, `queued` indicates preceding pending work, and `awaiting_claim` means this task is next. No other project IDs or paths appear.

After 900 seconds of inactivity an accepted task reports `stalled: true`. Tool use and messages count as activity. Status polling and unchanged resumes do not. The warning leaves task state and queue order unchanged.

## Assign and monitor tasks

Call `task_create` in the local client with these arguments.

```json
{"assistant":"dot","kind":"review","workspace":"/absolute/project","instructions":"Review the latest commit."}
```

The default workspace is `.scv-withdot/dot`. When Dot first claims a task, it fetches through `.scv-withdot/mirror.git` and fast-forwards a clean checkout when possible. Enqueuing work and resuming an accepted task leave the checkout unchanged. Check task activity for local edits, diverged history, missing upstreams or fetch failures. During a task, the `git` tool's `fetch` action updates `origin/*` without changing files. Set `workspace_exact: true` to use the supplied directory directly. This disables automatic refresh and manual fetch. An `edit` task can write to that directory.

| What to check | How |
| --- | --- |
| Recent active work | Pass `{"state":"active","summary":true,"limit":10}` to `task_list`. |
| Delivery and acceptance | `wake_delivered` means the webhook accepted the event. Check `accepted_at` and `delivery_to_claim_ms` in `task_get`. After five minutes without a claim, `stale_wake` becomes true. |
| Receipts | Use `compact: true` with `task_create` or `task_wake` to omit the task body. |
| Claim or resume | Use `compact: true` with `get_assignment` for unread owner messages. Pass `known_task_id` when you already have the instructions. Only a matching resumed task omits them. Unchanged polls add no activity. |
| Read pending instructions | In compact mode, `message_limit` accepts 1–32 and defaults to 32. Repeat `get_assignment` while `more` or another tool’s `more_owner_updates` is true. Message arrays are capped at 64 KiB, except that a single oversized message is delivered whole. |
| Follow-up pages | In `task_get`, use `updates_only: true` for a task summary and updates. Set `activity_limit` to 1–500 lines and pass `next_cursor` as `after` while `more` is true. |
| Progress | Set `compact: true` in `task_get` and pass `next_cursor` as `after` on the next request. Each page includes up to 32 messages. |
| Delivery failure | CLI commands `task send` and `task wake` exit with code 2 on delivery failure. The message is already stored. Retry with `task wake ID` to avoid duplicates. |

In the CLI, `task list --limit N` requires a positive integer. Omit the option to list all matching tasks. For `task watch ID --timeout-secs N`, use finite non-negative seconds without a unit suffix. The minimum wait is one second. Separate each option from its value with a space.

Call `task_wait` with `{"task_id":"…","timeout_secs":5}` to receive the state and result directly. Direct calls wait 10 seconds by default. Values from 31 to 600 seconds are capped at 30 seconds. Leave room for polling and transport latency below your client's RPC deadline. If `timed_out` is true, the job continues. To check progress, call `task_get` with `{"id":"…","compact":true}`. Omit `updates_only` to read the full `task.result` instead of the `result_head` preview.

MCP Tasks clients can send `{"name":"task_wait","arguments":{"task_id":"…"},"task":{}}` as `tools/call` parameters to receive a handle immediately. These waits default to 300 seconds and accept 0–600 seconds. Use the returned `task.taskId` for `tasks/get` and `tasks/result`.

### Reading files and diffs

- Pass one-based inclusive `start_line` and `end_line` to `read_files`. For example, `{"task_id":"…","paths":["src/main.ts"],"start_line":20,"end_line":60}` reads lines 20 through 60. Ranges can read up to 1 MiB per file even from a larger file.
- `glob_files` and `search_files` traverse without a file count cap. While `truncated` is true, pass `next_cursor` as `cursor` with the same arguments. Restart if files change.
- For `git` with `action: "diff"`, follow the same cursor pattern for pages of up to 64 KiB. Each page recomputes the diff and rejects the cursor if the output changed.

### Searching large text files

`search_files` streams files over 1 MiB in 64 KiB chunks. The following request returns up to three lines from the same file on either side of each matching line in `before` and `after`. Set `context_lines` from 0 to 10. The default is 0. Long lines show up to 300 characters around the first match.

```json
{"task_id":"…","path":"logs","query":"Database connection failed","context_lines":3,"max_results":20}
```

Literal searches have no line length limit. Regex searches skip individual lines over 8 MiB in UTF-8 excluding line endings, then continue. UTF-8 and BOM-marked UTF-16LE and UTF-16BE are supported. Detection of unmarked UTF-16 relies on alternating zero bytes near the start and can miss some files.

| Per-page field | Meaning |
| --- | --- |
| `scanned_files` | Text files searched |
| `streamed_files` | Large files attempted, including those later skipped |
| `skipped_binary` | Files with decoding errors or decoded NUL characters |
| `skipped_unreadable`, `skipped_directories` | Unreadable files and directories, respectively |
| `skipped_regex_lines` | Lines over the 8 MiB regex limit |

A file spanning multiple pages counts on each page. Restricted paths are excluded from the counts. Check the skip counts even when `truncated` is false, as that flag only indicates another page of results.

## Permissions and data

While `run_check` or `run_command` runs, the server can handle other requests. Wait for the command to finish before starting another command or submitting a result for that task. Task cancellation, an HTTP disconnect or server shutdown sends SIGTERM to the command process group, followed by SIGKILL after 300 ms if needed. Processes that detach into a separate session are outside this group. Timeouts return exit code 124 and cancellations return 130.

Set `DOT_LOCK_REGISTRATION=1` to block new OAuth registrations. For edit tasks, `DOT_ALLOW_CHECKS=1` enables registered checks and `DOT_ALLOW_SHELL=1` enables shell commands. All three default to off. Restart after changing the environment. File tools restrict sensitive paths and links. Shell commands are not sandboxed. Enable execution only for trusted projects. Audit logs go to stderr.

Before upgrading, stop the server and CLI and back up `~/.scv-withdot/` privately. Starting with v0.1.2, the first event operation imports `subscriptions.json` into `events.sqlite` once. The original file remains as a snapshot. The database retains the latest 500 events. Tasks live in `tasks.sqlite`. Fixed origins persist OAuth state in `oauth.json`. To roll back, stop all clients and restore the matching backup.

For local development, run `npm ci`, `npm test`, then `node dist/index.js`. When releasing, set `dotToolsChangedIn` in `package.json` to the release version only when Dot needs to refresh its tools.
