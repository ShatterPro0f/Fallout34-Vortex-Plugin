# How Fallout 34 Support works

A detailed explanation of what this Vortex extension does and how it
does it. For installation and everyday use, see `README.md`. For what
Fallout 34 itself is, see the installer readme:
https://github.com/cobaltmods/Fallout34_Installer

Current public release: **v0.7.0** (internal build v0.7.36).

## The problem it solves

Fallout 34 (by Cobalt Mods) converts Fallout 3 and Fallout: New Vegas
— games, DLC, and mods — into Fallout 4's engine, using an installer
program you run yourself. Without this extension that means a separate
Fallout 4 copy managed by hand, mods converted one at a time outside
your mod manager, and no load-order tooling.

This extension registers Fallout 34 in Vortex as its own game, pointed
at a dedicated Fallout 4 copy. Everything then happens inside Vortex:
setup, required mods, base conversion, adding Fallout 3 / New Vegas /
Fallout 4 mods in one profile, automatic conversion of the older
games' mods, load order, and launching. Your regular Fallout 4
install and profiles are never touched.

The extension includes none of the installer. It drives the installer
you already have, through the same command-line interface the
installer's own interface uses, and reads its logs.

## The pieces

### A separate game with a dedicated copy

Fallout 34 is registered as a Vortex game whose folder is a dedicated
copy of Fallout 4 (1.10.163, 1.10.984, or 1.11.x — detected from
`Fallout4.exe`). The dedicated copy keeps converted content, saves and
settings apart from a normal Fallout 4 setup. Fallout 3 and New Vegas
installs are read from, never modified: conversion consumes their
files, it does not write back into them.

### One mod list, three origins

Mods from all three games live in one Fallout 34 profile:

- **Fallout 4 mods** install and deploy normally into the dedicated
  copy.
- **Fallout 3 / New Vegas mods** are downloaded from their Nexus pages
  but routed into the Fallout 34 profile automatically while Fallout
  34 is active. Before conversion they are held in a holding folder so
  original files can never reach Fallout 4. On Deploy, Play, or
  Convert now, each is converted and the converted output replaces the
  staging content in place — same mod entry, same metadata, so
  enabling, disabling, updating and uninstalling all behave normally.
- An **Origin column** in the mod list shows which game each mod came
  from.

Converted plugins are named with a suffix: `_F34` for Fallout 3 mods,
`_FNV34` for New Vegas mods.

### Required mods, matched to your game version

The Fallout 34 tab walks through everything required: the Fallout 4
side (F4SE, Address Library, Buffout/Addictol, dialogue interface,
MCM, Workshop Framework, and friends) with the exact file for your
detected game version, plus the required Fallout 3 / New Vegas source
mods the installer consumes. Source mods install from inside Fallout
34 — no switching games — and deploy into the source game's Data
folder, where the installer reads them. Their converted content is
baked into the base conversion by the installer itself, which is why
their folders keep the original files and carry a
`README - Installer Prerequisite.txt` explaining that.

The **Fallout 34 Prerequisites** collection installs the required
mods first (phase 0), then stops: Vortex shows its native
collection-complete popup asking about the optional (recommended,
phase 1) mods, exactly like any other collection. **Install
optional mods** installs them; **No Thanks** skips them.
Recommended mods are extras Fallout 34 works without; they carry
Vortex's native Recommended tag, start as Not installed, and only
show Ignore if you choose No Thanks.

Check setup, at the top of the Fallout 34 tab, prints every problem
it finds with the fix to follow: missing paths, missing or
wrong-version required mods, unconverted mods, missing requirements.

### Player collections

Collection creation is Vortex's native **Collections >
Workshop** process, as close to native as possible: create
from profile or empty, then edit mods, required/recommended,
install phases, version policy, mod rules, file overrides and
instructions in Workshop. The extension adds only what Vortex
cannot handle natively for Fallout 34, each proven from Vortex
2.10.1 source:

- Workshop Create has no extension hook for a fourth option
  (its three native options are untouched), so the Fallout 34
  collection setup wizard opens from the closest native
  surfaces, all inside the Collections tab (in v0.7.0: no
  collection entry points on the Fallout 34 tab):
  **Create Fallout 34 collection (wizard)** on the Workshop
  Create a collection card (`collection-actions` with no
  instanceId; collection tiles pass an id and are excluded —
  **Import collection file** uses the same condition, after
  live testing showed it on the Prerequisites tile, and opens
  a dedicated Import window: paste-path text line plus
  **Browse...** (`api.selectFile`, .zip/.json filter) opening
  Explorer; Vortex exposes no API to register a custom card
  inside Added Collections, so the Create card is the closest
  native placement)
  and **Create with Fallout 34 wizard** on the Workshop
  Fallout 34 edit tab (`registerAction` / `showDialog` /
  `registerCollectionFeature` are the available APIs). The
  wizard is dialog steps only — basics and exclusions, source
  games and defaults, instructions — and the last
  step creates or updates an editable Workshop collection directly
  through the same registration machinery as an imported
  collection. Defaults: exclude Fallout 34 and its Prerequisites (recipients install these first; actual Prerequisites membership, base-mod requirement rules, and their dependency closure — the "+1" mods),
  mods needed only by optional Fallout 34 features (recipients get them automatically if they tick that feature), disabled mods and other
  collections; include Fallout 3 / New Vegas / Fallout 4;
  required by default; exact versions only; load order and
  mod rules carried; assumed-prerequisites instructions;
  grey missing-image tile/no custom art unless set in the Collection Art tab. Creator choices are stored in the collection
  rules (requires/recommends, phase, update policy), on the
  collection itself and in the exported manifest's
  `fallout34.wizard` block, so the sanitize watcher, the
  exporter and an import all respect them; fresh rules never
  carry an ignored flag. Per-mod policy stays on the native
  Workshop edit page, and Workshop edits win over the wizard
  creation defaults at export. Running the wizard in update
  mode deliberately reapplies its required/recommended and
  exact/latest defaults across existing entries, preserving
  phase, source, per-mod instructions, native-tab
  instructions and custom art. The wizard final page offers
  only Assumed prerequisites vs Custom instructions only and
  points to the Collection Instructions tab for wording.
  Collection art lives in its own Collection Art edit tab,
  left of the Fallout 34 tab (registration order; the API has
  no priority argument): any image, crop/resize to 464×580,
  compressed on export, classic grey missing-image default
  with centred drag-and-drop-or-browse button and reset;
  after choosing an image, drag it inside the fixed frame to
  position it, scroll/pinch to zoom at the cursor, or use the
  secondary Zoom slider; Reset fit recentres at minimum zoom.
- Non-Nexus mods travel as native external source entries
  (`browse` / `direct` / `manual`, Vortex's `downloadHint`
  mechanism), set by the creator in the Workshop edit page
  Source column exactly as in normal Vortex; the wizard has
  no source step and adds no warning. The exporter preserves
  source/URL/instructions — including for an external entry
  whose local mod is not installed on the exporting machine —
  and import rebuilds the native download hint. A mod left
  without a URL is excluded and named, never guessed.

- Workshop create/add has no exclusion filter and includes
  every enabled mod. A watcher strips base-mod, universal
  prerequisite, optional-component prerequisite and
  nested-collection dependency rules from editable Fallout 34
  Workshop collections, with a plain notification naming what
  was removed and why, and stamps assumed-prerequisites
  instructions where absent (creator text/art never
  overwritten; default art is grey, no custom art). Recipients are assumed
  to have Fallout 34 + Prerequisites installed first; optional
  prerequisites are left out and nothing is forced onto a
  collection.
- Workshop load-order game support has no fallout34 entry, so
  the extension registers a collection feature
  (`registerCollectionFeature`) that generates plugin load
  order + Fallout 34 metadata into the manifest, parses/applies
  it once on install, and carries pending state across Workshop
  clone. Converted plugin names travel as-is; recipient
  conversion recreates them.
- Native export hard-fails on weak Nexus identity, so identity
  recovery runs first (mod attributes/URLs, linked download
  record in every id shape, uniquely associated download
  record, staging/Source Files meta/FOMOD evidence, matching
  download archive/.meta, unambiguous Nexus archive filename)
  and recovered identity is stamped back onto the mod.
  Conflicting authoritative evidence, ambiguous filenames and
  mods with no evidence anywhere are excluded with a plain
  notification, never guessed. Exact files pin exactly;
  unknown file or Workshop latest policy exports latest.
- Native sharing is Nexus upload only and there is no Nexus
  fallout34 domain, so **Export collection file** (Workshop
  Fallout 34 edit tab, or the editable collection's mod
  action) opens Vortex's native folder picker
  (`api.selectDir`, defaulting to Downloads; cancel exports
  nothing) and writes a shareable zip (`collection.json` +
  original art) there from the Workshop collection's
  own rules — required/recommended, phase and version policy.
  Success notification is concise ("Collection exported:
  <name>", mod count) with a native **Open file location**
  action (`shell.showItemInFolder`, Explorer fallback)
  preserved, exclusions re-checked, load order and user
  before/after/conflicts rules included. Vortex's Upload
  button remains visible and will fail for Fallout 34; that
  cannot be removed without upstream changes. **Import
  collection file** (a Collections-tab action opening a
  path dialog, also inline on the Workshop Fallout 34 edit
  tab; Vortex has no local collection import) accepts the
  zip or a bare
  `collection.json`, validates it, and registers an editable
  Workshop collection in its own `f34-user-collection-*` tag
  namespace with a real archive/download record for native
  Resume, disabled on first import. Already-installed copies
  (pinned Nexus, latest Nexus, and external entries alike)
  are matched and stamped, and their archives regain the
  source game in the download record, so Resume enables the
  existing mods instead of downloading duplicates. Load order and
  ordering rules apply once from persistent pending state;
  later manual changes are never fought.

### Base conversion

Base conversion starts only when you press Convert now (or Play):
deploying — including deployment during collection installation —
never starts it, so it cannot
begin before setup and your mod list are finished. Convert now
runs the installer silently into a managed "Fallout 34" base mod in Vortex staging, so the converted games deploy, disable
and uninstall like any other mod. The Conversion tab shows live
progress and the installer's log as it runs. Optional components
(gambling and Caravan, settlements, legendaries, workbenches, the
NVSS patch, and others) are part of the installer, not Nexus mods:
tick them in the Fallout 34 tab and Apply re-applies installer options
without a full reconvert. Installed components are part of the
base conversion and apply to every Fallout 34 profile, rather
than being chosen separately for each profile. They are ticked
automatically; Apply skips them.

### Automatic mod conversion

When a Fallout 3 / New Vegas mod is enabled and you Deploy, Play, or
Convert now (or immediately on install, if you turn that setting on),
the extension runs the installer's mod converter for each waiting mod:

1. The original files are preserved in a source cache first, so
   reconversion after an installer update, and recovery, never depend
   on re-downloading.
2. Requirements are checked before converting. A mod that needs
   another mod (its "master") is held back with an explanation naming
   what to install, instead of producing a plugin that crashes the
   game. When the requirement arrives, both convert together, in
   dependency order.
3. Conversion is atomic. Output is built aside and only installed
   into the mod's folder when the converter finishes successfully
   with real output. If conversion fails or is cancelled, every trace
   of the partial output is deleted; the original mod and the failed
   log are kept, and the mod returns to awaiting conversion. Other
   mods in the queue still convert.
4. Converted output deploys into the dedicated copy and joins the
   load order. Disabling or uninstalling the mod removes the
   converted files with it; re-enabling brings them back without
   reconverting.

With **Keep original files** on (default), converted mods also keep
their originals in a `Source Files` subfolder, excluded from
deployment and the load order. The required Fallout 3 / New Vegas
prerequisite mods nest their originals the same way
unconditionally — nothing of theirs deploys loose; the extension
places the files in the source game's Data folder only while the
installer/converter runs and removes them afterwards, and the
prerequisite check reads the nested staging folder.

A Cancel conversion button stops a run cleanly: partial output is
removed, originals and logs are kept, and the mods can be converted
again later.

### Play

Play converts anything waiting, deploys, sorts the load order, then
launches through F4SE. If conversion is waiting on something or has
failed, Play explains why instead of launching without your mods.

### Load order and profiles

Vortex's native Plugins tab only exists for games built into Vortex,
so the extension provides a Load Order tab: drag to reorder, or sort
with LOOT (Fallout 4 masterlist, converted masters locked at the
top). Each Fallout 34 profile keeps its own mod list and plugin list,
kept separate from Fallout 4 profiles by Vortex's native profile-file
sync — switching profiles never leaks one game's plugins into the
other. New profiles start with every mod disabled; the extension
shows a "Prerequisites disabled" notification whose Enable action
enables the already-installed prerequisites and base mod
(prerequisites first), including transitive dependencies of
required mods and ticked optional-component prerequisites;
recommended mods remain the user's optional choice. No popup
on startup or profile switch. It
never force-enables the base mod while a required mod is disabled
or missing, so Vortex's download flow cannot fire on startup for
mods that are already installed.

### External Changes, handled

Conversion replaces files in mod folders, and the game writes its own
settings files. Vortex would normally stop deployment with an
External Changes dialog asking what to keep. The extension confirms
these in the background (newer file wins, deleted originals stay
deleted), so deployment proceeds without a dialog to answer — and
without the risk of picking the option that restores originals over
converted output.

### Prerequisites: Required and Recommended

The Fallout 34 tab lists Prerequisites labelled **Required**
or **Recommended**. Required mods are needed for Fallout 34
to work. Recommended mods are optional extras and install
only if you choose them. Check setup's **Install
required/recommended mods** button resumes the Prerequisites
collection directly; Vortex installs
Required mods first, then asks about Recommended mods.

### Reset and removal

Reset options remove conversion output and management state while
leaving your games, downloads and original mods alone, so setup can
be redone cleanly.

## Limits

- The installer is not included and is never downloaded for you.
- TTW (Tale of Two Wastelands) mods are not handled yet; Fallout 3
  and New Vegas sources only.
- Mods that ship their own engine DLLs (script-extender plugins for
  the old games) cannot convert — there is no Fallout 4 equivalent
  for the converter to produce. Mods that merely require NVSE/JIP/
  JohnnyGuitar script functions generally convert, because the
  installer implements those functions.
- Before removing Fallout 34 from Vortex, switch to a Fallout 4
  profile first.

## Credits

Fallout 34 and its installer/converter are the work of **Cobalt
Mods**; this extension only connects Vortex to their tool. Fallout is
a trademark of Bethesda Softworks. Vortex is by Nexus Mods.
Load-order sorting uses LOOT and its Fallout 4 masterlist.

### Uninstall Fallout 34

Tools & actions holds one button: **Uninstall Fallout 34**. It
removes every Fallout 34 trace except the installer folder and this extension:
deployment is purged, all Fallout 34 mod entries (base mod and
Prerequisites collection included), staging, downloads, profiles,
holding/work/LOOT caches, extension settings/records and game
discovery are deleted, Vortex stops managing Fallout 34 (it
returns to Unmanaged with every root location — dedicated copy,
Fallout 3, New Vegas, installer, work folder — forgotten),
Fallout 34 files are swept out of the
dedicated folder leaving a clean Fallout 4 copy intact there,
extension-placed files are
swept from the Fallout 3 / New Vegas Data folders, and Fallout 34
lines are stripped from the shared plugin lists. Downloads also
listed for another game keep their archive. The main Fallout 4
install is guarded against overlap and never touched. A
verification pass re-reads Vortex state and disk and reports any
leftovers instead of assuming success. One log file per uninstall
attempt is written to the user's Downloads folder
(`Fallout34-uninstall-YYYYMMDD-HHMMSS.log`), appended as each
step completes so it survives a crash mid-uninstall; it records
the plan, completed actions, failures and verification leftovers.


## Game scoping

Fallout 34 Support only acts while Fallout 34 is Vortex's active
game. Its pages, actions, collection tools, health checks,
notifications, download routing, deployment and conversion work
are all gated on that, including after dialogs and timers. Other
managed games are left completely alone.
