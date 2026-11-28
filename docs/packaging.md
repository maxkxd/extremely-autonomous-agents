# Packaging: the downloadable app

Windows, Mac and Linux, all at launch (owner, 2026-11-13; replaces "Windows
first" from 2026-10-30). The app is Electron (`apps/electron`) around the same agency that
runs in development.

## What the app is

- **Electron's own Node runs the agency** (`ELECTRON_RUN_AS_NODE`): one runtime
  shipped, not two. `apps/server` ships as its source, run with `tsx` exactly as
  in development (`--import tsx src/index.ts`), so every path it reads - shipped
  integrations, packs, plugin sources, the sandbox - works unchanged. An
  organisation the computer hosts, and the plugin sandbox, start the same way.
- **The agency serves the app.** With `EAA_UI_DIR` set (only in the packaged
  app), `apps/server/src/ui.ts` serves the built `apps/desktop` at the same
  address as `/api`. The root still takes a service's sign-in callback (it
  carries `state`).
- **Per-person data.** `%APPDATA%/Extremely Autonomous Agents/data`
  (`EAA_DATA_DIR`), logs beside it in `logs/agency.log`.
- **Fixed ports: 5175, 5176, 5185.** 5175 is the sign-in callback people
  register with Google, Zoho and the like, and where ChatGPT and OpenRouter
  come back, including when the agency itself is in the cloud on another port.
  It can't move. If they're taken (another copy, a development server), the
  app says so and doesn't start.
- **The window closes to the tray**: agents keep working. Quit is in the tray
  menu, as is "Start with Windows" (starts hidden). One copy at a time.
- **The agency goes with the app** however it ends: it watches the app's
  process (`EAA_APP_PID`, `hosting.ts`), so a crash can't leave it holding the
  ports.
- **Google and GitHub sign-in happen in the person's browser**: they refuse
  embedded windows. The app opens its own address in the browser, the sign-in
  happens there, and a single-use Clerk ticket (`/me/sign-in-ticket` on the
  backend) comes back to the app through the agency (`handoff.ts`, guarded by a
  code only the app knows, ten minutes, this computer only). The browser is
  signed back out. Email codes sign in inside the window as before.
- **Copilot works out of the box**: its GitHub OAuth client id is public and
  built in (`GITHUB_OAUTH_CLIENT_ID` still overrides it).
- **Copilot's runtime comes down on first connect** (`models/copilotRuntime.ts`):
  it's about 160 MB and only Copilot users need it, so the installer leaves its
  package out. Connecting Copilot (or a run that needs it) fetches the version
  the SDK asks for from npm, checks npm's sha512, and unpacks it into the data
  folder with Windows' own tar; its progress shows on Copilot's row.
- **What it doesn't ship**: Claude Code, the Copilot CLI's sign-in, Cloudflare's
  tunnel, or a browser: agents work in the person's own Chrome or Edge, and in
  agents' profiles opened in the computer's Edge or Chromium, through the
  EXTREMELY extension (docs/browser-extension.md). It does ship the extension's
  runtime files (`extension/`, which the agents' profiles load; `EAA_EXTENSION_DIR`).
  The app finds the rest, and offers to install Claude Code, as in development.

## Updates

`electron-updater` checks GitHub Releases at start and every six hours. When
one has downloaded, the person chooses when to restart; then both agencies
(their own, and an organisation's they host) go on standby, running agents
finish (up to half an hour), it installs, and each agency is set back to how it
was on the next start. Never installed on quit, never mid-run.

## Building

On Windows, with Node 24:

    cd apps/electron
    npm ci
    npm run dist          # stage + installer in apps/electron/dist

`scripts/stage.cjs` assembles `build/stage`: the server with its production
dependencies, the EXTREMELY extension's runtime files (`extension/`), the built app (`VITE_EAA_BACKEND_URL` and
`VITE_CLERK_PUBLISHABLE_KEY` from the environment or `apps/desktop/.env.local`) -
and no Node of its own, since Electron's runs it. `scripts/after-pack.cjs` copies the server's
`node_modules` in after packing - electron-builder won't copy a `node_modules`
through `extraResources`.

To try a build beside a running development server: `EAA_APP_PORT`,
`EAA_HOOKS_PORT` and `EAA_HOSTED_PORT` move it, and `--hidden
--user-data-dir=<folder>` keeps it out of sight and away from real data.

## Releasing

`.github/workflows/release.yml`, only ever run by hand (Actions > Release >
Run workflow, with a version). It runs in the protected `release` environment
(a person approves it), builds, and publishes a **draft** release; publishing
the draft is what makes it the update. In that environment:

- variables: `EAA_BACKEND_URL`, `CLERK_PUBLISHABLE_KEY`; for signing,
  `AZURE_SIGNING_ENDPOINT`, `AZURE_SIGNING_ACCOUNT`, `AZURE_CERTIFICATE_PROFILE`;
  our Google client, `EAA_GOOGLE_CLIENT_ID`
- secrets (signing): `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`;
  `EAA_GOOGLE_CLIENT_SECRET`

`stage.cjs` writes the Google client into the server as `shared-clients.json`
(never in git), so Gmail and Drive are just a sign-in.
Without it, Gmail asks for the person's own Google client, as before.

Without the Azure secrets the installer is built unsigned, with a warning.

## Microsoft Store

The same app, packaged as MSIX (electron-builder's `appx` target) instead of
the installer. The Store signs it, so it needs no certificate of ours, and
people get no "unknown publisher" warning.

- **Building**: the Release workflow with `target: store`. It leaves the
  `.appx` as the run's artifact, to upload to Partner Center (Product >
  Packages) by hand. Locally: `npm run stage`, then
  `npx electron-builder --win appx --publish never`. If makeappx won't start
  ("side-by-side configuration is incorrect"), point
  `ELECTRON_BUILDER_WINDOWS_KITS_PATH` at a Windows SDK `bin\<version>\x64`
  folder, or a copy of electron-builder's kit outside its cache folder.
- **Identity**: Partner Center > Product identity gives the package name and
  publisher. They go in the `release` environment as the variables
  `MS_STORE_IDENTITY_NAME` and `MS_STORE_PUBLISHER`, which override the
  same values in `package.json` (`build.appx`), which local builds use. The
  publisher display name must match Partner Center's exactly: "World Asset
  Register Pty Ltd".
- **Tiles**: `apps/electron/build/appx`, made from `build/icon.png`.
- **Updates**: the Store updates the package itself. `electron-updater` stays
  off (`process.windowsStore`), and there is no standby-and-drain before an
  update the way the installer has.
- **Start with Windows**: a package can't use the Run key. The package has a
  startup task (`build/appx-extensions.xml`), off until turned on, and the
  tray's "Start with Windows…" opens Settings > Apps > Startup, where the
  person turns it on. Windows starts it without `--hidden`, so the window
  shows at sign-in.
- **Data**: Windows keeps a package's `%APPDATA%` writes in the package's own
  folder (`%LOCALAPPDATA%\Packages\<package>\LocalCache\Roaming`), and removes
  it when the app is uninstalled. Not shared with an installer copy on the
  same computer.

## Open

- **Signing**: Windows is signed with Azure Artifact Signing (certificate
  profile `eaa-public`, WORLD ASSET REGISTER PTY LTD). The Mac apps are signed
  with the Developer ID certificate (`MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD`) and
  notarized with the App Store Connect API key (`APPLE_API_KEY`,
  `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`), all in the `release` environment.
  Linux needs none.
- **Size**: about 90 MB of the download is Electron (Chromium). Left out to
  keep the rest small (2026-11-16): Chromium's translations except English
  (`electronLanguages`), its WebGPU shader compiler on Windows
  (`after-pack.cjs`), and the server dependencies' type declarations,
  TypeScript sources, source maps and docs (`stage.cjs`). Much smaller than
  that means a shell on the system's own web view instead of Electron.
- **Mac**: one job builds Apple silicon and Intel (`dmg` to install, `zip` for
  the updater) and one `latest-mac.yml`. The server's native parts differ by
  processor: `EAA_EXTRA_ARCHS=x64` stages Intel's as
  `build/stage/node_modules-x64`, and `after-pack.cjs` uses them for the Intel
  app. Hardened runtime with `build/entitlements.mac.plist` (JIT, unsigned
  memory and other libraries, for the agency on Electron's Node).
- **Linux**: AppImage (updates itself) and `.deb`, x64.
- **Windows**: a web installer (`nsis-web`). `Extremely-Autonomous-Agents-Setup.exe`
  is about 1 MB, signed; when run it downloads the app's package,
  `extremely-autonomous-agents-<version>-x64.nsis.7z`, from the same GitHub release
  (so the release must be published before that installer works) and checks it
  against the hash built into it. The updater downloads only the package. The
  Release workflow names the package with `-c.extraMetadata.name`: from
  `@eaa/electron` it would start with `@`, which GitHub renames on upload. The app
  goes by `productName`, so its data folder doesn't change.
- The installer's name has no version in it (`Extremely-Autonomous-Agents-Setup.exe`), so
  `https://github.com/maxkxd/extremely-autonomous-agents/releases/latest/download/Extremely-Autonomous-Agents-Setup.exe`
  always gets the newest - that's the website's Download link. The same goes
  for `Extremely-Autonomous-Agents-arm64.dmg`, `Extremely-Autonomous-Agents-x64.dmg`,
  `Extremely-Autonomous-Agents.AppImage` and `Extremely-Autonomous-Agents.deb`.
