"use strict";

const { chromium } = require("playwright");
const { spawn } = require("node:child_process");

(async () => {
  const server = spawn("python3", ["-m", "http.server", "4173", "--bind", "127.0.0.1"], {
    stdio: "ignore",
    detached: true
  });
  let browser;
  try {
    await new Promise((resolve, reject) => {
      const started = Date.now();
      const poll = () => {
        fetch("http://127.0.0.1:4173/").then(response => {
          if (response.ok) return resolve();
          if (Date.now() - started > 10000) reject(new Error("Local web server did not start."));
          else setTimeout(poll, 150);
        }).catch(() => {
          if (Date.now() - started > 10000) reject(new Error("Local web server did not start."));
          else setTimeout(poll, 150);
        });
      };
      poll();
    });

    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const pageErrors = [];
    const consoleErrors = [];
    page.on("pageerror", error => pageErrors.push(error.stack || error.message));
    page.on("console", message => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });

    const response = await page.goto("http://127.0.0.1:4173/", {
      waitUntil: "domcontentloaded",
      timeout: 60000
    });
    if (!response || !response.ok()) {
      throw new Error("App returned an invalid HTTP response: " + (response && response.status()));
    }

    try {
      await page.waitForFunction(() => {
        const root = document.getElementById("root");
        return !!root && root.children.length > 0;
      }, { timeout: 45000 });
    } catch (error) {
      process.stdout.write("Page errors:\\n" + pageErrors.join("\\n---\\n") + "\\n");
      process.stdout.write("Console errors:\\n" + consoleErrors.join("\\n---\\n") + "\\n");
      await page.screenshot({ path: "/tmp/vocab-smoke-failure.png", fullPage: true }).catch(() => {});
      throw error;
    }

    await page.waitForTimeout(3000);
    const summary = await page.locator("#root").innerText().catch(() => "");
    process.stdout.write("Rendered root text (first 500 chars):\n" + summary.slice(0, 500) + "\n");

    if (pageErrors.length) {
      throw new Error("Browser runtime errors:\n" + pageErrors.join("\n---\n"));
    }

    const bodyText = await page.locator("body").innerText();
    if (!bodyText.trim()) throw new Error("The document rendered an empty body.");
    if (/正在初始化單字庫/.test(bodyText) && !/Lexicon Studio/.test(bodyText)) {
      throw new Error("App remained on its initial loading screen.");
    }
    process.stdout.write("Browser smoke test: PASS\n");
  } finally {
    if (browser) await browser.close();
    try { process.kill(-server.pid, "SIGTERM"); } catch {}
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
