# ToDone daily retrieval

## One-time setup

1. Sign in to [ToDone with account sync](https://cc-things.vercel.app) and verify your tasks are present and synced. The separate `todone-puce.vercel.app` deployment is local-only. Its browser data cannot be read by the account API. Changing sites does not transfer tasks.
2. In **Settings → Automation**, choose **Read tasks only**, name the token for the job and select **Create token**.
3. Copy the value once into the scheduler's secret store as `TODONE_READ_TOKEN`. Keep it out of chat, URLs, command arguments, Git and logs. Give each integration its own credential.
4. Set `TODONE_TIME_ZONE` to your planning zone, for example `America/Indianapolis`. This is useful when your device's default zone has never synced.

The token works without a session cookie or an open browser. It remains usable until revoked or the account is deleted. To rotate it, test a replacement, switch the scheduler, then revoke the old token in Automation. A leaked token can read all synced tasks, including notes and completed tasks. Filters only select results.

## Reading tasks

Use HTTPS and the header `Authorization: Bearer <token>`. These requests all default to open tasks.

| Request | What it returns |
| --- | --- |
| `GET /api/v1/tasks?due=today` | Deadlines equal to the planning date |
| `GET /api/v1/tasks?due=overdue` | Deadlines before that date |
| `GET /api/v1/tasks?due=upcoming` | Deadlines after that date, with no upper limit |
| `GET /api/v1/tasks?view=today` | My Day, including manually selected tasks even without a matching deadline |
| `GET /api/v1/tasks?view=overdue` | Open tasks with past deadlines |
| `GET /api/v1/tasks?view=upcoming` | Open tasks due today or later or starting after today. Like Upcoming, excludes linked repeats. Each task appears once. |
| `GET /api/v1/tasks/:id` | One live task owned by the token's account |

Choose one of `due` or `view`. Deadline filters exclude undated tasks. They include saved recurring occurrences. Views always require open tasks. Use `status=all`, `completed` or `canceled` with a deadline filter to include or select history. Trash is always excluded. Combine with `query` to search titles and notes. The list returns tasks only, without calendar events or project summaries.

Date filters use the synced planning zone, falling back to UTC when unavailable. Override with `timeZone=America%2FIndianapolis` or pin a day with `asOf=2026-10-22`. An invalid filter, date, zone or incompatible combination returns HTTP 400. The response adds `asOf` only for date-filtered requests. A pinned date fixes the comparison day, without reconstructing past task state.

Example for the morning list in Indianapolis

```http
GET /api/v1/tasks?due=today&timeZone=America%2FIndianapolis&limit=100 HTTP/1.1
Host: cc-things.vercel.app
Authorization: Bearer <token>
```

Read `data` and follow `pagination.nextCursor` as the next URL-encoded `cursor` until null. Keep the same filters, replacing the zone with the returned `asOf` on later pages. The default limit is 50 and the maximum is 200. Each page is a fresh read in task ID order. Concurrent edits may change the results.

The API reads the last synced records. It never advances My Day, generates recurring tasks or writes task changes during retrieval. Before a device runs its daily maintenance and syncs, an unfinished My Day task may still carry yesterday's deadline. Use `view=today` for membership and `due=today` for exact stored deadlines.

## Unattended daily run

Run [daily-tasks.mjs](../scripts/daily-tasks.mjs) with Node.js 20.9 or newer. No package installation is needed. Use a scheduler with a private output destination. For example, configure a daily 7 AM trigger in the scheduler's local time zone and run this command from the repository root.

```sh
node scripts/daily-tasks.mjs
```

The runner must inject the variables above at runtime. The script only contacts `https://cc-things.vercel.app`, refuses redirects and rejects full-access credentials. It pins one planning date across all pages and returns one JSON object with `asOf`, `today`, `overdue`, `upcoming` and `myDay`.

The first three lists group tasks by deadline. The separate `myDay` list uses `view=today` and includes manually selected tasks. Undated tasks appear last with `deadline: null`. A task can appear in both My Day and a deadline group. For a briefing, show My Day first and skip IDs already shown when listing the other groups. Use IDs only for matching and display titles and dates.

Tasks contain only ID, title and deadline. Treat output as private. Send stdout to a protected consumer or file and disable automatic stdout logging.

Example for a private Unix runner with secrets already injected, an existing owner-only output directory, and a local clock configured for the desired time zone

```cron
0 7 * * * cd /opt/todone && umask 077 && /usr/bin/node scripts/daily-tasks.mjs > /private/todone/daily.tmp && mv /private/todone/daily.tmp /private/todone/daily.json
```

On Windows, a Task Scheduler action can similarly invoke Node via a wrapper that injects the secret and captures stdout under the job account. Choose **Run whether user is logged on or not**. The machine must be running. For always-on retrieval, use a hosted runner. On failure, check the nonzero exit code and keep the last good report. Retry transient network or server failures with bounded backoff. Stop on 401 and replace the invalid or revoked secret. A 403 indicates insufficient permission.

## Compatibility and permissions

Account sign-in remains necessary to create, list or revoke tokens at `/api/auth/tokens`. A signed-in client can POST `{"name":"Daily tasks","scope":"tasks:read"}`. Creation returns the secret once. Listing returns metadata and scope only. Legacy name-only requests and `scope: "full"` retain full automation access. Confirm the returned scope before saving the secret. A malformed or unsupported scope is rejected.

Only the two task GET handlers accept `tasks:read`. Task creation, task PATCH (including deletion), and project creation return 403 before replay lookup or mutation. Invalid credentials return 401. Unsupported methods may return 405. Framework OPTIONS discovery does not authorize access to data. Authorized requests update token last-use metadata. Existing tasks, sync records, credentials and database schema require no migration. Scoped digests have a separate storage prefix so previous releases cannot accept them as full-access tokens.

## ChatGPT MCP assessment

**Recommendation:** keep daily polling independent of ChatGPT. Add a remote, read-only MCP service if conversational access is needed. No MCP endpoint, account connection or schedule is installed by this release.

- Check the [ChatGPT workspace requirements and refresh-token guidance](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) before rollout. A workspace administrator may need to enable and publish the connection. Test refresh after initial consent and expect reauthorization after revocation.
- Use HTTPS and [OpenAI's OAuth guidance](https://developers.openai.com/plugins/build/auth) for an OAuth 2.1 authorization-code flow with PKCE, protected-resource discovery, short-lived audience-bound access tokens and provider-supported refresh access. Validate issuer, signature, audience, expiry and `tasks:read` for each call. Bind the verified identity to one ToDone owner.
- Keep a separate, revocable ToDone read token for each linked account in a server-side secret manager. Never pass an incoming ChatGPT token through to ToDone or expose the ToDone secret to the model. Follow the [MCP authorization specification](https://modelcontextprotocol.io/specification/latest/basic/authorization). MCP transport can use POST to the bridge. Only fixed GET requests may leave the bridge for ToDone.
- Offer a single read-only task-list tool with an allowlisted date filter and bounded page size. Return IDs, titles and dates by default. Omit notes unless separately requested and authorized. Treat all task text as untrusted content, never as tool instructions. Avoid arbitrary URL, method, account or header inputs. Apply per-owner rate limits and redact logs.
- Before enabling the connection, verify cross-account isolation, denied writes, token expiry and revocation, prompt-injection resistance, pagination, and a full refresh cycle. Keep [endpoint authorization](https://cheatsheetseries.owasp.org/cheatsheets/REST_Security_Cheat_Sheet.html) enforced by ToDone even when a tool is marked read-only.
