# Fallout 34 Support — Vortex Extension

Adds **Fallout 34** (by Cobalt Mods) to Vortex as its own game, so you
can set it up, install Fallout 3, New Vegas, and Fallout 4 mods in one
profile, and play — all from inside Vortex, without touching your
regular Fallout 4 setup.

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
  Fallout 3 / New Vegas mods convert on Deploy, Play, or Convert
  now — or right after install if you turn on automatic conversion.
- **Play does the right thing**: it converts anything new, deploys,
  sorts your load order, then launches. If something can't convert, it
  tells you why instead of launching without your mods.

## What you need

- **Vortex** (tested with 2.10.1)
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
   deploying does not start conversion.
5. **Convert.** When setup and your mod list are finished, click **Convert now** on the Conversion tab and watch it for
   live progress. If anything required is missing, it stops and says
   what to fix. Don't deploy or purge while it runs.
6. **Play.**

## Everyday use

- **Fallout 4 mods:** install them in the Fallout 34 profile as usual.
- **Fallout 3 / New Vegas mods:** use the **Get mods** menu to open the
  right Nexus page; downloads route into Fallout 34 automatically.
  Install, then Deploy or Play — conversion happens first. Check the
  mod page's requirements first: if a mod needs another mod (a
  "master"), install that too, or conversion holds it back and
  explains why.
- **Removing a mod:** uninstall it in Vortex and deploy. Converted
  files are removed with it.
- **Removing Fallout 34 entirely:** Tools & actions > **Uninstall
  Fallout 34**. It deletes all Fallout 34 mods, downloads,
  profiles and records, sweeps Fallout 34 files out of the dedicated
  folder leaving a clean Fallout 4 copy there, sweeps Fallout 34
  files out of the Fallout 3 / New Vegas Data folders, and stops
  Vortex managing Fallout 34 — it returns to Unmanaged with every
  root location forgotten, like a fresh setup. The installer,
  this extension, your main
  Fallout 4, Fallout 3 and New Vegas installs, and shared saves/config
  are kept. It asks for confirmation and reports a verification
  result; it cannot be undone. One log file of the uninstall (plan, actions, failures and verification leftovers) is saved to your Downloads folder. If anything cannot be removed, the report lists it and root locations are kept so Uninstall can be run again to finish.
- **Load order:** use the Load Order tab — drag to reorder, or Sort to
  let LOOT handle it. The converted base game stays locked at the top.
- **Profiles:** each Fallout 34 profile keeps its own mod list and
  plugin list, separate from Fallout 4. A new profile starts with
  everything disabled; a "Prerequisites disabled" notification
  offers to enable the installed prerequisites and base mod in it —
  nothing needs downloading again, and no popup interrupts startup.
- **Status:** the Conversion tab shows what's converted, waiting, or
  blocked (and why). **Open log** / **Open log location** open the
  converter log and its folder.

## Features

- Fallout 34 as a separate Vortex game with its own profiles
- Guided setup with path suggestions and a setup checker
- Required-mod downloads matched to your game version
- Required Fallout 3 / New Vegas mods install from inside Fallout 34 —
  no switching games
- Conversion run from Vortex, with live log and progress
- Automatic conversion of Fallout 3 / New Vegas mods on Deploy/Play
- Missing-requirement protection: mods needing another mod are held
  back with an explanation instead of crashing the game
- Play converts, deploys, sorts, then launches — or explains why not
- Load Order tab with drag-to-reorder and LOOT sorting
- Origin column showing which game each mod came from
- Downloads for all three games route into Fallout 34 while it's active
- Per-profile plugin lists that never leak into Fallout 4 profiles
- Reset, clean-removal, and full-uninstall options (full uninstall
  deletes every Fallout 34 trace except the installer and this
  extension, leaving a clean Fallout 4 copy in the dedicated folder,
  and Vortex stops managing Fallout 34 with its root locations
  forgotten)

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
- **Conversion timing** — **Convert mods automatically on install /
  reinstall / enable** (Fallout 34 tab > Conversion & deployment)
  is off by default, so you can build your mod list first; mods
  stay Awaiting until you Deploy, Play, or Convert now. The
  first base conversion is the exception: deploying never starts
  it, so it cannot begin while you are still installing the
  collection or building your mod list — press Convert now (or
  Play) when you are ready. Play always converts first. Turn it on to convert immediately after
  installing, reinstalling, or enabling a mod.
- **Hover help** — every setting, toggle and button on the Fallout
  34 and Conversion tabs explains itself in plain language when
  you hover over it; toggles and dropdowns also show a short
  explanation underneath.
- **External Changes** — handled automatically. Conversion and
  game-written settings files are confirmed in the background
  (newer file wins); no dialog to answer.
- **Workshop Framework warning on Next Gen (1.10.984)** — wrong
  version. Use Install required mods to get the right one.
- **Version on the Fallout 34 tab doesn't match what you installed** —
  check that `%AppData%\Vortex\plugins\fallout34-support\index.js`
  exists, then restart Vortex.

## Optional and community mods

The Fallout 34 tab is for setup and management of the installer
itself: Setup & paths, Optional components, Conversion &
deployment, Downloads & deployment, and Tools & actions, plus a
Community Supported Mods resource list. Optional components are
part of the installer, not Nexus mods — they are placed by the
initial setup and re-applied from that section. Installed
components are part of the Fallout 34 base conversion, so they
apply to every Fallout 34 profile — they are not chosen
separately for each profile. Installed components are ticked
automatically; Apply skips them, and unticking cannot remove
one (disable its plugin in the load order, or reconvert
without it). Community mods
are sourced from Nexus and treated as regular mods. The
community section lists 55 mods: Classic NV Skill System (NVSS)
plus 54 Fallout 3 mods the community has mod-converted and
verified in game (source: the community conversion spreadsheet). Install the Fallout 3 entries
like any Fallout 3 mod — they convert on Deploy/Play/Convert now. Classic NV Skill
System (NVSS) is listed under Community Supported Mods. Use version **2.25 only** and install its
listed needs. The Fallout 34 patch for it is built by the
installer, not by mod conversion: tick **NVSS patch** in the Optional components
subsection, then **Apply optional
components**. That re-applies installer options without a full
reconvert. Deploy afterwards.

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
