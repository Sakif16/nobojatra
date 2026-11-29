/**
 * Runs checks against the real app in a headless browser, signed in to a
 * throwaway account that is always deleted at the end.
 *
 * It is for a developer's own machine, not CI, and needs no packages. It
 * refuses to run against anything but localhost. The account still goes in
 * whichever database the dev server uses, so it only ever deletes the account
 * it made.
 *
 * 1. Start the app with email off, so sign-up needs no verification:
 *      MAILJET_API_KEY= MAILJET_SECRET_KEY= MAIL_FROM= pnpm exec next dev -p 3000
 * 2. Write a check that imports `runBrowserCheck`, and run it:
 *      BROWSER_PATH=/path/to/chrome node --env-file=.env my-check.mjs
 *
 * BROWSER_PATH     Chrome, Chromium or headless_shell. Required.
 * BROWSER_BASE_URL Defaults to http://localhost:3000, the only address Better
 *                  Auth accepts unless BETTER_AUTH_URL says otherwise.
 * MONGODB_URI      Optional. When set, the account's records are counted
 *                  after deletion, to confirm that none are left.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const USER_COLLECTIONS = ["triphistories", "savedtrips", "userprofiles", "alerts", "assistantconversations", "tripreminders"];

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The app's address, or an error if it is not on this machine. */
export function getLocalBaseUrl(value = process.env.BROWSER_BASE_URL) {
  const url = new URL(value || "http://localhost:3000");

  if (!["http:", "https:"].includes(url.protocol) || !LOCAL_HOSTS.has(url.hostname)) {
    throw new Error(`Browser checks only run against localhost, not ${url.hostname}.`);
  }

  return url.origin;
}

async function openBrowser(executable, profileDir) {
  const browser = spawn(
    executable,
    ["--headless", "--remote-debugging-port=0", `--user-data-dir=${profileDir}`, "--window-size=1440,900", "about:blank"],
    { stdio: "ignore" },
  );
  let failure = null;
  browser.on("error", (error) => (failure = error));

  // With port 0 the browser picks a free port and writes it here, so this
  // can't attach to someone else's browser.
  const portFile = path.join(profileDir, "DevToolsActivePort");

  for (let tries = 0; tries < 60; tries += 1) {
    if (failure) throw new Error(`The browser could not start: ${failure.message}`);
    if (browser.exitCode !== null) throw new Error(`The browser exited with code ${browser.exitCode}.`);

    const port = fs.existsSync(portFile) ? fs.readFileSync(portFile, "utf8").split("\n")[0] : "";

    if (port) {
      const targets = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).catch(() => []);
      const target = targets.find(({ type }) => type === "page");
      if (target) return { browser, socketUrl: target.webSocketDebuggerUrl };
    }
    await sleep(250);
  }

  browser.kill();
  throw new Error("The browser did not start in time.");
}

async function connect(socketUrl, base) {
  const socket = new WebSocket(socketUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error("Could not connect to the browser."));
  });

  let nextId = 0;
  const waiting = new Map();
  const requests = [];
  const errors = [];
  let faults = [];

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      nextId += 1;
      waiting.set(nextId, { resolve, reject });
      socket.send(JSON.stringify({ id: nextId, method, params }));
    });

  async function onPaused({ requestId, request }) {
    const route = request.url.replace(base, "");
    const fault = faults.find(({ match }) => match(route, request.method));

    if (!fault) return send("Fetch.continueRequest", { requestId });
    if (fault.delay) await sleep(fault.delay);
    if (fault.block) return send("Fetch.failRequest", { requestId, errorReason: "ConnectionFailed" });
    if (!fault.status) return send("Fetch.continueRequest", { requestId });

    return send("Fetch.fulfillRequest", {
      requestId,
      responseCode: fault.status,
      responseHeaders: Object.entries({ "content-type": "application/json", ...fault.headers })
        .map(([name, value]) => ({ name, value: String(value) })),
      body: Buffer.from(typeof fault.body === "string" ? fault.body : JSON.stringify(fault.body ?? {})).toString("base64"),
    });
  }

  socket.onclose = () => {
    for (const { reject } of waiting.values()) reject(new Error("The browser closed."));
    waiting.clear();
  };
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);

    if (message.id) {
      const call = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error) call?.reject(new Error(message.error.message));
      else call?.resolve(message.result);
    } else if (message.method === "Fetch.requestPaused") {
      // A page that has moved on cancels its requests. That is not a fault.
      onPaused(message.params).catch(() => {});
    } else if (message.method === "Network.requestWillBeSent") {
      const { url, method, postData } = message.params.request;
      requests.push({ url: url.replace(base, ""), method, body: postData });
    } else if (message.method === "Runtime.exceptionThrown") {
      const { exception, text } = message.params.exceptionDetails;
      errors.push(exception?.description ?? text);
    }
  };

  /** Runs an expression in the page and returns its (awaited) value. */
  async function evaluate(expression) {
    const { result, exceptionDetails } = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }

  /** Waits for an expression to be truthy. */
  async function until(expression, label = expression, timeout = 45_000) {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(150)) {
      try {
        if (await evaluate(`!!(${expression})`)) return;
      } catch {
        // The page is changing; look again.
      }
    }
    throw new Error(`Timed out waiting for: ${label}`);
  }

  for (const domain of ["Page", "Runtime", "Network"]) await send(`${domain}.enable`);

  return {
    send,
    evaluate,
    until,
    /** Every request the page has made, and every script error it has thrown. */
    requests,
    errors,
    async go(route, ready = "true") {
      await send("Page.navigate", { url: base + route });
      await sleep(300);
      await until(`document.readyState === "complete" && (${ready})`, `${route} to load`);
    },
    /** Calls one of the app's endpoints from the page, as the signed-in user. */
    api(route, method = "GET", body) {
      return evaluate(`fetch(${JSON.stringify(route)}, {
        method: ${JSON.stringify(method)},
        ${body === undefined ? "" : `headers: { "Content-Type": "application/json" }, body: ${JSON.stringify(JSON.stringify(body))},`}
      }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }))`);
    },
    /** Types as a person would, one character at a time. */
    async type(selector, text) {
      await evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.focus(); e.click(); e.select?.(); return true; })()`);
      for (const character of text) {
        await send("Input.insertText", { text: character });
        await sleep(60);
      }
    },
    async screenshot(file) {
      const { data } = await send("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(file, Buffer.from(data, "base64"));
    },
    async setWidth(width, height = 860) {
      await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 700 });
    },
    async setOffline(offline) {
      await send("Network.emulateNetworkConditions", { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    },
    /**
     * Breaks matching requests in this browser only. Each fault has a
     * `match(route, method)`, and either `block: true`, or a `status` with an
     * optional `body` and `headers`. `delay` alone just makes it slow.
     */
    async setFaults(next) {
      faults = next;
      if (next.length > 0) await send("Fetch.enable", { patterns: [{ urlPattern: `${base}/*` }] });
      else await send("Fetch.disable");
    },
    close: () => socket.close(),
  };
}

/** Counts what the account left behind. Reads only, and only its own records. */
async function countLeftovers(userId, email) {
  const { default: mongoose } = await import("mongoose");
  await mongoose.connect(process.env.MONGODB_URI, { dbName: process.env.MONGODB_DB || "nobojatra" });

  try {
    const { db } = mongoose.connection;
    const counts = { user: await db.collection("user").countDocuments({ email }) };
    for (const name of USER_COLLECTIONS) counts[name] = await db.collection(name).countDocuments({ userId });
    return counts;
  } finally {
    await mongoose.disconnect();
  }
}

/**
 * Signs up a throwaway account, runs `run({ page, check, userId })`, deletes
 * the account, and sets a failing exit code if any check failed.
 */
export async function runBrowserCheck(run) {
  const base = getLocalBaseUrl();
  const executable = process.env.BROWSER_PATH;
  if (!executable) throw new Error("Set BROWSER_PATH to a Chrome, Chromium or headless_shell executable.");

  const email = `ui-audit-${Date.now()}@example.test`;
  const password = `Aa1!${randomUUID()}`;
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "nobojatra-check-"));
  const results = [];
  const check = (name, ok, detail = "") => {
    results.push(Boolean(ok));
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  -> ${detail}` : ""}`);
  };

  let browser = null;
  let page = null;
  let userId = null;
  let signUpSent = false;
  // Ctrl+C still deletes the account: the check stops, then cleans up.
  let interrupt;
  const interrupted = new Promise((_, reject) => {
    interrupt = () => reject(new Error("Interrupted."));
  });
  interrupted.catch(() => {});
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);

  try {
    const opened = await openBrowser(executable, profileDir);
    browser = opened.browser;
    page = await connect(opened.socketUrl, base);
    await page.go("/signup");

    signUpSent = true;
    const signUp = await page.api("/api/auth/sign-up/email", "POST", { name: "UI Audit", email, password });
    userId = signUp.body?.user?.id ?? null;
    if (!userId) throw new Error(`Sign-up failed with status ${signUp.status}.`);
    page.errors.length = 0;

    await Promise.race([run({ page, check, userId }), interrupted]);
  } catch (error) {
    check("the checks ran to the end", false, error.message);
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);

    if (signUpSent) {
      try {
        // Undo anything a check may have left on, and leave the page it broke.
        await page.setFaults([]);
        await page.setOffline(false);
        await page.go("/signin");
        const deleted = await page.api("/api/profile", "DELETE", { confirmation: "DELETE", password });
        check("the throwaway account was deleted", deleted.status === 200, `status ${deleted.status}`);

        if (process.env.MONGODB_URI && userId) {
          const left = await countLeftovers(userId, email);
          check("nothing of it is left in the database", Object.values(left).every((n) => n === 0), JSON.stringify(left));
        }
      } catch (error) {
        check("cleanup", false, `${error.message} Delete this account by hand: ${email}`);
      }
    }

    page?.close();
    if (browser && browser.exitCode === null) {
      const exited = new Promise((resolve) => browser.once("exit", resolve));
      browser.kill();
      await Promise.race([exited, sleep(3_000)]);
    }
    fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 3 });
  }

  console.log(`${results.filter(Boolean).length}/${results.length} passed`);
  if (!results.every(Boolean)) process.exitCode = 1;
}
