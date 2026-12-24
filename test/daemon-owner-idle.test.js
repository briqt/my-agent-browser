"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { spawn, spawnSync } = require("node:child_process");

const { closeChromeGracefully, createLifecycleLog, describeCrash, navigationFailure, stripErrorPrefix } = require("../src/daemon.js");
const { probeDaemon } = require("../src/client.js");

const CLI_PATH = path.resolve(__dirname, "..", "src", "cli.js");

function runCli(args, env, timeout = 15000) {
  return spawnSync(process.execPath, [CLI_PATH, "--no-update-check", ...args], {
    env,
    encoding: "utf8",
    timeout,
  });
}

function createMockEnvironment({ idleTimeout = "30m" } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mab-daemon-test-"));
  const home = path.join(root, "home");
  const binDir = path.join(root, "bin");
  const pkgDir = path.join(binDir, "node_modules", "chrome-devtools-mcp");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(pkgDir, { recursive: true });

  const mockMcpEntry = path.join(pkgDir, "mock-mcp.js");
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({
      name: "chrome-devtools-mcp",
      version: require("../package.json").dependencies["chrome-devtools-mcp"],
      bin: { "chrome-devtools-mcp": "./mock-mcp.js" },
    })
  );

  fs.writeFileSync(
    mockMcpEntry,
    `#!/usr/bin/env node
"use strict";
let nextId = 1;
const pages = [{ id: 1, title: "Initial", url: "about:blank", selected: true }];
const tools = [
  { name: "list_pages", description: "List pages", inputSchema: { type: "object", properties: {} } },
  { name: "new_page", description: "New page", inputSchema: { type: "object", required: ["url"], properties: { url: { type: "string" } } } },
  { name: "close_page", description: "Close page", inputSchema: { type: "object", required: ["pageId"], properties: { pageId: { type: "number" } } } },
  { name: "take_snapshot", description: "Snapshot", inputSchema: { type: "object", required: ["pageId"], properties: { pageId: { type: "number" } } } },
  { name: "take_screenshot", description: "Screenshot", inputSchema: { type: "object", required: ["pageId"], properties: { pageId: { type: "number" } } } },
  { name: "click", description: "Click", inputSchema: { type: "object", required: ["pageId", "uid"], properties: { pageId: { type: "number" }, uid: { type: "string" } } } },
  { name: "navigate_page", description: "Navigate", inputSchema: { type: "object", required: ["pageId"], properties: { pageId: { type: "number" } } } },
  { name: "fail", description: "Fails", inputSchema: { type: "object", properties: {} } },
  { name: "hang", description: "Never answers", inputSchema: { type: "object", required: ["pageId"], properties: { pageId: { type: "number" }, note: { type: "string" } } } }
];
// Like upstream, list_pages queues behind a running tool.
let hanging = 0;
function formatPages() {
  return pages.map(p => p.id + ": " + p.title + " (" + p.url + ")" + (p.selected ? " [selected]" : "")).join("\\n");
}
let buf = "";
process.stdin.on("data", chunk => {
  buf += chunk.toString();
  const lines = buf.split("\\n"); buf = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "notifications/cancelled") {
      require("node:fs").appendFileSync(${JSON.stringify(path.join(root, "cancelled.log"))}, msg.params.requestId + "\\n");
      hanging = 0;
    }
    if (!msg.id) continue;
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1" } } }) + "\\n");
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools } }) + "\\n");
    } else if (msg.method === "tools/call") {
      const { name, arguments: a } = msg.params;
      if (name === "new_page") {
        for (const p of pages) p.selected = false;
        const created = { id: ++nextId, title: "Tab " + nextId, url: a.url, selected: true };
        pages.push(created);
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { isError: false, content: [{ type: "text", text: formatPages() }], structuredContent: { pages, receivedBackground: "background" in a } } }) + "\\n");
      } else if (name === "hang") {
        hanging++;
      } else if (name === "fail") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text: "Error: No page found" }] } }) + "\\n");
      } else if (name === "navigate_page") {
        const outcome = /fail/.test(a.url) ? "Unable to navigate in the selected page: Navigation timeout of " + a.timeout + " ms exceeded." : "Successfully navigated to " + a.url + ".";
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: outcome + "\\n## Pages\\n" + formatPages() }], structuredContent: { pages } } }) + "\\n");
      } else if (name === "list_pages") {
        if (hanging) continue;
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { isError: false, content: [{ type: "text", text: formatPages() }], structuredContent: { pages } } }) + "\\n");
      } else if (name === "close_page") {
        if (pages.length > 1) {
          const idx = pages.findIndex(p => p.id === a.pageId);
          if (idx !== -1) pages.splice(idx, 1);
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { isError: false, content: [{ type: "text", text: formatPages() }], structuredContent: { pages } } }) + "\\n");
        } else {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { isError: false, content: [{ type: "text", text: "The last open page cannot be closed." }], structuredContent: { pages } } }) + "\\n");
        }
      } else if (name === "take_snapshot") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { isError: false, content: [{ type: "text", text: "uid=1_1 button \\"OK\\"" }], structuredContent: {} } }) + "\\n");
      } else if (name === "take_screenshot") {
        const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { isError: false, content: [{ type: "image", mimeType: "image/png", data: png1x1 }], structuredContent: {} } }) + "\\n");
      } else if (name === "click") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { isError: false, content: [{ type: "text", text: "Clicked " + a.uid }], structuredContent: {} } }) + "\\n");
      }
    }
  }
});
`
  );
  fs.chmodSync(mockMcpEntry, 0o755);

  fs.writeFileSync(
    path.join(home, "config.json"),
    JSON.stringify({
      disable_update_check: true,
      browser: {
        browserUrl: "http://127.0.0.1:9",
        idleTimeout,
      },
    })
  );

  const preload = path.join(root, "preload-mock-mcp.js");
  fs.writeFileSync(
    preload,
    `const Module = require("node:module");
const orig = Module._resolveFilename;
Module._resolveFilename = function(request, parent, isMain, options) {
  if (request === "chrome-devtools-mcp/package.json") return ${JSON.stringify(path.join(pkgDir, "package.json"))};
  return orig.call(this, request, parent, isMain, options);
};`
  );

  const env = {
    ...process.env,
    MY_AGENT_BROWSER_HOME: home,
    NODE_OPTIONS: `--require "${preload.replace(/\\/g, "/")}"`,
  };

  return {
    root,
    home,
    env,
    cleanup() {
      try { runCli(["stop", "--force"], env, 5000); } catch {}
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test("open supports --raw & top-level pageId, and owner locks protect tabs and stop", () => {
  const ctx = createMockEnvironment({ idleTimeout: "never" });
  try {
    const st0 = JSON.parse(runCli(["status", "--json"], ctx.env).stdout);
    assert.equal(st0.running, false);
    assert.equal(st0.configuredIdleTimeout, "never");

    // Agent A opens a tab with --json -> verifies top-level pageId and that no "background" argument is sent
    const openA = runCli(["open", "https://example.com/a", "--owner", "agent-a", "--json"], ctx.env);
    assert.equal(openA.status, 0, openA.stderr);
    const openData = JSON.parse(openA.stdout);
    assert.equal(openData.pageId, 2);
    assert.equal(openData.structuredContent.receivedBackground, false);

    // open --raw prints bare numeric pageId
    const rawOpen = runCli(["open", "https://example.com/b", "--owner", "agent-a", "--raw"], ctx.env);
    assert.equal(rawOpen.status, 0, rawOpen.stderr);
    assert.equal(rawOpen.stdout.trim(), "3");
    assert.equal(runCli(["close-page", "3", "--owner", "agent-a"], ctx.env).status, 0);

    // Agent B checks status: sees agent-a owns page 2 and canStopSafely is false
    const stB = JSON.parse(runCli(["status", "--owner", "agent-b", "--json"], ctx.env).stdout);
    assert.equal(stB.running, true);
    assert.equal(stB.canStopSafely, false);
    assert.deepEqual(stB.activeOwners.map((o) => o.owner), ["agent-a"]);
    assert.deepEqual(stB.activeOwners[0].pageIds, [2]);

    // Same owner sees canStopSafely: true
    assert.equal(JSON.parse(runCli(["status", "--owner", "agent-a", "--json"], ctx.env).stdout).canStopSafely, true);

    // Read-only snap works for Agent B
    const snapB = runCli(["snap", "2", "--owner", "agent-b"], ctx.env);
    assert.equal(snapB.status, 0, snapB.stderr);
    assert.match(snapB.stdout, /uid=1_1/);

    // Mutating click & stop are rejected for Agent B
    const clickB = runCli(["click", "2", "1_1", "--owner", "agent-b"], ctx.env);
    assert.equal(clickB.status, 1);
    assert.match(clickB.stderr, /Page 2 is owned by 'agent-a', caller is 'agent-b'/);

    const stopB = runCli(["stop", "--owner", "agent-b"], ctx.env);
    assert.equal(stopB.status, 1);
    assert.match(stopB.stderr, /Refusing to stop browser: owner 'agent-a' holds page\(s\) \[2\]/);

    // shot --raw saves PNG to disk and outputs bare path
    const shotRaw = runCli(["shot", "2", "--raw"], ctx.env);
    assert.equal(shotRaw.status, 0, shotRaw.stderr);
    const savedFile = shotRaw.stdout.trim();
    assert.ok(fs.existsSync(savedFile));
    assert.ok(fs.statSync(savedFile).size > 20);
    fs.unlinkSync(savedFile);

    // Agent A closes its tab -> Agent B can stop cleanly
    assert.equal(runCli(["click", "2", "1_1", "--owner", "agent-a"], ctx.env).status, 0);
    assert.equal(runCli(["close-page", "2", "--owner", "agent-a"], ctx.env).status, 0);

    const stopNow = runCli(["stop", "--owner", "agent-b"], ctx.env);
    assert.equal(stopNow.status, 0, stopNow.stderr);
    assert.equal(JSON.parse(runCli(["status", "--json"], ctx.env).stdout).running, false);
  } finally {
    ctx.cleanup();
  }
});

test("claim, release, --force takeover, and last-tab close-page lock release", () => {
  const ctx = createMockEnvironment({ idleTimeout: "30m" });
  try {
    assert.equal(runCli(["pages"], ctx.env).status, 0);
    assert.equal(runCli(["claim", "1", "--owner", "alpha"], ctx.env).status, 0);
    assert.equal(runCli(["click", "1", "1_1", "--owner", "beta"], ctx.env).status, 1);
    assert.equal(runCli(["click", "1", "1_1", "--owner", "beta", "--force"], ctx.env).status, 0);
    assert.equal(runCli(["release", "1", "--owner", "alpha"], ctx.env).status, 0);
    assert.equal(runCli(["click", "1", "1_1", "--owner", "beta"], ctx.env).status, 0);

    // Closing the last remaining tab cannot close it in Chrome, but still releases alpha's owner lock
    assert.equal(runCli(["claim", "1", "--owner", "alpha"], ctx.env).status, 0);
    assert.equal(runCli(["close-page", "1", "--owner", "alpha"], ctx.env).status, 0);
    const st = JSON.parse(runCli(["status", "--owner", "beta", "--json"], ctx.env).stdout);
    assert.equal(st.canStopSafely, true);
    assert.deepEqual(st.activeOwners, []);
  } finally {
    ctx.cleanup();
  }
});

test("idleTimeout automatically closes an inactive daemon", async () => {
  const ctx = createMockEnvironment({ idleTimeout: "300ms" });
  try {
    assert.equal(runCli(["start"], ctx.env).status, 0);
    assert.equal(JSON.parse(runCli(["status", "--json"], ctx.env).stdout).running, true);
    await new Promise((r) => setTimeout(r, 650));
    assert.equal(JSON.parse(runCli(["status", "--json"], ctx.env).stdout).running, false);
  } finally {
    ctx.cleanup();
  }
});

function daemonStatus(ctx) {
  return JSON.parse(runCli(["status", "--json"], ctx.env).stdout);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("a timed-out command releases its in-flight slot, so stop works and finished calls are never cancelled", () => {
  const ctx = createMockEnvironment({ idleTimeout: "never" });
  const cancelledLog = path.join(ctx.root, "cancelled.log");
  try {
    assert.equal(runCli(["click", "1", "1_1"], ctx.env).status, 0);
    assert.equal(fs.existsSync(cancelledLog), false, "completed calls must not send notifications/cancelled");

    const hung = runCli(["hang", "1", "--note", "https://secret.example/?token=abc", "--rpc-timeout-ms", "400"], ctx.env);
    assert.equal(hung.status, 1);
    assert.match(hung.stderr, /Timed out after 400ms/);

    const st = daemonStatus(ctx);
    assert.equal(st.inFlightCount, 0);
    assert.equal(st.canStopSafely, true);
    assert.equal(fs.readFileSync(cancelledLog, "utf8").trim().split("\n").length, 1);

    const stop = runCli(["stop"], ctx.env);
    assert.equal(stop.status, 0, stop.stderr);
    assert.match(stop.stdout, /Stopped browser daemon/);

    const log = fs.readFileSync(path.join(ctx.home, "daemon.log"), "utf8");
    assert.match(log, /daemon-started/);
    assert.match(log, /call-cancelled tool=hang/);
    assert.match(log, /daemon-stopping reason=stop\n/);
    assert.ok(!/secret|token|https?:/.test(log), log);
  } finally {
    ctx.cleanup();
  }
});

test("idleTimeout still fires after a command timed out", async () => {
  const ctx = createMockEnvironment({ idleTimeout: "900ms" });
  try {
    assert.equal(runCli(["hang", "1", "--rpc-timeout-ms", "300"], ctx.env).status, 1);
    await sleep(1600);
    assert.equal(daemonStatus(ctx).running, false);
    assert.match(fs.readFileSync(path.join(ctx.home, "daemon.log"), "utf8"), /reason=idle-timeout/);
  } finally {
    ctx.cleanup();
  }
});

test("status stays accurate while a long command runs, names the blocker, and stop/restart refuse", async () => {
  const ctx = createMockEnvironment({ idleTimeout: "never" });
  let child;
  try {
    assert.equal(runCli(["open", "https://example.com/a", "--owner", "agent-a", "--raw"], ctx.env).stdout.trim(), "2");
    child = spawn(process.execPath, [CLI_PATH, "hang", "2", "--owner", "agent-a"], { env: ctx.env, stdio: "ignore" });
    for (let i = 0; i < 50 && daemonStatus(ctx).inFlightCount === 0; i++) await sleep(50);

    const started = Date.now();
    const st = runCli(["status", "--owner", "agent-a"], ctx.env);
    assert.ok(Date.now() - started < 2500, "status must not wait for the busy browser");
    assert.match(st.stdout, /Daemon: running/);
    assert.match(st.stdout, /Safe to stop now: no \(1 blocker\(s\)\)\n {2}- 1 command\(s\) currently running \(hang on page 2, \d+s\)/);
    assert.match(runCli(["status"], ctx.env).stdout, / {2}- owner 'agent-a' holds page\(s\) \[2\] \(idle /);

    for (const command of ["stop", "restart"]) {
      const res = runCli([command, "--owner", "agent-a"], ctx.env);
      assert.equal(res.status, 1, command);
      assert.match(res.stderr, /Refusing to stop browser: 1 command\(s\) currently running \(hang on page 2/);
    }

    // An agent shell killing the CLI must free the slot as well
    child.kill("SIGKILL");
    for (let i = 0; i < 40 && daemonStatus(ctx).inFlightCount > 0; i++) await sleep(50);
    assert.equal(daemonStatus(ctx).inFlightCount, 0);
  } finally {
    child?.kill("SIGKILL");
    ctx.cleanup();
  }
});

test("probeDaemon tells stopped, busy and stopping apart", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mab-probe-"));
  const env = { MY_AGENT_BROWSER_SOCKET: path.join(dir, "s.sock") };
  const sockets = new Set();
  let reply = null;
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("error", () => {});
    sock.on("data", () => { if (reply) sock.end(JSON.stringify(reply) + "\n"); });
  });
  try {
    assert.deepEqual(await probeDaemon({ env, timeoutMs: 200 }), { state: "stopped" });
    await new Promise((resolve) => server.listen(env.MY_AGENT_BROWSER_SOCKET, resolve));
    assert.deepEqual(await probeDaemon({ env, timeoutMs: 200 }), { state: "busy" });
    reply = { ok: false, isError: true, error: "Browser daemon is shutting down" };
    assert.deepEqual(await probeDaemon({ env, timeoutMs: 200 }), { state: "stopping" });
    reply = { ok: true, pid: 1 };
    assert.deepEqual(await probeDaemon({ env, timeoutMs: 200 }), { state: "running", status: reply });
  } finally {
    for (const sock of sockets) sock.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("failed navigation exits non-zero, errors carry one prefix, and an unset owner gets the fix first", () => {
  const ctx = createMockEnvironment({ idleTimeout: "never" });
  try {
    assert.equal(runCli(["goto", "1", "https://example.com/ok"], ctx.env).status, 0);
    const failed = runCli(["goto", "1", "https://example.com/fail"], ctx.env);
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /^Error: Unable to navigate in the selected page: Navigation timeout of 30000 ms exceeded\. .*my-agent-browser snap 1/);
    assert.equal(runCli(["fail"], ctx.env).stderr.trim(), "Error: No page found");
    assert.equal(JSON.parse(runCli(["fail", "--json"], ctx.env).stdout).error, "No page found");

    runCli(["open", "https://example.com/a", "--owner", "agent-a"], ctx.env);
    const env = { ...ctx.env };
    delete env.MY_AGENT_BROWSER_OWNER;
    const unset = runCli(["click", "2", "1_1"], env);
    assert.equal(unset.status, 1, "an unset owner must never bypass the lock");
    assert.match(unset.stderr, /^Error: If you opened this tab, add --owner 'agent-a' to this command\. Page 2 is owned by 'agent-a', caller is 'unset'/);
  } finally {
    ctx.cleanup();
  }
});

test("navigation failure and error prefix helpers match only upstream wording", () => {
  for (const line of ["navigate in", "navigate back in", "navigate forward in", "reload"]) {
    assert.ok(navigationFailure("navigate_page", `Unable to ${line} the selected page: boom.\n## Pages`), line);
  }
  assert.equal(navigationFailure("navigate_page", "Successfully navigated to https://e.com.\n1: Unable to navigate in the selected page: x (https://e.com)"), null);
  assert.equal(navigationFailure("evaluate_script", "Unable to reload the selected page: boom."), null);
  assert.equal(stripErrorPrefix("Error: Error: boom"), "boom");
  assert.equal(stripErrorPrefix("boom Error: x"), "boom Error: x");
});

test("lifecycle log stays bounded and crash entries omit error messages", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mab-log-"));
  try {
    const file = path.join(dir, "daemon.log");
    const log = createLifecycleLog(file, 2000);
    for (let i = 0; i < 200; i++) log("event", { i });
    const text = fs.readFileSync(file, "utf8");
    assert.ok(text.length <= 2000);
    assert.match(text, /i=199\n$/);
    assert.ok(text.split("\n").filter(Boolean).every((l) => /^\d{4}-.* event i=\d+$/.test(l)));
    const crash = JSON.stringify(describeCrash(new TypeError("https://secret.example/?token=abc")));
    assert.match(crash, /TypeError.*daemon-owner-idle\.test\.js:\d+/);
    assert.ok(!crash.includes("secret"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("closeChromeGracefully lets a slow browser finish writing its profile", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mab-close-"));
  const marker = path.join(dir, "flushed");
  const script = `
    process.on("SIGTERM", () => setTimeout(() => { require("fs").writeFileSync(${JSON.stringify(marker)}, "1"); process.exit(0); }, 3000));
    setInterval(() => {}, 1000); process.stdout.write("ready");`;
  const child = spawn(process.execPath, ["-e", script], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  try {
    await new Promise((resolve) => child.stdout.once("data", resolve));
    await closeChromeGracefully(child.pid);
    assert.ok(fs.existsSync(marker), "browser was killed before it finished shutting down");
  } finally {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
