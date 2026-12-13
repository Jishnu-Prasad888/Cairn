# 017 — Plugins

Status: proposed (nothing here is built yet)
Related: ADR-0005 (permissions), ADR-0007 (session tokens), ADR-0009 (ML
providers), docs/roadmap.md ("Later phases")

## Summary

A Cairn plugin is a **separate program**. Cairn sends it signed events over
HTTP, and it calls Cairn's REST API with its own token and its own
permissions. Plugin code never runs inside the Cairn process or inside
Cairn's web page.

The work is split into five steps, each useful alone:

1. API tokens
2. Events
3. Plugin registration and an admin page
4. Plugin actions and pages in the web UI
5. Per-plugin storage

Steps 1 and 2, plus one real plugin, come first. Steps 3 to 5 should be
adjusted to what that plugin teaches.

## Goals

- Add features without changing Cairn: auto-tagging, notifications, exports.
- Plugins in any language, on the same machine or another one.
- A broken, slow or offline plugin never slows down or crashes Cairn.
- An administrator can see what a plugin may do, and stop it at once.
- Light enough for a Raspberry Pi 4 with a library on an external hard drive.

## Not in the first version

- A plugin store, or Cairn downloading and starting plugins. The
  administrator runs a plugin themselves (systemd, Docker, by hand) and
  registers its address.
- Plugins that replace core parts: storage, sign-in, the database.
- Plugins that can veto or delay an action. Events report what has happened.

## Options considered

| Option | For | Against |
| --- | --- | --- |
| Go's `plugin` package | Fast, direct access | No Windows support; must match Cairn's exact Go version and dependencies; a crash takes Cairn down |
| WebAssembly inside Cairn | Strong sandbox, one file to install | Every ability needs a hand-written bridge; slow for image work on a Pi |
| Program started by Cairn, talking over stdin/stdout | Easy to install | Cairn has to supervise processes and ship per-platform binaries; runs as Cairn's user, so it can read the library anyway |
| **Separate program over HTTP** | Any language, isolated, uses the API that already exists | Something extra to run; more overhead per call |

WebAssembly can be added later for small plugins, using the same events and
permissions.

## What exists today

| Piece | Where | Use for plugins |
| --- | --- | --- |
| REST API | `docs/openapi.yaml`, `docs/api.md` | The plugin API |
| Permissions per library, folder and file | `internal/authz` | Limits what a plugin can do |
| Audit log | `internal/audit` | Records what plugins did |
| `AfterScan` hook | `internal/indexer`, wired in `cmd/cairn/main.go` | The only event; ML and backups share it by wrapping each other |
| Job queue | `internal/jobs` | A pattern to copy, not to reuse (see [Delivery](#delivery)) |

Missing: any way to sign in other than the `cairn_session` cookie, and any
general event mechanism.

## Step 1: API tokens

A request may carry `Authorization: Bearer cairn_pat_…` instead of the
session cookie. As with sessions (ADR-0007), the token is 32 random bytes,
shown once, and only its SHA-256 is stored.

```sql
-- Server database, next migration
CREATE TABLE api_tokens (
    id           TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    token_hash   TEXT NOT NULL UNIQUE,
    created_by   TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    expires_at   TEXT,
    last_used_at TEXT,
    revoked_at   TEXT
);
```

**A plugin gets its own service account.** This is a row in `users` with a new
`kind` column set to `service`. It has role `user`, cannot sign in with a
password, and is hidden from the normal user list. Existing permission grants
and audit entries then work unchanged, and everything a plugin does appears
under its own name.

Two rules matter for safety:

- **A token never belongs to an administrator.** `authz.Service.Can` lets
  administrators do everything, so an admin's token would ignore any limits.
- **Routes refuse tokens unless they opt in.** Many routes only check that
  somebody is signed in (`allowAny`), and memories rely on the session alone.
  `withAuth` should reject tokens by default, and each route that is safe for
  plugins is opened deliberately.

First routes to open: libraries (read), search, file details, thumbnails,
download, tags, albums, notes and upload. User management, permissions,
shares, backups, settings and **permanent delete** stay closed.

Permanent delete needs the explicit exclusion because it and "move to trash"
both use the `delete` capability today. If a plugin ever needs it, it should
become a capability of its own.

`last_used_at` is written at most once a minute per token, to avoid a database
write on every request.

## Step 2: Events

### Inside Cairn

A small `internal/events` package with `Publish` and `Subscribe` replaces the
wrapped `AfterScan` hook. ML and backups become ordinary subscribers, so the
mechanism is used by Cairn itself from the start.

### First events

| Event | Sent when |
| --- | --- |
| `scan.finished` | A library scan ends, with counts |
| `file.added` | New files were indexed |
| `file.ready` | Metadata and thumbnails exist for a file |
| `file.changed` | A file's contents changed |
| `file.moved` | A file was moved or renamed |
| `file.removed` | A file was trashed, deleted, or went missing |
| `file.tagged` | Tags were added or removed |

Album and people events can follow when a plugin needs them.

`file.added` and `file.ready` are separate because thumbnails are made by a
background job after the scan. A plugin that looks at pictures wants
`file.ready`.

### Format

```json
{
  "id": "evt_01c8…",
  "type": "file.ready",
  "version": 1,
  "time": "2026-12-13T09:00:00Z",
  "library_id": "2fa5…",
  "actor": { "kind": "system" },
  "data": { "file_ids": ["a1…", "b2…"] }
}
```

- **Ids only.** File names, places and people's names are not sent. The
  plugin fetches what it needs with its token, so permissions are always
  checked.
- **Batched**, up to 100 files per event. Indexing 11,000 photos makes about
  110 events instead of 11,000.
- **`version` changes only when a field is removed or changes meaning.** New
  fields may appear at any time, and plugins must ignore unknown ones.
- **A plugin is not told about its own changes.** Otherwise a tagger that
  listens for `file.tagged` would trigger itself forever.
- A plugin only receives events for libraries it has `read` on.

### Delivery

Events wait in a table in the **server** database until delivered:

```sql
CREATE TABLE plugin_deliveries (
    id           TEXT PRIMARY KEY,
    plugin_id    TEXT NOT NULL REFERENCES plugins (id) ON DELETE CASCADE,
    event_id     TEXT NOT NULL,
    body         TEXT NOT NULL,
    attempt      INTEGER NOT NULL DEFAULT 0,
    next_try_at  TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    UNIQUE (plugin_id, event_id)
);
```

The existing job queue is not reused, for three reasons. It lives in each
library's database, so it would add load to the external drive and stop when
that drive is unplugged. It gives up after three attempts, within a few
minutes. And its workers would be held up by a slow plugin.

Delivery is a `POST` to the plugin's `/events`:

- Any `2xx` within 10 seconds counts as delivered. The plugin should save the
  event, answer, and then do the work.
- Otherwise Cairn retries after 10 s, 1 min, 5 min, 30 min, then hourly for
  three days.
- One request at a time per plugin. Order is usually kept but not promised.
- At most 10,000 events wait per plugin. Past that the oldest are dropped and
  the plugin receives `events.dropped`, meaning "list everything again".

**An event can arrive twice, and in rare cases not at all.** The change is in
the library database and the waiting event in the server database, so a crash
between the two writes loses the event. Plugins must ignore repeated ids, and
should compare against the full file list now and then, for example on
`scan.finished`.

### Signature

```
Cairn-Timestamp: 1797152400
Cairn-Signature: v1=<hex HMAC-SHA256 of "<timestamp>.<body>">
```

The plugin rejects a wrong signature, or a timestamp more than five minutes
old. The shared secret has to be readable by Cairn, so unlike a token it
cannot be stored as a hash. It is sealed with `internal/crypto` when
encryption is configured.

## Step 3: Registration

The plugin serves `GET /cairn-plugin.json`:

```json
{
  "manifest": 1,
  "id": "auto-tagger",
  "name": "Auto tagger",
  "version": "1.0.0",
  "description": "Suggests tags for new photos.",
  "events": ["file.ready"],
  "capabilities": ["read", "create", "edit"],
  "actions": [
    { "id": "suggest", "label": "Suggest tags", "where": "file", "media": ["photo"] }
  ]
}
```

`capabilities` uses Cairn's existing names. Here `create` is for making new
tags, and `edit` is for putting them on files.

1. An administrator opens **Manage → Plugins → Add** and enters the address.
2. Cairn reads the manifest and shows what the plugin asks for.
3. The administrator chooses the libraries and approves.
4. Cairn creates the service account, grants and token, and shows the token
   and signing secret once, to paste into the plugin's settings.

If a later version asks for more, the plugin keeps its old permissions until
an administrator approves the new ones.

The page lists each plugin with its status, last successful delivery, waiting
events and last error, and offers Pause, New token and Remove. Pausing blocks
the token and stops deliveries at once. Removing deletes the account, token,
grants and stored data, and leaves tags and albums the plugin made.

Permissions start at **whole libraries**. Folder-level grants exist, but some
listings (search and recursive folders, see ADR-0014) do not yet filter each
row by permission, so offering folders here would promise more than it keeps.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/plugins` | List plugins and their status |
| POST | `/plugins/preview` | Read a manifest before approving |
| POST | `/plugins` | Approve and register |
| PATCH | `/plugins/{id}` | Pause, resume, change libraries |
| POST | `/plugins/{id}/token` | Replace the token |
| DELETE | `/plugins/{id}` | Remove |

All are for administrators signed in with a session, never a token.

## Step 4: Web UI

**Actions first.** Cairn draws a plugin's actions in its own menus (file,
selection, album). Choosing one calls the plugin through Cairn with the
selected ids and the user's id. The plugin answers with a short message, and
optionally asks Cairn to refresh. This covers most plugins without any
plugin-made interface.

Cairn must check that the **user** may access the selected files before
calling the plugin, or somebody with few rights could act through a plugin
that has many.

**Pages later, in a sandboxed iframe.** The plugin's address may only be
reachable from the server, so Cairn passes the page through at
`/plugins/{id}/ui/`. That puts it on Cairn's own origin, so:

- The iframe uses `sandbox="allow-scripts"`, never `allow-same-origin`.
- The response also carries `Content-Security-Policy: sandbox allow-scripts`,
  so that opening the address directly is just as restricted.
- Those responses need `frame-ancestors 'self'` and no `X-Frame-Options:
  DENY`, which `securityHeaders` sets everywhere today.
- The page talks to Cairn with `postMessage` and a short list of allowed
  requests. It never receives the session or the plugin's token.

Plugin JavaScript is never loaded into Cairn's own page, where it could do
anything the signed-in user can.

## Step 5: Plugin storage

`GET`, `PUT` and `DELETE /plugin-data/{key}`, for the calling plugin only.
Values are up to 64 KB, with 5 MB per plugin, kept in the server database so
that they are backed up with it. Larger data belongs in the plugin's own
files. Results people should see belong in tags, albums and notes, which stay
with the library if the plugin is removed.

## Security summary

| Risk | Answer |
| --- | --- |
| Plugin does more than it should | Own account without admin, per-library grants, routes closed by default |
| Plugin destroys photos | Permanent delete closed to tokens; trash can be undone |
| Token leaks | Stored hashed, replaceable, can expire, last use is shown |
| Somebody sends fake events | HMAC signature and timestamp |
| Plugin floods Cairn | Request limit per token, and a limit on simultaneous downloads |
| User acts through a plugin | The user's own permission is checked first |
| Plugin page attacks Cairn | Sandboxed iframe, `postMessage` only |
| Plugin address used to reach other machines | Only administrators set it; redirects are not followed; response size is capped |

**What this does not protect against:** a plugin with `download` can copy
every photo in its libraries wherever it likes. And a plugin running as the
same system user as Cairn can read the library folder directly, without the
API. The approval page should say the first plainly, and the install guide
should recommend a separate system user or a container.

## Performance

- With no plugins registered, publishing an event costs nothing but a check.
- Each event batch is one write to the server database, not the library's.
- Plugins should use thumbnails (`read`) rather than originals (`download`)
  whenever possible. Originals on a hard drive are the slowest thing to read.
- `file.ready` events are held back while a scan is running, so a plugin does
  not compete with it for the disk.

## Build plan

| Step | Done when |
| --- | --- |
| 1. Tokens | A script can list and tag files with a token; a test calls every route with a token and fails if one is open that is not on the list |
| 2. Events | ML and backups use the event package; a plugin stopped for an hour receives what it missed |
| First plugin | Runs for a week on the Raspberry Pi with the real library |
| 3. Registration | A plugin can be added, paused and removed without a terminal |
| 4. Actions, then pages | A "Suggest tags" action works on a selection |
| 5. Storage | The first plugin keeps its state in Cairn |

Until step 3 exists, a plugin's address and permissions can be set by an
administrator through the API.

## Example

A complete plugin that puts one tag on every new file, in Python with no
dependencies:

```python
import hashlib, hmac, json, os, time, urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

CAIRN = os.environ["CAIRN_URL"]          # http://cairn.local
TOKEN = os.environ["CAIRN_TOKEN"]
SECRET = os.environ["CAIRN_SECRET"].encode()
TAG_ID = os.environ["CAIRN_TAG_ID"]


def genuine(headers, body):
    stamp = headers.get("Cairn-Timestamp", "")
    if not stamp.isdigit() or abs(time.time() - int(stamp)) > 300:
        return False
    digest = hmac.new(SECRET, stamp.encode() + b"." + body, hashlib.sha256)
    given = headers.get("Cairn-Signature", "")
    return hmac.compare_digest("v1=" + digest.hexdigest(), given)


def tag(library_id, file_id):
    request = urllib.request.Request(
        f"{CAIRN}/api/v1/libraries/{library_id}/files/{file_id}/tags",
        data=json.dumps({"tag_id": TAG_ID}).encode(),
        headers={"Authorization": f"Bearer {TOKEN}",
                 "Content-Type": "application/json"},
    )
    urllib.request.urlopen(request, timeout=10).close()


class Plugin(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if self.path != "/events" or not genuine(self.headers, body):
            self.send_response(403)
            self.end_headers()
            return
        # A real plugin would save the event here and do the work afterwards.
        event = json.loads(body)
        if event["type"] == "file.ready":
            for file_id in event["data"]["file_ids"]:
                tag(event["library_id"], file_id)
        self.send_response(204)
        self.end_headers()


HTTPServer(("127.0.0.1", 9100), Plugin).serve_forever()
```

## Open questions

1. **What is the first plugin?** An auto-tagger tests reading pictures and
   writing tags. A "new photos" message to Telegram is simpler, but tests only
   events. The auto-tagger is recommended, because it exercises more.
2. **May ordinary users create tokens for their own scripts?** Suggested: not
   in the first version. A token limited to less than its owner's permissions
   needs an extra check in `authz`.
3. **Should outside programs provide ML models**, through the interfaces in
   `internal/ml`? Suggested: later, as a separate design. It needs large
   amounts of image data and fast answers, which these events do not suit.
4. **Should plugins add search filters or sidebar entries?** Suggested: wait
   until a plugin needs it.
