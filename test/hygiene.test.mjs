import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const FORBIDDEN_TERMS = [
  ["kimi", " work"].join(""),
  ["jq", "183"].join(""),
  ["fox", "mail"].join(""),
  ["Moko", "King"].join(""),
  ["深海", "群聊"].join(""),
  ["雪", "团"].join(""),
  ["望", "舒"].join(""),
  ["鱼", "鱼"].join(""),
  ["泡", "泡"].join(""),
  ["珊", "瑚"].join(""),
  ["艾", "玛"].join(""),
  ["樱", "羽"].join(""),
  ["主", "上"].join(""),
  ["m", "code"].join(""),
  ["connector", "__"].join("")
].map((term) => term.toLowerCase());

const DRIVE_PATH_RE = /(?<![a-zA-Z0-9])[a-zA-Z]:[\\/]/;

function listFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...listFiles(full));
    else if (st.isFile()) out.push(full);
  }
  return out;
}

test("仓库卫生：UTF-8 无 BOM、零 CR、无禁用词、无盘符路径、无依赖目录", () => {
  const files = listFiles(ROOT).filter((file) => !relative(ROOT, file).startsWith(`.git${"/"}`));
  for (const file of files) {
    const rel = relative(ROOT, file);
    assert.ok(!rel.split(/[\\/]/).includes("node_modules"), `${rel} must not include node_modules`);
    assert.ok(!rel.split(/[\\/]/).includes("__pycache__"), `${rel} must not include __pycache__`);
    assert.notEqual(rel.split(/[\\/]/)[0], ".github", "CI workflow belongs in ci/ until user copies it");

    const raw = readFileSync(file);
    assert.equal(raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, false, `${rel} has UTF-8 BOM`);
    assert.equal(raw.includes(13), false, `${rel} contains CR bytes`);

    const text = raw.toString("utf8");
    const lower = text.toLowerCase();
    for (const term of FORBIDDEN_TERMS) {
      assert.equal(lower.includes(term), false, `${rel} contains forbidden term`);
    }
    assert.equal(DRIVE_PATH_RE.test(text), false, `${rel} contains an absolute drive-letter path`);
  }
});

test("发布元数据与 CI 文件符合开源分发约定", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.name, "dsh-agent-guard-lite");
  assert.equal(pkg.version, "0.1.0");
  assert.equal(pkg.license, "MIT");
  assert.equal(pkg.type, "module");
  assert.equal(pkg.main, "lib/index.js");
  assert.equal(pkg.scripts.test, "node --test test/*.test.mjs");
  assert.equal(pkg.dsh.bundle.patch, "./cordis.patch.yml");
  assert.equal(pkg.dsh.client.platform, "web");
  assert.equal(pkg.dependencies, undefined, "tests and core need zero npm dependencies");

  for (const required of ["LICENSE", ".gitattributes", ".gitignore", "README.md", "README.zh.md", "ci/test.yml"]) {
    assert.equal(existsSync(join(ROOT, required)), true, `${required} is missing`);
  }

  const license = readFileSync(join(ROOT, "LICENSE"), "utf8");
  assert.ok(license.includes("Copyright (c) 2027 kimfirefly"));
  assert.equal(readFileSync(join(ROOT, ".gitattributes"), "utf8"), "* text=auto eol=lf\n");

  const ci = readFileSync(join(ROOT, "ci/test.yml"), "utf8");
  assert.ok(ci.includes("npm test"));
  assert.ok(ci.includes('"20"') && ci.includes('"22"'));
});
