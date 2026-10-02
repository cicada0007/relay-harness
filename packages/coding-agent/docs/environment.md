# Environment variables for your product: `relay env`

Your product needs its own variables while Relay works on it: `DATABASE_URL`, `STRIPE_SECRET_KEY`, an API token for a staging server. Save them once, and every chat and unattended queue run gets them.

```bash
relay env set DATABASE_URL                     # asks for the value; typing is hidden
relay env set STRIPE_SECRET_KEY --repo octo/app # only for that repository
printf %s "$VALUE" | relay env set API_TOKEN    # from a script: the value comes on stdin
relay env list                                  # names, scopes and when each was set
relay env rm DATABASE_URL
relay env rm STRIPE_SECRET_KEY --repo octo/app
```

The value is never a command-line argument, so it stays out of your shell's history and out of process listings. `relay env set NAME=value` is refused for that reason.

You can also add, replace and remove them on the Connections page at [relayevals.com/control](https://relayevals.com/control), when this machine syncs with control on ([Remote sync](remote.md#connections-keys-mcp-servers-and-environment-variables)). Both write the same store.

## Who gets them

- **Scopes.** A variable is for all repositories, or for one GitHub repository (`--repo owner/name`). A chat's repository is the GitHub `owner/name` of its folder's `origin`; a folder with none gets the all-repositories variables only.
- **Which value wins.** The repository's value, then the all-repositories value, then what Relay's own process inherited from your shell.
- **What gets them:**
  - the Python kernel each chat runs, and everything it starts: shell commands, and the MCP servers it starts;
  - `!command` in the terminal;
  - an MCP server's `bearerTokenEnvVar`, which can name a variable saved here;
  - a stdio MCP server gets a variable only when its `--env CHILD=SOURCE` names it, as it gets your shell's: a server never receives every secret by default;
  - the checks of an unattended queue run for that repository (`relay queue run`).
- **Without a restart.** The kernel reads the store again before each cell and each shell command, so a variable saved a moment ago is there for a running chat's next command, and a removed one is gone from it. A queue run reads them when it starts.

## Who never gets them

- **A sandbox.** When a repository has variables, its queue checks run on this machine instead of in a Relay sandbox, and the run's log says why with the names only: values are never sent to a sandbox.
- **Relay's own sign-ins.** The keys Relay uses to call model providers live in its sign-in store (`/login`, or the Connections page's AI providers), not here. A variable here named `OPENAI_API_KEY` reaches your product's code, not Relay.
- **relayevals.com.** The dashboard shows each variable's name, scope and when it was set, never its value. A value typed there is encrypted in your browser so that only this machine can read it.

## Names it refuses

Names are letters, digits and underscores, not starting with a digit, at most 64 characters. Relay refuses names this machine's shell and Relay itself depend on, and says why: `PATH`, `HOME`, `SHELL`, `USER`, `LOGNAME`, `PWD`, `OLDPWD`, `TMPDIR`, `SHLVL`, `IFS`, and `RELAY_…` or `PI_…` settings. The one `RELAY_` name it keeps is `RELAY_MCP_<SERVER>_TOKEN`, where a bearer token added on relayevals.com for an MCP server is kept.

A value is at most 32 KB and cannot hold a NUL character. The store holds at most 200 variables.

## Where it is

`environment.json` in the agent folder (`~/.relay/agent`, or `RELAY_CODING_AGENT_DIR`), readable by you alone (mode 0600), replaced in one step on every change so a reader never sees half of it:

```json
{
  "global": { "STRIPE_SECRET_KEY": "…" },
  "repos": { "octo/app": { "DATABASE_URL": "…" } },
  "updatedAt": { "global": { "STRIPE_SECRET_KEY": "2026-10-03T12:00:00.000Z" }, "repos": { "octo/app": { "DATABASE_URL": "…" } } }
}
```

Anyone who can read your files as you can read it, as they can read your shell's profile. It is not encrypted on disk.
