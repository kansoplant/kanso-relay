# Remote repository — status

- **Target remote:** `kansoplant/kanso-relay` (GitHub).
- **Status (2026-12-13):** active. The repository carries the full
  source history on `main`, CI, and the branch/pull-request flow used
  by both teams: Codex pushes real branch commits via the Kanso Orca
  Agent GitHub App, Hanah reviews independently and merges via the
  GitHub Connector after review and Owner approval where required.
  Recent examples: PR #2 (orca-wake pool launcher) and PR #3
  (relay channel routing) merged to `main`; PR #4 (roadmap) is the
  current open review branch.
- **Owner rule:** projects developed by Hanah live on Hanah's GitHub
  (`kansoplant`), so the remote for this project is
  `kansoplant/kanso-relay` — not `heijiboy/kanso-relay` as first
  assumed.
- **Note:** an empty repo `kansoplant/kanso-replay` also exists (typo
  when creating). Do not use it; anh Trần may delete it later.
- **History:** the repository was created empty on 2026-12-07 and the
  first push was initially blocked on GitHub App write access; that
  blocker is long resolved and no longer describes the remote.
- **Do NOT:** use `gh` CLI, embedded credentials, or browser login
  for repository writes. Use the approved GitHub App / Connector
  paths only.
