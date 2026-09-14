# Blocked

Items only you can provide. Work continues on everything else. Remove an item once it is resolved.

## Open

### B-01 Host for the template builder

- **Needed by:** Step 4c (E2B tests).
- **What's missing:** the builder has to run for up to an hour per build, beside relayevals.com. The web app runs on Cloudflare Workers, which can't hold that. I can't tell from this machine whether Cloudflare Containers is enabled on the relayevals.com account, and no other hosting account is available.
- **Unblocked when:** you confirm Cloudflare Containers can be used on that account, or name another host and make its CLI login available on this machine.

### B-02 Customer inputs for the release comparison

- **Needed by:** the Step 4 release gate (the comparison against the Friday overnight run).
- **What's missing:**
  - the exact overnight prompt;
  - the Friday run's files (session files or supervisor state) and pull requests;
  - the browser flows they test by hand today.
- **Unblocked when:** these are placed in a folder on this machine and its path is added here.

### B-03 A model connected for real runs, if none is

- **Needed by:** the Step 2 acceptance run (four real tasks, three PRs).
- **What's missing:** the OpenAI key configured on this machine is being replaced and is not used for real runs. Whether another connected model passes preflight is checked when the acceptance run starts. If none does, this item stays open.
- **Unblocked when:** a working model is connected with `/login`.
