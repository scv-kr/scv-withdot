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

> Subscribe to the `task.dispatched` MCP event through `events/subscribe` in webhook mode. Renew before `refreshBefore`. When an event arrives, call `get_assignment`. Stop if no task is available. Otherwise, use `task.id` as `task_id`, follow the instructions and rules, check `owner_updates` on every response, and call `submit_result` when finished.

```sh
npx --yes --allow-git=root github:scv-kr/scv-withdot events status
```

Subscriptions last up to seven days. If `warning` is `no_active_subscription`, ask Dot to subscribe. If it is `renew_within_24h`, renew before expiry. The `renewed_at` field shows the last observed renewal. Dot handles renewal.

## Updates and tool refresh

- **Follow main.** With the configuration above, npx checks the GitHub default branch when launching the server. Restart all local MCP clients to pick up changes. A running process keeps its existing code.
- **Pin a version.** Append `#v0.1.3` or a commit SHA to the package spec. Update [prebuilt releases](https://github.com/scv-kr/scv-withdot/releases/latest) and global installations manually.
- **Refresh tools.** If an upgrade crosses a release marked as requiring a tool refresh, the server prints a one-time notice to stderr on first startup. Reconnect the Dot connector and start a new chat. If your client hides logs, check the message and timestamp under `tool_refresh.last_notice` in `events status`. The last notice remains as history after reconnection. The first tracked startup establishes a baseline. If upgrading from v0.1.0, reconnect once to use `git fetch`.

To try the prebuilt v0.1.3 package, run the following command.

```sh
pkg=https://github.com/scv-kr/scv-withdot/releases/download/v0.1.3/scv-withdot-0.1.3.tgz
npx --yes --allow-remote=root --package="$pkg" scv-withdot --help
```

## Assign and monitor tasks

Call `task_create` in the local client with these arguments.

```json
{"assistant":"dot","kind":"review","workspace":"/absolute/project","instructions":"Review the latest commit."}
```

The default workspace is `.scv-withdot/dot`. Each new task fetches through `.scv-withdot/mirror.git` and fast-forwards a clean checkout when possible. Check task activity for local edits, diverged history, missing upstreams or fetch failures. During a task, the `git` tool's `fetch` action updates `origin/*` without changing files. Set `workspace_exact: true` to use the supplied directory directly. This disables automatic refresh and manual fetch. An `edit` task can write to that directory.

| What to check | How |
| --- | --- |
| Recent active work | Pass `{"state":"active","summary":true,"limit":10}` to `task_list`. |
| Delivery and acceptance | `wake_delivered` means the webhook accepted the event. Check `accepted_at` and `delivery_to_claim_ms` in `task_get`. After five minutes without a claim, `stale_wake` becomes true. |
| Progress | Set `compact: true` in `task_get` and pass `next_cursor` as `after` on the next request. Each page includes up to 32 messages. |
| Delivery failure | CLI commands `task send` and `task wake` exit with code 2 on delivery failure. The message is already stored. Retry with `task wake ID` to avoid duplicates. |

## Permissions and data

Set `DOT_LOCK_REGISTRATION=1` to block new OAuth registrations. For edit tasks, `DOT_ALLOW_CHECKS=1` enables registered checks and `DOT_ALLOW_SHELL=1` enables shell commands. All three default to off. Restart after changing the environment. File tools restrict sensitive paths and links. Shell commands are not sandboxed. Enable execution only for trusted projects. Audit logs go to stderr.

Before upgrading, stop the server and CLI and back up `~/.scv-withdot/` privately. Starting with v0.1.2, the first event operation imports `subscriptions.json` into `events.sqlite` once. The original file remains as a snapshot. The database retains the latest 500 events. Tasks live in `tasks.sqlite`. Fixed origins persist OAuth state in `oauth.json`. To roll back, stop all clients and restore the matching backup.

For local development, run `npm ci`, `npm test`, then `node dist/index.js`. When releasing, set `dotToolsChangedIn` in `package.json` to the release version only when Dot needs to refresh its tools.
