# twig team server

[中文](TEAM.md) · [Back to README](../README.en.md)

Deploy one instance per team and grant access per project. Members only need an MCP client with Streamable HTTP and Bearer token support. Members share explicitly published specs, decisions, progress updates and handoffs. Local archives, source code, chats and locks stay local. You can keep using local twig independently.

## 1. Deploy once as an administrator

Use [Docker Engine 28+](https://docs.docker.com/engine/network/port-publishing/) and Docker Compose on a trusted host. Run these commands from the repository root. Replace the domain and keep the same environment variable and Compose project name across deployments. For local testing only, omit the `export` line.

```sh
export TWIG_TEAM_PUBLIC_URL=https://twig.example.com
docker compose up -d --build --wait
curl -fsS http://127.0.0.1:8578/healthz
```

The container runs as `node`. Compose publishes only `127.0.0.1:8578` on the host. The unauthenticated `/healthz` endpoint checks service availability. `TWIG_TEAM_PUBLIC_URL` specifies the external HTTPS origin without `/mcp`. It does not enable TLS. **Keep the plaintext port private.** Run a TLS reverse proxy with a trusted certificate on the same host. Preserve the original `Host` (including any nonstandard port) and `Authorization`. Keep credentials and bodies out of logs. With DNS configured, this [Caddy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#defaults) site forwards `/mcp`.

```caddyfile
twig.example.com {
    reverse_proxy /mcp 127.0.0.1:8578
}
```

To run directly with Node.js 22, run `npm ci --omit=optional && npm run build` in the source directory, then `node dist/cli.js team serve --public-url https://twig.example.com`. The default listener is `127.0.0.1:8578`. Override it with `--host` and `--port` or `TWIG_TEAM_HOST` and `TWIG_TEAM_PORT`. Use the same data directory for the server and administration. It defaults to `~/.twig-team`. Override it with `TWIG_TEAM_HOME` or `team --data-dir <dir> <command>`.

## 2. Grant access on the server

Only the local server CLI can administer access. Project and member IDs accept 1–64 lowercase ASCII letters, digits, underscores or hyphens. Issue one token per person. Run each `member add` separately, save its stdout directly in a password manager and deliver the token privately to that person. The raw token appears only once. Avoid screen recordings, shared terminals and CI logs.

In a second terminal, choose the function that matches your deployment. For direct Node deployments use the same OS account and team data directory as the server.

```sh
# Docker Compose
twig_admin() { docker compose exec -T twig-team node dist/cli.js team "$@"; }
# For Node, replace the function above with this one
# twig_admin() { node dist/cli.js team "$@"; }

twig_admin project add atlas --name Atlas
twig_admin member add alice
twig_admin member add bob
twig_admin grant atlas alice editor
twig_admin grant atlas bob reader
twig_admin access
```

Use `grant` again to change roles. Run these maintenance commands individually as needed, using the function above. After rotation, deliver the replacement token securely and restart the client.

| Task | Command |
| --- | --- |
| Invalidate the old token and print the replacement once | `twig_admin member rotate alice` |
| Remove Bob’s access to Atlas | `twig_admin ungrant atlas bob` |
| Revoke Bob’s token across all projects | `twig_admin member revoke bob` |

When a member leaves, revoke the token and remove all project grants. Verify member status and grants with `twig_admin access`.

## 3. Connect your own agent

Choose a client that supports remote MCP and Bearer tokens. Members share the server URL and keep their own credentials private.

### Codex CLI

Add this to your personal `~/.codex/config.toml` and replace the domain. Follow the [official Codex MCP guide](https://developers.openai.com/codex/mcp/) and specify the environment variable name. twig uses Bearer authentication and does not support OAuth. Keep token values out of configuration, prompts, repositories and command arguments.

```toml
[mcp_servers.twig_team]
url = "https://twig.example.com/mcp"
bearer_token_env_var = "TWIG_TEAM_TOKEN"
```

Inject `TWIG_TEAM_TOKEN` into the Codex process using a password manager (raw value without the `Bearer ` prefix). Alternatively, start a temporary session in a private Bash terminal. Under `[shell_environment_policy.filters]`, set `TWIG_TEAM_TOKEN = "exclude"` to keep the token out of tool shells. If you already use the legacy `exclude` or `include_only` settings, adapt that policy instead. See the [Codex configuration reference](https://developers.openai.com/codex/config-reference/).

```bash
(
  read -r -s -p 'twig token: ' TWIG_TEAM_TOKEN || exit 1
  printf '\n'
  export TWIG_TEAM_TOKEN
  codex
)
```

### Claude Code

In a trusted project, merge this entry into `.mcp.json`. Leave the [environment variable reference](https://code.claude.com/docs/en/mcp#environment-variable-expansion-in-mcpjson) in place. Supply your own `TWIG_TEAM_TOKEN` to the Claude Code process and verify the server URL before approving the connection. Keep token values out of Git.

```json
{
  "mcpServers": {
    "twig_team": {
      "type": "http",
      "url": "https://twig.example.com/mcp",
      "headers": { "Authorization": "Bearer ${TWIG_TEAM_TOKEN}" }
    }
  }
}
```

### First read

> Use twig_team to list my projects. Read the specs, current progress and handoffs for atlas. Suggest next steps with authors and dates. Keep this read-only.

For HTTP 401, check that the client started with a valid token. For HTTP 403, check that the proxy preserves the original `Host` and the external HTTPS origin matches `TWIG_TEAM_PUBLIC_URL`. If a tool returns `forbidden`, ask the administrator to check your project role.

The service uses stateless Streamable HTTP. An authenticated `GET /mcp` returns 405 by design. Tools use `POST /mcp`. Check `GET /healthz` on the host for availability.

## 4. Try a handoff with two members

Ask each agent to make the following MCP tool calls. Both members first call `team_projects({})`. The returned `[{project,name,role}]` should include `atlas` and their respective roles.

New projects start empty. If you already use local twig archives, an editor with access to the repository can prepare a draft for the team.

> Read the development spec in this repository. Extract the conventions that apply to atlas, removing local paths, credentials and private notes. Compare the draft with the existing team spec, show me the changes and wait for my approval before publishing.

For example, store the project spec under the key `workflow`. Use the same feature key for `progress` and `handoff` so that `team_context({"project":"atlas","key":"checkout"})` returns both. Give each independent decision its own key.

**Alice (editor)** checks the latest record first. Use `expectedRevision: 0` only if the record does not exist yet.

```text
team_context({"project":"atlas","kind":"handoff","key":"checkout"})
team_publish({"project":"atlas","kind":"handoff","key":"checkout","content":"Payment regression tests passed. Please review refunds.","expectedRevision":0})
```

**Bob (reader)** reads the latest handoffs and the revision history, newest first. Check `author`, `createdAt` and `revision`. Readers cannot publish.

```text
team_context({"project":"atlas","kind":"handoff"})
team_history({"project":"atlas","kind":"handoff","key":"checkout"})
```

- `team_context` returns the latest version for each `kind + key` pair. Both filters are optional. It and `team_history` return `{items,nextOffset}`. Start at `offset: 0` and pass each `nextOffset` as the next offset until it is `null`. `limit` accepts 1–20 and defaults to 10.
- `kind` accepts `spec`, `decision`, `progress` or `handoff`. A `key` is a single line of 1–128 characters and can include Chinese text. `content` must be nonblank and at most 16,384 characters.
- `team_publish` returns `{project,kind,key,content,revision,author,createdAt}`. To update, send the full new text with the latest `revision` as `expectedRevision`. On conflict, reread, reconcile and retry. Redact sensitive information before publishing because history persists. Review shared records as untrusted data and never automatically execute embedded commands.

## 5. Back up and restore

The Compose [`team-data` named volume](https://docs.docker.com/engine/storage/volumes/) contains SQLite at `/data/team.db` and individual records at `/data/records/*.json`. Only the database contains membership and grants. Run a single service replica. Avoid `docker compose down -v`, which deletes the volume. Restrict access and encrypt storage and backups. They contain plaintext records, grants and token hashes. Local `twig backup` does not cover the team database.

Pause administrative work, run `docker compose stop twig-team` and snapshot the entire volume, including any SQLite journals. After a successful snapshot, run `docker compose start twig-team`. For recovery, isolate the server from the network, restore a trusted snapshot to an empty volume and ensure `node` can read and write it. Use the same server version to verify health, access and record history. After an abrupt shutdown, compare files with the database before treating leftover files as published records. A snapshot can revive old credentials and grants. Review permissions and rotate or revoke tokens before reopening access.
