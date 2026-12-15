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
> newly added Fallout 3 / New Vegas mods is still being tested. If
> something stops, the Conversion tab explains why.

## Why use it?

- Fallout 34 gets a **dedicated copy of Fallout 4** and its own Vortex
  profiles. Your main Fallout 4 game is never touched.
- Fallout 3, New Vegas, and Fallout 4 mods live in **one mod list**.
  Fallout 3 / New Vegas mods are converted for you automatically.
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
3. **Check setup** until it reports no problems.
4. **Install the prerequisites.** Each item has a Fix button opening
   the correct download for your game version; downloads land in the
   Fallout 34 profile automatically. Enable everything, deploy once,
   and the list should read all **Present**.
5. **Convert.** Click **Convert now** and watch the Conversion tab for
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
- **Load order:** use the Load Order tab — drag to reorder, or Sort to
  let LOOT handle it. The converted base game stays locked at the top.
- **Profiles:** each Fallout 34 profile keeps its own mod list and
  plugin list, separate from Fallout 4.
- **Status:** the Conversion tab shows what's converted, waiting, or
  blocked (and why). **Open log** / **Open log location** open the
  converter log and its folder.

## Features

- Fallout 34 as a separate Vortex game with its own profiles
- Guided setup with path suggestions and a setup checker
- Prerequisite list with Fix downloads matched to your game version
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
- Reset and clean-removal options that leave games and downloads alone

## Troubleshooting

- **"Waiting on required mods" / "waiting on deployment"** — something
  required is missing, disabled, the wrong version, or not deployed.
  The message names it; fix it from the Prerequisites list. "Waiting
  on deployment" fixes itself after one deploy.
- **A mod is held back** — it needs another mod installed and enabled
  first. The message names it. Install it, deploy again, and both
  convert together.
- **Conversion failed** — the Conversion tab names the mod and the
  log. Other mods still convert; the game won't launch until the
  failure is fixed or the mod is removed.
- **Play won't launch** — on purpose, when conversion is waiting or
  failed. The notification and Conversion tab say why.
- **External Changes dialog for `MCM\Settings\FallUI.ini`** — the game
  saved its own settings. Choose **Use newer file**, then Confirm.
- **Workshop Framework warning on Next Gen (1.10.984)** — wrong
  version. Use the Prerequisites Fix button to get the right one.
- **Version on the Fallout 34 tab doesn't match what you installed** —
  check that `%AppData%\Vortex\plugins\fallout34-support\index.js`
  exists, then restart Vortex.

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
