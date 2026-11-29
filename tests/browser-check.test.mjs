import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { getLocalBaseUrl, runBrowserCheck } from "../scripts/browser-check/harness.mjs";
import { root } from "./support/load.mjs";

test("browser checks only run against this machine", async () => {
  assert.equal(getLocalBaseUrl("http://localhost:3000/planner"), "http://localhost:3000");
  assert.equal(getLocalBaseUrl("http://127.0.0.1:4000"), "http://127.0.0.1:4000");
  assert.equal(getLocalBaseUrl(""), "http://localhost:3000");

  for (const url of [
    "https://nobojatra-re.onrender.com",
    "http://localhost.example.com",
    "http://localhost@example.com",
    "http://192.168.0.10:3000",
    "file:///etc/hosts",
  ]) {
    assert.throws(() => getLocalBaseUrl(url), /only run against localhost/, url);
  }

  // Refused before a browser starts or an account is made.
  const previous = process.env.BROWSER_BASE_URL;
  process.env.BROWSER_BASE_URL = "https://nobojatra-re.onrender.com";
  try {
    await assert.rejects(runBrowserCheck(async () => assert.fail("must not run")), /only run against localhost/);
  } finally {
    if (previous === undefined) delete process.env.BROWSER_BASE_URL;
    else process.env.BROWSER_BASE_URL = previous;
  }
});

test("browser checks stay out of CI", () => {
  const workflows = path.join(root, ".github/workflows");
  for (const file of fs.readdirSync(workflows)) {
    assert.doesNotMatch(fs.readFileSync(path.join(workflows, file), "utf8"), /browser-check/, file);
  }
});
