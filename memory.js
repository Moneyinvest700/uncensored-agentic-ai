'use strict';
/*
 * memory.js — agentchat ka persistent memory (runs + steps).
 * Store: SQLite (node:sqlite, Node 22) at /opt/agentchat/memory.db
 * Kaam: har run ka record (task, steps, results, timestamp) + naye run me
 * pichhle relevant runs ka chhota digest (recall).
 * Kuch naya capability nahi: sirf padhna/likhna apni hi DB me.
 */

const path = require('path');
const fs = require('fs');

const DB_PATH = process.env.AGENTCHAT_DB || path.join(__dirname, 'memory.db');

let db = null;
let disabled = false;

function init() {
  if (db || disabled) return db;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(DB_PATH);
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        sid TEXT,
        model TEXT,
        task TEXT NOT NULL,
        answer TEXT,
        steps INTEGER DEFAULT 0,
        ok INTEGER,
        ms INTEGER,
        status TEXT,
        recalled TEXT
      );
      CREATE TABLE IF NOT EXISTS steps (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER NOT NULL,
        n INTEGER,
        ts TEXT,
        tool TEXT,
        args TEXT,
        thought TEXT,
        ok INTEGER,
        result TEXT,
        ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_runs_started ON runs(started_at);
      CREATE INDEX IF NOT EXISTS idx_steps_run ON steps(run_id);
    `);
    try { fs.chmodSync(DB_PATH, 0o600); } catch (e) {}
  } catch (e) {
    disabled = true;
    console.log('memory disabled:', e.message);
  }
  return db;
}

function nowIso() { return new Date().toISOString(); }

function startRun(o) {
  o = o || {};
  const d = init();
  if (!d) return null;
  try {
    const st = d.prepare('INSERT INTO runs (started_at, sid, model, task, recalled) VALUES (?,?,?,?,?)');
    const r = st.run(nowIso(), String(o.sid || ''), String(o.model || ''), String(o.task || '').slice(0, 4000), JSON.stringify(o.recalled || []));
    return Number(r.lastInsertRowid);
  } catch (e) { console.log('memory startRun failed', e.message); return null; }
}

function addStep(runId, s) {
  if (!runId) return null;
  const d = init();
  if (!d) return null;
  s = s || {};
  try {
    const st = d.prepare('INSERT INTO steps (run_id, n, ts, tool, args, thought) VALUES (?,?,?,?,?,?)');
    const r = st.run(runId, Number(s.n || 0), nowIso(), String(s.tool || ''), String(s.args || '').slice(0, 800), String(s.thought || '').slice(0, 800));
    return Number(r.lastInsertRowid);
  } catch (e) { console.log('memory addStep failed', e.message); return null; }
}

function finishStep(stepId, o) {
  if (!stepId) return;
  const d = init();
  if (!d) return;
  o = o || {};
  try {
    d.prepare('UPDATE steps SET ok = ?, result = ?, ms = ? WHERE id = ?')
      .run(o.ok === undefined ? null : (o.ok ? 1 : 0), String(o.result || '').slice(0, 1200), Number(o.ms || 0), stepId);
  } catch (e) { console.log('memory finishStep failed', e.message); }
}

function endRun(runId, o) {
  if (!runId) return;
  const d = init();
  if (!d) return;
  o = o || {};
  try {
    const row = d.prepare('SELECT started_at FROM runs WHERE id = ?').get(runId);
    const ms = row && row.started_at ? (Date.now() - new Date(row.started_at).getTime()) : 0;
    d.prepare('UPDATE runs SET ended_at = ?, answer = ?, steps = ?, ok = ?, ms = ?, status = ? WHERE id = ?')
      .run(nowIso(), String(o.answer || '').slice(0, 6000), Number(o.steps || 0), o.ok ? 1 : 0, ms, String(o.status || 'done'), runId);
  } catch (e) { console.log('memory endRun failed', e.message); }
}

function shape(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    started_at: row.started_at,
    ended_at: row.ended_at,
    sid: row.sid,
    model: row.model,
    task: row.task,
    answer: row.answer,
    steps: Number(row.steps || 0),
    ok: row.ok === null || row.ok === undefined ? null : !!row.ok,
    ms: Number(row.ms || 0),
    status: row.status
  };
}

function recent(limit, sid) {
  const d = init();
  if (!d) return [];
  const n = Math.max(1, Math.min(200, Number(limit) || 20));
  try {
    const rows = sid
      ? d.prepare('SELECT * FROM runs WHERE sid = ? ORDER BY id DESC LIMIT ?').all(String(sid), n)
      : d.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT ?').all(n);
    return rows.map(shape);
  } catch (e) { return []; }
}

function getRun(id) {
  const d = init();
  if (!d) return null;
  try {
    const row = d.prepare('SELECT * FROM runs WHERE id = ?').get(Number(id));
    if (!row) return null;
    const steps = d.prepare('SELECT n, ts, tool, args, thought, ok, result, ms FROM steps WHERE run_id = ? ORDER BY n ASC, id ASC').all(Number(id));
    return { run: shape(row), steps: steps.map(function (s) {
      return { n: Number(s.n), ts: s.ts, tool: s.tool, args: s.args, thought: s.thought, ok: s.ok === null ? null : !!s.ok, result: s.result, ms: Number(s.ms || 0) };
    }) };
  } catch (e) { return null; }
}

function search(q, limit) {
  const d = init();
  if (!d) return [];
  const term = String(q || '').trim();
  if (!term) return recent(limit);
  const n = Math.max(1, Math.min(100, Number(limit) || 20));
  const like = '%' + term + '%';
  try {
    return d.prepare('SELECT * FROM runs WHERE task LIKE ? OR answer LIKE ? ORDER BY id DESC LIMIT ?').all(like, like, n).map(shape);
  } catch (e) { return []; }
}

/* ---------- recall: naye kaam ke liye pichhle relevant runs ---------- */

const STOP = ('karo kar do de se ka ki ko me mein aur hai ho kya ye yeh ek ek is the a an to of and for my me please ' +
  'notepad kholo khol likho likh type open close band screenshot').split(/\s+/).filter(Boolean);

function tokens(s) {
  return String(s || '').toLowerCase()
    .replace(/[^a-z0-9\u0900-\u097F\s]/g, ' ')
    .split(/\s+/)
    .filter(function (w) { return w.length >= 3 && STOP.indexOf(w) === -1; })
    .slice(0, 24);
}

function fmtDate(iso) {
  try {
    const dt = new Date(iso);
    const opts = { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false };
    return new Intl.DateTimeFormat('en-GB', opts).format(dt).replace(',', '');
  } catch (e) { return String(iso || '').slice(0, 16); }
}

function toolsOf(runId) {
  const d = init();
  if (!d) return '';
  try {
    const rows = d.prepare('SELECT tool FROM steps WHERE run_id = ? ORDER BY n ASC, id ASC').all(Number(runId));
    return rows.map(function (r) { return r.tool; }).filter(Boolean).slice(0, 8).join(' -> ');
  } catch (e) { return ''; }
}

function recall(task, opts) {
  opts = opts || {};
  const d = init();
  if (!d) return { text: '', ids: [] };
  const want = Math.max(0, Math.min(5, opts.limit === undefined ? 3 : opts.limit));
  const tks = tokens(task);
  if (!tks.length || !want) return { text: '', ids: [] };
  let rows = [];
  try { rows = d.prepare('SELECT * FROM runs WHERE ended_at IS NOT NULL ORDER BY id DESC LIMIT 80').all(); } catch (e) { return { text: '', ids: [] }; }
  const scored = [];
  const nowMs = Date.now();
  rows.forEach(function (row) {
    const hay = String(row.task || '') + ' ' + String(row.answer || '');
    const hayLower = hay.toLowerCase();
    let score = 0;
    tks.forEach(function (t) { if (hayLower.indexOf(t) !== -1) score += 3; });
    if (score === 0) return;
    const ageDays = (nowMs - new Date(row.started_at).getTime()) / 86400000;
    if (ageDays < 1) score += 3; else if (ageDays < 7) score += 2; else if (ageDays < 30) score += 1;
    if (opts.sid && row.sid === opts.sid) score += 1;
    if (row.ok) score += 1;
    scored.push({ score: score, row: row });
  });
  scored.sort(function (a, b) { return b.score - a.score; });
  const picked = scored.slice(0, want);
  if (!picked.length) return { text: '', ids: [] };
  const lines = picked.map(function (p, i) {
    const r = p.row;
    const tools = toolsOf(r.id);
    const ans = String(r.answer || '').replace(/\s+/g, ' ').slice(0, 180);
    return (i + 1) + ') [' + fmtDate(r.started_at) + '] KAAM: ' + String(r.task || '').replace(/\s+/g, ' ').slice(0, 160) +
      '\n   KYA HUA: ' + (ans || (r.ok ? 'steps chale' : 'pura nahi hua')) +
      (tools ? '\n   STEPS: ' + tools : '') +
      (r.ok ? '' : '\n   (ye pichhla kaam pura nahi hua tha)');
  });
  return { text: lines.join('\n'), ids: picked.map(function (p) { return Number(p.row.id); }) };
}

function stats() {
  const d = init();
  if (!d) return { enabled: false, runs: 0, steps: 0 };
  try {
    const r = d.prepare('SELECT COUNT(*) AS c FROM runs').get();
    const s = d.prepare('SELECT COUNT(*) AS c FROM steps').get();
    return { enabled: true, runs: Number(r.c || 0), steps: Number(s.c || 0), path: DB_PATH };
  } catch (e) { return { enabled: true, runs: 0, steps: 0 }; }
}

module.exports = { startRun, addStep, finishStep, endRun, recent, getRun, search, recall, stats, DB_PATH };
