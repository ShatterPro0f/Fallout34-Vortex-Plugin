# Changelog

All notable changes to Fallout 34 Support are recorded here. Every major
feature is pushed to GitHub with a changelog entry, for transparency.

This extension is AI-written code, directed and live-tested by ShatterPro0f.
It is a beta prototype: expect rough edges, and please report what breaks.

## v0.6.37 — 2026-12-16

Built from the first full AE start-to-finish run and live-tested
before release.

### Upcoming features

- Collection Creation Implementation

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

## v0.6.25 — 2026-12-16

Everything since v0.3.59 (the previous GitHub push). The headline work is a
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