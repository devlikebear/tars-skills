# tars-publish contract

Protocol **1**, for the TARS server. `SKILL.md` has the rules for agents.

How facts are marked: **[doc]** is an official Cloudflare page. **[src]** is
what Wrangler 4.169.0 does, which is not a promise. **[ran]** was run with the
real Wrangler 4.169.0, with no login. **Unverified** needs the live check.

## Calling it

```bash
node tars-publish.mjs <command> --option value ...
```

- Every path must be absolute. Each option takes one value and can appear once.
- Start it without a shell, and give it a small environment: `PATH` (to find
  npm), `HOME` and `TMPDIR`. The CLI builds a new environment for each child,
  but it cannot undo settings that Node reads as it starts, such as
  `NODE_OPTIONS`.
- **stdout** has one JSON object per line. The last line is the result, and any
  earlier lines are progress. Nothing is written to stderr. If the last line is
  not a result, the process was killed, so treat the outcome as unknown.
- **Exit status** is 0 if `ok` is true, and 1 if not.
- **To cancel,** send SIGTERM, SIGINT or SIGHUP and wait for the result. The CLI
  stops what it safely can, cleans up, and reports `cancelled`. Two things are
  never cut off: an API change that has been sent, whose answer is saved first,
  and Wrangler renewing or ending the login. After a migration error, the CLI
  still moves the fence. **Allow at least three minutes before using
  `SIGKILL`.** If everything was already done, the result is a normal success.
  **A deploy is stopped, and may or may not have gone through.**
- **If the caller goes away:** add `--watch-stdin yes` to any command, and keep
  its stdin pipe open. When the pipe closes, the command is cancelled, even
  while it is quietly waiting for a sign-in. **TARS should always use this.**
  Without it, the CLI notices only when it next writes to a closed stdout, so a
  sign-in or a deploy could finish first. It then cleans up and exits with
  status 1.
- **`SIGKILL`** does no cleanup, and can leave children running: a sign-in could
  still finish, and a deploy could still go through.
- **Run one changing command at a time** for each state file and each home. Only
  one command uses Wrangler at a time, so during `connect` or a deploy
  another can wait 30 seconds and then fail with `login_busy`. A second `setup`
  fails at once with `setup_busy`. If a `publish` cannot start its deploy
  because of this, it fails with `login_busy`, and its saved marker and address
  stay as they were. If its check after a deploy needs a new token and cannot
  get one, the result is `deploy_unconfirmed`.
- **Locks** are `<state>.lock`, `<home>/wrangler.lock` and `<home>/setup.lock`.
  Each names its process and when that started, so one left by a crash or a
  restart is replaced. Two processes that replace it at the same moment could
  both continue. On Linux, a clock change of more than 5 seconds could make a
  live owner look like an old one. If the owner is unclear, the lock is kept. Before removing one
  by hand, make sure that no `tars-publish.mjs` or Wrangler process is running.

```json
{"protocol":1,"type":"progress","command":"publish","event":"step","step":"build","status":"started"}
{"protocol":1,"type":"result","command":"status","ok":true,"connected":true}
{"protocol":1,"type":"result","command":"status","ok":false,"error":{"code":"network_error","details":{}}}
```

`command` is `null` if the command is unknown. Output never includes a token, an
email address from Cloudflare, SQL, a config value or raw tool output. File
names, setting names and saved rows come from the app, so treat them as
untrusted text.

### Folders and files

- **`--home`** is a folder for this CLI alone. It is created with mode 0700, and
  refused if it is a link, belongs to someone else or can be opened by others.
  - `login/` is Wrangler's `HOME`, and holds **the login in plain text**.
  - `tools/` holds Wrangler.
- **`--source`** is a clean folder exported from a saved commit. It is only read.
  It and `--home` cannot contain each other.
- **`--state`** is one JSON file per app, with mode 0600. It must be outside the
  source folder. Keep it as long as the app exists: **it is the only proof of
  what TARS made.** If it is lost, this CLI cannot update, take down or delete
  the app. Never edit it, share it between apps or restore an old copy.

## Commands

"Account" says what a command does to the Cloudflare account. All but `version`,
`setup`, `check` and `disconnect` can renew the saved login. Every result also
has the common fields above.

| Command | Options | Account | Result fields |
|---|---|---|---|
| `version` | | nothing | `cli_version`, `wrangler_version`, `node_minimum` |
| `setup` | `--home` | nothing (uses npm) | `installed`: false if it was already there |
| `check` | `--source` `[--state]` | nothing | `uses_database`, `new_migrations` and `unsettled_migrations` (file names) |
| `connect` | `--home` | **signs in** | `connected: true` |
| `status` | `--home` | reads | `connected` |
| `accounts` | `--home` | reads | `accounts`: `[{id, name}]`, with email addresses shown as `[email]` |
| `disconnect` | `--home` | **signs out** | `connected: false`, `revoke_requested` |
| `subdomain` | `--home --account` | reads | `subdomain`, or null |
| `subdomain-create` | `--home --account --name` | **creates it** | `subdomain` |
| `name-check` | `--home --account --name` | reads | `available`, `reason` (null, `invalid` or `taken`), `address` (null if the name is invalid or there is no subdomain) |
| `publish` | `--home --source --state --account --name --address` | **creates and deploys** | `address`, `marker: {path, value}`, `state` |
| `data-tables` | `--home --state` | reads | `tables` |
| `data-rows` | `--home --state --table` `[--limit] [--offset]` | reads | `table`, `columns`, `rows`, `next_offset` |
| `address-off` | `--home --state` | **turns the address off** | `address_enabled: false`, `version_urls_enabled: false`, `state` |
| `delete` | `--home --state --confirm-name` | **deletes** | `worker` and `database` (each `deleted`, `none` or `missing`), `state` |

### connect and disconnect

`connect` runs `wrangler login --device --browser=false` with four scopes:
`account:read`, `user:read`, `workers_scripts:write` and `d1:write`. Wrangler
always adds `offline_access`, which lets the login be renewed [src]. As soon as
Wrangler shows the code, `connect` prints:

```json
{"protocol":1,"type":"progress","command":"connect","event":"code","url":"https://dash.cloudflare.com/oauth2/device","code":"ABCD-1234","expires_in_seconds":300}
```

The URL is passed on only if it is `https` on `dash.cloudflare.com`. If it is
not, the sign-in stops, and any login it saved is removed. If the person
approves just before a cancel, a timeout or an error, the result is
`connected: true`, because a complete login was saved. Offer to sign out.

`connect` never replaces a saved login, even one that does not work or that
another `connect` has just made. The person signs out first, because the old one could still be active at Cloudflare.

`status` with `connected: false` means that this computer has no saved login. If
there is one, the CLI tests it with Cloudflare. **A failed test is an error, not
"disconnected".** It can just mean that there is no network.

`disconnect` asks Cloudflare to end the login, then removes it here. Wrangler
does not check Cloudflare's answer [src]. The result proves only that the login
is gone from this computer. The person can also remove access in the dashboard.
`revoke_requested` is false if there was no login, or if Wrangler could not use
its file. That file is removed, but Cloudflare was not asked to end that login.

### subdomain-create

It reads the subdomain first, and refuses if there already is one. The docs call
the `PUT` "Creates a Workers subdomain" [doc], but not whether it would replace
one. If someone else creates one between the two calls, what happens is
**unverified**. After `subdomain_result_unknown`, run `subdomain`. Never just
try again.

### name-check

Names have lowercase letters, digits and dashes, at most 63 characters, and no
dash at either end. Cloudflare also allows capitals [doc], but addresses ignore
case. A name of exactly 32 hexadecimal digits is refused, because the API would
take it as a Worker id. A name can still be taken before `publish`.

### publish

Progress has `event: "step"`, with `status` `started` and then `done`. Every
step is reported, even if it has nothing to do:

| Step | What it does |
|---|---|
| `check` | Checks the state file, source, config and migrations |
| `build` | Copies, installs and builds the app, then collects the allowed files |
| `account` | Checks the address, the name or identities, and the applied migrations |
| `worker` | First publish: creates an empty Worker with no address |
| `database` | First use of D1: creates the database |
| `migrations` | Applies new migrations, one at a time |
| `deploy` | Checks identity and address again, then deploys |

**The first three create and deploy nothing, and do not change the app's data.**
There is one exception for bookkeeping. If an earlier migration is unsettled,
`account` moves the fence (see "Migrations") and saves what it finds.

- `--address` must be exactly `https://<name>.<subdomain>.workers.dev`. The
  first version cannot change an app's name, account or address. Until TARS has
  created something, or may have, the person can choose them again.
- A republish uses the same Worker and database, and turns the address back on.
- **The result does not mean that the app is online.** The server decides that:
  `GET <address><marker.path>` with its own User-Agent, and a body that is
  exactly `marker.value`. It must also read the first page. DNS for a new
  subdomain can take a few minutes [src].

### data-tables and data-rows

Both check the saved database id first. They run only fixed `SELECT` and
`PRAGMA` statements (`table_list` and `table_xinfo`). `--table` must exactly match a name that
`data-tables` returns, and is always quoted. Views are left out, and so are the
inner tables of a search table, tables whose name starts with `sqlite_`, `_cf_`
or `_tars_publish`, and `d1_migrations`.

- `--limit` is 1 to 100 (50 by default). `--offset` is 0 to 999999999.
  `next_offset` is null on the last page. If someone adds or deletes rows
  between pages, a row can be skipped or repeated.
- Rows are arrays in `columns` order, sorted by primary key, or by rowid if
  there is none. If a table has neither key nor usable rowid name, its rows come
  in the database's own order. A cell is null, a number, a string or one of these:
  - text over 2,000 characters: `{"type":"text","start":"..."}`
  - binary data, or text that contains a NUL: `{"type":"bytes"}` (that D1's
    HTTP API returns these as an array is **unverified**)
- Integers too big for a JSON number are returned as strings.
- Rows go only to stdout. The server must not log them either. These reads
  probably count toward D1's daily limit (**unverified**).

### address-off

It turns off workers.dev **and** Version URLs, for this Worker's id, and then
reads both settings back. It keeps the Worker, its versions and the database.
Each `publish` also sets `preview_urls: false`. `publish` turns only the normal
address back on. If `delete` could not remove the Worker, `address-off` still
works.

Turning off workers.dev alone does not turn off Version URLs, Preview URLs or
Deployment URLs [doc]. The API's `previews_enabled` covers the Worker's preview
URLs on workers.dev [doc]. **Unverified:** whether old Version URLs and any
Deployment URLs then stop working, and how soon. A route or custom domain that
someone added in the dashboard is not touched, and would keep working.

### delete

`--confirm-name` must be exactly the saved name. Before each deletion, the CLI
proves the identity of everything that is left. It deletes the Worker by its id,
without `force`, and then the database. It never uses `wrangler delete`. The
docs suggest that Cloudflare can refuse while another Worker refers to this one
[doc]; the app then stays online until `address-off` is used. `missing` means
that it was there when the deletion started, and someone else removed it. Whether a deleted database can be recovered is
**unverified**, so call it permanent. Afterwards the state file stays, and a
repeat reports the same result. Publishing again needs a new state file.

## Error codes

Codes marked † can come after a change. See "Partial failures".

| Code | Meaning and `details` |
|---|---|
| `bad_arguments` | A wrong command or option, the state file has no parent folder, or the paths overlap (see "Folders and files") |
| `node_too_old` | `node_minimum` |
| `npm_not_found` | npm is not beside Node or in `PATH` |
| `internal_error` † | Something unexpected, such as a full disk. Treat the outcome as unknown |
| `cancelled` † | Stopped by a signal |
| `test_api_not_allowed` | See "Tests" |
| `home_not_private` | `--home`, or one of its private folders, is not private |
| `setup_busy`, `setup_failed` | Another setup is running, or the install failed |
| `wrangler_not_ready` † | The pinned Wrangler is not installed. Run `setup` |
| `already_connected` | There is a saved login, which may not work. Sign out first |
| `connect_denied`, `connect_expired`, `connect_failed` | How the sign-in ended |
| `disconnect_failed` | The login is still here, perhaps because there is no network. Try again |
| `not_connected` | There is no saved login |
| `login_not_usable` † | Wrangler could not give a token. The login has ended **or there is no network** |
| `login_busy` † | Another command is using Wrangler. Try again |
| `not_authorized` † | Cloudflare refused the login, or a scope is missing. `status`, `cloudflare_codes` |
| `network_error` † | There was no answer |
| `cloudflare_unavailable` † | The answer was not a clear yes or no. `status`, `cloudflare_codes` |
| `cloudflare_refused` †, `rate_limited` † | A clear no. `status`, `cloudflare_codes` |
| `unexpected_answer` †, `answer_too_large` † | The answer had the wrong shape, or was over 16 MB. For `data-rows`, try a smaller `--limit` |
| `subdomain_invalid`, `subdomain_taken` | Choose another name |
| `subdomain_exists` | `subdomain`. It is never changed |
| `subdomain_result_unknown` † | It may have been created. Run `subdomain` |
| `subdomain_missing` † | The account has no subdomain |
| `state_busy` | Another command is using this state file |
| `state_invalid` | The state file is not one that this CLI wrote |
| `state_mismatch` | The account, name or address is not the saved one |
| `app_deleted` | Deletion has started or finished. For `address-off`, the Worker is gone |
| `not_published` | There is no state, or no Worker yet |
| `name_invalid` | See `name-check` |
| `name_taken` † | Another Worker has the name. It was not changed |
| `worker_result_unknown` † | `name`. A Worker that TARS created may exist or still appear |
| `address_mismatch` † | The account would give a different address |
| `worker_missing` †, `database_missing` † | Nothing has the saved id |
| `ownership_mismatch` † | What was found does not match the saved id and name |
| `source_not_found` | `--source` is not a real folder |
| `source_refused` | `problems` and `problem_count`, below |
| `install_failed`, `build_failed` | `timed_out`: true after 10 minutes |
| `build_refused` | `problems` and `problem_count`, below |
| `database_result_unknown` † | `database_name`. The database may exist |
| `migration_failed` † | D1 refused it, and it was not applied. `file`, `status`, `cloudflare_codes` |
| `migration_interrupted` † | There was no clear answer, but it was not applied. Try again. `file`, and `status` and `cloudflare_codes` if known |
| `migration_result_unknown` † | `file`. It may have been applied. The next `publish` finds out |
| `migration_record_mismatch` | The database's record and the state disagree |
| `deploy_unconfirmed` † | `address`, `marker`. The new version may be live |
| `address_off_unconfirmed` † | The address may be on or off |
| `delete_incomplete` † | `worker` and `database` (as in the saved state), and `status` and `cloudflare_codes` if known |
| `name_not_confirmed` | `--confirm-name` is not the app's name |
| `no_database` | The app has no database |
| `table_not_found` | There is no such app table |

`cloudflare_codes` has at most five numbers, never text. `details` is `{}`
unless the table lists fields.

### Problems

`problems` lists the first 100, and `problem_count` is how many there are. Each
has a `code`, and where it applies a `file` or a `setting`. A name with unusual
characters is shown as `(unnamed)`.

| Code | Meaning |
|---|---|
| `file_missing` | `package.json` or `package-lock.json` |
| `build_script_missing` | `package.json` cannot be read, or has no `build` script |
| `config_not_supported` | There must be exactly one readable `wrangler.jsonc` or `wrangler.json`, and no `wrangler.toml` |
| `setting_not_supported` | See "Config". Covers secrets, variables, routes, schedules and other bindings |
| `secret_file_not_allowed` | `.env*` or `.dev.vars*`, unless it ends in `.example`, or a `.npmrc` with sign-in settings |
| `file_unreadable` | A file or folder that cannot be read. If it is the source folder itself, the error is `source_not_found` |
| `file_too_large` | A public file over 25 MiB |
| `link_not_allowed` | A link or special file, even one that stays inside the folder |
| `database_missing` | There are migrations but no `DB` binding |
| `database_removed` | The app's saved database is no longer connected |
| `migration_file_not_allowed` | In `migrations/`, only `<number>_<name>.sql` and `.gitkeep` are allowed |
| `migration_not_allowed` | `reason`: `not_an_addition`, `unclear_sql`, `reserved_name`, `no_statements` or `too_large` (over 90,000 bytes) |
| `published_migration_missing`, `published_migration_changed` | A published migration was removed, renamed or edited |
| `migration_order_changed` | A new migration would run before a published one |
| `build_path_not_allowed` | A path in the build output is missing, outside `dist/`, a link, or mixes server code with public files. More than one Worker is also refused |
| `build_file_not_allowed` | A file in the build output is not allowed. `file` starts with `worker/` or `assets/` |
| `database_changed` | The build added or removed the `DB` binding |

## The saved state

| Field | Meaning |
|---|---|
| `schema` | 1 |
| `account`, `name`, `address` | What the person confirmed |
| `worker` | null, or `id` and `tag`. `id` is null until Cloudflare's answer is known |
| `database` | null, or `id`, `name` and `status` (`creating` or `created`) |
| `migrations` | `name`, `sha256` and `status` (`applying` or `applied`), in run order |
| `last_publish` | null, or `marker_path`, `marker_value` and `status` (`deploying` or `deployed`) |
| `address_enabled` | true, false, or null if unknown |
| `deletion` | null, or `worker` and `database`, each `none`, `pending`, `deleting`, `deleted` or `missing` |

The file is replaced in one step (temporary file, `fsync`, rename). Unknown or
malformed fields are refused. After an error, the file can be newer than the
last `state` the server saw, so read it again.

## Partial failures

Each change is saved as "about to happen" first, and as done afterwards. "No
answer" also covers a 5xx, a 408, an answer that cannot be read, and a process
that was killed. An error before the first change leaves nothing behind.

| What happened | What is left | What a retry does |
|---|---|---|
| Worker create refused, and no earlier try is unknown | Nothing new | Starts again. The person can choose another name |
| Worker create, no answer | Maybe an empty Worker with no address. Its random `tag` is saved until that Worker is found, even if a later try is refused | Adopts it only if the name **and** that tag match. If the name is free, creates it with the same tag. Otherwise `worker_result_unknown`, see below. `delete` never reports `none` here |
| Database create refused | The empty Worker | Creates the database |
| Database create, no answer | Maybe an empty database, named in `details` | **Refuses, and so does `delete`.** It never makes a second database or takes one over by name. See below |
| Record table not created | The empty database | Creates the table |
| Migration error | The CLI moves the fence and reads the database's record. If the migration is there, it continues as if nothing went wrong. If not, only the earlier migrations are left | Runs it again. It can be edited, because it was never published |
| Migration error, and that check fails too | It may be applied | Moves the fence first. Then the record is final: it is marked applied and cannot be edited, or it was not applied and can be |
| Stopped between migrations and deploy | New tables, old code. Additions should not break old code, except a new unique index or a required column | Continues to the deploy |
| `deploy_unconfirmed` | The old or new version, with the address on or off. Version URLs could be on | Deploys again with a new marker. Until then, the server can look for this marker |
| Deployed, state not saved | The new version is live | Deploys again |
| `address-off` refused | No change | Tries again |
| `address_off_unconfirmed` | The address is on or off | Turns it off again, and checks |
| `delete_incomplete` | What `details` says. `pending` after a clear refusal, `deleting` if unknown | Proves everything that is left, then continues. What is gone by then is `deleted` if it was marked `deleting`, and `missing` if not |
| Subdomain create, no answer | Maybe a subdomain | Run `subdomain` first |

**After `database_result_unknown`,** a person has to look in the Cloudflare
dashboard for the exact `database_name`. This CLI deliberately has no command
that guesses. They can delete that database, if it is there, and this app's
Worker. TARS can then start with a new state file. On a first publish this
loses no data. If the app already had a Worker, it goes offline until it is
published again.

**After `worker_result_unknown`,** just try again first: the create may still
arrive. If it keeps happening, someone else has the name, Cloudflare does not
return the tag, or Cloudflare keeps refusing the create. In the last case, there
may be no Worker at all, and `publish` returns its refusal but `delete` still
returns this code. A person has to look in the dashboard at the Worker
with that `name`. If it is empty and has no address, it is probably TARS's, and
they can delete it. They must not delete one they do not recognise. TARS can
then start with a new state file. An empty Worker that appears later has no
address.

**After `worker_missing`, `database_missing` or `ownership_mismatch`,** someone
changed the resource outside TARS. The CLI never replaces it or takes over
another one.

**A migration and its record are sent as one batch.** The API docs say that such
statements run "as a batch" [doc]. Batches in the Workers API are transactions
[doc], and Wrangler sends its own migrations the same way and says that a failed
one is rolled back [src]. That the HTTP API rolls back too is **unverified**. If
it does not, a failed migration can leave tables behind, and a retry can fail on
them. Then "not applied" only means that it is not in the record. No data is
lost, and nothing is deployed.

## Safety

### Login

- Wrangler gets its own `HOME`, `<home>/login`. It prefers `~/.wrangler` to
  `XDG_CONFIG_HOME`, so the CLI creates that folder there first. [ran]: it read
  a made-up token from there, even with `XDG_CONFIG_HOME` set.
- **The Keychain is not used.** It is off unless it was turned on in that same
  folder or by a variable that is never passed [src].
- **Environments are built from a list,** never copied, so no `CLOUDFLARE_*` or
  `CF_*` variable gets through. Wrangler runs in an empty folder, so it finds no
  project `.env`. Its logs are off. With them off, it wrote no log file [ran].
- **It never registers a subdomain.** It does that only if an environment
  variable says an agent is running it, or if a person answers a prompt [src].
  Neither is possible here: there are no such variables and no terminal. The
  CLI also checks that a subdomain exists right before a deploy.
- **The token** comes from `wrangler auth token --json`. It stays in memory and
  is sent only as a header to `api.cloudflare.com`. Redirects are refused.

### Build

**A clean environment is not a security boundary.** A model writes the build
scripts and can choose the packages. They run as the same macOS user as TARS, so
they can read the login file, the state files and anything else that user can
read, use the network, and leave a process running outside their process group.
A real boundary would need another user, a sandbox or another machine.

The CLI limits accidents:

- It copies the source without `node_modules`, `.git` and the top-level `dist`
  and `.wrangler` folders. It installs with `npm ci` and builds with its own
  temporary `HOME`, npm settings and cache. Install scripts do run.
- It ends the build's process group, and only then makes a new deploy folder
  with a random name, so the build cannot put anything in it first. It copies
  the allowed files there and tries to delete the build folder. **A process
  that left the group could still change either one.**
- A process that left the group cannot hold up a result. A step that times out
  always fails.
- Names that macOS treats as equal are compared as equal. The finished deploy
  folder is also checked directly.
- A `tars-publish-*` folder can stay in `TMPDIR` after `SIGKILL` or a crash, or
  if it cannot be removed. Failing to remove it never changes the result.

Anything the build puts in its public files will be public. The CLI does not
look for secrets inside them.

### Wrangler

Only 4.169.0 is used, never the project's copy. `setup` runs
`npm ci --ignore-scripts` from `wrangler-package-lock.json`, which has a SHA-512
checksum for every package. Later runs check the version, not the files. To
change the version, change `WRANGLER_VERSION`, both `wrangler-package*.json`
files and `NODE_MINIMUM`, then recheck everything marked [src] or [ran].

### Config

The deploy config is new each time, outside the source, and passed with
`--config`. Wrangler then does not look for a project config or
`.wrangler/deploy/config.json` [src]. It contains:

- the name, account, built Worker and public files
- `assets`: `binding`, `html_handling`, `not_found_handling` and
  `run_worker_first`
- the compatibility date and flags
- at most one D1 binding, `DB`, with the saved database's id
- `workers_dev: true`, `preview_urls: false`, and no source map files,
  observability, metrics or package list. A source map that a build puts inside
  its JavaScript is not removed.

Both the project's config and the one the build writes are checked. The second
decides what is deployed. A setting passes only if it is in the list above, is
harmless (`HARMLESS` in `config.mjs`) or is empty: null, `[]`, `{}`, or one of
the empty shapes the plugin writes. `vars: {"A": []}` is not empty. **Everything
else is refused by name.** So are dates after today in UTC (in Korea, today's
date is refused until 09:00), and routes that Wrangler would
refuse.

- `observability` is dropped, so Cloudflare keeps no request logs for the app.
- Also refused: `_redirects`, `_worker.js`, any `.assetsignore` line the Vite
  plugin did not add, server files other than `.js` and `.mjs` (such as
  WebAssembly), and an app with no public files. `_headers` is allowed.
- Wrangler keeps a Worker's existing secrets [src]. One that someone adds in the
  dashboard stays.

### Migrations

A tokenizer that follows SQLite's rules reads each file. It allows only:

- `CREATE TABLE [IF NOT EXISTS] name (...)`, with `STRICT` or `WITHOUT ROWID`
- `CREATE [UNIQUE] INDEX [IF NOT EXISTS] name ON table (...) [WHERE ...]`
- `ALTER TABLE name ADD COLUMN ...`

Everything else is refused, including anything that contains `SELECT`, names
another database or cannot be read for certain. Comments are removed before
sending. `ADD` without `COLUMN`, which some tools write, is refused, and so are
extra files in `migrations/`. A unique index fails if the existing rows have duplicates, and can make
the app refuse new rows. **A migration cannot add rows, but a column's default
can contain data.**

Files run in Wrangler's order: by number, then by name [src]. Each file's
SHA-256 is saved in the state, and in the app's own database in
`_tars_publish_migrations`. The two must agree. The app's code can write to that
table. Changing it can block a publish, but cannot get an edited migration past
a saved hash. `check` sees only the state file. It lists unsettled migrations in
`unsettled_migrations`, and does not refuse an edit to one. `publish` does, if
it was applied.

**The fence.** A request whose answer was lost could still arrive later, so one
look at the database cannot prove that a migration was not applied. Each
migration's batch starts by checking a random token in `_tars_publish_fence`,
and fails if the token has changed. After an error, the CLI first replaces the
token. Once Cloudflare confirms that, no older request can pass the check, and
the record is the final answer. If anything is unsettled, the next `publish`
first makes both tables again if needed and replaces the token, in one batch.

All of this depends on how D1 behaves, and each point is **unverified**:

- A batch is atomic, stops at its first error, and **nothing else runs between
  its statements.**
- A confirmed request is not applied a second time.
- A read after a confirmed change sees that change.

The app's code can change both tables. The CLI makes them again, but if it finds
a different record, it refuses to publish (`migration_record_mismatch`).

### Ownership

- **Worker:** `id`, "Immutable ID of the Worker" [doc]. **Database:** its UUID.
  The docs describe the UUID as its identifier, but do not say that it never
  changes or is never reused (**unverified**). The saved names must match too.
- Both are checked before each republish and before each deletion. Turning the
  address off checks the Worker, and reading data checks the database.
- **Turning off and deleting use the id,** so a new Worker with the same name
  cannot be changed by mistake. The API takes an id or a name in the same place
  [doc], so the CLI also compares the id it gets back.
- **First publish:** `POST /workers/workers` creates the Worker and returns its
  id before anything is public. Cloudflare's example says that it "will fail if
  the worker already exists" [doc]. This API is in beta. That it is atomic when
  two run at once is **unverified**. If it is not, two callers could get the
  same Worker.
- **A race that is left:** Wrangler deploys by name. If someone deletes the
  Worker and makes another with the same name between the last check and the
  upload, Wrangler would update the new one. The check after the deploy would
  notice, but only afterwards. Wrangler 4.169.0 has no option to deploy by id
  or only to create [src].
- **Unverified:** that `wrangler deploy` works on an empty Worker made this way,
  and that its tags can be read back. Wrangler's own preview command also makes
  an empty Worker first [src].

### Marker

Each publish adds `/tars-publish/<random>.txt`, holding a different random
value. An app that repeats the path cannot produce the value, and an older
version does not have the file.

- **It replaces nothing.** A public file or folder at the top level called
  `tars-publish`, or a name macOS treats as equal, is refused. The file is created in a mode that
  fails if it exists.
- **No redirect can hide it.** Redirects run before files [doc], so `_redirects`
  is refused.
- **The Worker does not answer for it.** A matching file is served first unless
  `run_worker_first` covers the path [doc]. In that case the CLI adds
  `!/tars-publish/<random>.txt`, and such exclusions win [doc]. It turns `true`
  into `["/*", "!/tars-publish/<random>.txt"]`.
- **A single-page fallback does not replace it.** It applies only if no file
  matches [doc].

[ran] with Wrangler's local server: with `run_worker_first: true` unchanged, the
Worker answered for the marker. With the CLI's version, and with no
`run_worker_first` in a single-page app, the file was served both for fetches
and for page loads. The live address is **unverified**.

## Tests

```bash
node --test skills/web-publish/*.test.mjs
```

They use a fake Wrangler and a fake API on loopback, with real SQLite for D1.
They never use the internet. `TARS_PUBLISH_TEST_API` points the CLI at the fake
API. It must be `http` on `127.0.0.1` or `[::1]`. It works only with the fake
Wrangler, and the fake Wrangler only with it. Do not set it anywhere else.

`testing/` and `*.test.mjs` are not needed to run the CLI. Every other file in
this folder is, so a future registry entry must list them all.
