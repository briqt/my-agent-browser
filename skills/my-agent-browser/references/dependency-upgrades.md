# Upstream Dependency & Architecture Compatibility

Verified **2026-12-24**: `my-agent-browser` **2.3.0** with bundled **`chrome-devtools-mcp@1.17.0`**, Node **24.15.0**, macOS (Edge 159).

## Architecture Overview

- **Standalone CLI + Local Daemon**: Agents call `my-agent-browser` over shell commands. A lightweight local daemon (`src/daemon.js`) launches Chrome on demand, enforces multi-agent `owner` tab locks, handles `idleTimeout` shutdown, rewrites inline `eval` stack traces, forces background new tabs, and drives a private `chrome-devtools-mcp` child over stdio.
- **Bundled Engine**: `package.json` pins one exact, tested `chrome-devtools-mcp` version. Installing via `npm i -g github:briqt/my-agent-browser --install-links` bundles the tested version automatically; `resolveMcpPackage()` resolves its `package.json` `bin` entry dynamically across macOS, Linux, and Windows.
- **Practical Upstream Tools Enabled by Default**: Because CLI tools add zero context overhead, the daemon enables `--memory-debugging` (heap analysis tools), `--category-network-mocks` (`mock_network`, `remove_network_mock`), `--category-webauthn` (`configure_webauthn`), and `--experimental-vision` (`click_at`) alongside the default tools.
- **Upstream Alignment**:
  - Uses `--workspace=/` on POSIX (replacing the deprecated `--allow-unrestricted-paths`) and retains `--allow-unrestricted-paths` on Windows for multi-drive access.
  - Automatically passes `--wsEndpoint=` when `browser.browserUrl` uses `ws://` or `wss://`.
  - Restores `fill-form` and `wait-for` (omitted from upstream `chrome-devtools` `cli-options.js`), normalizes `<pageId>` positioning, supports `--raw` on `open`/`eval`/`shot`, provides offline `<tool> --help` from the bundled tool catalog, and saves screenshots to disk instead of dumping base64.
  - Uses `--background-new-pages` to keep new tabs in the background. This removes `background` from the `new_page` schema, so never send that argument.
  - Treats `Unable to navigate...` / `Unable to reload...` as errors, because `navigate_page` reports them without `isError`.
  - Reads local `--source-path` files in the CLI so they get the same stack hiding as inline functions.
  - Isolates upstream noise with `CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS=1`, `CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY=1`, `--no-usage-statistics`, and `--no-performance-crux`.
- **Intentional Upstream Exclusions**:
  - `--categoryExtensions` (requires `--enable-unsafe-extension-debugging` and alters `list_pages`/`evaluate_script` schemas; also disabled by upstream CLI in `browserUrl` mode).
  - `--categoryPwa` (incompatible with `--browserUrl` / `--wsEndpoint` upstream).
  - DevTools comments (`--no-devtools-comments`): `open_devtools` opens a focused window for a human to annotate, which conflicts with background automation.
  - `--sessionId` and `--idleTimeout`: upstream sessions use a separate browser and profile each, so they cannot share one login state.
  - Experimental flags (`--categoryExperimentalWebmcp`, `--categoryExperimentalThirdParty`, `--slim`).

## When to Upgrade

Upgrade for a reason, not on every upstream release: it fixes a problem seen in real use, a browser release breaks compatibility or needs a security fix, or the gap is becoming hard to review in one pass. Always pin an exact version.

Check each time:

1. New or renamed flags and tools (`my-agent-browser tools`); add new read-only tools to `READ_ONLY_TOOLS` in `src/daemon.js`.
2. Whether `navigate_page` still reports failures without `isError`.
3. That Puppeteer's `SOURCE_URL_REGEX` and the `cli-options.js` catalog are still found (covered by `npm test`).
4. `npm test` and `npm run test:e2e`.
