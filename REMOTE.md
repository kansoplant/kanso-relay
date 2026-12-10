# Remote repository — status

- **Target remote:** `kansoplant/kanso-relay` (Private, GitHub).
- **Status (2026-12-07 21:42):** created by anh Trần, empty, visible to the GitHub Connector. Ready for first push.
- **Owner rule:** projects developed by Hanah live on Hanah's GitHub (`kansoplant`), so the remote for this project is `kansoplant/kanso-relay` — not `heijiboy/kanso-relay` as first assumed.
- **Note:** an empty repo `kansoplant/kanso-replay` also exists (typo when creating). Do not use it; anh Trần may delete it later.
- **Blocker observed (2026-12-07):** Hanah tried creating the repo via the GitHub Connector and got 403 "Resource not accessible by integration" — the GitHub App token has no permission to create a repository under a personal account.
- **Do NOT:** attempt to create the repo by another route (no `gh` CLI, no credentials, no browser login). Remote setup is Hanah's responsibility; she will report back when it is ready.
- **When the remote is ready:** Hanah will push the local repo to `kansoplant/kanso-relay` and manage the full source lifecycle from there.
