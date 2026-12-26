const fs = require("node:fs");
const path = require("node:path");
const { HOME, readJson } = require("./io");
const { resolveModel } = require("./sources/antigravity");

function readCache(dir, name, version, collector) {
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) return;
  try {
    const data = readJson(file);
    if (data?.version === version) return data;
  } catch (error) {
    collector.diagnostics.push({ source: "cache", file, message: error.message });
  }
}

// Both cache formats store input net of cache hits and output inclusive of reasoning.
function decode(row, models, sessions, fallbackModel) {
  if (
    !Array.isArray(row) ||
    !Number.isSafeInteger(row[0]) ||
    row[0] < 1e12 ||
    !Number.isInteger(row[1]) ||
    !Number.isInteger(row[2]) ||
    row.length < 9 ||
    !row.slice(3, 8).every((n) => Number.isSafeInteger(n) && n >= 0)
  )
    return;
  const model = models[row[1]] || fallbackModel,
    session = sessions[row[2]];
  if (typeof model !== "string" || !model || typeof session !== "string" || !session) return;
  return {
    ts: row[0],
    model,
    session,
    input: row[3],
    cacheRead: row[4],
    cacheWrite: row[5],
    output: row[6],
    reasoning: row[7],
    reasoningIncluded: true
  };
}

function supplement(collector, dir, record, imported) {
  if (!collector.add(record)) return;
  const source = record.source;
  let meta = collector.sources.get(source);
  if (!meta) {
    meta = { source, dir, files: 0, entries: 0 };
    collector.sources.set(source, meta);
  }
  if (!imported.has(source)) {
    meta.files++;
    imported.add(source);
  }
  meta.entries++;
}

function readHistory(data, collector, dir) {
  if (!Array.isArray(data?.models) || !Array.isArray(data.sessions) || !data.files) return;
  const nativeSessions = new Set(collector.entries.filter((e) => e.source === "codex").map((e) => e.session)),
    ids = new Set(),
    imported = new Set();
  for (const [file, value] of Object.entries(collector.cacheOut)) {
    if (file.startsWith("codex:")) {
      // Native Codex counters and cached responses use different timestamps.
      // Reserve response IDs before importing any compressed or moved copies.
      for (const e of value.e) nativeSessions.add(e.session);
      const rows = data.files[file.slice("codex:".length)]?.r;
      if (Array.isArray(rows)) for (const row of rows) if (typeof row?.[8] === "string") ids.add(row[8]);
    } else if (file.startsWith("claude:")) {
      for (const e of value.e) if (e.dedup) ids.add(e.dedup);
    }
  }
  for (const [file, value] of Object.entries(data.files)) {
    const source = value?.p;
    if (!Array.isArray(value?.r) || !["codex", "claude"].includes(source)) continue;
    const codex = source === "codex";
    if (process.env[codex ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"] || collector.cacheOut[source + ":" + file]) continue;
    for (const row of value.r) {
      const entry = decode(row, data.models, data.sessions);
      if (!entry || (codex && nativeSessions.has(entry.session))) continue;
      const id = row[8] ?? JSON.stringify([source, entry.session, ...row.slice(0, 8)]);
      if (typeof id !== "string" || !id || ids.has(id)) continue;
      ids.add(id);
      supplement(
        collector,
        dir,
        {
          ...entry,
          source,
          provider: codex ? "openai" : "anthropic",
          project: "T3 Code",
          speed: row[10] === 1 ? "fast" : "standard",
          cacheWrite1h: !codex && Number.isSafeInteger(row[13]) ? Math.max(0, Math.min(entry.cacheWrite, row[13])) : 0
        },
        imported
      );
    }
  }
}

function readAntigravity(data, collector, dir) {
  if (!Array.isArray(data?.strings) || !data.databases) return;
  const ids = new Set(),
    imported = new Set();
  for (const [file, value] of Object.entries(collector.cacheOut))
    if (file.startsWith("antigravity:")) for (const e of value.e) if (e.dedup) ids.add(e.dedup);
  for (const db of Object.values(data.databases)) {
    if (!Array.isArray(db?.c)) continue;
    const models = new Map((Array.isArray(db.m) ? db.m : []).filter(Array.isArray));
    for (const row of db.c) {
      if (!Array.isArray(row)) continue;
      const entry = decode(row, data.strings, data.strings, data.strings[models.get(row[9])]);
      if (!entry) continue;
      const aliases = [row[8], ...(Array.isArray(row[12]) ? row[12] : [])]
        .filter((x) => typeof x === "string" && x)
        .map((x) => x.replace(/^antigravity:\d+:/, ""));
      if (!aliases.length) continue;
      const seen = aliases.some((id) => ids.has(id));
      for (const id of aliases) ids.add(id);
      if (!seen)
        supplement(
          collector,
          dir,
          { ...entry, ...resolveModel(entry.model), source: "antigravity", project: "T3 Code" },
          imported
        );
    }
  }
}

function collectT3Usage(collector, home = process.env.CINDER_T3_HOME || path.join(HOME, ".t3")) {
  const dir = path.join(home, "userdata");
  if (!process.env.CODEX_HOME || !process.env.CLAUDE_CONFIG_DIR)
    readHistory(readCache(dir, "usage-scan-cache-v18.json", 18, collector), collector, dir);
  if (!process.env.ANTIGRAVITY_DATA_DIR)
    readAntigravity(readCache(dir, "usage-antigravity-cache-v1.json", 1, collector), collector, dir);
}
module.exports = { collectT3Usage };
