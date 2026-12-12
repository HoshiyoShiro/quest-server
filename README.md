# Quest Log Server

Self-hosted quest tracker. One small Node server, plain JSON files for storage, no database, no build step, no npm dependencies. Meant to run on a computer that's always on (or on when you want it), reachable from your phone and other devices over Tailscale.

## Running it

Requires only Node.js (no `npm install` needed — the server uses just Node's built-in `http`/`fs` modules).

```
cd quest-server
node server.js
```

By default it listens on port `4545` on all interfaces. Open `http://localhost:4545` in a browser to try it locally. To use a different port:

```
PORT=8080 node server.js
```

To keep it running in the background (so it survives closing the terminal), use something like `nohup node server.js &`, `screen`/`tmux`, or set it up as a service (e.g. `pm2 start server.js`, or a systemd unit if running on Linux).

## Using it from your phone / other devices via Tailscale

1. Make sure Tailscale is installed and signed in on both the machine running the server and your phone/other devices.
2. On the server machine, find its Tailscale IP (or MagicDNS name) — e.g. via `tailscale ip` or the Tailscale admin console.
3. On your phone, open `http://<tailscale-ip>:4545` (or `http://<machine-name>:4545` if MagicDNS is on).
4. Bookmark it / add it to your home screen for quick access.

No port forwarding, no public exposure — only devices on your tailnet can reach it.

## Profiles (no password)

The first screen you see is a profile picker: a list of existing profiles as buttons, plus a box to create a new one. There's no password — anyone who can reach the server (i.e. anyone on your tailnet) can open any profile. This is intentional, since the data isn't sensitive and the private network is the actual access boundary. Profile names can only contain letters, numbers, `-`, and `_` (up to 30 characters).

Each profile's data lives in its own file at `quest-server/data/<profile-name>.json`. Everything — quests, rewards, quotes, streaks, achievements, notes — is stored there and reloaded whenever that profile is opened, from any device.

## Backups

Since everything is plain JSON, backing up is just copying files. To back up all profiles:

```
cp -r quest-server/data /somewhere/safe/quest-data-backup-$(date +%F)
```

To restore, copy the `.json` files back into `quest-server/data/` (the server picks them up on next request, no restart needed).

## Project layout

```
quest-server/
  server.js       — backend: http server, web-app API, static file serving, key CLI
  storage.js      — data folder, per-profile lock, atomic writes, daily backups
  agent-api.js    — Agent API routes, validation, rate limit, audit log
  agent-keys.js   — API key storage and CLI (--create-key, --list-keys, --revoke-key)
  agent-rules.js  — quest/reward rules copied from the web app
  openapi.json    — machine-readable Agent API description
  test/           — `npm test`
  package.json    — metadata only, zero dependencies
  public/
    index.html    — the whole frontend (single file, no build step)
  data/
    <profile>.json — one file per profile, created automatically
    _agent/        — API key hashes and the agent audit log
```

## API (for reference)

- `GET  /api/profiles` — list existing profile names
- `POST /api/profiles` — create a profile, body `{ "name": "..." }`
- `GET  /api/state/:profile` — fetch a profile's saved state (404 if it doesn't exist)
- `PUT  /api/state/:profile` — overwrite a profile's saved state, body is the full state object
- `DELETE /api/profiles/:profile` — delete a profile and its data

The Agent API below is separate from these routes.

All requests and responses are same-origin JSON — the frontend and API are served by the same process on the same port, so there's no CORS to worry about even when accessed from a different device over Tailscale.

## Agent API

An item-level REST API so an AI agent (or any script) can read and change quests, goals, rewards and quotes on its own. It lives under `/api/agent/v1/`, needs an API key, and is separate from the web app's whole-state routes above, which are unchanged.

### 1. Create a key

Keys are created on the server machine, one per agent, bound to one profile and one scope. The profile must already exist.

```
node server.js --create-key <profile> [--scope read|write] [--label name]
node server.js --list-keys
node server.js --revoke-key <key-id>
```

`--scope` defaults to `read`. A `read` key can only `GET`; a `write` key can also create, change, delete and run actions. The key is printed **once** and cannot be recovered; only its SHA-256 hash is stored, in `data/_agent/api-keys.json` (`data/` is git-ignored). New and revoked keys take effect immediately, no restart needed. Keys look like `qk_...`; the examples below use `qk_EXAMPLE_ONLY` as a placeholder.

### 2. Call it

```
export KEY=qk_EXAMPLE_ONLY
export API=http://localhost:4545/api/agent/v1

curl -s $API/profile -H "Authorization: Bearer $KEY"                      # points, rank, streaks, counts
curl -s "$API/daily-quests?done=false" -H "Authorization: Bearer $KEY"      # list (limit, offset, category, done)
curl -s $API/goals/GOAL_ID -H "Authorization: Bearer $KEY"                  # get one, with ETag
curl -s -X POST $API/rewards -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' -d '{"name":"Movie night","cost":50,"rarity":"rare"}'
curl -s -X PATCH $API/daily-quests/QUEST_ID -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' -H 'If-Match: "VERSION"' -d '{"points":15}'
curl -s -X DELETE $API/quotes/QUOTE_ID -H "Authorization: Bearer $KEY"      # 204
curl -s -X POST $API/daily-quests/QUEST_ID/complete -H "Authorization: Bearer $KEY"
curl -s -X POST $API/daily-quests/QUEST_ID/uncomplete -H "Authorization: Bearer $KEY"
curl -s -X POST $API/rewards/REWARD_ID/redeem -H "Authorization: Bearer $KEY"
curl -s $API/openapi.json                                                   # machine-readable description, no key needed
```

| Endpoint | Scope | What it does |
|---|---|---|
| `GET /profile` | read | Summary: points, lifetime points, rank, seasonXp, streaks, counts, today's dailies, `stale` flag |
| `GET /{collection}` | read | List. Query: `limit` (1-500, default 100), `offset`, `category`, `done=true\|false` (quests and goals) |
| `GET /{collection}/{id}` | read | One item; its `ETag` header equals the item's `version` field |
| `POST /{collection}` | write | Create (201 + `Location`). Defaults match the web app (daily 10 pts, weekly 40, monthly 50, goal 20, reward cost 100) |
| `PATCH /{collection}/{id}` | write | Change only the fields you send |
| `DELETE /{collection}/{id}` | write | Delete (204) |
| `POST /{collection}/{id}/complete`, `/uncomplete` | write | Quests and goals: same points, streak, activity-bar and Streak Freeze rules as ticking the box in the app |
| `POST /rewards/{id}/redeem` | write | Spend points on a reward, like **Claim** in the app |
| `GET /achievements`, `GET /achievements/{id}` | read | Read-only; achievements unlock inside the web app |
| `GET /openapi.json` | none | OpenAPI description |

Collections and the fields you may set (anything else, including read-only fields such as `id`, `streak`, `completedToday` and `version`, is rejected):

| Collection | Fields |
|---|---|
| `daily-quests` | `name` (required, 1-100 chars), `points` (1-1000), `category` (up to 40), `days` (weekdays 0-6, 0 = Sunday, `[]` = every day), `subs` (up to 30 `{id?, name, done?}`) |
| `weekly-quests`, `monthly-quests` | `name`, `points`, `category`, `subs` |
| `goals` | `name`, `points` (1-100000), `category` |
| `rewards` | `name`, `cost` (1-1000000), `rarity` (`common`, `rare`, `epic`, `legendary`) |
| `quotes` | `text` (required, up to 500), `author` (up to 80) |

Limits: 256 KB per request body, 500 items per collection. The points of a completed quest or goal cannot be changed until it is uncompleted.

### 3. Errors

Every error looks like `{"error":{"code":"...","message":"..."}}`.

| Status | Codes | Meaning |
|---|---|---|
| 400 | `invalid_json` | Body is not a JSON object |
| 401 | `unauthorized` | Missing, wrong or revoked key |
| 403 | `forbidden` | Read-only key used for a write |
| 404 | `not_found` | Unknown route, item or profile |
| 405 | `method_not_allowed` | See the `Allow` header |
| 409 | `stale_state`, `already_complete`, `not_complete`, `not_active_today`, `insufficient_points`, `item_completed`, `limit_reached` | The request is valid but conflicts with the current state |
| 412 | `precondition_failed` | `If-Match` did not match; fetch the item again |
| 413 | `payload_too_large` | Body over 256 KB |
| 422 | `validation_failed` | Bad, unknown or read-only field; the message lists each one |
| 429 | `rate_limited` | Too many requests; wait `Retry-After` seconds |
| 500 | `internal_error`, `storage_error` | Server problem, or the profile file is not valid JSON (it is never overwritten) |

**Rate limit:** 60 requests per minute per key (change with the `AGENT_RATE_LIMIT` environment variable). Responses carry `X-RateLimit-Limit` and `X-RateLimit-Remaining`; over the limit you get `429` with `Retry-After`. Twenty failed authentications a minute from one address also get `429`.

### 4. Not overwriting each other (ETag / If-Match)

Every item has a `version`, a hash of its content, returned in the body and as the `ETag` header. Send it back as `If-Match: "<version>"` on `PATCH`, `DELETE` and actions; if the item changed since you read it (by you, another agent, or the web app) you get `412` and nothing is written. `If-Match` is optional but recommended: without it, the last write wins. Because the version is derived from the content, changes made in the web app change it too.

All writes (agent and web app) go through one lock per profile and are written to a temp file and renamed into place, so concurrent requests cannot corrupt the file. The daily backup in `data/_backups/` also covers agent writes.

**Known limit:** the web app keeps its own copy of your data in the open browser tab and saves the whole thing when you change something, so it can overwrite what an agent changed since the tab was loaded. Reload the app after an agent has been working. (The server now sends an `ETag` on `GET /api/state/<profile>` and honours an optional `If-Match` on `PUT`, so the app can be made to refuse a stale save later; it does not send one yet.)

**Day, week and month rollover:** the web app rolls streaks and activity bars over when you open a profile on a new day. The agent API does not do that, so `complete` and `uncomplete` are refused with `409 stale_state` (and `GET /profile` shows `"stale": true`) until you have opened the profile in the app once that day, week or month. Creating, editing, deleting and redeeming still work. Days follow the server's clock and time zone (set `TZ` if the server is in a different one than you), with the same 4 am cutoff as the app.

### 5. Security notes

- Treat a key like a password: keep it out of git, chat logs and shared notes; give each agent its own key, and prefer `read` unless it must change things. Create it in your shell, not in a file you commit.
- Run the server only on a private network (Tailscale). Do not forward the port to the internet. The server speaks plain HTTP; the tailnet encrypts the traffic.
- The web app's routes (`/api/state/...`, `/api/profiles`) still have no password, as described above. Anyone who can reach the server can still read or replace any profile there, so the key limits and records what an agent does, but it does not wall the data off from other people on the network.
- Rotate by creating a new key, switching the agent over, then `--revoke-key <old id>`. Revoke at once if a key leaks.
- Only the hash of a key is stored, it is compared in constant time, and keys, request bodies and `Authorization` headers are never logged.
- CORS is not enabled for these routes, so web pages in a browser cannot call them.
- Every request is appended to `data/_agent/agent-audit.log` as one JSON line (time, key id and label, profile, method, path, status, item id, address). It grows without limit; rotate or trim it yourself.
- The key and audit files live in `data/_agent/` rather than directly in `data/`, so the web app's unauthenticated profile routes cannot list or overwrite them.

### 6. MCP

`mcp-server.js` gains item-level tools (`agent_summary`, `agent_list_items`, `agent_get_item`, `agent_create_item`, `agent_update_item`, `agent_delete_item`, `agent_item_action`) when `QUEST_API_KEY` is set to a key; without it the server stays read-only as before. `QUEST_SERVER_URL` still picks the server.

### 7. Tests

```
npm test
```

Uses Node's built-in test runner (no dependencies), a temporary data folder and a random port; it never touches `data/`. The `DATA_DIR` environment variable points the server at a different data folder.
