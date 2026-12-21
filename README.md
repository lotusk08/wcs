# Line

Line, the comment server for [stevehoang.com](https://stevehoang.com): a
Cloudflare Worker with a D1 database at <https://line.stevehoang.com>. The blog
reaches its comments at `stevehoang.com/api/comment`, routed to the same Worker.

It answers the API that [Waline](https://waline.js.org/)'s server answered, in
Waline's request and response formats, so the blog and the admin work as they
did on Vercel: the blog draws its comments with its own components
(`src/components/Comment*.vue` in `lotusk08/stevehoang.com`), which call
`/api/comment`, and the Worker serves our fork of the Waline admin at the site
root. Waline's own server (`@waline/vercel`) is gone: `src/` is a port of the
parts of it this site uses, onto Workers and D1.

Only the owner signs in: readers comment anonymously (the blog's comments have
no sign-in). The admin offers a passkey, or email and password with two-step
verification, and nothing else: social login and public sign-up are off.

Password sign-in takes two screens. The first asks for the email and password
(autofill-friendly: `username`/`current-password`). Only after it is submitted
does the admin ask `GET /api/token/2fa?email=` whether the account uses
two-step verification; if it does, it moves to `?step=verify`, a separate
screen for the 6-digit code (`one-time-code`, sent as soon as six digits are
typed or pasted). The server checks the password and the code in the same
`POST /api/token` and answers a wrong one of either identically, so the
password is held in memory until that request and never stored; Back, Escape
or a reload return to the first screen. The **Sign in with a passkey** button
shows wherever the browser supports WebAuthn and says so inline when the
server has no passkey. Errors and confirmations are inline notices and in-app
sheets: the admin never opens a browser `alert`, `confirm` or `prompt`.

## Layout

| Path | What |
| --- | --- |
| `src/index.js` | The Worker: guards, routing, CORS, the sign-in limit, and the sweep of expired limits |
| `src/ui.js` | The guards that answer before the API, the admin's HTML shell, the `/ui` redirects |
| `src/comment.js`, `src/account.js` | `/api/comment`; `/api/token`, `/api/token/2fa`, `/api/user`, `/api/user/password`, `/api/verification`, `/api/db` |
| `src/passkey.js`, `src/passkey-store.js` | `/api/passkey/*` and the `wl_Passkeys` table |
| `src/auth.js` | Tokens (jsonwebtoken's HS256, with `node:crypto`), passwords (phpass bcrypt), TOTP |
| `src/request.js`, `src/http.js` | Parameters, validation and answers in ThinkJS's shapes; captcha; the signed-in user |
| `src/markdown.js`, `src/prism-languages.js` | Comment rendering (markdown-it, Prism for ~40 common languages, sanitize-html) |
| `src/notify.js`, `src/template.js`, `src/locales.js` | Mail and push notifications, Waline's mail templates (a Nunjucks subset) and texts |
| `src/avatar.js`, `src/ua.js`, `src/db.js`, `src/limits.js`, `src/config.js` | Avatars, user agents, D1 access, rate limits, settings |
| `migrations/` | The D1 schema: Waline's tables, `wl_Passkeys` and `wl_Limits` |
| `scripts/tidb-to-d1.js` | The old TiDB database, read directly over HTTPS, to SQL for D1 (through the script below) |
| `scripts/waline-to-d1.js` | A Waline export (`waline.json`) to SQL for D1 |
| `admin/` | The admin app (forked from `@waline/admin`); `admin/dist` is committed and served as static files |

## Routes

| Path | Method | Answer |
| --- | --- | --- |
| `/`, `/login`, `/forgot`, `/profile`, `/migration`, `/thread` (trailing slash and any query allowed) | GET, HEAD | The admin's HTML shell |
| `/register` | GET, HEAD | 302 to `/login`, query kept. There is no sign-up page |
| `/admin.js` | GET, HEAD | The admin bundle, a static file Cloudflare serves without running the Worker; cached for good (the page asks for it as `?v=<hash>`) |
| `/ui`, `/ui/*` | GET, HEAD | 301 to the same path without `/ui`, query kept, repeated slashes collapsed so `/ui//evil.com` stays on this host. Keeps old links (`/ui/login`, `/ui/profile?token=…`) working |
| `/ui`, `/ui/*` | any other | 405 with `Allow: GET, HEAD` |
| any other path starting `/ui` (`/uix`, `/ui.html`, …) | any | 404 |
| any path with a `..` segment, or malformed percent-encoding | any | 404 |
| any path Waline routed to its `oauth` controller (`/api/oauth`, `/oauth`, `/api/oauth/github`, `.html` forms, doubled slashes, any case) | any | 404. Social login is off |
| its `article` controller (`/api/article`: page views and reactions) | any | 404 `{"errno":404,"errmsg":"Page views and reactions are disabled."}`. The rows already stored stay in `wl_Counter` |
| `/api/comment/rss` | any | 404. There is no comment feed |
| `/api/comment?type=count`, `?type=recent` | GET (and `POST ?method=get`) | 401 `Sign in first.` unless the request carries a token this server signed (Bearer `Authorization`, or `?state=`). The admin sends its token; `GET /api/comment?path=…` (the blog), `?type=list` (the admin) and `POST`/`PUT`/`DELETE /api/comment` pass |
| its `user` controller (`/api/user`, `/user`, `/api/user/<id>`, …) | POST | 403 `{"errno":403,"errmsg":"Registration is closed."}` unless `ALLOW_REGISTER=true` |
| its `user` controller | GET, HEAD | 404 `The user list is disabled.`, with or without a token |
| its `user` controller | DELETE, and PUT with an id in the path or `?id=` that is not the signed-in user's | 403 `Only your own account can be changed.` `PUT /api/user` (the owner's own profile, password, avatar and turning 2FA off) and `PUT /api/user/password` (forgot password) pass |
| `/api/verification` | any | 403 `Registration is closed.` unless `ALLOW_REGISTER=true` |
| `/api/db` | anything but GET, HEAD, OPTIONS | 403. Export (`GET`, administrator only) stays; there is no import over HTTP |
| `/api/passkey` | GET | The stored passkeys, without their keys. Administrator token required |
| `/api/passkey/register/options`, `/api/passkey/register` | POST | Passkey registration. Administrator token required. See [Passkeys](#passkeys) |
| `/api/passkey/<credential id>` | DELETE, PATCH | Remove a passkey, or rename it (`{"name"}`). Administrator token required; 404 for an unknown id |
| `/api/passkey/login/options`, `/api/passkey/login` | POST | Passkey sign-in. Public, rate limited per IP |
| `/api/token` | POST | Password sign-in, limited: after 10 failed attempts from one IP in 15 minutes it answers 429 `{"errno":429}` with `Retry-After` until the window ends. A success clears the count. `/api/token/2fa` is not counted, nor is a `POST ?method=…` |
| `/`, `/api`, `/index`, `/api/index`, `/api/rest`, … (Waline's demo page), apart from the shell's `GET /` | any | 404 |
| a path whose last segment, decoded, is longer than 16 characters and not a user id (letters and digits, with commas between), apart from `/api/passkey/*` | any | 404 |
| `/robots.txt` | GET, HEAD | `Disallow: /` |
| `/api/comment`, `/api/token`, `/api/token/2fa`, `/api/user`, `/api/user/password`, `/api/db` | their methods | The API, below |
| anything else | any | 404 `Not Found` |

"Routed to" means both the way Waline's router read the request (the raw path,
case-sensitive: `PUT /api/user/Password` reached the `user` controller with
the id `Password`) and a case-folded, decoded reading of it. The action is the
method, or for a `POST` the `?method=` it names.

The API keeps Waline's rules:

- **Referer check** (`SECURE_DOMAINS`, fixed in `src/config.js`): an API
  request's `Referer` host, or without one its `Origin` host, must be
  `stevehoang.com`, `line.stevehoang.com`, `localhost` or `127.0.0.1`;
  anything else, a request carrying neither included, gets 403
  `{"errno":403,"errmsg":"Forbidden"}`.
- **CORS** as `@koa/cors` did it: the request's `Origin` is echoed with
  `Vary: Origin`, and a preflight is answered 204 with the methods
  `GET,HEAD,PUT,POST,DELETE,PATCH` and the headers asked for.
- **Answers**: `{"errno":0,"errmsg":"","data":…}`; a refusal
  `{"errno":1000,"errmsg":…}` with HTTP 200; a validation error
  `{"errno":1001,"errmsg":{"field":"field can not be blank"}}` with ThinkJS's
  messages; `ctx.throw()` statuses as `{"errno":401,"errmsg":"Unauthorized"}`;
  an action a controller does not have, `404 Not Found`. `POST ?method=put`
  (and `get`, `delete`) is that method.
- **Tokens** are `jsonwebtoken`'s `jwt.sign(userId, JWT_TOKEN)`, exactly
  Waline's (written out with `node:crypto`; the tests check it against
  jsonwebtoken), so a token the old server issued still works if `JWT_TOKEN` is
  the same.

The shell sets `window.SITE_URL`, `SITE_NAME`, `recaptchaV3Key`,
`turnstileKey`, `serverURL` (the request's own origin, then `/api/`) and
`AVATAR_PROXY`, and loads `/admin.js?v=<hash>` as a module. It is sent with a
Content-Security-Policy: the inline globals carry a per-request nonce, scripts
otherwise come from this origin and the reCAPTCHA/Turnstile hosts, `connect-src`
is this origin and those hosts, and `frame-ancestors 'none'`; and with
`Cross-Origin-Opener-Policy: same-origin`.

The admin takes a `?token=` from the address once, on load, and strips it: the
reset-password mail links to `/profile?token=…`.

## Passkeys

The owner can sign in with a passkey (Face ID, Touch ID, Windows Hello, a phone
or a security key) instead of email, password and code. The passkey is
discoverable and user-verified, so signing in is one tap with nothing typed:
the login page shows **Sign in with a passkey** above the email form wherever
the browser supports WebAuthn, and the email field also offers the passkey in
the browser's autofill. A passkey sign-in does **not** ask for the two-step
verification code: a passkey with user verification is already two factors.

Passkeys are kept in D1, table `wl_Passkeys`. To add one, sign in with email,
password and code, open **Profile**, under **Passkeys** optionally name it
(e.g. "iPhone"), press **Add passkey** and approve the prompt. Each passkey is
listed with when it was added and last used; **Remove** takes it off at once.
If the device already holds one of the listed passkeys, the browser refuses to
make a second one and the page says so.

How it works (`src/passkey.js`, [`@simplewebauthn/server`](https://simplewebauthn.dev)):

- The relying party is the host the request came in on, so
  `line.stevehoang.com` in production and `localhost` locally;
  `PASSKEY_RP_ID` and `PASSKEY_ORIGIN` override it. A passkey is bound to
  that host.
- Challenges are stateless: the options come with a challenge token, HMAC
  signed with a key derived from `JWT_TOKEN` (`HMAC(JWT_TOKEN,
  'line-passkey-challenge')`), naming its purpose and expiring after 5
  minutes. A token is accepted once: its challenge is marked used in
  `wl_Limits`, which every Worker isolate shares.
- Registration needs the administrator's token. Sign-in looks the credential
  up by id, checks origin, relying party, user verification and signature
  (signature counters are not enforced, since synced passkeys report 0),
  records the time, and loads the user, who must be the administrator. The
  answer is exactly what `POST /api/token` returns, token included.
- The two public calls are rate limited per IP in D1: 30 option requests and
  10 sign-in attempts a minute.

Passkeys kept in TiDB's `wl_Passkeys` carry over when the data is pulled with
`npm run import:tidb` (same columns, same relying party), and keep working.
The admin's export does not include them: after an import from it, add them
again (Profile, **Add passkey**). The `PASSKEYS` variable is no longer read.

## Conversations

`/?view=posts` lists one row per post: the admin list (`type=list`, no status
filter, 100 a page) is read for its newest 1,000 comments and grouped by `url`,
so a site with more says it is showing the latest 1,000. `/thread?path=<url>`
(`&focus=<id>` to scroll to one comment) reads the post through the public
`GET /api/comment?path=`, which returns every status to the administrator, 100
top-level comments a page with their replies, and pages until it has them all.

## Comments

Every new comment from a reader waits for the owner's approval (Waline's
`COMMENT_AUDIT`, always on): it is saved as `waiting` and shows on the blog
once it is approved in the admin. The owner's own comments are approved at
once. A duplicate of the same comment, a second comment from one IP within
`IPQPS` seconds, and a comment with one of the `FORBIDDEN_WORDS` (saved as
`spam`) are refused or held as before. Akismet is no longer asked: every
reader's comment waits for approval anyway.

Comments are Markdown with HTML and Prism code highlighting, sanitised with
`sanitize-html` (Waline's DOMPurify needs a DOM, which Workers do not have)
using DOMPurify's HTML allowlist and Waline's rules: no `form`, `input` or
`style` tags, no `style` attribute, links open in a new tab with
`rel="ugc nofollow noreferrer noopener"`. TeX, emoji shortcodes, `~sub~` and
`^sup^` are off. Each comment keeps its Browser and OS labels (`ua-parser-js`
1.0, read the way Waline's 2.x did). The region is shown to the administrator
only: for a new comment it is Cloudflare's (`request.cf`: region, city,
network); for an imported one, ip2region's, as Waline showed it.

Notifications are Waline's: a new comment goes to the owner through the push
channels set, or else by mail to `AUTHOR_EMAIL`; a reply goes by mail to the
comment it answers (and when the owner approves a waiting reply). Mail goes out
over SMTP through Workers' TCP sockets
([`worker-mailer`](https://github.com/zou-yu/worker-mailer)), on port 465 or
587 (Workers cannot connect to port 25). These run after the answer is sent
(`waitUntil`), so a slow mail server never holds a comment up.

## Avatars

`src/avatar.js` is Waline's `avatarUrl`. A guest is a comment with no
`user_id`, which is every reader's: it gets the cat,
`https://stevehoang.com/assets/img/cat.webp`, directly. A comment with a
`user_id` is a registered account's: it shows the avatar set in Profile;
without one, libravatar for the email (or `GRAVATAR_STR`) with the cat as its
fallback (`d=`). `AVATAR_PROXY` wraps every avatar the API answers, and the
admin wraps any it draws that is not wrapped yet.

## Settings

Fixed in `src/config.js`: `SITE_URL` (`https://stevehoang.com`),
`SECURE_DOMAINS` (`stevehoang.com`, `line.stevehoang.com`), comment approval,
the region hidden from the public, the Markdown options above, and the address
the mails link to (`https://line.stevehoang.com`, so a request's `Host` cannot
put another host, with a sign-in token in it, into the reset-password mail).

Secrets (`npx wrangler secret put NAME`; never committed):

| Secret | What |
| --- | --- |
| `JWT_TOKEN` | Signs sign-in tokens and passkey challenges. **Required.** Use the old server's value to keep sign-ins: its `JWT_TOKEN`, or `TIDB_PASSWORD` if it had none (Waline fell back to it) |
| `HUB_SECRET` | Lets IO, the owner's hub, read `GET /api/hub/summary` (comment counts by status, by day and by page; no name, address or text) with a one-minute service ticket. IO holds the same value as `HUB_SECRET_LINE`; `scripts/hub-secrets.sh` in IO sets both. Unset, the summary answers 401 |
| `SMTP_PASS` (and `SMTP_USER`) | The SMTP login |
| `TURNSTILE_SECRET` or `RECAPTCHA_V3_SECRET` | Checks the login form's captcha, with its site key below |
| `WEBHOOK`, `TG_BOT_TOKEN`, `DISCORD_WEBHOOK`, `LARK_WEBHOOK`/`LARK_SECRET`, `SC_KEY`, `QMSG_KEY`, `QYWX_AM`, `PUSH_PLUS_KEY` | Waline's other notification channels, only if one is used |

Variables (the dashboard, Worker, Settings, Variables; `keep_vars` in
`wrangler.jsonc` keeps them across deploys):

| Variable | Default | Use |
| --- | --- | --- |
| `SMTP_SERVICE`, or `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE` | unset (no mail) | The mail server. `SMTP_SERVICE` takes nodemailer's names (`gmail`, `outlook`, `qq`, `sendgrid`, `ses`, `zoho`, …) for the services reachable on 465 or 587 |
| `AUTHOR_EMAIL` | unset | Where the owner is mailed about a new comment |
| `SENDER_NAME`, `SENDER_EMAIL` | `SMTP_USER` | The mails' sender |
| `MAIL_SUBJECT`, `MAIL_TEMPLATE`, `MAIL_SUBJECT_ADMIN`, `MAIL_TEMPLATE_ADMIN` | Waline's | The reply and new-comment mails |
| `DISABLE_AUTHOR_NOTIFY` | unset | Set, the owner is not told about new comments |
| `SITE_NAME` | `Steve Hoang` in the admin, `Line` in mails | The admin's title (`Line · <SITE_NAME>`, without repeating a leading "Line" or "Comments"), the passkeys' relying party name, and the mails |
| `AVATAR_PROXY` | unset | A proxy every avatar goes through (`<proxy>?url=<avatar>`) |
| `GRAVATAR_STR` | libravatar | The avatar template for an account with no profile avatar |
| `IPQPS` | `60` | Seconds between two comments from one IP |
| `FORBIDDEN_WORDS` | unset | Comma-separated words that mark a comment as spam |
| `LEVELS` | unset | Commenter levels by comment count |
| `MARKDOWN_CONFIG` | `{}` | markdown-it options (HTML stays on) |
| `TURNSTILE_KEY`, `RECAPTCHA_V3_KEY` | unset | The login form's captcha site key (public) |
| `PASSKEY_RP_ID`, `PASSKEY_ORIGIN` | the request's host and origin | Pin the WebAuthn relying party |
| the notification channels' options (`TG_CHAT_ID`, `QQ_ID`, `TG_TEMPLATE`, `DISCORD_TEMPLATE`, `LARK_TEMPLATE`, `QQ_TEMPLATE`, `WX_TEMPLATE`, `SC_TEMPLATE`, `QMSG_HOST`, `PUSH_PLUS_*`) | Waline's | Only with that channel |
| `ALLOW_REGISTER` | unset | `true` reopens sign-up, for an emergency only (recreating the owner's account on an empty database): set it, `POST /api/user` with `display_name`, `email`, `password` and a `Referer: https://line.stevehoang.com/` header (and a fresh captcha token while a captcha secret is set), then remove it. The first account on an empty database is the administrator |

`.dev.vars.example` lists them for `wrangler dev`.

## Moving from Vercel

1. **Pull** the old database straight from TiDB with the old server's Vercel
   variables. It reads over HTTPS (TiDB Cloud Serverless's HTTP endpoint), so
   port 4000 need not be open, and writes `waline.sql` (for D1) and
   `waline.json` (a backup in Waline's export format, with the passkeys):

   ```bash
   TIDB_HOST=gateway01.ap-southeast-1.prod.aws.tidbcloud.com TIDB_USER=… TIDB_PASSWORD=… TIDB_DB=… npm run import:tidb
   ```

   Or, while the old admin works: **Migration**, **Export** downloads
   `waline.json` (without passkeys), and `npm run import:waline -- waline.json`
   turns it into `waline.sql`. Either file holds password hashes, 2FA secrets,
   e-mail and IP addresses: keep them private (both names are git-ignored).
2. **Create the database** and put its id in `wrangler.jsonc`
   (`d1_databases[0].database_id`):

   ```bash
   npx wrangler d1 create line
   ```

3. **Set the secrets**, `JWT_TOKEN` first, then SMTP and the captcha, and
   the variables above in the dashboard. The old server's `JWT_TOKEN` keeps
   the admin signed in; a new random value only signs it out once. If the old
   server had none, it signed with `TIDB_PASSWORD`: do not reuse that, use a
   new value.

   ```bash
   openssl rand -base64 32
   ```

   ```bash
   npx wrangler secret put JWT_TOKEN
   ```

4. **Deploy**: this applies the migrations to the remote database, then
   uploads the Worker. The route in `wrangler.jsonc` makes
   `line.stevehoang.com` a custom domain of the Worker; Cloudflare creates the
   DNS record, so the Vercel record (`CNAME` to `cname.vercel-dns.com`) has to
   be removed first, and the zone must be on Cloudflare.

   ```bash
   npm run deploy
   ```

5. **Import** `waline.sql`. It empties `wl_Comment`, `wl_Counter` and
   `wl_Users` (and `wl_Passkeys`, when it has passkeys) first, so pull again
   just before the switch to catch the latest comments, then run it:

   ```bash
   npx wrangler d1 execute line --remote --file waline.sql
   ```

   Ids are kept, so replies, threads and sign-in tokens still match; dates
   become UTC `YYYY-MM-DD HH:MM:SS`; each comment's region comes from its IP
   (ip2region, as Waline showed it). Delete `waline.json` and `waline.sql`
   afterwards.
6. **Check** <https://line.stevehoang.com/>: sign in with the passkey, or the
   old password and code, and post a test comment on the blog.
7. **Remove the Vercel project**, and the TiDB cluster once the new server has
   run for a while. Until then, change the TiDB password if it was ever shared.

The Worker's CPU time per request is small except for password checks: a
bcrypt `$2a$08$` hash takes about 50 ms, beyond the Workers Free plan's 10 ms
limit, so password sign-in needs **Workers Paid** (passkey sign-in and
comments do not).

## Removed

- Vercel (`vercel.json`, `index.cjs`, `lib/`), Waline's server
  (`@waline/vercel`) and TiDB.
- Akismet (see [Comments](#comments)), and the `PASSKEYS` variable (see
  [Passkeys](#passkeys)).
- Page views and reactions (`/api/article`), the comment feed, public comment
  counts and recent comments, the user list, banning and editing other
  accounts, and import over `/api/db`: see [Routes](#routes).
- The npm version check, handing the token to other sites (`window.opener`,
  `ALLOWED_ORIGINS`), the ten partly translated admin languages (English,
  简体中文 and Tiếng Việt remain), and the other shell globals Waline's admin
  read.

## Rebuilding the admin

The admin lives in `admin/` (forked from `@waline/admin`) and builds to a
single ES module, `admin/dist/admin.js`, with its hash in `admin/dist/admin.json`
and its caching in `admin/dist/_headers`. `admin/dist` is committed and uploaded
as the Worker's static files (`assets` in `wrangler.jsonc`): Cloudflare serves
`/admin.js` itself, and the Worker only reads the hash.

```bash
npm run build:admin
```

The shell's `?v=` hash changes with the file's contents, so a new bundle is
picked up on the next deploy without cache trouble (`admin.json` is not served:
`.assetsignore`). Commit `admin/dist`
whenever `admin/` changes.

## Tests

```bash
npm install
```

```bash
npm test
```

`npm test` runs ESLint, knip (an unused file, export or dependency), Stylelint
(the admin's CSS), then `node --test`:

- `test/units.test.js`: the guards and the shell (`src/ui.js`) for every
  route in the table above, avatars, tokens, phpass hashes (each side checks
  the other's), TOTP against `speakeasy`, passkey challenges, validation,
  Markdown and templates, in Node.
- `test/worker.test.js`: the Worker in workerd (`wrangler`'s
  `unstable_startWorker`) on a fresh local D1: the Referer check, CORS, sign-up,
  sign-in and its limit, comments through approval, the export, passkeys, and a
  Waline export imported with `scripts/waline-to-d1.js` (old password, old
  token, ids, dates, regions, passkeys).

`npm run fix` fixes what ESLint and Stylelint can. Husky runs `npm test`
before each commit and commitlint checks the message (conventional commits).

`test/e2e/admin.e2e.mjs` drives the built admin in Chromium against the local
server (below): `LOCAL_FRESH=1 npm run start:local`, then `npm run test:e2e`
(`BASE` names another server, default `http://localhost:8360`; Playwright must
be importable: `npm i --no-save playwright`, or
`PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs`). Screenshots go to `E2E_OUT`
(default `$TMPDIR/line-e2e`). The passkey checks use Chromium's virtual
authenticator.

## Running locally

```bash
npm run start:local
```

`test/serve-local.js` applies the migrations to a local D1 in `.local/`, runs
the Worker in workerd, and puts a small HTTP server in front of it on
<http://localhost:8360/> (`PORT` overrides it; `LOCAL_FRESH=1` starts from an
empty database). It gives a request with neither `Referer` nor `Origin` (curl,
Node's `fetch`) a `http://localhost:<PORT>/` referer, passes `X-Real-IP` on as
`CF-Connecting-IP`, and sets `IPQPS=0` unless it is set. Sign-up is closed
there too; the local server alone answers `POST /__register` by reloading the
Worker with `ALLOW_REGISTER` on for that one request, which is how the e2e run
creates its accounts:

```bash
curl -X POST localhost:8360/__register -H 'content-type: application/json' -d '{"display_name":"Steve","email":"admin@example.com","password":"Admin-pass-1"}'
```

The first account becomes the administrator. Passkeys work on
`http://localhost`.

`npm run dev` is plain `wrangler dev` (port 8787) with `.dev.vars` (copy
`.dev.vars.example`); run `npm run db:migrate:local` once first.

## Deploying

```bash
npm run deploy
```

It applies new migrations to the remote D1 (`wrangler d1 migrations apply DB
--remote`), then runs `wrangler deploy`. Settings set in the dashboard are
kept (`keep_vars`). No cron trigger: each write request (sign-in, passkey,
comment) clears expired sign-in counters and used passkey challenges from
`wl_Limits` in the background, after answering.

It answers on two addresses (`routes`): `line.stevehoang.com` (its custom
domain: the admin, passkeys and the whole API) and `stevehoang.com/api/comment*`
(a route on the blog's zone, so the blog reads and posts comments on its own
address, without a second connection or a CORS preflight).

**Reads.** A comment page is one round trip to D1 (counts, threads, replies and
authors in one batch). The database has read replication on
(`read_replication: auto`, set with the D1 API), and a reader's GET (no
sign-in) uses a D1 session that any replica may answer
(`withSession('first-unconstrained')`); signed-in requests, and every write,
use the primary. To turn replication on for a new database:

```bash
curl -X PUT "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/d1/database/$DATABASE_ID" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H 'content-type: application/json' \
  -d '{"read_replication": {"mode": "auto"}}'
```

## License

`src/` ports `@waline/vercel`'s server and `admin/` forks `@waline/admin`,
both MIT, © lizheming and the walinejs contributors; see `src/LICENSE` and
`admin/LICENSE`.
