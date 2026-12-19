# Releasing Minnow

How updates flow through Minnow — **releasing** a new version (for maintainers) and
**receiving** one (for users). Auto-update is built on
[`electron-updater`](https://www.electron.build/auto-update) against **GitHub Releases**
([`henrigrimm/minnow`](https://github.com/henrigrimm/minnow)). Implementation: [`electron/updater.ts`](../../electron/updater.ts) +
[`electron/updater-core.ts`](../../electron/updater-core.ts); UI in
[`src/ui/settings-updates.ts`](../../src/ui/settings-updates.ts) and
[`src/os/update-menubar.ts`](../../src/os/update-menubar.ts). Tracked in
[MIN-384](https://linear.app/minnowai/issue/MIN-384).

> **Platform support today:** Windows (NSIS), Linux (AppImage), and **signed** macOS (Developer ID + notarization). Unsigned macOS installs show a disabled updater with a signing note. On Windows/macOS hosts, build Linux with `npm run package:linux:docker` (Docker). Dev and browser sessions can't self-update and show a hint instead of controls.

---

## Part 1 — Releasing a new version (maintainers)

### Stable release at a glance

The usual path for a Stable release, in order:

1. **CI is green on `main`.** Don't release a commit with failing checks.
2. **Write the release notes** in `documentation/releases/v<version>.md` and merge them to
   `main` *before* running the workflow, so the draft picks them up instead of
   GitHub's generated notes. Write them for users (see [`v0.2.4.md`](../releases/v0.2.4.md)).
3. **Run the version release workflow** on `main` with the version, **Publish immediately**
   unchecked, so it creates a draft ([details below](#build-a-version-release-on-github)).
4. **Review the draft** on GitHub: check the notes and the attached installers and feeds.
5. **Publish it** with **Set as the latest release** checked and **pre-release** unchecked.
   Installed apps on the Stable channel only see it once it is published.
6. **Announce it on Discord** in #releases ([below](#announce-on-discord)).

### Build a version release on GitHub

Open **Actions → version release → Run workflow**:

1. Select the branch to release (normally `main`).
2. Enter a stable version such as `0.1.7` or `v0.1.7`, newer than every existing stable tag.
3. Leave **Publish immediately** unchecked to create a draft for review, or check it to
   publish as the **Latest** Stable release after all builds and verification pass.
4. Run the workflow. Its summary links to the completed release.

The [workflow](../../.github/workflows/version-release.yml) builds Windows NSIS, Linux
AppImage, and signed Apple Silicon macOS DMG/ZIP packages using the same commands and
macOS secrets as the beta workflow below. Every job checks out the same commit.
The entered version is applied to `package.json` and the lockfile in the build workspace;
the workflow does not commit a version bump back to the source branch. To keep source
builds aligned, also bump and commit the version with `npm version 0.1.7 --no-git-tag-version`.

Before creating a release, it requires all three update feeds and their installers, and
checks the version, sizes, and SHA-512 hashes. Assets upload to a draft first. An upload
failure leaves that draft unpublished. Existing releases (including drafts) and stable
tags cannot be overwritten; delete an incomplete draft before starting a fresh run for
the same version. Use **Re-run failed jobs** to retry a failed package job before a draft
has been created. For a completed draft, review the notes and publish it as **Latest**
on GitHub when ready.

Release notes come from `documentation/releases/v<version>.md` when present; otherwise
GitHub generates notes. Drafts remain invisible to the in-app updater.

You can also start it with the [GitHub CLI](https://cli.github.com/manual/gh_workflow_run):

```bash
# Build a draft for review
gh workflow run version-release.yml --ref main -f version=0.1.7 -f publish=false

# Build and publish directly to Stable
gh workflow run version-release.yml --ref main -f version=0.1.7 -f publish=true
```

The workflow must be present on the default branch before GitHub enables manual runs.

### Package and release locally

Local packaging **never uploads anything** (`electron-builder` runs with `--publish never`).
You can also create a versioned GitHub release by hand. The `build.publish` config in
[`package.json`](../../package.json) exists only so packaging emits the `latest.yml` feed
file. Four steps:

### 1. Bump the version

Edit `version` in [`package.json`](../../package.json):

```jsonc
{
  "version": "1.0.1"   // was 1.0.0
}
```

**This is mandatory for every release.** An installed app decides whether to update by
comparing its own version against the one in `latest.yml`. If you don't bump, nobody
upgrades. Use [semver](https://semver.org/): patch for fixes, minor for features.

### 2. Package

```bash
npm run package
```

This runs `build → electron:build → headless:build → electron-builder` and writes to `release/pkg/`:

| File | Role |
|------|------|
| `Minnow-Setup-<version>.exe` | The NSIS installer users download (Windows). |
| `latest.yml` | **Windows update feed.** Version + SHA512 hashes; `electron-updater` fetches this to detect a new build. |
| `Minnow-Setup-<version>.exe.blockmap` | Enables smaller delta downloads between versions. |
| `Minnow-<version>-x86_64.AppImage` | Linux portable install (`npm run package:linux` or `package:linux:docker` on Windows/macOS). |
| `latest-linux.yml` | **Linux update feed** — attach alongside the AppImage. |

### 3. Create the GitHub release

On <https://github.com/henrigrimm/minnow/releases> → **Draft a new release**:

- **Tag:** `v<version>` (e.g. `v1.0.1`), created against the commit you packaged from.
- **Attach platform artifacts** from `release/pkg/` (Windows) and `release/pkg-linux/` when you
  built Linux via Docker. At minimum per platform: installer/binary + matching feed (`latest.yml`
  on Windows, `latest-linux.yml` on Linux) + `.blockmap` where electron-builder emits one.
  Without the feed file, installed apps never see the release.
- **The feed and the installer must be from the same build.** `electron-updater` hashes the
  downloaded `.exe` / AppImage / zip against `sha512` + `size` in the YAML. Replacing an
  installer on an existing tag without replacing that platform’s `latest*.yml` looks like
  “it downloaded but will not install.” After attaching assets, run
  `node scripts/verify-github-update-feed.mjs`.
- **Publish the release** (do not leave it as a **draft**). Draft releases are invisible to
  `electron-updater`; Settings will show **Could not check for updates** until the release is
  published.
- **Release notes / body:** this text is what users see under **"What's new"** in Settings
  and in the menubar popover. Write it for users, not as a changelog dump.

### 4. Pick the channel

The **pre-release** checkbox on the GitHub release is the channel switch:

| GitHub setting | Who receives it |
|----------------|-----------------|
| **Latest release** (pre-release unchecked) | Everyone on the **Stable** channel. |
| **Pre-release** (checkbox checked) | Only users who selected the **Beta** channel. |

Beta rides GitHub pre-releases via `autoUpdater.allowPrerelease` — there's no separate
beta feed to maintain.

### Automated beta releases on push

[`beta release`](../../.github/workflows/beta-release.yml) runs once per push to `main`
(including merges). There is no nightly schedule. Each run packages the pushed commit
for Windows, Linux, and Apple Silicon macOS. Runs queue rather than replacing a pending
build when pushes arrive close together (GitHub allows up to 100 pending runs).

The release uses the package version when it is ahead of the highest stable tag;
otherwise it advances to the next patch. It appends a unique
`-beta.YYYYMMDD.RUN_ID.ATTEMPT` suffix and publishes a GitHub **pre-release** only
after every installer and update feed has been verified and uploaded. Beta users
receive it through the existing updater; the Latest Stable release does not change.

For a manual build, run `gh workflow run beta-release.yml --ref main`. To retry a
failed run against the same commit, use **Re-run all jobs** to get a fresh attempt tag.

Before enabling its macOS job, add these repository Actions secrets:

| Secret | Value |
|--------|-------|
| `MACOS_CERTIFICATE_P12_BASE64` | Base64-encoded Developer ID Application `.p12` certificate. |
| `MACOS_CERTIFICATE_PASSWORD` | Password for that `.p12`. |
| `APPLE_ID` | Apple ID used for notarization. |
| `APPLE_APP_SPECIFIC_PASSWORD` | Apple app-specific password. |
| `APPLE_TEAM_ID` | Apple Developer team ID. |

The macOS job intentionally fails when these are absent: unsigned macOS builds disable the
in-app updater and are not suitable for the beta release channel.

### Announce on Discord

After the GitHub release is published, post an announcement in **#releases** on the
[Minnow Discord](https://discord.gg/U4FPzv9K4X). Keep a copy in
`documentation/releases/v<version>-discord.md`; [`v0.2.4-discord.md`](../releases/v0.2.4-discord.md)
is the current model. The format, used since 0.2.3:

- A bold title line: `**🐟 Minnow X.Y.Z**`.
- A short, casual intro of one or two sentences ("This one brings…") naming the headline changes.
- `**Update Overview:**`, then one bold section per theme with an emoji, such as
  `**🧭 Workspace Lead**`, each followed by a one or two sentence paragraph. Group the
  smaller fixes into sections like **Clearer chats**, **Safer data and security** and **Polish**.
- The line `Existing installs update automatically on the Stable channel.`
- The release tag URL on its own line:
  `https://github.com/HenriGrimm/Minnow/releases/tag/vX.Y.Z`.

Draw it from the release notes but keep it shorter and friendlier, and stay under Discord's
2,000 character limit. #releases is an announcement channel, so use **Publish** on the
message if you also want it to reach servers that follow the channel.

### Release checklist

```
[ ] Bumped version in package.json (and committed)
[ ] npm run package:win (and package:linux or package:linux:docker) succeeded
[ ] release/pkg/ has .exe + latest.yml + .blockmap; Linux AppImage + latest-linux.yml if shipping Linux
[ ] GitHub release tagged v<version>
[ ] All platform feed files and installers attached
[ ] Release notes written for users
[ ] Pre-release flag set correctly (unchecked = Stable, checked = Beta)
[ ] Stable release announced in #releases on Discord, copy saved as v<version>-discord.md
```

### Signing caveat (Windows)

Builds are **unsigned**, so the *first manual install* of the `.exe` may trigger a
SmartScreen warning ("More info → Run anyway"). Auto-updates after that first install are
silent — the user doesn't re-clear SmartScreen on every update.

---

## Part 2 — Receiving updates (users)

Automatic and calm by design. On a packaged Windows install:

### The automatic flow

1. **Check.** 15 seconds after launch, then every 4 hours, the app fetches `latest.yml`
   and compares versions. Launch is never blocked on this.
2. **Download.** A newer version downloads in the background automatically — no prompt, no
   interruption.
3. **Install on your terms.** Click **Restart to update** when you're ready. If you never
   do, the update installs automatically the next time you quit Minnow normally.

### Where you see it

**Menubar pill** (left of the settings gear) — silent unless there's something to act on:

| State | Pill |
|-------|------|
| Up to date | Hidden — zero noise. |
| Downloading | `↓ 67%` |
| Ready | Accent **`Restart · 1.0.1`** — click for a popover with release notes, **Restart now** / **Later**, and a link to Settings. |

**Settings → General → App updates** — the full picture and all manual controls:

- **Status strip:** up to date / checking / downloading % / ready / couldn't check.
- **Installed version**, **Last checked**, **Next automatic check**.
- **Update channel:** Stable / Beta toggle.
- **Check for updates** button (manual check).
- **Restart to update** button (appears when a build is ready).
- **What's new** expander with the release notes.

### Switching channels

Toggle **Stable ↔ Beta** in Settings → General → App updates. No reinstall — the choice
persists to `~/.minnow/updater.json` and triggers an immediate re-check. Beta simply opts
you into GitHub pre-releases, which may be less stable; switch back anytime.

### What happens on failure

Deliberately quiet:

- **Background check fails** (offline, GitHub unreachable) → silent, logged, retried next
  cycle. No toasts.
- **You click "Check for updates" and it fails** → an inline error in the status strip
  (the only place failures surface, since you asked).
- **A download is interrupted** → retried on the next cycle; a build that already finished
  downloading stays "ready" and is never lost to a later failed check.

---

## Testing the full loop

The complete "old install upgrades itself" path can only be exercised once **two** versions
exist on GitHub Releases. The practical first validation:

1. Release `1.0.1`, install it.
2. Release `1.0.2`.
3. Launch the `1.0.1` install and confirm it detects `1.0.2`, downloads, shows the menubar
   pill, and installs on restart.

Unit coverage for the state machine and UI lives in
[`test/electron/updater-core.test.mts`](../../test/electron/updater-core.test.mts),
[`test/settings/settings-updates.test.mts`](../../test/settings/settings-updates.test.mts),
and [`test/os/update-menubar.test.mts`](../../test/os/update-menubar.test.mts).

---

## Reference

| Concern | Where |
|---------|-------|
| Updater controller (schedule, download, install) | [`electron/updater.ts`](../../electron/updater.ts) |
| State machine (pure, testable) | [`electron/updater-core.ts`](../../electron/updater-core.ts) |
| IPC channels (`minnow:updater:*`) | [`electron/ipc-channels.ts`](../../electron/ipc-channels.ts) |
| Renderer bridge + display helpers | [`src/electron/updater-client.ts`](../../src/electron/updater-client.ts) |
| Settings UI | [`src/ui/settings-updates.ts`](../../src/ui/settings-updates.ts) |
| Menubar pill + popover | [`src/os/update-menubar.ts`](../../src/os/update-menubar.ts) |
| Persisted channel choice | `~/.minnow/updater.json` |
| Publish config (`--publish never` locally) | [`package.json`](../../package.json) `build.publish` + [`scripts/electron-builder-run.mjs`](../../scripts/electron-builder-run.mjs) |
| Packaging targets, extra resources, asar unpack | [`package.json`](../../package.json) `build` + [`context.md`](../context.md#electron-and-packaging) |
| macOS signing & notarization | [`macos-signing.md`](macos-signing.md) |
