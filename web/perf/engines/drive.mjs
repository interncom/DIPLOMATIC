// drive builds the engine bench, serves it, and runs it in headless Chromium.

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const web = join(here, "../..");
const out = join(tmpdir(), "diplomatic-entdb-bench.js");
const serveOnly = process.argv.includes("--serve");
const nums = process.argv.filter((arg) => /^\d+$/.test(arg));
const n = nums[0] ?? "100000";
const batch = nums[1] ?? "100";
const rounds = nums[2] ?? "6";

// build bundles run.ts for the browser.
async function build() {
  await esbuild.build({
    absWorkingDir: web,
    entryPoints: ["perf/engines/run.ts"],
    bundle: true,
    format: "esm",
    outfile: out,
    platform: "browser",
    target: "es2022",
  });
}

// listen serves index.html and the bundle.
async function listen(port) {
  const html = await readFile(join(here, "index.html"));
  const js = await readFile(out);
  const server = createServer((req, res) => {
    const path = req.url?.split("?")[0];
    if (path === "/bench.js") {
      res.setHeader("content-type", "text/javascript");
      res.end(js);
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(html);
  });
  await new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("listen");
  }
  return { server, port: addr.port };
}

// run opens the page in a fresh Chromium profile and prints the report.
async function run(url) {
  const profile = join(tmpdir(), "diplomatic-entdb-bench-profile");
  await rm(profile, { recursive: true, force: true });
  const chrome = spawn("chromium", [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    `--user-data-dir=${profile}`,
    "--remote-debugging-port=0",
    url,
  ], { stdio: ["ignore", "ignore", "pipe"] });
  try {
    const debugPort = await devtoolsPort(chrome.stderr);
    const pageUrl = await pageSocket(debugPort, url);
    const report = await waitReport(pageUrl);
    console.log(format(report));
    if (report.ok !== true) process.exitCode = 1;
  } finally {
    chrome.kill();
  }
}

// devtoolsPort reads the port Chromium prints on stderr.
function devtoolsPort(stream) {
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error(buf)), 15000);
    stream.on("data", (chunk) => {
      buf += chunk;
      const match = buf.match(/ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (match !== null) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    stream.on("end", () => {
      clearTimeout(timer);
      reject(new Error(buf));
    });
  });
}

// pageSocket waits for the bench page's debugger websocket.
async function pageSocket(port, url) {
  const origin = new URL(url).origin;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`);
    const list = await res.json();
    if (Array.isArray(list)) {
      for (const item of list) {
        if (
          item !== null && typeof item === "object" &&
          item.type === "page" &&
          typeof item.url === "string" && item.url.startsWith(origin) &&
          typeof item.webSocketDebuggerUrl === "string"
        ) {
          return item.webSocketDebuggerUrl;
        }
      }
    }
    await delay(100);
  }
  throw new Error("page did not open");
}

// waitReport polls the hidden report until the page writes it.
async function waitReport(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("devtools")));
  });
  let next = 1;
  const pending = new Map();
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data));
    const wait = pending.get(msg.id);
    if (wait === undefined) return;
    pending.delete(msg.id);
    wait(msg);
  });

  // send is one DevTools command.
  function send(method, params) {
    const id = next++;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve) => pending.set(id, resolve));
  }

  const deadline = Date.now() + 1800000;
  let last = "";
  try {
    while (Date.now() < deadline) {
      const status = await evalText(
        send,
        "document.getElementById('status')?.textContent ?? ''",
      );
      if (status !== "" && status !== last) {
        last = status;
        console.error(status);
      }
      const text = await evalText(
        send,
        "document.getElementById('out')?.textContent ?? ''",
      );
      if (text.startsWith("{")) return JSON.parse(text);
      await delay(200);
    }
    throw new Error("timed out");
  } finally {
    ws.close();
  }
}

// evalText evaluates expression and returns its string value.
async function evalText(send, expression) {
  const msg = await send("Runtime.evaluate", {
    expression,
    returnByValue: true,
  });
  const value = msg.result?.result?.value;
  return typeof value === "string" ? value : "";
}

// format prints the report as a table.
function format(report) {
  const lines = [report.ok === true ? "ok" : "FAIL", String(report.note ?? "")];
  lines.push("step\tidb ms\ttree ms\tbox ms\ttree/idb\tbox/tree");
  const rows = Array.isArray(report.rows) ? report.rows : [];
  for (const row of rows) {
    const idb = Number(row.idb);
    const tree = Number(row.tree);
    const box = Number(row.box);
    const ratio = idb === 0 ? "" : (tree / idb).toFixed(2);
    const over = tree === 0 ? "" : (box / tree).toFixed(2);
    lines.push(`${row.name}\t${idb}\t${tree}\t${box}\t${ratio}\t${over}`);
  }
  return lines.join("\n");
}

// delay waits ms.
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

await build();
const port = serveOnly ? 4178 : 0;
const { server, port: bound } = await listen(port);
const query = `n=${n}&batch=${batch}&rounds=${rounds}${
  serveOnly ? "" : "&auto=1"
}`;
const url = `http://127.0.0.1:${bound}/?${query}`;
if (serveOnly) {
  console.log(url);
} else {
  try {
    await run(url);
  } finally {
    server.close();
  }
}
