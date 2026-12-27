"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { parse } = require("@babel/parser");

const htmlPath = path.join(__dirname, "..", "index.html");
const html = fs.readFileSync(htmlPath, "utf8");
const scripts = [...html.matchAll(/<script\\b[^>]*type=["']text\\/babel["'][^>]*>([\\s\\S]*?)<\\/script>/gi)];

if (scripts.length === 0) {
  throw new Error("index.html 中找不到 React/Babel 主程式。");
}

scripts.forEach((match, index) => {
  parse(match[1], {
    sourceType: "script",
    plugins: ["jsx"],
    errorRecovery: false
  });
  process.stdout.write("JSX script " + (index + 1) + " syntax: OK\\n");
});
