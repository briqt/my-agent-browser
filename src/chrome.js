"use strict";

const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const net = require("node:net");
const { execFileSync, spawn } = require("node:child_process");
const { expandHome, getHomeDir } = require("./protocol.js");
const { DEFAULT_EXTRA_ARGS } = require("./config.js");

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

function probePort(port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const req = http.get(
      {
        hostname: "127.0.0.1",
        port,
        path: "/json/version",
        timeout: timeoutMs,
        createConnection: () => net.connect({ host: "127.0.0.1", port }),
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve(false);
          return;
        }
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => {
          try {
            const parsed = JSON.parse(body);
            resolve(parsed && parsed.Browser ? parsed : false);
          } catch {
            resolve(false);
          }
        });
      }
    );
    req.on("error", () => resolve(false));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForPort(port, maxWaitMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    if (await probePort(port, 1000)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function findChrome() {
  const pathNames =
    process.platform === "win32"
      ? ["chrome.exe", "google-chrome.exe", "msedge.exe", "chromium.exe", "brave.exe"]
      : process.platform === "darwin"
        ? ["google-chrome", "chromium", "microsoft-edge"]
        : [
            "google-chrome",
            "google-chrome-stable",
            "chromium-browser",
            "chromium",
            "microsoft-edge-stable",
            "microsoft-edge",
            "brave-browser",
          ];

  for (const name of pathNames) {
    try {
      const cmd = process.platform === "win32" ? "where" : "which";
      const result = execFileSync(cmd, [name], {
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
      }).trim();
      if (result) return result.split(/\r?\n/)[0];
    } catch {}
  }

  if (process.platform === "darwin") {
    const macPaths = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Arc.app/Contents/MacOS/Arc",
    ];
    for (const p of macPaths) {
      if (fs.existsSync(p)) return p;
    }
  }

  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || "";
    const programFiles = process.env.PROGRAMFILES || "C:\\Program Files";
    const programFilesX86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const winPaths = [
      path.join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(programFiles, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      path.join(localAppData, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      path.join(localAppData, "Chromium", "Application", "chrome.exe"),
    ];
    for (const p of winPaths) {
      if (fs.existsSync(p)) return p;
    }
  }

  if (process.platform === "linux") {
    const linuxPaths = [
      "/opt/google/chrome/google-chrome",
      "/opt/microsoft/msedge/msedge",
      "/usr/bin/chromium-browser",
      "/usr/bin/chromium",
      "/snap/bin/chromium",
      "/usr/bin/brave-browser",
    ];
    for (const p of linuxPaths) {
      if (fs.existsSync(p)) return p;
    }
  }

  return null;
}

// Chromium keeps only the last occurrence of a repeated switch, so a second
// --disable-features / --enable-features would silently drop the first one.
function mergeFeatureFlags(args) {
  const out = [];
  const merged = new Map();
  for (const arg of args) {
    const match = typeof arg === "string" ? /^(--(?:disable|enable)-features)=(.*)$/s.exec(arg) : null;
    if (!match) {
      out.push(arg);
      continue;
    }
    const [, flag, list] = match;
    if (!merged.has(flag)) {
      merged.set(flag, { index: out.length, names: new Set() });
      out.push(null);
    }
    for (const name of list.split(",")) {
      if (name.trim()) merged.get(flag).names.add(name.trim());
    }
  }
  for (const [flag, { index, names }] of merged) {
    out[index] = names.size > 0 ? `${flag}=${[...names].join(",")}` : null;
  }
  return out.filter((arg) => arg !== null);
}

function buildChromeArgs(b = {}, port, userDataDir) {
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--hide-crash-restore-bubble",
  ];

  if (b.headless !== false) args.push("--headless=new");
  if (b.proxy) args.push(`--proxy-server=${b.proxy}`);
  const viewport = b.viewport !== undefined ? b.viewport : "1280x720";
  if (viewport === "maximized") {
    args.push(b.headless !== false ? "--window-size=1920,1080" : "--start-maximized");
  } else if (viewport) {
    const [w, h] = String(viewport).split("x");
    args.push(`--window-size=${w},${h}`);
  }
  const extraArgs = Array.isArray(b.extraArgs) ? b.extraArgs : DEFAULT_EXTRA_ARGS;
  for (const arg of extraArgs) args.push(arg);

  // Open about:blank instead of chrome://newtab, which upstream McpContext filters out.
  if (!extraArgs.some((arg) => typeof arg === "string" && arg && !arg.startsWith("-"))) {
    args.push("about:blank");
  }

  return mergeFeatureFlags(args);
}

function buildChromeEnv(browserConfig = {}, baseEnv = process.env) {
  const env = { ...baseEnv };
  if (process.platform !== "linux") return env;

  if (!env.DISPLAY) {
    if (fs.existsSync("/tmp/.X11-unix/X0")) {
      env.DISPLAY = ":0";
    } else if (browserConfig.display) {
      env.DISPLAY = browserConfig.display;
    }
  }
  if (!env.WAYLAND_DISPLAY) {
    if (fs.existsSync("/run/user/" + (process.getuid?.() || 1000) + "/wayland-0")) {
      env.WAYLAND_DISPLAY = "wayland-0";
    }
  }
  return env;
}

function readProcessCommand(pid) {
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

// On POSIX, SingletonLock is a symlink to "<hostname>-<pid>". The hostname is ignored
// because it changes with the network on macOS. A live PID only counts as the holder
// when it is a main browser process on this profile, so a recycled PID cannot block startup.
function findProfileHolder(userDataDir, { isAlive = isProcessAlive, readCommand = readProcessCommand } = {}) {
  if (process.platform === "win32") return null;
  let target;
  try {
    target = fs.readlinkSync(path.join(userDataDir, "SingletonLock"));
  } catch {
    return null;
  }
  const match = /-(\d+)$/.exec(target);
  const pid = match ? Number(match[1]) : 0;
  if (!pid || !isAlive(pid)) return null;
  const command = readCommand(pid);
  if (!command) return pid;
  if (/\s--type=/.test(command) || !/chrom|edge|brave|\barc\b/i.test(command)) return null;
  if (!command.includes("--user-data-dir=")) return pid;
  let realDir = userDataDir;
  try { realDir = fs.realpathSync(userDataDir); } catch {}
  return command.includes(userDataDir) || command.includes(realDir) ? pid : null;
}

function clearStaleProfileLocks(userDataDir, probes) {
  const holder = findProfileHolder(userDataDir, probes);
  if (holder) {
    throw new Error(
      `Browser profile "${userDataDir}" is already in use by running browser process ${holder}. ` +
      `Close that browser first; its lock files were left untouched to avoid corrupting the profile.`
    );
  }
  for (const lockName of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    try { fs.unlinkSync(path.join(userDataDir, lockName)); } catch {}
  }
}

function launchChrome(config, port, env = process.env) {
  const b = (config && config.browser) || {};
  const homeDir = getHomeDir(env);
  const userDataDir = b.userDataDir ? expandHome(b.userDataDir) : path.join(homeDir, "user-data");
  const chromePath = findChrome();
  if (!chromePath) {
    const searchedPaths =
      process.platform === "darwin"
        ? "Google Chrome, Microsoft Edge, Chromium, Brave, Arc in /Applications and PATH"
        : process.platform === "win32"
          ? "Chrome, Edge, Brave, Chromium in Program Files, LocalAppData, and PATH"
          : "google-chrome, chromium, microsoft-edge, brave-browser via PATH and /opt";
    throw new Error(
      `Chrome/Chromium not found. Searched: ${searchedPaths}. ` +
      `Fix: (1) Install Chrome/Edge/Chromium, (2) add it to PATH, or ` +
      `(3) set "browserUrl" in "${path.join(homeDir, "config.json")}" to connect to an existing browser.`
    );
  }

  fs.mkdirSync(userDataDir, { recursive: true });
  clearStaleProfileLocks(userDataDir);

  const args = buildChromeArgs(b, port, userDataDir);
  const childEnv = buildChromeEnv(b, env);
  const child = spawn(chromePath, args, {
    detached: true,
    stdio: "ignore",
    env: childEnv,
    windowsHide: Boolean(b.headless !== false),
  });
  child.unref();
  return { pid: child.pid, chromePath, userDataDir, args };
}

function resolveBinFromPackageJson(manifestPath, source) {
  const pkg = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (pkg.name !== "chrome-devtools-mcp") return null;
  const relBin =
    typeof pkg.bin === "string"
      ? pkg.bin
      : pkg.bin && typeof pkg.bin === "object"
        ? pkg.bin["chrome-devtools-mcp"]
        : null;
  if (!relBin) return null;
  const binPath = path.resolve(path.dirname(manifestPath), relBin);
  if (!fs.existsSync(binPath)) return null;
  return { binPath, version: pkg.version || null, manifestPath, source };
}

function resolveMcpPackageFromCommandPath(commandPath) {
  if (!commandPath) return null;
  const shimDir = path.dirname(commandPath);
  const candidates = [
    path.join(shimDir, "node_modules", "chrome-devtools-mcp", "package.json"),
    path.join(shimDir, "..", "lib", "node_modules", "chrome-devtools-mcp", "package.json"),
  ];
  for (const manifest of candidates) {
    if (fs.existsSync(manifest)) {
      try {
        const resolved = resolveBinFromPackageJson(manifest, "path");
        if (resolved) return resolved;
      } catch {}
    }
  }
  try {
    let current = path.dirname(fs.realpathSync(commandPath));
    for (let i = 0; i < 8; i++) {
      const manifest = path.join(current, "package.json");
      if (fs.existsSync(manifest)) {
        const resolved = resolveBinFromPackageJson(manifest, "path");
        if (resolved) return resolved;
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  } catch {}
  return null;
}

function resolveMcpPackage({ preferBundled = true, env = process.env } = {}) {
  if (preferBundled) {
    try {
      const manifest = require.resolve("chrome-devtools-mcp/package.json");
      const resolved = resolveBinFromPackageJson(manifest, "bundled");
      if (resolved) return resolved;
    } catch {}
  }

  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    const out = execFileSync(cmd, ["chrome-devtools-mcp"], {
      encoding: "utf8",
      env,
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
    for (const line of out.split(/\r?\n/).filter(Boolean)) {
      const resolved = resolveMcpPackageFromCommandPath(line);
      if (resolved) return resolved;
    }
  } catch {}

  return null;
}

function localBrowserUrl(port) {
  return `http://127.0.0.1:${port}`;
}

function buildMcpArgs(browserUrl, { platform = process.platform } = {}) {
  const isWs = /^wss?:\/\//i.test(browserUrl);
  return [
    isWs ? `--wsEndpoint=${browserUrl}` : `--browserUrl=${browserUrl}`,
    "--no-usage-statistics",
    "--no-performance-crux",
    "--experimental-structured-content",
    "--memory-debugging",
    "--category-network-mocks",
    "--category-webauthn",
    "--experimental-vision",
    "--background-new-pages",
    // Human-in-the-loop DevTools comments open a focused window; not useful for automation.
    "--no-devtools-comments",
    platform === "win32" ? "--allow-unrestricted-paths" : "--workspace=/",
  ];
}

function buildMcpEnv(baseEnv = process.env) {
  const loopback = ["127.0.0.1", "localhost"];
  const existing = baseEnv.no_proxy || baseEnv.NO_PROXY || "";
  const entries = existing ? existing.split(",").map((s) => s.trim()).filter(Boolean) : [];
  for (const addr of loopback) {
    if (!entries.includes(addr)) entries.push(addr);
  }
  const merged = entries.join(",");
  return {
    ...baseEnv,
    no_proxy: merged,
    NO_PROXY: merged,
    CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: "1",
    CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY: "1",
  };
}

module.exports = {
  isProcessAlive,
  probePort,
  waitForPort,
  findChrome,
  mergeFeatureFlags,
  buildChromeArgs,
  buildChromeEnv,
  findProfileHolder,
  clearStaleProfileLocks,
  launchChrome,
  resolveBinFromPackageJson,
  resolveMcpPackageFromCommandPath,
  resolveMcpPackage,
  localBrowserUrl,
  buildMcpArgs,
  buildMcpEnv,
};
