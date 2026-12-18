# Release & Update Runbook

How LocalHostedAI ships: push a `v*` tag → GitHub Actions builds + signs all three
platforms → assembles `latest.json` from the minisign signatures → publishes a
**private** GitHub Release → the Cloudflare Worker (`localhostedai-updater`) proxies
the manifest and streams installers to installed apps using each machine's
`APP_AUTH_SECRET`. No public repo, no manual downloads.

---

## 0. One-time prerequisites (status as of 2026-12-18)

| Item | Status |
|---|---|
| Cloudflare Worker deployed + authenticated | ✅ done — `GITHUB_TOKEN` and `APP_AUTH_SECRET` set via wrangler |
| This Mac's Keychain updater token | ✅ done — service `LocalHostedAI`, account `updater-auth-token` (set 2026-12-18; value verified against the Worker with curl) |
| Repo secrets for signing (`TAURI_SIGNING_PRIVATE_KEY*`) | ✅ set (v0.4.0 release proves it) |
| **GitHub billing / Actions spending limit** | ❌ **BLOCKER** — the `release` job of run 50118813040 dies in ~7s with zero steps executed ("payments have failed or spending limit"). Fix at <https://github.com/settings/billing>, then: `gh run rerun 50118813040 --failed` |
| Apple Developer account (signing/notarization) | ⏳ optional, Phase 4 — see §4 |

## 1. Cut a release

```bash
# 1. Bump versions in BOTH files so the updater compares correctly:
#    - src-tauri/tauri.conf.json  → "version"
#    - src-tauri/Cargo.toml       → package version
# 2. Commit everything, then tag (tag-only push = one CI run; cheapest option):
git add -A && git commit -m "vX.Y.Z: <summary>"
git tag vX.Y.Z
git push origin main --follow-tags   # or: git push origin vX.Y.Z  (tag only)
```

Watch it: `gh run watch` — expect ~10 min. If the release job fails on billing
again, fix billing and `gh run rerun <id> --failed` (builds are cached, so a
re-run of just the failed job costs almost nothing).

Verify the feed after success:

```bash
curl -s https://localhostedai-updater.david-mirandapr.workers.dev/latest.json \
  -H "Authorization: Bearer $(security find-generic-password -s LocalHostedAI -a updater-auth-token -w)" | jq '.version, (.platforms|keys)'
```

## 2. First install on a machine (manual, one time)

1. Download the right installer from the release page
   (Mac Apple Silicon: `LocalHostedAI_*_aarch64.dmg`) and drag to Applications.
   **Until code signing lands (§4), macOS may say “LocalHostedAI is damaged”** —
   it's just Gatekeeper quarantining an ad-hoc-signed app. Fix:
   ```bash
   xattr -dr com.apple.quarantine /Applications/LocalHostedAI.app
   ```
   (or right-click → Open as a one-off).
2. Give that machine its `APP_AUTH_SECRET` — either paste it into
   **Settings → About** in the app, or via CLI:
   ⚠️ Builds before **v0.5.2** had a keyring bug (no platform store compiled
   in): the Settings field silently wrote to an in-memory mock and every
   startup read nothing, so authenticated update checks 401'd. On v0.5.0 use
   the CLI route below + reinstall; on v0.5.2+ either route works.
   ```bash
   security add-generic-password -s LocalHostedAI -a updater-auth-token -w "<secret>" -U
   ```
3. Restart the app (the token is read at startup and attached to every updater
   request). The first Keychain read may pop an access prompt — click **Always Allow**.

## 3. Prove auto-update (do this once per machine)

1. Install version `X.Y.Z` manually (§2). Confirm **Settings → About** shows it.
2. Cut a trivial `X.Y.(Z+1)` release (§1) — e.g. bump the patch version with no
   other changes and note it in the commit message.
3. In the installed app: **Settings → About → Check for updates**. It should find,
   download (streamed through the Worker), verify the minisign signature, install,
   and offer to relaunch — no uninstall step.
4. Confirm the new version after relaunch.

## 4. Code signing + notarization (when an Apple Developer ID is available)

Add these repo secrets (<https://github.com/DavidMirandaPR/LocalHostedAI/settings/secrets/actions>):

| Secret | Value |
|---|---|
| `APPLE_CERTIFICATE` | base64 of a `.p12` exporting your *Developer ID Application* cert (`security export -k login.keychain-db -t identitiesToExport ...` or export from Keychain Access) |
| `APPLE_CERTIFICATE_PASSWORD` | the .p12 password |
| `APPLE_SIGNING_IDENTITY` | `Developer ID Application: Your Name (TEAMID)` |
| `APPLE_ID` | Apple account email |
| `APPLE_PASSWORD` | app-specific password (<https://appleid.apple.com>) |
| `APPLE_TEAM_ID` | 10-char team id |

The workflow already passes all six through to `tauri build`; with them present the
macOS bundles get signed and notarized automatically, with no YAML changes. Until
then builds stay unsigned/ad-hoc (Gatekeeper right-click→Open works).

Windows Authenticode is deliberately not wired yet (needs a paid cert or Azure
trusted signing); SmartScreen "More info → Run anyway" is documented instead.

## 5. Cloudflare Worker + GitHub integration (important)

- The repo is **public**; pushes to `main` trigger Cloudflare's Git integration.
  The root `wrangler.toml` makes that auto-deploy the *combined* Worker
  (updater script + built SPA). Before it existed, every push redeployed
  static-assets-only and **wiped all secrets** — if `/latest.json` ever returns
  HTML or 401s with a correct token, run `npx wrangler secret list` from
  `cloudflare/worker` and re-put any missing secrets.
- `GITHUB_TOKEN` is now **optional**: the public repo's releases are readable
  anonymously (60 req/h per IP). Set it only if you ever hit rate limits:
  fine-grained PAT, this repo, Contents read-only →
  `npx wrangler secret put GITHUB_TOKEN`.
- Re-deploy after Worker changes: `cd cloudflare/worker && npx wrangler deploy`
  (or just push to main and let the integration do it).

## 6. Cost notes (Actions quota)

- Tag pushes run the full matrix once; `main` pushes are cancelled per-ref when
  superseded and skip docs-only changes (`paths-ignore`).
- Re-running a failed **release** job reuses build artifacts — near-zero minutes.
- Worker deploys are manual (`workflow_dispatch` → deploy-worker) or local:
  `cd cloudflare/worker && npx wrangler deploy`.

---

*Keep this file in sync with the pipeline; it is intentionally excluded from CI
triggers via the docs paths-ignore rule.*