# Fallout 34 Support — Vortex Extension

Adds **Fallout 34** (by Cobalt Mods) to Vortex as its own game, so you
can set it up, install Fallout 3, New Vegas, and Fallout 4 mods in one
profile, and play — all from inside Vortex, without touching your
regular Fallout 4 setup.

**Current public release: v0.5.20**.

For what Fallout 34 is, how conversion works, and installer options,
see the installer readme:
https://github.com/cobaltmods/Fallout34_Installer

> **Beta:** setup, base conversion, and playing across all three
> wastelands from one Vortex profile work. Automatic conversion of
> newly added Fallout 3 / New Vegas mods works end to end. If
> something stops, the Conversion tab explains why.
>
> **Tested versions:** Fallout 4 **1.10.984 (NG)** and **1.11.240
> (AE)** are proven end to end, including a fresh setup, collection
> install, base conversion, deployment, and loading into the world.
> Support for 1.10.163 (OG) is built in, including version detection
> and matching required-mod files, but it has not been tested end to
> end yet. If you run OG and try this, a report either way helps:
> your game version, whether Check setup passed, and a screenshot
> plus the converter log if anything stops.

## Why use it?

- Fallout 34 gets a **dedicated copy of Fallout 4** and its own Vortex
  profiles. Your main Fallout 4 game is never touched.
- Fallout 3, New Vegas, and Fallout 4 mods live in **one mod list**.
  Fallout 3 / New Vegas mods convert when you press Play or
  Begin conversion. Deploying, installing, and removing leave
  them awaiting conversion.
- **Play does the right thing**: it converts anything new, deploys,
  sorts your load order, then launches. If something can't convert, it
  tells you why instead of launching without your mods.

## What you need

- **Vortex** (tested with 2.12.0)
- **Fallout 4** — a separate copy just for Fallout 34 (1.10.163,
  1.10.984, or 1.11.x)
- **Fallout 3** and **Fallout: New Vegas**, installed normally
- **The Fallout 34 installer** from Cobalt Mods (not included here)
- The required mods listed in the extension — it walks you through them

Disk space and conversion time are covered in the installer readme.

## Install the extension

1. Extract the zip — it contains one folder, `fallout34-support`.
2. Paste that folder into `%AppData%\Vortex\plugins\`, replacing any
   existing copy.
3. Restart Vortex. **Fallout 34** appears in the Games list.

Updating works the same way: paste over, restart.

## First-time setup

1. **Make a dedicated Fallout 4 copy** in its own folder (for example
   `D:\Games\Fallout 34`). Don't use it for regular Fallout 4 play.
2. **Add Fallout 34 in Vortex**, open its tab, and set the four paths:
   dedicated Fallout 4 copy, Fallout 3, New Vegas, and the installer
   folder. Suggestions are filled in where possible.
3. **Check setup** (top of the Fallout 34 tab) until it reports no
   problems. Every problem is printed there with the fix to follow.
4. **Install the mods** from the **Fallout 34
   Prerequisites** collection (Collections tab > Resume).
   Required mods download first. When they are done, Vortex
   shows its collection-complete popup and asks about the
   optional (recommended) mods, like any other collection:
   choose **Install optional mods** to get them, or
   **No Thanks** to skip them. Recommended mods are tagged
   Recommended and start as Not installed; they only show
   Ignore if you choose No Thanks. Downloads land in the
   Fallout 34 profile automatically. Deploy once at the end —
   deploying leaves mods awaiting conversion.
5. **Convert.** When setup and your mod list are finished, click **Begin conversion** on the Conversion tab and watch it for
   live progress. If anything required is missing, it stops and says
   what to fix. Don't deploy or purge while it runs.
6. **Play.**

## Everyday use

- **Fallout 4 mods:** install them in the Fallout 34 profile as usual.
- **Fallout 3 / New Vegas mods:** use the **Get mods** menu to open the
  right Nexus page; downloads route into Fallout 34 automatically.
  Install, then press Play or Begin conversion — conversion happens first. Check the
  mod page's requirements first: if a mod needs another mod (a
  "master"), install that too, or conversion holds it back and
  explains why.
- **Removing a mod:** uninstall it in Vortex and deploy. Converted
  files are removed with it.
- **Removing Fallout 34 entirely:** Tools & actions > **Uninstall
  Fallout 34**. It deletes all Fallout 34 mods, downloads,
  profiles and records, sweeps Fallout 34 files out of the dedicated
  folder and the Fallout 3 / New Vegas folders, leaving clean
  Fallout 4, Fallout 3 and New Vegas folders, and stops
  Vortex managing Fallout 34 — it returns to Unmanaged with every
  root location forgotten, like a fresh setup. The installer,
  this extension, your main
  Fallout 4, Fallout 3 and New Vegas installs, and shared saves/config
  are kept. It asks for confirmation and reports a verification
  result; it cannot be undone. One log file of the uninstall (plan, actions, failures and verification leftovers) is saved to your Downloads folder. If anything cannot be removed, the report lists it and root locations are kept so Uninstall can be run again to finish.
- **Collections:** create and edit them in Vortex's native
  **Collections > Workshop** (from profile or empty; required/
  recommended, phases, version policy, mod rules and
  instructions there), or start from **Create Fallout 34
  collection (wizard)** on the Workshop Create a collection
  card (also **Create with Fallout 34 wizard** on the
  Workshop Fallout 34 edit tab). All collection features
  live in the Collections tab. Workshop Create has no hook
  for a fourth option, so its three native options are
  untouched; the wizard pre-configures a new editable Workshop
  collection — exclusions (Fallout 34 and its Prerequisites, which recipients install first;
  mods needed only by optional Fallout 34 features, which recipients get automatically if they tick that feature; disabled mods, other
  collections; all excluded by default), source games
  (Fallout 3 / New Vegas / Fallout 4), required-by-default and
  exact-versions-only defaults, load order and mod rules,
  instructions template (Assumed prerequisites or Custom;
  wording is edited in the Collection Instructions tab) —
  and then you edit individual
  mods in Workshop as usual. Fallout 34 automatically removes
  the base mod, Prerequisites and optional-component
  prerequisites from plain Workshop collections, with a
  notification — recipients are assumed to have them installed
  first, and no mod is forced onto a collection; a wizard
  choice to include them is stored and respected. Share with
  **Export collection file** in Workshop, or publish to the
  registry with **Upload to Fallout 34 Collections** beside it
  (not Vortex's native Upload — there is no Nexus fallout34
  domain; that one will fail), and
  import a shared zip with **Import collection file** on the
  Workshop Create a collection card in the Collections tab
  (not on a collection tile): its Import window takes a
  pasted path or **Browse...** in Explorer to select the
  .zip, then install it there with Resume.
  Collections carry the original files only — Fallout 3 / New
  Vegas mods convert on the recipient's machine. Nexus
  identity is recovered from mod attributes, download records,
  Source Files meta/FOMOD evidence, matching download archives
  and unambiguous Nexus archive filenames before any mod is
  called unknown. External sources work exactly as in normal
  Vortex: set Browse, Direct or Manual in the Workshop edit
  page Source column. The wizard asks no source questions.
  Collection art defaults to a grey missing-image tile; set it
  in the **Collection Art** tab (left of the Fallout 34 tab)
  with its centred drag-and-drop-or-browse button, then drag the
  image inside the fixed frame and scroll/pinch to zoom;
  export is cropped/resized to 464×580 — export writes exactly that size, compressed.
  Export asks for a folder (Downloads by default) and the
  success notification's **Open file location** button reveals
  the zip. A
  mod with no proven identity is left out and named in a
  notification, never guessed and never silently dropped.
- **Load order:** use the Load Order tab — drag to reorder, or Sort to
  let LOOT handle it. The converted base game stays locked at the top.
- **Profiles:** each Fallout 34 profile keeps its own mod list and
  plugin list, separate from Fallout 4. A new profile starts with
  everything disabled; a "Prerequisites disabled" notification
  offers to enable the installed prerequisites and base mod in it —
  including dependencies of required mods and prerequisites of
  ticked optional components. Recommended mods stay your choice.
  Nothing needs downloading again, and no popup interrupts startup.
- **Status:** the Conversion tab is a card layout: a status card
  with the Next step and actions (**Begin conversion**, **Apply
  optional components**, **View setup**, **Refresh**), a Base
  games card with its plugin list collapsed behind a count, and
  a **Converted mods** dropdown — collapsed between conversions
  with an accurate count in its title, opening to show every
  converted mod in the mod list. When a conversion completes it
  opens by itself showing just the recently converted mods, then
  clears and collapses once they are deployed. Messages such as
  "Nothing to convert" appear as a card above the Console; the
  page keeps its layout in every state. **Refresh** returns the
  tab to its default state and never disturbs a running
  conversion.
- **Console pane:** the right side of the Conversion tab is
  dedicated to the console whether a conversion is running or
  not — live installer output during a run, the last run's
  output afterwards. A chevron button minimises it to a slim
  strip on the right edge and expands it again; the choice is
  remembered, and a conversion starting opens it automatically.
- **Save file conversion:** the Conversion tab's Save file
  conversion card converts a Fallout 3, New Vegas, or TTW `.fos`
  save with the installer's own save converter. Choose the save,
  choose where the converted save goes — your Downloads folder
  or the Fallout 34 save folder — and press **Convert save**.
  The original is never overwritten; if the destination already
  has a save with that name, the converted copy gets a numbered
  suffix.
- **Origin sort and filter:** click the **Origin** column header
  in the Mods list to group mods in game order — Fallout 3,
  then New Vegas, Fallout 4, and Fallout 34 base/patch mods
  last; click again to reverse. The dropdown under the Origin
  header filters the list to one origin: All origins, Fallout 3,
  New Vegas, or Fallout 4.

## Collection registry browsing

The **Fallout 34 Collections** tab can browse community collections
from the public registry at
https://github.com/ShatterPro0f/Fallout34-Collections — portrait
cards with art, search and sorts, a detail page with the full mod
list, per-mod download sizes and total, and **Add collection**,
which verifies the downloaded file's size and SHA-256 fingerprint
against the registry before importing it into Added Collections.

- **Consent first.** Nothing is downloaded from the registry until
  you approve the disclosure on the tab. Refusing leaves Import
  from zip and an Enable button; browsing can be turned off again
  at any time, which clears the cached list.
- **No sign-in.** Browsing and installing need no GitHub account,
  sign-in, or token, and nothing about you or your mods is sent.
- **Creators' responsibility.** Collections are community-made;
  listing does not mean a collection was tested or its description
  verified. Contents are the original creators' responsibility.
- **Publish yours (optional):** on your editable Workshop
  collection, choose **Upload to Fallout 34 Collections**. The
  dialog offers two equal choices. **Submit manually in my
  browser** exports the zip to your Downloads folder and opens
  the registry's submission form prefilled; you sign in on
  GitHub yourself and attach the zip. **Sign in with GitHub and
  upload for me** shows a short code to approve on GitHub's own
  sign-in page (your password stays on GitHub's website; the
  extension never sees it, and the sign-in is used for that one
  upload and not stored), then the extension forks the registry
  to your account, stages the zip there, and opens the
  submission as you. GitHub asks permission to access your
  public repositories for that fork/stage/submit work. Either
  way, checking and publishing are automatic, and only your
  GitHub account can publish updates to your collection — bump
  the version in the upload dialog for updates. Browsing and
  installing never need a GitHub account or sign-in; publishing
  is the only place one enters, and only if you choose it.
  **Setup pending:** sign-in through the extension needs the
  Fallout 34 Support GitHub app registration finished first;
  until a build carries that registration, the dialog says so
  plainly and manual submission is the working door.
- **Security posture.** Registry data is treated as untrusted:
  collection names and paths are containment-checked, zips are
  bounded against zip bombs, external source URLs must be https
  on public hosts, redirects stay within pinned GitHub locations,
  cached data is revalidated, and Add verifies size + SHA-256
  before importing. The extension and registry tools have no
  third-party dependencies and contain no secrets or tokens.
- **Known limits.** Listing is a safety/format gate, not
  verification a collection works. The registry hash detects
  transport tampering, not a compromised registry account.
  External (non-Nexus) downloads have no hash to check. Only add
  collections from creators you trust: installed mods can contain
  plugins and DLLs.

## Features

- Fallout 34 as a separate Vortex game with its own profiles
- Guided setup with path suggestions and a setup checker
- Required-mod downloads matched to your game version
- Required Fallout 3 / New Vegas mods install from inside Fallout 34 —
  no switching games
- Conversion run from Vortex, with live log and progress
- Conversion of Fallout 3 / New Vegas mods from Play or Begin conversion
- Missing-requirement protection: mods needing another mod are held
  back with an explanation instead of crashing the game
- Play converts, deploys, sorts, then launches — or explains why not
- Load Order tab with drag-to-reorder and LOOT sorting
- Player collections in native Collections > Workshop, with a
  Fallout 34 setup wizard (exclusions, source games, defaults),
  load-order capture and local
  export/import for sharing
- Origin column showing which game each mod came from, sortable
  in game order with a filter dropdown (All origins / Fallout 3 /
  New Vegas / Fallout 4)
- Save file conversion for Fallout 3, New Vegas, and TTW saves,
  to Downloads or the Fallout 34 save folder
- Card-based Fallout 34 and Conversion tabs, with a dedicated
  console pane on the Conversion tab
- Downloads for all three games route into Fallout 34 while it's active
- Per-profile plugin lists that never leak into Fallout 4 profiles
- Reset, clean-removal, and full-uninstall options (full uninstall
  deletes every Fallout 34 trace except the installer and this
  extension, leaving clean Fallout 4, Fallout 3 and New Vegas
  folders, and Vortex stops managing Fallout 34 with its root
  locations forgotten)

## Troubleshooting

- **"Waiting on required mods" / "waiting on deployment"** — something
  required is missing, disabled, the wrong version, or not deployed.
  The message names it; fix it via the Prerequisites collection
  (Collections tab > Resume) or the Check setup section. "Waiting
  on deployment" fixes itself after one deploy.
- **A mod is held back** — it needs another mod installed and enabled
  first. The message names it. Install it, deploy again, and both
  convert together.
- **Conversion failed** — the Conversion tab names the mod and the
  log. Partial converted output is deleted automatically; the
  original mod and the failed log are kept, and the mod returns to
  awaiting conversion. Other mods still convert; the game won't
  launch until the failure is fixed or the mod is removed.
- **Play won't launch** — on purpose, when conversion is waiting or
  failed. The notification and Conversion tab say why.
- **Original files in a mod folder** — required Fallout 3 / New
  Vegas prerequisite mods (ATMOS, DC Interiors, Street Lights,
  Interior Lighting Overhaul, Mesh Improvement Mod) keep their
  original files nested in a `Source Files` subfolder, excluded
  from deployment so nothing deploys loose; the converted copy
  lives in the Fallout 34 base mod, and their folder carries a
  `README - Installer Prerequisite.txt` explaining this. While the
  installer/converter runs, the extension places those files in
  the source game's Data folder temporarily and removes them
  afterwards. Converted mods you add keep originals in a
  `Source Files` subfolder when **Keep original files** is on
  (Fallout 34 tab > Conversion & deployment, on by default),
  excluded from deployment and the load order.
- **Conversion timing** — build your mod list first, then press
  **Begin conversion** on the Conversion tab (or Play) when you
  are ready. Deploying leaves mods awaiting conversion. Play
  converts anything awaiting, deploys, and sorts before launch.
- **Hover help** — every setting, toggle and button on the Fallout
  34 and Conversion tabs explains itself in plain language when
  you hover over it; toggles and dropdowns also show a short
  explanation underneath.
- **External Changes** — handled automatically. Conversion and
  game-written settings files are confirmed in the background
  (newer file wins); no dialog to answer.
- **Workshop Framework warning on Next Gen (1.10.984)** — wrong
  version. Use Check setup > Install required/recommended mods to get the right one.
- **Version on the Fallout 34 tab doesn't match what you installed** —
  check that `%AppData%\Vortex\plugins\fallout34-support\index.js`
  exists, then restart Vortex.

## Prerequisites and optional components

The Fallout 34 tab is a set of cards, each with a description
and a dropdown to open its contents: **Setup & paths** (the
only card open on startup), **Prerequisites**, **Optional
components**, **Conversion & deployment**, **Check setup**,
and **Tools & actions**.

The Prerequisites card describes what the prerequisites are and
why they matter, shows how many are installed (for example
"27 of 29 required installed"), and has one button:
**Resume Prerequisites collection**. **Required** mods are
needed for Fallout 34 to work; **Recommended** mods are
optional extras — Fallout 34 works without them and they
install only if you choose them. From Check setup, **Install
required/recommended mods** resumes the same collection:
Vortex installs the Required mods first, then asks about the
Recommended mods.

Optional components are part of the installer itself, not
Nexus mods. Tick the ones you want before the initial
conversion — they are baked into the base games when it runs.
They can also be added later: tick more and press **Apply**,
and the installer runs again to patch the base games. Your
mods are not reconverted, but expect conversion-like time.
Installed components are part of the Fallout 34 base
conversion, so they apply to every Fallout 34 profile — they
are not chosen separately for each profile. Installed
components are ticked automatically; Apply skips them, and
unticking cannot remove one (disable its plugin in the load
order, or reconvert without it).

## Limitations

- **No native Plugins tab** — Vortex only provides one for games built
  into it. The Load Order tab covers the same job.
- **The installer is not included** and is never downloaded for you.
- **TTW mods aren't handled yet** — this extension sets up Fallout 3
  and New Vegas sources only.
- Saves and game settings aren't separated per profile beyond what the
  dedicated copy provides.
- Before removing Fallout 34 from Vortex, switch to a Fallout 4
  profile first.

Mod conversion limits are covered in the installer readme.

## Credits

Fallout 34 and its installer/converter are the work of **Cobalt Mods**;
this extension only connects Vortex to their tool and includes none of
it. Fallout is a trademark of Bethesda Softworks. Vortex is by Nexus
Mods. Load-order sorting uses LOOT and its Fallout 4 masterlist.


## Game scoping

Fallout 34 Support only acts while Fallout 34 is Vortex's active
game. Its pages, actions, collection tools, health checks,
notifications, download routing, deployment and conversion work
are all gated on that, including after dialogs and timers. Other
managed games are left completely alone.
