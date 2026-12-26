const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { Collector } = require("../main/normalize");
const { parseRecord } = require("../main/sources/records");
const { collectT3Usage } = require("../main/t3-usage");
const ts = Date.UTC(2026, 1, 1);
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cinder-t3-"));
  const dir = path.join(home, "userdata");
  fs.mkdirSync(dir);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const key of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "ANTIGRAVITY_DATA_DIR"]) {
    const old = process.env[key];
    delete process.env[key];
    t.after(() => {
      if (old !== undefined) process.env[key] = old;
      else delete process.env[key];
    });
  }
  return {
    home,
    write: (name, data) => fs.writeFileSync(path.join(dir, "usage-" + name + ".json"), JSON.stringify(data))
  };
}
const row = [ts, 0, 0, 10, 20, 5, 8, 2, "id", null, 0, null, null, 3];
const cache = (files) => ({ version: 18, models: ["claude-opus-5-6", "gpt-6.1-sol"], sessions: ["a", "b"], files });
test("T3 fills missing transcripts and compressed Codex history once, preserving native records", async (t) => {
  const { home, write } = fixture(t);
  const c = new Collector();
  const file = path.join(home, "native.jsonl");
  fs.writeFileSync(file, "");
  await c.scanFile("claude", home, file, (out) =>
    out.add({ source: "claude", ts, session: "a", dedup: "id", model: "claude-opus-5-6", input: 1 })
  );
  const codex = [ts, 1, 1, 5, 20, 0, 9, 4, "response", null, 1, null];
  write(
    "scan-cache-v18",
    cache({
      [file]: { p: "claude", r: [row] },
      moved: { p: "claude", r: [row, [...row.slice(0, 8), "other", ...row.slice(9)]] },
      "session.jsonl.zst": { p: "codex", r: [codex, codex] },
      invalid: { p: "codex", r: [null, [], [ts, 99, 0, 1, 1, 1, 1, 1, "bad"]] }
    })
  );
  collectT3Usage(c, home);
  assert.equal(c.entries.length, 3);
  assert.equal(c.entries[0].input, 1);
  assert.equal(c.entries[1].cacheWrite1h, 3);
  assert.equal(c.entries[2].output, 9);
  assert.equal(c.entries[2].speed, "fast");
  assert.equal(c.sources.get("claude").entries, 2);
  assert.equal(c.sources.get("codex").files, 1);
  const native = new Collector();
  native.add({ source: "codex", ts: ts + 100, session: "b", input: 1 });
  process.env.CLAUDE_CONFIG_DIR = home;
  collectT3Usage(native, home);
  assert.equal(native.entries.length, 1);
  write("scan-cache-v18", { ...cache({ missing: { p: "codex", r: [codex] } }), version: 99 });
  const fresh = new Collector();
  collectT3Usage(fresh, home);
  assert.equal(fresh.entries.length, 0);
});
test("Antigravity aliases share a request across databases and model IDs resolve missing names", (t) => {
  const { home, write } = fixture(t);
  const event = [ts, 0, 1, 4, 2, 0, 10, 5, "antigravity:11:a", 42, 0, 0, ["antigravity:7:b"]];
  write("antigravity-cache-v1", {
    version: 1,
    strings: ["", "session", "gemini-4-neon"],
    databases: { first: { m: [[42, 2]], c: [event] }, second: { c: [[ts, 2, 1, 4, 2, 0, 10, 5, "antigravity:12:b"]] } }
  });
  const c = new Collector();
  collectT3Usage(c, home);
  assert.equal(c.entries.length, 1);
  assert.equal(c.entries[0].model, "gemini-4-neon");
  assert.equal(c.entries[0].output, 10);
});
test("Codex history forks omit inherited counters only on the first event", () => {
  const state = {};
  const parse = (type, payload) => parseRecord("codex", { type, timestamp: ts, payload }, "fork.jsonl", state)[0];
  parse("session_meta", { id: "child", history_base: { thread_id: "parent" } });
  const count = (input) =>
    parse("event_msg", {
      type: "token_count",
      info: {
        total_token_usage: { input_tokens: input, cached_input_tokens: 100, output_tokens: 25 },
        last_token_usage: { input_tokens: 10, cached_input_tokens: 3, output_tokens: 1 }
      }
    });
  const first = count(200);
  assert.deepEqual([first.input, first.cacheRead, first.output], [7, 3, 1]);
  assert.equal(count(205).input, 5);
});
