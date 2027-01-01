# Uncensored Agentic Ai — HANDOVER

Ek chat page: **dimaag** VPS par (Venice uncensored model, OpenAI-format gateway) aur **haath** user ke Windows PC par (PC bridge — screen, click/type, cmd/powershell, files).
PC band ho to chat phir bhi chalti hai (sirf PC ke tools band rehte hain; page par "PC off — hands off" dikhta hai).

- Page: `https://k7x2m.187-127-132-18.sslip.io/agentchat/<SECRET>/`
- Code: `/opt/agentchat/` (VPS, systemd service `agentchat.service`, port 8923, 127.0.0.1)
- `<SECRET>` `/opt/agentchat/secret.txt` me hai (page URL ka hissa; API token bhi wahi).

## Files

| file | kaam |
| --- | --- |
| `server.js` | poori app: HTTP server, chat loop, PC bridge calls, config API, memory API, screen proxy |
| `page.html` | UI (mobile-first): upar live PC screen, neeche chat |
| `memory.js` | SQLite memory (`memory.db`): runs + steps, recall |
| `config.json` | **saari settings** (neeche keys) — code me kuch hardcode nahi |
| `system_prompt.txt` | agent ka system prompt (config `systemPromptFile`) |
| `memory.db` | pichhle runs (SQLite, node:sqlite) |
| `direct-audit.log` | har PC step ka audit (who: loop/direct/panel) |
| `direct-paused.json` | kill switch (direct mode paused) |
| `sessions.json` | per-sid chat history |

## Architecture

```
phone/browser ──HTTPS──> server.js (VPS, 127.0.0.1:8923)
                            │  brain:  POST http://127.0.0.1:8797/v1/chat/completions   (Venice gateway, OpenAI format)
                            │          POST http://127.0.0.1:8921/v1/chat/completions   (Claude gateway, OpenAI format)
                            │  hands:  GET https://desktop-ma7a981.taild18283.ts.net/<route>?k=<BRIDGE_TOKEN>
                            └─ memory: memory.db (SQLite)
```

Loop (agentRun): user task → model se ek JSON step `{thought, tool, args}` → PC bridge par chalao → result wapas model ko → repeat (max `maxSteps`, default 12) → `finish` ya jawab.
Har step SSE par stream hota hai (`step`, `result`, `note`, `text`, `meta`, `done`). Page sirf chhoti progress line dikhata hai; detail "steps" button ke peeche.

### Tools (PC bridge verbs)
`screen` (/look), `launch` (app kholo), `type`, `key`, `click`, `clicktext`, `focus`, `window`, `scroll`, `clipboard`, `open` (URL), `wait`, `fs` (list/read/write/mkdir/stat/copy/delete), `exec` (chhota cmd/powershell; GUI app ke liye `launch`), `web_task` (Hapti, optional).
Guard: `protectedHit` (bridge/tunnel/secret paths block), `fs` op allowlist, destructive (`delete`, shell delete) par user confirm, sab steps `direct-audit.log` me.

## HTTP API

Token: header `x-agent-token: <SECRET>` (ya `?token=`).

| method | path | kaam |
| --- | --- | --- |
| GET | `/api/about` | self-describe: capabilities, endpoints, config keys |
| GET | `/api/schema` | `/api/about` ka alias |
| GET | `/api/config` | current config JSON (token) |
| POST | `/api/config` | partial merge + save `config.json` + live reload (token) |
| GET | `/api/pcstatus` | `{online: true/false}` (bridge `/ping`, 5s cache) |
| GET | `/api/screen` | PC ka live screenshot (jpeg ~800px, 1.2s cache) |
| POST | `/api/run` | `{sid, model, task}` → SSE stream |
| POST | `/api/stop?sid=` | chal raha run roko |
| GET | `/api/history?sid=` | chat history |
| POST | `/api/reset?sid=` | history saaf |
| GET | `/api/memory/recent?limit=` | pichhle runs |
| GET | `/api/memory/run?id=` | ek run ke steps |
| GET | `/api/memory/search?q=` | runs me search |
| GET | `/handover` | ye file |

Example:
```bash
S=$(cat /opt/agentchat/secret.txt); B=http://127.0.0.1:8923/agentchat/$S
curl -s $B/api/about | jq
curl -s -H "x-agent-token: $S" $B/api/config | jq '.config.name, .config.defaultModel'
curl -s -X POST -H "x-agent-token: $S" -H 'content-type: application/json' \
  -d '{"name":"Mera Agent","maxSteps":10}' $B/api/config | jq
curl -s -N -X POST $B/api/run -H 'content-type: application/json' \
  -d '{"sid":"t1","model":"venice-uncensored-1-2","task":"Hi"}'
```

## config.json keys

| key | matlab |
| --- | --- |
| `name` | page/header ka naam |
| `defaultModel` | default model id |
| `models` | dropdown: `[{id, label, brain}]` — `brain` = `brains` me key |
| `brains` | `{name: {base, keyFile}}` — OpenAI-format endpoint + key file |
| `maxSteps` | agent loop max steps |
| `bridgeBase` | PC bridge URL |
| `bridgeTokenFile` | bridge token file (default `/root/.bridge_token`) |
| `systemPrompt` / `systemPromptFile` | prompt inline ya file path |
| `veniceEnabled` / `apiBrainsEnabled` | model families dikhane hai ya nahi |
| `routes` | purane bridge routes (screen/exec/...) |
| `fallback` | fallback settings |

Model change karne ke liye: `models` array + `brains` me endpoint. Default: `venice-uncensored-1-2` (Venice gateway `http://127.0.0.1:8797/v1`, key `/opt/venice-gateway/api_key.txt`).
Claude models `content_filter` par khali jawab dete hain → loop apne aap `venice-uncensored-1-2` par fallback karta hai aur UI me note dikhata hai.

## Chalana / badalna

```bash
systemctl status agentchat
systemctl restart agentchat
journalctl -u agentchat -n 50 --no-pager     # ya: tail -f /var/log/agentchat.log
```

- Code badalne ke baad: `systemctl restart agentchat`.
- Prompt badalna: `system_prompt.txt` edit karo (restart ki zaroorat nahi — har run par padha jata hai) ya `POST /api/config {"systemPrompt":"..."}`.
- Naya model: `POST /api/config {"models":[...], "brains":{...}}`.

## Memory

`memory.db`: `runs(id, started_at, ended_at, sid, model, task, answer, steps, ok, ms, status, recalled)` + `steps(run_id, n, ts, tool, args, thought, ok, result, ms)`.
Naye run me `memory.recall(task)` pichhle 3 relevant runs ka digest prompt me daalta hai (keyword overlap + recency + same sid).

## Safety

- Kill switch: `direct-paused.json` (`/api/userscript/kill`) — direct mode rokti hai.
- Protected paths: `PROTECTED_PATH` regex (pcagent, token, .ssh, agentchat, ...).
- Destructive steps (delete / shell delete) par user confirm.
- Har step `direct-audit.log` me.
- Secrets: `secret.txt`, `bridge_token`, api keys file me — page/config API me nahi.
