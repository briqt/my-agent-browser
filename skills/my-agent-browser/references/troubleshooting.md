# Troubleshooting

Start with `my-agent-browser doctor --json`. It checks CLI/Skill/Node/Chrome/engine paths, validates `config.json`, and inspects any running daemon **without launching Chrome**.

## Common Issues

| Symptom | Cause | Action |
|---|---|---|
| `command not found: my-agent-browser` | CLI not installed or global npm bin missing from `PATH` | `npm i -g github:briqt/my-agent-browser --install-links` |
| `my_agent_browser_mcp_deprecated` in MCP tools | Leftover v1.x MCP entry still configured | Remove the legacy `start-mcp.js` MCP server in your agent settings |
| `Page <id> is owned by '<owner>'` | Your own tab without `--owner`, or a tab locked to another agent | If you opened it, repeat its `--owner` on every command that changes it; otherwise open your own tab. `--force` only if authorized |
| `Refusing to stop browser: owner '...' holds page(s)` | Another agent holds locked tab(s) | Close only your own tab (`close-page <id>`); inspect `my-agent-browser status` |
| `Safe to stop now: no` with no active owner | A command is still running; `status` lists the tool and elapsed time | Wait for it to finish or time out |
| `Daemon: running but busy` | Daemon did not answer in time | Retry shortly; it is not stopped |
| `Browser profile ... is already in use` | Another running browser holds the same profile | Close that browser; its lock is kept to protect the profile |
| `pageId must be a nonnegative integer` | Shell variable is empty because `open --raw` failed | Fix the `open` error and chain with `&&` |
| `No page found` / invalid `pageId` | Tab was closed or daemon restarted | Run `my-agent-browser pages` for current numeric IDs |
| Click/fill does nothing or fails | Stale UID after DOM update | Run `my-agent-browser snap <pageId>` for fresh UIDs |
| `wait-for` times out when text looks visible | `snap` normalizes whitespace; DOM text keeps newlines/spaces (case-sensitive) | Pass a shorter distinctive substring |
| `press` cannot select option in `<select>` on macOS | OS-rendered native `<select>` menu | Use `fill <pageId> <uid> "<value>"` or `eval` setting `.value` + `change` event |
| Browser hangs or times out on huge pages | Heavy DOM (editors, large tables, long chats) | Save snapshot to disk (`snap <pageId> /tmp/page.txt`) and inspect slices with `tail` / `grep`; keep `--include-snapshot` off |
| `resize_page` disturbs other tabs | It resizes the shared browser window | Use `emulate <pageId> --viewport 390x844x3,mobile,touch` for responsive checks |
| Chrome fails to start in Docker / Linux | Sandbox or missing display | Keep `"headless": true` and add `"--no-sandbox"` to `browser.extraArgs` |
| Bot / anti-automation block | Exit IP, WebGL renderer, or `HeadlessChrome` UA | Route via `browser.proxy`, check WebGL renderer, or `restart --headed` — see [anti-detection.md](anti-detection.md) |

## Timeouts & In-Flight Actions

- Navigation (`open`, `goto`, `reload`, `back`, `forward`) defaults to `--timeout 30000`. A failed navigation exits non-zero.
- When `open` times out, the engine **closes the new tab**, so no `pageId` is printed. For very slow sites, keep the tab and navigate separately:
  ```bash
  ID=$(my-agent-browser open about:blank --owner my-task --raw) && \
    my-agent-browser goto "$ID" "https://slow.example.com" --owner my-task --timeout 60000
  ```
- When `goto` times out, the tab stays open and may be partially loaded. Check it with `snap` before continuing.
- Default client RPC timeout is `110000ms`, just under the common 120s agent shell limit (automatically extended when `--timeout` is larger, or override via `--rpc-timeout-ms <ms>`).
- **Timeout is not rollback**: If a mutating command (`click`, `eval`, `fill-form`) times out, the action may still complete. Inspect page state with `my-agent-browser snap <pageId>` before retrying.

## macOS: "Relaunch the browser to load your profile data and keep it encrypted"

Recent Chromium-based browsers on macOS (measured on Edge 159) protect saved data in a non-default `--user-data-dir`, which `my-agent-browser` always uses, with a separate key. Values are prefixed `v11` instead of `v10`. Measured with throwaway profiles:

| Profile | Started with | Cookies | Saved passwords |
|---|---|---|---|
| New | Default | Kept (`v11`) | Usable |
| Old (`v10`) | Default | **Deleted on first start** | Kept on disk but unusable |
| New (`v11`) | `--disable-features=KeychainKeyProviderUserDataDirProtection` | **Deleted on first start** | Kept on disk but unusable |

- **New profiles need nothing.** An older profile loses its cookies once after the browser upgrade; sign in again.
- **Do not add the `--disable-features` switch to an existing profile.** It does not restore deleted cookies, and it deletes the ones saved since the upgrade. `my-agent-browser` never sets it.
- **Do not use `--use-mock-keychain` on a real profile.** It replaces the real encryption key with a fixed one.
- If the message keeps coming back, leftover `v10` passwords are the likely cause. Stop the browser, back up `user-data`, move to a new `browser.userDataDir`, and sign in again. Backups contain credentials: keep them private and delete them afterwards.

## Lifecycle Log

`~/.config/agent-skills/my-agent-browser/daemon.log` records daemon start and stop reasons, browser launches and relaunches, cancelled calls, and crash locations. It is size-limited and never contains URLs, arguments, or page content.
