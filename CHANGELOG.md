# Changelog

All notable changes to Fallout 34 Support are recorded here. Every major
feature is pushed to GitHub with a changelog entry, for transparency.

This extension is AI-written code, directed and live-tested by ShatterPro0f.
It is a beta prototype: expect rough edges, and please report what breaks.

Public version numbers increase once per GitHub release.

## v0.5.20 — 2026-12-18

- **Origin filter dropdown, done the Vortex way.** The Origin
  filter now uses the same react-select control and
  `select-compact` styling as Vortex's own table filters
  (Category, Endorsed): dark field and menu, orange highlight,
  white text, "All origins" shown in full. Options are
  All origins, Fallout 3, New Vegas, and Fallout 4.

## v0.5.19 — 2026-12-18

- **Origin filter refined.** The dropdown under the Origin
  header offers All origins, Fallout 3, New Vegas, and
  Fallout 4 — full game names, styled like Vortex's native
  table filters. TTW and Fallout 34 mods still appear under
  All origins, and sorting by Origin is unchanged.

## v0.5.18 — 2026-12-18

- **Origin filter dropdown.** The Origin column in the Mods
  list has a dropdown under its header: All origins, Fallout 3,
  New Vegas, TTW, Fallout 4, or Fallout 34. Sorting by Origin
  still groups in game order, and cells still show the clean
  FO3/NV/TTW/FO4/F34 label.
- **Begin conversion.** The Convert now button is renamed
  Begin conversion, with every reference updated to match.
- **Conversion tab keeps its layout.** Nothing-to-convert and
  awaiting-conversion messages appear as a card above the
  Console instead of replacing the page. Running, finished,
  failed, and waiting states use the same cards: status and
  queue on the left, console on the right. The Back button is
  removed; Refresh returns the tab to its default state and
  leaves a running conversion undisturbed.
- **Wording.** Optional components now say plainly that adding
  one later runs the installer again to patch the base games
  (mods are not reconverted, but expect conversion-like time).
  Tab text describes how things work rather than how they
  changed. Uninstall text says it leaves the installer and
  clean Fallout 4, Fallout 3 and New Vegas folders.

## v0.5.17 — 2026-12-18

- **Fallout 34 tab redesigned as cards.** Same design language
  as the Conversion tab: each card shows its description with a
  dropdown to open its contents. Order: Setup & paths (the
  only card open on startup), Prerequisites, Optional
  components, Conversion & deployment, Check setup, Tools &
  actions.
- **Prerequisites card simplified.** No mod list — a
  description of what the prerequisites are and why they
  matter, an installed count (for example "27 of 29 required
  installed"), and one button: Resume Prerequisites
  collection.
- **Optional components clearer.** The card now says to tick
  components before the initial conversion, and that they can
  also be added later with Apply. Checkboxes are larger, in
  their own rows, with an Installed tag on installed ones.
- **Deployment options consolidated.** Conversion &
  deployment and Downloads & deployment are one card, with
  the LOOT sort option moved into it. Download routing to
  Fallout 34 is required, so it is always on and no longer a
  toggle; the import-offer and separate-plugin-files options
  are removed and forced off.
- **Conversion tab alignment.** The Console pane top now
  aligns with the top of the status card, and Convert save
  aligns with the left edge of Choose save file.

## v0.5.16 — 2026-12-18

- **Conversion tab console pane.** The right side of the
  Conversion tab is now dedicated to the console whether a
  conversion is running or not: live installer output during a
  run, the last run's output afterwards, and an honest empty
  state before the first run. A chevron button minimizes it to
  a slim strip on the right edge and expands it again; the
  choice is remembered. If it is minimized when a conversion
  starts, it opens automatically.
- **Converted mods dropdown counts everything converted.**
  Opening it manually shows every mod in the mod list that has
  been converted — disabled and stale-but-converted mods
  included — and the count beside the title while closed is
  that same exact total. The automatic post-completion open
  still shows just the recently converted batch.
- **Save file conversion card cleaned up.** Proper spacing:
  description, file picker row with the chosen save shown as a
  pill, destination choices as selectable cards under a
  "Converted save goes to" label, then Convert save.

## v0.5.15 — 2026-12-18

- **Sort by Origin.** Click the Origin column header in the Mods
  list (or a collection's Mods list) to group mods by origin in
  game order: Fallout 3 first, then New Vegas, Fallout 4, and
  Fallout 34 base/patch mods last. Click again to reverse.
  Grouping by Origin follows the same order. (Vortex sorts column
  values as text with no custom comparator, so Origin values now
  carry a rank internally; the column still displays the clean
  FO3/NV/FO4/F34 label.)

## v0.5.14 — 2026-12-18

- **Conversion tab trimmed.** The Required source mods card is
  gone (it duplicated the Fallout 34 tab's prerequisites) and
  the LOOT card is gone (display only; LOOT sorting behaviour
  unchanged). Converted mods is now a collapsed dropdown
  between conversions — open it manually to see all converted
  mods. When a conversion completes it opens by itself showing
  just the recently converted mods, and once those are deployed
  the recent list clears and it collapses again.

## v0.5.13 — 2026-12-18

- **Conversion tab modernized.** Card layout in the same vibe
  as the Fallout 34 Collections tab: header status card with
  state, last base conversion, Next line, and actions; Save
  file conversion card unchanged; Base games card with the
  plugin list collapsed behind a count; converted mods as
  clean rows with origin/state chips instead of wide tables;
  Awaiting/Blocked sections only when non-empty; compact
  Required source mods and LOOT cards. No functionality
  changes.

## v0.5.12 — 2026-12-18

- **Save file conversion** section in the Conversion tab: pick a
  Fallout 3, New Vegas, or TTW `.fos` save, choose Downloads or
  the Fallout 34 save folder, and convert via the installer's
  `--import-save`. Originals are never overwritten; output names
  are suffixed on collision. Guarded invocation: if the
  installer produces no converted save, it fails plainly and
  touches nothing.

## v0.5.11 — 2026-12-18

- **Security hardening for collection files and the registry.**
  A collection name from an imported or registry-added file can
  no longer escape the staging/downloads folders: path
  separators, `..`, reserved Windows names, trailing dots and
  over-long names are refused with a plain error, and the
  resolved folder is containment-checked before anything is
  written. Collection zips are bounded against zip bombs
  (file/entry/total/inflated size caps, entry-count cap,
  duplicate entries refused, inflation run with a hard output
  limit), and manifest mod/rule counts and text lengths are
  capped. External (non-Nexus) source URLs must be https on a
  public host — no embedded credentials, localhost/LAN
  addresses, or URL shorteners — and a Nexus `source.url` must
  be that mod's own Nexus files page. Registry and LOOT
  downloads follow redirects only within their pinned GitHub
  locations (plus GitHub release storage for the collection
  zip); cached registry index/detail data is revalidated on
  every read, and the Add temp file uses a sanitized,
  unguessable name created exclusively. Download records with
  dot segments in their file name are refused on import, and
  the hidden-console launcher refuses paths/arguments
  containing a double quote or `%` instead of letting cmd.exe
  reinterpret them. The browsing disclosure now states plainly
  what GitHub sees (IP address, timing, requested file,
  extension name/version) and that Resume-installed mods can
  contain plugins/DLLs, so only trusted collections should be
  added. Final release of the 0.5 series.
- **External mods report their real download size.** The
  archive size is captured when a download finishes and
  recorded on the mod at install (`f34ArchiveFileSize`), so
  exports carry `fileSize` for external/third-party mods even
  after the archive is deleted. An archive still present in a
  download folder is measured directly (link escapes refused).
  The installed folder is never measured: a mod installed
  before this build with its archive gone exports no size,
  and the tile total stays an honest floor (≥) until it is
  downloaded/installed again.

## v0.5.10 — 2026-12-18

- Prerequisites Recommended rows still showed Ignored in
  v0.5.9: the registration check read the active profile
  through the wrong lookup (per-game map used as a profile
  id), so it never saw the mods as enabled, and the
  post-session sync covered only player collections. A
  final-state Prerequisites sync now runs after registration
  and after install sessions, so installed-and-enabled
  Recommended mods read Enabled; not-installed No Thanks
  still reads Ignored. Awaiting live retest.

## v0.5.9 — 2026-12-18

- Prerequisites Recommended mods that are installed and enabled no
  longer show Ignored; the stale-selection reset now applies only
  when the mod is not installed and enabled. A No Thanks on a
  not-installed mod still reads Ignored.

## v0.5.8 — 2026-12-18

- **No empty Instructions buttons on external mods.** External
  entries carried a present-but-empty `instructions` field
  through import, and Vortex renders an Instructions button
  for it opening "No content provided" even though the
  creator never added instructions. Empty/placeholder
  instructions are now stripped at capture, export, import,
  and activation sync of existing copies; only real creator
  instructions produce a button. Awaiting live retest.

## v0.5.7 — 2026-12-18

- **Enabled Recommended rows no longer read Ignored.**
  Vortex collection rows derive Ignored from the rule's
  `ignored` flag regardless of profile enabled state, and
  its install driver re-stamps `ignored: true` on
  Recommended rules during a session even after preparation
  selected and enabled them (T51b/Wasteland Novice Enabled
  in Mods, Ignored in collection rows, live 2026-12-18).
  Sync now sets `ignored: false` for installed-and-enabled
  Recommended members on activation and after install
  sessions end. A not-installed Recommended keeps the
  user's No Thanks. Awaiting live retest.

## v0.5.6 — 2026-12-18

- **Resume hang diagnosed from Vortex log.** External direct
  rules referenced numeric download IDs, so Vortex found no
  download for them and tried re-downloading GameBanana files
  despite installed copies, hanging at Checking Dependencies.
  Preparation now points external rules at the installed local
  mod, enables installed Recommended members as well as
  Required (Vortex resets selected-but-disabled optionals to
  skipped), repairs duplicate Workshop/Added copies together,
  dispatches the raw `SET_MOD_ENABLED` action when vortex-api
  does not export the creator, and logs preparation invoked /
  enabled / selected / readback lines. Export names prefer
  mod attribute/download names over local IDs
  (homemadeppsh_3). Awaiting live retest.

## v0.5.5 — 2026-12-18

- **Resume preparation at the Resume boundary.** The v0.5.4 repair
  only ran on activation/import and only enabled Required members
  of already-enabled collections, so resuming a disabled
  collection still hung at Checking Dependencies with its
  Required mod disabled and Recommended mods Ignored.
  Preparation now hooks `resume-collection` and
  `will-install-dependencies` (before Vortex gathers
  dependencies): installed-but-disabled Required members are
  enabled, and installed Recommended members are selected
  (`ignored: false` — merely clearing the flag leaves them
  undecided, and Vortex defaults undecided optionals to
  skipped). Awaiting live retest.
- **Clean mod names in browse detail and exports.** Nexus
  archive-filename decorations (mod ID, version, timestamp, hash
  tails) are stripped: "Cinnamon Sweetrolls (ESL-BA2) 111780 …"
  reads "Cinnamon Sweetrolls", "T51b DX-5912" reads "T51b DX".

## v0.5.4 — 2026-12-18

- **Resume no longer wedges on stale state.** A stale ignored flag
  left by a cancelled Resume is now cleared on installed
  Recommended mods as well as Required, so the native optional
  popup offers them again instead of showing Ignored forever.
  Installed-but-disabled Required members of an enabled collection
  are enabled during preparation. Rule repair never mutates a
  collection under a live install session, so it cannot restart
  Vortex's dependency check mid-Resume.

## v0.5.3 — 2026-12-18

- **Description doubling fixed.** Exports no longer append install
  instructions to the collection description — creator text only,
  instructions travel separately. Browse detail strips every
  appended copy from older listings (including whitespace-rewrapped
  ones), collapses repeated paragraphs, and re-sanitizes cached
  detail written before the fix.

## v0.5.2 — 2026-12-18

- **Real download sizes.** Exports stamp each mod's archive size
  (`fileSize`, bytes, from the creator's download record; omitted
  when unknown, never invented). Browse cards show the total mod
  download size — as a floor (\u2265) when some sizes are unknown —
  instead of the tiny collection-file size, and the detail page
  lists each mod's size with the total in its header.
- **Detail page redesign.** Native-style header with portrait art,
  summary and meta chips, prominent Add button, clean
  Description / Install instructions / Mods sections with compact
  mod rows, and no repeated text blocks.

## v0.5.1 — 2026-12-18

- **Native-style collection tiles.** Registry browse now populates
  as portrait 464×580 cards with name/author/revision overlay and
  hover View/Add actions, like Vortex's own collections browser,
  instead of wide list rows. Detail instructions no longer repeat.
- **External mods named properly.** Direct-download mods that
  arrived named only by file ID (e.g. 223237) now show their real
  names in exports, detail lists, conversion status and
  notifications via the display-name fallback chain.
- Removed the Collection browsing section from the Fallout 34 tab;
  consent and Turn off browsing live on the Fallout 34
  Collections tab.

## v0.5.0 — 2026-12-18

Registry browsing release, live-tested on Vortex 2.12.0: browsing,
detail view, and Add collection proven working.

- **Collection registry browsing.** The Fallout 34 Collections tab
  can now browse the public ShatterPro0f/Fallout34-Collections
  registry on GitHub: collection cards with art, search and the
  existing sorts, a detail view with the full mod list
  (required/recommended and origin), and Add collection, which
  downloads the collection file, verifies its size and SHA-256
  fingerprint against the registry before importing, and hands it
  to the same Added Collections Resume flow as Import from zip.
  A fingerprint mismatch refuses plainly and imports nothing.
- **Consent first, no sign-in.** Nothing is downloaded from the
  registry until the disclosure on the tab is approved; refusing
  leaves only Import from zip and an Enable collection browsing
  button. Browsing and installing need no GitHub account, sign-in
  or token, and nothing about the user or their mods is sent.
  Browsing can be turned off again on the tab, which stops all
  registry downloads and clears the cached list. The list is
  cached and refreshed on tab open when over 20 minutes old, or
  with the Refresh button; offline, the cached list shows with
  its last-checked time.
- Collections are community-made and their creators'
  responsibility alone; listing does not mean a collection was
  tested or its description verified. That disclaimer is in the
  disclosure and on listings.

## v0.4.3 — 2026-12-18

- **Concise notifications.** Wizard create/update, import, and export
  notifications are one short line; left-out mods are named, never
  shown as numeric IDs, and tutorial text stays in the Workshop tab
  and README instead of popups.

## v0.4.2 — 2026-12-18

- **Conversion starts only on Play or Convert now.** Deploying —
  including Vortex's automatic deployment after installing, enabling,
  removing a mod, or resuming a collection — no longer starts
  conversion. Deployment proceeds with the safe set, awaiting mods
  stay in the holding folder, and one concise notification says Play
  or Convert now will convert them. The automatic-conversion toggle
  is removed; no setting overrides this.

## v0.4.1 — 2026-12-18

- **Collection ID stamping.** Every Workshop/wizard collection gets a
  random collection ID (`f34-` plus 12 characters), stored on the
  collection and stamped into every export as
  `fallout34.registry.collectionId`. Existing collections are assigned
  one on export or wizard update; the ID is stable across renames and
  re-exports, and imported collections keep theirs. This is what the
  collections registry uses to recognize updates.
- **Collection summary.** The wizard's first step now asks for an
  optional collection summary (up to 280 characters, the short browse
  tile text), stored with the collection and stamped into exports as
  `fallout34.summary`.

## v0.4.0 — 2026-12-18

v0.4.0 is the collection-creation release. It was built and
live-tested through a full create, edit, export and import campaign on
Vortex 2.12.0.

### Added

- **Player collection creation in Vortex Workshop.** Create a Fallout 34
  collection from your profile, from empty, or with the Fallout 34 Wizard;
  then edit required/recommended state, phases, version policy, mod rules,
  file overrides, instructions and art on Vortex's native collection pages.
  Collections carry original Fallout 3, New Vegas and Fallout 4 mods only —
  never converted output or base-game files. Recipients download the
  originals and convert Fallout 3 / New Vegas mods locally.
- **Fallout 34 Wizard.** A guided create/update flow for exclusions, source
  games, required/recommended and exact/latest defaults, plugin load order,
  before/after/conflicts rules, and assumed-prerequisites instructions.
  Opening it from an existing collection updates that collection in place
  instead of creating a duplicate. No mod is forced onto a collection.
- **Prerequisite-aware exclusions.** Collections can exclude Fallout 34 and
  its Prerequisites, and separately exclude mods needed only by optional
  Fallout 34 features. Exclusions read actual Prerequisites membership and
  the base mod's own dependency rules, following dependencies transitively,
  so recommended prerequisites, dependency mods and future optional-feature
  prerequisites do not leak into player collections.
- **Cross-game and external collection entries.** Fallout 3, New Vegas and
  Fallout 4 entries keep their originating game, shown in a new Origin
  column. Nexus entries can be pinned to an exact file or set to latest per
  mod. Non-Nexus mods use Vortex's native Browse, Direct or Manual source
  types. Nexus identity is recovered from Vortex records and archive
  evidence where possible; unknown identity is reported rather than guessed.
- **Native Workshop editing.** Editable collections use Vortex's authoring
  shape, so Edit Collection shows real names, categories, sources, versions,
  instructions and required/recommended state like a normal collection.
  Native edits persist across restart, wizard defaults apply only when the
  wizard is explicitly run, and older collections repair in place.
- **Collection Art tab.** Creators can drag-and-drop or browse for any
  image, drag to position it, wheel or pinch to zoom, and save exact
  464×580 portrait art for the collection tile and exported file.
- **Export and import as a local file.** Export asks where to save, starting
  in Downloads, then gives a concise notification with Open file location.
  Import is available from the new Fallout 34 Collections sidebar tab by
  drag-and-drop, paste-path or Browse. Imported collections land in Added
  Collections with View and Resume; installed collections remain in the
  native Collections tab and creation remains in Workshop.
- **Fallout 34 Collections browser.** A Browse-style sidebar page directly
  under Collections, visible only while Fallout 34 is active, with search,
  reversible Recently Listed / Name / Most Mods / Size sorting, responsive
  collection cards and honest placeholder tiles until shared collections
  exist. No fake registry entries are shown.
- **Original project artwork.** Game, collection, icon and tool artwork was
  generated for this project and replaces previous images.
- **Plain Required/Recommended prerequisite labels.** The Fallout 34 tab
  lists prerequisites as Required or Recommended, explaining that
  Recommended mods are optional and install only if chosen.
- **One prerequisites action.** Check setup always shows Install
  required/recommended mods. It resumes Fallout 34 Prerequisites through
  Vortex's native flow: Required mods first, then the collection-complete
  popup offers Recommended mods, even when Required is already complete.

### Changed

- **Collection features use native Vortex surfaces wherever possible.**
  Creation and editing stay in Workshop, installed collections stay in
  Added Collections, source handling stays in the native Source column, and
  instructions are edited in the native Collection Instructions tab. The
  wizard no longer asks for external source links or custom instruction
  text.
- **Fresh profiles install the full required closure.** Dependencies of
  required mods, including PerkPointsPerLevel and PipboyTabs, and
  prerequisites of ticked optional components plus their dependencies, are
  treated as required. Recommended prerequisites remain the user's choice.
- **Community Supported Mods section removed.** The Fallout 34 tab no
  longer curates or installs community mods; already-installed mods still
  convert and route normally. Collections are the sharing mechanism.
- **All Fallout 34 pages are responsive.** Fallout 34, Conversion and
  Fallout 34 Collections fill and reflow with the space Vortex gives them,
  like native tabs.
- **Extension packaging is root-layout with a stable ID**, so versioned
  zips install through Vortex's Extensions page. Manual updates still
  require Remove, restart, drop the new zip, then restart; Vortex restarts
  on extension removal.

### Fixed

- Wizard-created collections showing a mod count but an empty Edit
  Collection list.
- Edit Collection showing archive names, blank categories, wrong sources,
  Latest on exact entries, warning triangles, or Origin as F34 for every
  row.
- Collection instructions not appearing in the native Collection
  Instructions tab.
- Wizard update creating a duplicate collection or failing to apply its
  required/recommended and exact/latest defaults.
- Native version, Required, Source, Install Type, Instructions and Binary
  Patching edits reverting after restart.
- Prerequisites and optional-component prerequisites leaking into exported
  player collections.
- Imported collections landing editable in Workshop instead of Added
  Collections with View/Resume, and Import appearing on collection tiles.
- Fallout 34 UI, actions, timers, downloads or notifications leaking into
  other managed games. The extension now acts only while Fallout 34 is the
  active game.
- Check setup keeping a stale "all checks pass" after a required mod is
  disabled, and REACTOR reading Ignored after becoming Required through a
  ticked optional component.
- Vortex failing to open after a manual Extensions-page update left
  duplicate extension registrations. Duplicate initialization is ignored
  and reducer defaults are deep-merge safe.

### Known issues

- **Recipient matching for already-installed collection mods is not yet
  live-verified.** In testing, importing a collection whose mods were
  already installed caused some external entries to download duplicates,
  some existing Nexus entries to read Ignored or Disabled, and one install
  to hang. A matching fix is included in v0.4.0, but it has not yet passed
  the live retest; this is the first issue being addressed next. A fresh
  recipient without those mods already installed may not hit it.
- **OG (1.10.163) is not yet live-tested end to end.** NG and AE are
  proven; OG support is built in but still needs a volunteer run.
- **External mods can read Source: Nexus Mods by default.** Vortex metadata
  lookup may match a locally imported archive to its Nexus mirror. Creators
  set Browse, Direct or Manual in the Workshop Source column when a mod came
  from elsewhere; the wizard deliberately does not interrogate provenance,
  matching normal Vortex behaviour.
- **Shared collection browsing is not implemented yet.** Fallout 34
  Collections shows an honest empty state. The planned GitHub registry is
  consent-gated by design: a disclosure with Approve/Refuse and a
  don't-show-again option, absolutely no GitHub querying before approval,
  and Import from zip available whether browsing is approved or refused.
- **Some optional-component prerequisite file pins are unverified.** Where
  an exact Nexus file has not been verified, no file is invented; those
  entries use a browse hint or manual step until the exact file is recorded.
- **Custom Vector Maps in the Capital is untested.** The Mojave map fix is
  known; Capital behaviour still needs a live check.

## v0.3.0 — 2026-12-16

Built from the first full AE start-to-finish run and live-tested
before release.

### Fixed / changed

- Removed the second Install confirmation popup from Vortex's
  native dependency flow. Vortex's own notification and its
  mod-list popup stay exactly as they are; clicking Install
  Dependencies there now goes straight to the download prompts
  instead of asking the same thing again in a second dialog.
  Only that confirmation for Fallout 34's own dependencies is
  auto-confirmed; every other dialog is untouched.

- Missing-prerequisite notification: Vortex's own "Some mod
  dependencies are not fulfilled" notification is the only one.
  An earlier build tried to replace it with a one-click version;
  that regressed into two stacked notifications because Vortex
  only honours the first handler's claim, so it was reverted.
  After cancelling or skipping every download prompt, the
  extension now triggers Vortex's own dependency recheck so its
  native notification comes back instead of vanishing. Check
  setup's Install required mods remains the direct-to-prompts
  action with no confirmation dialog.
- KARMA now prompts inside Vortex like a collection mod: its exact
  file is pinned (80425 / file 416526), no external-page warning.

- Dependency installs now prompt for every missing prerequisite,
  not just one. Vortex's dependency gather deduplicates rules whose
  references look interchangeable; ours all carried a wildcard
  version and no per-mod file identity, so Vortex kept a single
  winner and silently dropped the rest — Install Dependencies did
  nothing and Install required mods prompted only one mod. Each
  required/optional prerequisite rule now carries its own logical
  file name, so all missing mods prompt one by one like a
  collection (Skip moves to the next, Cancel stops).

- Installer console window hidden during conversion; all output stays
  in the Conversion tab.
- External Changes dialogs auto-reconciled for files the extension or
  deployment touched (mid-conversion downloads, load-order deploy,
  Play, enabling/disabling mods). Fallout 34 base files revert to the
  staging copy, never "Use newer file" — except MCM settings files
  (`MCM\Settings\*.ini`, e.g. FallUI.ini): those are player-owned, so
  the updated in-game settings are imported and persist across
  deploy, Play, and profile switches. FallUI.ini is now single-owner:
  the base mod and FallUI - Inventory deploy as different mod types
  with separate manifests, which made Vortex dialogue on every
  deploy; a file override stops the losing copy deploying and
  duplicate manifest entries are deduped, so manual Deploy, Play,
  profile switches and enable/disable no longer pop External
  Changes for it.
- Missing masters and missing prerequisites install like a
  collection: native Vortex prompts one by one at the exact file
  where known, never an external browser download as the primary
  action. Cancelling a missing-masters install re-arms its
  notification with the reason and a Retry action instead of
  silencing it for the session; Check setup always lists what is
  still missing. For prerequisites carried as dependency rules,
  Vortex's own "Some mod dependencies are not fulfilled"
  notification is now the only notification — the extension no
  longer stacks a duplicate still-missing notification above it
  or claims/suppresses the native one. Source mods, Dead Money
  and wrong-version installs, which the native notification
  cannot see, still get the extension's notification.
- Ticking an optional component lists its prerequisites as required
  in Health Check / Check setup (e.g. Power armor needs Outcast
  Paintjob; NVSS patch needs NVSS 2.25 and its framework mods).
  Because optional components are installed as part of the Fallout 34
  base mod, those prerequisites are also dependency rules on the
  Fallout 34 mod itself while the component is ticked or applied, so
  Vortex's own Mods dependencies and Install Dependencies flow see
  them; unticking removes the rules.
- Conversion warnings show one at a time, with an expandable list of
  all warnings during and after conversion.
- The five prerequisite source mods no longer report as redundant.
- Refresh button added to the Conversion tab.
- Known FallUI.ini conflict preset: Fallout 34 loads after
  FallUI - Inventory, unless you set your own rule.
- Fallout 34 Online prerequisites (F4SE Menu Framework and
  Fallsouls - Unpaused Game Menus) now carry verified direct
  download links when the component is ticked.
- Dependency installs prompt like a collection (Download
  manually / Skip inside Vortex) instead of an "open an
  external web page" warning: required mods and optional
  prerequisites with a verified file now use pinned Nexus
  references with no browse hint, exactly like collection
  entries. Prerequisites without a verified file yet (KARMA,
  Outcast Paintjob, NVSS and its framework mods) still open
  their Nexus files tab until their exact file links are
  recorded. KARMA's exact file has since been recorded and pinned.
- **Install required mods now installs like a collection.** The
  old custom dialog (a wall of per-mod buttons over a wall of
  text) is gone. One click hands the Fallout 34 mod's dependency
  rules to Vortex's own install flow, which prompts, downloads,
  installs and enables the missing mods one by one at the exact
  pinned file. Mods already installed are enabled and deployed
  instead of downloaded again; deployment-pending mods only
  deploy. Fallout 3 / New Vegas source mods and the Dead Money
  DLC, which no dependency rule can fetch, get one short
  notification saying what to do.
- **Deployed state persists across Vortex restarts, extension
  updates and profile switches.** Rule syncs no longer churn
  rules Vortex had augmented (which marked deployment pending
  on every open), and if Vortex itself reports deployment
  pending when Fallout 34 starts or a profile is switched to,
  it applies automatically once instead of waiting for a manual
  Deploy/Apply click. Nothing deploys during a collection
  install or a running conversion, and an unchanged, already
  deployed profile needs nothing.

## v0.2.0 — 2026-12-16

Everything since v0.1.0, the previous GitHub release. The headline work is a
native Vortex collection for the prerequisites, a complete uninstall, and a
long series of live-tested fixes to make the collection behave like any
other Vortex collection.

### Added

- **Fallout 34 Prerequisites collection.** The extension generates a local
  Vortex collection for your detected Fallout 4 version (OG 1.10.163 /
  NG 1.10.984 / AE 1.11.240) containing the correct pinned file of every
  required mod — Fallout 4 frameworks plus the Fallout 3 and New Vegas
  source mods that are baked into the converted worlds — and seven
  recommended mods. Every entry is pinned to an exact Nexus file and
  downloads directly from Nexus; Vortex's internal browse window is never
  used. Required mods install first, then Vortex's own
  collection-complete popup asks whether to install the recommended mods,
  exactly like a normal collection. "No Thanks" leaves them skipped.
- **Collection rows carry real data.** Pending and installed rows show the
  correct author, uploader (with working profile links), version, picture,
  description, a direct link to the exact download file, and an Origin
  column (FO3 / NV / FO4 / F34) in both the Mods list and the collection
  Mods list. Approval is strict: a wrong-version file does not satisfy a
  requirement.
- **Complete uninstall.** Tools & actions now has one button,
  "Uninstall Fallout 34", with a confirmation popup listing the plan.
  It removes every Fallout 34 mod, download, profile and record, sweeps
  the dedicated folder and the Fallout 3 / New Vegas folders of everything
  the extension placed, forgets all root locations, and stops Vortex
  managing Fallout 34 — leaving a clean Fallout 4 copy in the dedicated
  folder and the installer untouched, ready for a fresh setup. Each
  attempt writes one log file to your Downloads folder
  (`Fallout34-uninstall-YYYYMMDD-HHMMSS.log`) recording the plan, steps,
  failures and final verification.
- **Loose-only mod support.** Fallout 3 / New Vegas mods with no plugin
  (textures, meshes, sound only — e.g. Custom Vector Maps) no longer fail
  conversion or halt deployment; their assets are installed directly.
- **Plain-language collection instructions** explaining required vs
  recommended mods and the setup steps, without internal file/version
  detail.

### Changed

- **Base conversion only starts when you say so.** Deploying — including
  collection finalizing and auto-deploy — never starts the first base
  conversion. It begins only from Convert now or Play, after you have
  finished choosing mods. Setup deployments are fast and silent and never
  enter the conversion pipeline.
- **No popups on startup or profile switch.** Disabled prerequisites in a
  new profile surface as a notification with an Enable action instead of a
  dialog or a browse-for-download window.
- **Prerequisite source mods nest under Source Files** like converted
  mods' kept originals, instead of deploying loose into the Fallout 3 /
  New Vegas Data folders; they are materialised only for the duration of
  an installer/converter run.
- **Optional components wording** now states installed components are part
  of the base conversion and apply to every profile.
- **Notifications use native Vortex shape** — short titles, clean mod
  names, no archive filenames or file paths.
- **Tools & actions trimmed** to the single Uninstall button; everything
  else lives where it already belonged (Check setup, Conversion tab, Play,
  the collection, notifications).
- **NVSS "Patch not applied" Fix button** opens the Optional components
  section (the patch is an installer component, not a download). The
  Install state keeps the Nexus link.
- Released credits use the online name ShatterPro0f only.

### Fixed

- Collection Resume doing nothing (the locally generated collection now
  has a real archive and download record, which Vortex's install driver
  requires).
- Collection Resume re-downloading already-installed mods as duplicates;
  exact installed copies are recognised, tagged and enabled instead.
- Recommended mods prompting before the collection-complete popup,
  appearing as Required, sitting at status Ignore, or the
  "Install optional mods" click looping on "Finalizing installation"
  without installing anything. The required-first → popup → optional
  choice flow now works end to end, verified live on AE.
- Check setup falsely reporting mods missing after switching games or
  profiles; deployment-pending now reads as one clear line with a Deploy
  action.
- External Changes dialogs from loose-only conversion staging swaps.
- Uninstall leaving profiles, root locations, work caches or logs behind,
  and a crash part-way through uninstall.
- Warning triangles and stale version on the generated collection and
  base mod rows.
- Removed the right-click conversion entries from Fallout 3 / New Vegas
  mods.

### Known issues (next update)

- The installer command-line window still opens during conversion; the
  extension already shows the same progress in Vortex, so it will run
  hidden.
- Downloading/installing a mod mid-conversion can raise Vortex's External
  Changes dialog (choose Revert, then Confirm — never Save; the download
  itself is not lost).
- Ticking an optional component does not yet list its prerequisites in
  Health Check (e.g. Power armor needs Outcast Paintjob; the NVSS patch
  needs NVSS and its framework dependencies).
- Conversion warnings (mostly repeated patch-overwrite notices) take too
  much space; they will collapse to one at a time with an expandable list.
- OG (1.10.163) is built in but not yet live-tested end to end; NG and AE
  are proven. Two collection rows (SSR Fixes, Street Lights) have no
  verified main picture, and one uploader link (Custom Vector Maps) is
  missing its account ID.