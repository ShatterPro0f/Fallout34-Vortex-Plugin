# Fallout 34 — Vortex Extension Design

Status note 2026-12-18: v0.5.0 built — registry browsing in the
Fallout 34 Support extension (consent disclosure, refused state,
cached index/detail fetch with ETag, cards/detail, hash-verified
Add into the existing import flow, revoke on tab and in settings;
harness 297/297), awaiting live test before any GitHub push.
Upload-from-Workshop sign-in (REGISTRY-PLAN.md 8.6 / Phase F) is
not built; browsing/installing need no account. See
REGISTRY-PLAN.md sections 8.1-8.5 for the rulings implemented.

Status: design + v0.3.0 implementation (scope jump from live-test feedback items 1–12; version bumped past 0.2.3).  harness 35 checks. **First live test** (design decision, applied changes in Vortex):
setup validation and the NG warning worked (dedicated exe reported 1.11.240.0 — see §4/§11 Q7);
two dialogs found and fixed in v0.2.1 (convert inbox inside staging; source mod type with unset
path), plus auto-suggest and work-folder UX fixes. **v0.2.2, the feedback,
untested until reload):** (1) Add Mods opened nexusmods.com/fallout34 — Vortex's
`nexusGameId()` falls back to the game id when `details.nexusPageId` is absent
(nexus_integration/util/convertGameId.ts), and the Nexus mod source opens
`<nexus>/<nexusGameId(game)>`. Fix per design decision: `nexusPageId: 'fallout4'` (default button →
Fallout 4 Nexus; nxm routing unaffected, exact id match wins in convertGameIdReverse),
flanked by FO3/NV `mod-icons` actions (positions 90/91; the default button lives in the
Mods page header, not mod-icons, so literal same-row flanking is impossible) plus FO3/NV
`registerModSource` entries in the Get more mods dropdown beside Nexus Mods.
(2) Setup validation restructured to Health Check: four `registerHealthCheck` entries
(folders / version / required mods / known-bad; gameId-scoped, fix actions open the
Fallout 34 page or FO4 Nexus), guarded with per-category deduped notifications as fallback
for Vortex builds without the API. No more single giant warning on activation.
(3) Settings moved out of global app Settings onto a per-game main page
(`registerMainPage`, group 'per-game', visible only while fallout34 active; scoped
`registerSettings` visible-callback fallback). Same reducer/persistence — saved paths
carry over. "Fallout 34 Settings" toolbar action opens the page.
Implemented in v0.2.0: settings page + registerReducer persistence, silent installer invocation
(child process, progress, log tail, installer.ini backup-patch-restore), plugins.txt writer
(seeded order, TES4 header parse, master topo-sort, backup), import bridge (reassign +
archive-copy fallback, download-finished offer), NG version check, archive installer,
convert-inbox mod type. Still open: output adoption (§6), load-order page (§8), Mod Converter
CLI (§11), game art. Pure functions covered by tests/run-tests.js (vortex-api stubbed).
Installer facts verified against Fallout 34 installer v0.9.213 (`installer.ini`, `known_mods.json`,
`devkit/PLUGIN_SPEC.md`, `devkit/f34plugin.bat` from the tested copy). Vortex API facts from
Nexus-Mods/vortex-api README, Vortex wiki (game extension guide, events reference, troubleshooting),
and EVENTS.md. Items marked **[assumed]** need confirmation on a test PC or from the Cobalt team.

## 1. Goal and rulings

Register Fallout 34 as its own game in Vortex so the whole flow — locate games, add mods from any
of the three games, convert, deploy, launch — happens inside Vortex.

Settled rulings (design decision:

- **Dedicated Fallout 4 copy** (Next-Gen 1.10.984 + all DLC) is the Fallout 34 game folder.
  the main OG 1.10.163 install is never touched by this extension.
- **Converted mods deploy to the FO4 (dedicated copy) folder**, as managed Vortex mods.
- **Nexus one-click downloads may land in the FO3/FNV/FO4 profiles** (nxm links encode one game
  domain; no aliasing exists in the Vortex API). An in-extension **import bridge** offers one-click
  import into the Fallout 34 profile.
- The extension **never bundles Cobalt's installer** (Discord-only distribution, 250 MB). The user
  downloads it and points the extension at the folder.

## 2. Architecture overview

One Vortex game extension (plain JS for the skeleton; TypeScript + bundling is the norm for
release). It registers:

| Piece | Vortex API |
|---|---|
| Game `fallout34` | `context.registerGame({...})` |
| Mod types (source mods) | `context.registerModType(...)` |
| Archive installer (FO3/NV/FO4 mod layout normalisation) | `context.registerInstaller(...)` |
| Toolbar actions (Import, Convert, Check setup) | `context.registerAction('mod-icons', ...)` |
| Fallout 34 page (paths/settings) | `context.registerMainPage(..., {group:'per-game', visible})`; scoped `registerSettings` fallback |
| Own persistent state (paths, conversion records, load-order rules) | `context.registerReducer(...)` under `settings.fallout34` / `persistent.fallout34` |
| Event hooks | `context.once(...)` + `api.events.on` / `api.onAsync` |

Extension folder layout (packaging format): `info.json` + `index.js` + `gameart.jpg`, copied to
`%AppData%\Vortex\plugins\fallout34-support\`. Vortex 2.x note: API typings now ship as npm
`@nexusmods/vortex-api`; runtime `require('vortex-api')` remains the extension entry convention
**[assumed — verify against the installed Vortex version]**.

## 2A. Mod list model + automatic conversion (the design rulings

- **FO4 mods**: installed directly, hardlink deployment to dedicated FO4 Data as normal.
- **FO3/FNV mods**: downloaded separately, converted BEFORE being installed to the game.
  The mod list shows **only the original mod** (Nexus page/info/version access as usual);
  original files are cached outside staging (`<holding>/source-cache/<modId>`); converted
  output replaces the mod's staging content and is what hardlinks into FO4. Originals
  never deploy to FO4 — unconverted mods get mod type `f34-pending` (holding folder).
  This supersedes the earlier `f34-fo3-source`/`f34-fnv-source` deploy-to-source-Data
  types for user mods. Required FO3/NV source mods for base conversion are consumed by
  the installer from the FO3/FNV game folders themselves (build_profiles: source plugins
  = active plugins in source Data, INSTALLER-NOTES), so they belong in those games'
  profiles/Data, not deployed by this extension.
- **Automatic conversion pipeline**: conversion is automatic like deployment/load-order
  sorting. `will-deploy` is awaited by Vortex (`emitAndAwait`), so the pipeline promise
  blocks deployment; failure rejects and halts that deploy with a log dialog. Detects
  base conversion need (no Fallout34.esm in base mod / installer version changed) and
  enabled FO3/NV mods with no/stale conversion record (source hash or installer version).
  Base conversion runs `--out <staging>/Fallout 34` (managed mod from birth, plugins.txt
  untouched); per-mod `f34conv.exe convert_mod.py --f34 <base mod dir>`. Toggle default
  ON + manual Convert now. Records in `persistent.fallout34.conversionRecords`.
- **Precondition gate (v0.3.1, fresh-profile testing)**: managing the game triggers
  deployment, which originally ran base conversion before any required dependency was
  installed — installer exit 1 plus four stacked dialogs incl. "Unhandled error in event
  will-deploy" and a raw stack trace. Conversion (base + per-mod) now checks first: all
  four folders set with key files present, and every installer.ini [Dependencies] file
  present in the dedicated FO4 copy (F4SE loader + Data\Scripts\F4SE.pex, Address
  Library bin derived from exe version, Buffout/Addictol, XDI, High FPS Physics Fix,
  LevelUpMenuEx/PRKF, MCM). Unmet = waiting state, not failure: automatic runs skip
  with one deduped concise notification, Health Check conversions entry reads
  "conversion waiting on required mods", deployment proceeds (dependency mods must be
  able to deploy into the dedicated copy), dependency-rule prompts are the fix path.
  Manual Convert now with unmet preconditions: one dialog listing what's missing,
  installer not invoked. First-manage order: ensure base mod + dependency rules →
  health/setup presentation → conversion waits. The pipeline never throws and presents
  exactly one surface per outcome (installer runner returns a result object, never
  dialogs); genuine failure after preconditions met still halts deployment (the
  ruling) via a controlled `util.ProcessCanceled` from the will-deploy handler — no
  unhandled rejection, no stack dialog. Installer WARNING/FAILED dependency lines
  slipping past the gate (e.g. MCM version) are parsed and presented as waiting.
- **Dependencies are Vortex-native**: 'requires' rules attached to the Fallout 34 base
  mod via `actions.addModRule`, reference shape
  `{description, repo:{repository:'nexus', gameId:'fallout4', modId}}` (v0.3.2: flat
  `{gameId,modId}` was unrecognised; v1 rules migrated via removeModRule). Health Check
  additionally reports missing required mods because Vortex 2.10's native
  missing-requirements check uses Nexus file-level requirements keyed by mod_uid,
  which a locally created base mod lacks (testing: Health Check passed with
  none installed). Health checks: folders / version / known-bad / dependencies /
  conversions. Check setup routes to Health Check, never a wall-of-text dialog.
- **Base mod enable + hiding (v0.3.2)**: `create-mod` does not enable in a profile;
  ensureBaseMod dispatches `actions.setModEnabled(activeProfileId, 'Fallout 34', true)`
  (raw SET_MOD_ENABLED fallback) on creation/activation, warns once, placeholder README
  in empty staging. Hiding: no documented API; `hide`/`hidden` attributes + dedicated
  `f34-base` mod type (deploymentEssential, deploys to dedicated Data). If attributes
  are ignored it remains visible grouped by type — trade-off reported, testing settles.
- **Selector icon (v0.3.2)**: game-level `environment.SteamAppId` removed (selector
  resolved FO4 Vault Boy icon via Steam identity); SteamAppId on F4SE tool only.
  `icon:'icon.png'` (bottle-cap, from assets-src), `logo:'gameart.png'` (640x360).
- **Page scroll (v0.3.2)**: container height 100% + overflow-y auto, compacted,
  optional components in <details>, work-folder hint two lines.
- **Download routing**: nxm domains route to real FO3/NV/FO4 profiles; while Fallout 34
  is active, finished downloads are auto-moved in (toggle default ON). Never when
  another game is active.
- **Labels**: exactly "Fallout 3" / "Fallout New Vegas" / "Fallout 4" everywhere. The
  default Nexus entry (id 'nexus', name 'Nexus Mods', registered by nexus_integration)
  has no rename/suppress API; while Fallout 34 is active the extension relabels/repoints
  it to Fallout 4 and reorders the source list (guarded, restored on switch away).
- **Game art**: `details.steamAppId`/`nexusPageId` removed — either makes Vortex resolve
  FO4 Nexus/Steam tile art over local `logo: 'gameart.jpg'`
  (gamemode_management/util/gameArtURL.ts prefers gameTileImageURL; docs/game-art-assets.md).
  `environment.SteamAppId` kept for launch. Tool logos f4se.png/installer.png unchanged.
- **plugins.txt/loadorder.txt separation (v0.3.12, §23)**: native
  Vortex profile sync — the extension registers the shared Fallout 4
  files for `fallout34`, Vortex stores/swaps per-profile copies, and
  the extension recomputes contents. Optional LOCALAPPDATA-redirect
  launch remains (default OFF, to verify). Installer runs use
  `--appdata` scratch so they never touch the shared files;
  `installer.ini` is never edited (--work/--out/F34_PACKAGING cover
  everything). The pre-v0.3.12 capture/restore swap is removed.
- **Version check widened**: 1.10.163 / 1.10.984 / 1.11.x supported (INSTALLER-NOTES Q7);
  Address Library bin derived from exe version.
- **Page redesign**: native Vortex settings style — sections, toggles, compact fields.
- **Converted info**: right-click mod action (conversion record, open folders, reconvert);
  source-cache open-folder actions (dropdown group undocumented — adjacent toolbar
  action guaranteed, dropdown registration attempted).
- Vortex issue #5931: could not be read from here (browser fetch failed; GitHub
  issue_read not in reviewed read-only set; search returned nothing). Relevance
  unconfirmed — separation implemented without it.


## 3. Game registration and discovery

```js
context.registerGame({
  id: 'fallout34',
  name: 'Fallout 34',
  mergeMods: true,
  queryPath: findDedicatedFo4,          // custom — see below
  queryModPath: () => 'Data',
  logo: 'gameart.jpg',
  executable: () => 'f4se_loader.exe',  // launch through F4SE
  requiredFiles: ['Fallout4.exe', 'Data\\Fallout4.esm'],
  supportedTools: [ /* §9 */ ],
  setup: prepareForModding,             // validation, §4
  environment: { SteamAppId: '377160' },
  details: {
    steamAppId: 377160,
    nexusPageId: 'fallout4', // v0.2.2: else Get more mods -> /fallout34 (404);
    // FO3/NV flank via toolbar actions + mod sources. Downloads route
    // to fallout3/newvegas/fallout4 and arrive via the import bridge (§7).
    hashFiles: ['Fallout4.exe'],
  },
});
```

**Discovery is deliberately NOT Steam auto-discovery.** `queryArgs.steam` would find the OG
install — the one folder this extension must never manage. Instead `queryPath` returns the
dedicated-copy path stored in extension settings if it still validates, else `undefined`, and the
user locates the dedicated copy manually (Vortex's "Manually Set Location", or the extension
settings page). First-run flow (§10) walks them through making the dedicated NG copy first.

FO3 and FNV folders are **not** Vortex game paths for this extension; they are extension settings
(`fo3Path`, `fnvPath`), auto-suggested from Vortex's own discovery state
(`state.settings.gameMode.discovered[gameId].path`; Vortex game ids are `fallout3` and
**`falloutnv`** — `newvegas` is only the Nexus domain; v0.2.0 used the domain and suggestion
failed, and the settings page also never rendered suggestions), with common Steam/GOG library
locations as fallback (verified by exe presence). Installer folder likewise (`installerPath`),
auto-suggested if `Fallout34Setup.exe` is found in Downloads/Desktop/Documents or one subfolder
level below Downloads. Suggestions fill blank fields only and are not persisted until confirmed.
FO4 is never auto-suggested.

## 4. Setup validation (`setup` callback)

Runs when the game mode is activated. Checks, in order, reporting via `api.sendNotification` /
`api.showDialog` and never hard-blocking (mirroring the installer's own precheck philosophy —
"the player can always continue"):

1. Dedicated FO4 folder contains `Fallout4.exe` + `Data\Fallout4.esm`; warn if the exe version is
   not 1.10.984 (NG) — installer targets NG, OG/AE untested. Version read via Vortex-shipped `exe-version` library (guarded require),
   Address Library NG bin as fallback **[assumed availability — verify]**. v0.2.0 implemented.
   **Live-test note: a dedicated copy may report exe 1.11.240.0 (Anniversary-era)
   and the warning fired correctly.** Whether the installer supports 1.11.240 or a downgrade to
   1.10.984 is required is unconfirmed — Cobalt open question §11 Q7. Since v0.2.1 the warning
   also lists the Address Library `version-*.bin` files actually present (e.g.
   `version-1-11-240-0.bin`) so it says what IS there, not only what's missing.
2. FO3 folder (`Fallout3.exe` + DLC esms) and FNV folder (`FalloutNV.exe` + DLC esms) located;
   warn per missing game/DLC.
3. Installer folder contains `Fallout34Setup.exe` and `payload\app\f34conv.exe`; read `VERSION`
   file, show installer version.
4. Required-mods check (§8) and known-bad-mods check (replicating `known_mods.json`: Faster
   Archives in FO4, TTW esm in NV Data — red warnings).
5. Ensure `Data` exists in the dedicated copy (`fs.ensureDirWritableAsync`).

## 5. Mod types and deployment model

Default mod path is the dedicated copy's `Data` folder (`queryModPath: () => 'Data'`). Three
categories of mod live in the Fallout 34 profile:

| Category | Mod type | Deploy target | Notes |
|---|---|---|---|
| Converted output (base conversion, converted FO3/NV mods, community plugins) | default | `<dedicated FO4>\Data` | Adopted as managed mods (§6) |
| FO4-native mods | default | `<dedicated FO4>\Data` | Normal Vortex install from archive |
| FO3 source mods (required set: ATMOS, DC Interiors, Street Lights, …) | `f34-fo3-source` | `<FO3>\Data` (absolute path from settings) | Must be in FO3's folder before base conversion; installer converts what's there |
| FNV source mods (ILO partial, Mesh Improvement Mod, …) | `f34-fnv-source` | `<FNV>\Data` (absolute path) | Same |
| FO3/NV mods for individual conversion | `f34-convert-source` | conversion inbox **outside staging** (`<staging parent>\.fallout34\convert-inbox`, or `<work folder>\vortex-holding\convert-inbox`) | Not deployed into any game; fed to Mod Converter (§6). v0.2.0 put it inside staging — Vortex's staging scan flagged it as an unknown mod ("Mods changed on disk"); fixed v0.2.1 |

`registerModType(id, priority, isSupported(gameId), getPath(game), test(instructions), options)` —
`getPath` may return an absolute path outside the game folder. **getPath must never return
''/undefined or a path inside staging** (both produced Vortex dialogs in the first live test).
When the FO3/FNV path setting is unset, source mod types deploy to a per-type holding folder
outside staging (`…\.fallout34\fo3-source-holding` / `fnv-source-holding`); setup validation
keeps warning the path isn't set, and once it is configured, redeploying moves the mods to the
real Data folder. Holding/inbox folders are created on demand by the extension. Caveat: hardlink deployment
requires staging and target on the same drive; if FO3/FNV are on another drive, Vortex falls
back or errors — surface this in setup validation **[assumed behaviour — verify]**.

Conflict warning: deploying source mods into FO3/FNV Data from the Fallout 34 profile while Vortex
also manages those games under their own profiles means two profiles write one folder. Mitigation:
source mod types are for the *required* set and conversion inputs; the extension warns if the
FO3/FNV Vortex profiles have deployed mods into the same Data folder, and deployment purge only
removes links Vortex created for this profile. **[Risk — see §12.]**

## 6. Installer integration

The installer is driven, never bundled. Verified invocation surface:

```bat
:: from devkit\f34plugin.bat (verified)
Fallout34Setup.exe --silent --options-only --community-plugin <zip> ^
  --fo4 "<dedicated FO4>" --fo3 "<FO3>" --fnv "<FNV>" --log "<log file>"
:: f34conv subcommands (verified)
payload\app\f34conv.exe community_plugins.py check|run|install|remove|pack ^
  --plugin <folder> --fo4 <path> --fnv <FNV Data> --fo3 <FO3 Data> --work <path> [--activate] [--force]
```

Known silent flags from `installer.ini` comments: `--max-speed`, `--move`, `--lod-quality`,
`--options` (option selection, per PLUGIN_SPEC). Full flag list for a plain silent
install/update is an **open question for Cobalt** (§11); design assumes something like:

```bat
Fallout34Setup.exe --silent --fo4 "<dedicated FO4>" --fo3 "<FO3>" --fnv "<FNV>" ^
  --log "<staging>\fallout34\logs\install-<timestamp>.log"   [assumed shape]
```

Extension responsibilities around each run:

- **Config generation.** The installer is config-driven by `installer.ini` next to the exe.
  The extension must not silently rewrite the installer copy. Preferred: pass everything
  via CLI; where a setting has no flag (notably `ActivatePlugins`), ask Cobalt for a flag or a
  `--config <ini>` override (**open question**). Fallback: back up `installer.ini`, patch the
  needed keys, run, restore — with the patch logged and shown to the user.
- **`ActivatePlugins=0`** so Vortex (this extension, §8) owns `plugins.txt`. Two writers would
  fight; the installer's own spec already anticipates a mod manager keeping the load order.
- **Work folder**: the installer's conversion cache, default `<FO4>\Fallout34_Work`, created and
  managed by the installer; keeping it makes re-installs much faster. UX ruling from live test:
  setting defaults blank = installer default, labelled advanced/optional with help text saying
  leave it alone and never create it manually; if a custom path is set, the extension creates
  the folder before invoking the installer. Disk checks mirror installer: 120 GB full /
  80 GB update free on the relevant drives.
- **Adopting output as managed mods.** Conversion output (BA2 archives + plugins + loose
  F4SE/MCM/interface files) must become Vortex mods in staging, deployed by hardlink, so enable/
  disable/conflict/purge work. Two routes, in preference order:
  1. Installer/mod-converter "separate folder" output pointed at a staging folder, then
     `create-mod` event registers it. (Mod Converter's own-folder option is verified to exist;
     its CLI is not — §11.)
  2. Before/after snapshot diff of `<dedicated FO4>\Data` around a run; new/changed files are
     moved into a staging mod folder and deployed back as hardlinks. Works with any installer
     behaviour; more code; must exclude files Vortex already deployed.
- **Conversion records**: extension state stores, per mod, source archive hash + installer version
  + timestamp, so the UI can show "converted / source changed since conversion / not converted".
  The installer's "Update only what changed" mode does the incremental heavy lifting; the
  extension just invokes it and reports.
- **Progress**: spawn via Node `child_process`, stream stdout to a Vortex notification/log;
  `--log` file path under staging; on non-zero exit, surface the log tail in a dialog. A full
  conversion is ~2 hours — the extension must not block Vortex UI and must warn against closing
  Vortex mid-run **[assumed: installer survives Vortex closing since it's a child process —
  verify; if not, detach]**.

## 7. Import bridge (one-click downloads)

nxm links encode one game domain, so FO3/FNV/FO4 mod downloads land in those games' Vortex
profiles. The bridge makes that invisible:

- Listen for `did-finish-download` and scan `state.persistent.downloads.files` +
  `state.persistent.mods` for `fallout3` / `newvegas` / `fallout4` entries not yet imported.
- Toolbar action **"Import mods into Fallout 34"** (and an optional prompt on new download while
  Fallout 34 is the active game) lists candidates with source game labelled.
- Import mechanism, in preference order:
  1. `set-download-games` event to reassign the download to `fallout34`, then
     `start-install-download` — if Vortex allows reassigning to a game with no Nexus page
     **[assumed — verify]**.
  2. Copy the archive into the Fallout 34 downloads folder and emit `import-downloads` /
     `start-install` with the archive path while Fallout 34 is active.
- Imported FO3/NV mods get mod type `f34-convert-source` (or source type if in the required
  set); FO4 mods install normally. Nexus metadata (mod id, file id, version) is carried over
  from the source download record so update checks still work **[assumed feasible — verify
  attribute copying]**.

## 8. Load order / plugin management

Vortex's gamebryo plugin management (Plugins tab, LOOT sorting, `plugins.txt` persistence) only
supports a fixed game list (Skyrim/SE, FO3/NV/4, Oblivion, Morrowind, Enderal, Nehrim) — a new
`fallout34` game id does **not** inherit it. The extension therefore owns load order itself:

- On `did-deploy` (and on `gamemode-activated` for `fallout34`), scan deployed plugins in
  `<dedicated FO4>\Data` (`.esm/.esp/.esl`), order them, and write
  `%LOCALAPPDATA%\Fallout4\plugins.txt` (`*Plugin.esm` lines, FO4 format).
- Seed order: FO4 DLC masters → `Fallout34.esm` (+ split parts) → `FalloutNV34.esm`
  (+ parts) → `XDI.esm` (installer's `ActivateDependencies`) → `F34_*` community patches/plugins
  → converted + FO4-native mods (ESM/ESL-flagged before ESP). Masters before dependents enforced
  by TES4 header master lists (topo-sort). Implemented v0.2.0; `Fallout4.esm` excluded as
  implicit master. Enabled-set = plugins present in Data post-deployment **[assumed]**. 
- User adjustments stored as rules in extension state; a simple load-order page is a later
  phase (`registerMainPage`). LOOT integration was originally out of scope (no masterlist
  for Fallout 34); superseded by v0.3.13 (§24), which drives libloot as Fallout 4 with the
  Fallout 4 masterlist + a generated Fallout 34 userlist.
- **Shared `plugins.txt` hazard**: the file is per-user, shared with the OG FO4 profile.
  Vortex's FO4 plugin management rewrites it when that profile deploys/activates; this extension
  rewrites it when Fallout 34 deploys/activates. Switching games in Vortex therefore re-syncs —
  acceptable, but the extension must warn if the user launches the OG install outside Vortex
  after a Fallout 34 session without redeploying the FO4 profile. Back up `plugins.txt` before
  first write.

## 9. Tools and launch

`supportedTools` entries:

| Tool | Executable | Notes |
|---|---|---|
| F4SE (primary launch) | `f4se_loader.exe` in dedicated FO4 folder | `executable()` already points here; tool entry gives dashboard button |
| Fallout 34 Installer | `Fallout34Setup.exe` in user-pointed installer folder | `queryPath` reads extension settings; GUI for options/utilities |
| Fallout 34 Mod Converter | same exe **[assumed GUI utility]** | Until CLI confirmed, launches installer GUI |
| Save Converter / LOD Generator | same exe utilities | Optional entries |

Launch environment: `SteamAppId: '377160'` so the dedicated copy launches without Steam
re-validating against the OG install **[assumed — verify; dedicated copy outside Steam library
may need `steam_appid.txt` handling]**.

## 10. First-run setup flow (inside Vortex)

1. Install extension → Fallout 34 appears in Games (undiscovered).
2. Activate → setup dialog: explains dedicated-copy requirement; buttons to (a) locate dedicated
   FO4 copy, (b) locate FO3, (c) locate FNV, (d) locate installer folder (with Discord download
   pointer if missing). Auto-suggest FO3/FNV from Vortex discovery.
3. Validation report (§4) incl. required-mods checklist with Nexus links; import bridge offered
   for required FO4 mods already downloaded under the FO4 profile.
4. "Run Fallout 34 conversion" action → silent install (§6) with progress + log; output adopted
   as managed mods; deploy; `plugins.txt` written.
5. Launch via F4SE tool. Subsequent mod additions: download anywhere → import → convert
   (individual mod or update run) → deploy.

## 11. Open questions for the Cobalt team

Status updated after inspecting installer v0.9.213 (the tested copy; evidence in
[INSTALLER-NOTES.md](INSTALLER-NOTES.md)). Most questions are now answered from the
installer's own CLI surface; what remains is blessing (Q6) and first-run verification.

1. ~~Full silent-mode flag list~~ **ANSWERED**: `--silent --fo4/--fo3/--fnv --options
   <comma ids|none> --log --mygames --appdata --work --jobs --lod-quality --max-speed
   --move --community-plugin <zip> --options-only --no-keep-work --update --out <dir>`
   (plus `--skyrim`, never passed; hidden `--only`, unused). `--out` installs into a
   mod-manager mod folder and leaves plugins.txt unchanged. Exit codes and exact progress
   line shape still to verify on first real run.
2. ~~Mod Converter CLI~~ **ANSWERED**: `f34conv.exe convert_mod.py --mod <folder> --out
   <folder> [--game fo3|fnv|ttw] [--name] [--work] [--loose] [--jobs] [--f34 <dir>]
   [--check …]`. Output `<name>_F34.esp` / `<name>_FNV34.esp` + BA2s; `--f34` points at a
   mod-manager-folder base install; `--check` lists stale converted mods.
3. ~~Config override~~ **ANSWERED**: no `--config`, but `--work` covers WorkFolder,
   `--out`/`--appdata` make ActivatePlugins moot, and `F34_PACKAGING` env covers
   Packaging. The extension never edits the `installer.ini` (patch-restore fallback
   to be removed).
4. ~~Output naming / manifest~~ **ANSWERED**: `Fallout34(_\d+)?.es[ml]`,
   `FalloutNV34(_\d+)?.es[ml]`, archives `(Fallout34|FalloutNV34)(_\d+)? - *.ba2`,
   patches `F34_*` with shipped load order, records at `Data\F34\community_patches.txt`,
   `_f34_stamp.txt`, install log listing authoritative plugin order.
5. Community-plugin silent install: flag shape confirmed; `--out` + `--options-only`
   composition to verify on first run. Supported-use blessing folds into Q6.
6. Any objection to a Vortex extension driving the installer this way, and preferred credit/
   linking? (Prototype-first approach; the team welcomes contributors.)
   **Still to ask** — architecture invites it (silent CLI, `--out`, plugin API, dev kit),
   and the extension ships no Cobalt files and converts only on the PC.
7. ~~Fallout 4 1.11.240 support~~ **ANSWERED — supported**: runtime check accepts
   1.10.163 / 1.10.984 / 1.11.x; one F34XSE.dll for all three; Address Library bin derived
   from exe version (`version-1-11-240-0.bin` for the tested copy). No downgrade needed.
   DEPENDENCIES.md wording is stale relative to the code.
8. **Public version endpoint (v0.3.7 ask)**: would Cobalt publish a tiny
   public version file/endpoint (e.g. `VERSION` in the GitHub repo)
   carrying the latest installer version? The extension could then
   notify "update available in Discord" without reading Discord or
   downloading the installer itself. No such source exists today
   (DESIGN §18); local folder-version detection is implemented.

## 12. Risks

- **Vortex 2.x API drift**: adaptor system and modern toolbar (2.7+) change registration details;
  skeleton targets classic `require('vortex-api')` surface — verify on the installed Vortex version first.
- **Two profiles, one FO3/FNV Data folder** (§5): source-mod deployment collisions with Vortex's
  own FO3/FNV profiles. Mitigate with warnings; worst case, required source mods are managed
  manually in those profiles and the extension only checks presence.
- **Shared `plugins.txt`** (§8): mitigated by rewrite-on-activate + backup + warning.
- **Installer GUI-only paths**: if Mod Converter has no CLI, individual mod conversion stays a
  GUI step launched from Vortex — degraded but functional; base conversion silent path is the
  critical one.
- **Long conversions**: ~2 h full run; child-process lifetime, Vortex updates/restarts, and
  sleep/hibernate during conversion need handling and user messaging.
- **Disk space**: 120 GB full / 80 GB update checks; dedicated copy + work folder + staging on
  possibly different drives (hardlink constraint).
- **Installer updates**: v0.9.x moving fast; extension should read `VERSION`, avoid depending on
  undocumented output names, and fail soft with log surfacing.

## 13. Verified vs assumed — summary

Verified: installer silent CLI shape (devkit batch), f34conv subcommands, incremental update
mode, config-driven ini, mod-converter separate-folder option, MO2/mod-manager awareness,
community plugin API; Vortex registerGame/registerModType/registerInstaller/registerAction/
registerSettings/registerReducer, events (`did-deploy`, `gamemode-activated`,
`did-finish-download`, `start-install`, `start-install-download`, `create-mod`,
`set-download-games`, `import-downloads`), plugin-management fixed game list, extension
packaging (`info.json` + `index.js` + gameart in `%AppData%\Vortex\plugins`).

Assumed: plain silent install flag shape; `util.getFileVersion`; download reassignment to a
Nexus-less game; metadata carry-over on import; hardlink fallback behaviour across drives;
SteamAppId launch behaviour for a copy outside the Steam library; child-process survival.

## 14. v0.3.3 deep-dig: dependencies, selector icon, hiding, notifications

testing: base mod Enabled, Dependencies popover red plain text
("Requires Fallout 4 Script Extender (F4SE) *"), native Health Check
missing-requirements silent, selector still Vault Boy, four stacked
notifications, base mod visible. Traced in Nexus-Mods/Vortex source:

**Dependencies column is plain text by design.**
`extensions/mod-dependency-manager/src/views/DependencyIcon.tsx`
(`RuleDescription.renderReference`) renders the referenced mod's name or
the rule description — no anchor/href/onClick anywhere. No rule shape
makes a Requires entry clickable there. Clickable routes are Vortex's
Install Dependencies flow and our own surfaces.

**v0.3.2 rule shape was malformed.** `IMod.ts`: `IModRepoId.fileId` is
required and ids are strings; collections transform
(`collections/util/transformCollection.ts`) throws without modId+fileId;
`nexus_integration/util/UIDs.ts makeFileUID` returns undefined without
fileId, so Install Dependencies could stall requeueing. Pinning fileIds
is brittle across updates and wrong for runtime-variant mods (F4SE,
Buffout/Addictol). **v3 rules**: `reference {description, tag,
versionMatch:'*'}`, `downloadHint {mode:'browse', url}` (the
collections/manual route — `mod_management/util/dependencies.ts` opens
`browse-for-download` on the mod page and captures the pick),
`extra {name, url}`, no `repo`. Fulfilment via tag:
`mod_management/util/testModReference.ts` matches `reference.tag`
against `attributes.referenceTag/referenceTags`; the extension stamps
`fallout34-required-<key>` on installed mods whose Nexus modId matches,
so manual installs count too.

**Native Health Check cannot see local rules.**
`health_check/checks/modRequirementsCheck.ts` only checks enabled
Nexus mods (`attributes.modId` + `source:'nexus'`) against
author-declared Nexus requirements keyed by mod_uid. A locally created
base mod has no Nexus identity; faking one would be wrong. Our
registered check is the dependency surface: its fix (single
`HealthCheckFixFunction`, `types/IHealthCheck.ts`) opens a dialog with
an Install button (emits `install-dependencies` profileId/gameId/
[baseModId], same as mod-dependency-manager) plus one button per
missing mod opening its exact Nexus page. Same dialog from the summary
notification, Fallout 34 page, and manual Convert-now waiting dialog.

**Required set corrected** against Cobalt's README table
(github.com/cobaltmods/Fallout34_Installer, verified:
11 FO4 Nexus mods — F4SE 42147, Address Library 47327, Backpacks
29447, Buffout/Addictol 47359/64880/84214 by runtime, XDI 27216,
FallUI - Inventory 48758, High FPS Physics Fix 44798, LevelUpMenuEx
**28822** (v0.3.2 shipped 81085, wrong), MCM 21497, SSR Fixes 110081,
Workshop Framework 35004. ReShade is NOT required (design decision: Discord users run installer without it); no prerequisite entry.
and 5 FO3/FNV source mods consumed from source Data (dialog listing).
Installer-blocking subset (installer.ini [Dependencies]) still gates
conversion by deployed files; the rest gate by profile presence.

**Selector icon was a stale Spine cache.** `views/components/Spine/
utils.ts`: disk cache `{userData}/icon_cache/game_image_cache.json` +
`{gameId}.jpg`, 3-day TTL, fresh cache served before sources, downloads
written `flag:'wx'` (never overwritten). Fallout 34 was first managed
with `nexusPageId:'fallout4'`, caching the Vault Boy thumbnail under
`fallout34`. Fix: prune exactly our cache entry+files at extension
init; `logo:'gameart.jpg'` (docs/game-art-assets.md 2:3 convention;
`icon` field is OS-shortcut only, not the selector).

**Base mod cannot be hidden.** No hide/hidden handling for mods in
mod_management source; `deploymentEssential` only gates deployment
methods. Dead attributes removed; mod stays visible under its managed
type, clearly labelled. Plainly: Vortex cannot do this.

**Notifications consolidated to one.** Base-mod-enabled notice removed;
conversion-waiting and setup issues funnel into one summary
(`fallout34-check-setup`, signature-deduped) with an Install action;
an `unfulfilled-rules` handler claims only the base mod (returning true
suppresses Vortex's generic notification, same hook collections use)
and funnels into the same summary. First-manage target: exactly one
extension notification + Health Check entries.

## 15. v0.3.4 — late base mod + missing-masters Health Check

the requirement: dependencies in Health Check like Vortex's
missing-masters flow — notification when prerequisites are missing;
Health Check shows the missing mod's name, what requires it, and a
button directly to the exact file version necessary. Base mod must
not sit empty in the mod list (BASE-MOD-ALTERNATIVES.md Option B).

**Health Check shape (source-verified).** `IHealthCheckResult` is a
single result — no issues array (`types/IHealthCheck.ts`) — so one
check is registered per required mod (17: 11 FO4 + 5 source +
ReShade) plus 4 category checks (paths/version/knownBad/conversions;
the lumped dependencies check is gone). Native presentation matched
from `modRequirementsCheck.ts`: category `requirements`, missing =
status/severity `warning`. Entries pass/disappear via
game/profile/mods/settings/manual triggers. Each entry: name,
"Required by: Fallout 34 (installer)" (source mods: consumed from
FO3/FNV folder), exact required version, details with file + URL,
fix opens the files tab.

**Version pinning.** Cobalt pins almost nothing: installer.ini
[Dependencies] checks files, MCM "1.40 or newer (the Next-Gen build)"
the only floor; README table has no versions. Runtime-matched builds
are the real pin, verified: F4SE 0.6.23 (1.10.163) /
0.7.2 (1.10.984) / 0.7.9 (1.11.240) from f4se.silverlock.org; MCM
1.39 / 1.40 BETA 2 / "1.11.240" file from its Nexus files tab;
Address Library bin named for the runtime; Buffout/Addictol page per
runtime (47359/64880/84214). Everything else latest (runtime-matching
file where offered); source mods latest. **No Nexus file_id pinned
anywhere** — files tabs expose none to text fetch and search returned
none; never guess one. Links are `?tab=files` with the exact file
named in the entry/dialog/browse instruction. If a file_id is ever
verified on a test PC, set `fileId` on the mod entry and links become
`?tab=files&file_id=…` automatically.

**Missing-state logic.** Installer-blocking mods: deployed-files gate
once the dedicated copy is located (manual F4SE counts); profile
presence before that. Non-blocking: profile presence (modId/tag).
Source mods: plugin glob (known_mods.json) in source Data. ReShade:
ReShade.ini/dxgi.dll in dedicated root (heuristic, false-positive
possible from other dxgi injectors).

**Late base mod.** Creation removed from prepareForModding,
gamemode-activated, and pipeline start. Pipeline creates it only
after the precondition gate passes with base conversion pending,
immediately before the installer (runInstallerSilent's ensureBaseMod
remains the backstop); rules attach + enable then, unchanged.
Migration `removeEmptyBaseMod`: base mod present but staging empty or
only Fallout34-README.txt → remove via actions.removeMod if present
else `remove-mod` event (shape assumed from EVENTS.md convention,
unverified live), clear rules flags, delete placeholder folder, one
info notification. Any other staging content → untouched. If removal
silently fails live, the empty mod remains visible but harmless;
the reload settles it.

**Install flow.** Pre-conversion (no base mod): dialog Install runs
sequential `api.emitAndAwait('browse-for-download', url, instruction,
true)` — the primitive downloadHint browse mode uses
(mod_management/util/dependencies.ts) — per missing FO4 mod, exact
version in the instruction; download routing lands files in-profile.
Fallback per mod: open files tab externally. Post-conversion:
`install-dependencies` on the base mod as before.

**Notification.** One "Missing prerequisites for Fallout 34"
notification naming missing mods + Health Check pointer, deduped by
missing-set signature, re-notifies on change, signature clears when
resolved. presentSetupIssues routes to it instead of the generic
summary whenever dependencies are missing; unfulfilled-rules handler
feeds the same surface. No stacking.

Harness 55/55 (late-creation timing, migration removal/keep, per-mod
entries, version/URL pinning, notification dedupe/reset, browse
sequence). Untested until a reloads.

## §16 v0.3.5: game-version detection → correct file selection (design decision

design decision: "Add in game version detection and select the correct files
given in the links for the correct version."

**Central detection.** `detectFo4Runtime(path)`: Fallout4.exe
version via Vortex's `exe-version` (existing path), fallback a lone
Address Library bin filename (`version-1-11-240-0.bin`) when the exe
version is unreadable — multiple bins (All-in-One) infer nothing.
Classified OG `1.10.163` / NG `1.10.984` (1.10.980 counts NG) / AE
`1.11.x` / unknown (anything else or unreadable). Cached per
dedicated-copy path + exe mtime; cleared on gamemode-activated, so
activation, path change, or a game update re-detects. Surfaced
read-only on the Fallout 34 page ("Detected game version: 1.11.240
(AE) — dependency links select files for this version") and in every
Health Check dependency entry message/details (passed and warning),
the required-mods dialog header, the summary notification, install
browse instructions, dependency-rule instructions, and Check Setup
dependency lines.

**Variant table** (verified: silverlock F4SE builds,
Cobalt README Buffout/Addictol mapping, Nexus files tabs via search;
no file_id verified for any mod, so links are files tab + exact
file named — never a guessed file_id):

| Mod | OG 1.10.163 | NG 1.10.984 | AE 1.11.x (design decision, 1.11.240) |
|---|---|---|---|
| F4SE 42147 | build 0.6.23 | build 0.7.2 | build 0.7.9 |
| Address Library 47327 | version-1-10-163-0.bin | version-1-10-984-0.bin | version-1-11-240-0.bin (or All-in-One) |
| Buffout/Addictol | Buffout 4, page 47359 | Buffout 4 NG, page 64880 | Addictol, page 84214 |
| MCM 21497 | 1.39 | 1.40 BETA 2+ | "Mod Configuration Menu 1.11.240" file |
| XDI 27216 | 1.3.6 | 1.4.0 beta | "Extended Dialogue Interface 1.11.240" file |
| LevelUpMenuEx 28822 | OG file (files list bottom) | NG file (files list bottom) | 1.11.240 file |
| SSR Fixes 110081 | OG version file | NG version file | AE version file |
| Workshop Framework 35004 | latest main (413986) + Old-Gen Replacers (413987) | 2.4.10 main only (377142; v0.3.29) | latest main (413986) |
| High FPS Physics Fix 44798 | latest main (one file 1.10.130–1.11.240) | same | same |
| Backpacks 29447 | latest (one file, all runtimes) | same | same |
| FallUI - Inventory 48758 | latest (single file) | same | same |

Only the detected runtime's variant is presented — including the
mod's name (Addictol, not "Buffout 4 / Addictol", on AE). Unknown
runtime: entries say "game version undetected", list OG/NG/AE
variants, Fix opens the files tab; the gate keeps treating any
Address Library bin as present. Dependency rules bumped to v4 so
attached rules refresh with detected-version instructions (all v3
variant shapes removed on migration).

**Wrong-variant detection** (Health Check warning, missing-masters
style, with correct file link; also blocks the gate for F4SE):
Address Library bin for another runtime present without the wanted
bin; F4SE runtime DLL (`f4se_1_10_163.dll` etc.) not matching the
detected runtime; Buffout/Addictol installed from another runtime's
Nexus page; installed MCM/XDI/LevelUpMenuEx version string matching
another runtime's known file. Not readable, so not guessed:
runtime variant of HFPF/Workshop Framework/SSR DLLs from deployed
filenames alone, and Buffout/Addictol variant of a manual DLL-only
install with no Nexus identity.

**FO3/FNV:** their versions are not runtime-variant relevant — no
per-version files for the five source mods; DLC presence already
checked by the gate. No change.

Harness 59/59 (classification, detection cache/bin fallback/unknown,
variant selection per runtime incl. the 1.11.240, unknown fallback,
wrong-variant warnings, gate wait on wrong F4SE). Untested until the user
reloads.

## §17 v0.3.6: Conversion progress tab, focus switching, Play flow (design decision

the design rulings, verbatim in substance: "when conversion begins we
should change focus to the progress tab showing all of this
information, and when it completes if there are errors it should stay
on that page and show those errors, and if it completes successfully
then switch back to the page the user was on prior to beginning
conversion. This happens whether they do it directly or click play
when mods haven't been converted and deployed." Plus: progress bar
good, don't overpopulate the Vortex window, "god forbid too many
notifications", keep as much as possible inside Vortex, borrow
Cobalt's own wording for options/warnings where presenting the same
choices. Play completion: "If the user clicked play with unconverted
mods and the conversion succeeds then the mods should deploy as
planned and then start the game. The same way that vortex sorts and
deploys mods before starting the game when you click play after
making changes."

**Progress tab.** Dedicated per-game main page `fallout34-progress`
("Conversion", priority 91, next to Fallout 34 at 90, visible only
while Fallout 34 is active) — the user called it a tab, and a section
inside the settings page could not receive focus as its own
destination or stay put on error; per-game visibility keeps other
games' menus clean. Shows progress bar (indeterminate until a percent
parses), current phase in Cobalt's own words from installer output,
elapsed time (1s tick), queue (base games + mod names with status),
warnings as they occur, bounded monospace log tail (last 80 of 120
kept). Error/waiting state: cause, log tail, next step, buttons Open
log / Retry conversion / Back. Idle: last base-conversion result or
"No conversion running" + Convert now. Progress state lives in a
session reducer (`['session','fallout34']`) — never persisted, so a
crash can't leave a stale "running".

**Focus switching.** Prior page read from
`state.session.base.mainPage` (selectors.mainPage in current Vortex);
navigation via the documented `show-main-page` event. Pure state
machine `conversionFocusDecision`: start → progress tab; success →
back to prior page ONLY if the user is still on the progress tab
(navigating away mid-conversion is never yanked back); error/waiting
→ stay. Conversion that never begins (precondition gate waiting on a
deploy) does not steal focus — the trigger is "when conversion
begins" — but a direct Convert now / Play that hits the gate does
show the tab in its waiting state, replacing the old dialog.

**Notifications.** Exactly one activity notification
(`fallout34-conversion-progress`, `progress` percent field per
INotification, updated in place on percent/phase change) with a
"Show progress" action opening the tab, plus one completion or
failure/waiting notice. Installer and pipeline no longer send their
own progress/done notices; failure dialogs are gone — the tab is the
error surface. (Clicking the notification body is not an API;
the action button is the click target.)

**Parsing.** `parseProgressLine` accepts the inferred silent shape
`[ 42.0%] stage` plus defensive variants (`[7%]`, `42.5% - stage`);
percent outside 0–100 rejected. Spawn output is line-buffered so
progress lines split across chunks parse whole. Overall percent =
completed queue units + current unit fraction. Warnings collected
(cap 20, deduped); log tail bounded (120). State dispatch throttled
(percent/phase/warning or 1s) so a chatty installer can't flood Redux.

**Play flow — mechanism.** Verified in Vortex source:
Play does NOT deploy by itself. `StarterInfo.run` calls
`api.runExecutable(..., { suggestDeploy: true })`; runExecutable runs
registered start hooks in ascending priority before spawning.
Vortex's own check-deployment hook is priority 100 (needToDeploy →
Deploy/Skip/Cancel dialog; Deploy emits deploy-mods and awaits).
Deployment awaits `will-deploy` ("Running pre-deployment events"),
which is where our pipeline already intercepts. So the extension
registers its own start hook at priority 90
(`fallout34-conversion`): only for f4se_loader.exe/Fallout4.exe
inside the DEDICATED copy while Fallout 34 is active (never the main
FO4 install). Nothing pending (base + mods converted, no pending
deployment) → return immediately. Pending → emit `deploy-mods` and
await it: will-deploy runs conversion (focus to Conversion tab),
deployment completes, hook returns the launch parameters and the
game starts — no second Play click. Conversion halted/waiting or
deploy error → throw UserCanceled, spawn never happens, focus stays
on the tab with the errors. Double Play during conversion is
cancelled, not queued. `autoConvert` off → hook passes through and
Vortex's own prompt handles it. The page Launch button now goes
through `api.runExecutable` so the identical hook applies; the
LOCALAPPDATA-redirect launch integrates in the hook's
prepareLaunchInput (env + plugins.txt), so both launch paths share
one flow. Quick-launch/tray go through StarterInfo too, so they are
covered by the same hook.

**Unverified until a reloads:** registerStartHook behaviour in
2.10.1 (source read is current main), UserCanceled presentation on
cancelled launch (may show a small notice), deploy-mods callback
error shape, progress-line format (still inferred), session reducer
registration, second per-game page rendering, notification progress
bar rendering. Harness 67/67 (focus machine incl. navigated-away,
parsing variants, pipeline focus/notification restraint, Play
resume/failure/waiting/no-pending/double-launch, dedicated-copy-only
launch detection).

## §18 v0.3.7: installer update detection + clean reset (design decision

**Local update detection (implemented).** The version used for the
last *successful* base conversion is persisted
(`lastConvertedInstallerVersion`; failed attempts no longer overwrite
the successful base record). Current folder version is read from
`VERSION`, falling back to `installer.ini [Product] Version`. On
activation/setup/deploy: newer folder version → records marked stale,
one deduped notification "Fallout 34 installer updated (old → new) —
reconversion recommended" with Convert action, plus a Health Check
entry (`fallout34-installerUpdate`, Convert fix). The pipeline already
reconverted on installer-version mismatch; after a base reconversion
it also runs Cobalt's `convert_mod.py --check` over recorded output
plugins against the new base (`--f34` base staging) and stores the
result — a check failure never blocks reconversion. Older folder
version → downgrade warning and automatic (will-deploy) conversion
pauses so newer output is not overwritten; manual Convert now is the
explicit override.

**Remote update detection (NOT implemented — no legitimate public
source).** requested: recognizing a Discord update before
downloading it. Researched: Cobalt's public GitHub repo
`cobaltmods/Fallout34_Installer` is README-only — no `VERSION`,
`version.txt` or `latest.json`, no version number in the README
(it points to Discord for downloads), and recent commits are README
edits whose dates do not identify installer releases. The installer
itself is Discord-distributed (Nexus presence was taken offline);
reading Discord channels requires auth/a bot. User tokens, self-bots
and scraping are refused (ToS/account risk). The installer's internal
`update_check.py` is update-*install* machinery, not a public
latest-version endpoint. Verdict: local detection only until Cobalt
publishes a version file/endpoint — ask recorded as §11 Q8. The
extension never downloads the installer itself (Cobalt distribution
rule); a future remote check would only notify + link to Discord.

**Community plugins correction (design decision.** Installer-included
community plugins were deliberately added by Cobalt from existing
community plugins and are meant to be part of the initial game
conversion — the checkboxes/options during conversion are correct and
are NOT being converted into separate mods. Community plugins also
exist on Nexus as installer plugin zips; future possibility (not a
current build commitment): accept a dropped plugin zip through the
installer's `--community-plugin` flag.

**Clean reset / uninstall (implemented, testing-grade).** Fallout 34
page Actions gain **Reset conversion** and **Remove Fallout 34
management**. Flow: choices first (keep/delete source cache with
size; keep/delete work cache with size and path — keeping it makes
reconversion much faster; full level also keep/delete plugins.txt
backups), then one confirmation listing every action, exact delete
paths, mods remaining, and the never-delete list. Execution order:
(1) refuse if conversion/reset already running; (2) purge deployed
mods via Vortex's documented `purge-mods` event FIRST — hardlinks
removed by Vortex's own manifest; purge failure aborts before
anything is deleted; (3) strip dependency rules + `fallout34-required-*`
tags; (4) restore converted FO3/NV originals from source cache
(entries remain, type `f34-pending`) or quarantine converted staging
to `holding/reset-quarantine/<id>` when no cache exists (reinstall
needed, reported); (5) remove base mod entry, then delete base
staging + holding work folders + chosen caches/backups — every delete
path safety-checked (never a protected folder or its ancestor);
(6) clear conversion records/stale state, per-profile load-order/
blocked maps and last-written profile-file state (full level also
import memory); (7) reset level redeploys remaining mods once with
conversion suppressed; (8) if Fallout 34 is active, recompute the
remaining Fallout 34 `plugins.txt`/`loadorder.txt` before clearing
settings on full removal, so switch-away native import cannot
capture a stale converted list; (9) full level clears extension
settings. Native profile sync restores Fallout 4 files on switch;
switch to Fallout 4 before unmanaging Fallout 34. Legacy swap state
is cleared by reset. One completion notification listing any
failures — no partial silent failures. Never deleted: dedicated FO4
copy itself, FO3/FNV installs, installer folder, user downloads,
FO4-native mod entries/staging. Reset keeps settings/paths so the user can
redo full conversion repeatedly; full removal does not redeploy.
Harness 70/70 (version compare/state, stale marking, `--check`
args/parsing, reset plan safety exclusions + restore/quarantine,
purge-first execution + abort-on-purge-failure). Unverified until the user
reloads: purge-mods callback in 2.10.1, removeMod action shape,
dialog button flow, cpSync/rename across drives (quarantine rename
may fail cross-volume — reported, not silent).


## §19 v0.3.8: Load Order tab + Origin column (design decision

**Route.** Native Plugins tab is impossible for a new game id
(PLUGINS-TAB-RESEARCH.md: gamebryo supported games are a hardcoded
dictionary, no registration API). Implemented instead:
`context.registerLoadOrder` (File-Based Load Order, the sanctioned
framework — same per-game slot/hotkey as Plugins), guarded for
older Vortex. `toggleableEntries: true`, `clearStateOnPurge: false`
(user order is extension state, not deployment state).

**Entries.** Plugin files scanned from dedicated Data with TES4
headers. DLC masters + Fallout34/NV34 splits locked at top
(`locked: 'always'`, deterministic sequence: DLC in FO4_MASTERS
order, splits numeric), XDI, `F34_*` patches in installer-log seed
order, converted plugins (owner-mapped via conversion records to
the original FO3/FNV mod entry, so the tab links back to it),
cross-game patches, FO4-native plugins. Original FO3/FNV plugins
never appear — they are never deployed. `Fallout4.esm` excluded
(implicit master).

**Functors.** Deserialize builds from this profile's stored user
order, else the trusted current plugins.txt (only when
byte-identical to what the extension last wrote for that same
profile — otherwise it may be a Fallout 4 profile's exported file),
else installer-log seed, else category/topo seed. Serialize
persists this profile's user order + toggles first, rebuilds
against Data (locked placement, owners, new plugins), then writes
both registered profile files through the single-writer funnel;
disabled plugins render as unstarred lines in `plugins.txt` and
bare names in `loadorder.txt`. Validate returns
`{invalid: [{id, reason}]}` (undefined when valid): locked moved/
disabled/out of sequence, duplicates, master after dependent,
missing master, disabled master for an enabled dependent — visible
reasons, missing-masters style.

**User order / LOOT.** Installer seed is the starting point and,
from v0.3.13 (§24), the first LOOT input order for a profile with no
persisted order. Stored order/toggles survive deploy, activation and
launch (all writers rebuild from them) except that LOOT autosort
(default on) re-sorts on deploy/Play from the current order; vanished
plugins drop out; genuinely
new plugins insert by seed category (converted after patches,
cross-game next, FO4-native after), masters enforced by validate.
Reset (both levels) clears the stored order. Usage instructions
state the native caveat: disabling a plugin does not disable its
mod — loose files still deploy, same-named archives load only with
the plugin.

**Single-writer funnel / timing.** FBLO serialize, profile-change,
gamemode-activated, did-deploy, startup, Play/launch and LOOT-sort writes plus
redirect-copy refresh all queue through one promise chain in call
order, so no two scan/write pairs interleave. Serialize persists
the profile's user order before queueing its write; a deploy
completing during that write queues its refresh after it and
rebuilds from persisted order + freshly deployed Data, so the last
writer reflects both. Deserialize only reads. Shared files are
written only while Fallout 34 is active, except the guarded
pending-profile deployment during a switch into Fallout 34 (§23);
the dedicated redirect appdata copies refresh whenever redirect
launch is on.

**Origin column.** `registerTableAttribute('mods', …)` adds an
Origin column to the mixed Mods list the user wants (FO3/FNV/FO4
together), sortable/groupable/filterable flags set. Semantics (the user,
: user mods belong to exactly one of Fallout 3 / Fallout
New Vegas / Fallout 4 by download domain or origin detection.
**Fallout 34** applies only to the base conversion mod, installer
community-plugin output, and cross-game mods/patches — cross-game
only on evidence: masters from multiple converted games, an
`F34_*` patch plugin, or a community-plugin record (an FO4 mod
mastering converted content, or FO3/FNV mastering the other
converted game, counts). Converted mods keep their FO3/FNV origin
via conversion record. A single converted master with no domain/
record is treated as FO4-native/already-converted (never
re-converted, not cross-game evidence). Calc blanks outside
Fallout 34 so other games' lists stay clean if the column renders
there.

**Unverified until a reloads:** registerLoadOrder rendering/
drag/toggle/validate presentation in 2.10.1, entry `modId` linking,
locked-entry enforcement in UI, registerTableAttribute shape
(placement/filter/sort/group flags and whether the column leaks
into other games), FBLO state interplay with purge/collections,
plugins.txt unstarred-line semantics in game, redirect copy
refresh timing. Harness 78/78 (entry construction, locked/validate
cases, serialize persistence + write guard, funnel ordering, origin
semantics/attribute, registration).

## §20 v0.3.9: missing-master gating before conversion (design decision

the design ruling: "I don't think that the converted mods will be able to
tell the plugin about their missing masters, we'll have to make sure
the masters are installed before conversion otherwise the game will
crash without explaining why. Maybe force master installation using
health check before running conversion if an unconverted mod has
missing masters."

**Master detection + mapping.** Original plugin headers are read
from staging while it holds originals, else the source cache
(`pluginHeadersInModDir`, TES4/MAST parse). Mapping
(`mapMasterName`): Fallout3.esm + FO3 DLC (Anchorage, ThePitt,
BrokenSteel, PointLookout, Zeta — `build_profiles.json` in the
installer copy) → Fallout34.esm/splits; FalloutNV.esm + NV DLC and
preorder packs (DeadMoney, HonestHearts, OldWorldBlues,
LonesomeRoad, GunRunnersArsenal, CaravanPack, ClassicPack,
MercenaryPack, TribalPack — installer.ini `DlcGatedNv`) →
FalloutNV34.esm/splits. Base/DLC masters are satisfied by base
conversion (done, or earlier in the same run) and never become
"install this" entries. Mod masters map by suffix:
`Foo.esp` → `Foo_F34.esp` / `Foo_FNV34.esp`, extension preserved
(INSTALLER-NOTES Q2). FO4/DLC masters keep their names; a DLC
master absent from a readable Data folder is flagged, unreadable
Data flags nothing.

**Resolution + gating.** A pending mod converts only when every
master resolves to base conversion, an enabled already-converted
mod, an enabled mod queued earlier in the same run, or a plugin
already in Data. The conversion queue is topologically sorted by
master dependency (master mods convert first; stable otherwise).
Unresolved mods are **skipped**: they stay `f34-pending`, never
deploy, other mods convert, base conversion still proceeds. The
Conversion tab + one deduped notification name each skipped mod
and its missing masters; manual Convert now focuses/stays on the
tab, automatic will-deploy records the waiting state (focus only
moves if conversion actually began) and deployment proceeds to a
safe state so the master mod itself can land. Provider states are
distinguished with different guidance: not installed, installed
but disabled (Fix opens Mods tab), installed but itself
master-blocked, and circular masters. **Play never launches** past
skipped enabled mods or blocked plugins: the start hook cancels,
focus stays/goes to the Conversion tab showing the missing
masters. `checkPlayPending` also treats missing masters as work,
so Play surfaces them even when nothing needs converting.

**Health Check.** One dynamically-registered entry per missing
master (`fallout34-master-<original>-<requiredBy>`, category
`requirements`, warning — native missing-masters style):
"Missing master: X (converted: Y) — required by <mod>", guidance,
Fix opens the exact Nexus page for Cobalt's required source mods,
the Mods tab for disabled providers, else the origin game's Nexus
page (Fallout 3 / New Vegas / Fallout 4). Each check recomputes
live and passes once its master is installed/enabled, so entries
clear themselves. Registration is refreshed on activation,
install, setup collection and pipeline runs; duplicate/API
failures are guarded and the setup summary still names the
problem. No aggregate category check (per-master entries are the
presentation; the `masters` issue category feeds only the one
summary notification / no-Health-Check fallback).

**Post-conversion safety.** After conversion (and on deploy/Play
with nothing pending), converted + FO4-native plugin headers —
plus unmanaged Data plugins — are validated against the
deployable set (Data contents + enabled staging output + completed
base masters, so first-run validate-before-deploy does not
false-block Fallout34.esm dependents). A plugin with a missing
master is **blocked**: forced disabled (unstarred) in plugins.txt
via persisted `blockedPlugins` whatever the stored Load Order
toggle says, named on the Conversion tab + Health Check, and Play
does not launch. Deployment itself proceeds so Data/plugins.txt
reach the safe state; when the master is installed the block
clears and the stored toggle applies again. Reset clears
`blockedPlugins`.

**Unverified until a reloads:** dynamic `registerHealthCheck`
after main() (entries appearing/running in the same Health Check
session in 2.10.1), Fix opening Mods tab by page id `Mods`,
converted `.esm` master naming (extension-preserved assumption —
only `_F34.esp`/`_FNV34.esp` shapes are evidenced), header reads
for nested/Data-wrapped mod layouts beyond one level, and blocked
plugin behaviour in game (unstarred line semantics, as §19).
Harness 91/91 (mapping, header fixtures, topo/disabled/blocked/
cycle resolution, post-validation, blocked load order, pipeline
skip/others-proceed/manual/topo, Play no-launch).

## §21 v0.3.10: missing-master Fix links (design decision

the flow: download an FNV/FO3 mod requiring a master. If the
master's original mod is present in the profile (converted or
not), resolution passes and both convert together, master first
(topo queue, §20). If the master is absent, Health Check provides
a link to find it on Nexus; the download routes into the Fallout
34 profile, installs, and converts alongside the dependent.

Fix targets, in order: provider installed but disabled → Mods
tab; master is one of Cobalt's required source mods (plugin glob
match) → exact Nexus page (unchanged); otherwise → Nexus search
for the master plugin's filename stem in the origin domain
(`https://www.nexusmods.com/<fallout3|newvegas|fallout4>/search/?gsearch=<stem>&gsearchtype=mods`,
format verified against published examples for the
fallout3/newvegas domains). Labelled "Search <game> Nexus for
\"<stem>\"" — a filename does not prove Nexus identity, and the
guidance says to check the candidate actually contains the
plugin before downloading. Harness 92/92.

## §22 v0.3.11: dependent mod's Nexus prerequisites first (design decision

the design ruling: recommend to all players that they visit the Nexus
page for the mod in question and download the prerequisites shown
there; Nexus shows prerequisites before the download step. This
supersedes the §21 search-first Fix for absent masters whenever
the dependent mod's Nexus identity is known.

Implementation: `dependentNexusIdentity(desc)` reads the dependent
mod's recorded Nexus `modId` plus domain attributes
(`domainName`/`gameId`/`nexusGameId`, with `falloutnv` mapped to
the `newvegas` Nexus domain; origin is the fallback only when no
domain attribute exists; a non-Nexus source or unrecognised domain
is never guessed). Resolution and post-conversion validation carry
that identity into the missing-master entry. Fix order is now:
provider installed but disabled → Mods tab; Cobalt required
source mod → exact Nexus files tab; dependent Nexus identity
known → dependent mod's Nexus page, labelled "Open <mod> on Nexus
for its prerequisites"; otherwise → §21 filename search. Guidance
for the dependent-page route says to download the prerequisites
shown there into the Fallout 34 profile and enable them, and keeps
the filename-search URL as a fallback if none of those
prerequisites provides the missing plugin. Guidance for the
search route still recommends opening the dependent mod's Nexus
page first. The Fallout 34 page's Downloads & deployment section
carries the same standing recommendation. Harness 93/93;
live behaviour (recorded attribute shapes in the Vortex,
dynamic Health Check registration) remains for the fresh test.

## §23 v0.3.12: native profile sync (design decision, adopted + requested build

Feasibility was researched before ruling, per the correction.
Verdict: **possible with caveats.** A third-party extension can call
`context.registerProfileFile("fallout34", …)` synchronously in
`init(context)`; Vortex 2.10.1 and current master expose it through
the public extension context and dispatch it to profile management.
No third-party precedent was found, so the shared-file cross-game
configuration remains untested by anyone else. adopted the plan
and then directed building it immediately with fresh test
instructions, superseding the earlier Gates 1–4-first timing.

**Implemented architecture.** `main(context)` makes exactly two
synchronous, non-optional registrations, function form, for the
shared Fallout 4 `plugins.txt` and `loadorder.txt`. No
`typeof`/optional fallback: during init Vortex's extension-context
proxy fabricates recorders, so availability cannot be detected that
way, and silently running without profile-file protection would be
worse than failing visibly if a future Vortex removed the API. The
shared AppData folder is derived from Fallout 4 discovery
store/path: `Fallout4`, `Fallout4 MS` for Xbox/Microsoft, or
`Fallout4 EPIC` for Epic. Vortex then stores copies under
`userData/fallout34/profiles/<profileId>/` and imports/exports them
on profile switches, exactly as for native Fallout 4 profiles.

**Division of labour.** Vortex owns the filing cabinet: storing and
swapping copies. The extension owns the contents: it recomputes and
atomically writes both files (Vortex-style header; `plugins.txt`
enabled `*`, disabled bare, `Fallout4.esm` excluded; `loadorder.txt`
header + `Fallout4.esm` first, then entry names) on
`profile-did-change` to Fallout 34, `gamemode-activated`
fallout34, guarded `did-deploy`, startup/`once` if Fallout 34 is
already active, FBLO serialize/load-order change, and Play/launch
preparation. All writes go through the single-writer funnel and
recheck active game/profile after scan/awaits. Switching away does
nothing to the shared files; legacy runtime capture/restore is
removed.

**Per-profile state.** Load-order/toggles and blocked plugins are
keyed by Fallout 34 profile (`pluginLoadOrderByProfile`,
`blockedPluginsByProfile`). Legacy global values migrate to the
active/last-active Fallout 34 profile when known and are then
cleared; they never leak into another profile once per-profile
state exists. Live `plugins.txt` is trusted as current order only
when byte-identical to the extension's last write for that same
profile.

**Switch guards.** `profile-will-change` records from/to profiles.
Cross-game into Fallout 34: a pending last-active Fallout 34
profile's `did-deploy` may write that profile's recomputed files
before Vortex imports live files into it, preventing Fallout 4
content being captured as Fallout 34's; final
`profile-did-change` recomputes the target. Same-game Fallout 34
A→B: outgoing A's `did-deploy` is suppressed so it cannot overwrite
B after B export; final did-change recomputes B. Fallout 34 →
Fallout 4 non-last-active target: in the `profile-will-change`
enqueue (after outgoing Fallout 34 import), the pending last-active
Fallout 4 profile's own stored copies, when they exist, are copied
to live so its pending deploy/import captures its own contents
rather than Fallout 34's. Failures are logged; no legacy captured
state is used.

**Migration.** One-time, idempotent, conservative. If Fallout 34 is
active, recompute live files and seed the active Fallout 34 stored
copies from those contents; seed a missing Fallout 4 last-active
stored `plugins.txt` from legacy `og` only. If Fallout 4/another
game is active, seed missing Fallout 34 last-active copies from
legacy `lastF34` (loadorder derived from it) and missing Fallout 4
copy from legacy `og`. Existing stored copies are never overwritten
from legacy data. Migration is marked only when safely done or no
legacy state exists.

**Caveats / not separated.** Native sync copies bytes at switch
moments only; a plugin update is live immediately and the stored
copy catches up on switch-away. First-ever profiles, startup import
misattributing external edits, same-game previous-profile
deployment, non-last-active pending deployment/import, and the
native Fallout 4 persistor foreign-change prompt remain live-test
risks. INI files and saves are **not** separated by this change;
LOOT cache/userlist (§24) is extension-owned under
`userData/fallout34/loot/`, not Vortex's Fallout 4 LOOT state. Unmanaging Fallout 34 deletes its profile stored
copies and does not restore Fallout 4 live files: **switch to a
Fallout 4 profile before unmanaging Fallout 34.** Harness 97/97
(registration count/paths, store derivation, did-deploy guards,
per-profile state/no leak, serialize writes both files atomically
with legacy swap untouched, migration seeding missing-only, reset
recompute). No live Vortex proof yet; staged test sheet:
the staged test sheet. Full
research:
the staged test sheet.

## §24 v0.3.13: LOOT sorting (the design ruling

design decision: "Add loot sorting right now and update the testing instructions.
Have the installers load order be fed to loot as the default load
order but loot should handle it itself from there if I'm not
mistaken." He is not mistaken about the mechanism: converted Fallout
34 plugins are Fallout 4 plugins, so libloot in Fallout 4 mode can
parse and sort them. The missing pieces were Vortex integration
(`fallout34` is not in core's gamebryo table, so native Plugins tab /
`lootSortAsync` / missing-master subsystem do not fire for it) and
Fallout 34 metadata (no LOOT masterlist knows Fallout34 splits,
converted `_F34`/`_FNV34` plugins, or `F34_*` patches).

**Architecture.** The extension lazily requires Vortex's bundled
node-loot module from
`path.join(util.getVortexPath('assets_unpacked'), 'loot', 'index.js')`
— the same module Vortex core loads — so extension load does not fail
if that path/API moves; only sorting reports the failure. One-shot
worker per sort: `LootAsync.create('fallout4', dedicatedFo4Path,
sharedFallout4AppDataDir, 'en', logCallback, forkFunction)`, forked
through `api.runExecutable` like core (exact fork shape corrected in
§25 after the Gate 1 crash), closed after every sort
so profile/path changes never reuse a stale handle. Sequence:
ensure lists → `loadLists(masterlist, userlist, prelude)` →
`loadCurrentLoadOrderState()` → load `Fallout4.esm` headers-only →
load other valid plugin paths full → `sortPlugins(namesInInputOrder)`.
No hand-rolled sorter is presented as LOOT.

**Input order (the ruling).** With no persisted order for the
profile, LOOT input is `Fallout4.esm` first, then
`seedPluginOrder(scannedPlugins, persistent.logPluginOrder)` — the
installer-log order spliced into category/topo seed, locked masters
leading. Thereafter input is `Fallout4.esm` + current built entries
(persisted LOOT/manual order, newly scanned plugins seed-inserted).
LOOT output becomes the persisted per-profile order. Disabled and
blocked plugins are included in sort input; blocked plugins stay
forced-disabled in written files while their stored toggle survives.
Serialize/drag persists manual order and writes files without
immediately re-sorting.

**Metadata.** Fallout 4 masterlist + prelude are cached under
`userData/fallout34/loot/` (`masterlist.yaml`, `prelude.yaml`,
generated `userlist.yaml`), downloaded from
`loot/fallout4/v0.29` / `loot/prelude/v0.29` when missing or stale
(>24h), timeout + atomic write. Download failure uses cache; no cache
writes empty YAML (`--- {}`) so hard-rule sorting still runs, with a
warning that FO4 masterlist metadata was unavailable. Vortex's own
`fallout4` masterlist/userlist are never overwritten. The generated
Fallout 34 userlist is rewritten each sort and carries only minimal
group rules: `Fallout 34 Masters` (regex `Fallout34`/`FalloutNV34`
splits), `default` after masters, `Fallout 34 Converted` after
masters (regex `*_F34`/`*_FNV34`), `Fallout 34 Patches` after
default + converted (regex `F34_*`). LOOT merges group after-lists
across masterlist/userlist; our masters group has no after-list, so
FO4 masterlist groups chaining through `default` cannot cycle back
into Fallout 34 groups. Everything else — FO4-native groups,
requirements, load-after, master edges, record overlap — is LOOT.

**Triggers / UI.** Setting `lootSort` defaults on. Fallout 34 page:
"Sort load order with LOOT after deploying" toggle in Downloads &
deployment, "Sort with LOOT" button in Actions (manual always sorts
the active profile, even with toggle off; one success/failure
notification). Autosort rides only did-deploy decisions that already
authorize writing this profile (`active-profile`, `same-game-target`);
cross-game pending-profile deploys deliberately do not sort
mid-switch (native sync sequencing first) — `profile-did-change`
autosorts the target once the switch completes, while same-game
arrival is not sorted twice. Play/launch preparation autosorts after
any convert/deploy the start hook awaited. Sorting writes through
the single-writer funnel and never triggers deploy or serialize
recursion. Load Order usage instructions explain installer-seed →
LOOT, manual drag lasting until next deploy/Play with autosort on,
and toggle-off preserving manual order.

**Safety / failure.** Dummy/corrupt plugins with no TES4 header
(`scanDataPlugins` now exposes `headerValid`) are excluded from
libloot load/sort, retained deterministically at their input relative
position, and named in one warning — staged-test marker `.esp` files
must not kill sorting. LOOT output must be exactly the valid input
set (no duplicates/missing/extra) or the sort fails with previous
persisted order/files unchanged. Locked DLC + Fallout34/NV34 splits
are corrected back to the top in locked sequence if LOOT moved them,
logged. Active game/profile is rechecked after awaits; a switch
during sorting discards the result. One in-flight sort promise:
manual clicks join an autosort instead of forking parallel workers.
Autosort failure warns once, falls back to recomputing profile files
unsorted (so deploy/Play never launch on stale files), and does not
block Play by itself; missing-master gating remains separate. One
info log line per successful sort records profile, reason, input
source (`installer-seed`/`current`), plugin/valid counts, excluded
invalid names, masterlist/prelude source
(`download`/`cache`/`empty`), and locked correction — testing can
verify the installer seed was fed in from that line.

**Reset / cache.** Reset conversion keeps the LOOT masterlist cache
(it is not conversion data). Full removal may leave
`userData/fallout34/loot/` behind; the extension does not delete
userData blindly. Deleting that folder manually is safe — it is
re-downloaded/regenerated on the next sort.

**Unverified until a reloads:** `assets_unpacked` path and
requiring the bundled loot module from a third-party extension in
Vortex 2.10.1, fork-worker behaviour through `api.runExecutable`,
masterlist/prelude download on his network, generated-userlist group
merging against the real FO4 masterlist, dummy-marker exclusion in
live Data, autosort timing against profile-switch sequencing, and
whether LOOT's output order is actually good for converted content
(installer seed is input/tie-break, not a guarantee LOOT preserves
Cobalt patch placement beyond our group rules + locked correction).
Harness 105/105. Staged test sheet (superseded by v0.3.14, §25):
the staged test sheet.



## §25 v0.3.14: Gate 1 LOOT fork crash fix (live failure

the v0.3.13 Gate 1 screen recording: Add game on the Fallout 34
tile switched Vortex to Profile: Default; setup-waiting and
missing-prerequisites notifications appeared (detected version
1.10.984 NG); then an unrecoverable dialog, "string.replace is not
a function", through Vortex ExtensionManager `runExecutable` arg
mapping / string-template `applyVariables`. the user quit Vortex. Gate 1
failed; stop-at-first-failure applies, Gates 2–9 were not run.

**Root cause.** Vortex `runExecutable` maps every arg through
`applyVariables(arg, vars)`, so every arg must be a string.
node-loot calls `onFork(`${__dirname}/async.js`, [ipcPath])` — script
plus argv array — and Vortex core forwards
`runExecutable(process.execPath, [modulePath].concat(args), …)`.
v0.3.13's `makeLootForkFunction(api, modulePath)` treated the
callback as `(...args)`, flattened only the top level, and called
`runExecutable(process.execPath, [modulePath, asyncScript, [ipcPath]])`
— `loot/index.js` prepended, `async.js` as a plain arg, and the IPC
path nested in an array. The nested array crashed the template pass;
even stringified it would have run the wrong script.

**Fix.** `makeLootForkFunction(api)` returns
`(script, args) => api.runExecutable(process.execPath,
[String(script), ...(args || []).map(String)], {detach:false,
suggestDeploy:false, expectSuccess:true,
env:{ELECTRON_RUN_AS_NODE:'1'}})` — no callback invention, no
module-path prepend. Unavailable `runExecutable` and synchronous
throws inside it reject the sort promise instead of escaping.
`sortLoadOrderWithLoot` now never rejects to its callers
(profile-did-change, did-deploy, Play, manual button): any failure
is one notification, previous persisted order kept, autosort
fallback recomputes profile files unsorted. Every other
`runExecutable`/spawn call was audited: launch args `[]`, installer
and convert-mod spawn args are string arrays, now stringified
defensively at the spawn boundary.

**Detected version correction.** the user confirmed that his
dedicated Fallout 34 copy is **1.10.984 (NG)**; the earlier
1.11.240 AE record is superseded for the current copy. Expected
detected version in his test is 1.10.984 (NG) and dependency
variants must be NG variants. AE support remains in the extension
for other users; it is not the pass condition.

**Tests.** Fake fork assertions now use the exact node-loot shape
`fork('/assets/loot/async.js', ['\\?\pipe\loot-ipc-test'])` →
`runExecutable(process.execPath, ['/assets/loot/async.js',
'\\?\pipe\loot-ipc-test'], …)`, all args strings, no `index.js`
prepend, no nested array, plus a regression simulating Vortex's
`args.map(arg => arg.replace(...))` (old shape throws, new shape
passes) and an autosort fork-failure test (synchronous
string.replace throw → result `ok:false`, stored order unchanged,
one warning, caller does not throw). Harness 106/106.

**Unverified until a reloads:** that the corrected fork actually
starts the worker in his Vortex 2.10.1 (assets_unpacked require,
ELECTRON_RUN_AS_NODE fork, masterlist download), and everything
downstream of Gate 1. Staged test sheet:
the staged test sheet.


## §26 v0.3.15: Gate 1 Health Check + download routing (live failures

testing (12:48–). **Passed:** Add game with no
string.replace crash, profile switch, setup + missing-prerequisites
notifications, Fallout 34 page paths prefilled, detected 1.10.984
NG, LOOT toggle on, Conversion waiting list, Get-mods dropdown
exactly Fallout 3 / Fallout New Vegas / Fallout 4, Fallout 4 Nexus
page opened. **Failed:** (1) Health Check page said "Health check
passed / Ready for gaming" with all prerequisites missing;
(2) a test FO4 mod for SS2 (FO4 Nexus 50684, file
377144) downloaded while Fallout 34 was active prompted
"already installed — Replace existing mod on all profiles /
Install as variant" against his Fallout 4 copy; the user cancelled.

### Health Check page cannot list custom checks (source-verified)

Vortex v2.10.1 `extensions/health_check/views/HealthCheckPage.tsx`
subscribes only to `fileRequirementsCheckResult` and
`modRequirementsCheckResult`; selectors read
`results['check-file-level-requirements'].metadata.fileRequirements`
and `results['check-nexus-mod-requirements'].metadata.modRequirements`.
`HealthCheckId` is exactly those two IDs and
`views/content/registry.ts` hardcodes content for them. Custom
`registerHealthCheck` entries register/run (registry, triggers,
`session.healthCheck.results`) but no page surface renders them —
game-witcher3's healthChecks.ts says so in a comment and mirrors
results into notifications. Registering under a native ID would
collide with/replace the native check and is not a supported route;
native mod-requirements metadata comes from Nexus-declared
requirements of installed mods, which a locally created base mod
does not have. **Plainly: the Health Check page will keep saying
"passed" for Fallout 34 prerequisites; that is Vortex's page, not
a signal about Fallout 34.**

Working surface (the missing-masters-style ruling, where it can
actually render): **Fallout 34 tab → Prerequisites section** — one
row per prerequisite (Missing/Present/Wrong version, required-by
Fallout 34 (installer), exact version/file for detected runtime,
Fix opens the Nexus files tab), missing-master rows with Fix
(dependent Nexus page / Mods tab / search fallback), Install
missing mods button. Notification names missing mods, offers
Install required mods + View prerequisites, and states the Health
Check page limitation. All user-facing "see Health Check" copy
removed. Checks still register for results/log evidence;
registration count is logged; result `timestamp` is now a `Date`
(`IHealthCheckResult.timestamp: Date`; was `Date.now()`).

### Download routing race (source-verified) and fix

`IPCDownloadAdapter.#completeDownload` (v2.10.1): dispatch
finishDownload → synchronously emit `did-finish-download` →
start-download callback → if automation install (or
startedAsUpdate, allowInstall not false) emit
`start-install-download`. Old handler awaited async
`set-download-games` (file move in setDownloadGames.ts), so
auto-install read primary game fallout4 first.
`onStartInstallDownload` (mod_management/eventHandlers.ts):
`forcedGameId = downloadGames.includes(activeGameId) ?
activeGameId : primary`; archive path from primary game's
download folder. Therefore `[source, 'fallout34']` compatible
games, marked synchronously before `start-install-download`
fires, makes auto-install target active Fallout 34 while the
archive is still read from the source folder — existing Fallout 4
copy untouched, no replace-all-profiles prompt (that prompt is
scoped to the install target game).

Implementation: `observeDownloads` on
`onStateChange(['persistent','downloads','files'])` records the
decision when a download first appears (or its source game
arrives): route only if Fallout 34 is active at that moment and
routeDownloads is on; otherwise ignored forever (never steal a
download started under another game, never retro-steal finished
records appearing among existing downloads). Marking is a
synchronous `SET_COMPATIBLE_GAMES` dispatch at creation, re-marked
if metadata lookup rewrites compatible games, and re-applied
synchronously in `did-finish-download` (adopted browser downloads
included) before the handler returns. Automation install on: no
second install from us; `pendingRoutedInstalls` moves the archive
under Fallout 34 on `did-install-mod` (gameId fallout34) via
`set-download-games`. Automation off: `importOne` move+install.
Toggle off: import offer only. Limit: if the user cancels the
install, the archive stays listed under both games until manually
installed into Fallout 34 (then the move runs) — install target
is still correct on retry while Fallout 34 is active.

**Tests.** Prerequisite rows shape; page render smoke
(Prerequisites section, Fix, required-by); health result timestamp
Date; notification copy/actions; routing decision + compatible
shape; race simulation (did-finish handler → synchronous
`[fallout4, fallout34]` mark → forcedGameId fallout34, no second
start-install, post-install archive move); observer early mark,
no retro-steal, toggle off. Harness 112/112.

**Unverified until a reloads:** Prerequisites section rendering
in his Vortex, `onStateChange` download observation +
`SET_COMPATIBLE_GAMES` dispatch from a third-party extension,
auto-install actually targeting Fallout 34 with no
replace-all-profiles prompt, post-install archive move, and
everything downstream of Gate 1. Staged sheet:
the staged test sheet.


## §27 v0.3.16 — Gate 1 Mods render / invalid handler / validation

testing: prerequisites/routing passes as recorded in
README v0.3.16 status; Mods page red "Failed to render" after
a test mod install (persists on Retry; other pages fine),
"Invalid event handler" x2 (set-download-games), "Load order
failed validation" listing DLC/CC + a test mod + The Mod Configuration
Menu.esp. Screenshot: both archives present in
%AppData%\Vortex\downloads\fallout34 (a test mod zip 2,558 KB 1:01 PM,
NV MCM 7z 350 KB 1:02 PM) — archive placement under fallout34
happened despite the error notifications.

Source findings (Vortex v2.10.1): ITableAttribute.edit required,
no isFilterable; set-download-games/start-install-download are
onAsync (emitAndAwait contract); FBLO errorHandler reports any
validate() invalid result as "Load order failed validation"
error notification. Fixes: Origin attribute exact shape +
defensive cached calc; emitAsync via emitAndAwait preserving
archive move; validate structural-only, missing masters via
blocked state/guidance; f34-pending assigned on did-install-mod
so originals never deploy pre-conversion. Recovery needs no mod
deletion: replace extension, restart, Mods should render existing
a test mod+MCM; redeploy once so any original plugin hardlinked to
dedicated Data under v0.3.15 is removed by the pending type.
Harness 114/114. Unverified live: Mods render with existing rows,
no invalid-handler notification on new routed download, archive
still lands in downloads\fallout34, NV original absent from Data/
load order after redeploy.


## §28 v0.3.17 — Gate 1 passed; page scroll + Origin stamp

the v0.3.16 fresh-wipe video passed Gate 1 (Mods renders,
routing clean, no invalid-handler/validation errors, Load order
without MCM esp, archives in downloads\fallout34, Prerequisites
NG, Conversion waiting). Fails: (A) Fallout 34 tab no scrollbar,
bottom cut off — height:100% in an indefinite-height main-page
parent expands to content, never scrolls. Fix PAGE_SCROLL_STYLE:
calc(100vh - 118px), overflowY scroll, stable gutter, visible
scrollbar, full-width root/inner content cap; Conversion page
same. (B) Origin NV MCM = Fallout 4: routed install overwrites
domain attributes, no origin stamp existed, master scan was
top/Data only. Fix: stamp f34Origin on did-install-mod from
pendingRoutedInstalls/download source; backfill on activation,
profile change and install from download record + bounded
recursive staging plugin evidence; classifyOriginEvidence treats
original FalloutNV.esm/Fallout3.esm master as decisive over an
overwritten fallout4 domain (cross-game remains converted-master
evidence). Buffout NG version copy corrected to Buffout 4 NG;
prerequisite summary shows missing + present counts (XDI Present
was consistent with the missing count). Harness 119/119.
Unverified live: scroll reach at the resolution, MCM Origin
self-correction, everything downstream of Gate 1.

Process ruling (design decision: install new extension version
overtop existing plugin + restart Vortex unless told otherwise.
a test mod+MCM deleted, fresh reinstall is the v0.3.17 retest.
Native Health Check flag timing: pre-existing mods unflagged at
load, flagged after reinstall (install/mods-changed trigger);
refreshPrerequisiteState recomputes/notifies/logs on startup,
gamemode-activated and profile-did-change so our surface does not
inherit that timing.


## §29 v0.3.18 — prerequisites Present is Fallout 34 profile-only

the user v0.3.17 video: scroll PASS, Origin PASS, routing/health
flags/load order pass. Ruling: Present prerequisites (XDI,
High FPS Physics Fix, LevelUpMenuEx) recognised Fallout 4
game/profile mods/files; only Fallout 34 game/profile counts.
Cause: buildDependencyEntries used gate file presence in the
dedicated copy as truth for installer-blocking mods. Fix:
requiredModProfileStates over fallout34 mods + active/last-
active Fallout 34 profile modState; Present = installed +
enabled in profile (+ deployed files if installer-blocking,
correct variant where checkable). States Missing / Disabled /
Deploy needed / Wrong version / Present with statusLabel;
unmanaged dedicated-copy files detail "not managed by the
Fallout 34 profile", never deleted, Fix/install guidance
kept; install flow fetches only missing/wrong-variant rows.
FO4_DEPENDENCIES gained xdi/high-fps-physics-fix/
levelupmenuex keys (were unkeyed, so gate/profile matching
could not see them). Conversion gate: checkConversion-
Preconditions opts.managedDependencyKeys; live
conversionPreconditions(settings, api) supplies installed+
enabled installer-blocking keys, so unmanaged files wait
with "(files in the dedicated copy are not managed by the
Fallout 34 profile)" in missingDependencies and the
Conversion waiting list aligns. File-only gate remains for
dependencyEntries filesInDedicatedCopy reporting. Source
mods: plugin in source Data (installer consumption), labelled.
ReShade: dedicated-copy external detection, labelled.
Harness 122/122. Unverified live: all-Missing prerequisites
with a test mod+MCM only, Gate 2+.

## §30 v0.3.19 — prerequisites still Present hardening

design decision: after v0.3.18, XDI/HighFPS/LevelUpMenuEx "still read as
present" with only a test mod+MCM+markers in Fallout 34 Mods. Audit
holes closed: (1) requiredModProfileStates counted any matching
entry in fallout34 mods state even if absent from the profile's
modState (deleted/state-only entries, same archive-derived id
enabled in another profile); now profile-visible + enabled +
staging folder exists (when staging root verifiable) required,
mod id taken from state key if mod.id absent. (2) Stale
referenceTag on a mismatched Nexus modId counted; now modId
match required, tag only when modId absent. (3)
activeFallout34Profile accepted gameId-less profiles; now strict
gameId === 'fallout34'. (4) No version was visible anywhere, so
a stale overtop install was unprovable: EXTENSION_VERSION shown
in Fallout 34 tab header/footer and logged in prerequisite
refresh with profile id/gameId + per-key state:installed:enabled.
Harness 123/123. Unverified live: footer v0.3.19, all FO4
prerequisites Missing with a test mod+MCM only, Gate 2+.

## §31 v0.3.20 — required source mods install inside Fallout 34

design ruling: ILO/Mesh Improvement Mod/ATMOS/DC Interiors/Street
Lights must be installable from within the Fallout 34 game in
Vortex; never tell the user to switch to the source game. Live
failure: ILO FOMOD in Fallout 34 profile errored "requires
v1.4.0.525 or higher of the game. You have 0.0.0".

Root cause (Vortex v2.10.1 source): FOMOD SharedDelegates gets the
game version via getInstalledVersion -> resolveGameVersion
(gamemode_management/util/getGameVersion.ts), which prefers
IGame.getGameVersion(gamePath, exePath) and otherwise reads the
discovered executable's version. Our executable() is
f4se_loader.exe, whose version reads 0.0.0. Fix: registerGame now
provides getGameVersion returning the dedicated Fallout4.exe
version (cached detectFo4Runtime, discovery-path aware, exePath
ignored). Minimum-version FOMOD checks pass both sides: FO4
FOMODs see the real runtime; FO3/FNV minimums (<=1.7.x /
1.4.0.525) sit below every supported FO4 runtime (1.10.163+).
Exact-version FOMOD checks against FO3/FNV versions would still
fail — none known among the five; assumption, live test settles.

Source-mod deployment: mod types f34-fo3-source / f34-fnv-source
(reintroduced from §5 design) deploy into configured source Data
(holding folder while path unset). Identification by Nexus modId
+ compatible/absent domain, plugin-glob fallback for manual
installs; explicit Fallout 4 domain never matches. Assigned on
install, backfilled on startup/activation/profile change, enforced
in pipeline. Excluded from pendingConversions — never converted,
never in dedicated FO4 Data. Vortex deployment manifest owns
cleanup: disable/remove/purge removes exactly Vortex-created
links; pre-existing unmanaged files go through Vortex
external-change/conflict handling (extension never overwrites or
deletes them itself). Reset purge removes them, redeploy restores;
full removal purges without redeploy. Presence check unchanged
(plugin in source Data) and now reachable entirely from Fallout
34. Two-profile caveat stands: a source game's own Vortex profile
deploying into the same Data can conflict; Vortex conflict UI is
the arbiter.

Pin batch (verified file_ids live): F4SE OG/NG/AE, Address
Library All-in-One for every runtime, Backpacks, Buffout NG, XDI
all, FallUI, High FPS, LevelUpMenuEx all, MCM all, SSR one-file,
Workshop Framework main + Old-Gen Replacers second link (OG only,
page + dialog), ILO. Unpinned: Buffout OG, Addictol AE, MIM,
ATMOS, DC Interiors, Street Lights (files-tab links remain).

Harness 126/126. Unverified live: ILO FOMOD install inside
Fallout 34, deployment into NV Data, presence flip, disable
cleanup, cross-volume hardlink fallback.

## §32 v0.3.21 wrapper-folder unwrap + F4SE root deployment

Live evidence (design decision): DC Interiors deployed nested at
FO3 Data\DCInteriors_ComboEdition v2.9.2\ and F4SE nested at
dedicated Data\f4se_0_07_02\ — single top-level wrapper folders
the archive installer did not strip (it only stripped
<wrapper>/Data/). Presence glob/converter/gate never saw files.

Fix in existing registerInstaller 'fallout34-archive' priority 25
(lower = checked first; FOMOD archives still declined via
ModuleConfig.xml, so ILO-class FOMODs untouched): if all files
sit under one top folder whose contents look like a mod root
(Data/ subfolder, plugin/archive at wrapper root, or known loose
dirs), strip the wrapper, then strip leading Data/ as before.
Already-correct and ambiguous archives unchanged. Applies to all
FO3/FNV/FO4 non-FOMOD mods in Fallout 34, so conversion staging
gets the same protection.

F4SE specifically: archive detected by f4se_loader.exe +
Data/Scripts/F4SE.pex (wrapper or not). Staging preserves layout
(loader/DLLs/CustomControlMap at staging root, Data\Scripts
under Data\); mod typed f34-fo4-root on (re)install (Nexus modId
42147), deploying to dedicated-copy ROOT. Gate detection
(f4se_loader.exe in root, Data\Scripts\F4SE.pex) then clears
Deploy needed. Pre-v0.3.21 F4SE/DC installs must be REINSTALLED
(replace) then deployed — Vortex deployment manifest removes old
nested links; no manual file moving. Retyping alone is wrong
(old staging layout differs), so no backfill.

Harness 128/128. Unverified live: reinstall cleanup of nested
deployments, root-type deployment, presence flips.

## §33 v0.3.22 health-check timeout wall

Live evidence (design decision): on Vortex load, "Health check
timed out" notifications for Fallout 34 folders/version/known-bad/
conversions/installer-update AND native Nexus Mod Requirements +
File Requirements. Missing-prerequisites notification was correct.

Root cause: 16 dependency checks each ran a full
dependencyEntries() scan; 5 category checks each ran a full
collectSetupIssues() (dependency scan + missing-master scan, the
latter recursively walking/hashing every mod staging folder and
reading plugin headers, incl. hashing the converted base mod).
All synchronous renderer-thread work. Vortex's default health
check timeout is 30s (HealthCheckRegistry entry.timeout || 30000);
repeated scans blew it and starved native checks.

Fix: shared snapshot cache (dependency/setup/masters), keyed by
state fingerprint (settings paths, profile, mod ids/types/enabled,
conversion records), 15s TTL, in-flight dedupe for setup scan,
invalidated on did-install-mod/did-deploy/profile-did-change/
gamemode-activated and forced Check setup. describeMods only
hashes FO3/FNV user mods (sourceHash consumers) and skips base-mod
evidence walk. Directory listings memoised per scan; glob regexes
cached; folder/known-bad checks parallel; startup prerequisite
refresh deferred 2s off the load path; real executionTime
reported. Worst-case staleness = TTL; prerequisites tab remains
authoritative; pipeline paths (liveMissingMasterState/describeMods
direct) are uncached. No timeout increase, no spam suppression
API used — speed is the fix.

Harness 131/131. Unverified live: no timeout wall on the load,
native checks completing, DC/F4SE reinstall from §32 still pending.

## §34 v0.3.23 performance pass + F4SE native-requirements identity

Live evidence (design decision): "Reinstalling and all other things
involving the mods grind the vortex app to a near standstill,
sometimes freezing until the work is done." Separately, DC
Interiors + F4SE reinstalls on v0.3.22 ran perfectly, deployed,
Prerequisites Present — but native Suggestions said Buffout4 NG /
SSR Fixes / High FPS Physics Fix missing F4SE.

Audit findings (sync renderer-thread work per mod operation):
- getSettings() ran path-suggestion probing (Steam/GOG existsSync +
  Downloads listing checking Fallout34Setup.exe per entry) on every
  call, even fully configured; nearly every scan/render calls it.
- did-install-mod / profile / game events each ran backfill
  (recursive evidence walk per unstamped mod) + source-type
  assignment + prerequisite/missing-master refresh (describeMods:
  evidence walk every mod, recursive hash walk FO3/FNV mods, header
  reads) synchronously, repeated per event in a burst. Page render
  and health checks re-ran missing-master scans; pipeline described
  twice; load-order serialize re-read every Data plugin header
  sequentially.
- Origin condition / open-converted-folder described every mod.

Fix: suggestions skipped when configured, else 60s cache. Shared
caches with perf counters: describeMods (fingerprint+profile+
staging), plugin evidence + headers-per-dir (dir+root mtime), TES4
headers (path+mtime+size), Data headers (dir+generation, one
listing), owner map (fingerprint), installer version (path+mtimes).
Dir hash cache in-memory + persisted (sourceHashCache, root-mtime
validated, batched write). scanDataPlugins batched parallel (16)
with header cache. Event bursts coalesce 250ms
(makeCoalescedScheduler); urgent install typing stays immediate so
deployment cannot race it. Profile-file writes coalesce duplicates
keyed by profile+generation+contents. Download observer skips
unchanged records. Origin/context-menu fast paths from stamps.
Correctness boundary: conversion pipeline initial scan, Play
pending check, post-conversion rescan use {fresh:true}; post-
validation reuses initial fresh scan only when nothing converted.
Hash/evidence root-mtime validation can stale non-gate surfaces on
nested manual edits until event invalidation — gates bypass.

F4SE native identity: native modRequirementsCheck counts only
enabled mods with attributes.source='nexus' + modId; routed
installs under fallout34 can lose source/domainName (same loss as
Origin, §28), so modId-only Present saw F4SE while native did not.
repairNexusIdentity stamps source/domainName/modId (fileId only
from download record) from evidence only: known required modId
match or the mod's download Nexus ids. Runs immediate on install
and in coalesced refresh (repairs existing F4SE without reinstall).
Optional Nexus suggestions (Enhanced Lights/REACTOR/Vivid) ignored.

Harness 135/135 incl. coalescing burst, hash/header cache hit +
mtime invalidation, simulated install/deploy burst scan budget,
F4SE identity repair. Unverified live: freeze reduction feel,
native Suggestions clearing, persisted hash cache write shape.


## §35 v0.3.24 live Conversion-tab logging

request during first live conversion: live logging
like the CLI on the Conversion tab instead of opening the text log.
Audit: spawnAndWait already streamed stdout/stderr line-by-line into
noteConversionLine (120 kept, 80 shown, 1s throttle, no auto-scroll),
but runInstallerSilent passed --log <tmp install log> and only read
that file after failure; INSTALLER-NOTES: silent percent lines on
stdout [strings], full log in file [text], root exe is a launcher
dispatching to payload — so detailed lines never reached the tab.

Fix: makeLogTailer polls the --log file every 400ms with byte
offset, partial-line buffering, truncation/rotation reset (size
shrink or inode change), 256KB bounded chunks, final poll+flush on
stop. Merged with stdout/stderr in noteConversionLine: cross-source
dedupe (same line, other source, <3s shown once; progress still
parsed), ANSI stripped, lines capped 500 chars, tail capped 200,
timestamp prefix, Redux dispatch batched 300ms with progress/
warning immediate flush. spawnAndWait splits on CR as well as LF
(CLI percent redraws). Mod conversion: stdout plus tail of
<work>/modconv.log starting at current end (reused file; no replay),
Open log points at it during that unit. UI: log box always visible
while running (waiting placeholder), 340px, auto-scroll follow,
scroll-up pauses, scroll-to-bottom resumes. the user installs after the
running v0.3.23 conversion completes; no mid-run update.

Console evidence (design decision, photo, same run): installer runs in its own
visible console (payload\app\f34conv.exe, '[FO3] === plugin: 3
workers, 10.8 GB reserved', 'still working (5m 59s in this stage,
11 log lines); latest: [plugin] prepass: ...', '[FNV] === plugin:
waiting for RAM'). Our spawn pipes stdout + windowsHide, so the
launcher-created console proves stdout capture does NOT see the
detailed stream — log-file tail is the live source. Console left
visible deliberately; hiding revisited only after a run proves the
tab log covers everything. Stage banners ([FO3] === ...) set phase.


## §36 v0.3.25 progress bar = installer-reported percent

design ruling (during first live conversion): progress bar
based on percentage completion reported by installer itself — no
smoothing, no weighted stages, just track progress. Live shape:
'[ 4.3%] FO3: 1 of 9 stages (facegen) / FNV: 0 of 9 stages
(starting) / Finalize: 0 of 5'. parseProgressLine extracts percent
plus stageSummary 'FO3 1/9 (facegen) · FNV 0/9 (starting) ·
Finalize 0/5' shown under bar; numeric label one decimal. Percent
drives bar directly (previous queue-dilution removed), monotonic
clamp (later lower report never moves bar back), indeterminate
until first percent line. Mod conversion: same percent parsing,
stage text as phase when no stage counts. Live log/phase banners
unchanged. Harness 139/139.

## §37 v0.3.26 source originals excluded from FO4 validation

first conversion SUCCEEDED (3h33m,
installer 0.9.213, --out into Vortex staging mods\Fallout 34).
Completion bug: '8 plugin(s) blocked' — the required source mods'
originals (Interior Lighting.esp, DCInteriors_ComboEdition.esm,
StreetLights.esm, ILO - GS Shack.esp, ILO Core/L38PS/Ultimate,
NVMIM.esp) flagged for missing Fallout3.esm/FalloutNV.esm/DLC
masters. Root cause: validateConvertedMasters checked every
enabled non-pending descriptor's staging plugins as if they deploy
to dedicated FO4 Data. Required source mods are never pending
(pendingConversions excludes them) and deploy to source Data via
f34-fo3-source/f34-fnv-source (installer log confirms
vortex.deployment.f34-fo3-source.json / f34-fnv-source.json in
source Data; originals were NOT in dedicated Data — labels in the
notification are mod labels from the staging check). Fix:
validateConvertedMasters skips required-source descriptors (names
recorded owned so stray Data copies are not re-flagged unmanaged),
isRequiredSourcePluginName glob predicate excludes stray source
originals from data-header validation and from scanDataPlugins
(load order/plugins.txt/LOOT) without deleting files — Vortex-owned
copies clear via purge/redeploy, unmanaged copies are user's.
descriptorProvidedNames no longer adds raw source staging names as
deployable FO4 plugins. Setup '1 problem in 1 check' was the same
masters category / stale pre-conversion signature; clears on
restart + deploy recompute. Log notes: FO3 source plugins '(not
active)' yet converted (every plugin in Data) — expected; ILO
PipBoy Light active but not in Data, skipped by installer — note
only, no action. Harness 140/140.

## §38 v0.3.27 master-order guarantee, stale validation, idle status

the user video v0.3.26 post-conversion: WorkshopFramework.esm at 42
after F34_Settlements.esp at 41 (its master), LOOT autosort on;
Sort by Deploy Order moved locked splits to 19-27; manual drag
fixed order, console clean, deploy still threw stale 'Load order
failed validation'. Root cause: F34_* category 4 seeds before
FO4-native category 5, seed/build/LOOT had no general
master-before-dependent correction (only locked correction), and
FBLO validate checked the raw/stale list serialize was about to
repair. Fix: enforceMasterOrderNames (stable Kahn topo, original
index priority) applied in seedPluginOrder, buildLoadOrderEntries,
LOOT output after locked correction; correctLoadOrderEntries
(dedupe, locked top+enabled, master topo) is what validate checks
and serialize persists. Autosort already rides did-deploy
post-conversion; correction makes its output safe regardless.
External Changes 1 file: likely installer stamp
(F34/version.ini) written into staging; evidence insufficient to
exclude from deployment safely (runtime may read it) — 'Use newer
file' is correct one-time; filename needed if it recurs.
F4SE Suggestions still missing live after v0.3.23: repair now also
uses staging evidence (f4se_loader.exe + Data/Scripts/F4SE.pex) or
f34-fo4-root type (only F4SE gets it) -> Nexus 42147/fallout4,
broader download-id shapes; if native check still flags after
restart+refresh, it is native domain/cache limitation, cosmetic.
Idle Conversion tab (design decision, request): status board sections/tables —
next action, base state/installer/finished/duration (recorded from
v0.3.27; the first run duration unknown in record), base
plugins, converted/awaiting/blocked mods with plugins/date/stale/
missing masters, source mods, prerequisites summary, LOOT last
sort (persisted from v0.3.27), FO4-native count. Cached scans,
5s status cache. Live CLI log tail (v0.3.24) + installer percent
(v0.3.25) implemented, unproven until next conversion. Harness
143/143.

## §39 v0.3.28 square cap selector icon

the user screenshot: Spine selector showed portrait gameart centre-cropped
(title + skyline), asked square cap-only like original icon.png.
Investigation: Vortex 2.10.1 registerGame has one 'logo' asset for
Games tile + Spine selector; 'icon' is OS-shortcut/QuickLauncher
only, no separate selector field (prior source research §14,
docs/game-art-assets.md). icon.png verified 256x256, cap centred,
transparent corners. Options: (a) logo=icon.png square everywhere —
selector perfect, portrait tile centre-crops cap sides / letterboxes,
loses tile art requested:; (b) recompose portrait logo so centre
square is cap-only. Chose (b): gameart.jpg regenerated
(assets-src/make_gameart.py) cap 900px centred at image centre on
plain split gradient, subtitle/skyline/road faded into bottom band
below y1360, clouds/birds top band. Spine centre-crop (y270..1350,
matching the user screenshot crop) = cap alone centred like icon.png;
Games tile keeps portrait art. Tradeoff/risk: relies on Spine
centre-crop behaviour evidenced by the user screenshot, not a documented
API; if a Vortex version crops differently, fallback is (a).
Cache: pruneSpineIconCache already runs every init before Spine
renders, deleting fallout34 entry+files, so new asset appears on
restart after overtop install, no 3-day TTL wait. Harness asset
dimension check added.


## §40 v0.3.29 Workshop Framework NG variant pin (live testing

first Play on NG 1.10.984 with Workshop Framework 2.6.1:
F4SE warning `wsfw_identifier.dll: disabled, incompatible with
current version of the game`. Root cause: WSFW 2.5.0a updated
the identifier DLL to Fallout 4 1.11.240 (AE); 2.4.10 was the
last NG-correct build (version check set to 1.10.984, identifier
DLL removed from main build). Old-Gen Replacers DLL is built for
1.10.163 only. Prior 'one file for all versions' ruling for
Workshop Framework superseded.

Fix: variant-pinned like F4SE. OG = latest main file_id 413986
+ Old-Gen Replacers 413987 second Fix link; NG = community-supplied
file_id 377142, presumed 2.4.10 main) only, guidance
explicitly do NOT install latest main or Old-Gen Replacers;
AE = latest main 413986. Unknown runtime: files tab, variants
listed, no guessed file. Wrong-version detection on NG:
installed WSFW version >= 2.5, or wsfw_identifier.dll present in
dedicated Data F4SE plugins folder or WSFW staging (2.4.10 main
ships none; only other source is OG replacers) reads Wrong
version with Fix to 377142. OG/AE expect a DLL and are never
flagged for its presence. Present logic otherwise unchanged
(installed+enabled in Fallout 34 profile). Harness: all three
runtimes + exact 2.6.1-on-NG + stray-DLL + 2.5.0a boundary.

## §41 v0.3.30 gate/prerequisites divergence + auto-retry (live testing

the user downloaded the FO3 test mod (FO3) + the NV test mod
(NV) on v0.3.29: routing, install, Origin, Awaiting conversion,
prerequisites 16/16 Present, load order and LOOT all correct —
but conversion gate said "waiting on required mods" listing
F4SE, F4SE scripts, Address Library, Buffout/Addictol, XDI,
High FPS Physics Fix, LevelUpMenuEx, MCM as not ready.
Diagnosis: the 8 names are exactly FO4_DEPENDENCIES deployed-
file checks. Gate runs fresh at will-deploy and requires files
in the dedicated copy; Vortex purges deployment before deploy
when new conflicts are discovered on install, so all deployed
dependency files are momentarily absent at gate time.
Deployment proceeded and restored them (hence prerequisites
Present, LOOT sorted), but did-deploy never re-ran the
pipeline, so the two mods sat awaiting. Prerequisites snapshot
cache (fingerprint has no filesystem state) could also keep
reading Present across a purge.
Fix: checkConversionPreconditions classifies a dependency
whose files are absent but which is installed+enabled in the
Fallout 34 profile (managedDependencyKeys) as
deployNeededDependencies, distinct from missingDependencies.
Presentation: "waiting on deployment", lines say installed and
enabled / needs one deploy, detail says not missing, deploy
once, conversion retries automatically. maybeRetryConversion-
AfterDeploy on did-deploy: last outcome gate-waiting + fresh
gate passes -> emit one deploy-mods (its will-deploy converts,
deployment lands output); one retry per waiting signature,
still-failing gate emits nothing, no loop. will-purge/did-purge
invalidate health snapshots; presentConversionWaiting also
invalidates so Prerequisites rescans and agrees (Deploy needed
state already existed there). Harness: exact purged state
(8 deploy-needed, 0 missing), unmanaged still missing,
prerequisites Deploy needed, presentation wording, retry
emit/no-loop/still-failing.

## §42 v0.3.31 Play bypass + silent Convert now (live testing .30)

the user confirmed video was v0.3.30: two mods awaiting, Play launched
without converting, Convert now silent. Root cause single bug:
describeMods(api, null) fell back to first fallout34 profile in
state order. the user has sync-test profiles predating his main
profile; the FO3 test mod/the NV test mod enabled only in main, so Play pending
check and manual pipeline saw them disabled (pending=0), while
status board passed active profileId explicitly and showed
awaiting. Play needsWork=false -> launch; Convert now
nothing-pending -> outcome converted:0 with no UI surface.
Fixes: (1) describeMods defaults activeFallout34Profile.
(2) isFallout34Launch: bare/relative f4se_loader.exe/Fallout4.exe
while Fallout 34 active intercepted; explicit absolute path
outside dedicated copy still passes (main FO4 untouched).
(3) Start hook: pending-check error blocks+notifies; after deploy
recheck fresh pending; gate deploy-needed-only -> second deploy
(converts, lands output); halted/skipped/blocked/waiting/still-
awaiting blocks with playBlockReason notification + tab status,
never silent bypass. did-deploy auto-retry suppressed during
Play flow (hook owns retry). (4) convertNow wrapper for every
Convert-now entry point (both pages, mod-icons action, health
fix, notifications): logs click/outcome, already-running notice,
gate deploy-needed -> deploy first then pipeline, waiting/
nothing/halted/error all notification + tab status line.
(5) Status Next text: autoConvert on = Play converts/deploys
first and will not launch until complete; off = says so plainly;
extension version shown in Next box. Harness: Play gate
deploy-needed two-deploy launch, still-awaiting block+notice,
check-error block, bare-exe intercept, Convert now deploy-first/
nothing/waiting/error/already-running, describeMods active
profile, Next text both modes.

## §43 v0.3.32 — modconv source env (live testing .31)
Play intercepted correctly; the NV test mod modconv exit 1 'FalloutNV.esm not found in :' — convert_mod finds source Data via install record/F34_SOURCE(_DATA) env (INSTALLER-NOTES Q2), record held empty path under --out staging. Fix: always pass F34_SOURCE=<configured root>, F34_SOURCE_DATA=<root>/Data, preflight master exists with clear error, --f34 falls back to dedicated Data if base staging lacks Fallout34.esm. Queue continues past a failed mod, failures summarised after. ProcessCanceled/UserCanceled via Reflect.construct with data {kind:'process-canceled'}; halted-conversion deploy cancellation treated as pipeline outcome in Play (one notification). Converter stamp files in dedicated Data (F34/version.ini, _f34_stamp.txt, Fallout34_install.log) snapshot/restored around mod conversion to avoid External Changes dialog.

## §44 v0.3.32 repack — paste-over folder zip
design decision: zip should contain a folder he can paste over directly instead of
opening it to paste files. Layout changed extension/ ->
fallout34-support/ with the same 8 files (index.js/info.json directly
inside): Extract All, paste fallout34-support into
%AppData%\Vortex\plugins\ replacing existing, restart Vortex. Same
version 0.3.32, packaging only, no code change. package.sh added at
project root and is the canonical packager from here on.

## §45 v0.3.33 — modconv FO4 env, Open log, canceled shape (live testing .32)
Play intercepted, queue continued both mods, live log, launch blocked —
but both modconv failed FileNotFoundError Fallout4.esm at
<installer>\payload\game\Data\Fallout4.esm. the actual modconv logs
(modconv-work\fnv|fo3\modconv.log): crash in child argv
`build_plugin.py --jobs 1`, cwd payload\app, f34.ctx Ctx.__init__ ->
esm.load payload\game\Data\Fallout4.esm. Source Data + master were
correct (.32 env worked); the FO4 side defaulted relative to the
installer payload. Strings audit f34conv.exe 0.9.213: ctx globals
F34_ROOT/F34_FO4_DATA/game_root; DATA_ENV fo3->F34_FO3_DATA,
fnv->F34_FNV_DATA; F34_ROOT_FO3/NV source roots. Fix:
buildConvertModEnv also sets F34_FO4_DATA=<dedicated>\Data,
F34_ROOT=F34_INSTALL_DIR=<dedicated>, F34_ROOT_FO3/NV +
F34_FO3_DATA/F34_FNV_DATA; preflight Fallout4.esm exists in dedicated
Data with a clear error; spawn cwd = dedicated copy, never installer
folder. --f34 unchanged: folder holding Fallout34.esm (base staging,
per convert_mod help text). Same env for --check.
Open log: converter writes <work>/<game>/modconv.log, not
<work>/modconv.log; tailer + progress now use the per-game path with
candidates, Open log resolves newest existing, opens via Electron
shell.openPath -> util.opn -> Explorer /select, failure notification
names the path (never silent; the user .32 click did nothing, nothing in
%LocalAppData%\Temp\fallout34-vortex).
ProcessCanceled: construct with direct `new util.ProcessCanceled(msg)`
/ `new util.UserCanceled()` as Vortex's own code does
(util/CustomErrors), Reflect fallback, plain named error last;
isDeploymentCanceled also accepts data.kind. Goal: zero
unhandled/stack dialogs, one launch-blocked notification.
Notifications shortened (first line, <=160 chars); detail stays on
Conversion tab. External Changes file identified the user .32:
MCM\Settings\FallUI.ini, written by the game 23:41 —
correct answer Use newer file + Confirm; user settings are never
suppressed/restored by the extension. If it recurs every deploy,
that is Vortex deployment-vs-game-write churn to note, not a
conversion bug.

## §46 v0.3.34 — F4SE native identity root cause + Open log location (design decision 01:46/)

design decision: "for the love of god set a subagent to figure out why the
health check is still missidentifying f4se as missing."
Root cause, from Vortex source (health_check/checks/
modRequirementsCheck.ts): it is Vortex's NATIVE Nexus Mod
Requirements check (Suggestions), not our custom checks and not a
scriptExtender gameSupport detection (registerGame has no such
field; our F4SE tool/executable registration is fine — Play
launches via f4se_loader). The native check counts enabled mods
with source='nexus' + modId, but identity is a UID built from
attributes.downloadGame, falling back to the active game id
('fallout34'); a Nexus requirement's UID is built from the
requirement's game domain ('fallout4' for F4SE 42147, required by
Buffout/SSR/HighFPS). F4SE, reinstalled via the routed
archive installer, lost source/domainName/downloadGame;
v0.3.23/.27 repairNexusIdentity restored source/domainName/modId
but never downloadGame, so the installed UID stayed
fallout34-scoped, never matched, flagged missing forever, and
repair was an idempotent no-op. Only F4SE flagged because the
other required mods kept downloadGame='fallout4' from normal
Nexus installs. Fix: repair stamps downloadGame = Nexus domain
(fallout4/fallout3/newvegas) alongside source/domainName/modId;
arbitrary routed mods repair from our f34Origin stamp + existing
modId. Evidence-only, no invented ids.
Open log location (design decision, 01:48): button next to Open log on the
Conversion tab (the only Open log surface); same newest-log
resolution, Explorer/showItemInFolder selects the actual per-game
modconv-work\<fnv|fo3>\modconv.log or installer log; never
silent, failure notification names the path.

## §47 v0.3.35 — texconv/ffmpeg helper paths (live testing .34 logs)

NV the NV test mod: plugin WROTE TestModTerminal_FNV34.esp (519 records,
masters Fallout4/FalloutNV34, scripts 61), then crashed
build_plugin convert_world_maps -> conv_world world_map_texture ->
facegen _write_dds -> subprocess FileNotFoundError WinError 2.
FO3 the FO3 test mod: plugin wrote (430 records), meshes 20 ok18 partial2,
textures failed=3 same WinError 2, log ends at meshes report (no
completion line — exit code authoritative; texture failures inside
convert_assets are non-fatal, packing follows).
Diagnosis: helpers texconv.exe + ffmpeg.exe ship in
<installer>/payload/bin, not on PATH under our spawn; convert_mod
spawns them as bare names unless told. Strings audit f34conv.exe:
--texconv/--ffmpeg args + F34P_TEXCONV/F34P_FFMPEG env. Base
installer passes them; we never did. Fix: args + env + PATH
prepend (inherited PATH preserved) on every convert_mod spawn
incl. --check, so build_plugin.py children inherit. Partial
success reported accurately: describeConvertFailure names written
plugin + failed stage, partial output never installed; exit-0
texture failures logged as warnings with count.

## §48 v0.3.36 — documentation + anonymization

README rewritten as a full user-facing document (overview, every
feature, setup, usage, troubleshooting, limitations, FAQ; honest
beta status). All identifying marks removed project-wide: personal
names, usernames, machine/setup-specific paths, and personal test
narratives/dates replaced with generic wording; code defaults and
test fixtures use generic placeholder paths only. Third-party
attribution (Cobalt Mods) and public Nexus mod/file ids retained.
Version bumped because shipped code strings and info.json changed.

## §49 v0.3.37 — deep anonymization audit

Second-pass audit of project and shipped package: personal names/usernames, personal paths, named personal test mods, quoted personal speech, image metadata (PNG text chunks, JPEG EXIF), and package metadata/timestamps checked and cleaned. Package timestamps normalized; no archive comments or extra fields beyond standard Unix attributes.

## Production cleanup

README rewritten for end users (plain language, no internals). Extension
header comment refreshed, version/info made consistent, dead debug
markers checked (none present). Five independent anonymization/safety
scans run before any publication: name/AI wording variants,
paths/contact/date patterns, fresh zip contents and metadata, image
metadata/strings, and a full read-through of shipped text plus
secret-pattern search.


## §50 v0.3.39 — NVSS optional/recommended + options-only apply

Prerequisites tab has three sections: Required / Optional but
Recommended (Cobalt installer README list) / Community
Supported Mods (community-used/proven mods; source document
link pending). Both non-required catalogs share one data-row
shape so lists grow by adding rows. NVSS (Classic NV Skill
System, Fallout 4 Nexus 89337) is the first Community
Supported entry, never blocking:
not in dependency entries, gate, notifications, or Play checks.
Version pinned to exactly 2.25 with wrong-version warning; Fix
opens the files tab (no unverified file_id). Evidence (installer
community-plugin manifest): the Fallout 34 patch is community
plugin Plugin.nvss_patch (default off), built by the installer
into F34_NVSS.esp, needing NVSS plus Garden of Eden Papyrus
Script Extender, RobCo Patcher, Runtime Database, Perk
Conditions Framework (LevelUpMenuEx already required). It is not
present unless selected at conversion, and mod conversion never
applies it. Adding it later needs no full reconvert: install
NVSS 2.25 + needs, tick "NVSS patch", then Apply optional
components (installer --options-only into the base staging
folder, no conversion; options-only runs do not overwrite the
base conversion record). Caveat: --options-only with --out is
documented installer behaviour for optional components but has
not yet been live-proven through the extension.

## §51 v0.3.40 — community FO3 catalog from spreadsheet

Community conversion spreadsheet (Fallout 3 sheet, 204 mod rows;
no last-updated date in the sheet) structured into
COMMUNITY-MODS.md: all rows by category with mod/game/verified
marks, comments, counts, and an excluded/broken section (15
do-not-install / doesn't-work / broken / mod-converter-error /
crash-CTD rows; profile links omitted). Community Supported
Mods now lists 55 entries: NVSS (unchanged, 2.25 pin) plus 54
proven Fallout 3 rows — only Mod convert = X and Verified in
game = X with no warning comment (58 candidates; excluded for
CTDs, visual bugs, unable-to-pick-mission, and
only-works-with-full-convert). Game-convert-only rows excluded:
the extension converts via the mod converter. Rows are data in
COMMUNITY_SUPPORTED_FO3_MODS (fallout3 domain, modId only, no
file_id), rendered via buildCatalogEntries merged after the
NVSS row, sharing one catalogInstalledByModId scan with the
Cobalt optional catalog; section header shows the count and
source. Nothing blocks conversion/Play.

## §52 v0.3.41 — tab organisation (presentation only)

Fallout 34 tab is the single home for prerequisites, split into
collapsible subsections: Setup & paths, Required mods, Optional
but Recommended, Community Supported Mods, Optional components,
Conversion & deployment, Downloads & deployment, Tools & actions.
Sticky summary line shows Required/Optional/Community
present/total; subsection headers show present/total counts.
Required expands by default only while something is missing;
Optional/Community collapsed by default with a shared name
filter (filtering auto-opens them). Collapsed catalog subsections
render no rows (function children), so the 55-row community
catalog costs nothing until opened. Conversion tab no longer
duplicates the prerequisites table; it keeps status/queue/log/
percent/Open log/Open log location, gains Apply optional
components + View prerequisites buttons. No functionality or
logic changes: pipeline, Play intercept, gate, LOOT, profile
sync, detection/Fix, NVSS/options-only, routing untouched —
diff hunks confined to page rendering + version.

## §53 v0.3.42 — convert_mod argv + canceled-error shape

Live .41: Play intercepted, conversion failed instantly exit 2 —
convert_mod.py unrecognized arguments --texconv/--ffmpeg. Usage
is --mod/--check/--out/--game/--name/--work/--loose/--jobs/--f34
only; the .35 strings-audit flags belong to another installer
entry point. Removed from argv; texconv/ffmpeg helpers remain
available via F34P_TEXCONV/F34P_FFMPEG env + payload/bin PATH
prepend. Harness asserts exact argv with installer path set.

Canceled errors: live Error dialogs through .41 (ProcessCanceled
deployment halted stack; 'Class constructor ProcessCanceled
cannot be invoked without new', executable f4se_loader) despite
direct `new util.ProcessCanceled` / Reflect.construct. Vortex
source (shared errors/base) states error identity lives in
data.kind, not class prototype, because prototype identity does
not survive every boundary, and internal code checks .data.kind.
Extension now throws plain Errors carrying the VortexError wire
shape (name ProcessCanceled/UserCanceled, data.kind
process-canceled/user-canceled, isTransient false) and never
constructs the util classes. Play halted path sends no second
notification: pipeline conversion-failed notice is the one
surface, detail on Conversion tab.

## v0.3.43 Apply optional components respects state

Live .41: Apply ran immediately with nothing ticked and would
re-apply already-installed components. Now: none ticked = warning,
nothing runs; ticked-but-installed (evidence F34_* plugin in base
staging/dedicated Data, or recorded after a successful apply) =
skipped with status; mixed = confirmation dialog listing apply vs
skipped, only ticked-not-installed ids reach --options via
optionsOverride. Successful apply records appliedOptionalComponents.

## v0.3.44 Optional/community presence by evidence

Live: Optional but Recommended all showed Install although base
staging held F34Online.esp (installer option) etc. Catalog
presence was Nexus-identity only. Now verified plugin filename
globs (installer payload/known_mods/perks scan, live staging)
match against base staging, dedicated Data, and enabled mods'
staging roots (converted plugins): F34Online, Campsite, More
Grass, NoBlurOnHit, ReactorENBWaterPatch, Screen Flicker
Killer, TrueStormsFO4, Vivid Weathers, Cube Experimental
converted, Bounty System converted, NVSS plugin. Entries
without a known plugin filename rely on identity only — no
invented evidence. Identity map is domain-keyed
(downloadGame/domainName/origin) so cross-domain modId
collisions cannot false-match. Optional components evidence
gains F34Online/KARMA/ClassicPowerArmor/Workbenches.

## v0.3.45 Fallout 34 tab: installer setup/management only

Required mods and Optional but Recommended sections removed
from tab display (detection/gate/health logic unchanged; a
future collection system handles those lists). Tab keeps
Setup & paths/settings, Optional Components (clarified:
part of the installer, not Nexus mods, placed by initial
setup), Community Supported Mods as a Nexus-sourced resource
list, Conversion & deployment, Downloads & deployment,
Tools & actions. Summary: Community x/y, components ticked/
installed. Installer-only entries (Fallout 34 Online) are
classified as optional components only, never optional mods.
Conversion tab button relabelled View setup. UI only.

## v0.3.46 Check setup section + installed components ticked

Live: Optional components read "0 ticked · 5 installed" with
nothing ticked, and the setup summary notification pointed at
the Fallout 34 tab where no problem detail was printed.
Fixes (UI/state defaults only, pipeline untouched):
installed optional components (evidence files or recorded
applied list) render ticked automatically, labelled
(installed), checkbox disabled — Apply uses the effective
ticked set (user-ticked union installed) and still skips
installed, so detection never re-applies; unticking cannot
remove an installed component (guidance: disable its plugin
or reconvert without it). New Check setup subsection at the
very top of the Fallout 34 tab loads on open, prints status
line, every problem from collectSetupIssues grouped by
category as log lines with a followable fix instruction and
action button where applicable (Install required mods /
Convert now / Conversion tab), all-clear line when none,
and a Check setup button that re-runs and refreshes the
section. Summary notification names the first problem,
points at Fallout 34 tab > Check setup, and its action opens
the tab. prepareForModding returns its issues for the section.

## v0.3.47 Summary bar removed

Live: the sticky summary bar under the Fallout 34 tab heading
("Community x/y · Optional components N ticked / M installed")
was redundant with the subsection count labels. Removed the
bar element and its CSS entirely. Counts remain in the
Community Supported Mods and Optional components subsection
headers. UI only.

## v0.3.48 Awaiting originals: no false base-master flag

Live: Check setup printed "Missing master: Fallout3.esm —
required by Bounty System.esp" after a successful base
conversion and Capital Wasteland play. Post-conversion
validation flagged original base masters by their original
names even when the converted counterpart (Fallout34.esm /
FalloutNV34.esm) was deployable, and an awaiting arbitrary
FO3/FNV original (including a stray copy in dedicated Data)
was validated as an FO4 deployable — same class as the
v0.3.26 required-source fix, wider scope. Fixes:
validateConvertedMasters maps base masters to converted
names and satisfies them from the deployable set; awaiting
source originals are owned/excluded from dedicated-Data
validation (pending or staging-original), only converted
output (_F34/_FNV34 or recorded output) is validated;
future converted names of awaiting originals no longer
satisfy other plugins' masters. Genuine missing masters on
converted/FO4 plugins still block. Also the optional-
components "Re-applies..." notice replaced with short
instructions: tick, Apply, deploy; only newly ticked added.


## v0.3.49 Atomic conversion: no partial output deploys

Live: Bounty System_F34.esp and original Bounty System.esp both
enabled in dedicated load order. Diagnosis: scanDataPlugins only
excluded required-source originals, so any arbitrary FO3/FNV
original in dedicated Data entered load order/plugins.txt/LOOT;
pending detection also compared record sourceHash (originals)
against staging hash (converted files), so converted mods looked
pending forever. Fixes: complete-success records (complete +
exitCode 0) are the only deployable converted output; originals
and partial converted output are excluded from Data scan, load
order generation, plugins.txt and LOOT (header-master check
catches descriptor-less strays). Conversion is atomic: convert to
temp output, validate exit 0 + converted counterpart for every
original plugin + no original in output, only then swap staging
and record completion. On failure, temp/work converted artifacts
are purged, record removed, mod type returns to f34-pending;
original mod/source cache and modconv.log are kept. Existing
partial state (converted output without complete record, or
original+converted together) is purged at pipeline start:
staging restored from source cache, deployment-manifest-owned or
hardlink-proven Data original/partial files removed (unmanaged
files excluded, never deleted), stored load-order entries
stripped, mod reconverts cleanly on the same deploy/Play.

## Pending UI change (next build, do not build solely for this)
- Swap Fallout 34 tab subsection order: Optional components above Community Supported Mods.

## v0.3.50 — texconv env evidence, cancel conversion, section swap
- Live .49: Bigguns failed _write_dds WinError 2 despite F34P_* env + PATH.
  Evidence from f34conv.exe 0.9.213 strings (f34/paths.py): TEXCONV =
  env F34_TEXCONV or TOOLS_DIR/texconv.exe; TOOLS_DIR = env
  F34_TOOLS_DIR or <repo>/_tools (absent shipped; helpers payload/bin).
  F34P_* is installer-entry config mapping only. Now set F34_TEXCONV,
  F34_FFMPEG, F34_TOOLS_DIR + F34P_*; spawn env merge is
  case-insensitive (Path vs PATH duplicate could drop prepend);
  helper preflight before conversion, resolved paths logged.
- Cancel conversion button (Conversion tab + Fallout 34 tab while
  running): confirmation explains progress removed / reconvert,
  Don't show again persisted (cancelConfirmHidden). Kills process
  tree (taskkill /T /F), atomic purge via existing failure cleanup,
  queue stops, deployment halted as cancelled.
- Optional components section above Community Supported Mods.

## v0.3.51 — folder-named converted output counts
- Live logs: Bounty conversion wrote 'Bounty System v1.0.0 -
  Initial Release 27783 1.0_F34.esp' (converter names output after
  the mod folder, not 'Bounty System.esp'); atomic check expected
  predicted 'Bounty System_F34.esp', declared incomplete, purged.
- Counterpart detection: converted output = any new _F34/_FNV34
  plugin in output not in source; log 'wrote ..._F34.esp' parse
  preferred for ordering; record outputPlugins = actual filename(s),
  originalPlugins recorded (no suffix-strip derivation for
  folder-named output). Incomplete only when zero converted
  plugins. Original plugin copied into output is removed pre-install.
- Partial exclusion from converter input: live log 'loadorder:
  Bounty System_F34.esp skipped, masters not loaded' — partial
  converted plugin in staging/cache was fed back as a second mod
  plugin. Source-cache copy now strips _F34/_FNV34 plugins +
  same-stem archives before spawn; originals kept.
- Bigguns texconv env fix (.50) still untested live at build time.

## Future / Cobalt discussion
- Parallel mod conversion: ask Cobalt about installer support for converting multiple mods concurrently (isolated work dirs, FormID allocation safety); extension setting 1-4 (recommend 1) only after installer supports it.

## v0.3.52 — External Changes dialog auto-confirmed
- Live .51: after Bounty+Bigguns conversion, Vortex External
  Changes dialog (base 3 modified; Bigguns 2 + Bounty 1 source
  deleted). Sam ruling: prevent dialog, confirm in background.
- Evidence: dialog appeared after conversion within same deploy,
  so will-deploy handlers run before Vortex external-change check
  (externalChanges.ts: checkForExternalChanges -> dialog;
  applyFileActions drop/import/restore semantics mirrored).
- reconcileExternalChanges in will-deploy (also autoConvert off):
  scoped dedicated Data/root + holding targets, own gameId/staging
  manifests only, move deployment + merged entries untouched.
  Source deleted -> drop dest+entry (Save); dest deleted -> entry
  dropped, redeploy; hardlink-modified -> entry time updated;
  staging newer -> drop dest+entry; dest newer -> import into
  staging (Use newer), drop entry. Deployment then relinks
  converted output. No notification, log summary only.

## v0.3.53 — complete conversions never reconvert; canceled errors removed

Live .52: Bounty + Bigguns both converted successfully (.51 logs),
External Changes cancelled, .52 installed, Deploy said Bigguns
wasn't converted and reconverted; load order (42) missing both.
Conversion tab: Converted (1) Bounty; Bigguns Awaiting, state
'stale', plugin BiggunsTerminal_FNV34.esp converted 2:13PM.
Root cause: a stale ORIGINAL plugin in dedicated Data beside the
converted plugin counted as both-present partial evidence,
overriding the explicit complete record; partial cleanup purged
converted staging, deleted the record, returned mod to awaiting.
Fix: staging is conversion truth — only original+converted in
STAGING is partial. Data original is stale deployment: removed
when manifest-owned/hardlink-proven, otherwise excluded from
load order. Record lost but staging converted-only + BA2 =>
infer complete, rebuild record (recovered flag), never purge or
reconvert output-only staging. Complete mods left f34-pending
are retyped deployable in the pipeline so converted plugins
reach Data/load order.
Canceled errors: Play block still surfaced 'Failed to run tool /
Class constructor ProcessCanceled cannot be invoked without new,
executable f4se_loader' with plain wire-shape errors (.42).
Definitive: start hook never throws — blocked launch returns a
no-op executable (cmd.exe /c exit 0) after the one notification;
will-deploy never throws canceled — deployment proceeds with the
safe set only (pending mods holding-folder, partial/original
excluded, complete conversions deploy).
Health: native Suggestions (FOSE for converted FO3 mods,
ENB/Vivid Weathers optional) cannot be suppressed (Nexus-identity
keyed); added info health check annotating they do not apply
after conversion. Harness 182/182.

## v0.3.54 — links-deleted External Changes + empty-staging recovery
Live .53: Bigguns reconversion succeeded, Bounty deployed, but External Changes still appeared in 'Links were deleted' shape (converted esp+ba2); Save choice deleted staging files, mod folder empty/redundant. Root: dest-missing entries were dropped in will-deploy reconcile, but Vortex's external check can precede will-deploy. Fix: relink dest from staging (copy fallback), keep+retime entry so no change is visible whenever the check runs; reconcile also at gamemode-activated, pipeline start, convert install swap, did-deploy; manifest write fallback. Recovery: empty staging restored from convert-out/modconv-work output without reconversion; success purge now keeps convert-out as recovery copy. Redundant/suggestion annotation extended.

## Future design question (Sam 2026-12-15 14:49 EST)
- Required FO3/NV source mods currently converted by installer into Fallout 34 base mod. Goal: base mod contains only base games + installer optional components; required source mods converted in their own mod folders like regular mods. Research installer options to skip/exclude required source conversion, then extension converts them separately.
- Option: keep original files for converted user mods in 'Source Files' subfolder (source-cache already preserves them internally; surface as user option).

## v0.3.55 — prerequisite labels + Keep original files
Sam ruling 2026-12-15 14:56 EST. Prerequisite source-mod staging
folders get 'README - Installer Prerequisite.txt' (originals stay,
converted copy in base mod, do not delete; idempotent, pipeline).
New setting keepOriginalFiles (default on, Fallout 34 tab >
Conversion & deployment): converted user mods mirror preserved
source-cache into staging 'Source Files' subfolder; existing
converted mods backfilled in pipeline, awaiting mods untouched.
Excluded from deployment (Vortex file overrides + reconcile drops
deployed Source Files manifest entries/dest), load order, plugin
evidence, hashing, converter input (cache copy excludes it).
Option off removes subfolder + overrides; source cache retained
for reconversion. Installer left alone (no vanilla-only base).
Harness 184/184.

## v0.3.56 — empty source / carrier output is failure
Live .54/.55: source-cache lost original plugin in External
Changes delete chain; converter ran empty folder 1s, wrote empty
light carrier plugin +0 files/no archives, declared Conversion
complete. Fix: preflight converter input must contain original
plugin(s) or clear reinstall/redownload error, mod awaiting;
validateConvertedOutput rejects source-missing, no-plugin/
empty-carrier log, carrier-only stats (tiny plugin, no BA2/other
files); recovery rejects carrier-only convert-out; pipeline
invalidates already-declared carrier-only conversions with no
preserved original (purge carrier+convert-out, delete record,
f34-pending). Real output (archives/payload/preserved original)
never touched. Guidance: reinstall from Vortex Downloads archive
if present, else redownload, enable, deploy/convert. Harness
185/185.

## v0.3.57 — Convert mods automatically (default off, merged toggle)
Sam live 2026-12-15 15:02 EST: reinstall auto-started conversion;
build mod list first. Existing 'Convert automatically before
deploying' toggle merged/relabeled 'Convert mods automatically on
install / reinstall / enable' (one setting, install-time vs
deploy-time distinguished in label+help; two toggles would imply
Deploy/Play conversion can be disabled, which it must not).
Default off + one-time migration of stored old-default true.
Off: did-install-mod / profile enable arms one-shot suppression
(15s) for the auto-deploy that follows; that deploy lands safe set,
mods stay Awaiting, status explains Deploy/Play/Convert now.
Next manual Deploy converts (suppression consumed/expired);
Play/Convert now mark deploys explicit and always convert
(checkPlayPending no longer bypasses when off). On: previous
behaviour, every deploy converts. Harness 188/188.

## v0.3.58 — hover help on every setting/toggle/button
Plain-language tooltips (title) + help lines under toggles/selects
for users who do not know installer/plugin internals. Central
HELP_TEXTS; per-component help on all 14 optional components;
PathRow/ToggleRow/SelectRow render help; subsection headers,
catalog filter/Install/Fix, Check setup fix buttons, all Tools &
actions buttons, Nexus links, and every Conversion-tab button
(Convert/Retry, Apply, View setup, Open log/location, Cancel,
Back) carry titles. No behaviour change. Harness 189/189 incl.
source audit that every rendered button/control carries help.

## v0.3.59
- Converted staging root cleanup: original archives/plugins duplicating Source Files/source-cache removed, converted output kept.
- Live success 2026-12-15: Bigguns + Bounty converted/deployed, no External Changes dialog, Check setup pass. Bigguns LOOT position before CC ESLs valid (masters satisfied), left as sorted.

## v0.4.0 collection system test
- Manifest embedded in catalogs, generated per profile on gamemode-activated/profile-did-change, runtime OG/NG/AE auto-detected.
- Registered as collection mod (type collection, staging collection.json), disabled first registration per profile, never fought after.
- Required phase 0 across fallout4/fallout3/newvegas, optional phase 1. info.domainName fallout4 (no fallout34 Nexus domain).
- Sections NOT stripped until registration+install proven live.
- GitHub push v0.3.59 + README + HOW-IT-WORKS.md commit bb2c825906a92bf81ac83569c79b596a11d6903a.

## v0.4.1 collection schema fix
- Live v0.4.0: collection registered, Collections card + detail page rendered, Mods list EMPTY. Cause vs Vortex ICollection schema (validationCode/ICollection.validate.js): info.authorUrl required but omitted; pluginRules must be object {plugins,groups}, was []. Either invalidates manifest parse.
- Fix: authorUrl '', pluginRules object, drop non-schema summary/tools, omit fileId when unpinned (was 0), update existing collection mod version attribute. Manifest content change rewrites collection.json on registration. Harness schema assertions mirror validator required fields/types. 192/192.

## v0.4.2 collection polish
- Collection description: instructions, Cobalt Mods contents credit, Sam creation credit (authorized), author Sam.
- Collection image gameart.png (640x360 16:9, same art as managed game) copied beside collection.json, pictureUrl attribute set/refreshed.

## v0.4.3 all runtime collections (testing)
- Setting 'Show all runtime collections (testing)' default off. On registers OG/NG/AE testing collections beside main, distinct ids/names, correct pinned fileIds each, description warns wrong-runtime install may error, success = correct mod versions install.

## v0.4.4 collection detail attributes
- Live .4.3: tile image/revision ok, detail Revision 0, no instructions, Mods empty, author unknown. Cause: Vortex detail reads parsed manifest from mod attributes set by collections installer; create-mod bypassed it. Fix: collectionAttributes() sets collection manifest object, revisionNumber, author, description, installInstructions on create + every refresh; manifest force-rewritten each registration.

## v0.4.5 collection visibility restore
- Live .4.4: no collection in Collections tab. Cause: attributes.collection is a Vortex config object ({collectionConfig, installMode, includedTools, rule}), not the manifest; storing manifest there broke listing. Detail Mods list comes from dependency rules created by collections installer, instructions from attributes.installInstructions.
- Fix: never set attributes.collection; clear stale v0.4.4 manifest-shaped value on refresh; keep author/revisionNumber/description/installInstructions; attribute failures logged.

## v0.4.6 collection listing repair
- Live .4.5: collection mod present disabled in Mods, Collections tab empty. Cause: revisionNumber=1 with no collectionSlug/revisionId; Vortex StartPage.updateSorted calls getRevisionInfo(undefined, undefined, 1), rejection empties Added list. Local generated collections carry no revision attributes; repair clears revisionNumber/revisionId/collectionSlug/collectionId, sets editable=false + installTime, repairs type/state.
- Detail Mods list from dependency rules: collectionRules() requires (phase 0) / recommends (optional) with f34-collection-<domain>-<modId> tags, repo fileId when pinned, browse downloadHint. Synced idempotently, stale tags removed.
- v0.4.7: Vortex source check (CollectionPageView/index.tsx) Required column calc = isRequiredRule(rule) = type==='requires'; recommends yields false, table renders X for false. Sam live X on recommended is Vortex boolean rendering, not wrong rule type; filter correctly classified them Recommended. Real fix: rule sync now replaces changed rules (stale type could persist). Curated by reads attributes.uploader (CollectionOverview.tsx) — set 'Sam'. Revision stays blank/0: revisionNumber without collectionId/id emptied Added list live .4.5, no source-safe local value.

## v0.4.8 collection instructions plain language
- Sam live .4.7: collection instructions too technical (per-mod file/version detail, Open instructions rows). Rewrite collection-facing text only: description + installInstructions explain required (needed to work properly, install all; FO3/NV ones built into converted worlds) vs recommended (optional extras, works without them, pick what you like), short 5-step setup, Cobalt/Sam credits kept.
- Per-mod instructions now one plain why sentence each (COLLECTION_REQUIRED_WHY / COLLECTION_RECOMMENDED_WHY by catalog key, generic fallback). No file_id/runtime/version/archive/main-file wording in manifest description, installInstructions, mod instructions, or rule extra/downloadHint instructions (harness asserts). Exact-file guidance remains in Check setup / Install required mods.
- Harness 198/198.

## v0.4.9 no per-mod instructions
- Sam live .4.8: per-mod instruction list duplicates Mods tab. Removed manifest/rule per-mod instructions; one simple required-vs-recommended text + steps remains. Harness 198/198.

## v0.4.10 stale Check setup on game/profile switch
- Live .4.9 video: switching FO4 <-> Fallout 34, Check setup initially read 12 required mods missing (7 installer-blocking FO4 + 5 source), Deploy + Check setup all pass; collection detail/instructions/mods and load order correct.
- Cause: switch leaves deployment pending (files purged/not yet landed); FO4 entries already had deploy-needed state but Check setup printed them as missing lines, source mods had no profile state so undeployed = missing, page only scanned on mount, missing notification/health treated deploy-needed as missing, snapshot fingerprint ignored needToDeploy.
- Fix: requiredSourceModProfileStates (profile+staging evidence) -> source deploy-needed/disabled; Check setup collapses deploy-needed into one "Deployment pending" line with Deploy mods action; notifyMissingDependencies excludes deploy-needed; health message/fix by state; fingerprint includes needToDeploy; Fallout 34 page re-runs Check setup debounced on did-deploy/gamemode-activated/profile-did-change/did-purge (Vortex EVENTS.md: did-deploy after deployment, both profile+gamemode events fire on game swap) with snapshot invalidation + generation guard; did-deploy schedules prerequisite refresh. Harness 199/199.

## v0.4.11 online name in released credits
- Ruling: released code/docs use online name ShatterPro0f only. Collection manifest author, description/installInstructions credit, collection attributes author/uploader, and info.json author all ShatterPro0f; code comment updated. Standalone-name anonymization scan clean across extension, README, HOW-IT-WORKS, and packaged zip text files. Harness 200/200.

## v0.4.12 strict collection approval
- Live .4.11: OG/NG/AE testing collections all showed requirements met with NG versions installed; Version column showed installed, not required. Cause (Vortex source-checked testModReference.ts/isFuzzyVersion.ts/IMod.ts): collectionRules set versionMatch '*' on every rule; '*' is fuzzy, so testRef skips the repo fileId comparison and any file from the same mod page satisfies. Tags were also shared across runtimes (f34-collection-<domain>-<modId>), and a tag match returns true with no other attribute checked.
- Fix: tag unique per runtime + pinned file (f34-collection-<runtime>-<domain>-<modId>-<fileId|latest>); pinned rules carry exact versionMatch where verified (catalog exactVersion/exactVersionByRuntime) or none — both non-fuzzy, so testRef returns repo.fileId === installed fileId definitively; wrong version/file = unsatisfied = incomplete. Unpinned entries stay fuzzy-latest. Manifest entry version = exact pinned version or '' (placeholder 1.0.0 removed; transformCollection exact policy -> non-fuzzy versionMatch, '' -> undefined).
- Curated by: attributes author/uploader ShatterPro0f on main + all testing descriptors (harness); live screenshots pre-.4.11 refresh still showed old name, attribute refresh on registration rewrites it.
- Caveat: pinned rule needs installed mod attributes.fileId (identity repair stamps it from download record); a correct file installed with no fileId attribute reads unsatisfied until identity repair/reinstall. Unpinned nexus manifest entries (Buffout OG/AE, optional) still throw in transformCollection ("Invalid nexus repo specification") if Vortex transforms the manifest on install — pre-existing, install test will confirm.
- Harness 201/201, incl. testRef mirror: NG F4SE satisfies NG only.
- v0.4.13: pending collection rows 0.0.0/<Unknown User>, no download/info (live .4.12). Source-check transformCollection.collectionModToRule + CollectionPageView: pending Version = reference.versionMatch ?? '0.0.0'; Uploader reads installed attributes/revision only (local collection: Unknown until installed, no rule field feeds it); Nexus-source rules carry NO downloadHint (browse hint unshifts page-scrape lookup ahead of Nexus repo lookup in gatherDependenciesGraph, diverting Install from pinned file). Fix mirror Vortex shape: reference.gameId (newvegas->falloutnv), repo campaign 'collection', phase top-level, extra author/version/url/name, downloadHint only unpinned, manifest mod.author, exact versions filled (XDI/LevelUp/MCM runtime-named, DC 2.9.2, Street Lights 2.0).

## v0.4.14 pending-row uploader + direct download links
- Live .4.13: all four collections pending mods still no links, no author. .4.13 limitation claim was wrong. Vortex source (CollectionPageView/index.tsx modFromRule): pending row attributes = `{ fileSize, ...(rule.extra||{}), fileName: rule.extra?.name }`; Uploader customRenderer reads attributes.uploader (revision modFiles owner only as fallback for Nexus collections), sort calc reads attributes.author. extra.author alone never populated the renderer.
- Fix: rule.extra.uploader = author on every rule; manifest source.url + rule.extra.url = direct download page `?tab=files&file_id=<pinned>` (unpinned: files tab), mirroring collectionModToRule extra.url = mod.source.url (was missing in manifest, so extra.url was mod-page only); extra.phase mirrors Vortex shape. Recommended authors added verified from Nexus pages (fadingsignal, Sevenence, doodlum, Mangaclub, Wenderer, Xiphos); optional manifest entries now carry author too. Harness 203/203.

## v0.4.15 uploader links + pending detail data (all rows)

Live .4.14: authors showed, but clicking any uploader opened
nexusmods.com/users/undefined -- ALL rows, installed included.
Mechanism (Vortex source): CollectionModDetails builds the link
from local attributes.uploaderId; for a local collection the row
attributes are rule.extra spread verbatim for pending and
installed rows alike, and there is no remote revision to fall
back to. .4.14 carried the uploader name only. Same attributes
feed detail image (pictureUrl), description (shortDescription)
and version, which pending recommended rows lacked.

Fix: COLLECTION_MOD_DETAILS keyed domain:modId with verified
uploader account (often differs from free-text author: F4SE
ianpatt, Address Library/Buffout OG Fudgyduff, Backpacks
bmanzzs, XDI/MCM registrator2000, Buffout NG alandtse, Addictol
perchik71, ILO Sarge198, NVMIM SciRika, Street Lights SpeedyB64),
numeric uploaderId, uploaderAvatar/uploaderUrl, pictureUrl,
shortDescription, displayVersion for unpinned recommended
entries (matching stays fuzzy; Buffout OG/Addictol display
'latest', version unverified). Rule extra also carries modId +
gameId. Existing collections pick this up via rule-replace sync
(JSON diff). Name fixes: Killergrimm spelling; fallout4/99130
is "Upscaling" (Upscaling Custom is 108772).

Verified gaps, nothing invented: Xiphos (fallout3/566)
uploaderId not found -- that one link stays broken until the ID
is supplied; main picture unverified for SSR Fixes (110081),
Upscaling (99130), Street Lights (fallout3/8069); collection
Curated-by (ShatterPro0f) has no uploaderId in attributes, so
that link needs the account memberId too. Harness 204/204.

## v0.4.16 required-mod uploader data on installed rows

Live .4.15: recommended (pending) rows showed uploader avatars;
required rows did not get the same treatment in Sam's view.
Pending rows render from rule.extra (COLLECTION_MOD_DETAILS);
installed required rows render from the installed mod's own
attributes, which routed installs often lack uploader data in.
Fix: repairNexusIdentity also stamps the verified detail onto
installed mods matched by domain:modId -- uploader account/id/
avatar/url corrected to verified values, author/pictureUrl/
shortDescription filled only when missing (Nexus-provided or
user-edited values never overwritten), idempotent. Audit: every
required rule in all four collections carries uploader, numeric
uploaderId, avatar, profile link, summary, author, version and
direct download link; only SSR Fixes (110081) and Street Lights
(fallout3/8069) still lack a verified main picture (rechecked
2026-12-15, no header image found; nothing invented). Harness
205/205.

## v0.5.0 single collection, testing collections removed

Ruling (2026-12-15 21:36 EST): remove the testing collections;
original design restored -- each Fallout 4 game version gets its
own version of the collection, simply named "Fallout 34
Prerequisites", containing the correct mod versions for the
detected game version. Changes: showAllRuntimeCollections toggle,
its setting default and help text, and the OG/NG/AE side-by-side
descriptors are gone; collectionDescriptor(fo4Version) builds the
one descriptor (runtime auto-detected, strict exact-file matching,
authors/uploader data, direct download links and plain
instructions all retained from .4.12-.4.16). Manifest info.name
and collection attributes are the plain name with no runtime or
testing suffix. Fallout 34 tab section renamed Collection (test)
-> Collection, toggle row removed. Cleanup on registration
(removeLegacyTestingCollections, idempotent): exact legacy ids
"Fallout 34 Collection OG/NG/AE" removed only when recognisably
ours (collection type or f34Collection attribute) via
actions.removeMod or the documented remove-mod event; generated
staging folder deleted only when it holds nothing but
collection.json/gameart.png; "<profile>:<legacy id>" registration
records pruned (bare profile record kept); stored toggle setting
cleared. Referenced mods never touched. Harness 206/206 incl.
one-collection-per-version plain-name test and cleanup test
(generated staging deleted, user-file folder kept, unrecognised
legacy-id mod left alone, main collection never targeted).

## v0.5.1 Collection section removed from Fallout 34 tab

Ruling (2026-12-15 21:40 EST): remove the Collection
dropdown/section from the Fallout 34 tab entirely; the collection
lives in the Collections tab. The collapsible Collection
subsection and its default-open entry are gone; collection
generation/registration/cleanup untouched. Harness 207/207 incl.
source guard that no Collection subsection returns.

## v0.5.2 verified recommended pins, direct Nexus download

Live .5.1: Install on a recommended collection mod (Campsite)
opened Vortex's internal browse-for-download window with its
Attention page, instead of downloading straight from Nexus
like pinned required mods. Cause (Vortex source,
mod_management/util/dependencies.ts gatherDependenciesGraph):
unpinned entries carried downloadHint {mode:'browse'}, which
lookupDownloadHint resolves via browse-for-download before the
Nexus repo lookup. Pinned Nexus rules carry no downloadHint
and resolve through lookupModReference on repo fileId.
IModRepoId.fileId is required, so an unpinned Nexus rule has
no direct-download shape; the fix is verified pins.

Pinned from files-tab Mod manager download URLs verified
2026-12-15: Campsite 11734 file 238612 (1.0.4), True Storms
4472 file 413119 (2.0.4), Custom Vector Maps fallout3/566
file 33434 "In-Game Replacement - Monochrome" (3.0; an
"Alternate" monochrome 33637 also exists -- Cobalt's list
says only "Monochrome version", non-alternate chosen).
Manifest optional entries now carry fileId/exactVersion,
updatePolicy exact; rules strict, no browse hint.

Still unpinned (public files-tab fetch exposes no download
link; never guess a fileId): REACTOR 57321, Upscaling 99130
(three per-runtime main files OG/NG/AE -- needs per-runtime
pins), Vivid Weathers 15466, Weather Synergy merge 15908,
Buffout OG 47359, Addictol AE 84214 (1.9.0 uploaded
2026-12-15). Those keep the browse hint -- removing it
leaves Install with no download route -- until verified
file links are supplied. Harness 208/208.

## v0.5.3 supplied pins, all collection downloads direct

File links supplied 2026-12-15 pinned strict exact: REACTOR
57321 file 402523 (1.8.0), Vivid Weathers 15466 file 250910
(2.23), Weather Synergy merge 15908 file 259967 (1.11),
Upscaling 99130 per-runtime OG 378668 / NG 378666 / AE 378665
(1.1.1; manifest optional entries now resolve fileIdByRuntime),
Buffout OG 47359 file 284106 (1.28.6), Addictol AE 84214
file 425867 (1.9.0). Every collection entry is now pinned:
collectionRules carries no downloadHint at all (browse branch
removed), rules strict non-fuzzy with direct download-page
links, manifest updatePolicy exact. Install on any required
or recommended collection mod downloads the exact Nexus file
directly; Vortex's internal browse window is never used for
the collection. Harness 209/209.

- v0.5.4: Origin column in collection Mods list. CollectionPageView renders Table tableId="collection-mods" staticElements=mAttributes (Vortex source-checked); registerTableAttribute keyed by tableId, so Origin registered for collection-mods beside mods. Rule extra stamps f34Origin/f34OriginLabel per domain; calc reads extra (row attributes spread verbatim), fallback reference.gameId. Live render pending Sam test.
- v0.5.5: Origin column short labels FO3/NV/FO4/F34 (Mods + collection Mods lists) so values stay one line at default width; live screenshot showed 'Fallout New Vegas'/'Fallout 34' wrapping. ITableAttribute has no width field (Vortex source checked); noShrink:true added so column never narrows while scrolling. Long labels unchanged in load-order tables/prose. Harness 211/211.
- v0.5.6: loose-only FO3/FNV mods (live Custom Vector Maps, FO3 texture-only, no plugin; conversion failed 'original plugin missing', deployment halted — EDGE-CASES #16). Converter supports no-plugin mods (empty light carrier carrying archives); empty-source false success is carrier +0 files. Distinguish by asset payload: isLoosePayloadFile/loosePayloadFilesInDir (textures/meshes/sound/interface/scripts etc, dds/nif/wav/bsa/ba2; docs/FOMOD/Source Files excluded). Preflight fails only no-plugin AND no-payload. validateConvertedOutput: loose-only source passes with carrier+archive or asset-only output, fails carrier/no payload; plugin-bearing source still requires converted plugin; empty source still source-missing. Record looseOnly+sourcePayloadFiles; conversionState complete for explicit loose record with payload/archive/carrier staging, never inferred from payload alone; no fake original derived from carrier name; describeMods carries loosePayloadNames; Source Files sync/recovery/status handle asset-only. Harness 212/212.
- v0.5.7: loose-only bypass. Live .5.6 Custom Vector Maps deploy: converter report plugins [], archives [], files [], carrier _F34.esp +0 files — converter does not carry loose assets for no-plugin mods, validation failed, deployment halted. Fix: loose-only FO3/FNV mods bypass converter entirely in convertOneMod; original payload assets installed directly to staging via looseOnlyInstallPlan/installLooseOnlyAssets (normalizeArchiveFiles wrapper/Data strip, payload only, docs/FOMOD/Source Files/carrier excluded, atomic replaceDirWithCopy from convert-out), no carrier plugin, record complete looseOnly+looseBypass outputPlugins [], deployable mod type. pendingConversions: installer update never reconverts bypass; staging hash != recorded outputHash (mod update) re-pends, convertOneMod refreshes cache from changed staging. Harness 213/213.
- v0.5.8: loose bypass External Changes. Live .5.7 Custom Vector
Maps conversion complete, then External Changes 'Links were
deleted' 1 file. Cause: bypass staging swap replaced staging file
(new inode, same relPath); reconcile dropped deployed dest +
manifest entry (staging-newer branch), leaving Vortex check a
deleted link. Fix: reconcile relinks dest to new staging file and
restores manifest time on both names (staging-newer and dest-newer
import branches), entry kept; loose install + staging swap preserve
timestamps. Immediate user instruction for the live dialog: Revert
change (restore file) + Confirm -- never Save, which deletes the
staging file. Harness 214/214.
- v0.5.9: notification cleanup, native Vortex shape. Live .5.8
  routed-download toast printed the full archive filename
  (name/version/modId/timestamp/hash). Source-checked native
  Vortex (nexus_integration/util.ts, download_management/index.ts):
  short title ('Download finished' / 'File imported'), group
  'download-finished', message is just the name. Routed/import
  notices now mirror that: 'Installing into Fallout 34' /
  'Download finished', group download-finished, message
  cleanDownloadName (modInfo.name, else archive name with
  version/id/timestamp/hash tail stripped). Audit of every
  sendNotification: short plain titles/messages, name lists
  capped at 3 + 'and N more' (missing prerequisites/masters,
  optional components), issue fallback first item + count,
  no file paths (open-log), no plugin filenames (LOOT),
  no raw errors (import/routing failures are title + clean
  name, detail in log), reset/import counts only.
  shortNotificationText cap 160 -> 120. Harness 215/215.
- v0.5.10: collection Resume dead-button fix. Live .5.9:
  Collections -> Fallout 34 Prerequisites -> Resume did
  nothing; every member had to be installed manually.
  Source-checked (Vortex HEAD 87eb8e9): resume-collection ->
  InstallDriver.start() silently returns when
  collection.archiveId === undefined (query/start/startImpl
  all gate on it; editable/revision/status do not), and our
  locally generated collection mod carried no archiveId. A
  synthetic archiveId would unblock the driver but break
  Vortex's archiveId=>download-record invariant visibly, so
  registration now generates the real collection archive
  (collection.json + gameart.png, deterministic stored zip,
  rewritten only when bytes change) into the Fallout 34
  downloads folder as "Fallout 34 Prerequisites.zip" and
  registers a real download record via
  actions.addLocalDownload -- the action Vortex itself and
  its bundled import extensions dispatch for a local archive
  (native record shape: finished, game [fallout34],
  localPath, size=received, urls [], modInfo {}), then stamps
  modInfo name/game and the installed link.
  import-downloads rejected: copies into the active game's
  folder, prompts on replace, mints a fresh random id each
  time, posts "File imported" -- not idempotent. The mod's
  top-level archiveId is set at create-mod and repaired on
  existing collections via actions.setModArchiveId
  (SET_MOD_ARCHIVEID), so collections registered by earlier
  versions heal on next activation. Download id is stable:
  existing archiveId / existing record for the archive file
  (download-folder watcher adoption) / persisted
  collectionDownloadId / fixed id; runtime or extension
  changes rewrite the zip under the same id and refresh the
  record size via DOWNLOAD_PROGRESS. Unchanged registration
  dispatches nothing. No revision attributes added;
  Collections listing shape unchanged. Resume then runs the
  native series install from mod.rules: missing required
  mods download/install in phase order, recommends stay
  optional. Harness 216/216 (repair, record shape, zip
  entries, idempotence, runtime-change refresh, fresh
  create, watcher adoption). Live Resume click still needs
  verification on a real Vortex install.
- v0.5.10 (same build, prerequisite nesting): required FO3/FNV
  source mods (ATMOS/DC Interiors/Street Lights/ILO/Mesh
  Improvement, baked into base) nest staging contents under
  'Source Files' like converted mods' kept originals; staging root
  holds only that folder + prerequisite README, both
  file-overridden so nothing deploys loose (previously deployed
  loose into source Data). Migration idempotent on did-install /
  gamemode-activated / will-deploy (both conversion paths) /
  pipeline; rename preserves inode+timestamps, same-inode deployed
  links in source Data removed, deploymentManifestTargets now
  includes FO3/FNV Data (own gameId+stagingPath manifests only)
  and reconcile drops pre-nesting + README + Source Files entries
  before Vortex's external check — no External Changes dialog.
  Records/mod type/Nexus identity untouched. Evidence scan:
  describeMods merges nested evidence only for required-source
  matches (identity, source type, or nested glob — manual installs
  included), enrich carries nested headers for master resolution,
  requiredSourceModProfileStates evidence flag feeds
  buildDependencyEntries (present = installed+enabled+nested
  evidence, or plugin already in source Data unmanaged).
  Installer/converter still consume from source Data, so
  materializePrerequisiteSources hardlinks enabled nested files
  there only for runInstallerSilent/convertOneMod duration and
  removes exactly what it created; unmanaged collisions are left
  and never removed; disabled mods are not placed. Harness
  217/217 (fresh nesting, migration+manifest cleanup, prerequisite
  present, idempotent, materialise/remove, manual identification).
- v0.5.11: right-click entries removed from FO3/NV mods.
  'Fallout 34 conversion…' and 'Open converted folder'
  (mods-action-icons registrations) deleted at the user's
  request, along with the converted-info dialog only that
  menu opened and its isSourceMod condition helper.
  Conversion tab controls untouched. Harness 218/218
  (source guard: no mods-action-icons registration, no
  dialog, Conversion page + Convert now still present).
- v0.6.0: full uninstallation. New Tools & actions button
  'Uninstall Fallout 34 completely', distinct from Reset conversion
  / Remove management (which keep mods/downloads by design).
  Definition: every Fallout 34 trace except the installer folder
  and this extension (kept to set up again, e.g. fresh AE dedicated
  copy); dedicated folder emptied but kept; FO3/NV base folders
  swept of extension-placed files only. Source-checked Vortex
  HEAD 87eb8e9: remove-mods event undeploys + deletes staging +
  state; api.ext.removeDownload / remove-download deletes record
  + archive; profiles are state (actions.removeProfile) + folder
  userData/<gameId>/profiles/<id>; managed status derives from
  profiles; clearDiscoveredGame strips discovery path only (entry
  remains, no action deletes it); clearLastActiveProfile is not
  exported, so raw dispatch is best-effort and verification
  reports a surviving entry as a leftover. Native
  api.ext.unmanageGame rejected: unsuppressible second dialog,
  no downloads/discovery/dedicated/source sweep. Guards refuse
  when dedicated overlaps main FO4 / FO3 / NV / installer, lacks
  Fallout4.exe + Data\\Fallout4.esm evidence (already-empty is
  allowed for re-runs), or staging/downloads overlap dedicated /
  installer / main. Confirmation dialog lists the plan plus a
  must-tick checkbox. Order: evidence capture, purge (failure
  aborts before deleting), source sweep, remove-mods, downloads
  (dual-listed keep archive, listing removed), profiles, strip
  Fallout 34 lines from shared plugins.txt/loadorder.txt, delete
  holding/userData/work caches + plugins.txt backups, empty
  dedicated/staging/downloads, clear all persistent keys (known
  list + any present) + settings + discovery last, then verify
  state + disk + installer kept and show a report dialog.
  Shared Fallout 4 saves/config kept (indistinguishable from main
  install). Harness 220/220 (plan guards/selection, execute
  purge-first + verified clean on temp fs, source sweep evidence,
  unmanaged file survives, purge-failure abort). Live uninstall
  click still needs verification on a real Vortex install.
- v0.6.1: Optional components wording. Section description now
  states installed components are part of the base conversion and
  apply to every Fallout 34 profile, not chosen separately per
  profile. Removed the "N ticked · N installed" descriptor beside
  the section title and the "(installed)" label beside component
  names; installed rows still render ticked + disabled, Apply
  still skips them. README/HOW-IT-WORKS updated to match.
  Harness 221/221 (render guard: every-profile wording present,
  no descriptor, installed rows checked+disabled).
- v0.6.2: second-profile startup browse popup (live). New profile
  = all mods disabled; gamemode-activated force-enabled the base
  mod, whose dependency rules read unfulfilled for disabled mods,
  so Vortex opened browse-for-download for F4SE and the missing-
  prerequisites notification called installed mods missing. Fix:
  prerequisiteEnablePlan (required FO4 + source + collection +
  base, base last, staging-evidence gated); one-time prompt per
  profile (prerequisiteEnablePromptedProfiles persistent) to enable
  prerequisites + base; base never force-enabled while a required
  mod is disabled/missing; installMissingDependencies enables
  disabled entries and only emits install-dependencies for truly
  missing/wrong-variant; disabled-only notification titled
  "Prerequisites disabled" with Enable action. Entries carry
  modIds. Harness 222/222.
- v0.6.3: no popups on startup (live ruling). The v0.6.2 one-time
  enable-prerequisites dialog is removed; disabled prerequisites in
  a new/switched profile surface only as the "Prerequisites
  disabled" notification with an Enable action (prerequisites first,
  base last). reconcilePrerequisiteEnablement replaces
  maybePromptEnablePrerequisites; base still never force-enabled
  while a required mod is disabled/missing, so no browse window;
  genuinely missing prerequisites still use the missing-
  prerequisites notification. Notification signature sorted so
  reconcile + refresh dedupe instead of re-toasting. Legacy
  prerequisiteEnablePromptedProfiles default removed, key kept in
  the uninstall list for cleanup. README/HOW-IT-WORKS updated.
  Harness 222/222.
- v0.6.4: collection Resume duplicate variants (live second
  profile: Resume re-downloaded installed disabled members,
  creating F4SE 0.7.2 ()- / FallUI 2.2.1 (default)-). Normal
  Vortex reuses exact installed copies and enables them;
  disabled alone is not the cause. Source-checked HEAD 87eb8e9:
  InstallDriver matches all game mods via findModByRef;
  testModReference needs collection tag or source='nexus' +
  modId + exact fileId. Members installed outside the
  collection had no tag and routed installs lost source/fileId;
  identity repair read only modInfo.nexus.ids while Vortex
  reads meta.details / nexus.ids / ids. Fix: downloadNexusIds
  reads every documented shape; repair covers recommended
  members; stampCollectionMemberIdentity stamps tag + repaired
  identity on the preferred exact-evidence copy (exact pinned
  fileId, else exact version+modId+domain+name/archive
  evidence, never ambiguous-version Upscaling, wrong fileId
  definitive) and tags exact archives for reuse from disk.
  Runs on collection registration, mod-operation refresh and
  did-install; silent, no popup. Existing duplicate variants
  are not auto-deleted. Harness 223/223.
- v0.6.5: collection + base mod source 'other' (live screenshot:
  warning triangle in Version column on both generated rows,
  collection version showing stale 0.6.3). Locally generated
  mods carry no Nexus source; attributes.source='other' is the
  native non-Nexus source. Collection attributes refresh on
  registration already rewrites version to EXTENSION_VERSION;
  existing base mods get source stamped in ensureBaseMod.
  Harness 223/223.
- v0.6.6: uninstall scope correction (Sam: end with a clean
  Fallout 4 copy in the dedicated folder and the installer intact;
  v0.6.0 emptied the dedicated folder entirely, deleting the
  Fallout 4 copy too). Dedicated folder no longer in emptyDirs;
  new sweepDedicatedFolder removes Fallout 34 traces only:
  deployment-manifest destinations captured before purge (root +
  Data, leftovers after purge), Fallout34_Work (now an explicit
  deletePath even inside dedicated), installer logs, converted
  plugins/archives and converter reports by name, pruning folders
  emptied by the sweep. Known vanilla filenames (Fallout4.exe,
  launcher, steam_api64.dll, Fallout4.esm, DLC esms, vanilla BA2s)
  preserved even if a manifest lists them. Verification now
  requires Fallout4.exe + Data\\Fallout4.esm still present and no
  Fallout 34 artifacts/our deployment manifest left in dedicated
  root/Data. Dialog/help/README/HOW-IT-WORKS wording updated:
  kept = clean Fallout 4 copy + installer; setup again needs no
  fresh copy. Harness 223/223.
- v0.6.7: Tools & actions trimmed to two buttons (user ruling):
  Convert now, Sort with LOOT, Check setup, Install required
  mods, Import downloads, Launch Fallout 34 and Reset conversion
  removed from the list; the functions themselves stay where they
  already live (Check setup section, Conversion tab, Play,
  Prerequisites collection, notifications). Only Remove Fallout 34
  management and Uninstall Fallout 34 completely remain, and
  their wording now contrasts them explicitly (section
  description, hover help, both dialogs): Remove is the lighter
  option — purge, remove converted base/records/settings, restore
  FO3/NV originals, KEEP all mods/downloads/profiles; Uninstall
  deletes those too, leaving installer + clean Fallout 4 copy.
  README setup/troubleshooting no longer point at the removed
  Tools buttons. Harness 224/224 (render guard: removed labels
  absent, both remaining buttons + contrast wording present).
- v0.6.8: Tools & actions reduced to one button (user ruling):
  'Uninstall Fallout 34', with confirmation popup titled
  'Uninstall Fallout 34?'. Remove Fallout 34 management button
  removed (reset code remains unreachable, like Reset conversion);
  full uninstall unchanged — deletes Fallout 34 mods/downloads/
  profiles/records, sweeps dedicated folder leaving a clean
  Fallout 4 copy, installer kept. Section/hover/dialog wording and
  README/HOW-IT-WORKS updated; no Remove-vs-Uninstall contrast.
  Harness render guard: one button present, removed labels absent,
  popup title asserted.
- v0.6.9: uninstall stops managing (user ruling: Vortex should
  automatically stop managing Fallout 34 when uninstallation
  completes, completely clean fresh setup, root locations not
  remembered). Audit: profiles already deleted (managed status
  derives from them; deleting the last active profile switches
  the active game away) and settings/discovery path already
  cleared, but active game mode, manually-set location flag,
  suggested-path cache and verification of root settings were
  not covered, and ensureCollectionRegistration would recreate
  the collection mod + staging manifest on any later Fallout 34
  activation even with no profile. Fix: stopManagingFallout34
  (setNextProfile(undefined) if active profile is Fallout 34,
  clearDiscoveredGame, best-effort CLEAR_LAST_ACTIVE_PROFILE,
  guarded setGameMode(undefined), suggested-path cache dropped)
  called last from clearUninstallState; verification now flags
  discovery path, pathSetManually, gameMode.current still
  fallout34, active profile pointing at a deleted Fallout 34
  profile, and any non-blank root setting (dedicatedFo4Path,
  fo3Path, fnvPath, installerPath, workFolder);
  ensureCollectionRegistration no-ops 'not-managed' when no
  Fallout 34 profile exists (fresh setup creates a profile
  first, so real setup is never blocked). Plan/dialog/report/
  help/README/HOW-IT-WORKS wording: stops managing, root
  locations forgotten, clean Fallout 4 copy + installer kept.
  Harness 225/225 (stop-managing dispatches, verification
  leftovers, no-resurrection guard, execute test asserts active
  game + roots cleared). Live uninstall click still unverified.
- v0.6.10: uninstall completion fix (live uninstall: mods gone
  but profiles/roots remained, Fallout34_Work/cache and
  latest_successful_installer_fallout34.log survived in the
  dedicated folder). Causes addressed: single rmSync recursive
  aborting on read-only/locked cache files; profile deletion
  depending on one action creator with no state verification;
  roots rediscovered by path suggestions refilling the tab
  after stored settings were cleared; event handlers able to
  resurrect state after removal; roots cleared even on partial
  uninstall, leaving no way to re-run and finish. Fix:
  removePathRobust (bottom-up, clears read-only bits, per-entry
  independent, retry, verified gone) for delete paths, empty
  dirs and both sweeps; explicit dedicated Fallout34_Work +
  success-log delete paths whatever the work-folder setting;
  disk pass run twice with a settle wait (profile switch can
  recreate holding/user-data); profile deletion tries
  will-remove event, willRemoveProfile, removeProfile, raw
  REMOVE_PROFILE dispatches independently and verifies against
  state; stop-managing gains raw-dispatch fallbacks; roots/
  discovery forgotten only when everything else verifies
  clean, otherwise kept so Uninstall can be re-run to finish;
  post-clear retry of profiles/stop-managing/disk if the late
  profile switch undoes removal; uninstallCompleted flag
  guards refresh/gamemode/profile handlers against
  resurrection until a Fallout 34 profile exists again;
  getSettings offers no path suggestions while unmanaged
  (fresh setup creates a profile first, suggestions return).
  Harness 226/226 (read-only tree delete, profile fallback,
  unmanaged roots blank, explicit dedicated traces).

- v0.6.11: uninstall callback crash fix + Downloads log (live
  v0.6.10 uninstall: mods removed, then unrecoverable
  "callback is not a function"). Cause: remove-mods signature is
  (gameId, modIds, callback, options) — callback before options,
  like remove-mod(gameId, modId, callback) — but the extension
  passed options third and appended the callback fourth, so
  Vortex called the options object. Fix: emitWithCallback gains
  argsAfter, defaultRemoveMods emits callback third / options
  fourth, and every bare remove-mod emit now passes a callback.
  Uninstall logging: one file per attempt in the user's
  Downloads folder (Fallout34-uninstall-YYYYMMDD-HHMMSS.log),
  created on confirmation (or refusal), appended synchronously
  as each step completes so it survives a crash; records plan,
  paths, steps, completed actions, failures, verification
  leftovers and result. Report dialog names the log path.
  Harness 227/227 (callback arg order, no bare remove-mod emit,
  single Downloads log with plan/step/failure/result lines).

- v0.6.12: recommended collection mods enabled, never Ignore
  (live AE setup via Resume: no notice when installation moved
  from required to recommended mods, and every recommended mod
  sat at status Ignore). Vortex has no "optional but enabled by
  default" state: manifest optional:true / a recommends rule is
  exactly what defaults a collection row to Ignore and what
  Resume skips (optionals only surface in the review step).
  Fix: recommended mods install as required phase-1 mods
  (manifest optional:false, rule type requires, extra.optional
  false, extra.recommended true, phase 1 kept), so Resume
  downloads and enables them after the required phase-0 group.
  Fallout 34 still works without them; disable any later in
  Mods. Transition told in collection description +
  installInstructions and README/HOW-IT-WORKS: required first,
  Vortex deploys between the two groups, that deployment is the
  switch from required to recommended, recommended install and
  enable automatically. Rule sync replaces stale recommends
  rules on registration, so an existing collection picks this
  up without recreation. Harness 228/228 (all runtimes:
  no optional entries, all rules requires, recommended flag =
  phase 1, transition wording present).

- v0.6.13: base conversion gated behind explicit start (live AE
  setup: collection finalizing/deployment started conversion
  before recommended mods/mod list were finished; ruling:
  conversion must not start until setup is complete). Deploying
  -- collection phase switch, auto-deploy, manual Deploy -- never
  starts the first base conversion, even with collection +
  prerequisites complete, because the user may still be adding
  mods. Only Convert now (manual pipeline) or Play (explicit
  deploy) starts it. A plain deployment with base pending defers:
  deployment proceeds, no focus steal, one deduped notice, waiting
  state names collection members missing/disabled or, when ready,
  that Convert now is the start. Collection completeness is
  exact-member installed+enabled evidence (tag or exact
  file/version match). Deploy-needed auto-retry can never become
  the explicit start while base is pending. After the base exists,
  Deploy/Play/Convert now convert awaiting source mods as before.
  Harness 229/229.

- v0.6.14: recommended mods labelled Recommended, not
  Required (live AE: phase-1 extras rendered Required).
  Source-checked Vortex CollectionPageView: Required column
  calc is rule.type === 'requires', status Recommended only
  for recommends rules, and required toggle is binary
  auto-install vs optional-at-end prompt -- no optional-but-
  enabled-by-default state. Keeping phase install/enable
  therefore keeps manifest optional:false + requires phase 1.
  Fix label surface: rule extra.groupLabel/optional semantic,
  registered Group column on collection-mods (Required /
  Recommended, default visible), collection description +
  installInstructions and README/HOW-IT-WORKS explain Group
  column is true label and Vortex Required tick only means
  auto-install in phase. Rule sync replaces stale rules.

- v0.6.15: recommended mods properly tagged Recommended,
  Group column removed (ruling: native tag exists, use it;
  problem was status Ignore, not the tag). Source-checked
  Vortex HEAD 87eb8e9: transformCollection maps manifest
  optional:true to a recommends rule; CollectionItemStatus
  renders recommends + pending/downloaded as "Not installed",
  ignored only when rule.ignored===true
  (reconstructModStatus); InstallDriver defaults undecided
  optionals to skipped at session start and the review prompt
  clears ignored:false (installRecommended) -- that prompt
  froze live and returned the same screen, in part because
  our rule sync replaced rules wholesale and could wipe the
  persisted ignored:false selection. Fix: manifest
  optional:true phase 1, rules recommends + ignored:false,
  selectRecommendedCollectionRules re-selects any rule Vortex
  defaults to skipped (state watcher + registration +
  refresh) so the completion poll (driveSelectedOptionals)
  installs them at OPTIONAL_PHASE after required mods, status
  Not installed -> installing -> Enabled, never Ignore, no
  optional prompt. Rule sync preserves Vortex-written fields
  (extra.fileName, ignored selection) and drops stale
  groupLabel. Group column/function/registration deleted.

- v0.6.16: native optional-mods confirmation (ruling: stop
  after required mods and confirm optional mods, like any
  other Vortex collection; utilize the native feature).
  v0.6.15's auto-selection removed entirely:
  selectRecommendedCollectionRules, its state watcher,
  registration/refresh calls and export deleted. Generated
  recommends rules are undecided (no ignored flag), so status
  starts Not installed; InstallDriver installs required mods,
  then its review step shows the collection-complete popup
  (source-checked InstallFinishedDialog: optionals =
  recommends rules with no installed mod; Install optional
  mods -> installRecommended sets ignored:false and installs,
  No Thanks leaves them skipped). Ignore only after the user
  chooses No Thanks. Rule sync preserves ignored:true and
  Vortex-written extra fields and never churns an unchanged
  rule (wholesale replacement wiping the persisted
  ignored:false was the prompt freeze/loop); a stale
  ignored:false from v0.6.15 auto-selection is cleared to
  undecided at registration (profile/game activation, never
  during an install session) so the next Resume stops at the
  popup. Collection description/instructions, README and
  HOW-IT-WORKS describe the popup choice. Harness 230/230.

- v0.6.17: stale optional selection deselected, not cleared
  (live AE setup, Vortex 2.10.1): Addictol sat Download
  paused behind the free-user manual-download queue while
  recommended Campsite etc. still prompted 17-23 of 23
  before the collection-complete popup (7 optional mods)
  appeared. Cause: the install session began under
  v0.6.15 auto-selection (ignored:false persisted on the
  recommends rules); v0.6.16 cleared that to undecided at
  registration, but a resumed/paused session keeps its
  earlier selection and the dependency gather includes
  every recommends rule that is not ignored, so the
  optionals stayed queued ahead of the popup. Fix: rule
  sync resets a stale ignored:false on a recommends rule
  to ignored:true (deselected) -- the only state the
  gather reliably excludes. The native popup still lists
  every recommends rule with no installed mod, and
  Install optional mods re-selects them. Fresh generated
  rules remain undecided (Not installed); only previously
  selected rules read Ignored until the popup. A session
  already paused with optionals queued must be cancelled
  and resumed fresh. Addictol's pause was the manual
  download queue, not a pin error (84214 file 425867
  1.9.0); Download manually finished it.

- v0.6.18: optional-mods popup loop / finalizing hang
  (live AE setup): clicking Install optional mods appeared
  to loop the collection-complete popup with an Applying...
  spinner and no optional install beginning. Two causes:
  (1) Vortex disables the popup buttons while finalizing
  (InstallFinishedDialog: disabled={finalizing},
  "Finalizing installation - deploying mods and applying
  collection rules..."), so any will-deploy/did-deploy
  handler that never settles makes the click a no-op.
  Deploy handlers are now capped at 90s
  (withDeployTimeout): will-deploy only on the setup-phase
  deferral path (base pending, not explicit Convert now /
  Play -- a legitimately running conversion is never
  capped), did-deploy load-order/LOOT work always; on
  timeout deployment finalizes anyway and the work
  continues in the background. (2) v0.6.17's stale-selection
  reset flipped EVERY ignored:false on a recommends rule
  back to ignored:true at rule sync -- but ignored:false is
  exactly what the user's Install optional mods click
  writes (installRecommended), so an activation-triggered
  sync during the session undid the user's own selection.
  The reset is now a one-time migration
  (optionalSelectionResetV618, set on first sync after
  updating; activation precedes any Resume); afterwards
  ignored:false is preserved forever.

- v0.6.19: setup deployment fast path (live AE setup on
  v0.6.18: required Enabled, Campsite Not installed,
  "Downloading 558.7 MB / 558.7 MB, Waiting to install" after
  Install optional mods -- click registered, optional phase
  never started). Source-checked Vortex InstallManager:
  phase engine deploys between phases and blocks installs
  while deploying (isDeploying/deployedPhases walk); the
  optional phase is admitted only after the required phase's
  deployment settles, and installRecommended re-runs
  install-dependencies into that gate. Our will-deploy ran
  the full conversion pipeline scan (90s cap) and did-deploy
  LOOT/profile-file work (another 90s) on every setup
  deployment, holding the gate. Neither is needed before the
  base exists (conversion deferred to Convert now / Play,
  v0.6.13; load order recomputed then). Fix:
  setupPhaseDeployDecision -- base pending + non-explicit
  deploy takes a light synchronous pass only (reconcile,
  prerequisite nesting, pending typing, deferred waiting
  state) in will-deploy and returns immediately in
  did-deploy. Deployment settles in seconds, phase walk
  advances, native flow required -> collection-complete
  popup -> optional choice installs. Explicit Convert now /
  Play and post-base behaviour unchanged. Harness 232/232.

## v0.6.21
- Log-proven optional-flow root cause: recommended mods carried phase 1, so Vortex walked them as a regular install phase before the review popup (2026-12-16 log: Resume missing=1, MCM download, then all 7 recommended downloads; popup click later gathered count=0). Recommended manifest/rules now phase 0 with optional/recommends tag, held for native popup. Paused-optional matcher now reads repo mod/file ids.

## v0.6.22
- Approved diagnosis build. (1) Collection postprocess / setup
  deployment is setup-only from classification: will-deploy
  checks base-pending + non-explicit before the auto-convert
  decision, the setup pass only reconciles/nests/types pending
  (no deferred presentation, progress, or notification), and
  did-deploy skips the full prerequisite refresh during setup.
  Conversion pipeline entered only via Convert now / Play.
  (2) Optional-selection repair at the native popup boundary:
  required completion (did-install-dependencies, required
  members settled) arms review; the next native dependency
  pass for the collection (Install optional mods click) checks
  live recommends rules -- if still ignored (snapshot/live
  mismatch, .6.21 log count=0 twice), dispatch ignored:false
  for each, resync session members ignored->pending, cancel
  the empty pass via will-install-dependencies onCancel, and
  rerun the native gather once (loop-guarded per session).
  Initial Resume and No Thanks select nothing. (3) Diagnostic
  selection logging at registration, required-complete,
  recommendations-pass, after-repair, install-closed.
  Harness 234/234 incl. snapshot/live mismatch simulation.

## v0.6.23 — native optional pass + collection native audit

Source-verified Vortex 2.10.1 (tag 0514276) against Sam's
live .6.22 log. installRecommended() always worked: durable
recommends ignored:false, session pending. Session rule
copies staying ignored:true and recommendationsArg:false are
native/harmless (install-dependencies arg 4 is "silent").
installDependenciesImpl gathers requires only; selected
optionals are driven by pollAllPhasesComplete ->
driveSelectedOptionals. Dead end: all required installed =>
unfulfilled 0 => doInstallDependencies([]) creates no phase
state => poll resolves "Phase state cleared" before driving
optionals. Fix gives work back to Vortex: at popup boundary
(review reached, required all installed+enabled, selected
optionals pending) cancel empty pass, emit native
install-from-dependencies(collection, selectedRules, true,
profileId) — same call Collections UI installManually uses.
Removed .6.22 invented selection dispatch/session resync/
snapshot-mismatch logic. Harness 234/234 incl. Sam exact
logged state (7 optionals), Resume/No Thanks/loop guard/
native-poll boundaries.

Collection custom-vs-native audit: unavoidable custom =
runtime-pinned manifest generation, local archive+download
record, create-mod registration, rules generation (no Nexus
revision), cross-domain identity stamping, stale-selection
reset at registration, uploader/Origin extra (no revision
data), setup-only deploy classification (conversion gate),
popup-boundary native-pass hand-off above, paused-optional
resume watcher (candidate removal after live proof).
Native already: session/reconstruct, required gather+phase
engine, review popup, selection persistence, optional
download/install/enable, postprocess, Resume. Authored
recommends phase is irrelevant in 2.10.1 (rulePhase maps
recommends to OPTIONAL_PHASE 666); phase 0 kept as manifest
shape only.

## v0.6.24 — pre-popup optional hold

Live .6.23: popup click fixed (native hand-off worked,
first success), but all 7 recommended mods prompted BEFORE
the popup again. Log: registration reset recommends
ignored:true (16:16:27Z), yet Resume pass (16:17:03Z)
arrived durable ignored:false / session pending / review
not reached, so driveSelectedOptionals prompted them
during the required phase; skipping reset selection,
popup appeared, click re-selected and hand-off installed
prompts correctly. Fix at the last boundary before the
poll: will-install-dependencies pre-review required pass
deselects selected pending recommends (ignored !== true,
undecided included -- selectedOptionalRules counts it
selected) to durable ignored:true + session ignored,
required pass untouched/not cancelled. Review-ready
(popup click), own rerun, and native recommendations
passes never touched, so the .6.23 hand-off is preserved
verbatim. Diagnostic log gains preReviewHoldDecision.
Harness 235/235 incl. Sam exact .6.23 pre-popup state and
full Resume -> hold -> required-complete -> popup click
hand-off walk.

## v0.6.25 — NVSS Fix opens Optional components

Sam live: NVSS installed, row "Patch not applied", but Fix
opened the mod download page. The patch is an installer
optional component, not a download. buildOptionalEntries now
marks present-no-patch rows fixTarget=optional-components;
pure catalogRowAction decides the row button: that state ->
Fix opens the Optional components subsection on the Fallout 34
tab (openSections components=true, scrolls to
#f34-optional-components); Install (not-installed) and
wrong-version Fix keep the Nexus files-tab link; Present has
no button. Guidance text corrected to Optional components on
this tab. Harness 236/236 incl. all four NVSS states.

## Changelog / GitHub transparency rule (2026-12-16)
- Ruling: every major feature is pushed to GitHub with a changelog entry,
  for transparency. CHANGELOG.md (project root, pushed with README /
  HOW-IT-WORKS / extension) records each release; no major feature ships
  only as a local zip.
- v0.6.25 changelog prepared 2026-12-16 covering v0.4.0-v0.6.25 since the
  last push (v0.3.59, commit bb2c825, verified via GitHub list_commits:
  still HEAD). Push only once the AE conversion and play test complete;
  push set = README, HOW-IT-WORKS, CHANGELOG, extension/index.js,
  extension/info.json (+ images if supplied). Never working notes.

## Next-plugin corrections noted 2026-12-16 (AE full run)
- Hide installer CLI window; plugin shows same information.
- Mid-conversion mod download/install must not leave External Changes
  dialog for user; reconcile/suppress, preserve download/mod.
- External Changes dialog during load-order deploy (1 modified
  Fallout 34 file, 16:31 EST) must not appear unless absolutely
  necessary (Sam). Prevent/auto-reconcile files extension/deployment
  itself touched; user not interrupted.
- Optional-component prerequisites listed in Health Check as required
  when ticked (FO4/FO3/NV); Power armor -> Outcast Paintjob,
  NVSS patch -> NVSS + framework dependencies.
- Conversion warnings one at a time, replaced by next, expandable
  section listing all warnings during/after conversion.
- Suppress redundant warning for five prerequisite source mods nested
  Source Files.
- Preserve v0.6.23 popup hand-off, v0.6.24 pre-review hold,
  setup-only deploy, explicit Convert now/Play.
- Add a Refresh button to the Conversion tab (Sam, 2026-12-16
  20:46 EST).

## v0.6.26 build record (2026-12-16, local, NOT pushed)
- Hidden installer console via hidden cmd host (root launcher is GUI,
  payload console allocates own window otherwise); pipes preserved.
- External Changes: target-aware reconcile, base-mod dest-newer
  reverts to staging (never Use newer), diagnostic changes list,
  reconcile on did-install-mod/did-finish-download/activation/
  will-deploy. Dialog only for refchange per Vortex 2.10.1 source.
- Optional prerequisites conditional dependency entries + Health
  checks when ticked/applied: Power armor/Outcast, NVSS patch/NVSS
  2.25+Garden Eden+RobCo+Runtime Database+Perk Conditions
  (LevelUpMenuEx already required), Karma, Reactor ENB, F34Online
  (ids unknown, no invented links), Casino/Dead Money.
- Warnings latest-only + expandable all (cap 500). Refresh button
  Conversion tab. Split ESLs verified forced enabled/locked.
- Redundant: unique prerequisite marker deploys to holding folder.
- FallUI.ini preset after-rule, user rule respected.
- Upscaling unchanged in collection (flicker traced to it live;
  ruling: not ours to fix, no warning/removal).
- Harness 242/242 at build. Sam live test is verdict; push with
  changelog only after it passes.

## v0.6.27 build record (2026-12-16, local, NOT pushed)
- Supersedes untested v0.6.26 before live test (test once).
- MCM settings persistence (Sam 21:10 EST): Data\\MCM\\Settings\\*.ini
  are player-owned. Reconcile imports deployed settings into
  staging (Use newer outcome), dest wins regardless of mtime
  (fresh conversion default cannot overwrite player settings),
  staging-missing settings recreated from dest, identical content
  relinked. Non-settings base files still revert. Fresh install
  deploys shipped default. Tradeoff: mod-update default keys do
  not replace existing player settings (MCM defaults missing keys);
  settings shared across profiles via staging.
- F34Online prerequisites pinned: Fallsouls mod 29119 file
  379262, F4SE Menu Framework mod 105090 file 410383, direct
  download links in Health Check / Check setup.
- Harness 242/242 (extended assertions in existing checks).
  Sam live test is verdict; push with changelog only after pass.

## v0.6.28 build record (2026-12-16, local, NOT pushed)
- Sam insight 21:16 EST: optional components are installed as
  part of base game files, so prerequisites belong on the
  Fallout 34 base mod as dependency rules.
- optionalDependencyRules(selected): requires rules, tag
  reference fallout34-optional-<key> + browse downloadHint to
  exact pinned file where verified (F34Online Fallsouls
  29119/379262, F4SE Menu Framework 105090/410383), no
  reference.repo (fileId trap). Dead Money (modId 0, DLC in
  NV folder) excluded from rules, Health/Check entry only.
- syncOptionalDependencyRules: diff-sync, only own tagged
  requires rules, user after/before/conflicts rules untouched,
  ignored preserved, no churn on unchanged, evidence-only
  prerequisites (manual ENB) skipped to avoid false-missing.
  Selected = ticked union applied (matches dependencyEntries).
  Hooks: ensureBaseMod, tick toggle, Apply success/all-
  installed, gamemode-activated, profile-did-change,
  did-install-mod, conversion finish. Tag stamping for
  installed prerequisites; unfulfilled-rules handler now
  notifies for optional missing too; reset strip removes
  optional rules+tags; full uninstall removes base mod entry.
- Native Health Check page: check-nexus-mod-requirements
  fetches Nexus-declared requirements for enabled
  source=nexus mods only; base mod (source other, no Nexus
  modId) rules are NOT read by it, and custom checks are not
  rendered by the page. Rules surface natively in Mods
  dependencies + Install Dependencies + unfulfilled-rules
  notification funnel. Custom Health checks (33) stay.
- Base required mods already base-mod rules since v0.3.x
  (dependencyRules v4); no change, collection untouched.
- Harness 243/243. Sam live test is verdict; push with
  changelog only after pass.

## v0.6.29 build record (2026-12-16, local, NOT pushed)
- Sam live 21:35 EST screenshot: Install required mods opened
  custom dialog, wall of orange per-mod buttons (incl. ticked
  optional KARMA / F4SE Menu Framework / Fallsouls) over long
  deploy-needed text. "Looks disgusting, Should act the same
  way as when collections install."
- showRequiredModsDialog deleted. installRequiredMods(api):
  requiredModsActionPlan routes entries — missing FO4/optional
  -> emitAndAwait install-from-dependencies(BASE_MOD_ID, live
  requires rules for those entries, false, profileId), same
  native call Collections UI uses; rules synced first
  (syncOptionalDependencyRules + tag stamps), live rule objects
  passed (equality filter contract). Wrong variant -> native
  browse-for-download exact pinned file (tag rule versionMatch
  '*' reads fulfilled by wrong file). Pre-base / missing rule /
  native failure -> sequential browse prompts. Workshop OG
  extra file prompted too.
- Disabled -> enable (required/source via
  enablePrerequisitesInProfile excludeBase while installs
  pending, so base enable does not race a duplicate silent
  install; optional via modId lookup), then deploy.
  Deploy-needed only -> deploy, no download. Mixed missing +
  deploy-needed: install first, deploy after. Base re-enabled
  after installs if it was off.
- Source FO3/NV + Dead Money: one concise guidance
  notification, never blocks native flow, no dialog.
- Active collection session: no second native pass (collection
  required phase owns downloads; popup hand-off/pre-review
  hold untouched), concise notification instead. Explicit
  click only, no startup popup. Sam approved silent
  prerequisite install on base enable 21:28 EST; requires
  rules kept.
- Callers all native now: missing-prerequisites notification,
  setup summary, issue notification fallback, Check setup
  action, per-mod Health Check Fix (guidance only for
  source/DLC; deploy/enable states fixable). Stale dialog text
  removed from help/guidance/health descriptions.
- Harness 244/244 incl. plan routing, Sam mixed state (native
  rules incl. optional tags + pinned Fallsouls file, install
  before deploy, guidance, zero dialogs), deploy-only,
  disabled enable+deploy, wrong-variant browse,
  collection-active guard, pre-base browse, no-dialog source
  assertion. Sam live test is verdict; push with changelog
  only after pass.
- Deploy-state persistence (Sam 21:38 EST, same build):
  hardlinks/manifest persist close/open + paste-over update;
  detection is file-existence, intact = Present, no false
  prompt. Recurring manual Deploy traced to Vortex
  persistent needToDeploy flag (set by mod/rule/attribute
  changes, cleared only by deployment, not auto-applied on
  startup) plus our rule-sync churn: collection + optional
  sync merges dropped Vortex-augmented reference.idHint /
  extra.fileName, so every activation/profile switch
  remove+added rules and re-set the flag; extension update
  legitimately refreshes collection version attribute too.
  Profile switch purges outgoing + Vortex redeploys incoming;
  leftover flag after switch = same trap.
  Fix: mergeRulePreservingVortexFields in both syncs
  (unchanged = zero dispatches, harness with idHint/fileName
  injected); maybeAutoDeployPendingDeployment on startup /
  gamemode-activated / profile-did-change, delayed 2.5s +
  coalesced so Vortex's own switch deployment settles first,
  rechecks needToDeploy or deploy-needed entries, applies
  once deduped, guards collection session / conversion
  running / reset / unmanaged; did-deploy clears dedupe.
  Setup-only deploy while base pending, autoConvert-off
  deploy does not convert. Manifest truth never faked.
  Harness: restart intact = already-deployed no emit;
  leftover flag = one deploy + dedupe; absent files =
  deploy; collection-active = no interference.

## v0.6.30 build record (2026-12-16, local, NOT pushed)
- Live 21:43-21:47 EST: Load order Deploy Mods -> External
  Changes 1 file MCM\Settings\FallUI.ini, staged 12/16/2026
  3:32 PM, deployed 5/10/2022, Use newer default. Root cause:
  base type f34-base + FallUI default type deploy per-type with
  separate manifests, both own same dest; reconcile ping-ponged
  hardlink, first-processed entry refchange. Conflict rule
  cannot fix cross-type. Fix: ensureFallUiFileOverride
  setFileOverride(gameId, loserModId, merged absolute dest
  files[]) so loser copy never deploys (user FallUI-wins rule
  flips loser), dispatch only on change; reconcile cross-
  manifest duplicate dedupe (winner MCM=base, loser entry
  dropped, unchanged loser default never imported over base
  settings, player-written-through-loser still imports);
  hooks startup/profile-did-change/did-install/gamemode/
  did-deploy incl setup fast path. Legacy setFileOverride
  (path,false) no-op calls corrected to files[] shape.
- Live 21:46-21:48 EST: missing-masters notification install
  tried external download, cancelled three, notification never
  returned. Root cause dedupe signatures set on send, never
  cleared on act/cancel/failure; browse cancel opened external.
  Fix: dedupe only visible/unacted per profile, re-arm on
  action/install completion/activation/profile/startup/manual
  Check setup; installMissingMasters native browse prompts one
  by one exact pinned where known, unknown provider native
  prompt with guidance, never openExternal primary; cancel
  stops queue no browse fallback, failure/still-missing
  notification reason+Retry; installRequiredMods same rescan/
  cancel semantics; Check setup masters guidance + Install
  missing masters action, install-event listeners, collect
  failure retry line; masters not shadowed by prerequisites.
- Harness 248/248 incl Sam timestamps duplicate manifests,
  override idempotent, cancel-all-three masters + required,
  notification re-arm, no openExternal in master install.
  Sam live test verdict; push only after pass.

## v0.6.31 build record (2026-12-16, local, NOT pushed)
- Live 22:05 EST video (v0.6.30): Unresolved -> Install
  Dependencies -> KARMA / F4SE Menu Framework / Fallsouls each
  prompted browse-for-download "Attention: Vortex is about to
  open an external web page" (KARMA files tab no pin, Menu
  file_id=410383, Fallsouls file_id=379262); cancels re-armed
  Retry notification correctly. Sam: "its the wrong links? i
  gave you the correct ones didnt i" — links were correct;
  rule shape was wrong.
- Root cause source-verified (Vortex dependencies.ts
  gatherDependenciesGraph): browse downloadHint unshifts an
  external-page lookup ahead of Nexus repo lookup. Collection
  pinned rules carry reference.repo {modId,fileId} and NO
  downloadHint; base required (v0.3.x) + optional (v0.6.28)
  rules carried browse hint and no repo.
- Fix: dependencyRules v5 pinned repo for all 11 required
  (verified fileId per runtime, AE fallback unknown runtime),
  no hint; optional pinned repo where fileId verified
  (Fallsouls 29119/379262, F4SE Menu 105090/410383, REACTOR
  57321/402523 from recommended catalog), browse only where
  fileId unknown: KARMA 80425, Outcast 6962, NVSS 89337,
  Garden Eden 74160, RobCo 69798, Runtime Database 108394,
  Perk Conditions 109515 — exact file links needed, never
  invented. Tag fulfilment unchanged (referenceTags stamped).
- Migration: syncRequiredDependencyRules diff-sync by tag on
  every ensure + Install required mods; mergeRulePreserving
  VortexFields now drops downloadHint/stale repo when wanted
  has none, preserves idHint/fileName/ignored; unchanged =
  zero dispatches. Legacy browse shape kept for reset strip.
- Audit: Install required mods native path now repo-driven;
  browse fallback remains only wrong-variant / pre-base /
  unknown-fileId / unknown-provider missing master, where no
  pinned repo rule can exist. Collection flow untouched.
- Harness 249/249 incl F4SE Menu/Fallsouls repo shape,
  KARMA browse explicit, migration replace-then-kept, user
  rule untouched. Sam live test verdict; push only after pass.

## v0.6.32 build record (2026-12-16, local, NOT pushed)
- Sam 22:10 EST screenshot: our "Fallout 34: still missing
  KARMA, F4SE Menu Framework, Fallsouls — Retry install /
  View setup" stacked above Vortex native "Some mod
  dependencies are not fulfilled / More". Sam: "we dont need
  the top version of the notif, only the bottom".
- Audit: unfulfilled-rules handler claimed base mod
  (return true, suppressing native) and sent our missing-
  prerequisites notification; installRequiredMods rescan sent
  still-missing Retry. Both duplicate native for rule-covered
  prerequisites.
- Fix: handler never claims (return false), stamps tags only;
  notifyMissingDependencies filters nativeRuleCoveredDependency
  (kind fo4/optional, missing/disabled); install rescan
  notifies only uncovered entries. Native More -> Unresolved
  -> Install Dependencies sole surface; Check setup persistent.
- Not native-covered, ours kept: source FO3/NV mods (no base
  rule), Dead Money DLC (no rule), wrong-variant (rule reads
  fulfilled), disabled-prerequisite reconciliation entries
  with no rule kind while base off. Missing masters are not
  dependency rules, native does not cover; notification kept,
  retitled "missing masters still missing" so stacking with
  native dependencies notification reads distinctly.
- presentSetupIssues no longer suppresses other setup
  categories when only native-covered deps missing.
- Harness 250/250 incl cancel install no duplicate, handler
  no claim, mixed names only uncovered, masters re-arm.
  Sam live test verdict; push only after pass.

## v0.6.33 build record (2026-12-16, local, NOT pushed)
- Live 22:17 EST video v0.6.32: native notification sole
  surface (success); Unresolved lists KARMA / F4SE Menu
  Framework / Fallsouls; Install Dependencies closes dialog,
  nothing prompts; Install required mods prompts only F4SE
  Menu Framework 1/1, Skip/Cancel, Fallsouls+KARMA never.
- Root cause source-verified (Vortex dependencies.ts
  tagDuplicates/lookupFulfills): collateral fulfilment checks
  gameId/fileMD5/fileSize/logicalFileName/fileExpression/
  versionMatch only, ignores description/tag/repo modId, repo
  fileId only when versionMatch non-fuzzy. Our required +
  optional rules: versionMatch '*', no logicalFileName -> every
  lookup fulfilled every rule, gather kept one winner.
  Native path gathers ALL base rules, winner already-installed
  required mod -> success list empty, silent no-op. Our path
  gathered 3 optional, winner F4SE Menu Framework 1/1.
  Collection rules survive via exact versionMatch + fileId.
- Fix: reference.logicalFileName = mod name on dependencyRules
  + optionalDependencyRules (distinct discriminator; tag stamp
  still fulfils installed copies, tag returns before logical
  check in testModReference; repo lookup ignores it). KARMA
  stays browse explicit in same native pass (mixed repo+browse
  proven v0.6.30 prompts); no sequencing needed. Migration via
  existing diff-sync merge, unchanged then zero dispatches.
- Harness 251/251 incl exact Sam state: collateral simulation
  zero, one emit carrying all 3 rules, no duplicate notice.
  Sam live test verdict; push only after pass.

## v0.6.34 build record (2026-12-16, local, NOT pushed)
- Live proof v0.6.33 video+log 22:22-22:24 EST: native
  notification only; Unresolved lists KARMA/F4SE Menu/Fallsouls;
  Install Dependencies lists all 3; Install prompts all 3
  (KARMA Attention browse, Fallsouls+Menu Download manually/
  Skip); Skip advances. Log determined unfulfilled count 3
  03:20:54Z + 03:23:51Z, done installing dependencies after
  cancels. Fault: native notification does not return after
  cancel/skip-all (cancel changes no mods, rules-unfulfilled
  test loot-info-updated driven, no recheck trigger).
- Sam 22:24 EST: second confirmation popup unnecessary.
  Native path More -> Unresolved dialog -> Install
  Dependencies -> Install memo dialog (showMemoDialog,
  silent=false native installDependencies) before prompts.
  Our install-from-dependencies is silent=true (2.10.1
  InstallManager source), no memo.
- Fix claim mechanism: unfulfilled-rules handler returns
  true only for base mod with rule-covered missing entries,
  suppressing generic native notification; sole bottom
  notification titled "Some mod dependencies are not
  fulfilled", one Install dependencies action direct to
  installRequiredMods silent prompts. No duplicate.
  Re-arm: install rescan force, did-install-dependencies
  delayed recheck, notifyMissingDependencies on
  activation/profile/startup/manual refresh (base exists),
  dedupe signature while visible, clear+dismiss installed,
  collection session suppressed. Other mods unclaimed.
- KARMA pinned Sam link 22:26 EST 80425/file416526 repo
  shape no downloadHint, migration via diff-sync merge
  drops old browse hint. Remaining browse: Outcast 6962,
  NVSS 89337, Garden Eden 74160, RobCo 69798, Runtime
  Database 108394, Perk Conditions 109515.
- Harness 252/252 incl claim only base, dedupe, cancel-all
  re-arm once, installed clear, KARMA repo pin.
  Sam live test verdict; push only after pass.

## v0.6.35 build record (2026-12-16, local, NOT pushed)
- REGRESSION owned: Sam live video+log 22:28 EST v0.6.34
  both notifications stacked again (ours Install dependencies
  above Vortex native More); Sam: "regressed previous
  improvements". Claim did not suppress native.
- Root cause source-verified Vortex mod-dependency-manager
  checkRulesFulfilled: emitAndAwait unfulfilled-rules results
  consulted as result[0] only; another handler registered
  before ours returns false, our claim true ignored.
  Legitimate suppression unavailable to this extension.
- Fix restore v0.6.32 sole native notification: handler
  handleUnfulfilledRules stamps tags, always returns false,
  never sends ours for rule-covered prerequisites;
  notifyNativeDependencies/claim removed. After cancel/
  skip-all install rescan + did-install-dependencies trigger
  Vortex update-conflicts-and-rules recheck (in-flight
  dedupe, collection/base guards) so native notification
  returns. Native More -> Unresolved -> Install confirmation
  remains Vortex path (cannot bypass without duplicate);
  Check setup Install required mods direct to prompts.
- KARMA 80425/file416526 repo pin kept, all-three prompts
  kept. Harness 252/252 incl exactly one notification path,
  handler never claims/sends, recheck after cancel.
  Sam live test verdict; push only after pass.

## v0.6.36 build record (2026-12-16, local, NOT pushed)
- Sam live v0.6.35 pass 22:32 EST: single native notification,
  returns after cancel, all prompts native. "second popup
  still, everything else is perfect" 22:32; clarification
  22:33: "not the notification. after i click install on the
  notif it pops up a list of mods that need to be installed.
  i click install and a second popup asking the same thing
  happens"; 22:34: "get rid of yours and keep vortexs native
  one". Verified neither popup is ours in v0.6.35 (our dialogs:
  optional components, cancel conversion, reset/uninstall,
  import downloads; dependency path sends no our dialog and
  no duplicate notification). Do NOT dismiss/replace native
  notification; keep native notification + Unresolved mod-list.
- Second popup = Vortex InstallManager.showMemoDialog
  (2.10.1 source verified): native installDependencies
  silent=false; title Install Dependencies, bbcode
  {{modName}} requires..., checkbox Do this for all
  dependencies, Don't install/Install. No API/event/batch-
  context route available to extensions (remember context is
  Vortex-internal; claim suppression regressed v0.6.34).
- Fix scoped auto-confirm: store subscription matches memo
  exactly (type/title/bbcode marker/parameters.modName=
  Fallout 34/remember checkbox/action labels, Fallout 34
  active), resolves as Vortex closeDialog (DISMISS_MODAL_DIALOG
  + global.__dialogCallbacks[id] Install remember:false,
  callbacks global-shared per actions/notifications.ts).
  Synchronous on SHOW_MODAL_DIALOG dispatch, before render.
  Mismatch/uncertain/no callback: dialog left alone.
  Other mods/dialogs untouched; native notification never
  dismissed. Fragility: depends on Vortex dialog state shape,
  English title/checkbox text, global callbacks; Vortex
  update changing any fails safe to v0.6.35 behaviour.
- Harness 253/253 incl scoped match, other-mod/uncertain
  untouched, idempotent, no duplicate/claim code.
  Sam live test verdict; push only after pass.

## v0.6.37 build record (2026-12-16, local, NOT pushed)
- Sam live v0.6.36 22:38 EST video/screenshots/log
  vortex-1ac31691.log: native notification -> Unresolved
  list -> Install Dependencies -> second popup STILL
  (Install Dependencies / Fallout 34 requires... / Require
  Download & Install / Menu/Fallsouls/KARMA / Do this for
  all dependencies / Don't install/Install). Click Install,
  prompts Fallsouls then Menu, cancel, native notification
  returns. Log v0.6.36 active, missing opt-karma/opt-f4se-
  menu-framework/opt-fallsouls, no auto-confirm log line.
- Root cause 1 matcher: Vortex showMemoDialog bbcode via
  t('{{modName}} requires...',{replace:{modName:name}}),
  dispatched bbcode already substituted 'Fallout 34
  requires the following dependencies:<br/>[h4]Require
  Download & Install[/h4]...'; v0.6.36 required literal
  placeholder, never present. Actions in state are label
  strings (showDialog maps), title/type/checkbox/modName/
  session.notifications.dialogs location all correct.
- Root cause 2 timing: showDialog dispatches
  SHOW_MODAL_DIALOG before registering
  global.__dialogCallbacks[id]; synchronous subscriber
  sees exact dialog, no callback, fail-safe return, no
  later dispatch retries. Fix deferred one-tick rescan
  when exact match but callback missing (once per id).
- Fix matcher accepts substituted exact bbcode (placeholder
  retained), dependencyMemoMismatchReasons + near-match
  diagnostic log once per dialog id with reasons/modName,
  no spam. Harness actual dispatched shape + async
  callback-after-dispatch retry. 254/254.
- Preserved single native notification, mod list kept,
  downloads/KARMA pin, return after cancel, other dialogs
  untouched fail-safe. Sam live test verdict; push only
  after pass.

## v0.7.0 build record (2026-12-16, local, NOT pushed)
- Collection Creation Implementation (was Upcoming in v0.6.37
  changelog; moved to implemented in v0.7.0 entry, Upcoming
  section removed). General player create/export/import, per
  ruling: collections carry ORIGINAL base/source mods only
  (FO3/FNV/FO4 originals, exact Nexus files where known), never
  converted outputs or base files. Excluded: base mod,
  collection mods, disabled mods, duplicates, and ALL universal
  prerequisites (11 required FO4 + FO3/NV source prerequisites,
  assumed present like Fallout 4 itself). Instructions state
  Fallout 34 + Prerequisites assumed installed first; recipient
  Vortex converts FO3/NV originals locally.
- Native Vortex 2.10.1 creation unusable here (includes
  prerequisites/base, no local export UI, Nexus upload domain
  fallout34 invalid, no plugin/load-order capture), so slice is
  a Fallout 34 tab Collections subsection: name/author/
  description inputs, capture preview (enabled eligible mods,
  origin, identity status exact-file vs mod-only-latest,
  required/recommended toggle default required), excluded list
  with plain reasons (unknown identity flagged, never invented),
  Create & export writes sanitized timestamped zip
  (collection.json root + gameart.png if available) to user
  Downloads, notification carries full path. Author field
  defaults empty -> 'Fallout 34 player' (creator-entered name
  wins; extension author never stamped on player collections).
- Decision: optional-component prerequisites are NOT universal.
  Included as normal required entries when enabled (toggle
  forced required in preview) because recipient needs them for
  ticked components; optionalComponents recorded in manifest
  fallout34 block and ticked for recipient on import (Apply
  stays recipient's explicit installer action).
- Manifest: info domainName fallout4 (Prerequisites precedent),
  gameVersions from detected runtime, mods via
  collectionModEntry phase 0, modRules = user
  before/after/conflicts translated to portable Nexus
  references (extension-managed tags filtered, unknown targets
  dropped), plugins [] + pluginRules {plugins:[],groups:[]},
  collectionConfig {recommendNewProfile:true,
  referenceTagScheme:'v1'}, fallout34 {version:1, runtimeKey,
  optionalComponents, plugins:[{name,enabled}]} from stored
  load order filtered to included mods, converted plugin names
  as-is.
- Import: path input + Import button; STORE/DEFLATE zip reader
  (central directory, CRC verified, names never written to
  disk) or bare collection.json; validation with plain errors;
  registers distinct collection mod (unique id, staging
  collection.json + gameart, archive/download record for Resume
  reusing Prerequisites patterns, generic rules in own
  f34-user-collection-* namespace, attributes source other /
  editable false, no revision attrs), disabled in active
  profile on first import; recipient installs via native
  Collections tab flow. Exact installed copies stamped via
  generalized stampCollectionMemberIdentity (membersIn) so
  Resume reuses them. Load order + optionalComponents +
  modRules in persistent userCollectionPending, applied once
  (markers; rules retry until source mod exists) on import and
  activation (ensureCollectionRegistration), load order via
  mergeStoredLoadOrder (imported relative order in existing
  slots, new plugins appended; fresh profile = creator order).
  Manual reorder/untick after import never fought.
- Pure capture/manifest/zip/register functions exported __test.
  Harness 261/261 (254 preserved + 7): capture exclusions,
  optional prereq forced required, required/recommended,
  load order, manifest shape/pins/instructions, export->import
  round trip equal (STORE/DEFLATE/bare json), merge, register
  distinct/tags/archive/pending/disabled/re-import idempotent,
  live export to Downloads, Collections subsection render.
  NOT live-tested in Vortex; NOT pushed. Retest: create from a
  real profile (check preview exclusions), export, import into
  a second profile/machine, Collections Resume install incl.
  recommended popup, FO3/NV conversion after download, load
  order + optional ticks landed, exact-copy reuse.

## v0.7.1 correction (2026-12-16, local, NOT pushed)
- Sam ruling: optional-component prerequisites are left out of
  player collections entirely; no mods forced onto someone's
  collection. Only base-game requirements exclusion was asked.
  Capture excludes any mod matching an optional-component
  prerequisite identity (reason optional-prerequisite, plain
  preview detail), regardless of ticked/applied components.
  Manifest records no optionalComponents; import ticks none
  (old manifests' field ignored, pending stored empty);
  instructions state nothing forced. Creator required/
  recommended toggles are the only forcing. Universal
  prerequisites + base mod exclusion unchanged. Harness
  261/261: fixture KARMA ticked component -> excluded, manifest
  3 mods, no optionalComponents, pending [], no optionsSelected
  dispatch. NOT live-tested; NOT pushed.

## v0.7.2 original artwork (2026-12-17, local, NOT pushed)
- Sam ruling: generate our own images so we are not using
  anybody else's content, AI-generated or not; what Axiom
  produces for him, he owns. Replaced all five extension
  images with original generated art: gameart.jpg 1080x1620,
  gameart.png 640x360, icon.png/f4se.png/installer.png
  256x256. Theme: three wastelands merging (generic ruined
  dome, desert neon, harbor), teal/orange, 34 emblem, no
  franchise logos/characters/screenshots/text. Sources in
  assets-src/generated-2026-12-17/. Art-only bump from
  v0.7.1. NOT pushed; Sam approves art before GitHub upload.
## v0.7.2 identity recovery (2026-12-17, local, NOT pushed)
- Sam insight: Nexus links should always be known for collection
  creation — creators downloaded from Nexus and all source files
  are still present in subfolders. Audit: capture only read mod
  attributes + the archiveId-linked download record, so stripped
  attributes / lost archiveId / converted mods read unknown even
  though evidence sat on disk.
- Recovery chain (recoverUserCollectionIdentity), preview shows
  identitySourceLabel per mod: (1) mod attributes + explicit
  Nexus/nxm URLs; (2) linked download record, every id shape
  Vortex reads (meta.details / nexus.ids / ids / flat) + URLs;
  (3) uniquely associated unlinked download record (modInfo
  installed pointer to this local mod, or exact archive stem ==
  installationPath/id); (4) staging + 'Source Files' evidence
  scan (bounded, cached): meta.ini, *.meta, fomod/info.xml,
  meta/info xml/json — explicit ids, one distinct Nexus URL,
  installationFile archive name, plus archive files kept in the
  folder by name; matching archive/.meta in Vortex download
  folders (folder proves domain, .meta can prove file);
  (5) unambiguous Nexus archive filename (Name-<modId>-<version
  segments>[-timestamp[-hash]]; exactly one 3+ digit candidate,
  no other 3+ digit number in the name) — mod id only, exports
  latest, file id never invented from a filename.
- Never guessed: attributes vs linked download conflict,
  same-tier conflicts, several distinct mod URLs in one meta
  file (requirements list), ambiguous filenames, filename mod
  id with no domain evidence (converted-plugin origin fo4 does
  not count as domain evidence). Weaker ambiguous/conflicting
  evidence never vetoes proven identity; it only fills missing
  domain/file when it agrees. Conflicting file ids for a proven
  mod drop to latest. Still unknown: manual/non-Nexus installs
  with no record/meta/archive name, renamed archives, mod ids
  under 100 in a filename alone, date-versioned filenames.
- Capture wrapper scans evidence only for enabled mods whose
  identity or exact file is still missing (preview/export), so
  exact-file mods pay no scan. Harness 263/263 (261 + 2):
  converted mod identity only in download record, associated
  record, archive filename only, Source Files evidence,
  ambiguous filename, domainless filename, authoritative
  conflict, file-id conflict -> latest, truly unknown excluded,
  Source Files FOMOD/meta + download .meta scan on real dirs.
  NOT live-tested; NOT pushed (v0.7.2 text push still waits for
  Sam's collection-creation live test).

## v0.7.3 native Workshop collection creation (2026-12-17, local, NOT pushed)
- Sam ruling: collection creation as close to the native
  process as possible, only add features when Vortex cannot
  handle it natively. Pattern correction, standing rule:
  audit the existing Vortex feature first and add Fallout 34
  functionality to it; a custom surface only when the audit
  proves the native one cannot be made correct, shown before
  building. The v0.7.0-v0.7.2 custom capture preview/toggles/
  Create & export UI is retired/removed.
- Native (Vortex 2.10.1 Workshop, source-checked): create from
  profile/empty/quick, edit page mods (required/optional,
  phases, version policy exact/latest/prefer, install mode),
  mod rules, file overrides, instructions, Add/Remove to
  Collection from Mods tab, clone installed collection into
  Workshop, profile-linked update.
- Added only for proven native gaps: (1) no create/add
  exclusion filter hook -> sanitizeWorkshopCollections watcher
  (state change + startup/profile/game activation, coalesced)
  strips base/universal-prerequisite/optional-prerequisite/
  nested-collection requires/recommends rules from editable
  fallout34 collections (Prerequisites collection editable
  false, untouched), plain notification removed/why deduped
  per signature, stamps assumed-prerequisites instructions +
  original gameart.png + f34Workshop only where absent;
  (2) no fallout34 load-order game support ->
  registerCollectionFeature('fallout34', generate, parse,
  clone, 'Fallout 34', condition, editComponent): generate
  plugin load order filtered to included non-prerequisite mods
  + runtime metadata, parse applies once via pending state,
  clone carries pending state; callbacks extract arguments
  defensively across Vortex signature variation; edit tab is
  only local Export/Import + explanation; (3) native export
  deduceSource hard-fails weak identity -> existing identity
  recovery chain over Workshop-selected mods + pre-stamping
  source/domainName/downloadGame/modId/fileId, unknown/
  unresolved excluded with notification, never guessed;
  (4) Nexus-upload-only sharing, no fallout34 domain, no local
  export/import -> Export collection file action
  (mods-action-icons + likely collection groups, editable
  condition) and Workshop edit tab export from the Workshop
  collection's own rules (resolve local target by id/idHint/
  logicalFileName, tag, repo identity, unique name; preserve
  required/recommended, phase, version policy; manifest/
  identity/load-order/rules machinery reused) to Downloads
  zip; minimal Import remains Fallout 34 tab + Workshop tab,
  registers editable=true Workshop collection (cloneable/
  editable), archive/download record, disabled first import,
  native Resume install. Upload button remains visible and
  will fail on domain: unavoidable upstream, steered away in
  UI/docs.
- Capture now Workshop-selected only (selected map; selected
  disabled mods carried, unselected ignored, forbidden/
  unknown excluded plainly). Prerequisites collection, popup
  flow, dependency flow, original art, identity recovery
  preserved. Harness 263/263 incl. Workshop create-from-
  profile strip -> export -> import round trip, feature
  generate/parse/clone, UI no custom creator. NOT live-tested;
  NOT pushed. Retest: Workshop create from profile (strip
  notification, entries gone), edit required/recommended/
  phase, Export collection file, import second profile,
  Workshop clone/edit, Collections Resume install incl.
  recommended popup + FO3/NV local conversion, load order,
  Upload button caveat.

## v0.7.4 collection setup wizard (2026-12-17, local, NOT pushed)
- Sam approved build 2026-12-17. Native-first audit: Workshop
  Create has no extension hook for a fourth option. Sparse
  vortex-src clone has no collections extension (only
  health_check/mod_management/nexus_integration), so this rests
  on the recorded v2.10.1 source-check above (create from
  profile/empty/quick, no exclusion filter, Nexus-upload-only
  sharing) plus present APIs registerAction / showDialog
  (input/checkboxes/choices shapes source-checked in sparse
  clone: InstallManager variant dialog, eventHandlers choices)
  / registerCollectionFeature. Native three options untouched.
  Closest native surfaces used: Create with Fallout 34 wizard
  button on Fallout 34 tab > Collections and Workshop Fallout
  34 edit tab, plus registerAction into collection-actions/
  collections-actions/collection-icons groups (guarded, same
  pattern as Export action; group existence unverified live).
- Wizard = showDialog steps, last step creates directly (no
  confirmation step, Sam rejected it): (1) name/author/
  description + exclude base+Prerequisites ON, exclude
  optional-component prerequisites ON, exclude disabled ON,
  exclude other collections ON; (2) include FO3/NV/FO4 ON,
  recommended-default OFF (required default),
  exact-versions-only ON, carry load order ON, carry mod
  rules ON; (3) instructions template (assumed-prerequisites
  default / custom / blank) + custom text + original gameart
  ON (off = no art); (4) only when unknown/non-Nexus mods
  exist: each listed by name with URL/instructions/mode
  (browse/direct/manual) inputs, homepage prefill, blank =
  left out and named in result notification. Back/Cancel on
  every step. Per-mod required/recommended/phase/version
  policy stays native Workshop edit page; Workshop edits win
  over wizard defaults at export (capture wizardMode create
  vs export).
- Creator choices stored: rules (requires/recommends, phase,
  extra.updatePolicy + source.updatePolicy, versionMatch),
  collection attributes f34Wizard/f34WizardSettings,
  persistent collectionWizardSettings (last used + external
  entries) and collectionWizardByCollection, manifest
  fallout34.wizard. Sanitize watcher respects exclusion
  exemptions + custom/blank template + art none for wizard
  collections; plain native collections stripped exactly as
  v0.7.3. Fresh rules never set ignored; re-import preserves
  recipient ignored choice. No forced mods: turning an
  exclusion off is creator choice, stored and respected.
  Base mod / other collections with exclusion off travel only
  as creator-supplied external entries (no download identity
  exists for them); prerequisites/optional prerequisites/
  disabled included as normal Nexus entries.
- Non-Nexus: manifest source {type browse|direct|manual, url,
  instructions} + mod.instructions + logicalFileName; rule
  downloadHint {mode,url,instructions} (native IDownloadHint,
  sparse-clone source-checked: direct downloads URL, browse/
  manual-with-url browseForDownload, manual without URL
  ProcessCanceled with instructions), extra.source/
  instructions/f34ExternalSource, external tag namespace.
  Capture externalEntries/selection.external; Workshop
  selection reads downloadHint/extra.source (explicit external
  mode only — a Nexus source URL is never mistaken for browse,
  harness-caught); unresolved external rules preserved on
  export even without local mod; unknown + creator URL =
  external entry, unknown without URL excluded needsUrl with
  suggestedUrl, named in notifications. Validate accepts
  nexus/browse/direct/manual, external requires http(s) URL.
  Import/register/export round-trip preserves source/url/
  instructions/wizard/art; art none = no gameart.png in
  staging/archive/export, pictureUrl empty. Identity stamping
  skips external entries. Collection feature generate respects
  carryLoadOrder off + exclusion exemptions, parse/clone carry
  wizard settings. Pending mod-rule application matches
  external references by logicalFileName/name.
- Reused: captureUserCollection selected map (wizardSelectedMap),
  buildUserCollectionManifest, registerUserCollection editable
  Workshop collection, sanitize watcher, exportWorkshopCollection,
  identity recovery/evidence scan. v0.7.3 behaviour preserved
  (263 prior checks unchanged except version). Harness 268/268
  incl. wizard defaults/dialog steps/no-confirmation-step,
  toggles off/on (exclusions, source game, recommended,
  exact/latest, carry), browse manifest/export/import/Workshop
  export round trip, unknown+URL and unknown-no-URL, wizard
  end-to-end dialog run + cancel, art-none/custom template,
  sanitize exemptions vs native strip. NOT live-tested; NOT
  pushed. Caveats: Upload button remains visible and will
  fail (upstream); Collections action group names, showDialog
  choices+input+checkboxes combined rendering, Workshop edit
  tab button placement, and native browse/direct/manual
  install prompts are unverified live (sparse source).
  Retest: Fallout 34 tab > Collections > Create with Fallout
  34 wizard (defaults, a non-Nexus mod with URL, one left
  blank), collection appears editable in Workshop, edit
  required/recommended/phase/version there, Export collection
  file, import second profile, Collections Resume incl.
  external download prompt + recommended popup + FO3/NV local
  conversion, load order, Upload button caveat.

## Future feature — collection discovery registry + verification bot (Sam, 2026-12-17, NOT changelog)

- Discover more collections is a dead end for Fallout 34 (no Nexus domain, empty search, 404 link).
- Host collections on a separate GitHub repo: registry list (name, author, description, art, version, download link to exported collection file). Extension discovery view populates from registry instead of Nexus; external link opens GitHub repo; install stays native Vortex collection flow. Do not replace Vortex Discover tab (no API); add own native-feeling view/action. Launch only with real collections listed, not empty.
- Verification bot idea (Sam): Discord bot in a channel on Cobalt's Discord; people upload collections in a private submission channel nobody else can see; bot automatically trust-checks files (manifest schema, source types/URLs, no bundled mod files, no executable payloads, identity/pins sane, instructions present) before passing to GitHub repo. Open: bot pushes to GitHub itself (token, PR or direct commit) vs verified list a maintainer moves over manually. Either way verification automatic; human merge remains moderation gate.
- Costs/risks: registry maintenance, submission review, trust checks on download pointers, stale registry worse than none. Efficacy depends community sharing.
- Registry caching/refresh design (Sam, 2026-12-17): registry with mod lists downloads once — at Vortex startup or when Fallout 34 first becomes active since Vortex started — and stays in a cache folder for the duration of the Vortex runtime. Update checks happen only on: a clearly labelled button on the page (NOT the refresh button, which users expect to simply return them to the top of the collections list), Vortex startup / first Fallout 34 activation since start, and/or every 15 minutes. The GitHub call should be conditional if possible — one call asking whether the registry changed (ETag / If-None-Match, or commit SHA check); if changed, redownload and replace the cache; if not, do nothing. No per-card or per-scroll API calls; card clicks and detail views read from cache.
- Sizing discussion (2026-12-17 napkin math): ~160 bytes/mod entry, ~17 KB per 100-mod collection incl. metadata; 100 collections ≈1.7 MB JSON, 1,000 ≈17 MB (gzip ~5–8× smaller on the wire). Index/detail shape survives scale: registry index carries card metadata only (~1 KB/collection), per-collection mod-list files fetched/cached for the in-Vortex detail window (back arrow returns to browser grid, search/sort state intact). Download counts are honest only via GitHub Release assets (`download_count`, public API, updates server-side, no hourly release needed), labelled downloads not installs; unauthenticated rate limit 60/hr/IP is ample with the cache/refresh cadence above.

## v0.7.5 — Collections features only in Collections tab (Sam, 2026-12-17)

- Sam screenshot ruling: Collections subsection/import on Fallout 34 tab separates features between two tabs; should be located in Collections tab only.
- Removed Fallout 34 tab Collections subsection entirely (wizard button, import path/button/status, explanatory text, page state/handlers). No collection entry points remain there; harness renders page and asserts absence.
- Wizard: Workshop Create card action `Create Fallout 34 collection (wizard)` (collection-actions, empty instanceIds only) + Workshop Fallout 34 edit tab button (registerCollectionFeature). Native three create options untouched.
- Import: new `Import collection file` action registered in collection-actions/collections-actions/collection-icons, active-game condition (Create card + collection tiles in Added/Workshop as Vortex renders the group), opens showDialog path prompt -> importUserCollectionFromPath; same import inline on Workshop edit tab. Export stays Workshop edit tab + editable-collection action.
- Caveat: collections extension absent from sparse Vortex source clone; action-group rendering on Added Collections vs Workshop tiles unverified live, groups guarded try/catch. Retest both subtabs.


## Standing rule — game scoping (Sam, 2026-12-17)

Every change this extension makes happens only while Fallout 34
is the active game. It must have no effect on any other managed
game whatsoever: no UI, no state changes, no notifications, no
downloads, no deploy/purge. v0.7.6 audit fixed: collection
feature OR condition -> AND + callback/edit guards; mod-source
order fully restored; health check/fix active guards; deploy/
purge/recheck/import/convert/install emitters refuse inactive
(deploy names F34 profile); reconcile manifest proof strict
(gameId + staging); event hooks/timers/dialog completions
recheck active; download resume/re-mark/routed-finish require
active; identity download tagging only downloads listed under
fallout34; startup prune/migrations deferred to F34 activation.
Exceptions inherent/protective: game registration tile itself;
profile sync for F34 profiles; F34->FO4 switch restores FO4's
own stored plugins/loadorder over shared live files; in-flight
conversion started while active may finish its own work.


## v0.7.7 — Import action placement (Sam live v0.7.6, 2026-12-17)

- Sam video: `Import collection file` appeared on hover over the Fallout 34 Prerequisites tile in Added Collections — definitely wrong; importing is not an action on an existing collection.
- Cause: Import registered in collection-actions with active-game-only condition; that group renders on Workshop Create card (no instanceId) and every collection tile ([collectionId/collectionId]). Wizard already had empty-instanceIds condition.
- Fix: shared `collectionCreateCardActionCondition(instanceIds, activeGameId)` for wizard + Import: empty instanceIds AND Fallout 34 active. Import surfaces: Workshop Create card + Workshop edit tab inline. Harness tile vs create-card + other-game.
- Sam also observed Discover more collections is still native Vortex version. Future registry feature only; not hidden/replaced in v0.7.7.

## v0.7.8 — Import window + Browse picker (Sam, 2026-12-17)

- Sam: Import should show as its own window/card alongside collections in Collections tab, at beginning; text line paste zip path + button open Explorer select zip.
- API audit (Vortex ExtensionManager register list + collections surfaces): no register tile/card inside Added Collections. registerMainPage = sidebar page, registerCollectionFeature = Workshop edit tab, registerDashlet = dashboard, collection-actions = Create card/tiles. Fake dummy collection tile rejected (wrong enable/install semantics).
- Closest native: Create-card-only Import action opens dedicated Import window (showDialog): paste-path input + Browse... + Import. Browse uses native api.selectFile (Electron showOpenDialog, filters zip/json + all files), picked path refills same text line, loop until Import/Cancel. Workshop edit tab inline import gains Browse button beside path input. Scoped Fallout34 active at entry, after dialog, after picker; never tile hover.
- Future Discover accommodation (Sam addition): one Fallout 34 collections window/card design holds Import now and Discover Fallout 34 collections later, entry point at beginning of Collections tab. No Discover button/data faked before GitHub registry exists; when registry lands, Discover button sits beside Import in same window, opens registry list, install stays native Resume flow, Fallout34-active only, native Discover untouched for other games.

## Research source ruling (Sam, 2026-12-17)
Most Vortex research should use https://github.com/Nexus-Mods/Vortex directly — read Vortex code, extension API docs, issues/PRs, version tags — rather than inferring behaviour. Local clone is secondary/cache; verify version against Sam's installed Vortex.

## v0.7.9 — Sidebar collection browser/import (Sam, 2026-12-17)

- Sam rejected hub/dummy tile risk. Separate sidebar tab
  "Fallout 34 Collections" priority 11 under native Collections
  (10), per-game, Fallout34-active only: Discover browser
  (registry-ready, honest empty, no fake entries) + Import from
  zip (drag-drop/path/Browse).
- Installed collections native Collections only; sidebar renders
  no installed tiles. Creation/editing remains Workshop; sidebar
  only bridges to native Collections. Wizard stays Workshop
  Create card/edit tab; Import removed from Create card/edit tab.
- Phase-0: registerCollectionFeature title (t)=>string,
  condition (state,gameId), context.optional; imported
  collections editable:false Added + view-collection landing,
  wizard-created editable:true; dead action groups removed.
- Harness 273/273. Not live-proven/pushed.


## Sidebar UI polish ruling (Sam, 2026-12-17, v0.7.10)
Live on Vortex 2.12: plugin loads, sidebar/Prerequisites/mods/load order/health/conversion render. Sidebar page must be minimal and match Vortex's cleaner look: one short intro paragraph, Discover empty state, Import card only. No "Installed and creating" section, no Open Collections bridge button, no user-facing "native" references — say Collections tab. Import button (and Clear) appear only after a zip is chosen, pasted or dropped; Browse alone initially. Drop selects for review, does not auto-import.

## Sidebar icons (Sam, 2026-12-17, v0.7.11)
Fallout 34 page menuIcon fact_check (legacy fallback health); Fallout 34 Collections menuIcon download (legacy download). Verified Vortex 2.12 IMainPageOptions.menuIcon Material Symbol name.


## Browse-style Collections page (Sam, 2026-12-17, v0.7.12)
Sam asked Fallout 34 Collections look like Vortex 2.12 Browse Collections (FO3 screenshot): header mark/title/subtitle, Collections count, search, results/sort, responsive cards art/title/author/category+Adult/description/endorsements-size-mod count/Add collection/View page. Implemented in sanctioned sidebar React page with Vortex theme variables/classes, no DOM injection, active-game only. Registry remains empty/honest, no fake collections; card model/search/sort ready for real registry entries. Import zip integrated toolbar card, drag-drop/path/Browse, Import/Clear conditional. Sam follow-up: six greyed-out non-interactive skeleton placeholder tiles same shape as populated cards while registry empty, no fake titles/authors/stats/actions; concise empty-state line.


## Browse card simplification (Sam, 2026-12-17, v0.7.13)
Remove endorsements stat and Most Endorsed sort; keep collection size and mod count. Description clamped to card window with ellipsis on overflow (full text tooltip). Remove View page — collections may never have pages; Add collection only. Grey placeholder skeleton aligned: one action button, narrower stats bar.


## Collections sort — Recently Listed only (Sam, 2026-12-17, v0.7.14)
Sam: only reasonable sort is Recently Listed, because the page will look at GitHub for file links, not data about the files. Removed Newest/Name/Most Mods dropdown (endorsements/ratings/downloads never existed as data); fixed Recently Listed label in Browse toolbar position. Registry model sorts listedAt descending; undated entries keep registry order after dated entries. No popularity/rating/download fields invented.


## Reversible collection sorts (Sam, 2026-12-17, v0.7.15)
Supersedes the v0.7.14 Recently-Listed-only label. Sam agreed each sort should be a swapper: click the active option again and an up/down arrow flips. Dropdown options Recently Listed (default newest/descending), Name (default A-Z/ascending), Most Mods (default largest/descending), and Size (default largest/descending); clicking inactive option selects its default direction, clicking active reverses. Registry metadata only (listedAt/name/modCount/sizeBytes), no endorsements/ratings/downloads. Undated entries stay after dated entries in both listed directions. Custom menu (not native select) so active-option click is observable; menu stays open on reversal so arrow flip is visible.


## Registry data shape — thought experiment (Sam, 2026-12-17, not built)
Sam's concerns: per-click GitHub calls could hit API limits while
scrolling, and the plugin must not force-download heavy data onto a
user's PC just for opening the Fallout 34 Collections tab. Conclusions
from the discussion, recorded so they are not re-derived:
- Download counts are honestly available only if collections ship as
  GitHub Release assets: the Releases API reports download_count per
  asset, public, no auth. It counts downloads, not installs
  (re-downloads/bots inflate; each new version resets its own count,
  so totals sum across releases). Raw repo files give no count.
  download_count updates server-side as downloads happen — no hourly
  release needed; a release is only for collection changes. If shown,
  label it downloads, never installs. Not in v0.7.15 sorts.
- One fetch populates the browser: a registry index JSON with card
  metadata only (the fields collectionBrowserModel already reads).
  Clicking/scrolling calls nothing. Cache locally with a timestamp,
  refresh at most every 15–30 minutes or manually — a handful of
  calls/day against the 60/hour unauthenticated limit. Card art loads
  lazily as tiles scroll into view and is cached. Collection zips
  download only on Add collection.
- Detail window inside Vortex (Sam's requirement): clicking a card
  opens an in-plugin window — art, description, full mod list with
  required/recommended marks, size, Add collection — with a back
  arrow returning to the browser grid with search/sort state intact.
  Not Vortex's View-page browser jump; the page is ours, so the
  detail view is ours to build. Not built yet.
- Sizes, checked 2026-12-17 against the actual registry entry shape
  in code with realistic field lengths (synthetic 1,000 collections
  × 100 mods): index-only ≈ 0.59 MB raw (~590 B/collection);
  embedding every mod list ≈ 21.4 MB raw (~210 B/mod, URLs dominate)
  — too much to fetch whole per tab open. Per-collection detail
  file (100 mods) ≈ 21 KB raw. So: index carries cards, mod lists
  live in per-collection files fetched on card click and cached.
  (Synthetic gzip figures were unrealistically compressible and are
  not recorded; GitHub gzip will help but is not load-bearing.)


## Registry consent gate (Sam ruling, 2026-12-17, not built)

Sam is concerned users may see an extension automatically querying
an unfamiliar GitHub repository as a security/trust risk. The
registry therefore requires explicit informed consent before any
network activity:

- The first time a user opens the Fallout 34 Collections tab,
  show a disclosure page explaining the GitHub registry before
  the browser feature activates. It must plainly state which
  public repository is contacted, why, what is requested and
  received, that no GitHub account/token or telemetry is used,
  that registry data does not execute code, and how caching and
  update checks work.
- The disclosure offers **Approve** and **Refuse** buttons plus a
  **Don't show this again** checkbox. The checkbox controls
  whether the disclosure is repeated; the resulting consent
  state must be visible and changeable later in settings.
- **Absolutely no GitHub querying before approval.** This gate
  supersedes the earlier startup/first-activation/15-minute
  refresh design until consent exists: no index, detail, art,
  download-count, update-check, background, startup, or
  first-activation request may run beforehand.
- If the user refuses, the registry/discovery feature remains
  idle and disconnected until they approve it later. Refusal
  must not degrade local functionality: Import from zip and
  already-installed/local collections continue to work normally.
- Settings provide a clear way to approve/re-enable the
  registry later and to revoke approval. Revocation stops all
  future GitHub querying and returns discovery to its idle,
  disconnected state; local import and installed collections
  remain available.
- This is a design ruling only: no build or changelog entry
  until Sam authorizes implementation.

## Naming (Sam ruling, 2026-12-18)

Never refer to Sam/Axiom ("us") or to the plugin as "Fallout 34" —
that name is Cobalt's purview (his converter and the converted
game). The plugin is the Fallout 34 Support extension; in
user-facing text the actor is "this extension," never "Fallout 34"
doing something on the user's behalf. Referring to the game itself
("while Fallout 34 is the active game," "Fallout 34 needs this
mod") remains correct.

## Collection uploading from Workshop (Sam ruling, 2026-12-18, not built)

Sam wants collection uploading from the Collections Workshop tab
itself, co-opting/rebuilding/replacing the native Nexus upload
path if a sanctioned surface allows it (feasibility audit first).
Full doors, audits and draft wording: `REGISTRY-PLAN.md`.

- **Uploading is optional, and that must be incredibly clear.**
  No GitHub account or sign-in is ever needed to browse or
  install collections. Approving the browsing disclosure above
  signs nobody in to anything.
- A GitHub sign-in exists for exactly one optional extra:
  having the plugin submit a creator's collection for them.
  Its prompt may appear only after the creator explicitly
  clicks Upload in the Workshop tab — never at startup, while
  browsing, or while installing. The password is entered only
  on GitHub's own website; the plugin never sees it.
- Manual submission in the creator's own browser (export the
  zip, sign in on GitHub themselves, attach it to the prefilled
  form) is an equal choice at the same prominence, alongside
  Cancel. Choosing manual or cancelling costs nothing and is
  never nagged about later.
- Harness requirement when built: browsing, installing,
  creating and exporting must provably never invoke the
  sign-in flow.
- Door choice still open: in-Workshop GitHub sign-in upload
  (Axiom's recommended primary, pending permission/token
  audits), manual form fallback, no-account service/Discord
  bot deferred unless creators bounce off GitHub accounts.

## Browse layout + Workshop hover fixes (Sam live v0.7.15, 2026-12-17, v0.7.16)
Sam live on Vortex 2.12: Fallout 34 Collections Browse rendered as a
single narrow column on the left with huge empty space right, and the
Workshop Create hover was messy — `Create Fallout 34 collection
(wizard)` overflowed the orange card over the native buttons.
- Cause: Browse page reused the settings-page `f34-page-inner`
  760px-capped container (and its root could shrink to content), so
  the auto-fill grid only ever fit one 430px-minimum column.
- Fix: Browse root is full-width/flex-stretch with its own scroll
  style, inner container drops `f34-page-inner`, grid is explicit
  responsive 3 columns (2 at <=1500px, 1 at <=900px) with
  minmax(0,1fr) cells; placeholder skeleton tiles keep populated-card
  shape in the same cells. Sort button restyled neutral/dark like
  Vortex Browse (was rendering full orange via btn-default theme),
  orange kept only for the direction arrow/active tab.
- Workshop Create action shortened to `Fallout 34 Wizard`, icon
  `import` -> `tune` (valid legacy iconMap name), same
  collection-actions group, priority and Create-card-only condition;
  native From Profile/Empty/Quick Collection untouched. Edit-tab
  wizard button label shortened to match.


## Responsive page fill (Sam, 2026-12-17, v0.7.17)
Sam ruling: plugin windows must adjust to fill the space Vortex
gives them, like native Mods/Game settings tabs resizing. Audit:
Fallout 34 and Conversion shared the 760px-capped inner container;
Collections was fixed in v0.7.16 but used viewport breakpoints.
Fix: all page roots/inner containers width:100%, max-width:none,
flex-stretch, clamp() padding; form rows wrap with flexible
controls; checkbox grids auto-fit; Conversion tables/log stretch
(log height clamp by viewport); Collections grid auto-fit
minmax(min(440px,100%),1fr) so columns follow actual page width.


## Collection Edit Mods list empty (Sam live v0.7.17, 2026-12-17, v0.7.18)
Wizard-created F34 Test Collection: Mods badge 13, Mods pane
"There are no mods in this collection", Load Order empty, our
Fallout 34 edit tab fine. Diagnosed mechanism: native
ModsEditPage generateEntries drops a rule when findModByRef
fails and reference.id/idHint are absent; userCollectionRules
cross-game references had neither. Fix: wizard capture local
mod id preserved in manifest as native logicalFileName
(collectionModEntry optional arg; Prerequisites calls pass
nothing, manifest/rules unchanged) and in rule extra;
userCollectionRules(manifest, installed) sets reference.idHint
to the identity-proven installed local id (exact file wins,
unique mod-only, ambiguous never guessed; external by
logicalFileName/name) else the stable rule tag, rendering a
not-installed row that cannot bind an unrelated local mod.
Register sync preserves a real existing idHint over a tag
fallback. syncUserCollectionRuleIdHints repairs pre-0.7.18
collections on ensureCollectionRegistration (active-game
only, own f34UserCollection rules only, fills missing /
upgrades tag fallback once installed, never overwrites a real
idHint, idempotent zero-dispatch). Export resolve already
honoured idHint/logicalFileName, so round trip keeps identity.
Harness 274/274. Not pushed, not live-proven: Sam retest =
install over, reopen Vortex/Fallout 34, existing collection
Edit Mods list should show 13; then export/import phases.


## Known issue for next update: Origin column in Edit Collection (Sam live v0.7.18, 2026-12-17 23:03 EST)
Recorded only, no build yet — Sam: "this is wrong, it should be
the game the mod orignates from, just add it to the update list,
well update later" [sic]. In Edit Collection / F34 Test
Collection > Mods (the 13 entries v0.7.18 idHint repair now
renders), the Origin column shows F34 on every row. It must
show each mod's originating game instead: FO3 / NV / FO4 (F34
only for genuinely Fallout 34-native entries). Note for the
fix: the collection Mods list Origin (v0.5.4/v0.5.5) reads
rule.extra f34Origin/f34OriginLabel stamped per domain; the
Edit page entries resolve to installed local mods, so check
which tableId/calc path collection-mods-edit takes and make it
read the rule's origin (extra/domainName/reference.gameId)
rather than the installed mod's Fallout 34 profile origin.
Retest: reopen Edit Collection, mixed FO3/NV/FO4 rows each show
their own origin label, Prerequisites collection list Origin
unchanged.

## Known issue batch for next update: Edit Collection identity (Sam live v0.7.18, 2026-12-17 23:06 EST)
Sam: rows say "this mod isn't installed", no Nexus links though
the system has the identity; Vortex must read the mods the same
way as a normal managed game. Batched with the Origin F34 issue
above. Diagnosis (Vortex 2.12 source + our code), no build yet:

Mechanism. We write ONE rule shape for both jobs: portable
recipient rules (reference.gameId = source game fallout3/
falloutnv/fallout4, repo nexus domain/modId/fileId, tag,
versionMatch, extra with url/origin) on the editable Workshop
collection too. Native Vortex uses TWO shapes. Editable
(authoring) collections: createCollectionFromProfile writes
id-only rules {type, reference:{id: localModId, archiveId,
versionMatch}} and cloneCollection ruleSimplify does the same;
ModsEditPage.generateEntries findModByRef matches by id alone,
so entry.mod is the installed mod. Installed/recipient
collections: collectionModToRule writes the portable shape
(reference.gameId = convertGameIdReverse(domainName), repo,
tag, logicalFileName/fileMD5/fileExpression, extra url/name).
Our portable rules fail findModByRef on the creator machine:
testRef repo branch needs installed attrs.source==='nexus' +
attrs.modId/fileId exact (routed cross-game installs often lose
source/fileId; our stamp only lands on exact-file evidence and
only for manifest members with fileId), fuzzy/latest rules fall
through to the game check ref.gameId vs attrs.game (fallout34)
and fail, external entries have no repo and logicalFileName is
the creator local id, not the installed logicalFileName. The
v0.7.18 idHint only keys the row; entry.mod stays undefined, so
Tag tooltip "This mod isn't installed", name = reference
description, Source/Install/Instructions columns key
attributes.collection.{source,installMode,instructions} by
entry.mod.id (absent -> defaults Nexus Mods/Fresh, edit pencil
disabled, Christmas GitHub entry mislabelled Nexus), Version
calc reads versionMatch ('*' = Latest; ours is '*' whenever
capture recovered modId without fileId, regardless of exact
wizard policy), and no Nexus link surface has an installed mod
to read modId/domainName from. Origin calc receives the
{rule,mod} entry, not a mod: entry.attributes/collectionRule
absent, falls to modOrigin default F34.

Fix plan. Split shapes by editable flag in registerUserCollection:
(1) Editable/wizard: native authoring rules
{type: requires/recommends, phase, reference:{id: localId,
archiveId, idHint: localId, versionMatch: exact version string
or '*' per policy}, extra: keep our portable identity block
(domainName/modId/fileId/url/f34Origin/label/updatePolicy/
external source) so export never re-derives identity from
attrs}. Set attributes.collection config keyed by localId:
{collectionConfig, installMode:{id:'fresh'}, source:{id:
{type:'nexus'} or {type: browse/direct/manual, url,
instructions}}, instructions:{id}, saveEdits:{id:false}} —
the exact shape deduceCollectionAttributes/clone writes; never
the manifest (v0.4.4 lesson). Stamp installed attrs on exact
evidence as today (source/domainName/downloadGame/modId, fileId
exact-only) so native deduceSource/export and Nexus links work.
(2) Recipient/imported (editable:false): keep portable rules
unchanged (reference.gameId source game, repo, tag, idHint
repair) — InstallDriver/Resume depend on them; do NOT set
reference.gameId fallout34 (breaks repo download domain and
cross-game identity). (3) Origin calc: handle {rule,mod} entry
— rule.extra.f34OriginLabel, else reference.gameId/extra
domainName, else entry.mod origin. (4) Repair existing
editable collections in place (Sam's 13): rewrite own
f34UserCollection editable rules to id-only + config when the
local mod resolves uniquely (idHint/identity), preserve
type/phase/versionMatch policy/extra; unresolved rows keep
portable rule + tag idHint (honest not-installed). Idempotent,
active-game only. Exporter already resolves id/idHint first;
workshopRuleUpdatePolicy/external entry read extra, so round
trip holds; native Upload still cannot work (no fallout34
domain) and stays out of scope.

Risks/tests. Id-only rules are machine-local: never let them
reach export manifest or recipient sync (manifest built from
capture/extra identity, asserted in harness). Ambiguous local
copies never guessed. Harness: editable rule+config shape,
recipient shape unchanged, repair idempotent, Origin entry
calc FO3/NV/FO4, export round trip exact/latest/external.
Live retest: Sam's existing collection Edit page — no warning
triangles, real names, Source Nexus vs direct for Christmas,
Version Exact/Latest per policy, Origin per game, then
export/import/resume phases unchanged.


## v0.7.19 native authoring batch (Sam approved 2026-12-17 23:09 EST)
Implemented, unreleased, not pushed, not live-proven. Editable/
wizard user collections now use native id-only authoring rules
(reference.id/archiveId/idHint/versionMatch) with portable
cross-game identity retained in extra (f34Tag/domainName/modId/
fileId/url/origin/updatePolicy/external source), plus
attributes.collection config keyed by local id
(collectionConfig/installMode fresh/source nexus or
browse-direct-manual/instructions/saveEdits false), merging
existing creator edits. Recipient/imported collections keep
portable reference.gameId/repo/tag/downloadHint rules unchanged.
Origin calc handles ModsEditPage {rule,mod} entries from
rule.extra/domain before installed-mod fallback. Repair in
syncUserCollectionRuleIdHints rewrites existing editable
f34UserCollection rules uniquely resolved to installed mods and
writes config; unresolved stay portable, recipient idHint repair
unchanged, idempotent/active-game only. Harness v0.7.19 covers
exact/latest, Cinnamon recommends/latest, direct external,
config, Origin FO3/FO4/NV, repair idempotence, recipient shape,
Workshop selection/export identity. Retest Sam existing F34 Test
Collection: install over/reopen Fallout 34, Edit Mods no
isn't-installed triangles, real names/categories/Nexus identity,
Source direct for Christmas, Version policy, Origin per game;
then export/import/Resume.

## Known issue / next batch: Edit Collection column order (Sam live v0.7.19, 2026-12-17 23:13 EST)

Sam wants Edit Collection > Mods columns: **Required, Mod, Version, Origin, Category, Tag, then everything else**. Live order after v0.7.19 repair is Origin, Mod Name, Tag, Category, Required, Source, Version, Install Type, Instructions, Binary Patching, Actions.

Mechanism (Vortex source-checked): native ModsEditPage columns are static elements in code order (name, tags, category, required, source, edit-source, version-match, install-type, instructions, local_edits, phase) with no `position`, so all default to 100; `Table.visibleAttributes` stable-sorts by `position ?? 100`. Our Origin attribute (`makeOriginTableAttribute`, registered for `mods` and `collection-mods`; ModsEditPage tableId is `collection-mods`) carries `position: 90`, which is why Origin renders first. An extension can only position its own column relative to the native block: <100 puts Origin before every native column, =100 appends it after the native code-order block (registered attributes merge after static elements), >100 puts it after all native columns. There is no sanctioned API to reorder native columns among themselves (Required before Mod, Version before Origin/Category/Tag), and no user drag-reorder in the classic table: persisted `IAttributeState` carries only `enabled` + `sortDirection`, and `ITableAttribute.position` docs say user column-order customization is future work. DOM injection remains rejected.

Options for next batch, Sam's call: (a) move Origin to position 100+ so native order leads (Mod, Tag, Category, Required, Source, Version, ..., Origin near the end) — closer to native but not Sam's requested order; (b) keep Origin first as the Fallout 34 signature column; (c) upstream request for native column positions / user reorder in ModsEditPage. Exact requested order is not achievable sanctioned today. Do not fake it by re-registering native columns (duplicates, broken edit controls).

## Known issue batch: untouched Edit Collection defaults (Sam live v0.7.19, 2026-12-17 23:14 EST)

Sam made no edits; screenshot is state on Vortex open. All Required on is
actually wizard default (recommendedDefault:false); Cinnamon
recommended/latest is a per-mod Workshop edit not yet made, not a lost
default. Version Latest on every row IS a defect: wizard exactVersionsOnly
defaults true and capture stamps updatePolicy exact, but
userCollectionRules writes reference.versionMatch '*' whenever identity
recovered modId without fileId, and authoringRuleFromPortable only
restores an exact versionMatch when extra.version/installed version is
non-empty; mergeRulePreservingVortexFields then lets a stale '*'
survive when wanted omits versionMatch. Native Version column reads
'*' as Latest. Fix: exact policy must never emit '*': carry exact
version from capture/download meta, and authoring/repair must replace
'*' (delete or exact string) when policy is exact; harness exact-no-fileId
case. Christmas Source Nexus: GitHub zip imported locally, Vortex
metadata lookup matched Nexus mirror and stamped Nexus identity;
capture identity recovery tier1 accepts it, wizard unknown/external step
never triggers (creation log external:0), external only for unknown or
creator-supplied link. Fix: provenance check — locally imported archive
with no Nexus download provenance must not silently become Nexus;
surface in wizard external step (prefill suggested URL) or require
creator confirm Nexus vs external. Batch with Origin column position
decision pending (Required/Mod/Version/Origin/Category/Tag not
sanctioned; Origin first vs native-order-last Sam call).


## v0.7.20 exact-version + provenance batch (Sam approved 2026-12-17 23:16 EST)

Implemented, unreleased, not pushed, not live-proven. Exact
creator policy never emits Vortex '*' versionMatch: capture
carries exact version from attributes/download modInfo/meta/
nexus metadata/identity where proven; userCollectionRules and
authoringRuleFromPortable write that exact string, or omit
versionMatch when no version is proven (native Exact display),
including exact-without-fileId. Latest still writes '*';
prefer writes >=version+prefer or omits. mergeRulePreserving-
VortexFields deletes a stale '*' when wanted policy is
exact/prefer with omitted versionMatch, and syncUserCollection-
RuleIdHints repairs existing editable + recipient rules in
place, idempotent/active-game only. Origin position 90 first
unchanged (Sam ruling 23:15 EST).

Provenance: locallyImportedWithoutNexusProvenance gates wizard
creation only when a linked/associated download record is a
local-import shape (localPath, no URLs, no source-game record)
and no Nexus/nxm/CDN URL, source-game download ids, or Nexus
archive filename proves Nexus download provenance. Such mods
enter wizard unknown step as provenanceUnconfirmed with matched
Nexus identity shown; creator supplies external URL/mode
(direct default, e.g. Christmas GitHub release) or ticks
confirm Nexus. Confirmed Nexus choices persist in wizard
settings. Export capture is not gated, so a confirmed/external
Workshop entry round-trips. Existing Sam collection Christmas
row is not rewritten automatically because the extension cannot
know its GitHub URL; recreate via wizard or edit source.
Harness v0.7.20 covers exact-no-fileId with/without version,
stale wildcard authoring/merge/repair idempotence, Christmas
local-import surface/external-direct/confirmed-Nexus/real-Nexus
provenance, Origin first. Retest: install over/reopen, existing
Edit page Version Exact (not Latest) except deliberate latest;
run wizard and confirm Christmas appears in non-Nexus step,
paste GitHub direct URL, created collection Source direct.

## Known issue: Collection Instructions empty (Sam live v0.7.19, 2026-12-17 23:20 EST)
Wizard assumed-prerequisites selection correctly builds manifest info.installInstructions and attributes.installInstructions, but native Edit Collection > Collection Instructions reads attributes.collection.installInstructions. Our editableCollectionConfig omits top-level installInstructions, and sanitize stamps only attributes.installInstructions. Fix next batch: editable config carries installInstructions from manifest; merge preserves creator native edits; repair existing editable collections by copying attributes.installInstructions into attributes.collection.installInstructions when absent/empty, respecting blank/custom wizard choice and never overwriting non-empty native text. Exporter should prefer native attributes.collection.installInstructions, fallback attributes.installInstructions, avoid duplicating assumed text. Harness assumed/custom/blank/repair/export.


## v0.7.21 instructions + wizard update-in-place (Sam live 2026-12-17 23:20-23:24 EST)

Implemented, unreleased, not pushed, not live-proven.
Instructions: editableCollectionConfig now carries top-level
installInstructions (attributes.collection.installInstructions,
the native Collection Instructions tab field) from the manifest;
mergeEditableCollectionConfig preserves non-empty native creator
text, repairs an absent pre-v0.7.21 field from defaults, and
wizard create/update forces the chosen template. syncUser-
CollectionRuleIdHints repairs existing editable collections from
attributes.installInstructions; sanitize stamps/repairs the native
field alongside the recipient copy. Exporter prefers native
attributes.collection.installInstructions, fallback top-level;
collectionInstructionsForWizard dedupes assumed-prerequisites text
already present. Blank/custom choices respected.

Wizard update: Fallout 34 edit subtab passes collectionId;
wizardStateForCollection prefills name/author/description (combined
description stripped of instructions), stored wizard settings
(exclusions/source/defaults/instructions/art, customInstructions
now persisted in wizard settings), external entries from rules.
Dialog titles/text/final button become Update / Update collection;
unknown/external step skipped in update. updateExistingWizard-
Collection changes only collection-level metadata/settings/
instructions/art + staging manifest/archive info, preserving rules
and per-mod edits exactly, same modId, no duplicate. Workshop
Create action passes no collectionId and still creates new.
Edit subtab cleaned (Sam 23:24 screenshot): short paragraph,
flex-spaced buttons, cancelled wizard clears/no stale status.

Note: Sam's 23:23 wizard screenshot shows Exact versions only
unchecked, so Version Latest on his rows was his chosen setting,
not a lost exact default. Harness v0.7.21 covers native
instructions config/merge/repair/export dedupe, wizard prefill
(exact unchecked preserved), update same-id/no-duplicate/rules
preserved, create-mode button, clean subtab source. Retest:
install over/reopen, existing collection Instructions tab shows
assumed text; launch wizard from its Fallout 34 tab, confirm
prefill + Update collection, change a setting, confirm same
collection updated and mods/per-mod edits unchanged; Workshop
Create wizard still creates new.


## v0.7.22 update-wizard provenance for existing collections

Implemented, unreleased, not pushed, not live-proven. Sam live
23:27: existing Christmas row still Source Nexus Mods. Root cause:
v0.7.20 provenance gate ran only creation capture; v0.7.21 update
wizard skipped unknown/external step and preserved rules exactly.
existingCollectionWizardUnknowns scopes capture to Workshop-selected
members of the existing editable collection (exclusions/defaults
neutralized for the check), so locally imported no-Nexus-provenance
members surface in non-Nexus step on Update. Creator supplies URL
(no invented URL/repair); blank/unconfirmed keeps existing entry.
External decision transforms only that rule (type/phase/versionMatch
preserved, downloadHint + extra.source/f34ExternalSource, Nexus ids
removed), forces attributes.collection.source, and rewrites matching
staging manifest mod source; archive regenerated. Confirm Nexus
persisted in wizard settings. Other rules/per-mod edits preserved,
same collection id/no duplicate. Merge config: explicit external
rule source wins stale Nexus config; authoring repair preserves
downloadHint. Harness 278/278 incl. Christmas direct update,
Cinnamon recommended/latest unchanged, manifest/config/rule.
Retest: install over/reopen, launch wizard from existing collection
Fallout 34 tab, Next through instructions to non-Nexus step, paste
Christmas GitHub direct URL, Update collection; Edit page Source
should read direct/external, collection count unchanged.

## Ruling 2026-12-17 23:39 EST: remove wizard non-Nexus source step; warn in edit table

Sam: remove the wizard step that inputs external source files; stay as close to normal Vortex as possible. Instead warn on the Source column dropdown when a mod is recognized as not from Nexus, hover text saying external source.

API diagnosis (Vortex 2.12 source, no build yet):
- Native Source column is a static ModsEditPage column (`id:"source"`, tableId `collection-mods`, analytics `collection-mods-edit`). It has no `isExtensible`, so `registerControlWrapper` cannot wrap `collection-mods-source`; no sanctioned API modifies its dropdown, cell, or tooltip.
- `registerTableAttribute('collection-mods', ...)` only concatenates extension columns after static native columns. Registering another `id:"source"` does not override: duplicate IDs both render, shared attribute state/sort/filter collisions. Same for duplicate `tags`. Rejected.
- Sanctioned closest: our existing Origin column (position 90, first per Sam) gains `customRenderer` warning marker for locally imported/no-Nexus-provenance entries whose collection source is still Nexus/default, with native HTML `title` hover: "External source: this mod was imported locally with no Nexus download provenance. Set Source to Browse/Direct/Manual if recipients should not get it from Nexus." Calc/sort/filter remain origin label; marker only. A separate warning column cannot sit beside Source (native columns all position 100; extension position <100 before block, =100 after native block, >100 end), so Origin marker is the native-feeling placement.
- Remove wizard step 3 entirely (create and update): provenance-unconfirmed mods capture as Nexus like normal Vortex; truly unknown/no-identity mods are excluded and named in result notification (nothing guessed). Creator sets Browse/Direct/Manual in native Source column + pencil, exactly normal Vortex.
- Preserve already-set external entries: capture/export/update must keep reading native `attributes.collection.source`, rule `downloadHint`/`extra.source`, and manifest external source; removing wizard input must not reset Christmas/Crowbar/PPSh direct entries Sam set, nor confirmed-Nexus settings needed for warning suppression. Warning shows only while source remains Nexus/default and provenance is local/no-Nexus; once creator sets external source, marker clears (or becomes external indicator without warning wording).
- Recommendation: implement Origin warning marker + remove step; upstream request optional for extensible Source column/per-cell tooltip API.


## v0.7.23 removal-only source step + update defaults apply

Implemented, unreleased, not pushed, not live-proven. Sam approved
removal-only after the Source-column warning diagnosis: no Origin
warning either, normal Vortex behaviour is the baseline. Wizard
step 3 removed in create and update; provenance gate/functions and
confirmed-Nexus wizard settings removed. Locally imported mods
metadata-matched to Nexus capture as Nexus unless a native
external source is already on the Workshop selection/rule;
truly unknown mods excluded and named. Already-set external
entries (Christmas/Crowbar/PPSh direct) preserved through capture,
export, config merge and update; external manifest/rule now also
carry updatePolicy so exact/latest applies to them too.

Update wizard defaults now apply across every existing dependency
entry (Sam live: set required + exact, rows stayed recommended/
Latest because update preserved per-mod edits). Type becomes
requires/recommends from recommendedDefault; versionMatch and
extra/manifest updatePolicy become exact/latest from
exactVersionsOnly, exact version recovered from rule extra,
installed mod attributes or download metadata, never wildcard for
exact and never invented. Latest unpins Nexus fileId in staging
manifest. Phase, source/downloadHint, per-mod instructions and
mod rules preserved. Rule dispatch snapshots originals first so
remove/add cannot shift comparisons. Dialog copy says defaults
apply across mods in update mode. Harness 278/278 incl. three-step
create/update with no non-Nexus title, Christmas/Crowbar/PPSh
direct preserved while defaults flip recommended/latest to
required/exact, manifest/config/rules. Retest: install over,
reopen, update existing collection with required + exact; all rows
required/Exact, external Source stays direct, phases/instructions
unchanged; create wizard ends at instructions/art.

## Remove final wizard page; instructions/art placement (Sam, 2026-12-18, diagnosed, not built)

Sam: remove the wizard's final instructions/art page — there is a
whole Collection Instructions tab; the template options should be
added there. Also art editor: any image in, crop/resize to fit,
export at exactly 464x580, expected size shown under the default
grey placeholder.

Diagnosis (Vortex repo, master 736df11; Sam runs 2.12.0):
- Native Collection Instructions tab is hardcoded in
  CollectionPageEdit/index.tsx (eventKey collection-instructions)
  rendering CollectionGeneralPage (Instructions.tsx): textarea
  bound to attributes.collection.installInstructions + Save, and
  an Options column (recommend new profile, exclude plugin rules).
  No extension slot, no ExtensibleControl, no DynDiv group inside.
- registerCollectionFeature editComponent renders only as its own
  additional tab (our Fallout 34 tab) after the native tabs.
- registerControlWrapper wraps only controls marked extensible
  (table cells with isExtensible, IconBar/ActionDropdown groups,
  banners); the instructions textarea/Options column are not
  extensible. No sanctioned way to add controls to the native
  instructions tab. DOM injection remains rejected.
- What we CAN do sanctioned: write
  attributes.collection.installInstructions ourselves (already do,
  v0.7.21) — the native tab then shows/edits that text. Template
  choice is therefore text insertion, not a native control.

Recommendation:
- Wizard drops to two steps (basics/exclusions, source
  games/defaults). Create/update no longer asks instructions/art.
- Fallout 34 edit tab gains an Instructions section mirroring the
  wizard options: Assumed prerequisites / Custom only / No install
  instructions + custom text field. Applying writes the composed
  text into attributes.collection.installInstructions (and the
  recipient attributes.installInstructions copy), so the native
  Collection Instructions tab shows exactly what recipients get
  and remains the place for free-form edits. Dedupe guard already
  exists (collectionInstructionsForWizard never duplicates the
  assumed-prerequisites text). Default for new wizard collections:
  assumed-prerequisites template inserted automatically, since
  prerequisites are never included — creator can change/remove it
  in either tab. Wizard settings keep instructionsTemplate so
  export/update preserve the choice.
- Art editor lives in the same Fallout 34 tab (native Vortex has
  no local art surface at all — tile art is Nexus-page-only, and
  Fallout 34 has no Nexus page): grey placeholder with "464x580"
  under it, file picker/drop, crop/resize to the 4:5 frame,
  export writes exactly 464x580 compressed into the collection
  zip (and registry tile copy later). Original-art checkbox
  becomes "use default Fallout 34 art" reset in the same section.
- Optional upstream request: extensible slot in the collection
  instructions/options tab for game extensions.

## v0.7.24 simplified wizard final page + Collection Art tab (Sam, 2026-12-18)

Sam refined the diagnosed removal: keep a simplified final
wizard page — remove "No install instructions", remove the
custom-instructions field in favour of "Edit instructions in
Collection Instructions tab", remove "Use the original Fallout
34 collection art" checkbox. Options are Assumed prerequisites
(template included, native-tab wording preserved) vs Custom
instructions only (native-tab text preserved as-is; new
collections start blank there). Default grey / no custom art
unless set in the art editor; bundled original art is no longer
stamped onto player collections (Prerequisites collection
unchanged), and a legacy bundled gameart.png is treated as no
custom art while a differing creator file is preserved.

Art editor is its own collection edit tab, "Collection Art",
left of the Fallout 34 tab. registerCollectionFeature has no
priority argument (Vortex collections/index.ts, local clone);
edit tabs render in registration order, so the art feature
(fallout34-collection-art, no-op generate/parse/clone like
Vortex's ini-tweaks feature) registers first, then fallout34.
Both conditions require Fallout 34 active. Editor: grey
232x290 placeholder with 464x580 under it, file picker/drop,
zoom + pan sliders, canvas 464x580, save as compressed JPEG
(quality 0.85) to staging gameart.jpg, pictureUrl + wizard
art:'custom'; reset deletes custom art, pictureUrl '', grey.
Export zip carries gameart.jpg (legacy custom png preserved);
import accepts jpg/png and marks wizard art custom. Harness
279/279. Not pushed, not live-proven. Retest: wizard final
page two options only; Collection Art tab left of Fallout 34;
grey default, set image, save, export contains 464x580 art;
reset returns grey; existing instructions/art preserved on
wizard update.

## v0.7.24 repackaged for Extensions install (2026-12-18)

Sam asked for builds dropped into Downloads; direct write of
index.js to the PC is refused by the Windows app, and File
Explorer is always-blocked for control. Native route instead:
root-layout zip installed through Vortex's Extensions page.
info.json gains stable "id": "fallout34-support" (matches the
existing plugins folder, so install/update lands in place);
package.sh now emits workspace/fallout34-support-v<VERSION>.zip
with files at zip root, version read from info.json. No code
behaviour change; EXTENSION_VERSION unchanged 0.7.24. Not
pushed, not live-proven until Sam installs via Extensions.


## v0.7.25 Collection Art missing-image UI (Sam, 2026-12-18)

Sam live-tested v0.7.24 and said the flat grey placeholder did
not look good: use a classic missing-image grey box, with the
browse button in the centre saying drag and drop or browse.
Implemented in the Collection Art tab: bordered grey SVG frame
with subtle diagonals and mountain/sun mark, centred
"Drag and drop / or browse for an image" button over the frame,
464x580 underneath, hidden native file input, orange outline
while dragging over. Existing/chosen art keeps the same frame
and centred replace button. Zoom/pan sliders and Save render
only after an image is chosen; Reset renders only for existing
or newly chosen art. No art data/export behaviour change.
Not pushed; package root-layout version zip for Downloads drop
by main agent, then Extensions-page install/restart retest.


## v0.7.26 native Mods-tab edits authoritative (Sam live 2026-12-18)

Sam set Cinnamon Sweetrolls to Latest in Edit Collection > Mods,
restarted Vortex, and it reverted to Exact. Log
`vortex-ed440cff.log` shows `user collection authoring repair
{collections:1, repaired:1, configs:1}` at 05:16:56Z and again
05:17:37Z — the single repaired rule each restart was the
native Latest edit being rewritten. Root cause:
`workshopRuleUpdatePolicy` read wizard-stamped
`extra.updatePolicy: exact` before native
`reference.versionMatch: '*'`, and `authoringRuleFromPortable`
excluded `'*'` as stale pre-v0.7.20, so every activation repair
re-applied wizard exact. Fix: authoring rules (reference.id,
the native edit surface) derive policy from versionMatch first
(`*` latest, `+prefer` prefer, string exact, absent falls back
to extra) and repair preserves versionMatch exactly, syncing
extra/source policy copies to native truth once. Portable/
recipient rules keep extra-policy-first so the pre-v0.7.20
stale-wildcard repair still works. Wizard defaults therefore
apply only on explicit wizard create/update (v0.7.23 update
behaviour unchanged).

Audit of sibling native edits: Required (rule.type) was already
preserved by repair and read by export selection. Source,
Install Type, per-mod Instructions and Binary Patching
(saveEdits) live in `attributes.collection` config; merge
already let existing values win except an external-source force
that could overwrite a native Source edit back to Nexus/direct
from a stale rule hint — removed, existing config is
authoritative and defaults only fill unrecorded ids. Merge also
dropped unknown native config keys (includedTools, rule),
churning `configs:1` every activation; unknown keys now
survive. Export selection now reads native config
source/instructions/installMode/saveEdits over rule copies, so
a native Source edit (including back to Nexus) is what exports.
Harness 280/280 with a restart-repair idempotence case. Not
pushed; root-layout zip for Downloads drop, Extensions install,
then Sam retest: set Cinnamon Latest, restart, still Latest.


## v0.7.27 duplicate-init startup crash (Sam live 2026-12-18)

After Sam installed v0.7.26 through Extensions and clicked
restart, Vortex processes ran with no window. Log
`vortex-1b784588.log`: fallout34-support init twice on each of
three startups, then `error setting up renderer: Cannot convert
undefined or null to object` in Vortex `deepMerge` /
`addToTree` / `buildReducerTree`.

Cause chain, verified in Vortex source: manual install has no
Nexus modId, so `removeOldVersion` never runs; `addExtension`
always mints a fresh shortid state entry. A second manual install
therefore leaves two `app.extensions` entries pointing at the one
`plugins/fallout34-support` folder. `loadUserExtensions` loads
from every state entry without deduping against entries already
loaded in that loop (disk scan dedupes, state loop does not), so
init runs twice and `registerReducer` is called twice per slice.
Vortex `addToTree` deep-merges duplicate defaults; its
`deepMerge` treats null as object (`typeof null === 'object'`)
and `Object.keys(null)` throws. Our persistent defaults had
`staleConvertedCheck: null` and `lastLootSort: null`; session
progress had null percent/timestamps. The stable info.json `id`
did not cause this — it only made the destination folder
deterministic; duplicate state entries are the trigger, and any
second manual Extensions install of any build would do it.

Fix v0.7.27: init guard keyed to the renderer api object
(second init in same renderer logs and returns), and all reducer
defaults deep-merge-safe ({} instead of null; progress percent
-1 sentinel, timestamps 0). Harness 281/281 incl. duplicate
deepMerge of every reducer defaults.

Recovery preserving data: kill windowless Vortex processes;
rename `plugins/fallout34-support` to a `.bak-` name (not
delete); launch Vortex once without the extension so both stale
state entries are purged (missing path -> pending removes);
close Vortex; install v0.7.27 zip via Extensions; restart.
Profiles/mods/collections/settings state are untouched — only
the extension folder and its duplicate registry entries move.
Do not edit state.v2 by hand. Future manual updates are safe
with the init guard even if Vortex duplicates entries again,
though duplicate Extensions list entries may still show until
one is removed through Vortex UI.


## v0.7.28 Collection Art standard crop editor (Sam, 2026-12-18)

Sam live: zoom + Move left/right + Move up/down sliders are a
weird way to manipulate the image; make it industry standard.
Editor now: fixed 232x290 display frame over the exact 464x580
canvas; image cover-fits at zoom 1; drag image to pan (pointer
capture, grab/grabbing cursor, touch-action none); mouse wheel
zooms 1-4x keeping the image point under the cursor stationary
(native non-passive wheel listener so the page does not scroll);
two-pointer pinch zooms around the pinch midpoint; secondary
frame-width Zoom slider zooms around centre; Reset fit and
Replace image buttons; centred browse button only before an
image is chosen so it never blocks dragging. Crop model is pure
helpers (clamp/fit/pan/zoomAt) with offsets clamped so the frame
is always covered; harness covers fit, pan clamps, cursor-point
stationarity, zoom clamps. Save unchanged: exactly 464x580 JPEG.
Harness 282/282. Not pushed.


## v0.7.29 Prerequisites exclusion audit (2026-12-18, local, NOT pushed)
- Sam export audit: F34 Test Collection (15 mods, all wizard
  exclusions ticked) contained 7 leaked entries beyond the
  8-mod test matrix: Campsite, True Storms, Vivid Weathers,
  Weather Synergy merge, Custom Vector Maps (Monochrome) --
  the Prerequisites collection's recommended entries -- plus
  PerkPointsPerLevel (3938) and PipboyTabs (29568), dependency
  mods pulled in with the Prerequisites install.
- Cause: isUniversalPrerequisite covered only REQUIRED_FO4_MODS
  + REQUIRED_SOURCE_MODS. Recommended entries are part of the
  Prerequisites collection the wizard exclusion names, and
  recipients install Prerequisites first, choosing recommended
  mods there; carrying them again duplicates/overrides that
  choice. PPPL/pbt are in no catalog, so nothing excluded them.
- Fix: classifier also matches OPTIONAL_BUT_RECOMMENDED_MODS
  identities, PREREQUISITE_DEPENDENCY_MODS (3938/29568), and
  f34-collection- reference tags. Applies in wizard capture,
  Workshop sanitize (existing collections cleaned on
  activation, with the strip notification), forbidden-rule
  checks, and collection-feature plugin filtering. Exclusion
  off remains creator choice. Harness 283/283.


## v0.7.30 Prerequisites membership from state (Sam, 2026-12-18)
- Sam live: Mods Collection column shows Fallout 34
  Prerequisites, and F34 Test Collection +1 rows are exactly
  the leaked prerequisites. Membership is state, not catalog.
- prerequisiteCollectionMembership(described, downloads):
  seed from actual COLLECTION_MOD_ID mod rules (requires/
  recommends), resolve targets via resolveWorkshopRuleTarget
  (id/tag/repo), collect localIds/tags/repo identities,
  tag-matched duplicates included, then BFS transitive closure
  through member mods' dependency rules.
- PPPL (3938) / PipboyTabs (29568) verified NOT direct
  Prerequisites manifest/rules members and in no catalog
  before v0.7.29; they arrive as dependencies of members
  (LevelUpMenuEx / FallUI), so closure -- not direct rules --
  is what classifies them. Catalog rows kept as fallback.
- Threaded through capture (identity gate removed: membership
  excludes even with no recovered Nexus identity), Workshop
  sanitize/forbidden-rule checks (computed once), and
  collection-feature plugin filtering. Exclusion unticked
  remains creator choice. Harness 284/284 incl. future-member
  (no catalog) + PPPL/pbt closure + Cinnamon untouched.


## v0.7.31 Base-mod rules seed exclusion closure (Sam, 2026-12-18)
- Sam: all optional components are added to the Fallout 34
  base mod, so exclude everything required by the base mod
  plus the Prerequisites collection. Two wizard options,
  plain terms, separate toggles.
- prerequisiteCollectionMembership now seeds two buckets:
  universal = Prerequisites collection rules + base-mod
  requires/recommends rules; optional = base-mod
  fallout34-optional-* rules (ticked optional components).
  Transitive dependency closure per bucket; universal wins
  overlap. Future optional component covered when its rule
  lands on base mod; catalogs remain fallback.
- Wizard labels: "Exclude Fallout 34 and its Prerequisites
  (recipients install these first, so this collection does
  not carry them again)"; "Exclude mods needed only by
  optional Fallout 34 features (recipients get them
  automatically if they tick that feature, so this
  collection does not force them)".
- Capture, forbidden-rule/sanitize, collection-feature
  plugin filtering all membership-aware for optional bucket;
  unticking either exclusion preserves that choice only.
  Harness 285/285 incl. future required/optional base rules
  and independent toggle captures.

## v0.7.32 Export location picker + concise notification (Sam, 2026-12-18)
- Sam: export notification too much; choose export location,
  default Downloads, Open file location button beside it.
- Native audit: IExtensionApi.selectDir (Electron
  openDirectory, IOpenOptions.defaultPath) is the sanctioned
  folder picker, already used by PathRow Browse;
  sendNotification actions are native buttons; Electron
  shell.showItemInFolder reveals the zip (Explorer /select
  fallback, same as Open log location).
- exportWorkshopCollectionInteractive: selectDir titled
  "Choose where to export the collection", defaultPath
  Downloads; cancel/reject exports nothing, no notification;
  Fallout-34-active rechecked after picker. Sync exporter
  unchanged for harness/dir callers; both export surfaces
  (edit tab button, collection action) use interactive.
- Success notification: title "Collection exported: <name>",
  message "<n> mods", action Open file location. Edit-tab
  status "Collection exported." Harness 286/286.

## v0.7.33 Fresh-profile prerequisite closure (Sam, 2026-12-18)
- Live fresh Collection Test profile: Install required mods
  enabled required set from installed copies, but PPPL/pbt
  stayed disabled; recommended Campsite/Custom/True/Upscaling/
  Vivid/Weather also disabled. Classification: recommended =
  user Install-optional choice, never auto-enable. PPPL via
  LevelUpMenuEx and pbt via FallUI = transitive required
  dependencies, must enable/install. Ticked optional
  components are present in main Fallout 34 mod, so their
  prerequisites and transitive closure must install/enable.
- Fix: PPPL/pbt dependency entries + base-mod requires rules
  (PPPL pinned file 408364; pbt browse hint, no invented
  fileId), health checks, tag stamping. prerequisiteEnablePlan
  seeds required/source/dependency/ticked-optional and BFS
  follows requires rules; recommends not followed.
  transitivePrerequisiteEntries surfaces missing/disabled
  closure from state rules for Install required download/enable.
- Optional presence: deployed evidence no longer masks an
  installed-but-disabled copy in current profile. Harness
  287/287.

## v0.7.34 Check setup Resume route + labels; Community section removed (Sam, 2026-12-18)
- Sam: Check setup Install required mods button should link
  to the Prerequisites collection so the user clicks Resume
  in native Added Collections instead of the button
  initiating downloads. openPrerequisitesCollection syncs
  rules/tags, enables installed-disabled closure (base mod
  excluded), ensures registration, emits view-collection
  with COLLECTION_MOD_ID. Other install surfaces unchanged
  (unpinned closure entries still need them).
- Manifest: pinned prerequisite-dependency mods (PPPL
  3938/408364, author/uploader TheLich verified) and pinned
  ticked optional-component prerequisites are Required
  entries; dedupe Required wins over Recommended (REACTOR).
  Unpinned closure entries stay off the manifest — no
  unverified file downloads.
- Fallout 34 tab Prerequisites section labels every entry
  Required/Recommended in plain English, no per-mod install
  buttons. Recommended six staying disabled on a fresh
  profile is correct native behaviour, now explained.
- Sam: Community Supported Mods section and functionality
  removed — catalog data, tab section, filter and install
  actions deleted. Installed mods' conversion/routing
  untouched. Harness 285/285.

## v0.7.35 direct Resume button; stale check + REACTOR ignored (Sam, 2026-12-18)
- Sam: Check setup must always show one Install
  required/recommended mods button linking straight to the
  Prerequisites Resume action, even when Required complete,
  so collection-complete optional popup appears.
- Native audit: CollectionList Resume emits
  resume-collection(gameId, modId); collections handler owns
  Nexus-login guard and InstallDriver.start(profile, mod).
  openPrerequisitesCollection now emits that canonical event
  after rule/tag sync, closure enable, registration.
  Fallback notification points to Added Collections Resume.
- Stale all-pass: Fallout34Page now observes persistent
  profiles + fallout34 mods state and debounced re-runs
  Check setup; disabling Fallsouls refreshes without Deploy.
- REACTOR Ignored: v0.7.34 Required-wins dedupe changed its
  rule recommends->requires but sync preserved ignored:true.
  Requires rules now clear ignored during collection sync.
- Harness 285/285.

## v0.7.36 import Resume pre-existing mods (Sam live, 2026-12-18)
- Failure: F34 Test Collection import + Resume on Collection
  Test profile (all 8 already installed, disabled) downloaded
  Christmas/PPSh/Crowbar direct duplicates (numeric ids
  223237/254695 enabled), Christmas install canceled/hung at
  Installing 50% on the existing mod id, Nexus Service/Sewer/
  Wasteland read Ignored. Log vortex-5ae9e376.log: import
  stamped only 4 pinned FO3/NV Nexus mods; Resume missing=3,
  unfulfilled=6, "no download found" for every member.
- Root causes: (1) userCollectionMembers filtered to pinned
  Nexus only — external + latest (Cinnamon) never stamped.
  (2) Vortex findDownloadByRef requires download.game to
  include reference.gameId (source game) BEFORE tag test;
  routed archives were moved under fallout34 alone, so tagged
  archives still missed and dep.download was undefined.
  Vortex then downloads even when dep.mod exists disabled.
  (3) Cancelled Resume left requires rules ignored:true,
  filtered from every later Resume.
- Fix: members = every manifest mod; external match by
  exact id/logicalFileName/archive stem/download URL, else
  name+version+domain; latest Nexus match by mod page.
  Stamp tag on mod + archive (incl. chosen mod's archive),
  repair archive games to [fallout34, sourceGame] when the
  file already lives under fallout34. Sync repair derives
  members from existing recipient rules (no re-import) and
  clears ignored on requires rules; recommends preserved.
  Prerequisites stamping gets the same archive game repair.
- Harness 286/286. Not pushed, not live-proven. Sam retest:
  remove duplicate 223237/254695 copies, re-import or Resume;
  expect no downloads, required seven enable, optional popup
  for Cinnamon.

## Build archive standing rule (2026-12-18)
- Local git archive at `build-archive/` in this project, seeded
  2026-12-18 from the oldest surviving packages, renumbered into
  the public version structure: surviving pre-release builds
  v0.3.1 through v0.3.13, then release v0.4.0. Public releases
  are sequential (0.1.0, 0.2.0, 0.3.0, 0.4.0); the archive uses
  that structure only, with no old internal build numbers in its
  commit messages or version mentions. The unversioned package
  was byte-identical to v0.3.1. Earlier builds do not survive as
  source/packages and are not reconstructed; their history stays
  in project records.
- **Every new plugin build is committed to `build-archive/` when
  built, before delivery**, extension files as packaged, so the
  eventual release push carries the full surviving history in one
  push with one approval. Interim builds take the next patch
  number under the current release (v0.4.1, v0.4.2, ... after
  v0.4.0); a public release takes the next minor number. No zip
  retention needed; git stores diffs.

## Module split before 1.0 (Sam, 2026-12-18)
Extension index.js is ~27,000 lines single-file. Sam ruled: each major
feature gets its own module (industry standard), plus one larger
miscellaneous/shared file for code without a good home. Do the split
as a deliberate cleanup before 1.0/Nexus, after 0.4 fix rounds and
0.5.0 registry browsing, harness proving no behaviour change.

Refactor method (Sam, 2026-12-18): multi-subagent setup — one
coordinator managing the whole refactor, one agent per module
answering questions about its module, one agent per module asking
questions of others and making its module's changes. Everyone
reports changes and reasons to everyone; cross-module effects are
asked about before changes; problems solved jointly or the change
is dropped. Mechanical moves first, harness green per move, dead
code listed for Sam's review before removal, no behaviour change
smuggled in. Sam has seen AI refactors cause more problems than
they solved — caution is the governing principle.


## Conversion starts only on Play / Convert now (Sam, 2026-12-18)
Live: removing a mod triggered Vortex deployment and will-deploy
interjected conversion of unconverted mods. Sam: "not supposed to
happen until i directly click play or convert now... it cant happen
like this". Ruling: will-deploy never runs the conversion pipeline
except for the explicit deploy Play/Convert now themselves emit;
did-deploy never re-emits a deploy to convert; collection
Resume/install conversion waits like everything else. Non-explicit
deployment reconciles, nests prerequisites, types pending mods
f34-pending, proceeds normally, one deduped awaiting notification.
Auto-convert toggle removed.

## Per-mod file sizes (v0.5.2, Sam 2026-12-18)
Export manifest mod entries carry `fileSize` (archive bytes from
the creator's download record; omitted when unknown). Registry
generator carries per-mod fileSize in detail.json and
modsSizeBytes/modsSizeKnownCount totals in index+detail; browse
card shows total (\u2265 floor when partial), detail lists per-mod
sizes. Collection zip sizeBytes remains only for hash/size
verification, never displayed as install size.
