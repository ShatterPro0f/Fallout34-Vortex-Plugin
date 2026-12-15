// Fallout 34 Support — Vortex extension.
//
// Registers Fallout 34 (Cobalt Mods' Fallout 3 + New Vegas conversion
// for Fallout 4) as its own game in Vortex, using a dedicated Fallout 4
// copy. The main Fallout 4 install is never discovered or touched.
//
// Covers: guided setup and prerequisite checks, base conversion driven
// from Vortex, automatic conversion of Fallout 3 / New Vegas mods with
// missing-master protection, Play interception (convert, deploy, sort,
// launch), a Load Order tab with Origin column, per-profile
// plugins.txt/loadorder.txt sync through Vortex's native profile-file
// system, LOOT sorting, and download routing for all three games.
//
// User documentation: ../README.md
// Design notes: ../DESIGN.md

const path = require('path');
const nodeFs = require('fs');
const os = require('os');
const childProcess = require('child_process');
const https = require('https');
const React = require('react');
const { connect } = require('react-redux');
const { actions, fs, log, selectors, util } = require('vortex-api');

const GAME_ID = 'fallout34';
// Visible on the Fallout 34 tab + logged on activation so a stale
// overtop install is provable from a screenshot/log (v0.3.19).
const EXTENSION_VERSION = '0.3.38';
// Health-check snapshot cache (v0.3.22, live testing: wall of
// "Health check timed out" on Vortex load, native checks included).
// Root cause: 16 dependency checks each ran a full dependencyEntries()
// scan and 5 category checks each ran a full collectSetupIssues()
// (which itself scans dependencies + missing masters, the latter
// recursively hashing/reading every mod's staging). All synchronous
// on the renderer thread, so Vortex's 30s default health-check
// timeout (HealthCheckRegistry: entry.timeout || 30000) expired for
// our checks AND starved native Nexus/File Requirements checks.
// Fix: one shared snapshot per scan kind, keyed by a state
// fingerprint, reused for HEALTH_SNAPSHOT_TTL_MS, invalidated on
// install/deploy/profile/game events. Prerequisites tab remains
// authoritative; worst-case staleness is the TTL, documented here.
const HEALTH_SNAPSHOT_TTL_MS = 15000;
let healthSnapshotGeneration = 0;
const healthSnapshotCache = {
  dependency: null, setup: null, masters: null,
};
function invalidateHealthSnapshots() {
  healthSnapshotGeneration += 1;
  healthSnapshotCache.dependency = null;
  healthSnapshotCache.setup = null;
  healthSnapshotCache.masters = null;
  clearPerfScanCaches();
}

// Performance pass (v0.3.23, live testing: reinstalling / mod operations
// grind Vortex to a near standstill, sometimes freezing). Audit found
// the same synchronous scans repeated per event: did-install-mod ran
// backfillModOrigins (recursive plugin-evidence walk per unstamped
// mod) + assignSourceModTypes + refreshMissingMasterHealthChecks
// (describeMods: evidence walk for EVERY mod + recursive hash walk
// for FO3/FNV mods, enrich, Data header reads); profile/gamemode
// events repeated that plus dependencyEntries; page render and
// health checks re-ran missing-master scans; scanDataPlugins
// re-described every mod and read every Data plugin header
// sequentially; pipeline described twice (start + post-validation).
// Fixes below: shared caches keyed by state fingerprint / file
// mtime+size, event-burst coalescing for prerequisite refresh,
// header/evidence/hash caches, parallel Data header reads.
// Correctness gates (will-deploy pipeline, Play pending check) pass
// { fresh: true } so conversion decisions never use a stale scan.
const perfStats = {
  describeModsScans: 0, describeModsCacheHits: 0,
  hashDirWalks: 0, hashCacheHits: 0,
  evidenceWalks: 0, evidenceCacheHits: 0,
  headerReads: 0, headerCacheHits: 0,
  dataHeaderScans: 0, dataHeaderCacheHits: 0,
  ownerMapScans: 0, ownerMapCacheHits: 0,
  dependencyScans: 0, mastersScans: 0, setupScans: 0,
  prerequisiteRefreshes: 0, prerequisiteRefreshCoalesced: 0,
};
function resetPerfStats() {
  Object.keys(perfStats).forEach((k) => { perfStats[k] = 0; });
}
function getPerfStats() { return { ...perfStats }; }
// Debounce/coalesce: a burst of calls collapses to one run with the
// latest arguments. Timers injectable for the harness.
function makeCoalescedScheduler(fn, delayMs, timers) {
  const tm = timers || {};
  const setT = tm.setTimeout || setTimeout;
  const clearT = tm.clearTimeout || clearTimeout;
  let timer = null;
  let pendingArgs = null;
  let scheduled = 0;
  let runs = 0;
  const fire = () => {
    timer = null;
    const args = pendingArgs || [];
    pendingArgs = null;
    runs += 1;
    return fn(...args);
  };
  return {
    schedule: (...args) => {
      scheduled += 1;
      pendingArgs = args;
      if (timer !== null) clearT(timer);
      timer = setT(fire, delayMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
      return scheduled;
    },
    flush: () => {
      if (timer === null) return null;
      clearT(timer);
      return fire();
    },
    cancel: () => {
      if (timer !== null) clearT(timer);
      timer = null;
      pendingArgs = null;
    },
    pending: () => timer !== null,
    stats: () => ({ scheduled, runs }),
  };
}
// Scan caches. All cleared by invalidateHealthSnapshots (install /
// deploy / profile / game events) so a burst shares one scan and the
// next real change rescans. Header cache is keyed by path+mtime+size
// and survives invalidation (content-addressed by stat).
const describeModsCache = new Map();
const pluginEvidenceCache = new Map();
const dirHashCache = new Map();
const pluginHeaderCache = new Map();
let dataHeadersCache = null;
let ownerMapCache = null;
function clearPerfScanCaches() {
  describeModsCache.clear();
  pluginEvidenceCache.clear();
  dirHashCache.clear();
  dataHeadersCache = null;
  ownerMapCache = null;
  if (typeof pluginHeadersDirCache !== 'undefined') {
    pluginHeadersDirCache.clear();
  }
}

function healthSnapshotHit(kind, key, nowMs) {
  const entry = healthSnapshotCache[kind];
  if (!entry || entry.key !== key) return null;
  const now = nowMs === undefined ? Date.now() : nowMs;
  if (now - entry.at > HEALTH_SNAPSHOT_TTL_MS) return null;
  return entry;
}
// Fingerprint of everything a health snapshot depends on from Vortex
// state (filesystem-only changes are covered by event invalidation +
// TTL). Cheap: string building over mod metadata, no disk access.
function healthStateFingerprint(api, extra) {
  try {
    const state = api.getState() || {};
    const settings = getSettings(api);
    const mods = (((state.persistent || {}).mods || {})[GAME_ID]) || {};
    const profile = activeFallout34Profile(api);
    const modState = (profile && profile.modState) || {};
    const persistent = getPersistent(api) || {};
    const records = persistent.conversionRecords || {};
    const parts = [
      healthSnapshotGeneration, extra || '',
      settings.dedicatedFo4Path || '', settings.fo3Path || '',
      settings.fnvPath || '', settings.installerPath || '',
      profile ? profile.id : '',
      persistent.lastConvertedInstallerVersion || '',
    ];
    Object.keys(mods).sort().forEach((id) => {
      const mod = mods[id] || {};
      const attrs = mod.attributes || {};
      parts.push([id, mod.type || '', mod.installationPath || '',
        modState[id] && modState[id].enabled ? 1 : 0,
        attrs.modId || '', attrs.version || attrs.modVersion || '',
        attrs.f34Origin || '', attrs.domainName || ''].join(':'));
    });
    Object.keys(records).sort().forEach((id) => {
      const rec = records[id] || {};
      parts.push([id, rec.installerVersion || '', rec.sourceHash || '',
        rec.exitCode === undefined ? '' : rec.exitCode,
        rec.stale ? 1 : 0].join(':'));
    });
    return parts.join('|');
  } catch (err) {
    // Never let fingerprinting break a check: unique key = no reuse.
    return `uncached:${Date.now()}:${Math.random()}`;
  }
}
const STEAMAPP_ID = '377160'; // Fallout 4
// Vortex game ids (NOT Nexus domains): New Vegas is 'falloutnv' in Vortex
// state/downloads; 'newvegas' is only the Nexus domain. v0.2.0 used
// 'newvegas', which broke both path auto-suggestion and NV import
// candidates in early live testing. Alias kept defensively.
const SOURCE_GAME_IDS = ['fallout3', 'falloutnv', 'fallout4', 'newvegas'];
// Nexus pages for the three games Fallout 34 spans. There is no
// nexusmods.com/fallout34; the default "Get more mods" button points at
// Fallout 4 (details.nexusPageId), flanked by FO3/NV toolbar actions
// and mod-source entries (design decision.
// Labels are exactly the game names (design decision: no "source" /
// "Nexus Mods" wording anywhere).
const NEXUS_PAGES = {
  fallout3: { label: 'Fallout 3', url: 'https://www.nexusmods.com/fallout3' },
  newvegas: { label: 'Fallout New Vegas', url: 'https://www.nexusmods.com/newvegas' },
  fallout4: { label: 'Fallout 4', url: 'https://www.nexusmods.com/fallout4' },
};
// Optional installer components (--options ids, installer.ini [Optional.*]
// + Plugin.<id> community add-ons; INSTALLER-NOTES Q1).
const OPTIONAL_COMPONENTS = [
  { id: 'SSRFix', label: 'SSR Fix - nicer reflections' },
  { id: 'F34Online', label: 'Fallout 34 Online Multiplayer' },
  { id: 'ReactorEnbInis', label: 'Reactor ENB tweaks' },
  { id: 'FallUIGreen', label: 'FallUI: green Pip-Boy item colours' },
  { id: 'RecommendedInis', label: 'Recommended view distances' },
  { id: 'RecommendedInisGrids', label: 'Advanced: uGridsToLoad 7' },
  { id: 'Precombines', label: 'Generate precombines & previs' },
  { id: 'Plugin.casino_games', label: 'Gambling and Caravan' },
  { id: 'Plugin.karma_patch', label: 'Karma patch' },
  { id: 'Plugin.legendaries', label: 'Legendaries' },
  { id: 'Plugin.nvss_patch', label: 'NVSS patch' },
  { id: 'Plugin.power_armor', label: 'Power armor' },
  { id: 'Plugin.settlements', label: 'Settlements' },
  { id: 'Plugin.workbenches', label: 'Workbenches' },
];
// Required FO4 mods as Vortex-native dependency rules (design decision:
// Vortex should recognise these as mod dependencies, not our plugin
// listing "installer dependencies").
// Nexus ids verified against Cobalt's own required-mods
// table (github.com/cobaltmods/Fallout34_Installer README) and Nexus
// search: F4SE 42147, Address Library 47327, Backpacks 29447,
// Buffout/Addictol 47359 (OG) / 64880 (NG) / 84214 (AE), XDI 27216,
// FallUI - Inventory 48758, High FPS Physics Fix 44798, LevelUpMenuEx
// 28822 (v0.3.2 shipped 81085 — wrong), MCM 21497, SSR Fixes by Cobalt
// 110081, Workshop Framework 35004. ReShade is NOT required: Discord users report
// running the installer successfully without it (design decision;
// it is not listed as a prerequisite.
// `installerBlocking` = installer.ini [Dependencies] file check; the
// rest are required for the converted game, not for conversion.
// Required-version data (v0.3.4, design decision: Health Check fix must bring the user
// to the exact file version necessary). Cobalt pins almost nothing by
// version: installer.ini [Dependencies] checks files, with MCM
// "1.40 or newer (the Next-Gen build)" the only version floor; the
// Cobalt README table says "Required" with no versions. Runtime-
// matched builds are the real pin for F4SE (silverlock.org, verified
//: 0.6.23/1.10.163, 0.7.2/1.10.984, 0.7.9/1.11.240),
// Address Library (bin named for the runtime), Buffout/Addictol
// (separate page per runtime) and MCM (1.39 OG / 1.40 BETA 2 NG /
// 1.11.240 file AE — Nexus files tab, verified. Everything
// else: latest, runtime-matching file where a page offers several.
// Nexus file_ids below were verified live from the
// files-tab URLs (v0.3.20 pin batch); a guessed file_id is still worse
// than the files tab + exact file named, so unpinned variants (Buffout
// OG/Addictol AE, four source mods) keep the files-tab link.
const REQUIRED_FO4_MODS = [
  {
    key: 'f4se', name: 'Fallout 4 Script Extender (F4SE)', modIds: [42147],
    installerBlocking: true,
    // OG/NG/AE file_ids verified live
    // (1.10.163 / 1.10.984 / 1.11.240).
    fileIdByRuntime: { og: 253313, ng: 316287, ae: 407709 },
    versionByRuntime: {
      og: 'build 0.6.23 (for runtime 1.10.163)',
      ng: 'build 0.7.2 (for runtime 1.10.984)',
      ae: 'build 0.7.9 (for runtime 1.11.240; other 1.11.x: build matching your runtime)',
    },
    fileHintByRuntime: {
      og: 'F4SE build 0.6.23 archive, including its Data\\Scripts folder',
      ng: 'F4SE build 0.7.2 archive, including its Data\\Scripts folder',
      ae: 'F4SE build 0.7.9 archive (for 1.11.240), including its Data\\Scripts folder',
    },
  },
  {
    key: 'address-library', name: 'Address Library for F4SE Plugins',
    modIds: [47327], installerBlocking: true,
    // All-in-One file for every runtime (design ruling.
    fileId: 408268,
    versionNote: 'All-in-One file (covers every game version)',
    fileHint: 'the All-in-One file, no matter your game version',
  },
  { key: 'backpacks', name: 'Backpacks of the Commonwealth', modIds: [29447], installerBlocking: false, fileId: 415750, versionNote: 'latest main file (one version for all game versions; file_id verified' },
  {
    key: 'buffout-addictol', name: 'Buffout 4 / Addictol', modIds: [47359, 64880, 84214],
    nameByRuntime: { og: 'Buffout 4', ng: 'Buffout 4 NG', ae: 'Addictol' },
    installerBlocking: true,
    urlByRuntime: { og: 47359, ng: 64880, ae: 84214 },
    // NG file_id verified; OG/AE pages differ.
    fileIdByRuntime: { ng: 418142 },
    versionByRuntime: {
      og: 'latest Buffout 4 (OG page, runtime 1.10.163)',
      ng: 'latest Buffout 4 NG (NG page, runtime 1.10.984)',
      ae: 'latest Addictol (AE page, runtime 1.11.x)',
    },
  },
  { key: 'xdi', name: 'Extended Dialogue Interface', modIds: [27216], installerBlocking: true,
    fileIdByRuntime: { og: 172181, ng: 321359, ae: 409623 },
    versionByRuntime: {
      og: '1.3.6 (for runtime 1.10.163)',
      ng: '1.4.0 beta (for runtime 1.10.984)',
      ae: '"Extended Dialogue Interface 1.11.240" file (for runtime 1.11.240; other 1.11.x: file named for your runtime)',
    } },
  { key: 'fallui-inventory', name: 'FallUI - Inventory', modIds: [48758], installerBlocking: false, fileId: 254844, note: 'do not use M8rDisablePipboyEffects', versionNote: 'latest main file (one file for all game versions; file_id verified' },
  { key: 'high-fps-physics-fix', name: 'High FPS Physics Fix', modIds: [44798], installerBlocking: true, fileId: 410628, versionNote: 'latest main file (one file for all game versions; file_id verified — not the archived NG/OldGen files)' },
  { key: 'levelupmenuex', name: 'LevelUpMenuEx', modIds: [28822], installerBlocking: true,
    fileIdByRuntime: { og: 172070, ng: 318312, ae: 410282 },
    versionByRuntime: {
      og: 'LevelUpMenuEx file for runtime 1.10.163 (OG file, near the bottom of the files list)',
      ng: 'LevelUpMenuEx file for runtime 1.10.984 (NG file, near the bottom of the files list)',
      ae: '"LevelUpMenuEx" 1.11.240 file (for runtime 1.11.240)',
    } },
  {
    key: 'mcm', name: 'Mod Configuration Menu', modIds: [21497],
    installerBlocking: true, note: '1.40 or newer',
    fileIdByRuntime: { og: 172180, ng: 316359, ae: 409624 },
    versionByRuntime: {
      og: '1.39 (for runtime 1.10.163)',
      ng: '1.40 BETA 2 or newer (for runtime 1.10.984; installer floor: 1.40+)',
      ae: '"Mod Configuration Menu 1.11.240" file (for runtime 1.11.240; installer floor: 1.40+)',
    },
  },
  { key: 'ssr-fixes', name: 'Screen Space Reflections (SSR) Fixes', modIds: [110081], installerBlocking: false,
    fileId: 416639,
    versionNote: 'latest main file (one file for all game versions; file_id verified' },
  { key: 'workshop-framework', name: 'Workshop Framework', modIds: [35004], installerBlocking: false,
    // Variant-pinned (v0.3.29, live testing: the prior
    // 'one file for all versions' ruling is superseded. WSFW
    // 2.5.0a updated wsfw_identifier.dll to Fallout 4 1.11.240
    // (AE); on an NG 1.10.984 copy, 2.6.1 produced the F4SE
    // warning 'wsfw_identifier.dll: disabled, incompatible with
    // current version of the game'. 2.4.10 is the last NG-correct
    // build (version check set to 1.10.984, identifier DLL removed
    // from the main build). community-supplied NG pin file_id 377142
    //, presumed 2.4.10 main). OG Old-Gen Replacers
    // optional file_id 413987 (design decision carries a DLL for
    // 1.10.163 only — never install it on NG/AE.
    fileIdByRuntime: { og: 413986, ng: 377142, ae: 413986 },
    oldGenReplacersFileId: 413987,
    versionByRuntime: {
      og: 'latest main file (2.6.1 at last check) PLUS the "Old-Gen Replacers" optional file',
      ng: '2.4.10 main file ONLY (last NG-correct build for runtime 1.10.984) — do NOT install the latest main file (2.5.0a+ DLL is built for 1.11.240) and do NOT install Old-Gen Replacers (DLL built for 1.10.163)',
      ae: 'latest main file (2.6.1 at last check; do not install Old-Gen Replacers)',
    },
    fileHintByRuntime: {
      og: 'the latest main file, then the "Old-Gen Replacers" optional file overwriting it',
      ng: 'the 2.4.10 main file only — not the latest main file, not Old-Gen Replacers',
      ae: 'the latest main file only — not Old-Gen Replacers',
    } },
];
// Required FO3/FNV source mods (Cobalt README): consumed from the
// source games' Data folders by the converter. design ruling:
// they must install from within the Fallout 34 game in Vortex — never
// send the user to switch to the source game. So each installs as a
// normal Fallout 34 profile mod, gets mod type f34-fo3-source /
// f34-fnv-source, and Vortex deployment itself hardlinks it into the
// source game's Data (manifest-tracked: disable/remove/purge removes
// exactly the links Vortex created; pre-existing unmanaged files hit
// Vortex's external-change/conflict handling, never silent overwrite
// by this extension). They are never converted as user mods and never
// deploy to the dedicated FO4 Data. Plugin globs from the installer's
// known_mods.json "recommended" list (verified in the tested copy) —
// presence = a matching plugin in the source game's Data folder.
// No version is pinned by Cobalt: latest.
const REQUIRED_SOURCE_MODS = [
  { key: 'src-ilo', game: 'newvegas', modType: 'f34-fnv-source', label: 'Fallout New Vegas', name: 'Interior Lighting Overhaul', modId: 35794, fileId: 1000029961, plugins: ['Interior Lighting Overhaul - *.esm', 'Interior Lighting Overhaul - *.esp', 'ILO - *.esp'] },
  { key: 'src-mim', game: 'newvegas', modType: 'f34-fnv-source', label: 'Fallout New Vegas', name: 'Mesh Improvement Mod', modId: 74295, fileId: 1000183826, plugins: ['NVMIM*.esp'] },
  { key: 'src-atmos', game: 'fallout3', modType: 'f34-fo3-source', label: 'Fallout 3', name: 'ATMOS Interior Lighting Overhaul', modId: 25911, fileId: 1000025897, plugins: ['Interior Lighting.esp'] },
  { key: 'src-dc-interiors', game: 'fallout3', modType: 'f34-fo3-source', label: 'Fallout 3', name: 'DC Interiors', modId: 5573, fileId: 1000016117, plugins: ['DCInteriors*.esm', 'DCInteriors*.esp'] },
  { key: 'src-street-lights', game: 'fallout3', modType: 'f34-fo3-source', label: 'Fallout 3', name: 'Street Lights', modId: 8069, fileId: 72840, plugins: ['StreetLights*.esm', 'StreetLights*.esp'] },
];
const SOURCE_MOD_TYPES = ['f34-fo3-source', 'f34-fnv-source'];
// Identify a required source mod from a Fallout 34 profile mod entry.
// Primary: Nexus modId match with a compatible (or routing-overwritten
// / absent) domain. Fallback: staging plugin filename matching the
// known glob with compatible domain (manual installs without Nexus
// metadata). An explicit Fallout 4 domain never matches.
function requiredSourceModForMod(mod, pluginNames) {
  if (!mod || mod.id === BASE_MOD_ID) return null;
  const attrs = mod.attributes || {};
  const domain = String(attrs.domainName || attrs.gameId
    || attrs.nexusGameId || '').toLowerCase();
  const domainGame = domain === 'fallout3' ? 'fallout3'
    : (domain === 'newvegas' || domain === 'falloutnv') ? 'newvegas'
      : domain === 'fallout4' ? 'fallout4' : '';
  const compatible = (m) => !domainGame || domainGame === m.game;
  const modId = Number(attrs.modId);
  const byId = REQUIRED_SOURCE_MODS.find((m) => m.modId === modId
    && compatible(m));
  if (byId) return byId;
  if (pluginNames && pluginNames.length) {
    return REQUIRED_SOURCE_MODS.find((m) => compatible(m)
      && pluginNames.some((name) => (m.plugins || [])
        .some((glob) => globMatches(glob, name)))) || null;
  }
  return null;
}
function isRequiredSourceDescriptor(desc) {
  if (!desc) return false;
  if (desc.requiredSource) return true;
  if (desc.mod && SOURCE_MOD_TYPES.includes(desc.mod.type)) return true;
  return !!requiredSourceModForMod(desc.mod, desc.pluginNames);
}
// Filename is one of the required source mods' original plugins
// (ATMOS/DC Interiors/Street Lights/ILO/Mesh Improvement). Those
// originals belong in FO3/FNV Data only; if one is ever found in
// dedicated FO4 Data it is a stray that must never enter the FO4
// load order, plugins.txt, LOOT input, or blocked validation
// (v0.3.26, first conversion: 8 source originals falsely
// blocked for missing Fallout3.esm/FalloutNV.esm masters).
function isRequiredSourcePluginName(name) {
  return REQUIRED_SOURCE_MODS.some((m) => (m.plugins || [])
    .some((glob) => globMatches(glob, String(name || ''))));
}

// ReShade: not a prerequisite (design decision — Discord reports
// installer succeeds without it). No entry, no count, no warning.
// v0.3.2 rule set, kept only so migration can remove those rules.
const LEGACY_REQUIRED_V2 = [
  { name: 'Fallout 4 Script Extender (F4SE)', modId: 42147 },
  { name: 'Address Library for F4SE Plugins', modId: 47327 },
  { name: 'Buffout 4', modId: 47359 },
  { name: 'Extended Dialogue Interface', modId: 27216 },
  { name: 'High FPS Physics Fix', modId: 44798 },
  { name: 'LevelUpMenuEx', modId: 81085 },
  { name: 'Mod Configuration Menu', modId: 21497 },
  { name: 'Workshop Framework', modId: 35004 },
];

function nexusModUrl(gameDomain, modId) {
  return `https://www.nexusmods.com/${gameDomain}/mods/${modId}`;
}
// ---------------------------------------------------------------------------
// Central game-version detection (v0.3.5, design decision: "Add in game version
// detection and select the correct files given in the links for the
// correct version"). One classifier drives EVERY surface — Health
// Check entries, required-mods dialog, summary notification, install
// browse instructions, dependency rules and the precondition gate —
// so only the file variant matching the detected Fallout4.exe
// runtime is ever presented. Runtimes: 1.10.163 OG / 1.10.984 NG
// (1.10.980 counts as NG) / 1.11.x AE. confirmed:
// dedicated copy is 1.10.984 NG (superseding the earlier AE record).
// Anything else, or an unreadable exe, is 'unknown': entries then say
// the version is undetected and list the variants instead of picking
// one. Variant data verified: F4SE builds (silverlock),
// Buffout/Addictol pages (Cobalt README), MCM/XDI/LevelUpMenuEx files
// named per runtime (Nexus files tabs), SSR Fixes OG/NG/AE files,
// Workshop Framework Old-Gen Replacers (OG only); High FPS Physics
// Fix, Backpacks and FallUI are single-file for all runtimes.
// ---------------------------------------------------------------------------
function normalizeFo4Version(v) {
  if (!v) return null;
  const m = String(v).trim().match(/(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?/);
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null;
}
function classifyRuntime(fo4Version) {
  const version = normalizeFo4Version(fo4Version);
  if (!version) {
    return { version: null, key: 'unknown', label: 'undetected', supported: false };
  }
  if (version === '1.10.163') {
    return { version, key: 'og', label: `${version} (OG)`, supported: true };
  }
  if (version === '1.10.984' || version === '1.10.980') {
    return { version, key: 'ng', label: `${version} (NG)`, supported: true };
  }
  if (version.startsWith('1.11.')) {
    return { version, key: 'ae', label: `${version} (AE)`, supported: true };
  }
  return {
    version, key: 'unknown',
    label: `${version} (unsupported runtime)`, supported: false,
  };
}
function runtimeKey(fo4Version) {
  return classifyRuntime(fo4Version).key;
}
// Buffout/Addictol page depends on runtime. Unknown: the AE page is
// only a starting point — the entry text lists all three variants
// and says the version is undetected, so nothing is silently picked.
function requiredModUrl(mod, fo4Version) {
  let modId = mod.modIds[0];
  if (mod.urlByRuntime) {
    const key = runtimeKey(fo4Version);
    modId = mod.urlByRuntime[key] || mod.urlByRuntime.ae;
  }
  return nexusModUrl('fallout4', modId);
}
function requiredModTag(mod) {
  return `fallout34-required-${mod.key}`;
}
// Display name for the detected runtime (Buffout 4 vs Buffout 4 NG
// vs Addictol); unknown keeps the combined name.
function requiredModName(mod, fo4Version) {
  const key = runtimeKey(fo4Version);
  return (mod.nameByRuntime && mod.nameByRuntime[key]) || mod.name;
}
function variantList(mod) {
  if (mod.key === 'address-library') {
    return 'All-in-One file (covers OG/NG/AE)';
  }
  if (!mod.versionByRuntime) return mod.versionNote || 'latest';
  return `OG: ${mod.versionByRuntime.og}; NG: ${mod.versionByRuntime.ng}; `
    + `AE: ${mod.versionByRuntime.ae}`;
}
// Exact required version/file for the detected runtime (pure).
// Unknown runtime: say so and list variants — never guess one.
function requiredModVersion(mod, fo4Version) {
  const runtime = classifyRuntime(fo4Version);
  if (runtime.key === 'unknown') {
    return `game version undetected — pick the file for your runtime: ${variantList(mod)}`;
  }
  if (mod.key === 'address-library') {
    const bin = addressLibraryBinForVersion(runtime.version);
    return `All-in-One file (contains ${bin} for runtime ${runtime.version})`;
  }
  if (mod.versionByRuntime) return mod.versionByRuntime[runtime.key];
  return mod.versionNote || 'latest';
}
function requiredModFileHint(mod, fo4Version) {
  const runtime = classifyRuntime(fo4Version);
  if (mod.key === 'address-library') {
    return runtime.key === 'unknown'
      ? 'the All-in-One file, no matter your game version'
      : 'the All-in-One file, no matter your game version';
  }
  if (mod.fileHintByRuntime) {
    return mod.fileHintByRuntime[runtime.key]
      || 'the build matching your Fallout4.exe runtime';
  }
  return mod.fileHint || '';
}
// Fix link: Nexus files tab for the correct variant's page (exact
// file named in the entry), or a pinned file_id URL if one is ever
// verified and recorded on the mod. No file_id is guessed, ever.
function requiredModFileUrl(mod, fo4Version) {
  const base = requiredModUrl(mod, fo4Version);
  const fileId = (mod.fileIdByRuntime
    && mod.fileIdByRuntime[runtimeKey(fo4Version)]) || mod.fileId;
  return fileId ? `${base}?tab=files&file_id=${fileId}` : `${base}?tab=files`;
}
function sourceModFileUrl(mod) {
  return mod.fileId
    ? `${nexusModUrl(mod.game, mod.modId)}?tab=files&file_id=${mod.fileId}`
    : `${nexusModUrl(mod.game, mod.modId)}?tab=files`;
}
// Wrong-variant evidence (pure): a dependency is installed, but the
// variant for a DIFFERENT runtime than the detected one. Returns a
// human-readable detail or ''. Only readable evidence is used:
// Address Library bin filenames, F4SE runtime DLL filename, the
// Buffout/Addictol Nexus page an installed mod came from, and known
// per-runtime version strings on installed MCM/XDI/LevelUpMenuEx
// mods. Anything else is not guessed at (documented in DESIGN §16).
function wrongVariantDetail(mod, runtime, evidence) {
  const ev = evidence || {};
  if (!runtime || runtime.key === 'unknown') return '';
  if (mod.key === 'address-library') {
    const bins = ev.addressLibraryBins || [];
    const wanted = addressLibraryBinForVersion(runtime.version);
    if (bins.length && wanted && !bins.includes(wanted)) {
      return `Address Library bin for another runtime is installed `
        + `(${bins.join(', ')}); detected game version ${runtime.version} `
        + `needs ${wanted}.`;
    }
    return '';
  }
  if (mod.key === 'f4se') {
    const dlls = (ev.rootEntries || [])
      .map((f) => String(f).match(/^f4se_(\d+)_(\d+)_(\d+)\.dll$/i))
      .filter(Boolean)
      .map((m) => `${m[1]}.${m[2]}.${m[3]}`);
    if (dlls.length && !dlls.includes(runtime.version)) {
      return `F4SE for runtime ${dlls.join(', ')} is installed; detected `
        + `game version is ${runtime.version}.`;
    }
    return '';
  }
  if (mod.key === 'buffout-addictol') {
    const installed = (ev.installedModIds || [])
      .filter((id) => mod.modIds.includes(Number(id)));
    const correct = mod.urlByRuntime[runtime.key];
    if (installed.length && !installed.map(Number).includes(correct)) {
      return `The ${runtime.key === 'og' ? 'NG/AE' : 'wrong-runtime'} `
        + `Buffout/Addictol variant is installed; detected game version `
        + `${runtime.version} needs ${requiredModName(mod, runtime.version)} `
        + `(Nexus ${correct}).`;
    }
    return '';
  }
  if (mod.key === 'workshop-framework') {
    // v0.3.29 (live testing: NG + WSFW >= 2.5 means the
    // AE-built wsfw_identifier.dll (2.5.0a retargeted it to
    // 1.11.240) and the F4SE incompatible-DLL warning. The DLL's
    // mere presence on NG is also wrong: 2.4.10 removed it from
    // the main build, and the only other source (Old-Gen
    // Replacers) is built for 1.10.163. OG/AE expect a DLL, so
    // presence there is never flagged.
    if (runtime.key !== 'ng') return '';
    const ver = String(
      (ev.installedVersions || {})[mod.key] || '').trim();
    const m = ver.match(/^(\d+)\.(\d+)(?:\.(\d+))?/);
    const tooNew = !!m && (Number(m[1]) > 2
      || (Number(m[1]) === 2 && Number(m[2]) >= 5));
    const dllEntries = (ev.f4sePluginEntries || [])
      .map((f) => String(f).toLowerCase());
    const dllPresent = !!ev.wsfwIdentifierDll
      || dllEntries.includes('wsfw_identifier.dll');
    if (!tooNew && !dllPresent) return '';
    const seen = tooNew
      ? `Workshop Framework ${ver} is installed`
      : 'wsfw_identifier.dll is present';
    return `${seen}, which is wrong for detected game version `
      + `${runtime.version} (NG): Workshop Framework 2.5.0a+ `
      + 'builds wsfw_identifier.dll for 1.11.240 (AE), so F4SE '
      + 'disables it as incompatible. Uninstall it and install '
      + 'the 2.4.10 main file instead (Fix opens that exact '
      + 'file). Do not install the latest main file or the '
      + 'Old-Gen Replacers file (built for 1.10.163) on NG.';
  }
  const installedVersion = String(
    (ev.installedVersions || {})[mod.key] || '').trim();
  if (!installedVersion) return '';
  const known = {
    mcm: { og: /^1\.39\b/, ng: /^1\.40\b/, ae: /^1\.11\.\d+/ },
    xdi: { og: /^1\.3\.6\b/, ng: /^1\.4\.0\b/, ae: /^1\.11\.\d+/ },
    levelupmenuex: {
      og: /^1\.10\.163\b/, ng: /^1\.10\.984\b/, ae: /^1\.11\.\d+/,
    },
  }[mod.key];
  if (!known) return '';
  const matchesOther = Object.keys(known)
    .some((k) => k !== runtime.key && known[k].test(installedVersion));
  if (matchesOther && !known[runtime.key].test(installedVersion)) {
    return `Version ${installedVersion} is installed, which is the file `
      + `for a different runtime; detected game version is ${runtime.version}.`;
  }
  return '';
}
const BASE_MOD_ID = 'Fallout 34';
const SUPPORTED_FO4_VERSIONS = ['1.10.163', '1.10.984']; // + any 1.11.x
const F34_PAGE_ID = 'fallout34-page';
const F34_PROGRESS_PAGE_ID = 'fallout34-progress';
const NG_VERSION = '1.10.984'; // one of several supported runtimes (see checkFo4Version)
const ADDRESS_LIBRARY_NG = 'Data\\F4SE\\Plugins\\version-1-10-984-0.bin';

// Required files in the dedicated FO4 folder, mirroring [Dependencies] in
// installer.ini (v0.9.213). "files" = any of them satisfies the check.
const FO4_DEPENDENCIES = [
  { files: ['f4se_loader.exe'], key: 'f4se', name: 'F4SE - Fallout 4 Script Extender', aliases: ['F4SE - Fallout 4 Script Extender', 'Fallout 4 Script Extender'] },
  { files: ['Data\\Scripts\\F4SE.pex'], key: 'f4se', name: 'F4SE scripts', aliases: ['F4SE scripts', "F4SE's scripts"] },
  { files: [ADDRESS_LIBRARY_NG], key: 'address-library', name: 'Address Library for F4SE Plugins', aliases: ['Address Library for F4SE Plugins', 'Address Library'] },
  { files: ['Data\\F4SE\\Plugins\\Buffout4.dll', 'Data\\F4SE\\Plugins\\Addictol.dll'], key: 'buffout-addictol', name: 'Buffout/Addictol', aliases: ['Buffout/Addictol', 'Buffout 4', 'Addictol'] },
  { files: ['Data\\F4SE\\Plugins\\XDI.dll'], key: 'xdi', name: 'Extended Dialogue Interface', aliases: ['Extended Dialogue Interface', 'XDI'] },
  { files: ['Data\\F4SE\\Plugins\\HighFPSPhysicsFix.dll'], key: 'high-fps-physics-fix', name: 'High FPS Physics Fix', aliases: ['High FPS Physics Fix', 'HighFPSPhysicsFix'] },
  { files: ['Data\\F4SE\\Plugins\\PRKF.dll'], key: 'levelupmenuex', name: 'LevelUpMenuEx', aliases: ['LevelUpMenuEx', 'PRKF'] },
  { files: ['Data\\F4SE\\Plugins\\mcm.dll'], key: 'mcm', name: 'Mod Configuration Menu (MCM)', aliases: ['Mod Configuration Menu (MCM)', 'Mod Configuration Menu', 'MCM'] },
];

// Known-bad setups, mirroring known_mods.json (v0.9.213).
const KNOWN_BAD = [
  { game: 'fo4', file: 'Data\\F4SE\\Plugins\\FasterArchives.dll', name: 'Faster Archives is installed (repacks archives the converter cannot read)' },
  { game: 'fnv', file: 'Data\\TaleOfTwoWastelands.esm', name: 'Tale of Two Wastelands is installed in New Vegas (FO3 would convert twice)' },
];


// ---------------------------------------------------------------------------
// Conversion precondition gate (v0.3.1, fresh-profile live testing
//. Managing Fallout 34 triggers a deployment, which used to
// run base conversion immediately — before any required dependency was
// installed — so the installer exited 1 on missing F4SE scripts and the user
// got stacked dialogs. Conversion (base and per-mod) now checks first:
// all four folders set and containing their key files, and every required
// dependency file present IN the dedicated FO4 copy (installer.ini
// [Dependencies]; Address Library bin derived from the exe version,
// INSTALLER-NOTES Q7). Unmet preconditions are a waiting state, not a
// failure: automatic conversion skips, deployment proceeds (so the
// dependency mods themselves can deploy), and the dependency-rule
// prompts / Health Check are how the user fixes it.
// ---------------------------------------------------------------------------
const CONVERSION_FOLDER_CHECKS = [
  {
    key: 'dedicatedFo4Path', label: 'Dedicated Fallout 4 folder',
    files: ['Fallout4.exe', 'Data\\Fallout4.esm'],
  },
  {
    key: 'fo3Path', label: 'Fallout 3 folder',
    files: ['Fallout3.exe', 'Data\\Fallout3.esm'],
  },
  {
    key: 'fnvPath', label: 'Fallout: New Vegas folder',
    files: ['FalloutNV.exe', 'Data\\FalloutNV.esm'],
  },
  {
    key: 'installerPath', label: 'Fallout 34 installer folder',
    files: ['Fallout34Setup.exe', 'payload\\app\\f34conv.exe'],
  },
];

// Dependency file candidates for a given exe version. Address Library is
// the only version-derived one; when the version is unreadable any
// version-*.bin in the plugins folder satisfies it (bins list injected).
function fo4DependencyChecks(fo4Version, addressLibraryBins) {
  return FO4_DEPENDENCIES.map((dep) => {
    if (!dep.name.startsWith('Address Library')) return dep;
    const bin = addressLibraryBinForVersion(fo4Version);
    if (bin) {
      return { ...dep, files: [`Data\\F4SE\\Plugins\\${bin}`] };
    }
    const bins = addressLibraryBins || [];
    return {
      ...dep,
      files: bins.length
        ? bins.map((b) => `Data\\F4SE\\Plugins\\${b}`)
        : dep.files,
    };
  });
}

// Pure gate evaluation. `exists(absolutePath)` is injected (sync fs in
// production, a fixture set in tests). Paths are joined with path.win32
// semantics via simple concatenation so fixtures are deterministic on any
// OS; production paths are Windows paths.
function checkConversionPreconditions(settings, exists, opts) {
  const o = opts || {};
  const s = settings || {};
  const missingFolders = [];
  const missingDependencies = [];
  // v0.3.30 (live testing: installed+enabled in the
  // Fallout 34 profile but deployed files absent at gate time.
  // Vortex can purge the deployment before will-deploy (new
  // conflicts discovered on install), so every dependency file
  // vanishes momentarily; prerequisites (snapshot) still read
  // Present while the fresh gate listed all 8 as missing, then
  // deployment restored them and nothing retried conversion.
  // These are deploy-needed, not missing: one deploy restores
  // the files and conversion auto-retries after did-deploy.
  const deployNeededDependencies = [];
  const join = (root, rel) => `${String(root).replace(/[\\/]+$/, '')}\\${rel}`;
  CONVERSION_FOLDER_CHECKS.forEach((check) => {
    const root = s[check.key];
    if (!root) {
      missingFolders.push(`${check.label} is not set`);
      return;
    }
    check.files.forEach((rel) => {
      if (!exists(join(root, rel))) {
        missingFolders.push(`${check.label}: missing ${rel}`);
      }
    });
  });
  // Dependencies are only meaningful once the dedicated copy is located;
  // without it the folder problem above already says what to fix.
  if (s.dedicatedFo4Path) {
    // v0.3.18 (design ruling): files merely present in the dedicated
    // copy (Fallout 4 profile deployment / unmanaged leftovers) do
    // not satisfy conversion. When the caller supplies the
    // Fallout 34 profile's installed+enabled dependency keys, an
    // installer-blocking dependency must also be managed by that
    // profile so Vortex controls its version. Unmanaged files are
    // never deleted — the row/guidance says install into profile.
    const managed = o.managedDependencyKeys
      ? new Set(o.managedDependencyKeys) : null;
    const managedReported = new Set();
    fo4DependencyChecks(o.fo4Version, o.addressLibraryBins).forEach((dep) => {
      const present = dep.files.some(
        (rel) => exists(join(s.dedicatedFo4Path, rel)));
      if (!present) {
        if (managed && dep.key && managed.has(dep.key)) {
          deployNeededDependencies.push(dep.name);
        } else {
          missingDependencies.push(dep.name);
        }
      } else if (managed && dep.key && !managed.has(dep.key)
        && !managedReported.has(dep.key)) {
        managedReported.add(dep.key);
        missingDependencies.push(`${dep.name} (files in the dedicated `
          + 'copy are not managed by the Fallout 34 profile)');
      }
    });
  }
  // Wrong-runtime F4SE DLL deployed: files exist but conversion/game
  // would fail, so the gate waits like a missing dependency.
  const runtime = classifyRuntime(o.fo4Version);
  if (s.dedicatedFo4Path && runtime.key !== 'unknown'
    && (o.rootEntries || []).length) {
    const f4seMod = REQUIRED_FO4_MODS.find((m) => m.key === 'f4se');
    if (wrongVariantDetail(f4seMod, runtime, { rootEntries: o.rootEntries })
      && !missingDependencies.includes('F4SE - Fallout 4 Script Extender')) {
      missingDependencies.push('F4SE - Fallout 4 Script Extender');
    }
  }
  const missing = [...missingFolders, ...missingDependencies,
    ...deployNeededDependencies];
  return {
    ok: missing.length === 0,
    missing,
    missingFolders,
    missingDependencies,
    deployNeededDependencies,
  };
}

// Parse installer output for a missing-dependencies failure (race guard:
// gate passed but the installer still refuses, e.g. MCM older than 1.40
// or scripts deployed somewhere unexpected). testing:
//   WARNING missing dependencies: F4SE - ..., F4SE scripts (...), ...
//   FAILED: F4SE's scripts are missing (Data\Scripts\F4SE.pex): ...
// Returns canonical dependency names matched by alias.
function parseInstallerDependencyFailure(text) {
  const out = { isDependencyFailure: false, missing: [], failedLines: [] };
  if (!text) return out;
  const lines = String(text).split(/\r?\n/);
  const relevant = lines.filter((l) => /missing dependencies|FAILED:/i.test(l));
  out.failedLines = lines.filter((l) => /FAILED:/i.test(l)).map((l) => l.trim());
  const haystack = relevant.join('\n');
  if (!/missing dependencies|scripts are missing|dependencies are missing/i
    .test(haystack)) {
    return out;
  }
  FO4_DEPENDENCIES.forEach((dep) => {
    const aliases = dep.aliases || [dep.name];
    if (aliases.some((alias) => haystack.includes(alias))) {
      out.missing.push(dep.name);
    }
  });
  out.isDependencyFailure = out.missing.length > 0
    || /missing dependencies/i.test(haystack);
  return out;
}

// ---------------------------------------------------------------------------
// Persistent state (registerReducer). 'settings' and 'persistent' top-level
// slices are persisted by Vortex across restarts.
// ---------------------------------------------------------------------------
const SETTING_DEFAULTS = {
  dedicatedFo4Path: '',
  fo3Path: '',
  fnvPath: '',
  installerPath: '',
  workFolder: '',          // empty = installer's default <FO4>\Fallout34_Work
  packaging: 'archives',   // archives | loose (installer.ini [Convert])
  lodQuality: 'medium',    // low | medium | high (--lod-quality)
  maxSpeed: false,         // --max-speed
  moveFiles: false,        // --move
  keepWorkFolder: true,
  offerImportOnDownload: true,
  autoConvert: true,       // conversion pipeline intercepts will-deploy
  routeDownloads: true,    // FO3/NV/FO4 downloads land in F34 while active
  lootSort: true,          // LOOT autosort after deploy / before Play
  redirectLaunch: false,   // LOCALAPPDATA-redirect launch (test first)
  optionsTouched: false,   // false = omit --options (installer defaults)
  optionsSelected: [],
};

// Work-folder help text (live-test question: "what is it, must I
// create it?" — answer: no, never; installer creates/manages it).
const WORK_FOLDER_HINT = 'Conversion cache. Leave blank — the installer '
  + 'creates it automatically; you never need to create it.';

const ACT_SET_SETTING = 'F34_SET_SETTING';
const ACT_MARK_IMPORTED = 'F34_MARK_IMPORTED';
const ACT_SET_CONVERSION_RECORD = 'F34_SET_CONVERSION_RECORD';
const ACT_SET_PLUGINS_BACKED_UP = 'F34_SET_PLUGINS_BACKED_UP';
const ACT_SET_PERSISTENT = 'F34_SET_PERSISTENT';

const settingsReducer = {
  reducers: {
    [ACT_SET_SETTING]: (state, payload) => ({
      ...state,
      [payload.key]: payload.value,
    }),
  },
  defaults: { ...SETTING_DEFAULTS },
};

const persistentReducer = {
  reducers: {
    [ACT_MARK_IMPORTED]: (state, payload) => ({
      ...state,
      importedDownloadIds: {
        ...(state.importedDownloadIds || {}),
        [payload.downloadId]: payload.timestamp,
      },
    }),
    [ACT_SET_CONVERSION_RECORD]: (state, payload) => ({
      ...state,
      conversionRecords: {
        ...(state.conversionRecords || {}),
        [payload.key]: payload.record,
      },
    }),
    [ACT_SET_PLUGINS_BACKED_UP]: (state) => ({ ...state, pluginsTxtBackedUp: true }),
    [ACT_SET_PERSISTENT]: (state, payload) => ({
      ...state, [payload.key]: payload.value,
    }),
  },
  defaults: {
    importedDownloadIds: {},
    conversionRecords: {},
    loadOrderRules: [],
    pluginLoadOrder: [],
    pluginLoadOrderByProfile: {},
    pluginsTxtBackedUp: false,
    logPluginOrder: [],
    // Legacy v0.3.11 swap data: migration/rollback input only. Runtime
    // capture/restore was removed in v0.3.12; Vortex profile sync owns
    // storing and swapping the shared files.
    pluginsSwap: {},
    profileSyncMigrationVersion: 0,
    lastWrittenProfileFiles: {},
    dependencyRulesAttached: false,
    dependencyRulesVersion: 0,
    lastConvertedInstallerVersion: '',
    installerUpdateSignature: '',
    staleConvertedCheck: null,
    blockedPlugins: [],
    blockedPluginsByProfile: {},
  },
};

// ---------------------------------------------------------------------------
// Conversion progress state (v0.3.6, the design ruling: when
// conversion begins, focus switches to the progress tab; on success it
// switches back to the page the user was on; on error it stays on the
// progress tab showing the errors. This applies whether conversion was
// started directly (Convert now), by deployment (Apply / auto-deploy),
// or by clicking Play with unconverted mods. Notification restraint
// (design decision, same conversation): ONE progress notification updated in place
// plus ONE completion/failure notice — never a stack. Details live on
// the progress tab, inside Vortex. Phase wording is Cobalt's own,
// taken verbatim from installer output where it provides it.
// Session slice: progress never survives a restart (a stale "running"
// after a crash would be a lie).
// ---------------------------------------------------------------------------
const ACT_SET_PROGRESS = 'F34_SET_PROGRESS';
function idleProgress() {
  return {
    status: 'idle', // idle | running | waiting | done | error
    percent: null, phase: '', stageSummary: '', queue: [], warnings: [], logLines: [],
    startedAt: null, finishedAt: null, error: '', logPath: '', logCandidates: [],
    priorPage: '', reason: '', summary: '',
  };
}
const sessionReducer = {
  reducers: {
    [ACT_SET_PROGRESS]: (state, payload) => ({
      ...state,
      progress: { ...idleProgress(), ...(state.progress || {}), ...payload },
    }),
  },
  defaults: { progress: idleProgress() },
};
function getProgress(api) {
  try {
    const state = api.getState();
    return { ...idleProgress(),
      ...((((state.session || {})[GAME_ID]) || {}).progress || {}) };
  } catch (err) {
    return idleProgress();
  }
}
function setProgress(api, patch) {
  try {
    api.store.dispatch({ type: ACT_SET_PROGRESS, payload: patch });
  } catch (err) { log('warn', 'fallout34: setProgress failed', err); }
}
// Current main page: selectors.mainPage(state) in current Vortex
// (src/renderer/src/selectors.ts: state.session.base.mainPage).
function currentMainPage(api) {
  try {
    const state = api.getState();
    if (selectors && typeof selectors.mainPage === 'function') {
      const page = selectors.mainPage(state);
      if (page) return page;
    }
    return (((state.session || {}).base) || {}).mainPage || '';
  } catch (err) {
    return '';
  }
}
function showMainPage(api, pageId) {
  if (!pageId) return false;
  try {
    api.events.emit('show-main-page', pageId);
    return true;
  } catch (err) {
    log('warn', 'fallout34: show-main-page failed', { pageId, err });
    return false;
  }
}
// Pure focus state machine (harness-tested): which page to show, or
// null for "don't move the user". Start: always to the progress tab.
// Success: back to the prior page ONLY if the user is still on the
// progress tab (never yank someone who navigated away mid-conversion).
// Error/waiting: stay — no move; if the user already left, the single
// failure notification carries a Show progress action instead.
function conversionFocusDecision(phase, currentPage, priorPage) {
  if (phase === 'start') {
    return currentPage === F34_PROGRESS_PAGE_ID
      ? null : F34_PROGRESS_PAGE_ID;
  }
  if (phase === 'success') {
    if (currentPage !== F34_PROGRESS_PAGE_ID) return null;
    if (!priorPage || priorPage === F34_PROGRESS_PAGE_ID) return null;
    return priorPage;
  }
  return null; // error / waiting: stay where we are
}
function formatElapsed(ms) {
  if (!ms || ms < 0) return '0s';
  const sec = Math.floor(ms / 1000);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s2 = sec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s2}s`;
  return `${s2}s`;
}
// One progress notification, updated in place (same id). INotification
// .progress is percent 0-100 (types/INotification.ts); the action is
// the click target that opens the progress tab.
let lastProgressNotificationKey = '';
function sendConversionProgressNotification(api, progress, force) {
  const percent = progress.percent === null || progress.percent === undefined
    ? undefined
    : Math.max(0, Math.min(100, Math.round(progress.percent)));
  const phase = progress.phase || 'Converting…';
  const key = `${percent}|${phase}`;
  if (!force && key === lastProgressNotificationKey) return;
  lastProgressNotificationKey = key;
  api.sendNotification({
    id: 'fallout34-conversion-progress', type: 'activity',
    title: 'Fallout 34 conversion',
    message: phase,
    progress: percent,
    noDismiss: true,
    actions: [{
      title: 'Show progress',
      action: (dismiss) => {
        dismiss();
        showMainPage(api, F34_PROGRESS_PAGE_ID);
      },
    }],
  });
}
function beginConversionUi(api, reason, queue) {
  const priorPage = currentMainPage(api);
  const progress = {
    ...idleProgress(),
    status: 'running', reason, queue,
    phase: queue.length ? `Converting ${queue[0].label}` : 'Converting…',
    startedAt: Date.now(),
    priorPage: priorPage === F34_PROGRESS_PAGE_ID ? '' : priorPage,
  };
  setProgress(api, progress);
  lastProgressNotificationKey = '';
  sendConversionProgressNotification(api, progress, true);
  const target = conversionFocusDecision('start', priorPage, progress.priorPage);
  if (target) showMainPage(api, target);
  return progress;
}
// Feed one installer/converter output line into progress state.
// v0.3.24 live logging (design decision, during first live conversion: live
// logging like is in the command line interface... instead of opening
// the text file log"). Audit finding: stdout/stderr already streamed
// here, but the detailed CLI log goes to the --log FILE, which was
// only read after failure — and the root launcher dispatches to the
// payload binary, so stdout carries little (percent lines at most).
// Fix: tail the --log file live (makeLogTailer below) and merge with
// stdout/stderr, cross-source deduped. Bounded tail (200 lines, each
// capped), dispatch batched at 300ms so a chatty installer cannot
// flood Redux / freeze the renderer; progress/warning lines flush
// immediately so bar/phase stay live.
const LIVE_LOG_MAX_LINES = 200;
const LIVE_LOG_MAX_LINE_CHARS = 500;
const LIVE_LOG_BATCH_MS = 300;
const progressLineBuffer = {
  logLines: [], warnings: [], lastDispatch: 0,
  recent: new Map(), flushTimer: null, pendingUnit: null,
  pendingPhase: '', pendingPercent: null, pendingStageSummary: '',
  maxPercent: null,
};
function resetConversionLogBuffer() {
  if (progressLineBuffer.flushTimer) {
    clearTimeout(progressLineBuffer.flushTimer);
    progressLineBuffer.flushTimer = null;
  }
  progressLineBuffer.logLines = [];
  progressLineBuffer.warnings = [];
  progressLineBuffer.recent = new Map();
  progressLineBuffer.pendingUnit = null;
  progressLineBuffer.pendingPhase = '';
  progressLineBuffer.pendingPercent = null;
  progressLineBuffer.pendingStageSummary = '';
  progressLineBuffer.maxPercent = null;
  progressLineBuffer.lastDispatch = 0;
}
function flushConversionLog(api) {
  if (progressLineBuffer.flushTimer) {
    clearTimeout(progressLineBuffer.flushTimer);
    progressLineBuffer.flushTimer = null;
  }
  progressLineBuffer.lastDispatch = Date.now();
  const current = getProgress(api);
  if (current.status !== 'running') return;
  const patch = {
    logLines: [...progressLineBuffer.logLines],
    warnings: [...progressLineBuffer.warnings],
  };
  if (progressLineBuffer.pendingPhase) {
    patch.phase = progressLineBuffer.pendingPhase;
  }
  if (progressLineBuffer.pendingPercent !== undefined
    && progressLineBuffer.pendingPercent !== null) {
    patch.percent = progressLineBuffer.pendingPercent;
  }
  if (progressLineBuffer.pendingStageSummary) {
    patch.stageSummary = progressLineBuffer.pendingStageSummary;
  }
  progressLineBuffer.pendingPhase = '';
  progressLineBuffer.pendingPercent = null;
  progressLineBuffer.pendingStageSummary = '';
  setProgress(api, patch);
  sendConversionProgressNotification(
    api, { ...current, ...patch }, false);
}
function noteConversionLine(api, line, unit, source) {
  // Strip ANSI colour codes a CLI may emit; cap runaway lines.
  let text = String(line || '')
    .replace(/\x1b\[[0-9;]*m/g, '').trim();
  if (!text) return;
  if (text.length > LIVE_LOG_MAX_LINE_CHARS) {
    text = `${text.slice(0, LIVE_LOG_MAX_LINE_CHARS)}…`;
  }
  const now = Date.now();
  // Cross-source dedupe: the same line arriving via stdout AND the
  // log file within 3s is shown once (progress still parsed below).
  const src = source || 'stdout';
  const seen = progressLineBuffer.recent.get(text);
  const duplicate = seen && seen.source !== src
    && now - seen.at < 3000;
  progressLineBuffer.recent.set(text, { source: src, at: now });
  if (progressLineBuffer.recent.size > 400) {
    for (const [k, v] of progressLineBuffer.recent) {
      if (now - v.at > 3000) progressLineBuffer.recent.delete(k);
    }
  }
  const parsed = parseProgressLine(text);
  if (!duplicate) {
    const stamp = new Date(now).toTimeString().slice(0, 8);
    progressLineBuffer.logLines.push(`[${stamp}] ${text}`);
    if (progressLineBuffer.logLines.length > LIVE_LOG_MAX_LINES) {
      progressLineBuffer.logLines.splice(
        0, progressLineBuffer.logLines.length - LIVE_LOG_MAX_LINES);
    }
  }
  const isWarning = /\b(warning|warn)\b/i.test(text)
    && !/missing dependencies/i.test(text);
  if (isWarning && !progressLineBuffer.warnings.includes(text)) {
    progressLineBuffer.warnings.push(text);
    if (progressLineBuffer.warnings.length > 20) {
      progressLineBuffer.warnings.shift();
    }
  }
  if (parsed) {
    // v0.3.25 (design ruling): bar tracks the installer's own reported
    // percent directly — no smoothing, no weighted stages, no queue
    // dilution. Monotonic: a later lower report never moves it back.
    const current = getProgress(api);
    const floor = Math.max(
      progressLineBuffer.maxPercent || 0,
      (current && current.percent) || 0);
    progressLineBuffer.maxPercent = Math.max(floor, parsed.percent);
    progressLineBuffer.pendingPercent = progressLineBuffer.maxPercent;
    if (parsed.stageSummary) {
      progressLineBuffer.pendingStageSummary = parsed.stageSummary;
    } else if (parsed.stage) {
      progressLineBuffer.pendingPhase = parsed.stage;
    }
  } else if (!duplicate
    && !/^(warning|failed)[: ]/i.test(text)) {
    // Live console shape (design decision, photo: '[FO3] === plugin:
    // 3 workers, 10.8 GB reserved', '... FO3 plugin: still working
    // (5m 59s in this stage, 11 log lines); latest: ...'. Stage
    // banners become the phase even when long; other short lines too.
    const stage = text.match(/^\[(FO3|FNV|FO4)\]\s*===\s*(.+)$/);
    if (stage) {
      progressLineBuffer.pendingPhase =
        `${stage[1]} ${stage[2]}`.slice(0, 120);
    } else if (text.length <= 120) {
      progressLineBuffer.pendingPhase = text;
    }
  }
  if (parsed || isWarning) {
    flushConversionLog(api);
    return;
  }
  if (!progressLineBuffer.flushTimer) {
    progressLineBuffer.flushTimer = setTimeout(
      () => flushConversionLog(api), LIVE_LOG_BATCH_MS);
    if (progressLineBuffer.flushTimer.unref) {
      progressLineBuffer.flushTimer.unref();
    }
  }
}

// Live log-file tailer (v0.3.24). Polls with a byte offset, buffers
// partial lines, survives truncation/rotation (size shrink or inode
// change resets offset), reads bounded chunks so a huge log cannot
// block the renderer. startAtEnd skips pre-existing content (modconv
// log reused across runs); otherwise a pre-existing huge file starts
// near its tail. stop() does a final poll + partial-line flush.
function makeLogTailer(filePath, onLine, opts) {
  const o = opts || {};
  const pollMs = o.pollMs || 400;
  const maxChunk = o.maxChunkBytes || 262144;
  let offset = 0;
  let partial = '';
  let inode = null;
  let started = false;
  let stopped = false;
  let timer = null;
  const emit = (line) => {
    const clean = String(line || '').replace(/\r$/, '');
    if (clean) onLine(clean);
  };
  function poll() {
    if (stopped) return 0;
    let stat;
    try { stat = nodeFs.statSync(filePath); } catch (err) { return 0; }
    if (!started) {
      started = true;
      inode = stat.ino;
      if (o.startAtEnd) {
        offset = stat.size;
        return 0;
      }
      if (stat.size > maxChunk) {
        // Skip to near the tail; first partial line is discarded.
        offset = stat.size - maxChunk;
        partial = null; // marker: drop first fragment
      }
    }
    if (stat.ino !== inode || stat.size < offset) {
      // Rotated or truncated: start over from the beginning.
      inode = stat.ino;
      offset = 0;
      partial = '';
    }
    if (stat.size <= offset) return 0;
    const toRead = Math.min(stat.size - offset, maxChunk);
    let text = '';
    try {
      const fd = nodeFs.openSync(filePath, 'r');
      try {
        const buf = Buffer.alloc(toRead);
        const bytes = nodeFs.readSync(fd, buf, 0, toRead, offset);
        text = buf.toString('utf8', 0, bytes);
        offset += bytes;
      } finally { nodeFs.closeSync(fd); }
    } catch (err) { return 0; }
    const dropFirst = partial === null;
    const parts = ((dropFirst ? '' : partial) + text).split('\n');
    partial = parts.pop() || '';
    let emitted = 0;
    parts.forEach((line, i) => {
      if (dropFirst && i === 0) return;
      emit(line);
      emitted += 1;
    });
    return emitted;
  }
  return {
    start() {
      poll();
      timer = setInterval(poll, pollMs);
      if (timer.unref) timer.unref();
      return this;
    },
    poll,
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      poll();
      stopped = true;
      if (partial) { emit(partial); partial = ''; }
    },
    get offset() { return offset; },
  };
}
// Notifications stay short (live testing .32: failure notice was a wall
// of text). Detail lives on the Conversion tab / in the log file.
function shortNotificationText(text, max) {
  const limit = max || 160;
  const first = String(text || '').split(/\r?\n/)[0].trim();
  return first.length > limit ? `${first.slice(0, limit - 1)}…` : first;
}
function finishConversionUi(api, outcome) {
  const current = getProgress(api);
  const finishedAt = Date.now();
  api.dismissNotification('fallout34-conversion-progress');
  lastProgressNotificationKey = '';
  if (outcome.status === 'done') {
    setProgress(api, {
      status: 'done', percent: 100, phase: 'Conversion complete',
      finishedAt, summary: outcome.summary || '',
      queue: current.queue.map((q) => ({ ...q, status: 'done' })),
      logLines: [...progressLineBuffer.logLines],
      warnings: [...progressLineBuffer.warnings],
    });
    api.sendNotification({
      id: 'fallout34-conversion-done', type: 'success',
      title: 'Fallout 34 conversion complete',
      message: shortNotificationText(outcome.summary
          || 'Converted mods are ready to deploy.'),
    });
    const target = conversionFocusDecision(
      'success', currentMainPage(api), current.priorPage);
    if (target) showMainPage(api, target);
  } else {
    // error / waiting: stay on the progress tab (the design ruling). One
    // notice with a Show progress action for anyone who navigated away.
    setProgress(api, {
      status: outcome.status, finishedAt,
      phase: outcome.status === 'waiting'
        ? 'Conversion waiting' : 'Conversion failed',
      error: outcome.error || '', summary: outcome.summary || '',
      logPath: outcome.logPath || current.logPath || '',
      logCandidates: outcome.logCandidates || current.logCandidates || [],
      logLines: [...progressLineBuffer.logLines],
      warnings: [...progressLineBuffer.warnings],
    });
    if (outcome.notify !== false) {
      api.sendNotification({
        id: 'fallout34-conversion-failed',
        type: outcome.status === 'waiting' ? 'warning' : 'error',
        title: outcome.status === 'waiting'
          ? 'Fallout 34 conversion waiting'
          : 'Fallout 34 conversion failed',
        message: shortNotificationText(outcome.summary
          || 'See the Conversion tab for details.'),
        actions: [{
          title: 'Show progress',
          action: (dismiss) => {
            dismiss();
            showMainPage(api, F34_PROGRESS_PAGE_ID);
          },
        }],
      });
    }
  }
  resetConversionLogBuffer();
}

// Auto-suggestion of game/installer folders (pure; exists/listDir injected
// for tests). Order: Vortex discovery state
// (state.settings.gameMode.discovered[gameId].path, game ids fallout3 /
// falloutnv), then common Steam/GOG install locations verified by exe
// presence. Installer: Fallout34Setup.exe in Downloads/Desktop/Documents
// or one subfolder level below Downloads. Never suggests FO4 (that would
// find the main install; dedicated copy is located manually).
function suggestPaths(state, exists, listDir, userProfile) {
  const out = { fo3Path: '', fnvPath: '', installerPath: '' };
  const discovered = (((state || {}).settings || {}).gameMode || {})
    .discovered || {};
  const fromDiscovery = (ids) => {
    for (const id of ids) {
      const entry = discovered[id];
      if (entry && entry.path) return entry.path;
    }
    return '';
  };
  out.fo3Path = fromDiscovery(['fallout3']);
  out.fnvPath = fromDiscovery(['falloutnv', 'newvegas']);

  const steamRoots = [
    'C:\\Program Files (x86)\\Steam\\steamapps\\common',
    'C:\\Program Files\\Steam\\steamapps\\common',
    'D:\\SteamLibrary\\steamapps\\common',
    'E:\\SteamLibrary\\steamapps\\common',
    'F:\\SteamLibrary\\steamapps\\common',
    'C:\\GOG Games',
    'D:\\GOG Games',
  ];
  const findGame = (folderNames, exe) => {
    for (const root of steamRoots) {
      for (const folder of folderNames) {
        const candidate = winPath.join(root, folder);
        if (exists(winPath.join(candidate, exe))) return candidate;
      }
    }
    return '';
  };
  if (!out.fo3Path) {
    out.fo3Path = findGame(['Fallout 3', 'Fallout 3 GOTY'], 'Fallout3.exe');
  }
  if (!out.fnvPath) {
    out.fnvPath = findGame(['Fallout New Vegas'], 'FalloutNV.exe');
  }

  if (userProfile) {
    const spots = ['Downloads', 'Desktop', 'Documents']
      .map((d) => winPath.join(userProfile, d));
    for (const spot of spots) {
      if (exists(winPath.join(spot, 'Fallout34Setup.exe'))) {
        out.installerPath = spot;
        break;
      }
    }
    if (!out.installerPath) {
      // One level below Downloads (unzipped installer folder).
      const downloads = spots[0];
      for (const entry of listDir(downloads)) {
        const candidate = winPath.join(downloads, entry);
        if (exists(winPath.join(candidate, 'Fallout34Setup.exe'))) {
          out.installerPath = candidate;
          break;
        }
      }
    }
  }
  return out;
}

// Live wrapper: real fs checks on Windows, no-ops elsewhere.
function suggestPathsForState(state) {
  if (process.platform !== 'win32') {
    return suggestPaths(state, () => false, () => [], '');
  }
  return suggestPaths(
    state,
    (p) => { try { return nodeFs.existsSync(p); } catch (err) { return false; } },
    (p) => { try { return nodeFs.readdirSync(p); } catch (err) { return []; } },
    process.env.USERPROFILE || os.homedir());
}

let suggestedPathsCache = null;
function getSettings(api) {
  const state = api.getState();
  const stored = (state.settings && state.settings[GAME_ID]) || {};
  const merged = { ...SETTING_DEFAULTS, ...stored };
  // Suggestions only fill blanks; not persisted until the user confirms
  // on the settings page (which now renders them — v0.2.0 read stored
  // settings only, so suggestions never appeared; live testing).
  // v0.3.23: suggestPathsForState probes Steam roots and lists
  // Downloads (exists per entry) — it ran on EVERY getSettings call
  // even with all paths configured, and getSettings is called by
  // nearly every scan/render/event. Skip when nothing is blank and
  // cache suggestions for 60s otherwise.
  try {
    const needsSuggestion = !merged.fo3Path || !merged.fnvPath
      || !merged.installerPath;
    let suggested = { fo3Path: '', fnvPath: '', installerPath: '' };
    if (needsSuggestion) {
      const discovered0 = (((state.settings || {}).gameMode) || {})
        .discovered || {};
      const cacheKey = ['fallout3', 'falloutnv', 'newvegas']
        .map((id) => (discovered0[id] && discovered0[id].path) || '')
        .join('|');
      if (suggestedPathsCache
        && suggestedPathsCache.key === cacheKey
        && Date.now() - suggestedPathsCache.at < 60000) {
        suggested = suggestedPathsCache.value;
      } else {
        suggested = suggestPathsForState(state);
        suggestedPathsCache = {
          key: cacheKey, at: Date.now(), value: suggested,
        };
      }
    }
    if (!merged.fo3Path) merged.fo3Path = suggested.fo3Path;
    if (!merged.fnvPath) merged.fnvPath = suggested.fnvPath;
    if (!merged.installerPath) merged.installerPath = suggested.installerPath;
    const discovered = (((state.settings || {}).gameMode) || {})
      .discovered || {};
    if (!merged.dedicatedFo4Path && discovered[GAME_ID]
      && discovered[GAME_ID].path) {
      merged.dedicatedFo4Path = discovered[GAME_ID].path;
    }
  } catch (err) {
    log('warn', 'fallout34: path suggestion failed', err);
  }
  return merged;
}

function getPersistent(api) {
  const state = api.getState();
  return (state.persistent && state.persistent[GAME_ID])
    || { importedDownloadIds: {}, conversionRecords: {}, loadOrderRules: [], pluginLoadOrder: [], pluginLoadOrderByProfile: {}, blockedPlugins: [], blockedPluginsByProfile: {}, pluginsSwap: {}, profileSyncMigrationVersion: 0, lastWrittenProfileFiles: {}, pluginsTxtBackedUp: false };
}

function setSetting(api, key, value) {
  api.store.dispatch({ type: ACT_SET_SETTING, payload: { key, value } });
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for the Node test harness).
// ---------------------------------------------------------------------------

// Build the silent installer argument list. Verified shape from
// devkit/f34plugin.bat; plain install/update assumed same shape minus
// --options-only/--community-plugin (open question for Cobalt, DESIGN §11).
function buildInstallerArgs(settings, opts) {
  const o = opts || {};
  const args = ['--silent'];
  if (o.optionsOnly) args.push('--options-only');
  if (o.communityPlugin) args.push('--community-plugin', o.communityPlugin);
  args.push('--fo4', settings.dedicatedFo4Path || '');
  if (settings.fo3Path) args.push('--fo3', settings.fo3Path);
  if (settings.fnvPath) args.push('--fnv', settings.fnvPath);
  // --out: install into a Vortex staging mod folder; plugins.txt untouched
  // (INSTALLER-NOTES Q1). --appdata redirects any plugins.txt writes to a
  // scratch folder. Together they replace installer.ini patching entirely.
  if (o.outDir) args.push('--out', o.outDir);
  if (o.appdataDir) args.push('--appdata', o.appdataDir);
  if (settings.workFolder) args.push('--work', settings.workFolder);
  if (o.update) args.push('--update');
  if (settings.optionsTouched) {
    const ids = settings.optionsSelected || [];
    args.push('--options', ids.length ? ids.join(',') : 'none');
  }
  if (settings.maxSpeed) args.push('--max-speed');
  if (settings.moveFiles) args.push('--move');
  if (settings.lodQuality && settings.lodQuality !== 'medium') {
    args.push('--lod-quality', settings.lodQuality);
  }
  if (o.logPath) args.push('--log', o.logPath);
  return args; // --skyrim is never passed (Skyrim34 is out of scope)
}

// Mod Converter CLI (INSTALLER-NOTES Q2, verified strings).
// v0.3.35 (live testing .34): convert_mod spawns texconv (world-map /
// facegen DDS, texture conversion) and ffmpeg as bare names unless
// told where they are. They ship in <installer>/payload/bin, which
// is not on PATH under our spawn — the NV test mod crashed in
// convert_world_maps -> _write_dds with WinError 2 AFTER writing
// its converted .esp, and the FO3 test mod's 3 texture failures were the
// same missing helper. Strings audit: convert_mod accepts
// --texconv/--ffmpeg and F34P_TEXCONV/F34P_FFMPEG env. Pass all
// three surfaces (args, env, PATH prepend) so child processes
// (build_plugin.py --jobs 1) inherit a working lookup.
function installerBinDir(settings) {
  return settings && settings.installerPath
    ? path.join(settings.installerPath, 'payload', 'bin') : '';
}
function buildConvertModArgs(settings, o) {
  const args = ['convert_mod.py', '--mod', o.modDir, '--out', o.outDir,
    '--game', o.game];
  if (o.f34Dir) args.push('--f34', o.f34Dir);
  if (o.workDir) args.push('--work', o.workDir);
  const bin = installerBinDir(settings);
  if (bin) {
    args.push('--texconv', path.join(bin, 'texconv.exe'));
    args.push('--ffmpeg', path.join(bin, 'ffmpeg.exe'));
  }
  if (settings.packaging === 'loose') args.push('--loose');
  return args;
}
// Accurate stage report for a failed mod conversion: the converted
// plugin may already be written when a later asset stage crashes
// (design decision, .34 the NV test mod). Never discard that silently — name the stage.
function describeConvertFailure(tail) {
  const text = String(tail || '');
  const wrote = /wrote .*?([\w .\-]+\.(?:esp|esm|esl)):/i.exec(text);
  const texFail = (text.match(/texture failed:/g) || []).length;
  let stage = '';
  if (/convert_world_maps|world_map_texture|_write_dds/.test(text)) {
    stage = 'world-map texture stage (texconv helper)';
  } else if (/texture failed:/.test(text)) {
    stage = 'texture conversion stage (texconv helper)';
  }
  return {
    pluginWritten: wrote ? wrote[1].trim() : '',
    stage,
    textureFailures: texFail,
    summary: wrote
      ? `Converted plugin ${wrote[1].trim()} was written, but `
        + `conversion then failed${stage ? ` at the ${stage}` : ''} `
        + '— the partial output was not installed.'
      : `Conversion failed${stage ? ` at the ${stage}` : ''} `
        + 'before a converted plugin was written.',
  };
}
// v0.3.32 (live testing .31): convert_mod finds source Data via the
// install record / F34_SOURCE(_DATA) env (INSTALLER-NOTES Q2). With
// --out staging installs that record held an EMPTY path, so the NV test mod
// failed 'FalloutNV.esm not found in :'. Always pass the configured
// source root + Data explicitly.
function buildConvertModEnv(settings, origin) {
  const root = origin === 'fo3' ? settings.fo3Path
    : origin === 'fnv' ? settings.fnvPath : '';
  const env = { F34_PACKAGING: settings.packaging || 'archives' };
  if (root) {
    env.F34_SOURCE = root;
    env.F34_SOURCE_DATA = path.join(root, 'Data');
  }
  // v0.3.33 (live testing .32): source Data + master were right, but
  // convert_mod then looked for Fallout4.esm under the INSTALLER's
  // own payload\\game\\Data (dev-layout default when no FO4 Data env
  // is set). Strings audit of f34conv.exe 0.9.213: DATA_ENV maps
  // fo4 -> F34_FO4_DATA (fo3 -> F34_FO3_DATA, fnv -> F34_FNV_DATA);
  // F34_ROOT/F34_INSTALL_DIR are the FO4 root, F34_ROOT_FO3/NV the
  // source roots. Point every one at the configured folders so no
  // default relative to the installer folder is ever used. --f34
  // still names the folder holding Fallout34.esm (base staging).
  const dedicated = settings.dedicatedFo4Path || '';
  if (dedicated) {
    env.F34_FO4_DATA = path.join(dedicated, 'Data');
    env.F34_ROOT = dedicated;
    env.F34_INSTALL_DIR = dedicated;
  }
  if (settings.fo3Path) {
    env.F34_ROOT_FO3 = settings.fo3Path;
    env.F34_FO3_DATA = path.join(settings.fo3Path, 'Data');
  }
  if (settings.fnvPath) {
    env.F34_ROOT_NV = settings.fnvPath;
    env.F34_FNV_DATA = path.join(settings.fnvPath, 'Data');
  }
  // v0.3.35: texconv/ffmpeg helpers in payload/bin (see
  // buildConvertModArgs). Env names from strings audit; PATH
  // prepend preserves the inherited PATH for child processes.
  const bin = installerBinDir(settings);
  if (bin) {
    env.F34P_TEXCONV = path.join(bin, 'texconv.exe');
    env.F34P_FFMPEG = path.join(bin, 'ffmpeg.exe');
    const inherited = (typeof process !== 'undefined'
      && process.env && (process.env.PATH || process.env.Path)) || '';
    env.PATH = inherited ? `${bin};${inherited}` : bin;
  }
  return env;
}
function sourceMasterFor(origin) {
  return origin === 'fo3' ? 'Fallout3.esm'
    : origin === 'fnv' ? 'FalloutNV.esm' : '';
}
// convert_mod writes <work>/<game>/modconv.log (live testing .32:
// modconv-work\\fnv\\modconv.log), NOT <work>/modconv.log — the old
// tailer/Open-log path pointed at a file that never exists.
function modconvLogPath(workDir, origin) {
  return path.join(workDir, origin || '', 'modconv.log');
}
function modconvLogCandidates(workDir, origin) {
  return [modconvLogPath(workDir, origin),
    path.join(workDir, 'modconv.log')];
}
// Pick the newest existing log among candidates (stat injected for
// tests). Returns '' when none exist.
function resolveLogFile(candidates, statFn) {
  const stat = statFn || ((f) => nodeFs.statSync(f));
  let best = '';
  let bestMtime = -1;
  (candidates || []).filter(Boolean).forEach((f) => {
    try {
      const st = stat(f);
      const mtime = st && st.mtimeMs ? st.mtimeMs : 0;
      if (mtime >= bestMtime) { best = f; bestMtime = mtime; }
    } catch (err) { /* candidate absent */ }
  });
  return best;
}
// Open log (v0.3.33, live testing .32: click did nothing, file not in
// Temp\\fallout34-vortex). Resolve the ACTUAL latest log, open via
// Electron shell, fall back to util.opn, then Explorer select.
// Never silent: failure notification names the path tried.
function openLogFile(api, progress, hooks) {
  const h = hooks || {};
  const candidates = [
    ...((progress && progress.logCandidates) || []),
    progress && progress.logPath,
  ].filter(Boolean);
  const target = h.resolve ? h.resolve(candidates)
    : resolveLogFile(candidates, h.stat);
  const notify = (message) => {
    try {
      api.sendNotification({
        id: 'fallout34-open-log', type: 'warning',
        title: 'Fallout 34 log', message: shortNotificationText(message, 300),
      });
    } catch (err) { /* nothing left to surface with */ }
  };
  if (!target) {
    log('warn', 'fallout34: Open log: no log file found', { candidates });
    notify('No conversion log file found yet. Looked in: '
      + (candidates.join(' ; ') || '(no log path recorded)'));
    return '';
  }
  const openers = h.openers || [
    () => {
      // Electron shell is available in Vortex's renderer.
      // eslint-disable-next-line global-require
      const electron = require('electron');
      if (electron && electron.shell
        && typeof electron.shell.openPath === 'function') {
        return electron.shell.openPath(target)
          .then((errText) => { if (errText) throw new Error(errText); });
      }
      throw new Error('electron shell unavailable');
    },
    () => {
      if (util && typeof util.opn === 'function') return util.opn(target);
      throw new Error('util.opn unavailable');
    },
    () => {
      const child = childProcess.spawn('explorer.exe',
        [`/select,${target}`], { detached: true, stdio: 'ignore' });
      child.unref();
      return Promise.resolve();
    },
  ];
  const tryNext = (i) => {
    if (i >= openers.length) {
      log('warn', 'fallout34: Open log failed', { target });
      notify(`Could not open the log automatically. It is at: ${target}`);
      return Promise.resolve('');
    }
    return Promise.resolve()
      .then(() => openers[i](target))
      .then(() => target)
      .catch(() => tryNext(i + 1));
  };
  return tryNext(0);
}
// Open log location (v0.3.34): Explorer
// opens the containing folder with the actual log file selected
// (per-game modconv-work\<fnv|fo3>\modconv.log or installer log,
// same resolution as Open log). Never silent.
function openLogLocation(api, progress, hooks) {
  const h = hooks || {};
  const candidates = [
    ...((progress && progress.logCandidates) || []),
    progress && progress.logPath,
  ].filter(Boolean);
  const target = h.resolve ? h.resolve(candidates)
    : resolveLogFile(candidates, h.stat);
  const notify = (message) => {
    try {
      api.sendNotification({
        id: 'fallout34-open-log', type: 'warning',
        title: 'Fallout 34 log', message: shortNotificationText(message, 300),
      });
    } catch (err) { /* nothing left to surface with */ }
  };
  if (!target) {
    log('warn', 'fallout34: Open log location: no log file found',
      { candidates });
    notify('No conversion log file found yet. Looked in: '
      + (candidates.join(' ; ') || '(no log path recorded)'));
    return '';
  }
  const openers = h.openers || [
    () => {
      // Electron shell is available in Vortex's renderer.
      // eslint-disable-next-line global-require
      const electron = require('electron');
      if (electron && electron.shell
        && typeof electron.shell.showItemInFolder === 'function') {
        electron.shell.showItemInFolder(target);
        return Promise.resolve();
      }
      throw new Error('electron shell unavailable');
    },
    () => {
      const child = childProcess.spawn('explorer.exe',
        [`/select,${target}`], { detached: true, stdio: 'ignore' });
      child.unref();
      return Promise.resolve();
    },
    () => {
      if (util && typeof util.opn === 'function') {
        return util.opn(path.dirname(target));
      }
      throw new Error('util.opn unavailable');
    },
  ];
  const tryNext = (i) => {
    if (i >= openers.length) {
      log('warn', 'fallout34: Open log location failed', { target });
      notify('Could not open the log folder automatically. '
        + `The log is at: ${target}`);
      return Promise.resolve('');
    }
    return Promise.resolve()
      .then(() => openers[i](target))
      .then(() => target)
      .catch(() => tryNext(i + 1));
  };
  return tryNext(0);
}

// Supported FO4 runtimes (INSTALLER-NOTES Q7): 1.10.163 / 1.10.984 / 1.11.x.
// a 1.11.240 copy is supported; no downgrade.
function isSupportedFo4Version(v) {
  if (!v) return false;
  const ver = String(v).trim().replace(/\.0$/, '');
  return SUPPORTED_FO4_VERSIONS.includes(ver) || ver.startsWith('1.11.');
}
function addressLibraryBinForVersion(v) {
  if (!v) return null;
  const parts = String(v).trim().split('.');
  while (parts.length < 4) parts.push('0');
  return `version-${parts.slice(0, 4).join('-')}.bin`;
}

// Parse the install log's authoritative plugin order ("Your mod manager
// should have these plugins enabled in this order" followed by plugin
// lines). Defensive: returns [] if the marker isn't found.
function parseInstallLogOrder(logText) {
  if (!logText) return [];
  const lines = String(logText).split(/\r?\n/);
  const idx = lines.findIndex((l) => /enabled in this order/i.test(l));
  if (idx < 0) return [];
  const out = [];
  for (let i = idx + 1; i < lines.length; i += 1) {
    const m = lines[i].match(/([A-Za-z0-9_ .\-\']+\.(?:esm|esp|esl))\s*$/i);
    if (m) out.push(m[1].trim());
    else if (out.length > 0) break;
  }
  return out;
}

// Silent-mode progress lines look like "[ 42.0%] stage text" (inferred
// shape, INSTALLER-NOTES Q1) — parse defensively.
function parseProgressLine(line) {
  const text = String(line || '');
  // Live shape (design decision, console photo: '[ 4.3%] FO3: 1 of 9
  // stages (facegen) / FNV: 0 of 9 stages (starting) / Finalize:
  // 0 of 5'. Percent is installer's own overall completion; stage
  // counts/names become the summary under the bar. Defensive
  // variants kept for mod-conversion logs.
  const m = text.match(/\[\s*(\d+(?:\.\d+)?)\s*%\]\s*(.*)/)
    || text.match(/^\s*(\d+(?:\.\d+)?)\s*%\s*[-: ]\s*(.*)/)
    || text.match(/\b(\d+(?:\.\d+)?)\s*%\s+(.+)$/);
  if (!m) return null;
  const percent = parseFloat(m[1]);
  if (!(percent >= 0 && percent <= 100)) return null;
  const rest = (m[2] || '').trim();
  const fo3 = rest.match(/FO3:\s*(\d+)\s*of\s*(\d+)\s*stages?\s*(?:\(([^)]*)\))?/i);
  const fnv = rest.match(/FNV:\s*(\d+)\s*of\s*(\d+)\s*stages?\s*(?:\(([^)]*)\))?/i);
  const fin = rest.match(/Finalize:\s*(\d+)\s*of\s*(\d+)/i);
  if (fo3 || fnv || fin) {
    const part = (label, g) => (g
      ? `${label} ${g[1]}/${g[2]}${g[3] ? ` (${g[3].trim()})` : ''}`
      : null);
    const stageSummary = [part('FO3', fo3), part('FNV', fnv),
      part('Finalize', fin)].filter(Boolean).join(' \u00b7 ');
    return { percent, stage: '', stageSummary };
  }
  return { percent, stage: rest };
}

// Origin-game detection for a mod in the Fallout 34 profile (a mod
// list model): explicit attribute we set at import > Nexus domain
// attributes > plugin-master heuristic. Returns 'fo3'|'fnv'|'fo4'|null.
// Origin semantics (design decision: a user mod belongs to exactly
// one of Fallout 3 / New Vegas / Fallout 4 by download domain or
// origin detection. "Fallout 34" is reserved for the base conversion,
// installer community-plugin output, and cross-game mods/patches —
// and cross-game requires evidence: masters from multiple converted
// games, an F34_* patch plugin, or a community-plugin record. A
// Fallout 4 mod mastering converted content, or an FO3/FNV mod
// mastering the other converted game, is cross-game by that evidence.
function classifyOriginEvidence(evidence) {
  const ev = evidence || {};
  const names = (ev.pluginNames || []).map((n) => String(n).toLowerCase());
  if (ev.base || ev.communityPlugin
    || names.some((n) => /^f34_/.test(n))) return 'f34';
  const masters = (ev.masters || []).map((m) => String(m).toLowerCase());
  const fo3Side = masters.includes('fallout3.esm')
    || masters.some((m) => /^fallout34(_\d+)?\.(esm|esl)$/.test(m));
  const fnvSide = masters.includes('falloutnv.esm')
    || masters.some((m) => /^falloutnv34(_\d+)?\.(esm|esl)$/.test(m));
  if (fo3Side && fnvSide) return 'f34';
  if (ev.explicitOrigin === 'f34') return 'f34';
  // Original-game master is decisive (v0.3.17): a plugin mastering
  // FalloutNV.esm/Fallout3.esm is an unconverted NV/FO3 mod even if
  // routed install overwrote its domain attribute to fallout4
  // (an NV MCM row). Cross-game evidence is converted masters.
  if (masters.includes('falloutnv.esm')
    && !masters.includes('fallout3.esm')) return 'fnv';
  if (masters.includes('fallout3.esm')
    && !masters.includes('falloutnv.esm')) return 'fo3';
  const domain = ev.domainOrigin || null;
  if (domain === 'fo4' && (fo3Side || fnvSide)) return 'f34';
  if (domain === 'fo3' && fnvSide) return 'f34';
  if (domain === 'fnv' && fo3Side) return 'f34';
  const record = ev.recordOrigin || null;
  if (record === 'fo3' && fnvSide) return 'f34';
  if (record === 'fnv' && fo3Side) return 'f34';
  if (record) return record;
  if (domain) return domain;
  if (ev.explicitOrigin) return ev.explicitOrigin;
  // No domain/record: original-game masters identify FO3/FNV.
  // Converted masters alone mean already-converted or FO4-native
  // content for the converted world — never re-convert it, and a
  // single converted master is not cross-game evidence.
  if (masters.includes('fallout3.esm')) return 'fo3';
  if (masters.includes('falloutnv.esm')) return 'fnv';
  if (fo3Side || fnvSide) return 'fo4';
  return null;
}
function detectModOrigin(mod, pluginMasters, pluginNames) {
  const attrs = (mod && mod.attributes) || {};
  const domain = attrs.domainName || attrs.gameId || attrs.nexusGameId || '';
  const domainOrigin = domain === 'fallout3' ? 'fo3'
    : (domain === 'newvegas' || domain === 'falloutnv') ? 'fnv'
      : domain === 'fallout4' ? 'fo4' : null;
  return classifyOriginEvidence({
    explicitOrigin: attrs.f34Origin || null,
    domainOrigin,
    masters: pluginMasters || [],
    pluginNames: pluginNames || [],
    communityPlugin: !!(attrs.f34CommunityPlugin || attrs.communityPlugin),
  });
}

// Which enabled source mods need (re)conversion. Pure: caller supplies
// mod descriptors {id, origin, sourceHash, enabled} + records + current
// installer version.
function pendingConversions(mods, records, installerVersion) {
  return (mods || []).filter((m) => {
    // Required source mods deploy to source Data; never convert them.
    if (isRequiredSourceDescriptor(m)) return false;
    if (!m.enabled || (m.origin !== 'fo3' && m.origin !== 'fnv')) return false;
    if (m.id === BASE_MOD_ID) return false;
    const rec = (records || {})[m.id];
    return !rec || rec.sourceHash !== m.sourceHash
      || (installerVersion && rec.installerVersion !== installerVersion);
  });
}

// Vortex-native dependency rules for the base mod, v3 shape (traced in
// Nexus-Mods/Vortex source; see DESIGN.md):
// - The Dependencies column/popover renders plain text by design
//   (extensions/mod-dependency-manager/src/views/DependencyIcon.tsx
//   RuleDescription.renderReference — no link rendering at all), so a
//   Requires entry can never be clickable there. Clickable routes are
//   Vortex's Install Dependencies flow and our Health Check fix.
// - reference.repo needs a fileId (IMod.ts IModRepoId: fileId required,
//   ids are strings; collections transform throws without it, and
//   nexus_integration makeFileUID returns undefined without one, so a
//   fileId-less repo reference can stall Install Dependencies).
//   Pinning fileIds is brittle across mod updates, so v3 omits repo.
// - downloadHint {mode:'browse', url} is the collections/manual route:
//   mod_management/util/dependencies.ts opens browse-for-download on
//   the mod page and captures the download the user picks — exactly
//   right for F4SE/Buffout runtime variants.
// - Fulfilment: testModReference matches reference.tag against a mod's
//   attributes.referenceTag/referenceTags. We stamp that tag on any
//   installed mod whose Nexus modId matches (stampRequiredModTags),
//   so manually-installed copies also turn the rule green.
function dependencyRules(fo4Version) {
  return REQUIRED_FO4_MODS.map((m) => {
    const url = requiredModUrl(m, fo4Version);
    return {
      type: 'requires',
      reference: {
        description: requiredModName(m, fo4Version),
        tag: requiredModTag(m),
        versionMatch: '*',
      },
      downloadHint: {
        mode: 'browse',
        url,
        instructions: `Download ${requiredModName(m, fo4Version)} for Fallout 34. `
          + `Detected game version: ${classifyRuntime(fo4Version).label}. `
          + `Required version: ${requiredModVersion(m, fo4Version)}.`
          + (requiredModFileHint(m, fo4Version)
            ? ` Pick exactly: ${requiredModFileHint(m, fo4Version)}.` : '')
          + (m.note ? ` Note: ${m.note}.` : ''),
      },
      extra: { name: requiredModName(m, fo4Version), url },
    };
  });
}
function legacyDependencyRules() {
  return LEGACY_REQUIRED_V2.map((m) => ({
    type: 'requires',
    reference: { gameId: 'fallout4', modId: m.modId, description: m.name },
  }));
}
function legacyDependencyRulesV2() {
  return LEGACY_REQUIRED_V2.map((m) => ({
    type: 'requires',
    reference: {
      description: m.name,
      repo: { repository: 'nexus', gameId: 'fallout4', modId: m.modId },
    },
  }));
}

// Which required mods are present among installed mods (pure).
// Presence = Nexus modId attribute match (any variant) or our tag.
function installedRequiredKeys(modsById) {
  const found = new Set();
  Object.values(modsById || {}).forEach((mod) => {
    const attrs = (mod && mod.attributes) || {};
    const modId = Number(attrs.modId);
    const tags = [].concat(attrs.referenceTag || [], attrs.referenceTags || []);
    REQUIRED_FO4_MODS.forEach((m) => {
      if (m.modIds.includes(modId) || tags.includes(requiredModTag(m))) {
        found.add(m.key);
      }
    });
  });
  return found;
}
function missingRequiredMods(modsById) {
  const found = installedRequiredKeys(modsById);
  return REQUIRED_FO4_MODS.filter((m) => !found.has(m.key));
}
// Per-required-mod state in the Fallout 34 profile ONLY (v0.3.18,
// design decision: prerequisites should only reflect what is present in the
// fallout 34 game and profile"). modsById must be the fallout34
// game's mods; profile is the active/last-active Fallout 34
// profile. A mod installed in the Fallout 4 game/profile, or files
// sitting unmanaged in the dedicated copy, never count here.
function requiredModProfileStates(modsById, profile, opts) {
  const o = opts || {};
  const modState = (profile && profile.modState) || {};
  const states = {};
  REQUIRED_FO4_MODS.forEach((m) => {
    states[m.key] = { installed: false, enabled: false, modIds: [] };
  });
  let stagingRootExists = false;
  if (o.stagingPath && typeof o.exists === 'function') {
    try { stagingRootExists = !!o.exists(o.stagingPath); }
    catch (err) { stagingRootExists = false; }
  }
  Object.entries(modsById || {}).forEach(([key, mod]) => {
    if (!mod) return;
    const id = mod.id || key;
    if (id === BASE_MOD_ID) return;
    // v0.3.19 hardening (design decision: XDI/HighFPS/LevelUpMenuEx still read
    // Present with only a test mod+MCM+markers in Mods): a state-only or
    // deleted entry must never count. The mod must be visible in
    // THIS profile's modState, and its staging folder must exist.
    if (!Object.prototype.hasOwnProperty.call(modState, id)) return;
    if (stagingRootExists) {
      const dir = path.join(o.stagingPath,
        mod.installationPath || id);
      let stagingExists = false;
      try { stagingExists = !!o.exists(dir); } catch (err) { /* no */ }
      if (!stagingExists) return;
    }
    const attrs = mod.attributes || {};
    const modId = Number(attrs.modId);
    const tags = [].concat(attrs.referenceTag || [],
      attrs.referenceTags || []);
    REQUIRED_FO4_MODS.forEach((m) => {
      // A present-but-mismatched Nexus modId beats a stale tag.
      const matches = m.modIds.includes(modId)
        || (!modId && tags.includes(requiredModTag(m)));
      if (matches) {
        states[m.key].installed = true;
        states[m.key].modIds.push(id);
        if (modState[id] && modState[id].enabled) {
          states[m.key].enabled = true;
        }
      }
    });
  });
  return states;
}

// Stamp referenceTags on installed required mods so Vortex's own rule
// matching (testModReference tag check) marks the rules fulfilled.
// Returns how many mods were stamped.
function stampRequiredModTags(api) {
  let stamped = 0;
  try {
    if (!actions || typeof actions.setModAttribute !== 'function') return 0;
    const mods = (((api.getState().persistent || {}).mods || {})[GAME_ID]) || {};
    Object.values(mods).forEach((mod) => {
      if (!mod || mod.id === BASE_MOD_ID) return;
      const attrs = mod.attributes || {};
      const modId = Number(attrs.modId);
      const match = REQUIRED_FO4_MODS.find((m) => m.modIds.includes(modId));
      if (!match) return;
      const tag = requiredModTag(match);
      const tags = [].concat(attrs.referenceTags || []);
      if (attrs.referenceTag === tag || tags.includes(tag)) return;
      api.store.dispatch(actions.setModAttribute(
        GAME_ID, mod.id, 'referenceTags', [...tags, tag]));
      stamped += 1;
    });
  } catch (err) {
    log('warn', 'fallout34: stampRequiredModTags failed', err);
  }
  return stamped;
}

// Repair Nexus identity attributes (v0.3.23, live testing:
// F4SE Present in our Prerequisites but Vortex native Suggestions
// said Buffout/SSR/HighFPS missing F4SE). Native
// modRequirementsCheck counts enabled mods with
// attributes.source === 'nexus' + attributes.modId, but identity is
// a UID built from attributes.downloadGame (falling back to the
// active game id, 'fallout34' here), while a Nexus requirement's UID
// is built from the requirement's own game domain ('fallout4' for
// F4SE 42147). Routed installs under the fallout34 target can lose
// source/domainName/downloadGame (same loss stampOriginOnInstall
// already works around); v0.3.23/.27 repair restored
// source/domainName/modId but NOT downloadGame, so F4SE's installed
// UID stayed fallout34-scoped and never matched the fallout4-scoped
// requirement — flagged missing forever, repair idempotent no-op
// (live testing through v0.3.33). v0.3.34 stamps downloadGame = Nexus
// domain too. Repair is evidence-only: existing modId matching a
// known required mod, staging/type evidence, or the mod's own
// download record Nexus ids. Never invents a modId/fileId; fileId
// only from the download record.
function downloadNexusIds(dl) {
  const nexus = (dl && dl.modInfo && dl.modInfo.nexus)
    || (dl && dl.nexus) || {};
  const ids = nexus.ids || (dl && dl.modInfo && dl.modInfo.ids)
    || (dl && dl.ids) || nexus || {};
  const modId = Number(ids.modId);
  const fileId = Number(ids.fileId);
  return {
    modId: Number.isInteger(modId) && modId > 0 ? modId : 0,
    fileId: Number.isInteger(fileId) && fileId > 0 ? fileId : 0,
  };
}
function repairNexusIdentity(api, archiveId) {
  const repaired = [];
  try {
    if (!actions || typeof actions.setModAttribute !== 'function') {
      return repaired;
    }
    const state = api.getState();
    const mods = (((state.persistent || {}).mods || {})[GAME_ID]) || {};
    const downloads = (((state.persistent || {}).downloads || {}).files)
      || {};
    Object.values(mods).forEach((mod) => {
      if (!mod || mod.id === BASE_MOD_ID) return;
      if (archiveId && mod.archiveId && mod.archiveId !== archiveId) return;
      const attrs = mod.attributes || {};
      const dl = mod.archiveId ? downloads[mod.archiveId] : null;
      const dlIds = downloadNexusIds(dl);
      const dlGame = dl ? downloadSourceGame(dl) : '';
      const dlDomain = dlGame === 'falloutnv' ? 'newvegas' : dlGame;
      const existingModId = Number(attrs.modId) || 0;
      // Staging evidence (v0.3.27): F4SE still flagged missing
      // after v0.3.23 repair, so modId/download evidence alone was
      // not reaching it live. A staging folder containing
      // f4se_loader.exe + Data/Scripts/F4SE.pex, or the f34-fo4-root
      // type only F4SE gets, IS F4SE (Nexus 42147) by construction.
      let stagingIsF4se = mod.type === 'f34-fo4-root';
      if (!stagingIsF4se) {
        try {
          const staging = stagingPath(api);
          const dir = staging ? path.join(staging,
            String(mod.installationPath || mod.id)) : '';
          stagingIsF4se = !!dir
            && nodeFs.existsSync(path.join(dir, 'f4se_loader.exe'))
            && nodeFs.existsSync(path.join(
              dir, 'Data', 'Scripts', 'F4SE.pex'));
        } catch (err) { stagingIsF4se = false; }
      }
      const knownFo4 = stagingIsF4se
        ? REQUIRED_FO4_MODS.find((m) => m.key === 'f4se')
        : REQUIRED_FO4_MODS.find(
          (m) => m.modIds.includes(existingModId)
            || m.modIds.includes(dlIds.modId));
      const knownSource = REQUIRED_SOURCE_MODS.find(
        (m) => m.modId === existingModId || m.modId === dlIds.modId);
      let modId = 0; let domain = '';
      if (knownFo4) {
        modId = knownFo4.modIds.includes(existingModId)
          ? existingModId
          : (dlIds.modId || knownFo4.modIds[0]);
        domain = 'fallout4';
      } else if (knownSource) {
        modId = knownSource.modId; domain = knownSource.game;
      } else if (dlIds.modId && dlDomain) {
        modId = dlIds.modId; domain = dlDomain;
      } else if (existingModId && attrs.f34Origin) {
        // Arbitrary routed mod: our own origin stamp (set from the
        // download's source game at install) is the evidence for
        // which Nexus domain its modId belongs to.
        const originDomain = {
          fo4: 'fallout4', fo3: 'fallout3', fnv: 'newvegas',
        }[attrs.f34Origin];
        if (!originDomain) return;
        modId = existingModId; domain = originDomain;
      } else return;
      // downloadGame is the attribute native modRequirementsCheck
      // builds the installed-mod UID from (downloadGame ?? active
      // game id); without it the UID is fallout34-scoped and can
      // never match a fallout4/fallout3/newvegas requirement UID.
      const want = {
        source: 'nexus', domainName: domain, downloadGame: domain, modId,
      };
      if (dlIds.fileId) want.fileId = dlIds.fileId;
      let changed = false;
      Object.entries(want).forEach(([key, value]) => {
        if (attrs[key] !== value) {
          api.store.dispatch(actions.setModAttribute(
            GAME_ID, mod.id, key, value));
          changed = true;
        }
      });
      if (changed) {
        repaired.push(mod.id);
        log('info', 'fallout34: repaired Nexus identity attributes '
          + 'for native requirements check',
          { modId: mod.id, nexusModId: modId, domain });
      }
    });
  } catch (err) {
    log('warn', 'fallout34: Nexus identity repair failed', err);
  }
  return repaired;
}

// ---------------------------------------------------------------------------
// Per-mod dependency entries (v0.3.4): missing-masters-style Health
// Check. IHealthCheckResult is a single result (no issues array —
// src/renderer/src/types/IHealthCheck.ts), so one check is registered
// per required mod; each entry names the missing mod, what requires
// it, the exact required version/file, and its fix opens the Nexus
// files tab for that mod (exact pinned file_id where verified one).
// Native presentation matched: category 'requirements', result
// status/severity 'warning' (modRequirementsCheck.ts).
// ---------------------------------------------------------------------------
const globRegexCache = new Map();
function globMatches(pattern, filename) {
  let re = globRegexCache.get(pattern);
  if (!re) {
    re = new RegExp('^' + String(pattern)
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*') + '$', 'i');
    globRegexCache.set(pattern, re);
  }
  return re.test(filename);
}
// Memoised directory listing for one scan pass: source-mod presence
// listed FO3 Data 3x and FNV Data 2x per dependencyEntries() call.
function memoizeListDir(listDir) {
  const cache = new Map();
  return (dir) => {
    if (!cache.has(dir)) {
      let entries = [];
      try { entries = listDir(dir) || []; } catch (err) { entries = []; }
      cache.set(dir, entries);
    }
    return cache.get(dir);
  };
}
function sourceModPresent(mod, settings, listDir) {
  const root = mod.game === 'fallout3' ? settings.fo3Path : settings.fnvPath;
  if (!root) return false;
  let entries = [];
  try { entries = listDir(path.join(root, 'Data')) || []; } catch (err) { entries = []; }
  return entries.some((f) => (mod.plugins || [])
    .some((glob) => globMatches(glob, f)));
}
// All dependency entries with missing state. Pure given injected
// exists/listDir; live wrapper below supplies real fs.
function buildDependencyEntries(inputIn) {
  const input = { ...inputIn, listDir: memoizeListDir(inputIn.listDir || (() => [])) };
  const settings = input.settings || {};
  const runtime = input.runtime || classifyRuntime(input.fo4Version);
  const version = runtime.version;
  const gateMissingKeys = new Set(input.gateMissingKeys || []);
  const profileMissing = new Set((input.profileMissingKeys || []));
  const entries = [];
  REQUIRED_FO4_MODS.forEach((m) => {
    // Present means installed AND enabled in the Fallout 34
    // profile (design ruling v0.3.18), plus — for installer-blocking
    // mods — its files deployed into the dedicated copy. Files
    // merely existing in the dedicated copy (Fallout 4 profile
    // deployment, unmanaged leftovers) are reported as not
    // managed by this profile, never as Present.
    const profileState = (input.profileStates || {})[m.key];
    const installed = profileState
      ? !!profileState.installed : !profileMissing.has(m.key);
    const enabled = profileState
      ? !!profileState.enabled : installed;
    const filesInDedicatedCopy = input.gateApplicable
      ? !gateMissingKeys.has(m.key) : false;
    const wrongVariant = installed
      ? wrongVariantDetail(m, runtime, input) : '';
    let state;
    let detail;
    if (!installed) {
      state = 'missing';
      detail = (m.installerBlocking && filesInDedicatedCopy)
        ? 'Files are in the dedicated copy but not managed by the '
          + 'Fallout 34 profile (installed in Fallout 4 or unmanaged) '
          + '— install into this profile so Vortex controls the '
          + 'version. Existing files are left untouched.'
        : 'Not installed in the Fallout 34 profile.';
    } else if (!enabled) {
      state = 'disabled';
      detail = 'Installed in the Fallout 34 profile but disabled '
        + '— enable it in Mods, then deploy.';
    } else if (wrongVariant) {
      state = 'wrong-variant';
      detail = wrongVariant;
    } else if (m.installerBlocking && input.gateApplicable
      && !filesInDedicatedCopy) {
      state = 'deploy-needed';
      detail = 'Installed and enabled in the Fallout 34 profile, '
        + 'but not deployed into the dedicated copy yet — deploy '
        + 'so its files land there (conversion is blocked until '
        + 'then).';
    } else {
      state = 'present';
      detail = `Installed and enabled in the Fallout 34 profile `
        + `for detected game version ${runtime.label}.`;
    }
    const missing = state !== 'present';
    entries.push({
      key: m.key, name: requiredModName(m, version), kind: 'fo4',
      requiredBy: 'Fallout 34 (installer)',
      runtimeKey: runtime.key, runtimeLabel: runtime.label,
      detectedVersion: runtime.version,
      version: requiredModVersion(m, version),
      url: requiredModFileUrl(m, version),
      // Workshop Framework OG also needs Old-Gen Replacers (the user
      // verified file_id 413987, v0.3.20): second exact link, OG only.
      extraUrl: (m.key === 'workshop-framework'
        && runtime.key === 'og' && m.oldGenReplacersFileId)
        ? `${nexusModUrl('fallout4', m.modIds[0])}`
          + `?tab=files&file_id=${m.oldGenReplacersFileId}` : '',
      extraLabel: (m.key === 'workshop-framework'
        && runtime.key === 'og')
        ? 'Old-Gen Replacers file (also required on OG)' : '',
      note: m.note || '', fileHint: requiredModFileHint(m, version),
      installerBlocking: !!m.installerBlocking,
      missing, wrongVariant, state,
      statusLabel: {
        missing: 'Missing', disabled: 'Disabled',
        'deploy-needed': 'Deploy needed',
        'wrong-variant': 'Wrong version', present: 'Present',
      }[state],
      installedInProfile: installed, enabledInProfile: enabled,
      filesInDedicatedCopy,
      detail,
    });
  });
  REQUIRED_SOURCE_MODS.forEach((m) => {
    const present = sourceModPresent(m, settings, input.listDir);
    entries.push({
      key: m.key, name: m.name, kind: 'source',
      requiredBy: `Fallout 34 (installer) — consumed from your ${m.label} folder`,
      version: 'latest', url: sourceModFileUrl(m),
      note: '', fileHint: 'install from within Fallout 34 (this profile); '
        + `the extension deploys it into your ${m.label} Data folder`,
      runtimeKey: runtime.key, runtimeLabel: runtime.label,
      detectedVersion: runtime.version, wrongVariant: '',
      installerBlocking: false, missing: !present,
      state: present ? 'present' : 'missing',
      statusLabel: present ? 'Present' : 'Missing',
      detail: present
        ? `Present in your ${m.label} Data folder (consumed from `
          + 'there by the installer). Installed from within Fallout 34 '
          + 'it stays a Fallout 34 profile mod; deployment places it '
          + `in ${m.label} Data.`
        : `Plugin not found in your ${m.label} Data folder. Install `
          + 'it from within Fallout 34 (Fix opens the exact file; '
          + 'downloads route into this profile), enable it, then '
          + `deploy — it lands in ${m.label} Data automatically. `
          + 'Do not switch games to install it.',
    });
  });
  return entries;
}
function dependencyEntries(api, opts) {
  const o = opts || {};
  if (!o.fresh) {
    const key = healthStateFingerprint(api, 'dependency');
    const hit = healthSnapshotHit('dependency', key, o.nowMs);
    if (hit) return hit.value;
    const value = dependencyEntriesUncached(api);
    healthSnapshotCache.dependency = {
      key, at: o.nowMs === undefined ? Date.now() : o.nowMs, value,
    };
    return value;
  }
  return dependencyEntriesUncached(api);
}
function dependencyEntriesUncached(api) {
  perfStats.dependencyScans += 1;
  const settings = getSettings(api);
  const runtime = detectFo4Runtime(settings.dedicatedFo4Path);
  stampRequiredModTags(api);
  const mods = (((api.getState().persistent || {}).mods || {})[GAME_ID]) || {};
  const gate = conversionPreconditions(settings);
  const gateNames = new Set(gate.missingDependencies || []);
  const gateMissingKeys = FO4_DEPENDENCIES
    .filter((d) => gateNames.has(d.name)).map((d) => d.key);
  const listDir = memoizeListDir((d) => {
    try { return nodeFs.readdirSync(d); } catch (err) { return []; }
  });
  const installedModIds = [];
  const installedVersions = {};
  Object.values(mods).forEach((mod) => {
    const attrs = (mod && mod.attributes) || {};
    const modId = Number(attrs.modId);
    if (modId) installedModIds.push(modId);
    const match = REQUIRED_FO4_MODS.find((m) => m.modIds.includes(modId));
    const ver = attrs.version || attrs.modVersion || '';
    if (match && ver) installedVersions[match.key] = String(ver);
  });
  // WSFW identifier DLL evidence (v0.3.29): deployed copy in the
  // dedicated Data F4SE plugins folder, or a copy still sitting
  // in the Workshop Framework mod's staging folder (pre-deploy).
  // Only meaningful on NG — wrongVariantDetail scopes it there.
  const f4sePluginEntries = settings.dedicatedFo4Path
    ? listDir(path.join(
      settings.dedicatedFo4Path, 'Data', 'F4SE', 'Plugins'))
    : [];
  let wsfwIdentifierDll = f4sePluginEntries
    .some((f) => String(f).toLowerCase() === 'wsfw_identifier.dll');
  if (!wsfwIdentifierDll) {
    try {
      const staging = stagingPath(api);
      Object.values(mods).forEach((mod) => {
        if (wsfwIdentifierDll || !mod || !staging) return;
        if (Number((mod.attributes || {}).modId) !== 35004) return;
        const dir = path.join(
          staging, String(mod.installationPath || mod.id));
        wsfwIdentifierDll = [
          path.join(dir, 'Data', 'F4SE', 'Plugins',
            'wsfw_identifier.dll'),
          path.join(dir, 'F4SE', 'Plugins', 'wsfw_identifier.dll'),
        ].some((f) => {
          try { return nodeFs.existsSync(f); } catch (err) {
            return false;
          }
        });
      });
    } catch (err) { /* evidence only; absence is not an error */ }
  }
  return buildDependencyEntries({
    settings, runtime, fo4Version: runtime.version, gateMissingKeys,
    f4sePluginEntries, wsfwIdentifierDll,
    gateApplicable: !!settings.dedicatedFo4Path,
    profileMissingKeys: missingRequiredMods(mods).map((m) => m.key),
    profileStates: requiredModProfileStates(
      mods, activeFallout34Profile(api), {
        stagingPath: stagingPath(api),
        exists: (f) => {
          try { return nodeFs.existsSync(f); } catch (err) { return false; }
        },
      }),
    installedModIds, installedVersions,
    addressLibraryBins:
      addressLibraryBinsFromListing(f4sePluginEntries),
    rootEntries: settings.dedicatedFo4Path
      ? listDir(settings.dedicatedFo4Path) : [],
    exists: (f) => { try { return nodeFs.existsSync(f); } catch (err) { return false; } },
    listDir,
  });
}
function missingDependencyEntries(api) {
  return dependencyEntries(api).filter((e) => e.missing);
}

// Missing-prerequisites notification, missing-masters style: ONE
// notification naming the missing mods and pointing at Health Check,
// deduped by the missing set; re-notifies when the set changes, and
// the signature clears once everything is present so a later removal
// notifies again.
let lastMissingSignature = '';
function notifyMissingDependencies(api, entries, force) {
  const missing = (entries || []).filter((e) => e.missing);
  const signature = missing
    .map((e) => `${e.key}:${e.runtimeKey || ''}:${e.wrongVariant ? 'wrong' : 'missing'}`)
    .join('|');
  if (missing.length === 0) {
    lastMissingSignature = '';
    return false;
  }
  if (!force && signature === lastMissingSignature) return false;
  lastMissingSignature = signature;
  api.sendNotification({
    id: 'fallout34-missing-prerequisites', type: 'warning',
    title: 'Missing prerequisites for Fallout 34',
    message: `${missing.map((e) => (e.state && e.state !== 'missing'
      ? `${e.name} (${(e.statusLabel || e.state).toLowerCase()})`
      : e.name)).join(', ')} `
      + '— required by Fallout 34 (installer). '
      + `Detected game version: ${(missing[0] && missing[0].runtimeLabel) || 'undetected'}. `
      + 'Open the Fallout 34 tab, Prerequisites section: each entry '
      + 'links to the exact file version for your detected game '
      + 'version. (Vortex\'s Health Check page does not list '
      + 'Fallout 34 prerequisites.)',
    actions: [{
      title: 'Install required mods',
      action: (dismiss) => { dismiss(); showRequiredModsDialog(api); },
    }, {
      title: 'View prerequisites',
      action: (dismiss) => { dismiss(); openFallout34Page(api); },
    }],
  });
  return true;
}

// Minimal TES4 header parse: flags (0x200 = light/ESL-flagged) + master
// list (MAST subrecords). Returns { light, masters } or null.
function parsePluginHeader(buf) {
  try {
    if (!buf || buf.length < 24 || buf.toString('ascii', 0, 4) !== 'TES4') return null;
    const dataSize = buf.readUInt32LE(4);
    const flags = buf.readUInt32LE(8);
    const masters = [];
    let off = 24;
    const end = Math.min(buf.length, 24 + dataSize);
    while (off + 6 <= end) {
      const type = buf.toString('ascii', off, off + 4);
      const size = buf.readUInt16LE(off + 4);
      if (type === 'MAST') {
        masters.push(buf.toString('utf8', off + 6, off + 6 + size).replace(/\0.*$/, ''));
      }
      off += 6 + size;
    }
    return { light: (flags & 0x200) !== 0, masters };
  } catch (err) {
    return null;
  }
}

const FO4_MASTERS = [
  'Fallout4.esm', 'DLCRobot.esm', 'DLCworkshop01.esm', 'DLCCoast.esm',
  'DLCworkshop02.esm', 'DLCworkshop03.esm', 'DLCNukaWorld.esm',
];

// ---------------------------------------------------------------------------
// Missing-master gating (v0.3.9, the design ruling: "I don't
// think that the converted mods will be able to tell the plugin about
// their missing masters, we'll have to make sure the masters are
// installed before conversion otherwise the game will crash without
// explaining why. Maybe force master installation using health check
// before running conversion if an unconverted mod has missing
// masters."
//
// Original FO3/FNV plugin headers name their masters in original
// terms. Mapping to the converted world (INSTALLER-NOTES Q2/Q4):
// - Fallout3.esm + FO3 DLC (Anchorage/ThePitt/BrokenSteel/
//   PointLookout/Zeta — build_profiles.json in the installer copy)
//   fold into Fallout34.esm and its splits; FalloutNV.esm + NV DLC
//   and preorder packs (DeadMoney/HonestHearts/OldWorldBlues/
//   LonesomeRoad/GunRunnersArsenal/CaravanPack/ClassicPack/
//   MercenaryPack/TribalPack — installer.ini DlcGatedNv) fold into
//   FalloutNV34.esm and its splits. Base masters are therefore
//   satisfied by base conversion (already done, or earlier in the
//   same pipeline run) and are never "install this" entries.
// - A mod master Foo.esp converts to Foo_F34.esp (FO3) /
//   Foo_FNV34.esp (NV), extension preserved (convert_mod --name
//   default: plugin name + _F34 / _FNV34).
// - FO4/DLC masters keep their names.
// A pending mod converts only when every master resolves to base
// conversion, an enabled mod already converted, an enabled mod
// queued earlier in the same run (queue is topologically sorted by
// master dependency), or a plugin already present in Data. Otherwise
// it is skipped — stays f34-pending, never deployed — with a
// missing-masters Health Check entry per missing master, while the
// rest of the queue converts. Play never launches past a skipped
// enabled mod. Post-conversion, converted/FO4 plugin headers are
// validated against the deployable set; a plugin whose master is
// missing is blocked (forced disabled in plugins.txt) with the same
// Health Check presentation instead of crashing the game silently.
// ---------------------------------------------------------------------------
const BASE_MASTER_SOURCES = {
  'fallout3.esm': { converted: 'Fallout34.esm', game: 'fo3' },
  'anchorage.esm': { converted: 'Fallout34.esm', game: 'fo3' },
  'thepitt.esm': { converted: 'Fallout34.esm', game: 'fo3' },
  'brokensteel.esm': { converted: 'Fallout34.esm', game: 'fo3' },
  'pointlookout.esm': { converted: 'Fallout34.esm', game: 'fo3' },
  'zeta.esm': { converted: 'Fallout34.esm', game: 'fo3' },
  'falloutnv.esm': { converted: 'FalloutNV34.esm', game: 'fnv' },
  'deadmoney.esm': { converted: 'FalloutNV34.esm', game: 'fnv' },
  'honesthearts.esm': { converted: 'FalloutNV34.esm', game: 'fnv' },
  'oldworldblues.esm': { converted: 'FalloutNV34.esm', game: 'fnv' },
  'lonesomeroad.esm': { converted: 'FalloutNV34.esm', game: 'fnv' },
  'gunrunnersarsenal.esm': { converted: 'FalloutNV34.esm', game: 'fnv' },
  'caravanpack.esm': { converted: 'FalloutNV34.esm', game: 'fnv' },
  'classicpack.esm': { converted: 'FalloutNV34.esm', game: 'fnv' },
  'mercenarypack.esm': { converted: 'FalloutNV34.esm', game: 'fnv' },
  'tribalpack.esm': { converted: 'FalloutNV34.esm', game: 'fnv' },
};
function convertedPluginName(originalName, origin) {
  const name = String(originalName || '');
  if (/_F34\.(esm|esp|esl)$/i.test(name)
    || /_FNV34\.(esm|esp|esl)$/i.test(name)) return name;
  const m = name.match(/^(.*)\.(esm|esp|esl)$/i);
  if (!m) return name;
  return `${m[1]}${origin === 'fnv' ? '_FNV34' : '_F34'}.${m[2]}`;
}
// Map one master named in an original (or already converted) header
// to the plugin name the converted world will look for.
function mapMasterName(master, origin) {
  const original = String(master || '').trim();
  const lower = original.toLowerCase();
  const base = BASE_MASTER_SOURCES[lower];
  if (base) {
    return { original, converted: base.converted, kind: 'base',
      game: base.game };
  }
  if (/^fallout34(_\d+)?\.(esm|esl)$/.test(lower)) {
    return { original, converted: original, kind: 'base', game: 'fo3' };
  }
  if (/^falloutnv34(_\d+)?\.(esm|esl)$/.test(lower)) {
    return { original, converted: original, kind: 'base', game: 'fnv' };
  }
  if (FO4_MASTERS.some((m) => m.toLowerCase() === lower)) {
    return { original, converted: original, kind: 'fo4', game: 'fo4' };
  }
  if (/_f34\.(esm|esp|esl)$/.test(lower)) {
    return { original, converted: original, kind: 'converted', game: 'fo3' };
  }
  if (/_fnv34\.(esm|esp|esl)$/.test(lower)) {
    return { original, converted: original, kind: 'converted', game: 'fnv' };
  }
  if (/^f34_/.test(lower)) {
    return { original, converted: original, kind: 'converted', game: 'f34' };
  }
  return { original, converted: convertedPluginName(original, origin),
    kind: 'mod', game: origin || null };
}
function masterGameLabel(game) {
  return game === 'fo3' ? 'Fallout 3'
    : game === 'fnv' ? 'Fallout New Vegas'
      : game === 'fo4' ? 'Fallout 4' : 'Fallout 34';
}
function modLabel(desc) {
  if (!desc) return '';
  if (desc.label) return desc.label;
  const attrs = (desc.mod && desc.mod.attributes) || {};
  return attrs.name || attrs.logicalFileName || attrs.fileName || desc.id;
}
function masterEntryKey(entry) {
  const slug = (s) => String(s || '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `master-${slug(entry.original)}-${slug(entry.requiredById)}`;
}
// Fix target for a missing master: exact Nexus page when the master
// is one of Cobalt's required source mods (plugin glob match),
// the Mods tab when the provider is installed but disabled, else
// the dependent mod's own Nexus page when Vortex recorded its Nexus
// identity (v0.3.11, the design ruling: recommend visiting the mod's
// Nexus page and downloading the prerequisites shown there before
// downloading). Only when that identity is unavailable does Fix
// fall back to a Nexus search for the master plugin's filename
// stem in the origin game's domain (v0.3.10). A filename does not
// prove Nexus identity, so the fallback is labelled a search,
// never an exact page. Search URL format verified
// against published examples for the fallout3/newvegas domains:
//   https://www.nexusmods.com/<domain>/search/?gsearch=<q>&gsearchtype=mods
function nexusDomainForOrigin(origin) {
  return origin === 'fo3' ? 'fallout3'
    : origin === 'fnv' ? 'newvegas'
      : origin === 'fo4' ? 'fallout4' : '';
}
function dependentNexusIdentity(desc) {
  if (!desc || desc.id === BASE_MOD_ID) return null;
  const attrs = (desc.mod && desc.mod.attributes) || {};
  if (attrs.source
    && String(attrs.source).toLowerCase() !== 'nexus') return null;
  const modId = Number(attrs.modId);
  if (!Number.isInteger(modId) || modId <= 0) return null;
  const rawDomain = String(
    attrs.domainName || attrs.gameId || attrs.nexusGameId || '')
    .toLowerCase();
  let domain = '';
  if (rawDomain) {
    domain = rawDomain === 'fallout3' ? 'fallout3'
      : (rawDomain === 'newvegas' || rawDomain === 'falloutnv')
        ? 'newvegas'
        : rawDomain === 'fallout4' ? 'fallout4' : '';
    if (!domain) return null;
  } else {
    domain = nexusDomainForOrigin(desc.origin);
  }
  if (!domain) return null;
  return { domain, modId, url: nexusModUrl(domain, modId) };
}
function nexusMasterSearchUrl(domain, original) {
  const stem = String(original || '')
    .replace(/\.(esm|esp|esl)$/i, '');
  return `https://www.nexusmods.com/${domain}/search/`
    + `?gsearch=${encodeURIComponent(stem)}&gsearchtype=mods`;
}
function missingMasterFix(entry) {
  if (entry.providerState === 'disabled') {
    return { url: '', action: 'mods', kind: 'mods',
      label: 'Open Mods tab and enable the master mod' };
  }
  const known = REQUIRED_SOURCE_MODS.find((m) => (m.plugins || [])
    .some((glob) => globMatches(glob, entry.original)));
  if (known) {
    return { url: sourceModFileUrl(known), action: 'url',
      kind: 'known',
      label: `Get ${known.name} (${known.label})` };
  }
  if (entry.requiredByNexusUrl) {
    return { url: entry.requiredByNexusUrl, action: 'url',
      kind: 'dependent-page',
      label: `Open ${entry.requiredBy} on Nexus for its prerequisites` };
  }
  const domain = nexusDomainForOrigin(entry.origin) || 'fallout3';
  const stem = String(entry.original || '')
    .replace(/\.(esm|esp|esl)$/i, '');
  return { url: nexusMasterSearchUrl(domain, entry.original),
    action: 'url', kind: 'search',
    label: `Search ${NEXUS_PAGES[domain].label} Nexus for "${stem}"` };
}
function missingMasterGuidance(entry, fix) {
  const game = masterGameLabel(entry.origin);
  const fixKind = (fix && fix.kind) || 'search';
  const searchDomain = nexusDomainForOrigin(entry.origin) || 'fallout3';
  const searchUrl = nexusMasterSearchUrl(searchDomain, entry.original);
  if (entry.providerState === 'disabled') {
    return `Enable ${entry.providerLabel || 'the mod that provides it'} `
      + 'in the Mods tab, then convert again. The dependent mod was '
      + 'not converted and will not deploy without its master.';
  }
  if (entry.providerState === 'blocked') {
    return `${entry.providerLabel || 'The master mod'} is installed `
      + 'but could not convert yet (its own masters are missing — '
      + 'see the Fallout 34 tab). Fix that first, then convert '
      + 'again.';
  }
  if (entry.providerState === 'cycle') {
    return 'These mods master each other in a circle, so none can '
      + 'convert first. Disable one of them, or install a version '
      + 'that breaks the circle.';
  }
  if (entry.kind === 'fo4') {
    const route = fixKind === 'dependent-page'
      ? `Use Fix to open ${entry.requiredBy}'s Nexus page and `
        + 'download the prerequisites shown there into this '
        + 'Fallout 34 profile, then enable them and deploy again. '
        + `If none of those prerequisites provides ${entry.original}, `
        + `search Nexus for the plugin filename instead: ${searchUrl}. `
        + 'Check the candidate actually contains it before downloading. '
      : fixKind === 'known'
        ? 'Use Fix to open the exact Nexus files tab for the '
          + 'required mod, install it into this Fallout 34 profile, '
          + 'enable it, then deploy again. '
        : `Best first step: open ${entry.requiredBy}'s Nexus page `
          + 'and download the prerequisites shown there. If you '
          + 'cannot, Fix searches Nexus for the plugin filename; '
          + 'check the candidate actually contains it before '
          + 'downloading. ';
    return 'Install/enable the Fallout 4 mod or DLC that provides '
      + `this master, then deploy again. ${route}`
      + 'The plugin is blocked (disabled in plugins.txt) until '
      + 'then so the game does not crash without explanation.';
  }
  const route = fixKind === 'dependent-page'
    ? `Use Fix to open ${entry.requiredBy}'s Nexus page and `
      + 'download the prerequisites shown there into this '
      + 'Fallout 34 profile and enable them, then convert again — '
      + 'the master converts first, then the dependent. '
      + `If none of those prerequisites provides ${entry.original}, `
      + `search Nexus for the plugin filename instead: ${searchUrl}. `
      + 'Check the candidate actually contains it before downloading. '
    : fixKind === 'known'
      ? 'Use Fix to open the exact Nexus files tab for the '
        + 'required mod, install it into this Fallout 34 profile '
        + 'and enable it, then convert again — the master converts '
        + 'first, then the dependent. '
      : `Best first step: open ${entry.requiredBy}'s Nexus page `
        + 'and download the prerequisites shown there into this '
        + 'Fallout 34 profile and enable them, then convert again — '
        + 'the master converts first, then the dependent. If you '
        + 'cannot, Fix searches Nexus for the plugin filename; a '
        + 'filename alone does not prove which mod provides it, so '
        + `check the candidate actually contains ${entry.original} `
        + 'before downloading. ';
  return `Install the ${game} mod that provides ${entry.original}. `
    + route
    + 'Downloads route into this profile while Fallout 34 is '
    + 'active. The dependent mod was not converted and will not '
    + 'deploy without its master.';
}
function makeMissingMasterEntry(fields) {
  const entry = { kind: 'mod', providerState: 'missing', ...fields };
  entry.key = masterEntryKey(entry);
  entry.message = `Missing master: ${entry.original}`
    + (entry.converted && entry.converted !== entry.original
      ? ` (converted: ${entry.converted})` : '')
    + ` — required by ${entry.requiredBy}`
    + (entry.requiredByPlugin
      ? ` (${entry.requiredByPlugin})` : '');
  const fix = missingMasterFix(entry);
  entry.url = fix.url;
  entry.fixAction = fix.action;
  entry.fixKind = fix.kind;
  entry.fixLabel = fix.label;
  entry.guidance = missingMasterGuidance(entry, fix);
  entry.detail = `${entry.message}\n${entry.guidance}`
    + (entry.url ? `\nGet it here: ${entry.url}` : '');
  return entry;
}
// Plugin headers for a descriptor. Originals (pre-conversion) and
// staging (converted / FO4-native) are kept apart: staging of a
// pending FO3/FNV mod holds originals, staging of a converted mod
// holds converted output, originals then live in the source cache.
function descriptorOriginalPlugins(desc) {
  return desc.originalPlugins || desc.plugins || [];
}
function descriptorStagingPlugins(desc) {
  return desc.stagingPlugins || desc.convertedPlugins
    || (desc.origin === 'fo4' || desc.origin === 'f34'
      || desc.id === BASE_MOD_ID ? (desc.plugins || []) : []);
}
// Names a mod provides, in original and converted terms.
function descriptorProvidedNames(desc, records) {
  const original = new Map();
  const converted = new Map();
  const rec = (records || {})[desc.id];
  if (desc.id === BASE_MOD_ID) {
    ['Fallout34.esm', 'FalloutNV34.esm'].forEach((n) => {
      converted.set(n.toLowerCase(), n);
    });
  }
  descriptorOriginalPlugins(desc).forEach((p) => {
    if (!p || !p.name) return;
    original.set(String(p.name).toLowerCase(), p.name);
    if (desc.origin === 'fo3' || desc.origin === 'fnv') {
      const conv = convertedPluginName(p.name, desc.origin);
      converted.set(conv.toLowerCase(), conv);
      // Accept the other suffix too: a cross-game master may have
      // been converted under its own game's suffix.
      const alt = convertedPluginName(p.name,
        desc.origin === 'fo3' ? 'fnv' : 'fo3');
      converted.set(alt.toLowerCase(), alt);
    } else {
      converted.set(String(p.name).toLowerCase(), p.name);
    }
  });
  // Required source mods: staging holds ORIGINALS destined for
  // source Data. Their raw names are not deployable FO4 plugins and
  // must not satisfy (or be validated as) FO4 masters (v0.3.26).
  // Converted-suffix names from originals above remain for
  // conversion-master resolution.
  if (!isRequiredSourceDescriptor(desc)) {
    descriptorStagingPlugins(desc).forEach((p) => {
      if (p && p.name) converted.set(String(p.name).toLowerCase(), p.name);
    });
  }
  ((rec && rec.outputPlugins) || desc.outputPlugins || []).forEach((n) => {
    converted.set(String(n).toLowerCase(), n);
  });
  return { original, converted };
}
// Resolve masters for every pending conversion. Pure: descriptors
// carry plugin headers (live wrapper reads them from disk).
// input: { described, pending, records, basePending, dataPlugins }
// Returns { queue (topo-ordered convertible), skipped: [{desc,
// missing: [entry]}], entries: [entry] deduped }.
function resolveConversionMasters(input) {
  const opts = input || {};
  const described = opts.described || [];
  const pending = opts.pending || [];
  const records = opts.records || {};
  const pendingIds = new Set(pending.map((d) => d.id));
  const dataSet = new Set((opts.dataPlugins || [])
    .map((n) => String(n).toLowerCase()));
  const dataKnown = Array.isArray(opts.dataPlugins);
  // Provider index by original and converted plugin name.
  const providers = new Map();
  described.forEach((desc) => {
    const names = descriptorProvidedNames(desc, records);
    const register = (lower) => {
      if (!providers.has(lower)) providers.set(lower, []);
      providers.get(lower).push(desc);
    };
    names.original.forEach((name, lower) => register(lower));
    names.converted.forEach((name, lower) => register(lower));
  });
  const providerFor = (mapped, selfId) => {
    const candidates = [
      ...(providers.get(mapped.original.toLowerCase()) || []),
      ...(providers.get(mapped.converted.toLowerCase()) || []),
    ].filter((d) => d.id !== selfId);
    if (!candidates.length) return null;
    // Prefer an enabled, already-converted provider, then enabled
    // pending, then disabled — the most actionable state wins.
    const rank = (d) => (!d.enabled ? 2 : pendingIds.has(d.id) ? 1 : 0);
    return candidates.sort((a, b) => rank(a) - rank(b))[0];
  };
  // Masters per pending mod, deduped, self-provided excluded.
  const mastersOf = new Map();
  pending.forEach((desc) => {
    const own = descriptorProvidedNames(desc, records);
    const seen = new Map();
    descriptorOriginalPlugins(desc).forEach((plugin) => {
      (plugin.masters || []).forEach((master) => {
        const mapped = mapMasterName(master, desc.origin);
        const lower = mapped.original.toLowerCase();
        if (own.original.has(lower) || own.converted.has(lower)) return;
        if (!seen.has(lower)) {
          seen.set(lower, { ...mapped, requiredByPlugin: plugin.name });
        }
      });
    });
    mastersOf.set(desc.id, [...seen.values()]);
  });
  const masterState = (desc, mapped, convertibleIds) => {
    if (mapped.kind === 'base') return { ok: true, via: 'base' };
    if (mapped.kind === 'fo4') {
      if (mapped.original.toLowerCase() === 'fallout4.esm') {
        return { ok: true, via: 'fo4' };
      }
      if (!dataKnown || dataSet.has(mapped.converted.toLowerCase())) {
        return { ok: true, via: 'fo4' };
      }
      return { ok: false, providerState: 'missing' };
    }
    if (dataSet.has(mapped.converted.toLowerCase())) {
      return { ok: true, via: 'data' };
    }
    const provider = providerFor(mapped, desc.id);
    if (!provider) return { ok: false, providerState: 'missing' };
    if (!provider.enabled) {
      return { ok: false, providerState: 'disabled', provider };
    }
    if (!pendingIds.has(provider.id)) return { ok: true, via: 'converted', provider };
    if (convertibleIds.has(provider.id)) {
      return { ok: true, via: 'queued', provider };
    }
    return { ok: false, providerState: 'blocked', provider };
  };
  // Topological admission: a mod converts once every master is
  // satisfied by base/Data/converted mods or mods admitted earlier.
  const convertibleIds = new Set();
  const queue = [];
  let progressed = true;
  while (progressed) {
    progressed = false;
    pending.forEach((desc) => {
      if (convertibleIds.has(desc.id)) return;
      const ready = (mastersOf.get(desc.id) || [])
        .every((mapped) => masterState(desc, mapped, convertibleIds).ok);
      if (ready) {
        convertibleIds.add(desc.id);
        queue.push(desc);
        progressed = true;
      }
    });
  }
  const remaining = pending.filter((d) => !convertibleIds.has(d.id));
  // Circular masters among the remainder get their own explanation.
  const remainingIds = new Set(remaining.map((d) => d.id));
  const inCycle = new Set();
  remaining.forEach((desc) => {
    const stack = [desc.id];
    const visited = new Set();
    while (stack.length) {
      const current = stack.pop();
      const currentDesc = remaining.find((d) => d.id === current);
      (mastersOf.get(current) || []).forEach((mapped) => {
        const provider = providerFor(mapped, current);
        if (!provider || !remainingIds.has(provider.id)) return;
        if (provider.id === desc.id && current !== desc.id) {
          inCycle.add(desc.id);
        }
        if (!visited.has(provider.id)) {
          visited.add(provider.id);
          stack.push(provider.id);
        }
      });
      void currentDesc;
    }
  });
  const skipped = [];
  const entries = [];
  const entryKeys = new Set();
  remaining.forEach((desc) => {
    const missing = [];
    (mastersOf.get(desc.id) || []).forEach((mapped) => {
      const state = masterState(desc, mapped, convertibleIds);
      if (state.ok) return;
      const providerState = state.providerState === 'blocked'
        && inCycle.has(desc.id) && state.provider
        && inCycle.has(state.provider.id)
        ? 'cycle' : state.providerState;
      const dependentNexus = dependentNexusIdentity(desc);
      const entry = makeMissingMasterEntry({
        kind: mapped.kind,
        original: mapped.original,
        converted: mapped.converted,
        origin: mapped.game || desc.origin,
        requiredById: desc.id,
        requiredBy: modLabel(desc),
        requiredByPlugin: mapped.requiredByPlugin,
        requiredByNexusDomain: dependentNexus
          ? dependentNexus.domain : '',
        requiredByNexusModId: dependentNexus
          ? dependentNexus.modId : null,
        requiredByNexusUrl: dependentNexus ? dependentNexus.url : '',
        providerState,
        providerId: state.provider ? state.provider.id : '',
        providerLabel: state.provider ? modLabel(state.provider) : '',
      });
      missing.push(entry);
      if (!entryKeys.has(entry.key)) {
        entryKeys.add(entry.key);
        entries.push(entry);
      }
    });
    skipped.push({ desc, missing });
  });
  return { queue, skipped, entries };
}
// Post-conversion safety (belt and braces): validate headers of
// plugins that would load (converted + FO4-native staging, plus
// unmanaged Data plugins) against everything deployable. A plugin
// with a missing master is blocked — forced disabled in
// plugins.txt — with a Health Check entry, instead of crashing.
// input: { described, pendingIds, records, dataPlugins,
//          dataPluginHeaders, basePending }
// Base masters are not flagged while base conversion is pending:
// the pipeline converts the base first, then re-validates.
function validateConvertedMasters(input) {
  const opts = input || {};
  const described = opts.described || [];
  const records = opts.records || {};
  const pendingIds = new Set(opts.pendingIds || []);
  const deployable = new Set((opts.dataPlugins || [])
    .map((n) => String(n).toLowerCase()));
  deployable.add('fallout4.esm');
  // A completed base conversion provides the converted masters even
  // before deployment hardlinks them into Data (first-run order:
  // convert base -> validate -> deploy).
  if (records.base && records.base.exitCode === 0) {
    deployable.add('fallout34.esm');
    deployable.add('falloutnv34.esm');
    (records.base.outputPlugins || []).forEach((n) => {
      deployable.add(String(n).toLowerCase());
    });
  }
  described.forEach((desc) => {
    if (!desc.enabled) return;
    if (pendingIds.has(desc.id)) return; // originals never deploy
    const names = descriptorProvidedNames(desc, records);
    names.converted.forEach((name, lower) => deployable.add(lower));
  });
  const blocked = [];
  const entries = [];
  const entryKeys = new Set();
  const checkPlugin = (plugin, ownerDesc) => {
    if (!plugin || !plugin.name) return;
    const missing = [];
    (plugin.masters || []).forEach((master) => {
      const lower = String(master).toLowerCase();
      if (lower === 'fallout4.esm') return;
      if (lower === String(plugin.name).toLowerCase()) return;
      if (deployable.has(lower)) return;
      const mapped = mapMasterName(master,
        ownerDesc ? ownerDesc.origin : 'fo4');
      if (mapped.kind === 'base' && opts.basePending) return;
      const dependentNexus = dependentNexusIdentity(ownerDesc);
      const entry = makeMissingMasterEntry({
        kind: mapped.kind === 'base' ? 'base' : 'converted',
        original: master,
        converted: master,
        origin: mapped.game || (ownerDesc && ownerDesc.origin) || 'fo4',
        requiredById: ownerDesc ? ownerDesc.id : plugin.name,
        requiredBy: ownerDesc ? modLabel(ownerDesc) : plugin.name,
        requiredByPlugin: plugin.name,
        requiredByNexusDomain: dependentNexus
          ? dependentNexus.domain : '',
        requiredByNexusModId: dependentNexus
          ? dependentNexus.modId : null,
        requiredByNexusUrl: dependentNexus ? dependentNexus.url : '',
        providerState: 'missing',
      });
      missing.push(entry);
      if (!entryKeys.has(entry.key)) {
        entryKeys.add(entry.key);
        entries.push(entry);
      }
    });
    if (missing.length) {
      blocked.push({
        plugin: plugin.name,
        modId: ownerDesc ? ownerDesc.id : '',
        label: ownerDesc ? modLabel(ownerDesc) : plugin.name,
        missing,
      });
    }
  };
  const ownedNames = new Set();
  described.forEach((desc) => {
    if (!desc.enabled || pendingIds.has(desc.id)) return;
    // Required source mods deploy to FO3/FNV Data via their mod
    // types, never dedicated FO4 Data: their staging originals are
    // not FO4 load-order plugins and their Fallout3.esm /
    // FalloutNV.esm masters are correct in source Data. Validating
    // them here falsely blocked all 8 at the first conversion
    // completion (v0.3.26). Record names as owned so a stray copy
    // in dedicated Data is not re-flagged as unmanaged either;
    // scanDataPlugins excludes such strays from the load order.
    if (isRequiredSourceDescriptor(desc)) {
      descriptorStagingPlugins(desc).forEach((plugin) => {
        if (plugin && plugin.name) {
          ownedNames.add(String(plugin.name).toLowerCase());
        }
      });
      return;
    }
    descriptorStagingPlugins(desc).forEach((plugin) => {
      ownedNames.add(String(plugin.name).toLowerCase());
      checkPlugin(plugin, desc);
    });
  });
  (opts.dataPluginHeaders || []).forEach((plugin) => {
    if (ownedNames.has(String(plugin.name).toLowerCase())) return;
    if (isRequiredSourcePluginName(plugin.name)) return;
    checkPlugin(plugin, null);
  });
  return {
    blocked,
    entries,
    blockedPlugins: blocked.map((b) => b.plugin),
  };
}

// Category rank for seeded order (DESIGN §8). Lower loads earlier.
function pluginCategory(name) {
  const n = name.toLowerCase();
  if (FO4_MASTERS.some((m) => m.toLowerCase() === n)) return 0;
  if (/^fallout34(_\d+)?\.(esm|esl)$/.test(n)) return 1;
  if (/^falloutnv34(_\d+)?\.(esm|esl)$/.test(n)) return 2;
  if (n === 'xdi.esm') return 3;
  if (/^f34_/.test(n)) return 4; // community patches/plugins (F34_*)
  return 5; // converted + FO4-native mods
}

// Order plugins: category, then masters-before-dependents (topo), then
// ESM/ESL before ESP within a category, then name. `plugins` =
// [{ name, light, masters }]. Fallout4.esm itself is excluded from
// plugins.txt (implicit master); DLC masters are kept.
function orderPlugins(plugins) {
  const byName = new Map();
  plugins.forEach((p) => byName.set(p.name.toLowerCase(), p));
  const extRank = (p) => {
    const n = p.name.toLowerCase();
    if (n.endsWith('.esm')) return 0;
    if (n.endsWith('.esl') || p.light) return 1;
    return 2;
  };
  const sorted = [...plugins].sort((a, b) => {
    const ca = pluginCategory(a.name); const cb = pluginCategory(b.name);
    if (ca !== cb) return ca - cb;
    if (ca === 5) {
      // Converted FO3/FNV first, cross-game patches next, FO4-native last.
      const rank = (p) => (p.origin === 'fo3' || p.origin === 'fnv') ? 0
        : p.origin === 'f34' ? 1 : 2;
      if (rank(a) !== rank(b)) return rank(a) - rank(b);
    }
    const ea = extRank(a); const eb = extRank(b);
    if (ea !== eb) return ea - eb;
    return a.name.localeCompare(b.name);
  });
  // Stable topo pass: repeatedly move any plugin whose master appears
  // after it to just after that master. Bounded iterations; cycles keep
  // category order (broken plugins are the to fix — warn upstream).
  const result = [...sorted];
  for (let iter = 0; iter < result.length * 2; iter += 1) {
    let moved = false;
    for (let i = 0; i < result.length; i += 1) {
      const p = result[i];
      (p.masters || []).forEach((master) => {
        const mi = result.findIndex((q) => q.name.toLowerCase() === master.toLowerCase());
        if (mi > i) {
          result.splice(i, 1);
          result.splice(mi, 0, p);
          moved = true;
        }
      });
      if (moved) break;
    }
    if (!moved) break;
  }
  return result
    .map((p) => p.name)
    .filter((name) => name.toLowerCase() !== 'fallout4.esm');
}

const PROFILE_FILE_HEADER = '# Automatically generated by Vortex';
function renderPluginsTxt(orderedNames) {
  const lines = (orderedNames || [])
    .filter((name) => name
      && String(name).toLowerCase() !== 'fallout4.esm')
    .map((name) => `*${name}`);
  return `${PROFILE_FILE_HEADER}\r\n${lines.join('\r\n')}`
    + `${lines.length ? '\r\n' : ''}`;
}

// ---------------------------------------------------------------------------
// File-Based Load Order (v0.3.8, approved. Vortex's
// native Plugins tab is closed to a fallout34 game id (hardcoded
// gamebryo table; PLUGINS-TAB-RESEARCH.md), so the sanctioned
// registerLoadOrder framework provides the Load order tab in the same
// slot. Entries are plugin FILES in the dedicated copy's Data folder:
// DLC + Fallout34/NV34 splits locked at top, XDI, F34_* patches in
// installer-log seed order, converted FO3/FNV plugins mapped to the
// original mod entry, and FO4-native plugins. Original FO3/FNV
// plugins never appear: they are never deployed to FO4 Data.
// ---------------------------------------------------------------------------
const ORIGIN_LABELS = {
  fo3: 'Fallout 3',
  fnv: 'Fallout New Vegas',
  fo4: 'Fallout 4',
  f34: 'Fallout 34',
};
function originLabel(origin) {
  return ORIGIN_LABELS[origin] || ORIGIN_LABELS.fo4;
}
function isLockedPlugin(name) {
  const category = pluginCategory(name);
  return category === 0 || category === 1 || category === 2;
}
// Deterministic locked sequence: DLC in FO4_MASTERS order, then
// Fallout34 splits, then FalloutNV34 splits (numeric suffix order).
function lockedPluginRank(name) {
  const n = String(name || '').toLowerCase();
  const dlc = FO4_MASTERS.findIndex((m) => m.toLowerCase() === n);
  if (dlc >= 0) return dlc;
  let m = n.match(/^fallout34(?:_(\d+))?\.(?:esm|esl)$/);
  if (m) return 100 + Number(m[1] || 0);
  m = n.match(/^falloutnv34(?:_(\d+))?\.(?:esm|esl)$/);
  if (m) return 200 + Number(m[1] || 0);
  return 1000;
}
// Seed order: existing category/topo order, with the installer log's
// authoritative order spliced in after DLC masters (previous writer
// behaviour, extracted so deserialize/deploy/serialize share it).

// Master-before-dependent guarantee (v0.3.27, live testing post-conversion:
// F34_Settlements.esp category 4 seeded before its master
// WorkshopFramework.esm category 5, LOOT/userlist left it last, and
// validation then complained). Stable topological correction: Kahn
// with original-index priority, so only masters move earlier (just
// before their earliest dependent chain); everything else keeps its
// relative order. Cycles/missing masters keep original order (blocked
// machinery handles missing; cycles are broken plugins).
function enforceMasterOrderNames(names, plugins) {
  const list = [...(names || [])];
  const byLower = new Map((plugins || []).map((pl) => [
    String(pl.name).toLowerCase(), pl]));
  const indexOf = new Map(list.map((n, i) => [String(n).toLowerCase(), i]));
  const deps = new Map(list.map((n) => {
    const pl = byLower.get(String(n).toLowerCase());
    const masters = ((pl && pl.masters) || [])
      .map((m) => String(m).toLowerCase())
      .filter((m) => m !== 'fallout4.esm' && indexOf.has(m)
        && m !== String(n).toLowerCase());
    return [String(n).toLowerCase(), new Set(masters)];
  }));
  const done = new Set(); const out = [];
  while (out.length < list.length) {
    const ready = list.filter((n) => {
      const lower = String(n).toLowerCase();
      return !done.has(lower)
        && [...deps.get(lower)].every((m) => done.has(m));
    });
    if (!ready.length) break; // cycle: append rest in original order
    ready.sort((a, b) => indexOf.get(String(a).toLowerCase())
      - indexOf.get(String(b).toLowerCase()));
    const next = ready[0];
    done.add(String(next).toLowerCase()); out.push(next);
  }
  list.forEach((n) => {
    if (!done.has(String(n).toLowerCase())) out.push(n);
  });
  return out;
}
// Correct an FBLO entry list to the order serialize/deserialize will
// actually persist: dedupe, locked masters top+enabled in sequence,
// masters before dependents. Validate checks THIS, so Sort by Deploy
// Order / stale FBLO state cannot produce an error dialog for an
// order the extension immediately repairs (design decision, v0.3.26: console clean,
// stale 'Load order failed validation' dialog on deploy).
function correctLoadOrderEntries(entries, pluginsByName) {
  const seen = new Set(); const deduped = [];
  (entries || []).forEach((entry) => {
    const name = entry && (entry.name || entry.id);
    if (!name || String(name).toLowerCase() === 'fallout4.esm') return;
    const lower = String(name).toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    deduped.push(isLockedPlugin(name)
      ? { ...entry, enabled: true, locked: 'always' } : entry);
  });
  const locked = deduped.filter((e) => isLockedPlugin(e.name || e.id))
    .sort((a, b) => lockedPluginRank(a.name || a.id)
      - lockedPluginRank(b.name || b.id));
  const unlocked = deduped.filter((e) => !isLockedPlugin(e.name || e.id));
  const ordered = [...locked, ...unlocked];
  const plugins = ordered.map((entry) => {
    const name = entry.name || entry.id;
    const scanned = pluginsByName
      && pluginsByName[String(name).toLowerCase()];
    return { name, masters: (entry.data && entry.data.masters)
      || (scanned && scanned.masters) || [] };
  });
  const names = enforceMasterOrderNames(
    ordered.map((e) => e.name || e.id), plugins);
  const byLower = new Map(ordered.map((e) => [
    String(e.name || e.id).toLowerCase(), e]));
  return names.map((n) => byLower.get(String(n).toLowerCase()));
}
function seedPluginOrder(plugins, logOrder) {
  let ordered = orderPlugins(plugins || []);
  const seed = logOrder || [];
  if (seed.length) {
    const present = new Set(ordered.map((n) => n.toLowerCase()));
    const seeded = seed.filter((n) => present.has(String(n).toLowerCase()));
    const rest = ordered.filter(
      (n) => !seeded.some((x) => x.toLowerCase() === n.toLowerCase()));
    const dlc = rest.filter((n) => pluginCategory(n) === 0);
    const others = rest.filter((n) => pluginCategory(n) !== 0);
    ordered = [...dlc, ...seeded, ...others];
  }
  // Locked entries always lead, in locked sequence, whatever the log
  // or topo pass produced.
  const locked = ordered.filter(isLockedPlugin)
    .sort((a, b) => lockedPluginRank(a) - lockedPluginRank(b)
      || a.localeCompare(b));
  const unlocked = ordered.filter((n) => !isLockedPlugin(n));
  return enforceMasterOrderNames([...locked, ...unlocked], plugins || []);
}
function parsePluginsTxt(text) {
  return String(text || '').split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const enabled = line.startsWith('*');
      const name = (enabled ? line.slice(1) : line).trim();
      return { name, enabled };
    })
    .filter((entry) => /\.(esm|esp|esl)$/i.test(entry.name));
}
function renderPluginsTxtEntries(entries) {
  const lines = (entries || [])
    .filter((entry) => entry && entry.name
      && String(entry.name).toLowerCase() !== 'fallout4.esm')
    .map((entry) => `${entry.enabled === false ? '' : '*'}${entry.name}`);
  return `${PROFILE_FILE_HEADER}\r\n${lines.join('\r\n')}`
    + `${lines.length ? '\r\n' : ''}`;
}
function renderLoadOrderEntries(entries) {
  const seen = new Set(['fallout4.esm']);
  const names = ['Fallout4.esm'];
  (entries || []).forEach((entry) => {
    const name = entry && (entry.name || entry.id);
    if (!name || seen.has(String(name).toLowerCase())) return;
    seen.add(String(name).toLowerCase());
    names.push(name);
  });
  return `${PROFILE_FILE_HEADER}\r\n${names.join('\r\n')}\r\n`;
}
// Build FBLO entries from scanned Data plugins. Stored user order
// wins; installer-log/seed order is only the starting point and the
// insertion guide for newly appearing plugins (converted after
// patches, FO4-native after, per seed categories). Vanished plugins
// drop out. Locked entries are forced to the top, enabled.
function buildLoadOrderEntries(input) {
  const opts = input || {};
  const plugins = (opts.plugins || [])
    .filter((plugin) => plugin && plugin.name
      && String(plugin.name).toLowerCase() !== 'fallout4.esm');
  const byLower = new Map(plugins.map((plugin) => [
    String(plugin.name).toLowerCase(), plugin,
  ]));
  const seed = seedPluginOrder(plugins, opts.logOrder || []);
  const seedIndex = new Map(seed.map((name, index) => [
    name.toLowerCase(), index,
  ]));
  const stored = (opts.storedOrder || [])
    .map((entry) => (typeof entry === 'string'
      ? { name: entry, enabled: true }
      : { name: entry && (entry.name || entry.id),
        enabled: !entry || entry.enabled !== false }))
    .filter((entry) => entry.name && byLower.has(entry.name.toLowerCase()));
  const current = (opts.currentOrder || [])
    .map((entry) => (typeof entry === 'string'
      ? { name: entry, enabled: true }
      : { name: entry && (entry.name || entry.id),
        enabled: !entry || entry.enabled !== false }))
    .filter((entry) => entry.name && byLower.has(entry.name.toLowerCase()));
  const enabledByLower = new Map();
  current.forEach((entry) => enabledByLower.set(
    entry.name.toLowerCase(), entry.enabled));
  stored.forEach((entry) => enabledByLower.set(
    entry.name.toLowerCase(), entry.enabled));

  const lockedNames = seed.filter(isLockedPlugin);
  const lockedSet = new Set(lockedNames.map((n) => n.toLowerCase()));
  const orderedUnlocked = [];
  const seen = new Set();
  const pushUnlocked = (name) => {
    const plugin = byLower.get(String(name).toLowerCase());
    if (!plugin) return;
    const lower = plugin.name.toLowerCase();
    if (lockedSet.has(lower) || seen.has(lower)) return;
    seen.add(lower);
    orderedUnlocked.push(plugin.name);
  };
  // User order first (stored), then current plugins.txt order for
  // anything the user has not explicitly ordered, then seed-guided
  // insertion for genuinely new plugins.
  stored.forEach((entry) => pushUnlocked(entry.name));
  current.forEach((entry) => pushUnlocked(entry.name));
  seed.filter((name) => !lockedSet.has(name.toLowerCase()))
    .forEach((name) => {
      const lower = name.toLowerCase();
      if (seen.has(lower)) return;
      const mySeed = seedIndex.get(lower);
      let insertAt = orderedUnlocked.length;
      for (let i = 0; i < orderedUnlocked.length; i += 1) {
        if (seedIndex.get(orderedUnlocked[i].toLowerCase()) > mySeed) {
          insertAt = i;
          break;
        }
      }
      seen.add(lower);
      orderedUnlocked.splice(insertAt, 0, byLower.get(lower).name);
    });

  const blockedSet = new Set((opts.blockedPlugins || [])
    .map((n) => String(n).toLowerCase()));
  return enforceMasterOrderNames(
    [...lockedNames, ...orderedUnlocked], plugins).map((name) => {
    const plugin = byLower.get(name.toLowerCase());
    const locked = isLockedPlugin(name);
    const blocked = !locked && blockedSet.has(name.toLowerCase());
    const origin = plugin.origin || (locked || pluginCategory(name) === 4
      ? 'f34' : 'fo4');
    return {
      id: plugin.name,
      name: plugin.name,
      // Blocked (missing master, v0.3.9): forced disabled in
      // plugins.txt whatever the stored toggle says, until the
      // master is installed and the block clears.
      enabled: locked ? true
        : blocked ? false
          : enabledByLower.has(name.toLowerCase())
            ? enabledByLower.get(name.toLowerCase()) : true,
      locked: locked ? 'always' : false,
      ...(plugin.modId ? { modId: plugin.modId } : {}),
      data: {
        pluginName: plugin.name,
        origin,
        originLabel: originLabel(origin),
        category: pluginCategory(name),
        light: !!plugin.light,
        masters: [...(plugin.masters || [])],
        ...(blocked ? { blockedMissingMaster: true } : {}),
      },
    };
  });
}
// Validate an FBLO order. `locked` is render-only in Vortex, so
// position/enabled rules are enforced here with visible reasons.
// Structural problems only (duplicates, locked sequence, master
// after dependent): Vortex turns any invalid result into a
// "Load order failed validation" error notification (FBLO util
// errorHandler), so missing/disabled masters must NOT be reported
// here — they are handled by blocked-plugin state, the missing-
// master notification and Fallout 34 tab rows (v0.3.16, the
// v0.3.15 video: a test FO4 mod missing SS2 produced
// that error). Returns undefined when valid, else
// { invalid: [{ id, reason }] }.
function validateLoadOrderEntries(prev, current, pluginsByName) {
  const entries = correctLoadOrderEntries(current || [], pluginsByName);
  const reasons = new Map();
  const addReason = (entry, reason) => {
    const id = entry && (entry.id || entry.name);
    if (!id) return;
    if (!reasons.has(id)) reasons.set(id, []);
    if (!reasons.get(id).includes(reason)) reasons.get(id).push(reason);
  };
  const byLower = new Map();
  entries.forEach((entry, index) => {
    const name = entry && (entry.name || entry.id);
    if (!name) return;
    const lower = String(name).toLowerCase();
    if (byLower.has(lower)) {
      addReason(entry, `${name} appears more than once in the load order.`);
    } else {
      byLower.set(lower, { entry, index });
    }
  });
  const lockedEntries = entries.filter((entry) => entry
    && isLockedPlugin(entry.name || entry.id));
  const expectedLocked = [...lockedEntries]
    .sort((a, b) => lockedPluginRank(a.name || a.id)
      - lockedPluginRank(b.name || b.id));
  lockedEntries.forEach((entry, lockedIndex) => {
    const name = entry.name || entry.id;
    const index = entries.indexOf(entry);
    if (entry.enabled === false) {
      addReason(entry,
        `${name} is a locked Fallout 34 master and must stay enabled.`);
    }
    if (index !== lockedIndex) {
      addReason(entry,
        `${name} is locked at the top of the load order and cannot be moved.`);
    }
    if (expectedLocked[lockedIndex] !== entry) {
      addReason(entry,
        `${name} must stay in the locked master sequence `
        + '(DLC, Fallout34, then FalloutNV34).');
    }
  });
  const pluginInfo = (entry) => {
    const name = entry && (entry.name || entry.id);
    const scanned = pluginsByName
      && pluginsByName[String(name || '').toLowerCase()];
    return {
      masters: (entry && entry.data && entry.data.masters)
        || (scanned && scanned.masters) || [],
    };
  };
  entries.forEach((entry, index) => {
    if (!entry || entry.enabled === false) return;
    const name = entry.name || entry.id;
    pluginInfo(entry).masters.forEach((master) => {
      if (String(master).toLowerCase() === 'fallout4.esm') return;
      const found = byLower.get(String(master).toLowerCase());
      // Missing/disabled master: not an FBLO validation error (see
      // header). Blocked-plugin machinery disables the dependent
      // in plugins.txt and explains it; validate stays structural.
      if (found && found.entry.enabled !== false && found.index > index) {
        addReason(entry,
          `${name} must load after its master ${master}.`);
      }
    });
  });
  if (!reasons.size) return undefined;
  return {
    invalid: [...reasons.entries()].map(([id, list]) => ({
      id, reason: list.join(' '),
    })),
  };
}
function normalizeStoredLoadOrder(entries) {
  return (entries || [])
    .filter((entry) => entry && (entry.name || entry.id)
      && String(entry.name || entry.id).toLowerCase() !== 'fallout4.esm')
    .map((entry) => ({
      name: entry.name || entry.id,
      enabled: isLockedPlugin(entry.name || entry.id)
        ? true : entry.enabled !== false,
    }));
}
const LOAD_ORDER_USAGE_INSTRUCTIONS = [
  'Drag plugins to change the order Fallout 34 loads them in. '
    + 'Fallout 3, Fallout New Vegas and Fallout 4 mods share this one '
    + 'list: converted plugins appear under their converted file names '
    + 'and belong to the original mod in the Mods tab. Original '
    + 'Fallout 3 / New Vegas plugins never appear here because they are '
    + 'never deployed to Fallout 4.',
  'LOOT sorts this list as Fallout 4, because converted plugins are '
    + 'Fallout 4 plugins. The first sort for a profile is fed the '
    + 'installer load order as its starting/default order; after that, '
    + 'the current order is fed back to LOOT and LOOT handles the rest. '
    + 'With "Sort load order with LOOT after deploying" on (Fallout 34 '
    + 'page), deploying or clicking Play re-sorts automatically, so a '
    + 'manual drag lasts only until the next deploy/Play. Turn it off '
    + 'to preserve a manual order; "Sort with LOOT" on the Fallout 34 '
    + 'page still sorts on demand.',
  'DLC masters and the Fallout34 / FalloutNV34 masters are locked at '
    + 'the top. A plugin must load after its masters. A plugin whose '
    + 'master is missing is blocked (disabled in plugins.txt) and '
    + 'explained on the Fallout 34 tab, not here.',
  'Unchecking a plugin only removes it from plugins.txt. It does not '
    + 'disable the mod: loose files from that mod still deploy, and '
    + 'same-named archives only load with their plugin. Disable the '
    + 'mod in the Mods tab to remove the whole mod.',
].join('\n\n');

// Archive layout normalisation for the registerInstaller (v0.3.21).
// Live failure: DC Interiors archive wraps everything in a single
// top folder ('DCInteriors_ComboEdition v2.9.2/...') with plugins at
// the wrapper root — deployed one level too deep into FO3 Data, so
// presence glob + converter never saw the plugin. Strip a single
// top-level wrapper folder when ALL files live under it and its
// contents look like a mod root: a Data/ subfolder, plugin/archive
// files at wrapper root, or known loose-file dirs at wrapper root.
// Already-correct archives (plugin/Data at root, multiple top
// folders, loose dir as the single top folder) are untouched apart
// from the long-standing leading Data/ strip. FOMOD archives never
// reach here (installer declines ModuleConfig.xml).
const LOOSE_DIRS = ['meshes', 'textures', 'sound', 'music', 'video',
  'scripts', 'interface', 'materials', 'shaders', 'f4se', 'nvse',
  'fose', 'mcm', 'config', 'strings', 'lodsettings', 'vis'];
function isF4seArchive(files) {
  const norm = (files || []).map((f) => String(f).replace(/\\/g, '/'));
  return norm.some((f) => /(^|\/)f4se_loader\.exe$/i.test(f))
    && norm.some((f) => /(^|\/)Data\/Scripts\/F4SE\.pex$/i.test(f));
}
function archiveWrapperFolder(normFiles) {
  const tops = new Set();
  normFiles.forEach((f) => {
    const parts = f.split('/').filter(Boolean);
    if (parts.length < 2) tops.add('');
    else tops.add(parts[0]);
  });
  if (tops.size !== 1) return '';
  const top = [...tops][0];
  if (!top) return '';
  const lower = top.toLowerCase();
  if (lower === 'data' || lower === 'fomod' || LOOSE_DIRS.includes(lower)) {
    return '';
  }
  const inner = normFiles.map((f) => f.slice(top.length + 1));
  const looksLikeModRoot = inner.some((f) => /^Data\//i.test(f))
    || inner.some((f) => /^[^/]+\.(esp|esm|esl|ba2|bsa)$/i.test(f))
    || inner.some((f) => LOOSE_DIRS.includes(
      (f.split('/')[0] || '').toLowerCase()) && f.includes('/'));
  return looksLikeModRoot ? top : '';
}
function normalizeArchiveFiles(files) {
  const entries = (files || [])
    .filter((f) => !String(f).endsWith('/') && !String(f).endsWith('\\'))
    .map((f) => ({ source: f, norm: String(f).replace(/\\/g, '/') }));
  const wrapper = archiveWrapperFolder(entries.map((e) => e.norm));
  // F4SE (v0.3.21): loader/DLLs belong in the game ROOT, scripts in
  // Data\Scripts. Preserve the Data/ prefix in staging and deploy
  // via f34-fo4-root (dedicated-copy root); stripping Data/ and
  // deploying to Data put f4se_loader.exe in Data, so the gate's
  // root check never cleared and 'Deploy needed' stuck.
  const f4se = isF4seArchive(entries.map((e) => e.norm));
  return entries.map((e) => {
    let rel = e.norm;
    if (wrapper && rel.startsWith(`${wrapper}/`)) {
      rel = rel.slice(wrapper.length + 1);
    }
    if (!f4se) {
      rel = rel.replace(/^[^/]+\/Data\//i, '').replace(/^Data\//i, '');
    }
    return { source: e.source, destination: rel.replace(/\//g, '\\') };
  }).filter((i) => i.destination.length > 0);
}

function isSupportedArchive(files, gameId) {
  if (gameId !== GAME_ID) return false;
  return files.some((f) => /\.(esp|esm|esl|ba2)$/i.test(f)
    || /(^|\/)Data\//i.test(f.replace(/\\/g, '/')));
}

// Mod-type deploy targets (v0.2.1 fixes from early live testing).
//
// Bug 1: the convert inbox used to live INSIDE the staging folder
// (<staging>\.f34-convert-inbox); Vortex's staging scan treated it as an
// unknown mod ("Mods changed on disk" dialog). Holding/inbox folders now
// live OUTSIDE staging: siblings of the staging folder under
// <staging parent>\.fallout34\, or under the work-folder setting when set.
// Bug 2: source mod types returned '' when the FO3/FNV path setting was
// unset, producing Vortex's "Deployment target unknown" dialog. They now
// return a per-type holding folder instead: mods deploy harmlessly there
// until the real path is configured, then the next deployment moves them
// to the real Data folder. Setup validation still warns the path is unset.
//
// path.win32 throughout: targets are Windows paths, and it keeps the
// resolver deterministic in the Node test harness on any OS.
const winPath = path.win32;

function isPathInside(child, parent) {
  if (!child || !parent) return false;
  const rel = winPath.relative(
    winPath.resolve(parent), winPath.resolve(child));
  return rel !== '' && !rel.startsWith('..') && !winPath.isAbsolute(rel);
}

// Pure: resolve every mod-type target from settings + staging path.
// Guarantees: no result is empty/undefined, and no holding/inbox result
// is inside the staging folder.
function resolveModTypePaths(settings, stagingPath, tmpDir) {
  const s = settings || {};
  let holdingRoot = '';
  if (s.workFolder) {
    holdingRoot = winPath.join(s.workFolder, 'vortex-holding');
  }
  if (!holdingRoot || (stagingPath && isPathInside(holdingRoot, stagingPath))) {
    holdingRoot = stagingPath
      ? winPath.join(winPath.dirname(stagingPath), '.fallout34')
      : winPath.join(tmpDir || 'C:\\Windows\\Temp', 'fallout34-vortex');
  }
  const convertInbox = winPath.join(holdingRoot, 'convert-inbox');
  const fo3Holding = winPath.join(holdingRoot, 'fo3-source-holding');
  const fnvHolding = winPath.join(holdingRoot, 'fnv-source-holding');
  return {
    holdingRoot,
    convertInbox,
    fo3Holding,
    fnvHolding,
    fo3Source: s.fo3Path ? winPath.join(s.fo3Path, 'Data') : fo3Holding,
    fnvSource: s.fnvPath ? winPath.join(s.fnvPath, 'Data') : fnvHolding,
  };
}

// Address Library bin filenames from a directory listing (pure, for the
// NG version warning: report which bins ARE present, e.g.
// version-1-11-240-0.bin on an Anniversary-era install).
function addressLibraryBinsFromListing(entries) {
  return (entries || [])
    .filter((f) => /^version-.*\.bin$/i.test(f))
    .sort();
}

// Open an external URL the way bundled extensions do (util.opn, e.g.
// game-oni / feedback extensions). Guarded: older Vortex builds always
// had it, but never let a missing helper break a click.
function openExternal(url) {
  try {
    if (util && typeof util.opn === 'function') {
      const result = util.opn(url);
      if (result && typeof result.catch === 'function') result.catch(() => {});
      return true;
    }
  } catch (err) {
    log('warn', 'fallout34: util.opn failed', { url, err });
  }
  return false;
}

function openNexusPage(pageKey) {
  const page = NEXUS_PAGES[pageKey];
  return page ? openExternal(page.url) : false;
}

function openFallout34Page(api) {
  try {
    api.events.emit('show-main-page', F34_PAGE_ID);
  } catch (err) {
    log('warn', 'fallout34: show-main-page failed', err);
  }
}

// The dependency surface (v0.3.3). Vortex's native missing-requirements
// Health Check only sees Nexus-author-declared requirements keyed by
// mod_uid (health_check/checks/modRequirementsCheck.ts) — a locally
// created base mod has none, so our Health Check fix and summary
// notification open this dialog instead: one Install button driving
// Vortex's own install-dependencies browse flow, plus a button per
// missing mod opening its exact Nexus page.
function baseModExists(api) {
  const mods = (((api.getState().persistent || {}).mods || {})[GAME_ID]) || {};
  return !!mods[BASE_MOD_ID];
}

// Install flow for missing FO4 dependencies. Once the base mod exists
// (post-conversion) Vortex's install-dependencies reads its rules.
// Before that (late base mod, v0.3.4) there is no carrier mod, so use
// the same primitive downloadHint browse mode uses under the hood
// (mod_management/util/dependencies.ts): sequential
// emitAndAwait('browse-for-download', url, instruction, true), which
// captures the download the user picks; download routing lands it in
// the Fallout 34 profile. Fallback: open the files tab externally.
async function installMissingDependencies(api, missing) {
  // Disabled / deploy-needed rows need enable+deploy, not another
  // download; only missing and wrong-variant rows are fetched.
  const fo4Missing = missing.filter((e) => e.kind === 'fo4'
    && (!e.state || e.state === 'missing'
      || e.state === 'wrong-variant'));
  if (baseModExists(api)) {
    const profile = activeFallout34Profile(api);
    api.events.emit('install-dependencies',
      profile && profile.id, GAME_ID, [BASE_MOD_ID]);
    return { mode: 'install-dependencies', count: fo4Missing.length };
  }
  let browsed = 0;
  for (const entry of fo4Missing) {
    const instruction = `Download ${entry.name} — required by Fallout 34 `
      + `(installer). Detected game version: ${entry.runtimeLabel || 'undetected'}. `
      + `Required version: ${entry.version}.`
      + (entry.fileHint ? ` Pick: ${entry.fileHint}.` : '')
      + (entry.note ? ` Note: ${entry.note}.` : '');
    try {
      if (typeof api.emitAndAwait !== 'function') throw new Error('no emitAndAwait');
      // eslint-disable-next-line no-await-in-loop
      await api.emitAndAwait('browse-for-download', entry.url, instruction, true);
      browsed += 1;
    } catch (err) {
      log('warn', 'fallout34: browse-for-download failed; opening externally',
        { mod: entry.name, err: err && err.message });
      openExternal(entry.url);
    }
  }
  return { mode: 'browse-for-download', count: browsed };
}

function showRequiredModsDialog(api) {
  const entries = dependencyEntries(api);
  const missing = entries.filter((e) => e.missing);
  const lines = [];
  if (missing.length === 0) {
    lines.push('All required mods are present.');
  } else {
    lines.push(`Detected game version: ${missing[0].runtimeLabel || 'undetected'}. `
      + 'Missing prerequisites (each name opens its Nexus files '
      + 'tab at the exact file version for your detected game version; '
      + 'Install missing mods downloads them through Vortex):');
    missing.forEach((e) => {
      lines.push(`• ${e.name} — ${e.statusLabel || 'Missing'} `
        + `— required by ${e.requiredBy}`);
      if (e.detail) lines.push(`    ${e.detail}`);
      lines.push(`    Required version: ${e.version}`
        + (e.note ? ` (${e.note})` : ''));
      if (e.fileHint) lines.push(`    File: ${e.fileHint}`);
      lines.push(`    ${e.url}`);
      if (e.extraUrl) {
        lines.push(`    ${e.extraLabel}: ${e.extraUrl}`);
      }
    });
  }
  const dialogActions = [];
  if (missing.some((e) => e.kind === 'fo4')) {
    dialogActions.push({
      label: 'Install missing mods',
      action: () => { installMissingDependencies(api, missing); },
    });
  }
  missing.forEach((e) => {
    dialogActions.push({
      label: e.name,
      action: () => { openExternal(e.url); },
    });
    if (e.extraUrl) {
      dialogActions.push({
        label: `${e.name}: Old-Gen Replacers`,
        action: () => { openExternal(e.extraUrl); },
      });
    }
  });
  dialogActions.push({ label: 'Close' });
  api.showDialog('info', 'Fallout 34 — required mods',
    { text: lines.join('\n') }, dialogActions);
}

// ---------------------------------------------------------------------------
// Setup validation + NG version check. Warns, never hard-blocks.
// ---------------------------------------------------------------------------
function fileExists(filePath) {
  return fs.statAsync(filePath).then(() => true).catch(() => false);
}

async function checkFolder(label, folder, requiredFiles, problems) {
  if (!folder) {
    problems.push(`${label} folder is not set (Fallout 34 page in the left menu).`);
    return false;
  }
  const present = await Promise.all(requiredFiles.map(
    (rel) => fileExists(path.join(folder, rel))));
  let ok = true;
  requiredFiles.forEach((rel, i) => {
    if (!present[i]) {
      problems.push(`${label}: missing ${rel} in ${folder}`);
      ok = false;
    }
  });
  return ok;
}

// NG check: exe version via Vortex-shipped 'exe-version' if available,
// else Address Library NG bin presence. Returns { ok, detail }. Detail
// lists the Address Library bins actually present (e.g.
// version-1-11-240-0.bin on an Anniversary-era copy, first live test
// so the warning says what IS there, not just what's missing.
async function listAddressLibraryBins(fo4Path) {
  try {
    const entries = await fs.readdirAsync(
      path.join(fo4Path, 'Data', 'F4SE', 'Plugins'));
    return addressLibraryBinsFromListing(entries);
  } catch (err) {
    return [];
  }
}

// Central detection (v0.3.5): Fallout4.exe version via Vortex's
// 'exe-version', falling back to a lone Address Library bin filename
// (version-1-11-240-0.bin) when the exe version is unreadable —
// multiple bins (All-in-One) are ambiguous and infer nothing.
// Cached per dedicated-copy path + exe mtime; cleared on
// gamemode-activated and whenever the path/mtime changes, so a
// settings/path change or a game update re-detects.
let runtimeCache = null;
function clearRuntimeCache() { runtimeCache = null; }
function readExeVersion(exePath) {
  try {
    // eslint-disable-next-line global-require
    const exeVersion = require('exe-version');
    const get = exeVersion.getProductVersion || exeVersion.getFileVersion
      || exeVersion.default;
    return get ? get(exePath) : null;
  } catch (err) {
    return null;
  }
}
function detectFo4Runtime(fo4Path, opts) {
  const o = opts || {};
  if (!fo4Path) {
    return { ...classifyRuntime(null), source: 'none', path: '' };
  }
  let mtimeMs = null;
  try {
    mtimeMs = (o.statSync || nodeFs.statSync)(
      path.join(fo4Path, 'Fallout4.exe')).mtimeMs;
  } catch (err) { mtimeMs = null; }
  if (!o.noCache && runtimeCache && runtimeCache.path === fo4Path
    && runtimeCache.mtimeMs === mtimeMs) {
    return runtimeCache.result;
  }
  const readVersion = o.readVersion || readExeVersion;
  let version = normalizeFo4Version(
    readVersion(path.join(fo4Path, 'Fallout4.exe')));
  let source = version ? 'exe' : 'none';
  if (!version) {
    let bins = o.addressLibraryBins;
    if (!bins) {
      try {
        bins = addressLibraryBinsFromListing(nodeFs.readdirSync(
          path.join(fo4Path, 'Data', 'F4SE', 'Plugins')));
      } catch (err) { bins = []; }
    }
    if (bins.length === 1) {
      const m = bins[0].match(/^version-(\d+)-(\d+)-(\d+)-\d+\.bin$/i);
      if (m) {
        version = `${m[1]}.${m[2]}.${m[3]}`;
        source = 'address-library-bin';
      }
    }
  }
  const result = { ...classifyRuntime(version), source, path: fo4Path };
  if (!o.noCache) runtimeCache = { path: fo4Path, mtimeMs, result };
  return result;
}
function getFo4Version(fo4Path) {
  return detectFo4Runtime(fo4Path).version;
}

// Live precondition gate: sync fs checks (a handful of files) + exe
// version / Address Library bins from the dedicated copy.
function conversionPreconditions(settings, api) {
  const s = settings || {};
  let bins = [];
  let rootEntries = [];
  if (s.dedicatedFo4Path) {
    try {
      bins = addressLibraryBinsFromListing(nodeFs.readdirSync(
        path.join(s.dedicatedFo4Path, 'Data', 'F4SE', 'Plugins')));
    } catch (err) { bins = []; }
    try {
      rootEntries = nodeFs.readdirSync(s.dedicatedFo4Path);
    } catch (err) { rootEntries = []; }
  }
  // With an api, the gate also requires installer-blocking
  // dependencies to be installed+enabled in the Fallout 34
  // profile (v0.3.18); without one it is the file-only check
  // dependencyEntries uses to report filesInDedicatedCopy.
  let managedDependencyKeys;
  if (api) {
    try {
      const mods = (((api.getState().persistent || {}).mods || {})
        [GAME_ID]) || {};
      const states = requiredModProfileStates(
        mods, activeFallout34Profile(api), {
          stagingPath: stagingPath(api),
          exists: (f) => {
            try { return nodeFs.existsSync(f); } catch (err) { return false; }
          },
        });
      managedDependencyKeys = REQUIRED_FO4_MODS
        .filter((m) => m.installerBlocking
          && states[m.key].installed && states[m.key].enabled)
        .map((m) => m.key);
    } catch (err) { managedDependencyKeys = undefined; }
  }
  return checkConversionPreconditions(
    s,
    (filePath) => {
      try { return nodeFs.existsSync(filePath); } catch (err) { return false; }
    },
    {
      fo4Version: getFo4Version(s.dedicatedFo4Path),
      addressLibraryBins: bins,
      rootEntries,
      managedDependencyKeys,
    });
}

async function checkNextGen(fo4Path) {
  const runtime = detectFo4Runtime(fo4Path);
  const version = runtime.version;
  const bins = await listAddressLibraryBins(fo4Path);
  const binsNote = bins.length > 0
    ? ` Address Library bins present: ${bins.join(', ')}.`
    : ' No Address Library version-*.bin files found in Data\\F4SE\\Plugins.';
  if (version) {
    const v = String(version).trim();
    const wantedBin = addressLibraryBinForVersion(v);
    const binNote = wantedBin && bins.length && !bins.includes(wantedBin)
      ? ` Address Library needs ${wantedBin} for this version.`
      : '';
    return runtime.supported
      ? { ok: true, detail: `Detected game version: ${runtime.label} (supported runtime).${binsNote}${binNote}` }
      : { ok: false, detail: `Detected game version: ${runtime.label}; supported runtimes are 1.10.163 / 1.10.984 / 1.11.x.${binsNote}` };
  }
  const anyBin = bins.length > 0;
  return anyBin
    ? { ok: true, detail: `Detected game version: undetected (exe version unreadable); Address Library present.${binsNote}` }
    : { ok: false, detail: `Detected game version: undetected. Could not confirm a supported runtime (1.10.163 / 1.10.984 / 1.11.x): exe version unreadable.${binsNote}` };
}

// Categorised setup issues (v0.2.2). live testing: one giant warning
// notification listing ~14 missing mods + version warning is not how
// Vortex presents problems — Health Check does. Issues are collected
// per category and presented as registered health checks when the API
// exists, else as separate concise notifications with action buttons.
// Warn-never-block throughout.
// Required mods are Vortex-native 'requires' rules on the Fallout 34
// base mod (design decision. BUT testing showed Health Check
// passing with none installed: Vortex 2.10's native missing-requirements
// check is driven by Nexus file-level requirements keyed to a mod's
// Nexus identity (mod_uid), which a locally-created base mod does not
// have, and local IModRules are not consumed by it. So the rules stay
// (mod-list dependency prompts / future Vortex), and a registered
// health check ALSO reports missing required mods — concise, in Health
// Check, not a wall-of-text notification.
const ISSUE_CATEGORIES = {
  paths: {
    title: 'Fallout 34: game/installer folders not set up',
    healthName: 'Fallout 34 folders configured',
    healthDescription: 'Dedicated Fallout 4, Fallout 3, New Vegas and '
      + 'installer folders are set and contain the expected files.',
    fixLabel: 'Open Fallout 34 page',
  },
  version: {
    title: 'Fallout 34: unsupported Fallout 4 version',
    healthName: 'Fallout 34: supported Fallout 4 version',
    healthDescription: 'The dedicated copy is a supported runtime '
      + '(1.10.163 / 1.10.984 / 1.11.x).',
    fixLabel: 'Open Fallout 34 page',
  },
  knownBad: {
    title: 'Fallout 34: known problem mods present',
    healthName: 'Fallout 34: no known problem mods',
    healthDescription: 'No mods the installer flags as breaking '
      + 'conversion (e.g. Faster Archives, TTW in New Vegas).',
    fixLabel: 'Open Fallout 34 page',
  },
  dependencies: {
    title: 'Fallout 34: required mods missing',
    healthName: 'Fallout 34 required mods installed',
    healthDescription: 'All of Cobalt\'s required Fallout 4 mods (F4SE, '
      + 'Address Library, Backpacks, Buffout/Addictol, XDI, FallUI - '
      + 'Inventory, High FPS Physics Fix, LevelUpMenuEx, MCM, SSR Fixes, '
      + 'Workshop Framework) are installed; fix opens per-mod Nexus links.',
    fixLabel: 'Install required mods',
  },
  conversions: {
    title: 'Fallout 34: mods waiting to convert',
    healthName: 'Fallout 34 conversions up to date',
    healthDescription: 'Base games converted and every enabled '
      + 'Fallout 3 / New Vegas mod converted for the current installer.',
    fixLabel: 'Convert now',
  },
  masters: {
    title: 'Fallout 34: missing masters',
    healthName: 'Fallout 34 masters installed',
    healthDescription: 'Every enabled Fallout 3 / New Vegas mod '
      + 'has its masters installed and enabled before conversion; '
      + 'The Fallout 34 tab and Conversion tab list each missing master.',
    fixLabel: 'Show Conversion tab',
  },
  installerUpdate: {
    title: 'Fallout 34 installer updated',
    healthName: 'Fallout 34 installer up to date',
    healthDescription: 'The installer in the configured folder matches '
      + 'the version used for the last successful base conversion. '
      + 'Remote Discord update detection is not available: Cobalt '
      + 'publishes no public version endpoint (DESIGN §18).',
    fixLabel: 'Convert now',
  },
};

async function collectSetupIssues(api, discovery, opts) {
  const o = opts || {};
  if (!o.fresh) {
    const key = healthStateFingerprint(
      api, `setup:${(discovery && discovery.path) || ''}`);
    const hit = healthSnapshotHit('setup', key, o.nowMs);
    if (hit) return hit.value;
    // In-flight dedupe: 5 category health checks firing together
    // share ONE scan instead of queueing 5 synchronous scans.
    const promise = collectSetupIssuesUncached(api, discovery);
    healthSnapshotCache.setup = {
      key, at: o.nowMs === undefined ? Date.now() : o.nowMs,
      value: promise,
    };
    try {
      return await promise;
    } catch (err) {
      if (healthSnapshotCache.setup
        && healthSnapshotCache.setup.value === promise) {
        healthSnapshotCache.setup = null;
      }
      throw err;
    }
  }
  return collectSetupIssuesUncached(api, discovery);
}
async function collectSetupIssuesUncached(api, discovery) {
  perfStats.setupScans += 1;
  const settings = getSettings(api);
  const issues = { paths: [], version: [], knownBad: [], dependencies: [], conversions: [], masters: [], installerUpdate: [] };
  const fo4Path = (discovery && discovery.path) || settings.dedicatedFo4Path;
  if (fo4Path && fo4Path !== settings.dedicatedFo4Path) {
    setSetting(api, 'dedicatedFo4Path', fo4Path);
  }

  const folderChecks = [
    ['Dedicated Fallout 4', fo4Path,
      ['Fallout4.exe', 'Data\\Fallout4.esm']],
    ['Fallout 3', settings.fo3Path,
      ['Fallout3.exe', 'Data\\Fallout3.esm']],
    ['Fallout: New Vegas', settings.fnvPath,
      ['FalloutNV.exe', 'Data\\FalloutNV.esm']],
    ['Fallout 34 installer', settings.installerPath,
      ['Fallout34Setup.exe', 'payload\\app\\f34conv.exe']],
  ];
  const folderProblems = await Promise.all(folderChecks.map(
    async ([label, folder, required]) => {
      const problems = [];
      await checkFolder(label, folder, required, problems);
      return problems;
    }));
  folderProblems.forEach((problems) => issues.paths.push(...problems));

  if (fo4Path) {
    const ng = await checkNextGen(fo4Path);
    if (!ng.ok) issues.version.push(ng.detail);
  }

  const effectiveSettings = { ...settings, dedicatedFo4Path: fo4Path };
  // Per-mod dependency entries (v0.3.4): installer-blocking mods by
  // deployed files (precondition gate), the rest by profile presence,
  // source mods by plugin in source Data.
  const depEntries = dependencyEntries(api);
  depEntries.filter((e) => e.missing).forEach((e) => {
    issues.dependencies.push(
      `${e.name}${e.wrongVariant ? ' (wrong version installed)' : ''} `
      + `— required by ${e.requiredBy}; detected game version: `
      + `${e.runtimeLabel}; required version: ${e.version}`);
  });
  const updateState = installerUpdateState(api, effectiveSettings);
  if (updateState.status === 'update') {
    issues.installerUpdate.push(
      `Fallout 34 installer updated (${updateState.convertedVersion} `
      + `→ ${updateState.currentVersion}) — reconversion recommended. `
      + `Base games and ${updateState.staleModIds.length} converted `
      + 'mod(s) are stale. Convert now, or deploy/Play to convert '
      + 'automatically.');
  } else if (updateState.status === 'downgrade') {
    issues.installerUpdate.push(
      `Fallout 34 installer downgrade detected `
      + `(${updateState.convertedVersion} → ${updateState.currentVersion}). `
      + 'Automatic conversion is paused so newer converted files are '
      + 'not overwritten; use Convert now only if the downgrade is '
      + 'intentional.');
  }
  if (baseConversionPending(api, effectiveSettings)) {
    const gate = conversionPreconditions(effectiveSettings, api);
    if (!gate.ok) {
      // Waiting state, not a failure (v0.3.1): conversion starts once
      // the folders / required mods are in place. Dependency-rule
      // prompts on the Fallout 34 base mod are how the user fixes it.
      issues.conversions.push('Fallout 34 conversion waiting on '
        + (gate.missingDependencies.length
          ? `required mods (${gate.missingDependencies.join(', ')})`
          : (gate.deployNeededDependencies || []).length
            ? 'deployment (required mods installed and enabled; '
              + 'deploy once and conversion retries automatically)'
            : 'folder setup')
        + ' — install/deploy the missing dependencies, then deploy again.');
    } else {
      issues.conversions.push(updateState.status === 'update'
        ? 'Base games and converted mods are stale for installer '
          + `${updateState.currentVersion} — Convert now, or just deploy.`
        : 'Base games not converted yet — Convert now, or just deploy.');
    }
  }
  // Missing masters (v0.3.9): per-master Health Check entries are
  // registered dynamically; the category line feeds the one summary
  // notification / fallback presentation.
  try {
    const masterEntries = missingMasterEntries(api);
    ensureMissingMasterHealthChecks(api, masterEntries);
    masterEntries.forEach((e) => issues.masters.push(e.message));
  } catch (err) {
    log('warn', 'fallout34: missing-master setup check failed', err);
  }
  const roots = { fo4: fo4Path, fnv: settings.fnvPath };
  const knownBadHits = await Promise.all(KNOWN_BAD.map(async (bad) => {
    const root = roots[bad.game];
    return root && (await fileExists(path.join(root, bad.file)))
      ? bad.name : null;
  }));
  knownBadHits.forEach((name) => { if (name) issues.knownBad.push(name); });
  return { issues, fo4Path, dependencyEntries: depEntries };
}

// Pure: one concise notification spec per non-empty category (fallback
// presentation when registerHealthCheck is unavailable). Dependencies
// collapse to a count + names; never one giant cross-category list.
function issueNotifications(issues) {
  return Object.keys(ISSUE_CATEGORIES)
    .filter((cat) => (issues[cat] || []).length > 0)
    .map((cat) => {
      const items = issues[cat];
      return {
        id: `fallout34-issue-${cat}`,
        category: cat,
        type: 'warning',
        title: ISSUE_CATEGORIES[cat].title,
        message: items.join('\n'),
        fixLabel: ISSUE_CATEGORIES[cat].fixLabel,
        signature: `${cat}:${items.join('|')}`,
      };
    });
}

let healthChecksRegistered = false;
const notifiedSignatures = new Set();

// ONE summary notification for everything setup-related (v0.3.3: the
// first-manage produced four stacked notifications). Setup issues,
// conversion-waiting and Vortex's unfulfilled-rules all funnel here,
// deduped by signature; details live in Health Check, and the action
// opens the required-mods dialog when dependencies are the problem.
function sendSetupSummary(api, signature, message, withInstallAction, force) {
  if (!force && notifiedSignatures.has(signature)) return false;
  notifiedSignatures.add(signature);
  const notification = {
    id: 'fallout34-check-setup', type: 'warning',
    title: 'Fallout 34 setup',
    message,
  };
  if (withInstallAction) {
    notification.actions = [{
      title: 'Install required mods',
      action: (dismiss) => { dismiss(); showRequiredModsDialog(api); },
    }];
  }
  api.sendNotification(notification);
  return true;
}

function presentSetupIssues(api, issues, force) {
  const specs = issueNotifications(issues);
  if (specs.length === 0) {
    if (force) {
      api.sendNotification({
        id: 'fallout34-setup-ok', type: 'success',
        title: 'Fallout 34 setup looks good',
        message: 'Folders, version and known-problem checks all pass. '
          + 'Required mods are tracked as Vortex mod dependencies.',
      });
    }
    return;
  }
  log('warn', 'fallout34 setup issues', issues);
  if (healthChecksRegistered) {
    // Missing prerequisites get the missing-masters-style notification
    // (names + Health Check pointer, deduped by missing set); it is
    // the ONE notification even when other categories also have
    // problems. Otherwise the generic summary.
    const depEntries = dependencyEntries(api);
    if (depEntries.some((e) => e.missing)) {
      notifyMissingDependencies(api, depEntries, force);
      return;
    }
    notifyMissingDependencies(api, depEntries, false); // clears signature
    if ((issues.installerUpdate || []).length > 0) {
      notifyInstallerUpdate(api, getSettings(api), force);
      return;
    }
    const total = specs.reduce(
      (n, spec) => n + (issues[spec.category] || []).length, 0);
    const signature = specs.map((spec) => spec.signature).join(';;');
    sendSetupSummary(api, signature,
      `${total} problem(s) in ${specs.length} check(s) — `
        + 'see the Fallout 34 tab for details and fixes.',
      false, force);
    return;
  }
  specs.forEach((spec) => {
    if (!force && notifiedSignatures.has(spec.signature)) return;
    notifiedSignatures.add(spec.signature);
    api.sendNotification({
      id: spec.id,
      type: spec.type,
      title: spec.title,
      message: spec.message,
      actions: [{
        title: spec.fixLabel,
        action: (dismiss) => {
          dismiss();
          if (spec.category === 'masters') {
            showMainPage(api, F34_PROGRESS_PAGE_ID);
          } else if (spec.category === 'conversions' || spec.category === 'installerUpdate') {
            convertNow(api);
          } else if (spec.category === 'dependencies') showRequiredModsDialog(api);
          else openFallout34Page(api);
        },
      }],
    });
  });
}

async function prepareForModding(api, discovery, force) {
  // Late base mod (v0.3.4, design decision: no empty base mod in the list): the
  // base mod is NOT created at manage/activate/setup. It appears when
  // base conversion is about to run, containing real output, with
  // rules attached then. Pre-conversion dependency presentation is
  // Health Check (per-mod entries) + dialog + one notification.
  // Migration removes an empty base mod left by v0.3.3 or earlier.
  try {
    await removeEmptyBaseMod(api);
  } catch (err) {
    log('warn', 'fallout34: empty base mod migration failed', err);
  }
  if (force) invalidateHealthSnapshots();
  const { issues, fo4Path } = await collectSetupIssues(
    api, discovery, { fresh: !!force });
  if (fo4Path) {
    await fs.ensureDirWritableAsync(path.join(fo4Path, 'Data'));
  }
  markConversionsStale(api, installerUpdateState(api, getSettings(api)));
  presentSetupIssues(api, issues, !!force);
  return Promise.resolve();
}

// Health checks (registerHealthCheck, types/IHealthCheck.ts). Guarded:
// older Vortex without the API gets issueNotifications() instead.
function makeHealthChecks(api) {
  const checks = [];
  // One entry per required mod (v0.3.4, the missing-masters
  // requirement): IHealthCheckResult carries a single result, so
  // per-mod entries mean one registered check per dependency.
  // Category/severity match Vortex's native modRequirementsCheck
  // ('requirements' / warning). Fix opens the exact files tab.
  const depCheck = (key, name, requiredBy, versionText, urlFor) => ({
    id: `fallout34-dependency-${key}`,
    name: `Fallout 34: ${name}`,
    description: `Required by ${requiredBy}. ${versionText}`, 
    category: 'requirements',
    severity: 'warning',
    gameId: GAME_ID,
    triggers: ['game-changed', 'profile-changed', 'mods-changed',
      'settings-changed', 'manual'],
    check: async () => {
      const started = Date.now();
      const entry = dependencyEntries(api).find((e) => e.key === key);
      const ts = new Date();
      if (!entry || !entry.missing) {
        return {
          checkId: `fallout34-dependency-${key}`, status: 'passed',
          severity: 'info',
          message: entry
            ? `${entry.name} present for detected game version `
              + `${entry.runtimeLabel} (${entry.version}).`
            : `${name} present.`,
          executionTime: Date.now() - started, timestamp: ts,
        };
      }
      return {
        checkId: `fallout34-dependency-${key}`, status: 'warning',
        severity: 'warning',
        message: entry.wrongVariant
          ? `${entry.name} wrong version installed — required by `
            + `${entry.requiredBy}. Detected game version: `
            + `${entry.runtimeLabel}. Required version: ${entry.version}.`
          : `${entry.name} is missing — required by ${entry.requiredBy}. `
            + `Detected game version: ${entry.runtimeLabel}. `
            + `Required version: ${entry.version}.`,
        details: `${entry.detail}`
          + `\nDetected game version: ${entry.runtimeLabel}.`
          + (entry.fileHint ? `\nFile to get: ${entry.fileHint}.` : '')
          + (entry.note ? `\nNote: ${entry.note}.` : '')
          + `\nGet it here: ${entry.url}`
          + '\nUse Fix to open that files tab directly.',
        fixAvailable: true,
        executionTime: Date.now() - started, timestamp: ts,
      };
    },
    fix: async () => {
      const entry = dependencyEntries(api).find((e) => e.key === key);
      openExternal(entry ? entry.url : urlFor());
    },
  });
  REQUIRED_FO4_MODS.forEach((m) => {
    checks.push(depCheck(m.key, m.name, 'Fallout 34 (installer)',
      'Fix opens the exact file for your detected game version.',
      () => requiredModFileUrl(m,
        getFo4Version(getSettings(api).dedicatedFo4Path))));
  });
  REQUIRED_SOURCE_MODS.forEach((m) => {
    checks.push(depCheck(m.key, m.name,
      `Fallout 34 (installer) — consumed from your ${m.label} folder`,
      'Required version: latest. Install from within Fallout 34; '
        + 'deployment places it in the source Data folder.',
      () => sourceModFileUrl(m)));
  });

  // Category checks for the non-dependency problems (folders,
  // version, known-bad, conversions). Dependencies no longer lumped.
  Object.keys(ISSUE_CATEGORIES)
    .filter((category) => category !== 'dependencies'
      && category !== 'masters')
    .forEach((category) => {
      const spec = ISSUE_CATEGORIES[category];
      checks.push({
        id: `fallout34-${category}`,
        name: spec.healthName,
        description: spec.healthDescription,
        category: 'game',
        severity: category === 'paths' ? 'error' : 'warning',
        gameId: GAME_ID,
        triggers: ['game-changed', 'profile-changed', 'mods-changed',
          'settings-changed', 'manual'],
        check: async () => {
          const started = Date.now();
          const { issues } = await collectSetupIssues(api);
          const list = issues[category] || [];
          const ts = new Date();
          if (list.length === 0) {
            return {
              checkId: `fallout34-${category}`, status: 'passed',
              severity: 'info', message: 'OK.',
              executionTime: Date.now() - started, timestamp: ts,
            };
          }
          return {
            checkId: `fallout34-${category}`,
            status: category === 'paths' ? 'failed' : 'warning',
            severity: category === 'paths' ? 'error' : 'warning',
            message: list[0],
            details: list.join('\n'),
            fixAvailable: true,
            executionTime: Date.now() - started, timestamp: ts,
          };
        },
        fix: async () => {
          if (category === 'paths' || category === 'version'
            || category === 'knownBad') {
            api.events.emit('show-main-page', 'fallout34-page');
          } else if (category === 'conversions'
            || category === 'installerUpdate') {
            convertNow(api);
          }
        },
      });
    });
  return checks;
}
function holdingRoot(api) {
  let staging = '';
  try { staging = selectors.installPathForGame(api.getState(), GAME_ID) || ''; }
  catch (err) { staging = ''; }
  return resolveModTypePaths(getSettings(api), staging, os.tmpdir()).holdingRoot;
}
function stagingPath(api) {
  try { return selectors.installPathForGame(api.getState(), GAME_ID) || ''; }
  catch (err) { return ''; }
}
function baseModDir(api) {
  const staging = stagingPath(api);
  return staging ? path.join(staging, BASE_MOD_ID) : '';
}
function parseInstallerVersion(text) {
  const m = String(text || '').match(/(\d+(?:\.\d+){1,3})/);
  return m ? m[1] : '';
}
function compareInstallerVersions(a, b) {
  const pa = parseInstallerVersion(a).split('.').filter(Boolean).map(Number);
  const pb = parseInstallerVersion(b).split('.').filter(Boolean).map(Number);
  if (!pa.length || !pb.length) return null;
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}
let installerVersionCache = null;
function installerVersion(settings) {
  if (!settings || !settings.installerPath) return '';
  const versionFile = path.join(settings.installerPath, 'VERSION');
  const iniFile = path.join(settings.installerPath, 'installer.ini');
  const stamp = `${dirMtimeMs(versionFile)}|${dirMtimeMs(iniFile)}`;
  if (installerVersionCache
    && installerVersionCache.path === settings.installerPath
    && installerVersionCache.stamp === stamp) {
    return installerVersionCache.version;
  }
  const version = installerVersionUncached(settings);
  installerVersionCache = {
    path: settings.installerPath, stamp, version,
  };
  return version;
}
function installerVersionUncached(settings) {
  try {
    const version = parseInstallerVersion(nodeFs.readFileSync(
      path.join(settings.installerPath, 'VERSION'), 'utf8'));
    if (version) return version;
  } catch (err) { /* fall through to installer.ini */ }
  try {
    const ini = nodeFs.readFileSync(
      path.join(settings.installerPath, 'installer.ini'), 'utf8');
    const product = ini.match(/\[Product\]([\s\S]*?)(?:\n\[|$)/i);
    const versionLine = product && product[1].match(/^\s*Version\s*=\s*(.+)$/im);
    return parseInstallerVersion(versionLine && versionLine[1]);
  } catch (err) { return ''; }
}
function setPersistent(api, key, value) {
  api.store.dispatch({ type: ACT_SET_PERSISTENT, payload: { key, value } });
}

// Installer update detection (v0.3.7, ASAP ruling). Local only:
// Cobalt's public GitHub repo is README-only (no VERSION file, no
// version in README, commits are README edits) and the installer
// itself is Discord-distributed; Discord reading would need auth/a
// bot. No user tokens, self-bots or scraping — ever. DESIGN §18
// records the evidence and the ask for a public version endpoint.
function installerUpdateState(api, settings, currentVersionOverride) {
  const persistent = getPersistent(api);
  const records = persistent.conversionRecords || {};
  const base = records.base || {};
  const convertedVersion = parseInstallerVersion(
    persistent.lastConvertedInstallerVersion
      || (base.exitCode === 0 ? base.installerVersion : ''));
  const currentVersion = parseInstallerVersion(
    currentVersionOverride !== undefined
      ? currentVersionOverride : installerVersion(settings || getSettings(api)));
  const staleModIds = Object.keys(records).filter((id) => id !== 'base'
    && records[id] && records[id].installerVersion
    && compareInstallerVersions(records[id].installerVersion, currentVersion) !== 0);
  if (!currentVersion) {
    return { status: 'unknown', currentVersion, convertedVersion, staleModIds };
  }
  if (!convertedVersion) {
    return { status: 'no-conversion', currentVersion, convertedVersion, staleModIds };
  }
  const cmp = compareInstallerVersions(currentVersion, convertedVersion);
  return {
    status: cmp > 0 ? 'update' : cmp < 0 ? 'downgrade' : 'current',
    currentVersion, convertedVersion, staleModIds,
  };
}
function markConversionsStale(api, updateState) {
  if (!updateState
    || (updateState.status !== 'update' && updateState.status !== 'downgrade')) {
    return 0;
  }
  const records = { ...(getPersistent(api).conversionRecords || {}) };
  let changed = 0;
  Object.keys(records).forEach((id) => {
    const rec = records[id];
    if (!rec || !rec.installerVersion
      || compareInstallerVersions(rec.installerVersion,
        updateState.currentVersion) === 0) return;
    if (rec.stale && rec.staleForInstallerVersion === updateState.currentVersion) return;
    records[id] = {
      ...rec, stale: true,
      staleReason: `installer ${updateState.convertedVersion} → `
        + `${updateState.currentVersion}`,
      staleForInstallerVersion: updateState.currentVersion,
    };
    changed += 1;
  });
  if (changed) setPersistent(api, 'conversionRecords', records);
  return changed;
}
function notifyInstallerUpdate(api, settings, force) {
  const state = installerUpdateState(api, settings);
  if (state.status !== 'update' && state.status !== 'downgrade') {
    if (getPersistent(api).installerUpdateSignature) {
      setPersistent(api, 'installerUpdateSignature', '');
    }
    return state;
  }
  markConversionsStale(api, state);
  const signature = `${state.status}:${state.convertedVersion}->${state.currentVersion}`;
  if (!force && getPersistent(api).installerUpdateSignature === signature) {
    return state;
  }
  setPersistent(api, 'installerUpdateSignature', signature);
  api.sendNotification({
    id: 'fallout34-installer-update',
    type: 'warning',
    title: state.status === 'update'
      ? 'Fallout 34 installer updated' : 'Fallout 34 installer downgrade detected',
    message: state.status === 'update'
      ? `Installer ${state.convertedVersion} → ${state.currentVersion}. `
        + 'Reconversion recommended: base games and '
        + `${state.staleModIds.length} converted mod(s) are stale. `
        + 'See the Fallout 34 tab, Convert now, or deploy/Play.'
      : `Installer ${state.convertedVersion} → ${state.currentVersion}. `
        + 'Automatic conversion is paused so newer converted files are '
        + 'not overwritten. Convert now only if intentional.',
    actions: [{
      title: 'Convert now',
      action: (dismiss) => {
        dismiss();
        convertNow(api);
      },
    }],
  });
  return state;
}
function buildConvertCheckArgs(settings, pluginPaths, f34Dir) {
  return ['convert_mod.py', '--check', ...(pluginPaths || []),
    ...(f34Dir ? ['--f34', f34Dir] : [])];
}
function parseStaleConvertedCheck(text, pluginPaths) {
  const haystack = String(text || '').toLowerCase();
  return (pluginPaths || []).filter((pluginPath) => {
    const name = winPath.basename(String(pluginPath)).toLowerCase();
    return haystack.includes(name);
  });
}
async function runStaleConvertedCheck(api, settings, described) {
  const pluginPaths = [];
  (described || []).forEach((desc) => {
    const rec = (getPersistent(api).conversionRecords || {})[desc.id];
    (rec && rec.outputPlugins || []).forEach((name) => {
      pluginPaths.push(path.join(desc.dir, name));
    });
  });
  if (!pluginPaths.length || !settings.installerPath) return [];
  const exe = path.join(settings.installerPath, 'payload', 'app', 'f34conv.exe');
  try {
    const { code, tail } = await spawnAndWait(exe,
      buildConvertCheckArgs(settings, pluginPaths, baseModDir(api)),
      { cwd: settings.dedicatedFo4Path || settings.installerPath,
        env: buildConvertModEnv(settings, '') });
    const stale = parseStaleConvertedCheck(tail, pluginPaths);
    setPersistent(api, 'staleConvertedCheck', {
      checkedAt: new Date().toISOString(),
      installerVersion: installerVersion(settings),
      exitCode: code, stalePlugins: stale,
    });
    return stale;
  } catch (err) {
    log('warn', 'fallout34: convert_mod --check failed', err);
    return [];
  }
}

// Active profile for Fallout 34, however this Vortex exposes it.
function activeFallout34Profile(api) {
  const state = api.getState();
  const profiles = ((state.persistent || {}).profiles) || {};
  const candidates = [];
  try {
    if (selectors && typeof selectors.activeProfile === 'function') {
      const prof = selectors.activeProfile(state);
      if (prof) candidates.push(prof);
    }
  } catch (err) { /* selector shape differs */ }
  try {
    if (selectors && typeof selectors.lastActiveProfileForGame === 'function') {
      const id = selectors.lastActiveProfileForGame(state, GAME_ID);
      if (id && profiles[id]) candidates.push(profiles[id]);
    }
  } catch (err) { /* selector shape differs */ }
  const settingsProfiles = (((state.settings || {}).profiles) || {});
  const activeId = settingsProfiles.activeProfileId
    || ((settingsProfiles.lastActiveProfile || {})[GAME_ID]);
  if (activeId && profiles[activeId]) candidates.push(profiles[activeId]);
  Object.values(profiles).forEach((prof) => {
    if (prof && prof.gameId === GAME_ID) candidates.push(prof);
  });
  // Strict gameId (v0.3.19): a profile without gameId, or another
  // game's profile, must never supply modState — Vortex mod ids are
  // archive-derived and can collide across games.
  return candidates.find((prof) => prof && prof.id
    && prof.gameId === GAME_ID) || null;
}

// --- Native profile sync state (v0.3.12) ---
// Vortex owns storing/swapping plugins.txt and loadorder.txt once the
// files are registered for fallout34 in main(). The extension owns the
// contents, plus the per-profile load-order/toggle and blocked-plugin
// state those contents are recomputed from.
function profilesById(api) {
  try {
    return ((api.getState().persistent || {}).profiles) || {};
  } catch (err) {
    return {};
  }
}
function profileByIdFromState(api, profileId) {
  if (!profileId) return null;
  const profiles = profilesById(api);
  if (profiles[profileId]) return profiles[profileId];
  try {
    if (selectors && typeof selectors.profileById === 'function') {
      return selectors.profileById(api.getState(), profileId) || null;
    }
  } catch (err) { /* selector shape differs */ }
  return null;
}
function activeProfileIdFromState(api) {
  try {
    const state = api.getState();
    const settingsProfiles = (((state.settings || {}).profiles) || {});
    if (settingsProfiles.activeProfileId) {
      return settingsProfiles.activeProfileId;
    }
    if (selectors && typeof selectors.activeProfile === 'function') {
      const prof = selectors.activeProfile(state);
      if (prof && prof.id) return prof.id;
    }
  } catch (err) { /* fall through */ }
  return '';
}
function currentActiveProfile(api) {
  const id = activeProfileIdFromState(api);
  return id ? profileByIdFromState(api, id) : null;
}
function lastActiveProfileIdForGame(api, gameId) {
  try {
    const state = api.getState();
    const settingsProfiles = (((state.settings || {}).profiles) || {});
    const fromSettings = (settingsProfiles.lastActiveProfile || {})[gameId];
    if (fromSettings) return fromSettings;
    if (selectors
      && typeof selectors.lastActiveProfileForGame === 'function') {
      return selectors.lastActiveProfileForGame(state, gameId) || '';
    }
  } catch (err) { /* fall through */ }
  return '';
}
function profileForGame(api, gameId) {
  const active = currentActiveProfile(api);
  if (active && active.gameId === gameId) return active;
  const lastId = lastActiveProfileIdForGame(api, gameId);
  const last = lastId ? profileByIdFromState(api, lastId) : null;
  if (last && (!last.gameId || last.gameId === gameId)) return last;
  return Object.values(profilesById(api))
    .find((prof) => prof && prof.gameId === gameId) || null;
}
function currentFallout34ProfileId(api) {
  const active = currentActiveProfile(api);
  return active && active.gameId === GAME_ID ? active.id : '';
}
function hasOwn(obj, key) {
  return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
}
// Move legacy global load-order/blocked state into the known Fallout 34
// profile exactly once. If no profile is known yet, leave the legacy
// values untouched so a later startup/activation can still migrate them
// instead of guessing which profile they belonged to.
function migrateLegacyProfileState(api, profileId) {
  const targetId = profileId || currentFallout34ProfileId(api)
    || (profileForGame(api, GAME_ID) || {}).id || '';
  if (!targetId) return '';
  const persistent = getPersistent(api);
  const orderByProfile = { ...(persistent.pluginLoadOrderByProfile || {}) };
  const blockedByProfile = {
    ...(persistent.blockedPluginsByProfile || {}),
  };
  let changed = false;
  if (!hasOwn(orderByProfile, targetId)
    && Array.isArray(persistent.pluginLoadOrder)
    && persistent.pluginLoadOrder.length) {
    orderByProfile[targetId] = persistent.pluginLoadOrder;
    changed = true;
  }
  if (!hasOwn(blockedByProfile, targetId)
    && Array.isArray(persistent.blockedPlugins)
    && persistent.blockedPlugins.length) {
    blockedByProfile[targetId] = persistent.blockedPlugins;
    changed = true;
  }
  if (changed) {
    setPersistent(api, 'pluginLoadOrderByProfile', orderByProfile);
    setPersistent(api, 'blockedPluginsByProfile', blockedByProfile);
  }
  if ((persistent.pluginLoadOrder || []).length) {
    setPersistent(api, 'pluginLoadOrder', []);
  }
  if ((persistent.blockedPlugins || []).length) {
    setPersistent(api, 'blockedPlugins', []);
  }
  return targetId;
}
function storedLoadOrderForProfile(persistent, profileId) {
  const byProfile = (persistent || {}).pluginLoadOrderByProfile || {};
  if (profileId && hasOwn(byProfile, profileId)) {
    return byProfile[profileId] || [];
  }
  // Legacy fallback only until a profile is known/migrated. Once any
  // per-profile state exists, never leak the old global order into a
  // different profile.
  if (!profileId || !Object.keys(byProfile).length) {
    return (persistent || {}).pluginLoadOrder || [];
  }
  return [];
}
function blockedPluginsForProfile(persistent, profileId) {
  const byProfile = (persistent || {}).blockedPluginsByProfile || {};
  if (profileId && hasOwn(byProfile, profileId)) {
    return byProfile[profileId] || [];
  }
  if (!profileId || !Object.keys(byProfile).length) {
    return (persistent || {}).blockedPlugins || [];
  }
  return [];
}
function setStoredLoadOrderForProfile(api, profileId, normalized) {
  if (!profileId) {
    setPersistent(api, 'pluginLoadOrder', normalized);
    return;
  }
  const persistent = getPersistent(api);
  setPersistent(api, 'pluginLoadOrderByProfile', {
    ...(persistent.pluginLoadOrderByProfile || {}),
    [profileId]: normalized,
  });
  if ((persistent.pluginLoadOrder || []).length) {
    setPersistent(api, 'pluginLoadOrder', []);
  }
}
function setBlockedPluginsForProfile(api, profileId, blocked) {
  if (!profileId) {
    setPersistent(api, 'blockedPlugins', blocked || []);
    return;
  }
  const persistent = getPersistent(api);
  setPersistent(api, 'blockedPluginsByProfile', {
    ...(persistent.blockedPluginsByProfile || {}),
    [profileId]: blocked || [],
  });
  if ((persistent.blockedPlugins || []).length) {
    setPersistent(api, 'blockedPlugins', []);
  }
}

function baseModEnabledInProfile(profile) {
  if (!profile) return null;
  const entry = ((profile.modState || {})[BASE_MOD_ID]) || null;
  return !!(entry && entry.enabled);
}

// Dispatch Vortex's setModEnabled (profile_management action). Prefer
// the action creator from vortex-api; fall back to the raw redux action
// shape. Returns true if dispatched.
function dispatchSetBaseModEnabled(api, profileId) {
  if (actions && typeof actions.setModEnabled === 'function') {
    api.store.dispatch(actions.setModEnabled(profileId, BASE_MOD_ID, true));
    return true;
  }
  api.store.dispatch({
    type: 'SET_MOD_ENABLED',
    payload: { profileId, modId: BASE_MOD_ID, enabled: true },
  });
  return true;
}

let baseModDisabledWarnedFor = '';
function enableBaseModInActiveProfile(api) {
  const profile = activeFallout34Profile(api);
  if (!profile) {
    log('warn', 'fallout34: no active Fallout 34 profile found; '
      + 'base mod enable skipped');
    return false;
  }
  const wasEnabled = baseModEnabledInProfile(profile);
  if (wasEnabled) return true;
  dispatchSetBaseModEnabled(api, profile.id);
  // No notification (v0.3.3 consolidation): the base mod's own
  // description says keep enabled; setup summary is the one surface.
  log('info', 'fallout34: enabled base mod in profile', profile.id);
  void baseModDisabledWarnedFor;
  return true;
}

// Late base mod migration (v0.3.4): v0.3.3 and earlier created the
// base mod at first manage, where it sat empty in the mod list. If it
// exists but holds no conversion output (no Fallout34.esm; staging
// empty or only our placeholder README), remove it — it will be
// recreated at conversion time. Safe fallback: any other staging
// content, or a removal failure, leaves it untouched.
function baseModStagingEntries(api) {
  const dir = baseModDir(api);
  if (!dir || !nodeFs.existsSync(dir)) return null;
  try { return nodeFs.readdirSync(dir); } catch (err) { return null; }
}
function baseModIsEmptyPlaceholder(entries) {
  return Array.isArray(entries)
    && entries.every((e) => e === 'Fallout34-README.txt');
}
async function removeEmptyBaseMod(api) {
  if (!baseModExists(api)) return { removed: false, reason: 'absent' };
  const entries = baseModStagingEntries(api);
  if (!baseModIsEmptyPlaceholder(entries)) {
    return { removed: false, reason: 'has-content' };
  }
  try {
    if (actions && typeof actions.removeMod === 'function') {
      api.store.dispatch(actions.removeMod(GAME_ID, BASE_MOD_ID));
    } else if (api.events && typeof api.events.emit === 'function') {
      // Documented Vortex event (EVENTS.md): remove-mod(gameId, modId).
      api.events.emit('remove-mod', GAME_ID, BASE_MOD_ID);
    } else {
      return { removed: false, reason: 'no-removal-api' };
    }
  } catch (err) {
    log('warn', 'fallout34: empty base mod removal failed; leaving it', err);
    return { removed: false, reason: 'removal-failed' };
  }
  // Clear rules flags so they re-attach when the mod is recreated.
  setPersistent(api, 'dependencyRulesVersion', 0);
  setPersistent(api, 'dependencyRulesAttached', false);
  // Remove the placeholder staging folder (only ever our README).
  const dir = baseModDir(api);
  if (dir) {
    try { nodeFs.rmSync(dir, { recursive: true, force: true }); } catch (err) { /* Vortex may own cleanup */ }
  }
  api.sendNotification({
    id: 'fallout34-empty-base-removed', type: 'info',
    title: 'Fallout 34',
    message: 'Removed the empty Fallout 34 placeholder mod. It will '
      + 'appear once conversion runs, containing the converted games. '
      + 'Missing prerequisites are listed on the Fallout 34 tab.',
  });
  log('info', 'fallout34: removed empty placeholder base mod');
  return { removed: true };
}

// Ensure the "Fallout 34" base mod exists, is ENABLED in the active
// profile, and carries the Vortex-native dependency rules. The base
// conversion installs INTO this mod's staging folder (--out), so it
// deploys like any other mod. create-mod alone does NOT enable a mod
// in any profile (testing: base mod sat Disabled, so its
// rules were inert and conversion output would never deploy).
async function ensureBaseMod(api) {
  const state = api.getState();
  const mods = ((state.persistent.mods || {})[GAME_ID]) || {};
  const dir = baseModDir(api);
  if (dir) {
    await fs.ensureDirWritableAsync(dir);
    // Placeholder so a not-yet-converted base mod is not an empty
    // staging folder (empty mods get flagged in the mod list).
    try {
      const entries = nodeFs.existsSync(dir) ? nodeFs.readdirSync(dir) : [];
      if (entries.length === 0) {
        nodeFs.writeFileSync(path.join(dir, 'Fallout34-README.txt'),
          'Fallout 34 (converted Fallout 3 + New Vegas) will be '
          + 'installed into this mod by the Fallout 34 extension once '
          + 'the required mods are deployed. Keep this mod enabled.\n');
      }
    } catch (err) {
      log('warn', 'fallout34: base mod placeholder failed', err);
    }
  }
  if (!mods[BASE_MOD_ID]) {
    try {
      await emitAsync(api, 'create-mod', GAME_ID, {
        id: BASE_MOD_ID,
        state: 'installed',
        type: 'f34-base',
        installationPath: BASE_MOD_ID,
        attributes: {
          name: 'Fallout 34',
          author: 'Cobalt Mods',
          shortDescription: 'Fallout 3 + New Vegas converted into Fallout 4',
          description: 'Fallout 3 + New Vegas converted into Fallout 4 '
            + '(Cobalt Mods). Managed by the Fallout 34 extension. '
            + 'Keep enabled: it holds the converted games and carries '
            + 'the required-mod dependencies.',
          f34Base: true,
        },
      });
    } catch (err) {
      log('warn', 'fallout34: create-mod for base mod failed '
        + '(folder exists; Vortex may adopt it on refresh)', err);
    }
  }
  // Base mod visibility: Vortex has NO mechanism to hide a mod from
  // the mod list while keeping it enabled/deploying/rule-evaluated
  // (searched mod_management source: no hide/hidden mod
  // attribute handling; deploymentEssential only gates deployment
  // methods). testing confirmed hide attributes are ignored.
  // So it stays visible, clearly labelled via its managed mod type.
  if (actions && typeof actions.setModType === 'function') {
    try {
      api.store.dispatch(actions.setModType(GAME_ID, BASE_MOD_ID, 'f34-base'));
    } catch (err) { log('warn', 'fallout34: setModType base failed', err); }
  }
  enableBaseModInActiveProfile(api);
  stampRequiredModTags(api);
  const persistent = getPersistent(api);
  const rulesVersion = persistent.dependencyRulesVersion
    || (persistent.dependencyRulesAttached ? 1 : 0);
  if (rulesVersion < 4
    && actions && typeof actions.addModRule === 'function') {
    if (typeof actions.removeModRule === 'function') {
      // Remove legacy shapes and every v3 variant shape (v0.3.5 rules
      // carry detected-version instructions); removing a rule that
      // was never attached is a no-op in Vortex's reducer.
      [...legacyDependencyRules(), ...legacyDependencyRulesV2(),
        ...dependencyRules('1.10.163'), ...dependencyRules('1.10.984'),
        ...dependencyRules('1.11.240'), ...dependencyRules(null)]
        .forEach((rule) => {
          try {
            api.store.dispatch(actions.removeModRule(GAME_ID, BASE_MOD_ID, rule));
          } catch (err) { /* old rule may not exist */ }
        });
    }
    const settings = getSettings(api);
    dependencyRules(getFo4Version(settings.dedicatedFo4Path))
      .forEach((rule) => {
        api.store.dispatch(actions.addModRule(GAME_ID, BASE_MOD_ID, rule));
      });
    setPersistent(api, 'dependencyRulesAttached', true);
    setPersistent(api, 'dependencyRulesVersion', 4);
    log('info', 'fallout34: attached dependency rules v4 to base mod');
  }
  return dir;
}

// ---------------------------------------------------------------------------
// Installer invocation: silent, --out into the base mod staging folder,
// --appdata scratch, F34_PACKAGING env. No installer.ini editing, ever.
// Progress parsed defensively from stdout; log plugin order stored.
// Returns a result object and NEVER dialogs (v0.3.1 single-surface rule:
// the conversion pipeline owns all failure presentation).
// ---------------------------------------------------------------------------
let installerRunning = false;

async function tailFile(filePath, maxLines) {
  try {
    const text = await fs.readFileAsync(filePath, 'utf8');
    return text.split(/\r?\n/).slice(-maxLines).join('\n');
  } catch (err) {
    return `(could not read log ${filePath}: ${err.message})`;
  }
}

function spawnAndWait(exe, args, opts) {
  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(String(exe),
      (args || []).map((arg) => String(arg)), {
      cwd: opts.cwd, windowsHide: true,
      env: { ...process.env, ...(opts.env || {}) },
    });
    let tail = '';
    let partial = '';
    const onData = (chunk) => {
      const text = chunk.toString();
      tail = (tail + text).slice(-12000);
      if (opts.onLine) {
        // Buffer partial lines: progress lines split across chunks
        // must not parse as garbage.
        const parts = (partial + text).split(/[\r\n]+/);
        partial = parts.pop() || '';
        parts.forEach((line) => { if (line) opts.onLine(line); });
      }
    };
    if (child.stdout) child.stdout.on('data', onData);
    if (child.stderr) child.stderr.on('data', onData);
    child.on('error', reject);
    child.on('close', (code) => {
      if (opts.onLine && partial) opts.onLine(partial);
      resolve({ code, tail });
    });
  });
}

async function runInstallerSilent(api, opts) {
  const settings = getSettings(api);
  if (installerRunning) {
    // Pipeline owns presentation (one progress notification, v0.3.6).
    return { ok: false, alreadyRunning: true };
  }
  const missing = [];
  if (!settings.installerPath) missing.push('installer folder');
  if (!settings.dedicatedFo4Path) missing.push('dedicated Fallout 4 folder');
  if (!settings.fo3Path) missing.push('Fallout 3 folder');
  if (!settings.fnvPath) missing.push('Fallout: New Vegas folder');
  if (missing.length > 0) {
    // Pipeline gate normally catches this first; never dialog from here
    // (single-surface rule, v0.3.1 — the pipeline owns presentation).
    return { ok: false, missingFolders: missing };
  }
  if (settings.workFolder) await fs.ensureDirWritableAsync(settings.workFolder);
  const outDir = await ensureBaseMod(api);
  const appdataDir = path.join(holdingRoot(api), 'installer-appdata');
  await fs.ensureDirWritableAsync(appdataDir);
  if (outDir) await fs.ensureDirWritableAsync(outDir);

  const exe = path.join(settings.installerPath, 'Fallout34Setup.exe');
  const logDir = path.join(os.tmpdir(), 'fallout34-vortex');
  await fs.ensureDirWritableAsync(logDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logPath = path.join(logDir, `install-${stamp}.log`);
  const args = buildInstallerArgs(settings,
    { ...(opts || {}), logPath, outDir, appdataDir });

  installerRunning = true;
  setProgress(api, { logPath, logCandidates: [logPath] });
  log('info', 'fallout34: running installer', { exe, args });
  // v0.3.24 live logging: a live photo shows the installer in
  // its OWN visible console (payload\app\f34conv.exe) printing
  // '[FO3] === plugin: ...' lines, while our spawn pipes stdout
  // with windowsHide — the root launcher dispatches the payload
  // into a new console, so those lines never reach our pipe. The
  // --log file tail is therefore the live source; stdout/stderr
  // merge is belt-and-braces. Console is NOT hidden: capture via
  // pipe is disproven live, and hiding could break the installer;
  // revisit only if a future run proves log tail covers everything.
  const emitLine = (line, source) => {
    if (opts && typeof opts.onProgress === 'function') {
      opts.onProgress(line, source);
    }
  };
  const logTailer = makeLogTailer(
    logPath, (line) => emitLine(line, 'log')).start();
  try {
    const { code, tail } = await spawnAndWait(exe, args, {
      cwd: settings.installerPath,
      env: { F34_PACKAGING: settings.packaging || 'archives' },
      onLine: (line) => emitLine(line, 'stdout'),
    }).finally(() => logTailer.stop());
    const records = { ...(getPersistent(api).conversionRecords || {}) };
    const attempt = {
      timestamp: new Date().toISOString(), exitCode: code, logPath,
      installerVersion: installerVersion(settings),
      packaging: settings.packaging,
    };
    if (code === 0) {
      records.base = { ...attempt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - Date.parse(attempt.timestamp) };
      setPersistent(api, 'conversionRecords', records);
      setPersistent(api, 'lastConvertedInstallerVersion',
        attempt.installerVersion);
      setPersistent(api, 'installerUpdateSignature', '');
      try {
        const logText = await fs.readFileAsync(logPath, 'utf8');
        const order = parseInstallLogOrder(logText);
        if (order.length) setPersistent(api, 'logPluginOrder', order);
      } catch (err) { /* log order is a seed, not a requirement */ }
      return { ok: true, code, logPath };
    }
    const logTail = tail || await tailFile(logPath, 40);
    // No dialog here: the pipeline presents exactly one surface and
    // decides waiting (dependency failure) vs halt (genuine failure).
    return {
      ok: false, code, logPath, tail: logTail,
      dependencyFailure: parseInstallerDependencyFailure(
        `${tail}\n${logTail}`),
    };
  } catch (err) {
    return { ok: false, error: err, logPath };
  } finally {
    installerRunning = false;
  }
}

// ---------------------------------------------------------------------------
// Automatic conversion pipeline (design decision: like deployment and
// load-order sorting, conversion happens automatically. will-deploy is
// awaited by Vortex (emitAndAwait), so the pipeline promise blocks
// deployment until conversion finishes. v0.3.1: precondition gate first
// (waiting state, deployment proceeds); genuine failure halts via a
// controlled ProcessCanceled from the will-deploy handler — never an
// unhandled rejection or stacked dialogs.
// Mod list model (the design ruling): the ORIGINAL mod is the list entry
// (Nexus metadata/version checks intact); original files are cached
// outside staging; converted output replaces staging content and is
// what hardlinks into the dedicated FO4 Data. Unconverted mods use the
// f34-pending mod type (deploys to a holding folder — originals never
// reach FO4).
// ---------------------------------------------------------------------------
let pipelinePromise = null;

function dirMtimeMs(dir) {
  try { return nodeFs.statSync(dir).mtimeMs; } catch (err) { return null; }
}
// Persisted dir-hash cache (v0.3.23): keyed by staging dir, validated
// by root mtime (reinstall/replace recreates staging and bumps it).
// Writes are batched/coalesced so a scan never dispatches per mod.
let pendingHashCacheWrites = {};
const flushHashCacheWrites = makeCoalescedScheduler((api) => {
  const writes = pendingHashCacheWrites;
  pendingHashCacheWrites = {};
  if (!api || !Object.keys(writes).length) return;
  try {
    const persistent = getPersistent(api) || {};
    setPersistent(api, 'sourceHashCache', {
      ...(persistent.sourceHashCache || {}), ...writes,
    });
  } catch (err) { /* cache is an optimisation only */ }
}, 500);
function hashDirSync(dir, opts) {
  const o = opts || {};
  const rootMtime = dir ? dirMtimeMs(dir) : null;
  if (!o.fresh && dir && rootMtime !== null) {
    const hit = dirHashCache.get(dir);
    if (hit && hit.rootMtimeMs === rootMtime) {
      perfStats.hashCacheHits += 1;
      return hit.hash;
    }
    if (o.api) {
      try {
        const persisted = ((getPersistent(o.api) || {})
          .sourceHashCache || {})[dir];
        if (persisted && persisted.rootMtimeMs === rootMtime
          && persisted.hash) {
          dirHashCache.set(dir, persisted);
          perfStats.hashCacheHits += 1;
          return persisted.hash;
        }
      } catch (err) { /* fall through to walk */ }
    }
  }
  perfStats.hashDirWalks += 1;
  // Cheap fingerprint: relative paths + sizes. Enough to notice updates.
  let acc = '';
  const walk = (d, rel) => {
    let entries = [];
    try { entries = nodeFs.readdirSync(d, { withFileTypes: true }); }
    catch (err) { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name)).forEach((e) => {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else {
        let size = 0;
        try { size = nodeFs.statSync(path.join(d, e.name)).size; } catch (err) { size = 0; }
        acc += `${r}:${size};`;
      }
    });
  };
  walk(dir, '');
  let h = 0;
  for (let i = 0; i < acc.length; i += 1) {
    h = ((h << 5) - h + acc.charCodeAt(i)) | 0;
  }
  const hash = `${acc.length}-${(h >>> 0).toString(16)}`;
  if (dir && rootMtime !== null) {
    const entry = { rootMtimeMs: rootMtime, hash };
    dirHashCache.set(dir, entry);
    if (o.api) {
      pendingHashCacheWrites[dir] = entry;
      flushHashCacheWrites.schedule(o.api);
    }
  }
  return hash;
}

// TES4 header read with stat-validated cache (v0.3.23): repeated
// scans (missing masters, load order, LOOT, page render) re-read
// every plugin's first 64KB synchronously. mtime+size change (deploy
// of a new version) misses and re-reads exactly that file.
function readPluginHeaderSync(filePath, opts) {
  const o = opts || {};
  let stat = null;
  try { stat = nodeFs.statSync(filePath); } catch (err) { stat = null; }
  if (!o.fresh && stat) {
    const hit = pluginHeaderCache.get(filePath);
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
      perfStats.headerCacheHits += 1;
      return hit.header;
    }
  }
  perfStats.headerReads += 1;
  let header = null;
  try {
    const fd = nodeFs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(65536);
      const bytes = nodeFs.readSync(fd, buf, 0, buf.length, 0);
      header = parsePluginHeader(buf.slice(0, bytes));
    } finally { nodeFs.closeSync(fd); }
  } catch (err) { header = null; }
  if (stat) {
    if (pluginHeaderCache.size > 2000) pluginHeaderCache.clear();
    pluginHeaderCache.set(filePath, {
      mtimeMs: stat.mtimeMs, size: stat.size, header,
    });
  }
  return header;
}

function pluginMastersInDir(dir) {
  const masters = [];
  let entries = [];
  try { entries = nodeFs.readdirSync(dir); } catch (err) { return masters; }
  entries.filter((f) => /\.(esm|esp|esl)$/i.test(f)).forEach((name) => {
    const header = readPluginHeaderSync(path.join(dir, name));
    if (header) masters.push(...header.masters);
  });
  return masters;
}

function describeMods(api, profileId, opts) {
  const o = opts || {};
  let cacheKey = '';
  if (!o.fresh) {
    try {
      cacheKey = `${healthStateFingerprint(api, 'describe')}`
        + `|${profileId || ''}|${stagingPath(api)}`;
      const hit = describeModsCache.get(cacheKey);
      if (hit) {
        perfStats.describeModsCacheHits += 1;
        return hit.map((d) => ({ ...d, pluginNames: [...d.pluginNames] }));
      }
    } catch (err) { cacheKey = ''; }
  }
  perfStats.describeModsScans += 1;
  const state = api.getState();
  const mods = ((state.persistent.mods || {})[GAME_ID]) || {};
  const profiles = (state.persistent.profiles) || {};
  // v0.3.31 (live testing): default to the ACTIVE Fallout 34 profile.
  // First-profile fallback hid newly enabled mods behind older sync
  // test profiles: status board (explicit profile) showed the FO3 test mod +
  // the NV test mod awaiting while Play/Convert-now saw them disabled.
  const profile = profileId ? profiles[profileId]
    : activeFallout34Profile(api);
  const modState = (profile && profile.modState) || {};
  const staging = stagingPath(api);
  const described = Object.keys(mods).map((id) => {
    const mod = mods[id] || {};
    const dir = staging
      ? path.join(staging, String(mod.installationPath || id)) : '';
    const evidence = dir && id !== BASE_MOD_ID
      ? pluginEvidenceInModDir(dir, 0, o)
      : { masters: [], names: [] };
    const origin = id === BASE_MOD_ID ? 'fo4'
      : detectModOrigin(mod, evidence.masters, evidence.names);
    const requiredSource = requiredSourceModForMod(mod, evidence.names);
    // sourceHash only decides (re)conversion of FO3/FNV user mods.
    // Hashing every staging folder recursively (incl. the converted
    // base mod: gigabytes, thousands of files) on every health
    // check was the startup stall (v0.3.22).
    const needsHash = dir && !requiredSource
      && (origin === 'fo3' || origin === 'fnv');
    return {
      id, mod, dir, origin,
      pluginNames: evidence.names,
      requiredSource: requiredSource ? requiredSource.key : '',
      enabled: !!(modState[id] && modState[id].enabled),
      sourceHash: needsHash
        ? hashDirSync(dir, { api, fresh: !!o.fresh }) : '',
    };
  });
  if (cacheKey) {
    if (describeModsCache.size > 20) describeModsCache.clear();
    describeModsCache.set(cacheKey, described);
    return described.map((d) => ({ ...d, pluginNames: [...d.pluginNames] }));
  }
  return described;
}

// Plugin headers (name + masters) in one folder, sync, bounded read.
const pluginHeadersDirCache = new Map();
function pluginHeadersInDir(dir, opts) {
  const o = opts || {};
  const out = [];
  if (!dir) return out;
  const rootMtime = dirMtimeMs(dir);
  if (!o.fresh && rootMtime !== null) {
    const hit = pluginHeadersDirCache.get(dir);
    if (hit && hit.rootMtimeMs === rootMtime) {
      return hit.headers.map((h) => ({ ...h, masters: [...h.masters] }));
    }
  }
  let entries = [];
  try { entries = nodeFs.readdirSync(dir); } catch (err) { return out; }
  entries.filter((f) => /\.(esm|esp|esl)$/i.test(f)).forEach((name) => {
    const header = readPluginHeaderSync(path.join(dir, name), o);
    out.push({
      name,
      light: header ? header.light : name.toLowerCase().endsWith('.esl'),
      masters: header ? header.masters : [],
    });
  });
  if (rootMtime !== null) {
    if (pluginHeadersDirCache.size > 500) pluginHeadersDirCache.clear();
    pluginHeadersDirCache.set(dir, { rootMtimeMs: rootMtime, headers: out });
  }
  return out.map((h) => ({ ...h, masters: [...h.masters] }));
}
function pluginHeadersInModDir(dir, opts) {
  if (!dir) return [];
  const top = pluginHeadersInDir(dir, opts);
  const nested = pluginHeadersInDir(path.join(dir, 'Data'), opts);
  const seen = new Set(top.map((p) => p.name.toLowerCase()));
  return [...top,
    ...nested.filter((p) => !seen.has(p.name.toLowerCase()))];
}
// Bounded recursive plugin evidence (v0.3.17): FOMOD installs can
// nest plugins below staging top/Data; origin backfill must still
// find e.g. NV MCM's plugin and its FalloutNV.esm master.
// Cached per staging dir + root mtime (v0.3.23): backfill, describe,
// origin calc and owner mapping all walked the same trees per event.
function pluginEvidenceInModDir(dir, depth, opts) {
  const o = opts || {};
  const level = depth || 0;
  if (!dir || level > 3) return { names: [], masters: [] };
  let cacheKey = '';
  let rootMtime = null;
  if (level === 0 && !o.fresh) {
    rootMtime = dirMtimeMs(dir);
    if (rootMtime !== null) {
      cacheKey = dir;
      const hit = pluginEvidenceCache.get(cacheKey);
      if (hit && hit.rootMtimeMs === rootMtime) {
        perfStats.evidenceCacheHits += 1;
        return { names: [...hit.names], masters: [...hit.masters] };
      }
    }
  }
  if (level === 0) perfStats.evidenceWalks += 1;
  const out = { names: [], masters: [] };
  let entries = [];
  try { entries = nodeFs.readdirSync(dir, { withFileTypes: true }); }
  catch (err) { return out; }
  entries.forEach((entry) => {
    const name = typeof entry === 'string' ? entry : entry.name;
    const full = path.join(dir, name);
    const isDir = entry && typeof entry.isDirectory === 'function'
      ? entry.isDirectory() : false;
    if (isDir) {
      const sub = pluginEvidenceInModDir(full, level + 1, o);
      out.names.push(...sub.names); out.masters.push(...sub.masters);
    } else if (/\.(esm|esp|esl)$/i.test(name)) {
      out.names.push(name);
      const header = readPluginHeaderSync(full, o);
      if (header) out.masters.push(...header.masters);
    }
  });
  if (cacheKey) {
    if (pluginEvidenceCache.size > 500) pluginEvidenceCache.clear();
    pluginEvidenceCache.set(cacheKey, {
      rootMtimeMs: rootMtime, names: out.names, masters: out.masters,
    });
  }
  return out;
}
// Attach plugin headers to descriptors for master resolution.
// Originals: staging while it still holds them (no record, or the
// source changed), otherwise the source cache convertOneMod kept.
// Fixtures that already carry headers are left untouched.
function enrichDescribedMods(api, described, records, opts) {
  const recs = records || {};
  let holding = '';
  try { holding = holdingRoot(api); } catch (err) { holding = ''; }
  return (described || []).map((desc) => {
    const out = { ...desc, label: modLabel(desc) };
    if (!out.stagingPlugins) {
      out.stagingPlugins = desc.plugins
        || pluginHeadersInModDir(desc.dir, opts);
    }
    if (!out.originalPlugins) {
      if (desc.origin === 'fo3' || desc.origin === 'fnv') {
        const rec = recs[desc.id];
        const stagingIsSource = !rec
          || rec.sourceHash !== desc.sourceHash;
        if (stagingIsSource) {
          out.originalPlugins = out.stagingPlugins;
        } else {
          const cacheDir = rec.cacheDir
            || (holding
              ? path.join(holding, 'source-cache', desc.id) : '');
          const cached = pluginHeadersInModDir(cacheDir, opts);
          out.originalPlugins = cached.length
            ? cached : out.stagingPlugins;
        }
      } else {
        out.originalPlugins = out.stagingPlugins;
      }
    }
    return out;
  });
}
function dataPluginHeadersSync(api, settings, opts) {
  const o = opts || {};
  const fo4Path = (settings || getSettings(api)).dedicatedFo4Path;
  if (!fo4Path) return null;
  const dataDir = path.join(fo4Path, 'Data');
  if (!o.fresh && dataHeadersCache
    && dataHeadersCache.dataDir === dataDir
    && dataHeadersCache.generation === healthSnapshotGeneration) {
    perfStats.dataHeaderCacheHits += 1;
    return dataHeadersCache.headers;
  }
  // One listing only (was: probe readdir + pluginHeadersInDir readdir).
  let entries;
  try {
    entries = nodeFs.readdirSync(dataDir);
  } catch (err) {
    return null; // Data unreadable: presence unknown, don't flag FO4 DLC
  }
  perfStats.dataHeaderScans += 1;
  const headers = entries
    .filter((f) => /\.(esm|esp|esl)$/i.test(f))
    .map((name) => {
      const header = readPluginHeaderSync(path.join(dataDir, name), o);
      return {
        name,
        light: header ? header.light : name.toLowerCase().endsWith('.esl'),
        masters: header ? header.masters : [],
      };
    });
  if (!o.fresh) {
    dataHeadersCache = {
      dataDir, generation: healthSnapshotGeneration, headers,
    };
  }
  return headers;
}
// Full missing-master state for the profile right now: conversion
// gating entries + post-conversion blocked entries. Pure given
// enriched descriptors; live wrapper below reads disk.
function missingMasterState(input) {
  const opts = input || {};
  const described = opts.described || [];
  const records = opts.records || {};
  const pending = opts.pending
    || pendingConversions(described, records, opts.installerVersion);
  const resolution = resolveConversionMasters({
    described, pending, records,
    basePending: opts.basePending,
    dataPlugins: opts.dataPlugins,
  });
  const post = validateConvertedMasters({
    described, records,
    pendingIds: pending.map((d) => d.id),
    dataPlugins: opts.dataPlugins,
    dataPluginHeaders: opts.dataPluginHeaders || [],
    basePending: opts.basePending,
  });
  const entries = [...resolution.entries];
  const keys = new Set(entries.map((e) => e.key));
  post.entries.forEach((e) => {
    if (!keys.has(e.key)) { keys.add(e.key); entries.push(e); }
  });
  return { pending, resolution, post, entries };
}
function liveMissingMasterState(api, profileId, describedIn) {
  const settings = getSettings(api);
  const records = getPersistent(api).conversionRecords || {};
  const described = enrichDescribedMods(api,
    describedIn || describeMods(api, profileId), records);
  const dataHeaders = dataPluginHeadersSync(api, settings);
  return {
    described,
    records,
    settings,
    ...missingMasterState({
      described, records,
      installerVersion: installerVersion(settings),
      basePending: baseConversionPending(api, settings),
      dataPlugins: dataHeaders
        ? dataHeaders.map((p) => p.name) : undefined,
      dataPluginHeaders: dataHeaders || [],
    }),
  };
}
function missingMasterEntries(api, opts) {
  const o = opts || {};
  if (!o.fresh) {
    const key = healthStateFingerprint(api, 'masters');
    const hit = healthSnapshotHit('masters', key, o.nowMs);
    if (hit) return hit.value;
    const value = missingMasterEntriesUncached(api);
    healthSnapshotCache.masters = {
      key, at: o.nowMs === undefined ? Date.now() : o.nowMs, value,
    };
    return value;
  }
  return missingMasterEntriesUncached(api);
}
function missingMasterEntriesUncached(api) {
  perfStats.mastersScans += 1;
  try {
    return liveMissingMasterState(api).entries;
  } catch (err) {
    log('warn', 'fallout34: missing-master check failed', err);
    return [];
  }
}
// Per-missing-master Health Check entries (design decision: force master
// installation using Health Check). The set is dynamic, so checks
// register as masters go missing; each check recomputes live and
// passes once its master is installed/enabled, so stale entries
// clear themselves. Category/severity match Vortex's native
// missing-masters presentation ('requirements' / warning).
let healthCheckRegistrar = null;
const registeredMasterCheckIds = new Set();
function makeMissingMasterHealthCheck(api, entry) {
  const checkId = `fallout34-${entry.key}`;
  return {
    id: checkId,
    name: `Fallout 34: missing master ${entry.original}`,
    description: `Required by ${entry.requiredBy}. Conversion of `
      + 'the dependent mod is blocked until this master is '
      + 'installed and enabled.',
    category: 'requirements',
    severity: 'warning',
    gameId: GAME_ID,
    triggers: ['game-changed', 'profile-changed', 'mods-changed',
      'settings-changed', 'manual'],
    check: async () => {
      const started = Date.now();
      const current = missingMasterEntries(api)
        .find((e) => e.key === entry.key);
      const ts = new Date();
      if (!current) {
        return {
          checkId, status: 'passed', severity: 'info',
          message: `Master ${entry.original} for `
            + `${entry.requiredBy} is installed.`,
          executionTime: Date.now() - started, timestamp: ts,
        };
      }
      return {
        checkId, status: 'warning', severity: 'warning',
        message: current.message,
        details: current.detail
          + `\nFix: ${current.fixLabel}.`,
        fixAvailable: true,
        executionTime: Date.now() - started, timestamp: ts,
      };
    },
    fix: async () => {
      const current = missingMasterEntries(api)
        .find((e) => e.key === entry.key) || entry;
      if (current.fixAction === 'mods' || !current.url) {
        showMainPage(api, 'Mods');
      } else {
        openExternal(current.url);
      }
    },
  };
}
function ensureMissingMasterHealthChecks(api, entries) {
  if (typeof healthCheckRegistrar !== 'function') return 0;
  let registered = 0;
  (entries || []).forEach((entry) => {
    const checkId = `fallout34-${entry.key}`;
    if (registeredMasterCheckIds.has(checkId)) return;
    try {
      healthCheckRegistrar(makeMissingMasterHealthCheck(api, entry));
      registeredMasterCheckIds.add(checkId);
      registered += 1;
    } catch (err) {
      // Duplicate-id or API shape surprise: the aggregate setup
      // summary still names the problem; never throw into Vortex.
      registeredMasterCheckIds.add(checkId);
      log('warn', 'fallout34: missing-master health check '
        + 'registration failed', { checkId, err });
    }
  });
  return registered;
}
function refreshMissingMasterHealthChecks(api) {
  const entries = missingMasterEntries(api);
  ensureMissingMasterHealthChecks(api, entries);
  return entries;
}
// Refresh prerequisite + missing-master state on activation/startup
// (v0.3.17, observation: pre-existing test mods showed no native
// Health Check flags at load; flags appeared only after reinstall —
// native checks trigger on install/mods-changed, not reliably on
// startup/profile load). Our surface must not inherit that timing:
// recompute entries, re-notify (deduped per session), refresh
// missing-master checks, log counts. Page rows compute live anyway.
function refreshPrerequisiteState(api, reason, entriesOverride) {
  perfStats.prerequisiteRefreshes += 1;
  try {
    const entries = entriesOverride || dependencyEntries(api);
    const missing = entries.filter((e) => e.missing);
    notifyMissingDependencies(api, entries, false);
    const masters = refreshMissingMasterHealthChecks(api);
    const profile = activeFallout34Profile(api);
    log('info', 'fallout34: prerequisite state refreshed', {
      version: EXTENSION_VERSION,
      reason: reason || '', missing: missing.length,
      present: entries.length - missing.length,
      missingMasters: masters.length,
      profileId: profile ? profile.id : '',
      profileGameId: profile ? profile.gameId : '',
      states: entries.map((e) => `${e.key}:${e.state || ''}:`
        + `${e.installedInProfile ? 1 : 0}:`
        + `${e.enabledInProfile ? 1 : 0}`).join(' '),
    });
    return { entries, missing, masters };
  } catch (err) {
    log('warn', 'fallout34: prerequisite refresh failed', err);
    return { entries: [], missing: [], masters: [] };
  }
}

// Coalesced mod-operation refresh (v0.3.23): install/profile/game
// events arrive in bursts (did-install + health triggers + page
// render + profile change), each previously running backfill +
// source-type assignment + prerequisite/missing-master scans
// synchronously in the event handler. Non-urgent work collapses to
// one run 250ms after the burst settles. Urgent install typing
// (assignPendingTypeOnInstall, stampOriginOnInstall) stays immediate
// in the handler — deployment must never race it.
const modOperationRefresh = makeCoalescedScheduler(
  (api, reason, mode) => {
    try { repairNexusIdentity(api); } catch (err) { /* logged inside */ }
    try { backfillModOrigins(api); } catch (err) { /* logged inside */ }
    try { assignSourceModTypes(api); } catch (err) { /* logged inside */ }
    if (mode === 'masters') {
      try { refreshMissingMasterHealthChecks(api); } catch (err) { /* */ }
    } else {
      refreshPrerequisiteState(api, reason);
    }
  }, 250);
function scheduleModOperationRefresh(api, reason, mode) {
  const before = modOperationRefresh.stats().scheduled;
  modOperationRefresh.schedule(api, reason, mode || 'full');
  if (modOperationRefresh.pending() && before > 0) {
    perfStats.prerequisiteRefreshCoalesced += 1;
  }
  return modOperationRefresh.stats();
}

function baseConversionPending(api, settings) {
  const records = getPersistent(api).conversionRecords || {};
  const base = records.base;
  const dir = baseModDir(api);
  const hasEsm = dir && nodeFs.existsSync(path.join(dir, 'Fallout34.esm'));
  if (!hasEsm) return true;
  if (!base || base.exitCode !== 0) return true;
  const version = installerVersion(settings);
  return !!(version && base.installerVersion
    && version !== base.installerVersion);
}

async function convertOneMod(api, settings, desc, onProgress) {
  const holding = holdingRoot(api);
  const cacheDir = path.join(holding, 'source-cache', desc.id);
  const records = { ...(getPersistent(api).conversionRecords || {}) };
  const existing = records[desc.id];
  // Preserve originals outside staging (first conversion: staging holds
  // originals; reconversion after update: staging holds new originals
  // only if Vortex reinstalled — hash change means treat staging as new
  // source; same hash + stale installer means convert from cache).
  const stagingIsSource = !existing || existing.sourceHash !== desc.sourceHash;
  if (stagingIsSource) {
    await fs.ensureDirWritableAsync(cacheDir);
    // Replace cache with current staging content.
    try { nodeFs.rmSync(cacheDir, { recursive: true, force: true }); } catch (err) { /* fresh */ }
    nodeFs.cpSync(desc.dir, cacheDir, { recursive: true });
  }
  const outDir = path.join(holding, 'convert-out', desc.id);
  try { nodeFs.rmSync(outDir, { recursive: true, force: true }); } catch (err) { /* fresh */ }
  await fs.ensureDirWritableAsync(outDir);
  const workDir = settings.workFolder
    ? path.join(settings.workFolder, 'modconv')
    : path.join(holding, 'modconv-work');
  const exe = path.join(settings.installerPath, 'payload', 'app', 'f34conv.exe');
  const env = buildConvertModEnv(settings, desc.origin);
  const master = sourceMasterFor(desc.origin);
  if (!env.F34_SOURCE_DATA || (master
    && !nodeFs.existsSync(path.join(env.F34_SOURCE_DATA, master)))) {
    throw new Error(`Cannot convert ${desc.id}: ${master || 'source master'} `
      + `not found in ${env.F34_SOURCE_DATA || '(source folder not set)'}. `
      + 'Check the Fallout 3 / New Vegas folder on the Fallout 34 tab.');
  }
  // v0.3.33: converter also needs Fallout4.esm from the dedicated
  // copy (F34_FO4_DATA); preflight so the error names our setting,
  // not the installer's payload folder.
  if (!env.F34_FO4_DATA
    || !nodeFs.existsSync(path.join(env.F34_FO4_DATA, 'Fallout4.esm'))) {
    throw new Error(`Cannot convert ${desc.id}: Fallout4.esm not found in `
      + `${env.F34_FO4_DATA || '(dedicated Fallout 4 folder not set)'}. `
      + 'Check the dedicated Fallout 4 folder on the Fallout 34 tab.');
  }
  let f34Dir = baseModDir(api);
  if (!f34Dir || !nodeFs.existsSync(path.join(f34Dir, 'Fallout34.esm'))) {
    const dedicatedData = settings.dedicatedFo4Path
      ? path.join(settings.dedicatedFo4Path, 'Data') : '';
    if (dedicatedData
      && nodeFs.existsSync(path.join(dedicatedData, 'Fallout34.esm'))) {
      f34Dir = dedicatedData;
    }
  }
  const args = buildConvertModArgs(settings, {
    modDir: cacheDir, outDir, game: desc.origin, f34Dir, workDir,
  });
  // External Changes guard: converter may rewrite its stamp inside
  // dedicated Data (F34/version.ini et al.), which Vortex then flags
  // as an externally changed deployed file. Snapshot known stamps,
  // restore after conversion; staging copy keeps the new stamp.
  const stampPaths = settings.dedicatedFo4Path ? [
    path.join(settings.dedicatedFo4Path, 'Data', 'F34', 'version.ini'),
    path.join(settings.dedicatedFo4Path, 'Data', '_f34_stamp.txt'),
    path.join(settings.dedicatedFo4Path, 'Fallout34_install.log'),
  ] : [];
  const stampSnapshot = stampPaths.map((f) => {
    try { return { f, data: nodeFs.readFileSync(f) }; }
    catch (err) { return { f, data: null }; }
  });
  log('info', 'fallout34: converting mod', { id: desc.id, args });
  // v0.3.24: same live logging for mod conversion — stdout plus a
  // tail of <work>/modconv.log (INSTALLER-NOTES Q2), starting at the
  // current end so a previous run's lines are not replayed.
  const modLogPath = modconvLogPath(workDir, desc.origin);
  setProgress(api, {
    logPath: modLogPath,
    logCandidates: modconvLogCandidates(workDir, desc.origin),
  });
  const emitModLine = (line, source) => {
    if (typeof onProgress === 'function') onProgress(line, source);
  };
  const modLogTailer = makeLogTailer(
    modLogPath, (line) => emitModLine(line, 'log'),
    { startAtEnd: true }).start();
  const { code, tail } = await spawnAndWait(exe, args, {
    // cwd = dedicated copy, never the installer folder: converter
    // children default game paths relative to payload otherwise
    // (design decision, modconv.log: build_plugin.py cwd payload\\app, ctx.py
    // loaded payload\\game\\Data\\Fallout4.esm).
    cwd: settings.dedicatedFo4Path || settings.installerPath,
    env,
    onLine: (line) => emitModLine(line, 'stdout'),
  }).finally(() => {
    modLogTailer.stop();
    stampSnapshot.forEach(({ f, data }) => {
      try {
        if (data === null) {
          if (nodeFs.existsSync(f)) nodeFs.rmSync(f, { force: true });
        } else if (!nodeFs.existsSync(f)
          || !nodeFs.readFileSync(f).equals(data)) {
          nodeFs.mkdirSync(path.dirname(f), { recursive: true });
          nodeFs.writeFileSync(f, data);
          log('info', 'fallout34: restored converter stamp in Data '
            + 'to avoid External Changes dialog', { file: f });
        }
      } catch (err) { /* deploy dialog remains the fallback */ }
    });
  });
  if (code !== 0) {
    // v0.3.35: report the stage accurately — plugin may already be
    // written (partial success), partial output never installed.
    const failure = describeConvertFailure(tail);
    throw new Error(`Converting ${desc.id} failed (exit ${code}). `
      + `${failure.summary}\n${tail.slice(-2000)}`);
  }
  // Texture failures inside convert_assets are non-fatal (exit 0
  // still packs/installs); surface the count, never bury it.
  const texFailures = (String(tail).match(/texture failed:/g) || []).length;
  if (texFailures > 0) {
    log('warn', 'fallout34: mod converted with texture failures', {
      id: desc.id, textureFailures: texFailures,
    });
  }
  // Replace staging content with converted output. Metadata on the mod
  // entry (Nexus id, version) is untouched — only files change.
  const outputPlugins = nodeFs.readdirSync(outDir)
    .filter((f) => /\.(esm|esp|esl)$/i.test(f));
  nodeFs.rmSync(desc.dir, { recursive: true, force: true });
  nodeFs.cpSync(outDir, desc.dir, { recursive: true });
  records[desc.id] = {
    origin: desc.origin,
    sourceHash: stagingIsSource ? desc.sourceHash
      : (existing && existing.sourceHash),
    installerVersion: installerVersion(settings),
    convertedAt: new Date().toISOString(),
    outputPlugins,
    cacheDir,
  };
  setPersistent(api, 'conversionRecords', records);
  invalidateHealthSnapshots();
  // Converted: deploy to Data like an FO4 mod.
  if (actions && typeof actions.setModType === 'function') {
    api.store.dispatch(actions.setModType(GAME_ID, desc.id, ''));
  }
  if (actions && typeof actions.setModAttribute === 'function') {
    api.store.dispatch(actions.setModAttribute(
      GAME_ID, desc.id, 'f34Origin', desc.origin));
  }
}

// Waiting presentation (v0.3.1): preconditions unmet is not a failure.
// Automatic (will-deploy) runs get ONE concise, deduped notification and
// deployment proceeds; manual Convert now gets ONE dialog listing what
// is missing, without invoking the installer.
let lastWaitingSignature = '';
function presentConversionWaiting(api, reason, gate, queue) {
  const missingDeps = gate.missingDependencies || [];
  const deployNeeded = gate.deployNeededDependencies || [];
  const missingFolders = gate.missingFolders || [];
  // Gate and Prerequisites must agree (v0.3.30): drop cached
  // snapshots so the tab rescans deployed-file state instead of
  // showing Present from before a purge.
  invalidateHealthSnapshots();
  const headline = missingDeps.length
    ? 'Fallout 34 conversion waiting on required mods'
    : deployNeeded.length
      ? 'Fallout 34 conversion waiting on deployment'
      : 'Fallout 34 conversion waiting on folder setup';
  const lines = [
    ...missingFolders.map((m) => `• ${m}`),
    ...missingDeps.map((m) => `• Required mod not ready in the `
      + `Fallout 34 profile: ${m}`),
    ...deployNeeded.map((m) => `• Installed and enabled, needs `
      + `one deploy so its files land in the dedicated copy: ${m}`),
  ];
  const detail = `${lines.join('\n')}\n\n`
    + (deployNeeded.length && !missingDeps.length
      ? 'These required mods are installed and enabled — they are '
        + 'not missing. Deploy once; conversion retries '
        + 'automatically after deployment. The installer was not run.'
      : 'Install/enable the dependencies in the Fallout 34 '
        + 'profile, deploy so they land in the dedicated copy, '
        + 'then convert again. Files left in the dedicated copy '
        + 'by Fallout 4 or a manual install do not count. '
        + 'The installer was not run.');
  if (reason === 'will-deploy') {
    // Conversion never began, so focus is NOT stolen (design decision: focus
    // switches "when conversion begins"). Same single summary surface
    // as setup issues (v0.3.3), deduped by missing set. The progress
    // tab still records the waiting state for anyone who opens it.
    setProgress(api, {
      ...idleProgress(), status: 'waiting', reason,
      phase: headline, error: detail, queue: queue || [],
      summary: headline, finishedAt: Date.now(),
    });
    const signature = `waiting:${gate.missing.join('|')}`;
    if (signature === lastWaitingSignature) return;
    lastWaitingSignature = signature;
    sendSetupSummary(api, signature,
      deployNeeded.length && !missingDeps.length
        ? `${headline}. Required mods are installed and enabled; `
          + 'conversion retries automatically after this deployment.'
        : `${headline}. Conversion will start once they are `
          + 'installed and deployed — see the Fallout 34 tab for '
          + 'details. Deployment continues without it for now.',
      missingDeps.length > 0, false);
    return;
  }
  // Direct start (Convert now / Play / reconvert): requested:
  // conversion, so show the progress tab in its waiting/error state
  // and stay there (the design ruling) instead of a dialog.
  const priorPage = currentMainPage(api);
  setProgress(api, {
    ...idleProgress(), status: 'waiting', reason,
    phase: headline, error: detail, queue: queue || [],
    summary: headline, finishedAt: Date.now(),
    priorPage: priorPage === F34_PROGRESS_PAGE_ID ? '' : priorPage,
  });
  showMainPage(api, F34_PROGRESS_PAGE_ID);
  api.sendNotification({
    id: 'fallout34-conversion-failed', type: 'warning',
    title: headline,
    message: 'See the Conversion tab for what is missing.',
    actions: [{
      title: 'Show progress',
      action: (dismiss) => {
        dismiss();
        showMainPage(api, F34_PROGRESS_PAGE_ID);
      },
    }],
  });
}

// Missing-master presentation (v0.3.9): ONE surface, same restraint
// as everywhere else. Conversion tab names each skipped mod and its
// missing masters plainly; Health Check carries the per-master
// entries with fixes; one deduped notification. Manual/Play focus
// the tab and stay; automatic will-deploy records the waiting state
// without stealing focus (deployment proceeds so the master mod
// itself can be installed/deployed, and skipped mods stay pending).
let lastMissingMasterSignature = '';
function missingMasterDetail(skipped, blocked) {
  const lines = [];
  (skipped || []).forEach(({ desc, missing }) => {
    lines.push(`• ${modLabel(desc)} was not converted — missing `
      + `master(s): ${missing.map((e) => e.original).join(', ')}.`);
    missing.forEach((e) => lines.push(`  ${e.guidance}`));
  });
  (blocked || []).forEach((b) => {
    lines.push(`• ${b.plugin} (${b.label}) is blocked — missing `
      + `master(s): ${b.missing.map((e) => e.original).join(', ')}. `
      + 'It is disabled in plugins.txt until the master is '
      + 'installed, so the game does not crash without explanation.');
  });
  lines.push('');
  lines.push('Install/enable the missing master mod(s) — Health '
    + 'Check has one entry per missing master with a fix link — '
    + 'then convert/deploy again.');
  return lines.join('\n');
}
function presentMissingMasters(api, reason, opts) {
  const o = opts || {};
  const entries = o.entries || [];
  const summary = o.summary
    || 'Missing masters — see the Conversion tab and Fallout 34 tab.';
  const detail = missingMasterDetail(o.skipped, o.blocked);
  ensureMissingMasterHealthChecks(api, entries);
  if (o.uiBegun) {
    finishConversionUi(api, {
      status: 'waiting', summary, error: detail,
      notify: reason !== 'will-deploy',
    });
    if (reason !== 'will-deploy') return;
  } else if (reason === 'manual') {
    const priorPage = currentMainPage(api);
    setProgress(api, {
      ...idleProgress(), status: 'waiting', reason,
      phase: 'Missing masters', error: detail, queue: o.queue || [],
      summary, finishedAt: Date.now(),
      priorPage: priorPage === F34_PROGRESS_PAGE_ID ? '' : priorPage,
    });
    showMainPage(api, F34_PROGRESS_PAGE_ID);
  } else {
    setProgress(api, {
      ...idleProgress(), status: 'waiting', reason,
      phase: 'Missing masters', error: detail, queue: o.queue || [],
      summary, finishedAt: Date.now(),
    });
  }
  const signature = entries.map((e) => e.key).join('|');
  if (reason === 'will-deploy'
    && signature === lastMissingMasterSignature) return;
  lastMissingMasterSignature = signature;
  api.sendNotification({
    id: 'fallout34-missing-masters', type: 'warning',
    title: 'Missing masters for Fallout 34',
    message: `${summary} `
      + entries.map((e) => `${e.original} (required by `
        + `${e.requiredBy})`).join('; ')
      + ' — see the Fallout 34 tab for fixes.',
    actions: [{
      title: 'Show progress',
      action: (dismiss) => {
        dismiss();
        showMainPage(api, F34_PROGRESS_PAGE_ID);
      },
    }],
  });
}

// The pipeline NEVER throws (v0.3.1): outcomes are returned as
// { converted } | { waiting, gate } | { halted, error } and exactly one
// surface is presented per outcome. v0.3.6 surface: the Conversion tab
// (focus switches there when conversion begins; success switches back
// to the prior page if the user is still on the tab; error/waiting
// stays) plus ONE progress notification updated in place and ONE
// completion/failure notice. The will-deploy handler turns `halted`
// into a controlled ProcessCanceled so deployment stops without
// Vortex's unhandled-error stack dialog. `hooks` exists for tests.
let lastPipelineOutcome = null;
async function runConversionPipeline(api, reason, profileId, hooks) {
  if (pipelinePromise) return pipelinePromise;
  const h = hooks || {};
  pipelinePromise = (async () => {
    const settings = getSettings(api);
    // Late base mod (v0.3.4): no creation here. The base mod is
    // created below only after the precondition gate passes and base
    // conversion is actually pending — never while waiting.
    const records = getPersistent(api).conversionRecords || {};
    // Fresh scan: will-deploy conversion gate must never decide on
    // a cached descriptor/hash (v0.3.23 cache correctness boundary).
    const described = enrichDescribedMods(api,
      (h.describeMods || describeMods)(api, profileId, { fresh: true }),
      records, { fresh: true });
    const pending = pendingConversions(
      described, records, installerVersion(settings));
    const basePending = h.basePending !== undefined
      ? h.basePending : baseConversionPending(api, settings);
    // Missing-master gating (v0.3.9): resolve every pending mod's
    // masters before converting anything. Convertible mods queue in
    // master-dependency (topological) order; mods with unresolved
    // masters are skipped and stay pending — never converted into
    // an unexplained crash.
    const dataHeaders = h.dataPluginHeaders !== undefined
      ? h.dataPluginHeaders
      : dataPluginHeadersSync(api, settings, { fresh: true });
    const resolution = h.resolveMasters
      ? h.resolveMasters({ described, pending, records, basePending })
      : resolveConversionMasters({
        described, pending, records, basePending,
        dataPlugins: dataHeaders
          ? dataHeaders.map((pl) => pl.name) : undefined,
      });
    const skipped = resolution.skipped || [];
    const skippedIds = skipped.map((entry) => entry.desc.id);
    ensureMissingMasterHealthChecks(api, resolution.entries || []);
    const computePostValidation = (pendingIdsOverride, reuseInitial) => {
      if (h.validateConverted) return h.validateConverted(api);
      // Nothing converted: initial fresh scan is still authoritative;
      // re-describing every mod here doubled deploy cost (v0.3.23).
      if (reuseInitial && !h.describeMods) {
        return validateConvertedMasters({
          described, records,
          pendingIds: pendingIdsOverride
            || pending.map((d) => d.id),
          dataPlugins: dataHeaders
            ? dataHeaders.map((pl) => pl.name) : undefined,
          dataPluginHeaders: dataHeaders || [],
          basePending: false,
        });
      }
      const freshRecords = getPersistent(api).conversionRecords || {};
      const freshDescribed = enrichDescribedMods(api,
        (h.describeMods || describeMods)(api, profileId, { fresh: true }),
        freshRecords, { fresh: true });
      const freshData = dataPluginHeadersSync(
        api, settings, { fresh: true });
      return validateConvertedMasters({
        described: freshDescribed,
        records: freshRecords,
        pendingIds: pendingIdsOverride
          || pending.map((d) => d.id),
        dataPlugins: freshData
          ? freshData.map((pl) => pl.name) : undefined,
        dataPluginHeaders: freshData || [],
        basePending: false,
      });
    };
    const recordBlockedPlugins = (post) => {
      try {
        setBlockedPluginsForProfile(api,
          profileId || currentFallout34ProfileId(api)
            || (activeFallout34Profile(api) || {}).id,
          post.blockedPlugins || []);
      } catch (err) { /* presentation still carries the warning */ }
      ensureMissingMasterHealthChecks(api, post.entries || []);
    };
    // Required source mods: correct mod type so deployment targets
    // source Data, never dedicated FO4 Data, and never conversion.
    assignSourceModTypes(api, described);
    // Unconverted source mods must never deploy originals to FO4.
    described.forEach((desc) => {
      if (isRequiredSourceDescriptor(desc)) return;
      const isPending = pending.some((p) => p.id === desc.id);
      if (isPending && actions && typeof actions.setModType === 'function'
        && desc.mod.type !== 'f34-pending') {
        api.store.dispatch(actions.setModType(GAME_ID, desc.id, 'f34-pending'));
      }
    });
    const queue = [
      ...(basePending
        ? [{ id: 'base', label: 'Fallout 3 + New Vegas (base games)',
          status: 'pending' }] : []),
      ...resolution.queue.map((desc) => ({
        id: desc.id, label: modLabel(desc), status: 'pending',
      })),
      ...skipped.map(({ desc }) => ({
        id: desc.id, label: modLabel(desc),
        status: 'skipped: missing master',
      })),
    ];
    if (!basePending && pending.length === 0) {
      // Nothing to convert, but post-conversion safety still runs:
      // a master removed/disabled after conversion must block its
      // dependent plugin with an explanation, not crash the game.
      const post = computePostValidation([], true);
      recordBlockedPlugins(post);
      lastWaitingSignature = '';
      if (post.blocked.length) {
        const summary = `${post.blocked.length} plugin(s) blocked `
          + 'by missing masters — see the Conversion tab and '
          + 'Fallout 34 tab.';
        presentMissingMasters(api, reason, {
          skipped: [], blocked: post.blocked, entries: post.entries,
          queue, summary,
        });
        lastPipelineOutcome = {
          converted: 0, waiting: true, blocked: post.blocked,
          blockedPlugins: post.blockedPlugins,
          missingMasters: post.entries,
        };
        return lastPipelineOutcome;
      }
      lastMissingMasterSignature = '';
      lastPipelineOutcome = { converted: 0 };
      return lastPipelineOutcome;
    }
    if (!basePending && resolution.queue.length === 0
      && skipped.length > 0) {
      // Every pending mod is master-blocked: nothing converts, the
      // installer does not run, deployment proceeds (skipped mods
      // stay f34-pending) and Play will not launch past this.
      const summary = `${skipped.length} mod(s) skipped — missing `
        + 'masters. Install/enable the master mod(s) first (see '
        + 'the Fallout 34 tab), then convert again.';
      presentMissingMasters(api, reason, {
        skipped, blocked: [], entries: resolution.entries,
        queue, summary,
      });
      lastPipelineOutcome = {
        converted: 0, waiting: true, skippedMods: skippedIds,
        missingMasters: resolution.entries,
      };
      return lastPipelineOutcome;
    }
    const updateState = installerUpdateState(api, settings);
    markConversionsStale(api, updateState);
    if (updateState.status === 'downgrade' && reason === 'will-deploy') {
      notifyInstallerUpdate(api, settings, false);
      lastPipelineOutcome = {
        converted: 0, waiting: true, skipped: true, downgrade: true,
        skippedMods: skippedIds, missingMasters: resolution.entries,
      };
      return lastPipelineOutcome;
    }
    // Precondition gate: folders + required dependencies present in the
    // dedicated copy. Unmet -> waiting, deployment allowed to proceed.
    const gate = h.checkPreconditions
      ? h.checkPreconditions(settings)
      : conversionPreconditions(settings, api);
    if (!gate.ok) {
      log('info', 'fallout34: conversion waiting on preconditions',
        { reason, missing: gate.missing });
      presentConversionWaiting(api, reason, gate, queue);
      lastPipelineOutcome = {
        converted: 0, waiting: true, skipped: true, gate,
        skippedMods: skippedIds, missingMasters: resolution.entries,
      };
      return lastPipelineOutcome;
    }
    lastWaitingSignature = '';
    if (basePending) {
      // Gate passed and conversion is about to run: NOW the base mod
      // appears (enabled, rules attached), ready to receive output.
      await (h.ensureBaseMod || ensureBaseMod)(api);
    }
    // Conversion begins: focus to the progress tab (the design ruling),
    // one progress notification updated in place from here on.
    resetConversionLogBuffer();
    beginConversionUi(api, reason, queue);
    const setQueueStatus = (id, status) => {
      const current = getProgress(api);
      setProgress(api, {
        queue: current.queue.map((q) => (q.id === id ? { ...q, status } : q)),
      });
    };
    try {
      let unitIndex = 0;
      if (basePending) {
        setQueueStatus('base', 'running');
        const result = await (h.runInstaller || runInstallerSilent)(api, {
          update: !!(records.base && records.base.exitCode === 0),
          onProgress: (line, source) => noteConversionLine(
            api, line, { index: 0 }, source),
        });
        if (!result || !result.ok) {
          if (result && result.alreadyRunning) {
            finishConversionUi(api, {
              status: 'error',
              summary: 'Another conversion is already running.',
              error: 'Another Fallout 34 conversion is already running. '
                + 'Wait for it to finish.',
              notify: false,
            });
            lastPipelineOutcome = { converted: 0, waiting: true, skipped: true, alreadyRunning: true };
            return lastPipelineOutcome;
          }
          const depFailure = result && result.dependencyFailure;
          if (depFailure && depFailure.isDependencyFailure) {
            // Race: gate passed, installer still refuses on dependencies
            // (e.g. MCM version). Waiting state, not a generic failure;
            // deployment proceeds so dependencies can land. Conversion
            // had begun, so the progress tab stays focused showing it.
            const raceGate = {
              ok: false,
              missingFolders: [],
              missingDependencies: depFailure.missing.length
                ? depFailure.missing : ['(see installer log)'],
              missing: depFailure.missing,
            };
            setQueueStatus('base', 'waiting');
            finishConversionUi(api, {
              status: 'waiting',
              summary: 'Conversion waiting on required mods — see the '
                + 'Conversion tab.',
              error: raceGate.missingDependencies
                .map((m) => `• Required mod missing from the dedicated `
                  + `Fallout 4 copy: ${m}`).join('\n')
                + '\n\nInstall the missing dependencies, deploy so they '
                + 'land in the dedicated copy, then convert again.',
              logPath: result.logPath || '',
              notify: reason !== 'will-deploy',
            });
            if (reason === 'will-deploy') {
              presentConversionWaiting(api, reason, raceGate, queue);
            }
            lastPipelineOutcome = { converted: 0, waiting: true, skipped: true, gate: raceGate };
            return lastPipelineOutcome;
          }
          const detail = result && result.error
            ? `Installer failed to start: ${result.error.message}`
            : `Installer exited with code ${result ? result.code : '?'}`
              + (result && result.logPath ? `\nLog: ${result.logPath}` : '')
              + (result && result.tail
                ? `\n\nLast output:\n${result.tail}` : '');
          const err = new Error(`Base conversion failed. ${detail}`);
          err.logPath = result && result.logPath;
          throw err;
        }
        setQueueStatus('base', 'done');
        unitIndex += 1;
        // Cobalt's own stale check against the new master. Pending
        // mods reconvert regardless (installer-version mismatch), so
        // a check failure never blocks the pipeline.
        if (!h.runInstaller && resolution.queue.length) {
          await runStaleConvertedCheck(api, settings, resolution.queue);
        }
      }
      const modFailures = [];
      for (const desc of resolution.queue) {
        setQueueStatus(desc.id, 'running');
        setProgress(api, { phase: `Converting ${modLabel(desc)}` });
        const index = unitIndex;
        try {
          // eslint-disable-next-line no-await-in-loop
          await (h.convertMod || convertOneMod)(api, settings, desc,
            (line, source) => noteConversionLine(
              api, line, { index }, source));
          setQueueStatus(desc.id, 'done');
        } catch (err) {
          // v0.3.32: one mod failing must not strand the rest of
          // the queue (the FO3 test mod sat pending after the NV test mod failed).
          setQueueStatus(desc.id, 'failed');
          modFailures.push({ desc, err });
          log('error', 'fallout34: mod conversion failed; '
            + 'continuing queue', { id: desc.id, err });
        }
        unitIndex += 1;
      }
      if (modFailures.length) {
        const doneCount = resolution.queue.length - modFailures.length;
        throw new Error(
          `${modFailures.length} mod(s) failed to convert`
          + (doneCount ? ` (${doneCount} converted)` : '') + ': '
          + modFailures.map(({ desc, err }) => `${modLabel(desc)} — `
            + `${err.message || err}`).join('\n'));
      }
      // Belt and braces: validate converted/FO4 plugin headers
      // against the deployable set before deployment writes
      // plugins.txt. Blocked plugins are forced disabled there.
      const post = computePostValidation(skippedIds);
      recordBlockedPlugins(post);
      const convertedCount = resolution.queue.length;
      if (skipped.length || post.blocked.length) {
        const summary = `Converted ${convertedCount} mod(s)`
          + `${basePending ? ' + base games' : ''}; `
          + (skipped.length
            ? `${skipped.length} skipped — missing masters. ` : '')
          + (post.blocked.length
            ? `${post.blocked.length} plugin(s) blocked — missing `
              + 'masters. ' : '')
          + 'See the Conversion tab and Fallout 34 tab.';
        const entries = [...(resolution.entries || [])];
        const seenKeys = new Set(entries.map((e) => e.key));
        (post.entries || []).forEach((e) => {
          if (!seenKeys.has(e.key)) { seenKeys.add(e.key); entries.push(e); }
        });
        presentMissingMasters(api, reason, {
          skipped, blocked: post.blocked, entries, queue, summary,
          uiBegun: true,
        });
        lastPipelineOutcome = {
          converted: convertedCount, base: basePending, waiting: true,
          skippedMods: skippedIds, blocked: post.blocked,
          blockedPlugins: post.blockedPlugins, missingMasters: entries,
        };
        return lastPipelineOutcome;
      }
      lastMissingMasterSignature = '';
      const summary = `Converted ${convertedCount} mod(s)`
        + `${basePending ? ' + base games' : ''}.`;
      finishConversionUi(api, { status: 'done', summary });
      lastPipelineOutcome = { converted: convertedCount, base: basePending };
      return lastPipelineOutcome;
    } catch (err) {
      // Genuine failure after preconditions were met: halt deployment
      // so a half-converted state never deploys; stay on the progress
      // tab showing the cause (the design ruling). The handler converts
      // `halted` to ProcessCanceled.
      log('error', 'fallout34: conversion failed, halting deployment', err);
      finishConversionUi(api, {
        status: 'error',
        summary: 'Conversion failed — deployment was halted. See the '
          + 'Conversion tab.',
        error: `${err.message}\n\nDeployment was halted so a `
          + 'half-converted state is not deployed. Fix the cause, then '
          + 'deploy again or use Convert now.',
        logPath: err.logPath || '',
      });
      lastPipelineOutcome = { converted: 0, halted: true, error: err };
      return lastPipelineOutcome;
    }
  })();
  try {
    return await pipelinePromise;
  } catch (err) {
    // Defensive: unexpected errors outside the conversion try block
    // (base-mod creation, mod description) get the same single surface.
    log('error', 'fallout34: pipeline unexpected error', err);
    try {
      finishConversionUi(api, {
        status: 'error',
        summary: 'Conversion failed — deployment was halted. See the '
          + 'Conversion tab.',
        error: `${err.message}\n\nDeployment was halted so a `
          + 'half-converted state is not deployed.',
      });
    } catch (surfaceErr) { /* nothing left to surface with */ }
    lastPipelineOutcome = { converted: 0, halted: true, error: err };
    return lastPipelineOutcome;
  } finally {
    pipelinePromise = null;
  }
}

// Controlled deployment cancellation. Vortex's util.ProcessCanceled is
// the recognised "stop this process, it was handled" error; throwing it
// from will-deploy halts deployment without the unhandled-error stack
// dialog. Fallback: a named error with the same shape.
function deploymentCanceledError(message) {
  // v0.3.33: construct the way Vortex's own code does —
  // `new ProcessCanceled(message)` (util/CustomErrors). The .32
  // Reflect.construct path still surfaced live as 'Class
  // constructor ProcessCanceled cannot be invoked without new'
  // plus an unhandled will-deploy stack, i.e. Vortex did not
  // recognise the thrown shape. Direct `new` first, Reflect as
  // fallback, plain named error last.
  if (util && typeof util.ProcessCanceled === 'function') {
    try {
      const err = new util.ProcessCanceled(message);
      err.data = { kind: 'process-canceled' };
      err.f34DeploymentCanceled = true;
      return err;
    } catch (err) { /* try Reflect below */ }
    try {
      const err = Reflect.construct(util.ProcessCanceled,
        [message, { kind: 'process-canceled' }]);
      err.f34DeploymentCanceled = true;
      return err;
    } catch (err) { /* fall through */ }
  }
  const err = new Error(message);
  err.name = 'ProcessCanceled';
  err.data = { kind: 'process-canceled' };
  err.f34DeploymentCanceled = true;
  return err;
}
function isDeploymentCanceled(err) {
  return !!err && (err.f34DeploymentCanceled === true
    || (err.data && err.data.kind === 'process-canceled')
    || err.name === 'ProcessCanceled'
    || (util && typeof util.ProcessCanceled === 'function'
      && err instanceof util.ProcessCanceled));
}

// Auto-retry after deployment (v0.3.30, live testing:
// gate waited deploy-needed at will-deploy (deployment purged /
// not yet landed), deployment then restored the dependency
// files, but nothing re-ran conversion — two test mods (one FO3, one NV)
// sat awaiting while prerequisites read Present. On did-deploy,
// if the last pipeline outcome was gate-waiting and a FRESH gate
// now passes, emit one more deploy-mods: its will-deploy runs
// conversion, then deployment lands converted output. One retry
// per waiting signature; a still-failing gate never loops.
let conversionRetrySignature = '';
function maybeRetryConversionAfterDeploy(api, profileId, hooks) {
  const h = hooks || {};
  try {
    const outcome = h.outcome !== undefined
      ? h.outcome : lastPipelineOutcome;
    if (!outcome || !outcome.waiting || !outcome.gate) return false;
    if (resetInProgress) return false;
    if (typeof playFlowRunning !== 'undefined' && playFlowRunning) return false;
    const settings = getSettings(api);
    if (!settings.autoConvert) return false;
    const signature = (outcome.gate.missing || []).join('|');
    if (signature && signature === conversionRetrySignature) {
      return false;
    }
    const gate = h.checkPreconditions
      ? h.checkPreconditions(settings)
      : conversionPreconditions(settings, api);
    if (!gate.ok) return false;
    conversionRetrySignature = signature;
    log('info', 'fallout34: gate now passes after deployment; '
      + 'retrying conversion via deploy', { profileId });
    const emit = h.emit || ((...args) => api.events.emit(...args));
    emit('deploy-mods', () => {});
    return true;
  } catch (err) {
    log('warn', 'fallout34: conversion retry after deploy failed', err);
    return false;
  }
}

// will-deploy handler factory (exported for tests). Catches everything:
// waiting -> resolve (deployment proceeds); halted -> throw controlled
// ProcessCanceled (deployment stops, no unhandled rejection); raw
// pipeline errors -> one dialog + ProcessCanceled.
function makeWillDeployHandler(api, pipeline) {
  const run = pipeline || runConversionPipeline;
  return async (profileId) => {
    const profile = selectors.profileById(api.getState(), profileId);
    if (!profile || profile.gameId !== GAME_ID) return;
    const settings = getSettings(api);
    if (resetInProgress || !settings.autoConvert) return;
    let result;
    try {
      result = await run(api, 'will-deploy', profileId);
    } catch (err) {
      if (isDeploymentCanceled(err)) throw err;
      log('error', 'fallout34: will-deploy pipeline error', err);
      try {
        finishConversionUi(api, {
          status: 'error',
          summary: 'Conversion failed — deployment was halted. See '
            + 'the Conversion tab.',
          error: `${err.message}\n\nDeployment was halted so a `
            + 'half-converted state is not deployed.',
        });
      } catch (surfaceErr) { /* nothing left to surface with */ }
      throw deploymentCanceledError(
        'Fallout 34 conversion failed; deployment halted.');
    }
    if (result && result.halted) {
      throw deploymentCanceledError(
        'Fallout 34 conversion failed; deployment halted.');
    }
    // waiting / skipped / converted: deployment proceeds.
  };
}

// Converted-info dialog (item 12): right-click mod action.
function showConvertedInfo(api, modId) {
  const records = getPersistent(api).conversionRecords || {};
  const rec = records[modId];
  const described = describeMods(api).find((d) => d.id === modId);
  const origin = rec ? rec.origin : (described && described.origin);
  const stale = described && rec
    ? rec.sourceHash !== described.sourceHash
      && described.mod.type === 'f34-pending'
    : !rec;
  const lines = [
    `Source game: ${origin === 'fo3' ? 'Fallout 3'
      : origin === 'fnv' ? 'Fallout New Vegas' : 'Fallout 4 / unknown'}`,
    rec ? `Converted: ${rec.convertedAt || 'unknown'}`
      : 'Converted: not yet',
    rec ? `Installer version: ${rec.installerVersion || 'unknown'}` : '',
    rec && rec.outputPlugins
      ? `Converted plugin(s): ${rec.outputPlugins.join(', ')}` : '',
    `Status: ${!rec ? 'waiting to convert'
      : stale ? 'stale — reconversion pending' : 'up to date'}`,
  ].filter(Boolean).join('\n');
  api.showDialog('info', `Fallout 34 — ${modId}`, { text: lines }, [
    { label: 'Close' },
    { label: 'Open converted folder' },
    { label: 'Open original source' },
    { label: 'Reconvert now' },
  ]).then((result) => {
    if (!result) return;
    const openDir = (dir) => {
      if (dir && util && typeof util.opn === 'function') util.opn(dir);
    };
    if (result.action === 'Open converted folder' && described) {
      openDir(described.dir);
    } else if (result.action === 'Open original source') {
      openDir(rec && rec.cacheDir
        ? rec.cacheDir
        : path.join(holdingRoot(api), 'source-cache', modId));
    } else if (result.action === 'Reconvert now') {
      const all = { ...(getPersistent(api).conversionRecords || {}) };
      delete all[modId];
      setPersistent(api, 'conversionRecords', all);
      runConversionPipeline(api, 'reconvert').catch(() => {});
    }
  }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Native profile sync (v0.3.12, adopted: main()
// registers the shared Fallout 4 plugins.txt + loadorder.txt as
// Fallout 34 profile files, so Vortex itself stores a copy in each
// Fallout 34 profile and swaps copies on profile switches — the same
// filing system native Fallout 4 profiles use. Vortex copies bytes; it
// does not know what Fallout 34's list should contain. This extension
// therefore recomputes/writes both files on Fallout 34 activation,
// profile change, deployment, startup-if-active, load-order changes
// and Play preparation. There is no runtime capture/restore swap:
// switching away must leave Vortex's import/export to do its job.
// Redirect launch (optional, default off) still starts F4SE with
// LOCALAPPDATA pointed at a dedicated folder.
// ---------------------------------------------------------------------------
function fallout4AppDataFolderName(discovery) {
  const entry = discovery || {};
  const store = String(typeof entry === 'string'
    ? entry : (entry.store || entry.storeId || entry.platform || ''))
    .toLowerCase().replace(/[^a-z0-9]/g, '');
  const gamePath = String(typeof entry === 'string'
    ? '' : (entry.path || '')).toLowerCase().replace(/\//g, '\\');
  if (store.includes('epic') || gamePath.includes('\\epic games\\')
    || gamePath.includes('epicgames')) {
    return 'Fallout4 EPIC';
  }
  if (store.includes('xbox') || store.includes('microsoft')
    || store === 'ms' || store.includes('windowsstore')
    || gamePath.includes('\\windowsapps\\')
    || gamePath.includes('\\xboxgames\\')
    || gamePath.includes('microsoftstore')) {
    return 'Fallout4 MS';
  }
  return 'Fallout4';
}
function fallout4Discovery(api) {
  try {
    const discovered = (((api.getState().settings || {}).gameMode) || {})
      .discovered || {};
    return discovered.fallout4 || {};
  } catch (err) {
    return {};
  }
}
function sharedFallout4AppDataDir(api) {
  const localAppData = process.env.LOCALAPPDATA
    || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData,
    fallout4AppDataFolderName(api ? fallout4Discovery(api) : {}));
}
function pluginsTxtPath(api) {
  return path.join(sharedFallout4AppDataDir(api), 'plugins.txt');
}
function loadOrderTxtPath(api) {
  return path.join(sharedFallout4AppDataDir(api), 'loadorder.txt');
}

// Single-writer funnel: FBLO serialize, activation/profile-change,
// did-deploy, startup, Play/launch preparation and redirect-copy
// refresh all queue through here, in call order, so two writers can
// never interleave a scan/write pair and leave a stale order in the
// shared files. FBLO serialize persists the per-profile user order
// first, then queues its write; a deploy completing during that write
// queues its own refresh after it and rebuilds from the persisted
// order + freshly deployed Data. Deserialize only reads.
let pluginsTxtWriteQueue = Promise.resolve();
let profileSwitchState = null;
function enqueuePluginsTxtWrite(task) {
  const run = pluginsTxtWriteQueue.then(task, task);
  pluginsTxtWriteQueue = run.catch(() => {});
  return run;
}
function isFallout34Active(api) {
  try {
    return !!selectors && typeof selectors.activeGameId === 'function'
      && selectors.activeGameId(api.getState()) === GAME_ID;
  } catch (err) {
    return false;
  }
}
// Origin for one mod entry, for the Mods-tab Origin column and load
// order mapping. Base mod is Fallout 34 itself; converted mods keep
// their FO3/FNV origin; everything else in the mixed list is FO4.
const originCalcCache = new Map();
function modOrigin(api, mod) {
  // Total/defensive (v0.3.16): this runs inside the Mods table
  // calc, so a throw here takes the whole Mods page down with
  // "Failed to render" (testing, first mod rows).
  // Never throw; malformed mod/attrs/staging degrade to Fallout 4.
  try {
    if (!mod || typeof mod !== 'object') return 'fo4';
    if (mod.id === BASE_MOD_ID) return 'f34';
    const records = (getPersistent(api) || {}).conversionRecords || {};
    const record = (mod.id && records[mod.id]) || {};
    const attrs = (mod.attributes && typeof mod.attributes === 'object')
      ? mod.attributes : {};
    const cacheKey = [mod.id || '', mod.installationPath || '',
      mod.type || '', record.sourceHash || record.convertedAt || '',
      attrs.domainName || attrs.gameId || attrs.nexusGameId || '',
      attrs.f34Origin || ''].join('|');
    if (originCalcCache.has(cacheKey)) return originCalcCache.get(cacheKey);
    // Staging evidence: plugin names + masters (F34_* patch, masters
    // from multiple converted games) can promote to Fallout 34.
    let pluginNames = Array.isArray(record.outputPlugins)
      ? [...record.outputPlugins] : [];
    let masters = [];
    try {
      const staging = stagingPath(api);
      const dir = staging
        ? path.join(staging,
          String(mod.installationPath || mod.id || '')) : '';
      const evidence = pluginEvidenceInModDir(dir);
      pluginNames.push(...evidence.names);
      masters.push(...evidence.masters);
    } catch (err) { /* evidence is best-effort */ }
    const domain = attrs.domainName || attrs.gameId
      || attrs.nexusGameId || '';
    let origin = classifyOriginEvidence({
      explicitOrigin: attrs.f34Origin || null,
      domainOrigin: domain === 'fallout3' ? 'fo3'
        : (domain === 'newvegas' || domain === 'falloutnv') ? 'fnv'
          : domain === 'fallout4' ? 'fo4' : null,
      recordOrigin: record.origin || null,
      communityPlugin: !!(record.communityPlugin
        || attrs.f34CommunityPlugin || attrs.communityPlugin),
      pluginNames,
      masters,
    });
    if (!origin && mod.archiveId) {
      try {
        const dl = ((((api.getState().persistent || {}).downloads || {})
          .files || {})[mod.archiveId]) || null;
        origin = sourceGameToOrigin(dl ? downloadSourceGame(dl) : '');
      } catch (err) { origin = null; }
    }
    origin = origin || 'fo4';
    if (originCalcCache.size > 500) originCalcCache.clear();
    originCalcCache.set(cacheKey, origin);
    return origin;
  } catch (err) {
    return 'fo4';
  }
}
function makeOriginTableAttribute(api) {
  // Shape per Vortex 2.10.1 types/ITableAttribute.ts: `edit` is
  // REQUIRED ({} = readonly; TableDetail dereferences
  // attribute.edit.*), there is no `isFilterable` (filtering is
  // `filter: ITableFilter`), and native columns carry
  // condition/isToggleable/isDefaultVisible. v0.3.8-v0.3.15 omitted
  // `edit` and invented `isFilterable: true`; with no mod rows the
  // page rendered, with test mods rows it went red "Failed to
  // render" (testing).
  return {
    id: 'fallout34-origin',
    name: 'Origin',
    description: 'Which game this mod belongs to: Fallout 3, Fallout '
      + 'New Vegas (converted), or Fallout 4. Fallout 34 means the base '
      + 'conversion, installer community-plugin output, or a cross-game '
      + 'patch. All share one Mods list in the Fallout 34 profile.',
    icon: 'filter',
    placement: 'table',
    position: 90,
    condition: () => isFallout34Active(api),
    calc: (mod) => {
      try {
        return isFallout34Active(api)
          ? originLabel(modOrigin(api, mod)) : '';
      } catch (err) {
        return '';
      }
    },
    isSortable: true,
    isGroupable: true,
    isToggleable: true,
    isDefaultVisible: true,
    edit: {},
  };
}
// Plugin filename -> owning mod, from conversion records first
// (converted output belongs to the original FO3/FNV entry), then
// staging folders of base/FO4/converted mods. Pending FO3/FNV
// staging holds originals and is deliberately NOT an owner source:
// original plugins must never be mapped into the FO4 load order.
function pluginOwnerMap(api) {
  let cacheKey = '';
  try {
    cacheKey = healthStateFingerprint(api, 'owners');
    if (ownerMapCache && ownerMapCache.key === cacheKey) {
      perfStats.ownerMapCacheHits += 1;
      return ownerMapCache.owners;
    }
  } catch (err) { cacheKey = ''; }
  perfStats.ownerMapScans += 1;
  const owners = new Map();
  const records = getPersistent(api).conversionRecords || {};
  Object.keys(records).forEach((modId) => {
    const rec = records[modId] || {};
    (rec.outputPlugins || []).forEach((name) => {
      owners.set(String(name).toLowerCase(), {
        modId, origin: rec.origin || 'fo4',
      });
    });
  });
  let described = [];
  try { described = describeMods(api); } catch (err) { described = []; }
  described.forEach((desc) => {
    const converted = !!records[desc.id];
    if (desc.id !== BASE_MOD_ID && desc.origin !== 'fo4'
      && desc.origin !== 'f34' && !converted) {
      return;
    }
    [desc.dir, desc.dir ? path.join(desc.dir, 'Data') : ''].forEach((dir) => {
      if (!dir) return;
      let entries = [];
      try { entries = nodeFs.readdirSync(dir); } catch (err) { return; }
      entries.filter((f) => /\.(esm|esp|esl)$/i.test(f)).forEach((name) => {
        const lower = name.toLowerCase();
        if (!owners.has(lower)) {
          owners.set(lower, {
            modId: desc.id,
            origin: desc.id === BASE_MOD_ID ? 'f34' : desc.origin,
          });
        }
      });
    });
  });
  if (cacheKey) ownerMapCache = { key: cacheKey, owners };
  return owners;
}
let lastScannedPluginsByName = {};
async function scanDataPlugins(api) {
  const settings = getSettings(api);
  const fo4Path = settings.dedicatedFo4Path;
  if (!fo4Path) return null;
  const dataDir = path.join(fo4Path, 'Data');
  let entries;
  try {
    entries = await fs.readdirAsync(dataDir);
  } catch (err) {
    log('warn', 'fallout34: cannot scan Data for plugins', err);
    return null;
  }
  const owners = pluginOwnerMap(api);
  // Required source originals never belong in dedicated Data; a
  // stray copy (manual copy, pre-v0.3.20 deployment) is excluded
  // from load order / plugins.txt / LOOT rather than enabled into
  // a missing-master crash. File itself is left untouched:
  // Vortex-owned copies are removed by purge/redeploy, unmanaged
  // copies are the to delete (v0.3.26).
  const names = entries.filter((f) => /\.(esm|esp|esl)$/i.test(f)
    && !isRequiredSourcePluginName(f));
  // Batched parallel header reads with stat-validated cache
  // (v0.3.23): was one sequential awaited 64KB read per plugin on
  // every load-order write / LOOT sort / serialize.
  const plugins = new Array(names.length);
  const readOne = async (name, index) => {
    const filePath = path.join(dataDir, name);
    let header = null;
    let stat = null;
    try { stat = nodeFs.statSync(filePath); } catch (err) { stat = null; }
    const hit = stat ? pluginHeaderCache.get(filePath) : null;
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
      perfStats.headerCacheHits += 1;
      header = hit.header;
    } else {
      perfStats.headerReads += 1;
      try {
        const fd = await fs.openAsync(filePath, 'r');
        try {
          const buf = Buffer.alloc(65536);
          const { bytesRead } = await fs.readAsync(
            fd, buf, 0, buf.length, 0);
          header = parsePluginHeader(buf.slice(0, bytesRead));
        } finally { await fs.closeAsync(fd); }
      } catch (err) { header = null; }
      if (stat) {
        if (pluginHeaderCache.size > 2000) pluginHeaderCache.clear();
        pluginHeaderCache.set(filePath, {
          mtimeMs: stat.mtimeMs, size: stat.size, header,
        });
      }
    }
    const owner = owners.get(name.toLowerCase()) || {};
    plugins[index] = {
      name,
      // LOOT must never be handed dummy/corrupt plugin files: empty
      // marker .esp files used in staged testing and truncated
      // downloads have no TES4 header and are excluded from libloot
      // load/sort, then retained in the final order with a warning.
      headerValid: !!header,
      light: header ? header.light : name.toLowerCase().endsWith('.esl'),
      masters: header ? header.masters : [],
      modId: owner.modId,
      origin: owner.origin || (isLockedPlugin(name)
        || pluginCategory(name) === 4 ? 'f34' : 'fo4'),
    };
  };
  for (let i = 0; i < names.length; i += 16) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.all(names.slice(i, i + 16)
      .map((name, j) => readOne(name, i + j)));
  }
  lastScannedPluginsByName = Object.fromEntries(
    plugins.map((plugin) => [plugin.name.toLowerCase(), plugin]));
  return plugins;
}
// Current shared plugins.txt is only trusted as this Fallout 34
// profile's current order when it is byte-identical to what this
// extension last wrote for that same profile. Otherwise it may be a
// Fallout 4 profile's exported file (first-ever Fallout 34 profile),
// an external edit, or another Fallout 34 profile's file, and must not
// seed this profile's order.
async function trustedCurrentPluginOrder(api, profileId) {
  const persistent = getPersistent(api);
  const lastWritten = (persistent.lastWrittenProfileFiles || {})[
    profileId || 'unknown'];
  if (!lastWritten || !lastWritten.plugins) return [];
  try {
    const current = await fs.readFileAsync(pluginsTxtPath(api), 'utf8');
    return current === lastWritten.plugins
      ? parsePluginsTxt(current) : [];
  } catch (err) {
    return [];
  }
}
async function buildCurrentLoadOrderEntries(api, profileId) {
  const targetProfileId = profileId || currentFallout34ProfileId(api)
    || (activeFallout34Profile(api) || {}).id || '';
  if (targetProfileId) migrateLegacyProfileState(api, targetProfileId);
  const plugins = await scanDataPlugins(api);
  if (!plugins) return null;
  const persistent = getPersistent(api);
  return buildLoadOrderEntries({
    plugins,
    blockedPlugins: blockedPluginsForProfile(
      persistent, targetProfileId),
    storedOrder: storedLoadOrderForProfile(
      persistent, targetProfileId),
    currentOrder: await trustedCurrentPluginOrder(
      api, targetProfileId),
    logOrder: persistent.logPluginOrder || [],
  });
}
async function computeProfileFileContents(api, explicitEntries, profileId) {
  const entries = explicitEntries
    || await buildCurrentLoadOrderEntries(api, profileId);
  if (!entries) return null;
  return {
    entries,
    plugins: renderPluginsTxtEntries(entries),
    loadorder: renderLoadOrderEntries(entries),
  };
}
async function computePluginsTxtContent(api, explicitEntries, profileId) {
  const contents = await computeProfileFileContents(
    api, explicitEntries, profileId);
  return contents ? contents.plugins : null;
}
// Pure did-deploy guard. Vortex profile switching deploys profiles in
// an order that is not simply "the active one":
// - Cross-game into Fallout 34 may deploy the pending last-active
//   Fallout 34 profile, then import the live files into it. Writing
//   that profile's recomputed files during its did-deploy is exactly
//   what prevents Fallout 4 content being captured as Fallout 34's.
// - Same-game Fallout 34 A -> B exports B before deploying outgoing A.
//   A's did-deploy must not overwrite B; profile-did-change recomputes B.
// - Switching away from Fallout 34: never write shared files.
function didDeployWriteDecision(input) {
  const opts = input || {};
  if (opts.deployedGameId !== GAME_ID) {
    return { write: false, reason: 'not-fallout34' };
  }
  const deployedProfileId = opts.deployedProfileId || '';
  if (opts.switchToGameId === GAME_ID
    && opts.switchFromGameId !== GAME_ID) {
    return {
      write: true, profileId: deployedProfileId,
      allowInactiveDuringSwitch: true,
      reason: 'cross-game-into-fallout34',
    };
  }
  if (opts.switchToGameId === GAME_ID
    && opts.switchFromGameId === GAME_ID) {
    return deployedProfileId
      && deployedProfileId === opts.switchToProfileId
      ? {
        write: true, profileId: deployedProfileId,
        allowInactiveDuringSwitch: true,
        reason: 'same-game-target',
      }
      : { write: false, reason: 'same-game-outgoing-profile' };
  }
  if (opts.switchToProfileId || opts.switchToGameId) {
    return { write: false, reason: 'switching-away' };
  }
  if (opts.activeGameId !== GAME_ID) {
    return { write: false, reason: 'fallout34-not-active' };
  }
  if (opts.activeProfileId && deployedProfileId
    && opts.activeProfileId !== deployedProfileId) {
    return { write: false, reason: 'not-active-profile' };
  }
  return {
    write: true, profileId: deployedProfileId || opts.activeProfileId || '',
    allowInactiveDuringSwitch: false, reason: 'active-profile',
  };
}
function profileFileWriteAllowed(api, profileId, options) {
  const opts = options || {};
  if (opts.allowInactiveDuringSwitch) {
    // Only the profile switch Vortex is currently performing can
    // authorize writing before Fallout 34 becomes the active game:
    // either the target Fallout 34 profile, or a Fallout 34 profile
    // being deployed on the way into Fallout 34 (pending profile).
    if (!profileSwitchState
      || profileSwitchState.toGameId !== GAME_ID) return false;
    if (profileId && profileSwitchState.toProfileId === profileId) {
      return true;
    }
    const deployed = profileId
      ? profileByIdFromState(api, profileId) : null;
    return profileSwitchState.fromGameId !== GAME_ID
      && !!deployed && deployed.gameId === GAME_ID;
  }
  if (!isFallout34Active(api)) return false;
  const activeProfileId = currentFallout34ProfileId(api);
  return !activeProfileId || !profileId
    || activeProfileId === profileId;
}
let profileFileTempCounter = 0;
async function writeFileAtomic(target, content) {
  await fs.ensureDirWritableAsync(path.dirname(target));
  profileFileTempCounter += 1;
  const temp = `${target}.fallout34-tmp-${process.pid}-`
    + `${Date.now()}-${profileFileTempCounter}`;
  try {
    await fs.writeFileAsync(temp, content);
    if (fs && typeof fs.renameAsync === 'function') {
      await fs.renameAsync(temp, target);
    } else if (process.platform === 'win32') {
      nodeFs.renameSync(temp, target);
    } else {
      // Harness/non-Windows fallback: no rename stub, write directly.
      await fs.writeFileAsync(target, content);
      try { nodeFs.unlinkSync(temp); } catch (err) { /* stub temp */ }
    }
  } catch (err) {
    try { nodeFs.unlinkSync(temp); } catch (cleanupErr) { /* ignore */ }
    // A failed temp/rename must not leave the shared file stale when a
    // plain write would work (read-only temp naming, AV interference).
    await fs.writeFileAsync(target, content);
  }
}
async function writeProfileFilesNow(api, explicitEntries, options) {
  const opts = typeof options === 'string'
    ? { profileId: options } : (options || {});
  const profileId = opts.profileId || currentFallout34ProfileId(api)
    || (activeFallout34Profile(api) || {}).id || '';
  if (!profileFileWriteAllowed(api, profileId, opts)) {
    await refreshRedirectPluginsTxtNow(
      api, explicitEntries, null, profileId);
    return { skipped: 'fallout34-not-active-or-stale-profile' };
  }
  const contents = await computeProfileFileContents(
    api, explicitEntries, profileId);
  if (!contents) return { skipped: 'no-content' };
  // Recheck after the scan/awaits: a profile switch may have begun or
  // completed while Data was being scanned. Writing now could put this
  // profile's list into another profile's live slot.
  if (!profileFileWriteAllowed(api, profileId, opts)) {
    return { skipped: 'profile-changed-during-write' };
  }
  const pluginsTarget = pluginsTxtPath(api);
  const loadOrderTarget = loadOrderTxtPath(api);
  await writeFileAtomic(loadOrderTarget, contents.loadorder);
  await writeFileAtomic(pluginsTarget, contents.plugins);
  const persistent = getPersistent(api);
  setPersistent(api, 'lastWrittenProfileFiles', {
    ...(persistent.lastWrittenProfileFiles || {}),
    [profileId || 'unknown']: {
      plugins: contents.plugins,
      loadorder: contents.loadorder,
      writtenAt: new Date().toISOString(),
      reason: opts.reason || '',
    },
  });
  await refreshRedirectPluginsTxtNow(
    api, contents.entries, contents, profileId);
  log('info', 'fallout34: wrote plugins.txt + loadorder.txt', {
    profileId, pluginsTarget, loadOrderTarget,
    reason: opts.reason || '',
  });
  return {
    written: true, profileId,
    pluginsPath: pluginsTarget, loadOrderPath: loadOrderTarget,
    contents,
  };
}
const pendingProfileWrites = new Map();
function writeProfileFiles(api, explicitEntries, options) {
  const opts = typeof options === 'string'
    ? { profileId: options } : (options || {});
  // Coalesce queued duplicate writes (v0.3.23): profile/gamemode/
  // serialize/did-deploy bursts queued identical recomputes. Key
  // includes snapshot generation, so a deploy/install invalidation
  // between requests never merges into a pre-change write; explicit
  // entry lists key on their contents.
  const entriesKey = explicitEntries
    ? explicitEntries.map((e) => `${e.name}:${e.enabled ? 1 : 0}`).join('|')
    : '';
  const key = [opts.profileId || '', healthSnapshotGeneration,
    opts.allowInactiveDuringSwitch ? 1 : 0, entriesKey].join('|');
  if (pendingProfileWrites.has(key)) {
    return pendingProfileWrites.get(key);
  }
  const promise = enqueuePluginsTxtWrite(
    () => writeProfileFilesNow(api, explicitEntries, options));
  pendingProfileWrites.set(key, promise);
  promise.catch(() => {}).finally(() => {
    if (pendingProfileWrites.get(key) === promise) {
      pendingProfileWrites.delete(key);
    }
  });
  return promise;
}
// Backwards-compatible name for existing callers/tests. It now writes
// both registered profile files, never a capture/restore swap.
function writePluginsTxt(api, explicitEntries, options) {
  return writeProfileFiles(api, explicitEntries, options);
}
// Dedicated LOCALAPPDATA-redirect copies (holding/game-appdata). Safe
// to refresh regardless of active game; only maintained when the
// redirect launch option is on, or contents were just computed.
async function refreshRedirectPluginsTxtNow(
  api, explicitEntries, contentsIn, profileId) {
  const settings = getSettings(api);
  if (!settings.redirectLaunch) return false;
  const contents = contentsIn && contentsIn.plugins
    ? contentsIn
    : await computeProfileFileContents(
      api, explicitEntries, profileId);
  if (!contents) return false;
  const pluginsDir = path.join(holdingRoot(api), 'game-appdata',
    fallout4AppDataFolderName(fallout4Discovery(api)));
  await writeFileAtomic(
    path.join(pluginsDir, 'loadorder.txt'), contents.loadorder);
  await writeFileAtomic(
    path.join(pluginsDir, 'plugins.txt'), contents.plugins);
  return true;
}
function refreshRedirectPluginsTxt(api, explicitEntries, profileId) {
  return enqueuePluginsTxtWrite(
    () => refreshRedirectPluginsTxtNow(
      api, explicitEntries, null, profileId));
}
// Stored profile copies live under Vortex userData, separated by game
// and profile. Seeding is migration-only and never overwrites an
// existing stored copy unless the caller has recomputed authoritative
// Fallout 34 contents for the currently active Fallout 34 profile.
function storedProfileFilePath(gameId, profileId, fileName, userDataDir) {
  const root = userDataDir || vortexUserDataDir();
  return root && profileId
    ? path.join(root, gameId, 'profiles', profileId, fileName) : '';
}
function seedStoredProfileFile(
  gameId, profileId, fileName, content, options) {
  const opts = options || {};
  const target = storedProfileFilePath(
    gameId, profileId, fileName, opts.userDataDir);
  if (!target || !content) return false;
  try {
    if (!opts.overwrite && nodeFs.existsSync(target)) return false;
    nodeFs.mkdirSync(path.dirname(target), { recursive: true });
    const temp = `${target}.fallout34-tmp-${process.pid}-${Date.now()}`;
    nodeFs.writeFileSync(temp, content);
    nodeFs.renameSync(temp, target);
    return true;
  } catch (err) {
    log('warn', 'fallout34: stored profile file seed failed', {
      gameId, profileId, fileName, err,
    });
    return false;
  }
}
// Fallout 34 -> Fallout 4, target is not Fallout 4's last-active
// profile: Vortex may deploy the pending last-active Fallout 4 profile
// and import the live files into it while they still hold Fallout 34
// contents. profile-will-change fires after outgoing Fallout 34 import,
// so copying the pending Fallout 4 profile's own stored files to live
// here makes that pending import capture its own contents. This is not
// legacy swap restore: no captured OG state is used, only Vortex's own
// stored Fallout 4 profile copies, and only when they already exist.
function guardPendingFallout4Profile(api, targetProfileId, options) {
  const opts = options || {};
  const pendingId = lastActiveProfileIdForGame(api, 'fallout4');
  if (!pendingId || pendingId === targetProfileId) {
    return { copied: [], pendingId };
  }
  const copied = [];
  [['plugins.txt', pluginsTxtPath(api)],
    ['loadorder.txt', loadOrderTxtPath(api)]].forEach(([fileName, live]) => {
    const stored = storedProfileFilePath(
      'fallout4', pendingId, fileName, opts.userDataDir);
    try {
      if (stored && nodeFs.existsSync(stored)) {
        nodeFs.mkdirSync(path.dirname(live), { recursive: true });
        nodeFs.copyFileSync(stored, live);
        copied.push(fileName);
      }
    } catch (err) {
      log('warn', 'fallout34: pending Fallout 4 profile guard failed', {
        pendingId, targetProfileId, fileName, err,
      });
    }
  });
  return { copied, pendingId };
}
// One-time migration from v0.3.11 swap state to native profile sync.
// Idempotent and conservative: existing stored copies are not
// overwritten from legacy data; the only overwrite is seeding the
// active Fallout 34 profile from freshly recomputed contents.
async function migrateNativeProfileSync(api, hooks) {
  const h = hooks || {};
  const persistent = getPersistent(api);
  if ((persistent.profileSyncMigrationVersion || 0) >= 1) {
    return { alreadyMigrated: true, wroteLive: false };
  }
  const legacySwap = persistent.pluginsSwap || {};
  const hasLegacySwap = !!(legacySwap.og || legacySwap.lastF34);
  const hasLegacyState = !!((persistent.pluginLoadOrder || []).length
    || (persistent.blockedPlugins || []).length);
  const activeGameId = (() => {
    try {
      return selectors && typeof selectors.activeGameId === 'function'
        ? selectors.activeGameId(api.getState()) : '';
    } catch (err) { return ''; }
  })();
  const f34Profile = profileForGame(api, GAME_ID);
  const fo4Profile = profileForGame(api, 'fallout4');
  if (f34Profile) migrateLegacyProfileState(api, f34Profile.id);
  const seeded = [];
  const seedMissing = (gameId, profile, fileName, content) => {
    if (profile && content && seedStoredProfileFile(
      gameId, profile.id, fileName, content,
      { userDataDir: h.userDataDir })) {
      seeded.push(`${gameId}/${profile.id}/${fileName}`);
    }
  };
  let wroteLive = false;
  let safeToMark = true;
  if (activeGameId === GAME_ID) {
    const result = h.writeProfileFiles
      ? await h.writeProfileFiles(api, null, {
        profileId: f34Profile && f34Profile.id,
        reason: 'native-profile-sync-migration',
      })
      : await writeProfileFiles(api, null, {
        profileId: f34Profile && f34Profile.id,
        reason: 'native-profile-sync-migration',
      });
    wroteLive = !!(result && result.written);
    if (wroteLive && f34Profile && result.contents) {
      seedStoredProfileFile(GAME_ID, f34Profile.id, 'plugins.txt',
        result.contents.plugins,
        { overwrite: true, userDataDir: h.userDataDir });
      seedStoredProfileFile(GAME_ID, f34Profile.id, 'loadorder.txt',
        result.contents.loadorder,
        { overwrite: true, userDataDir: h.userDataDir });
      seeded.push(`${GAME_ID}/${f34Profile.id}/plugins.txt`);
      seeded.push(`${GAME_ID}/${f34Profile.id}/loadorder.txt`);
    }
    if (!f34Profile || !wroteLive) safeToMark = false;
    seedMissing('fallout4', fo4Profile, 'plugins.txt', legacySwap.og);
    if (legacySwap.og && !fo4Profile) safeToMark = false;
  } else {
    if (legacySwap.lastF34) {
      seedMissing(GAME_ID, f34Profile, 'plugins.txt',
        legacySwap.lastF34);
      seedMissing(GAME_ID, f34Profile, 'loadorder.txt',
        renderLoadOrderEntries(parsePluginsTxt(legacySwap.lastF34)));
      if (!f34Profile) safeToMark = false;
    }
    if (legacySwap.og) {
      seedMissing('fallout4', fo4Profile, 'plugins.txt', legacySwap.og);
      if (!fo4Profile) safeToMark = false;
    }
  }
  if (hasLegacyState && !f34Profile) safeToMark = false;
  if (!hasLegacySwap && !hasLegacyState) safeToMark = true;
  if (safeToMark) {
    setPersistent(api, 'profileSyncMigrationVersion', 1);
  }
  log('info', 'fallout34: native profile sync migration', {
    activeGameId, seeded, wroteLive, marked: safeToMark,
  });
  return { migrated: safeToMark, seeded, wroteLive };
}
// FBLO functors. Serialize persists user order first (so a queued
// deploy refresh rebuilds from it), then writes through the funnel.
async function deserializeLoadOrder(api) {
  const profileId = currentFallout34ProfileId(api)
    || (activeFallout34Profile(api) || {}).id || '';
  const entries = await buildCurrentLoadOrderEntries(api, profileId);
  return entries || [];
}
async function serializeLoadOrder(api, loadOrder) {
  const profileId = currentFallout34ProfileId(api)
    || (activeFallout34Profile(api) || {}).id || '';
  if (profileId) migrateLegacyProfileState(api, profileId);
  const normalized = normalizeStoredLoadOrder(loadOrder);
  setStoredLoadOrderForProfile(api, profileId, normalized);
  // Rebuild against Data so locked placement, owners and any plugin
  // that appeared since deserialize are correct in the written files;
  // this profile's relative order and toggles win.
  const entries = await buildCurrentLoadOrderEntries(api, profileId);
  if (entries && profileId) {
    setStoredLoadOrderForProfile(
      api, profileId, normalizeStoredLoadOrder(entries));
  }
  await writeProfileFiles(api, entries || loadOrder, {
    profileId, reason: 'load-order-change',
  });
}
async function validateLoadOrder(api, prev, current) {
  // Refresh master data if FBLO validates before any deserialize in
  // this session; entry.data normally carries it already.
  const needsMasters = (current || []).some((entry) => !(entry
    && entry.data && Array.isArray(entry.data.masters)));
  if (needsMasters || !Object.keys(lastScannedPluginsByName).length) {
    await scanDataPlugins(api);
  }
  return validateLoadOrderEntries(prev, current, lastScannedPluginsByName);
}
function makeLoadOrderGameInfo(api) {
  return {
    gameId: GAME_ID,
    displayName: 'Load order',
    toggleableEntries: true,
    clearStateOnPurge: false,
    usageInstructions: LOAD_ORDER_USAGE_INSTRUCTIONS,
    deserializeLoadOrder: () => deserializeLoadOrder(api),
    serializeLoadOrder: (loadOrder, prev) => serializeLoadOrder(
      api, loadOrder, prev),
    validate: (prev, current) => validateLoadOrder(api, prev, current),
  };
}


// ---------------------------------------------------------------------------
// LOOT sorting (v0.3.13, the design ruling: "Have the
// installers load order be fed to loot as the default load order but
// loot should handle it itself from there."
//
// Fallout 34 plugins ARE Fallout 4 plugins, so Vortex's bundled
// node-loot/libloot is driven as gameId 'fallout4' against the
// dedicated copy. Vortex's own lootSortAsync cannot be used: it keys
// off the active profile's game id, and 'fallout34' is not in core's
// gamebryo table / has no LOOT masterlist. Instead the extension
// lazily requires the same bundled module Vortex core loads
// (assets_unpacked/loot/index.js), forks its worker through
// api.runExecutable like core, and closes the worker after each sort
// so profile/path changes can never reuse a stale handle.
//
// Input order is the whole point of the design ruling: with no persisted
// order for the profile, LOOT is fed the installer-log seed order as
// its current/default order. Once LOOT (or a manual drag) has
// produced a persisted order, that current order — with newly scanned
// plugins seed-inserted — is fed back as the tie-break input and LOOT
// handles the rest. This is real libloot sorting, not a hand-rolled
// sorter wearing a LOOT label.
//
// Metadata: Fallout 4 masterlist + prelude cached under
// userData/fallout34/loot/ (never Vortex's fallout4 copies), refreshed
// when missing/stale, cache/empty-YAML fallback so hard-rule sorting
// still runs offline. A generated Fallout 34 userlist carries only
// the minimal group rules LOOT cannot know: Fallout34/NV34 masters
// first, converted plugins after them, F34_* patches after converted
// and default-group plugins. Everything else is LOOT's job.
// ---------------------------------------------------------------------------
const LOOT_MASTERLIST_URL = 'https://raw.githubusercontent.com/loot/fallout4/v0.29/masterlist.yaml';
const LOOT_PRELUDE_URL = 'https://raw.githubusercontent.com/loot/prelude/v0.29/prelude.yaml';
const LOOT_LIST_STALE_MS = 24 * 60 * 60 * 1000;
function lootModulePath(assetsUnpacked) {
  return assetsUnpacked
    ? path.join(assetsUnpacked, 'loot', 'index.js') : '';
}
function lootCachePaths(userDataDir) {
  if (!userDataDir) return null;
  const dir = path.join(userDataDir, GAME_ID, 'loot');
  return {
    dir,
    masterlist: path.join(dir, 'masterlist.yaml'),
    prelude: path.join(dir, 'prelude.yaml'),
    userlist: path.join(dir, 'userlist.yaml'),
  };
}
function lootListNeedsDownload(exists, mtimeMs, nowMs) {
  if (!exists) return true;
  const mtime = Number(mtimeMs) || 0;
  const now = Number(nowMs) || Date.now();
  return !mtime || now - mtime > LOOT_LIST_STALE_MS;
}
// Minimal Fallout 34 group rules. Regex plugin names: LOOT treats a
// name containing :\*?| as a regex, anchored and case-insensitive.
// Single-quoted YAML keeps backslashes literal. The default group is
// redeclared after Fallout 34 Masters; LOOT merges group after-lists
// across masterlist/userlist, and Fallout 34 Masters has no after
// list of its own, so this cannot cycle against FO4 masterlist groups
// (they chain through default, never back into our groups).
function generatedLootUserlist() {
  return [
    '# Generated by Fallout 34 Support — rewritten on every LOOT sort.',
    '# Minimal Fallout 34 rules only; Fallout 4 masterlist + LOOT',
    '# hard rules (masters, master flag, record overlap) do the rest.',
    'groups:',
    "  - name: 'Fallout 34 Masters'",
    "  - name: 'default'",
    '    after:',
    "      - 'Fallout 34 Masters'",
    "  - name: 'Fallout 34 Converted'",
    '    after:',
    "      - 'Fallout 34 Masters'",
    "  - name: 'Fallout 34 Patches'",
    '    after:',
    "      - 'default'",
    "      - 'Fallout 34 Converted'",
    'plugins:',
    "  - name: 'Fallout34(_\\d+)?\\.(esm|esl)'",
    "    group: 'Fallout 34 Masters'",
    "  - name: 'FalloutNV34(_\\d+)?\\.(esm|esl)'",
    "    group: 'Fallout 34 Masters'",
    "  - name: '.+_(F34|FNV34)\\.(esm|esp|esl)'",
    "    group: 'Fallout 34 Converted'",
    "  - name: 'F34_.+\\.(esm|esp|esl)'",
    "    group: 'Fallout 34 Patches'",
    '',
  ].join('\n');
}
function httpsGetText(url, redirectsLeft) {
  const redirects = redirectsLeft === undefined ? 3 : redirectsLeft;
  return new Promise((resolve, reject) => {
    const request = https.get(url, {
      headers: { 'User-Agent': 'Fallout34-Vortex-Extension' },
    }, (response) => {
      const status = response.statusCode || 0;
      if (status >= 300 && status < 400 && response.headers.location
        && redirects > 0) {
        response.resume();
        resolve(httpsGetText(response.headers.location, redirects - 1));
        return;
      }
      if (status !== 200) {
        response.resume();
        reject(new Error(`HTTP ${status} downloading ${url}`));
        return;
      }
      const chunks = [];
      let total = 0;
      response.on('data', (chunk) => {
        total += chunk.length;
        if (total > 16 * 1024 * 1024) {
          request.destroy(new Error(`Download too large: ${url}`));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve(
        Buffer.concat(chunks).toString('utf8')));
      response.on('error', reject);
    });
    request.setTimeout(15000, () => {
      request.destroy(new Error(`Timed out downloading ${url}`));
    });
    request.on('error', reject);
  });
}
let lootTempCounter = 0;
function writeTextAtomicSync(target, content) {
  nodeFs.mkdirSync(path.dirname(target), { recursive: true });
  lootTempCounter += 1;
  const temp = `${target}.fallout34-tmp-${process.pid}-`
    + `${Date.now()}-${lootTempCounter}`;
  try {
    nodeFs.writeFileSync(temp, content);
    nodeFs.renameSync(temp, target);
  } catch (err) {
    try { nodeFs.unlinkSync(temp); } catch (cleanupErr) { /* ignore */ }
    throw err;
  }
}
async function ensureLootListFile(spec, hooks) {
  const h = hooks || {};
  let stat = null;
  try { stat = nodeFs.statSync(spec.target); } catch (err) { stat = null; }
  const exists = !!stat;
  if (!lootListNeedsDownload(
    exists, stat && stat.mtimeMs, h.now || Date.now())) {
    return 'cache';
  }
  try {
    const text = h.downloadText
      ? await h.downloadText(spec.url) : await httpsGetText(spec.url);
    if (!text || !String(text).trim()) {
      throw new Error(`Empty download from ${spec.url}`);
    }
    writeTextAtomicSync(spec.target, String(text));
    return 'download';
  } catch (err) {
    log('warn', 'fallout34: LOOT list download failed', {
      url: spec.url, target: spec.target,
      fallback: exists ? 'cache' : 'empty',
      error: err && err.message ? err.message : String(err),
    });
    if (exists) return 'cache';
    // Empty YAML mapping: valid metadata file with no rules, so
    // libloot hard-rule sorting still runs without FO4 masterlist
    // metadata. The caller warns that metadata was unavailable.
    writeTextAtomicSync(spec.target, '--- {}\n');
    return 'empty';
  }
}
async function ensureLootLists(api, hooks) {
  const h = hooks || {};
  const paths = lootCachePaths(h.userDataDir || vortexUserDataDir());
  if (!paths) {
    throw new Error('Vortex userData folder unavailable for LOOT cache');
  }
  nodeFs.mkdirSync(paths.dir, { recursive: true });
  const masterlistSource = await ensureLootListFile(
    { url: LOOT_MASTERLIST_URL, target: paths.masterlist }, h);
  const preludeSource = await ensureLootListFile(
    { url: LOOT_PRELUDE_URL, target: paths.prelude }, h);
  writeTextAtomicSync(paths.userlist, generatedLootUserlist());
  return { ...paths, masterlistSource, preludeSource };
}
// node-loot calls onFork(`${__dirname}/async.js`, [ipcPath]): the
// first argument IS the worker script and the second is its argv
// array. Vortex core forwards exactly that shape. v0.3.13 wrongly
// prepended loot/index.js and passed the argv array nested, so
// Vortex's runExecutable string-template pass hit a non-string arg
// ("string.replace is not a function", testing) — and it
// would have run the wrong script even if stringified. Every arg
// handed to runExecutable must be a string.
function makeLootForkFunction(api) {
  return (script, args) => {
    if (!api || typeof api.runExecutable !== 'function') {
      return Promise.reject(new Error(
        'api.runExecutable unavailable; cannot fork Vortex LOOT worker'));
    }
    try {
      return Promise.resolve(api.runExecutable(process.execPath,
        [String(script), ...(args || []).map((arg) => String(arg))], {
          detach: false,
          suggestDeploy: false,
          expectSuccess: true,
          env: { ELECTRON_RUN_AS_NODE: '1' },
        }));
    } catch (err) {
      // A synchronous throw inside Vortex (e.g. its arg templating)
      // must reject the sort, never escape as an unrecoverable dialog.
      return Promise.reject(err);
    }
  };
}
async function createLootInstance(api, args, hooks) {
  const h = hooks || {};
  let assetsUnpacked = h.assetsUnpacked || '';
  if (!assetsUnpacked && util
    && typeof util.getVortexPath === 'function') {
    try { assetsUnpacked = util.getVortexPath('assets_unpacked'); }
    catch (err) { assetsUnpacked = ''; }
  }
  const modulePath = h.modulePath || lootModulePath(assetsUnpacked);
  const forkFunction = makeLootForkFunction(api);
  const logCallback = (...logArgs) => {
    log('debug', 'fallout34: loot worker', logArgs);
  };
  const createArgs = {
    gameId: 'fallout4',
    gamePath: args.gamePath,
    localPath: args.localPath,
    language: 'en',
    logCallback,
    forkFunction,
    modulePath,
  };
  if (h.createLoot) return h.createLoot(createArgs);
  if (!modulePath || !nodeFs.existsSync(modulePath)) {
    throw new Error(
      'Vortex bundled LOOT module not found'
      + (modulePath ? ` at ${modulePath}` : ' (assets_unpacked unknown)'));
  }
  // Lazy require: extension load must not fail if Vortex moves its
  // bundled loot module; only sorting reports that failure.
  // eslint-disable-next-line global-require, import/no-dynamic-require
  const lootModule = require(modulePath);
  const LootAsync = lootModule.LootAsync
    || (lootModule.default && lootModule.default.LootAsync)
    || lootModule.default || lootModule;
  if (!LootAsync || typeof LootAsync.create !== 'function') {
    throw new Error(
      `Vortex bundled LOOT module at ${modulePath} has no LootAsync.create`);
  }
  return LootAsync.create(createArgs.gameId, createArgs.gamePath,
    createArgs.localPath, createArgs.language, createArgs.logCallback,
    createArgs.forkFunction);
}
function validateLootSortedNames(inputNames, sortedNames) {
  const input = inputNames || [];
  const sorted = sortedNames || [];
  const canonical = new Map(input.map((name) => [
    String(name).toLowerCase(), name,
  ]));
  if (!Array.isArray(sorted) || sorted.length !== input.length) {
    throw new Error(
      `LOOT returned ${Array.isArray(sorted) ? sorted.length : 'no'} `
      + `plugins for ${input.length} input plugins`);
  }
  const seen = new Set();
  return sorted.map((name) => {
    const lower = String(name || '').toLowerCase();
    if (!canonical.has(lower)) {
      throw new Error(`LOOT returned unknown plugin ${name}`);
    }
    if (seen.has(lower)) {
      throw new Error(`LOOT returned duplicate plugin ${name}`);
    }
    seen.add(lower);
    return canonical.get(lower);
  });
}
// Invalid-header plugins (dummy markers, corrupt files) are excluded
// from libloot, then reinserted at their input relative position so
// the final order is deterministic and they are never silently lost.
function mergeInvalidPlugins(sortedValidNames, inputNames, invalidNames) {
  const invalidSet = new Set((invalidNames || [])
    .map((name) => String(name).toLowerCase()));
  const result = [...(sortedValidNames || [])]
    .filter((name) => String(name).toLowerCase() !== 'fallout4.esm');
  (inputNames || [])
    .filter((name) => String(name).toLowerCase() !== 'fallout4.esm')
    .forEach((name, inputIndex) => {
      if (!invalidSet.has(String(name).toLowerCase())) return;
      result.splice(Math.min(inputIndex, result.length), 0, name);
    });
  return result;
}
function applyLockedCorrection(names) {
  const locked = (names || []).filter(isLockedPlugin)
    .sort((a, b) => lockedPluginRank(a) - lockedPluginRank(b)
      || a.localeCompare(b));
  const unlocked = (names || []).filter((name) => !isLockedPlugin(name));
  const corrected = [...locked, ...unlocked];
  const changed = corrected.length !== (names || []).length
    || corrected.some((name, index) => name !== names[index]);
  return { names: corrected, corrected: changed };
}
// Autosort may only ride did-deploy decisions that already authorize
// writing this profile's files while it is/becomes active. Cross-game
// pending-profile deploys deliberately do NOT autosort mid-switch
// (native sync gates are the priority); profile-did-change autosorts
// the target once the switch has completed instead.
function lootAutosortDecision(decision, lootSortEnabled) {
  if (!lootSortEnabled || !decision || !decision.write) {
    return { sort: false, reason: 'loot-sort-off-or-no-write' };
  }
  if (decision.reason === 'active-profile'
    || decision.reason === 'same-game-target') {
    return {
      sort: true,
      profileId: decision.profileId || '',
      allowInactiveDuringSwitch: !!decision.allowInactiveDuringSwitch,
      reason: decision.reason,
    };
  }
  return { sort: false, reason: `deferred-${decision.reason || 'switch'}` };
}
function lootProfileDidChangeDecision(
  switchState, profileId, lootSortEnabled) {
  if (!lootSortEnabled || !profileId) {
    return { sort: false, reason: 'loot-sort-off' };
  }
  // Same-game A->B already autosorted B on its target did-deploy;
  // sorting again here would just churn the worker. Cross-game (or
  // no recorded switch) sorts now that the target is active.
  if (switchState && switchState.fromGameId === GAME_ID
    && switchState.toProfileId === profileId) {
    return { sort: false, reason: 'same-game-already-autosorted' };
  }
  return { sort: true, profileId, reason: 'profile-did-change' };
}
function lootSortStillAllowed(api, profileId, options) {
  const opts = options || {};
  if (profileSwitchState
    && profileSwitchState.toProfileId !== profileId) {
    return false;
  }
  return profileFileWriteAllowed(api, profileId, opts);
}
function notifyLootResult(api, result, manual) {
  if (!api || typeof api.sendNotification !== 'function') return;
  const warnings = (result && result.warnings) || [];
  if (result && result.ok) {
    if (!manual && !warnings.length) return;
    api.sendNotification({
      id: 'fallout34-loot-sort',
      type: warnings.length ? 'warning' : 'success',
      title: 'Fallout 34 LOOT sort',
      message: `Sorted ${result.validCount} plugin(s) with LOOT `
        + `(${result.inputSource} input order).`
        + (warnings.length ? ` ${warnings.join(' ')}` : ''),
    });
    return;
  }
  api.sendNotification({
    id: 'fallout34-loot-sort',
    type: manual ? 'error' : 'warning',
    title: 'Fallout 34 LOOT sort failed',
    message: `${(result && result.error) || 'Unknown LOOT error'} `
      + 'Previous load order kept.',
  });
}
let lootSortInFlight = null;
async function sortLoadOrderWithLootNow(api, options, hooks) {
  const opts = options || {};
  const h = hooks || {};
  const reason = opts.reason || (opts.manual ? 'loot-sort' : 'loot-autosort');
  const profileId = opts.profileId || currentFallout34ProfileId(api)
    || (activeFallout34Profile(api) || {}).id || '';
  const baseResult = {
    ok: false, profileId, reason, inputSource: 'current',
    pluginCount: 0, validCount: 0, excludedInvalid: [],
    masterlistSource: 'not-needed', preludeSource: 'not-needed',
    lockedCorrected: false, warnings: [],
  };
  let loot = null;
  try {
    if (!profileId) {
      throw new Error('No active Fallout 34 profile to sort');
    }
    if (!opts.allowInactiveDuringSwitch && !isFallout34Active(api)) {
      throw new Error('Fallout 34 is not the active game');
    }
    if (!lootSortStillAllowed(api, profileId, opts)) {
      throw new Error('Profile changed before LOOT sorting started');
    }
    const settings = getSettings(api);
    if (!settings.dedicatedFo4Path) {
      throw new Error('Dedicated Fallout 4 folder is not set');
    }
    migrateLegacyProfileState(api, profileId);
    const plugins = h.scanPlugins
      ? await h.scanPlugins(api) : await scanDataPlugins(api);
    if (!plugins) {
      throw new Error('Cannot scan dedicated Fallout 4 Data folder');
    }
    const persistent = getPersistent(api);
    const storedOrder = storedLoadOrderForProfile(persistent, profileId);
    const scannedByLower = new Map(plugins.map((plugin) => [
      String(plugin.name).toLowerCase(), plugin,
    ]));
    const storedPresent = (storedOrder || []).filter((entry) => {
      const name = entry && (entry.name || entry.id);
      return name && String(name).toLowerCase() !== 'fallout4.esm'
        && scannedByLower.has(String(name).toLowerCase());
    });
    const inputSource = storedPresent.length
      ? 'current' : 'installer-seed';
    const entries = buildLoadOrderEntries({
      plugins,
      blockedPlugins: blockedPluginsForProfile(persistent, profileId),
      storedOrder,
      currentOrder: await trustedCurrentPluginOrder(api, profileId),
      logOrder: persistent.logPluginOrder || [],
    });
    const entryByLower = new Map(entries.map((entry) => [
      String(entry.name).toLowerCase(), entry,
    ]));
    const fallout4Plugin = scannedByLower.get('fallout4.esm');
    const seedNames = seedPluginOrder(
      plugins, persistent.logPluginOrder || []);
    const inputNames = [
      ...(fallout4Plugin ? [fallout4Plugin.name] : []),
      ...(inputSource === 'installer-seed'
        ? seedNames : entries.map((entry) => entry.name)),
    ];
    const invalidNames = inputNames.filter((name) => {
      const plugin = scannedByLower.get(String(name).toLowerCase());
      return !plugin || plugin.headerValid === false;
    });
    const invalidSet = new Set(invalidNames
      .map((name) => String(name).toLowerCase()));
    const validInputNames = inputNames.filter(
      (name) => !invalidSet.has(String(name).toLowerCase()));
    const warnings = [];
    if (invalidNames.length) {
      warnings.push(
        `Excluded invalid plugin file(s) from LOOT: `
        + `${invalidNames.join(', ')}. They stay in the load order; `
        + 'delete dummy/corrupt files from dedicated Data.');
    }
    let sortedValidNames = [...validInputNames];
    let masterlistSource = 'not-needed';
    let preludeSource = 'not-needed';
    if (validInputNames.length) {
      const lists = h.ensureLists
        ? await h.ensureLists(api, h) : await ensureLootLists(api, h);
      masterlistSource = lists.masterlistSource || 'cache';
      preludeSource = lists.preludeSource || 'cache';
      if (masterlistSource === 'empty' || preludeSource === 'empty') {
        warnings.push(
          'Fallout 4 LOOT masterlist metadata was unavailable; '
          + 'sorted with LOOT hard rules only.');
      }
      loot = await createLootInstance(api, {
        gamePath: settings.dedicatedFo4Path,
        localPath: sharedFallout4AppDataDir(api),
      }, h);
      await loot.loadLists(lists.masterlist, lists.userlist, lists.prelude);
      if (typeof loot.loadCurrentLoadOrderState === 'function') {
        await loot.loadCurrentLoadOrderState();
      }
      const dataDir = path.join(settings.dedicatedFo4Path, 'Data');
      const pluginPath = (name) => path.join(dataDir, name);
      const mainMaster = validInputNames.find(
        (name) => String(name).toLowerCase() === 'fallout4.esm');
      if (mainMaster) {
        await loot.loadPlugins([pluginPath(mainMaster)], true);
      }
      const otherNames = validInputNames.filter(
        (name) => String(name).toLowerCase() !== 'fallout4.esm');
      if (otherNames.length) {
        await loot.loadPlugins(otherNames.map(pluginPath), false);
      }
      const sorted = await loot.sortPlugins([...validInputNames]);
      sortedValidNames = validateLootSortedNames(validInputNames, sorted);
    }
    const mergedNames = mergeInvalidPlugins(
      sortedValidNames, inputNames, invalidNames);
    const locked = applyLockedCorrection(mergedNames);
    const masterCorrectedNames = enforceMasterOrderNames(
      locked.names, plugins);
    const finalNames = masterCorrectedNames;
    const finalEntries = finalNames.map((name) => {
      const entry = entryByLower.get(String(name).toLowerCase());
      if (entry) return entry;
      return {
        id: name, name, enabled: true,
        locked: isLockedPlugin(name) ? 'always' : false,
        data: { pluginName: name, origin: 'fo4', masters: [] },
      };
    });
    if (!lootSortStillAllowed(api, profileId, opts)) {
      return {
        ...baseResult, discarded: true, inputSource,
        pluginCount: inputNames.length,
        validCount: validInputNames.length,
        excludedInvalid: invalidNames,
        masterlistSource, preludeSource,
        lockedCorrected: locked.corrected
          || masterCorrectedNames.some((n, i) => n !== locked.names[i]),
        warnings,
        error: 'Profile changed during LOOT sorting; result discarded',
      };
    }
    const storedToggleByLower = new Map((storedOrder || [])
      .map((entry) => {
        const name = entry && (entry.name || entry.id);
        return name ? [String(name).toLowerCase(),
          !entry || entry.enabled !== false] : null;
      }).filter(Boolean));
    const persistedOrder = finalEntries.map((entry) => ({
      name: entry.name,
      // Blocked plugins are forced disabled in the written files,
      // but their stored toggle survives so unblocking restores it.
      enabled: isLockedPlugin(entry.name) ? true
        : entry.data && entry.data.blockedMissingMaster
          && storedToggleByLower.has(entry.name.toLowerCase())
          ? storedToggleByLower.get(entry.name.toLowerCase())
          : entry.enabled !== false,
    }));
    const previousStoredOrder = storedOrder;
    setStoredLoadOrderForProfile(api, profileId, persistedOrder);
    try {
      const writeResult = h.writeProfileFiles
        ? await h.writeProfileFiles(api, finalEntries, {
          profileId,
          reason: opts.manual ? 'loot-sort' : 'loot-autosort',
          allowInactiveDuringSwitch: !!opts.allowInactiveDuringSwitch,
        })
        : await writeProfileFiles(api, finalEntries, {
          profileId,
          reason: opts.manual ? 'loot-sort' : 'loot-autosort',
          allowInactiveDuringSwitch: !!opts.allowInactiveDuringSwitch,
        });
      if (writeResult && writeResult.skipped) {
        throw new Error(
          `Profile files not written (${writeResult.skipped})`);
      }
    } catch (err) {
      setStoredLoadOrderForProfile(api, profileId, previousStoredOrder);
      throw err;
    }
    const result = {
      ...baseResult, ok: true, inputSource,
      pluginCount: inputNames.length,
      validCount: validInputNames.length,
      excludedInvalid: invalidNames,
      masterlistSource, preludeSource,
      lockedCorrected: locked.corrected, warnings,
      inputNames, sortedNames: finalNames, entries: finalEntries,
    };
    try {
      setPersistent(api, 'lastLootSort', {
        at: new Date().toISOString(), ok: true, reason, inputSource,
        pluginCount: result.pluginCount, validCount: result.validCount,
        excludedInvalid: invalidNames, warnings,
      });
    } catch (err) { /* status display only */ }
    log('info', 'fallout34: LOOT sort complete', {
      profileId, reason, inputSource,
      pluginCount: result.pluginCount, validCount: result.validCount,
      excludedInvalid: invalidNames, masterlistSource, preludeSource,
      lockedCorrected: locked.corrected,
    });
    return result;
  } catch (err) {
    const result = {
      ...baseResult,
      error: err && err.message ? err.message : String(err),
    };
    log('warn', 'fallout34: LOOT sort failed', {
      profileId, reason, error: result.error,
    });
    return result;
  } finally {
    if (loot && typeof loot.close === 'function') {
      try { await loot.close(); } catch (err) { /* worker already gone */ }
    }
  }
}
// One in-flight sort at a time: manual clicks during an autosort join
// it instead of forking parallel LOOT workers. Autosort failure warns
// once and (when fallbackWrite is set) still recomputes the profile
// files unsorted so deployment/Play never launch on stale files;
// manual failure leaves order and files exactly as they were.
async function sortLoadOrderWithLoot(api, options, hooks) {
  const opts = options || {};
  // Never reject to callers: autosort rides profile-did-change /
  // did-deploy / Play, and a LOOT failure must surface as one
  // notification with the previous order kept — never as Vortex's
  // unrecoverable-error dialog (testing).
  let result;
  try {
    if (!lootSortInFlight) {
      lootSortInFlight = sortLoadOrderWithLootNow(api, opts, hooks)
        .finally(() => { lootSortInFlight = null; });
    }
    result = await lootSortInFlight;
  } catch (err) {
    result = {
      ok: false, discarded: false,
      profileId: opts.profileId || '',
      reason: opts.reason || (opts.manual ? 'loot-sort' : 'loot-autosort'),
      inputSource: 'current', pluginCount: 0, validCount: 0,
      excludedInvalid: [], warnings: [],
      error: err && err.message ? err.message : String(err),
    };
    log('warn', 'fallout34: LOOT sort failed', {
      profileId: result.profileId, reason: result.reason,
      error: result.error,
    });
  }
  if (!result.ok && !result.discarded && opts.fallbackWrite) {
    try {
      await writeProfileFiles(api, null, {
        profileId: opts.profileId || result.profileId,
        reason: opts.fallbackReason || 'loot-autosort-fallback',
        allowInactiveDuringSwitch: !!opts.allowInactiveDuringSwitch,
      });
    } catch (err) {
      log('warn', 'fallout34: LOOT fallback profile write failed', err);
    }
  }
  if (!result.discarded) {
    try {
      notifyLootResult(api, result, !!opts.manual);
    } catch (err) {
      log('warn', 'fallout34: LOOT result notification failed', err);
    }
  }
  return result;
}


// Launch via F4SE. With redirectLaunch on, LOCALAPPDATA points at a
// dedicated folder holding Fallout4\plugins.txt (true separation; the user
// to verify the game honours it). supportedTools cannot set environment
// variables, so this spawns directly.
// ---------------------------------------------------------------------------
// Play flow (design decision: "If the user clicked play with
// unconverted mods and the conversion succeeds then the mods should
// deploy as planned and then start the game. The same way that vortex
// sorts and deploys mods before starting the game when you click play
// after making changes." Failure: stay on the progress tab, game does
// NOT launch.
//
// Mechanism (Vortex source, verified: Play itself does not
// deploy — StarterInfo.run calls api.runExecutable with
// suggestDeploy:true, and runExecutable runs registered start hooks in
// ascending priority before spawning. Vortex's own check-deployment
// hook is priority 100 (dialog: Deploy/Skip/Cancel when needToDeploy).
// Our hook at 90 runs first: with pending conversions (or pending
// deployment) it focuses the Conversion tab, emits deploy-mods and
// awaits it — will-deploy runs the conversion pipeline, deployment
// completes — then returns the launch parameters so the game starts
// with no second Play click. On conversion failure/waiting it throws
// UserCanceled, which prevents the spawn; focus stays on the tab.
// With nothing pending it returns immediately (no delay, no focus
// change). Double-launch guard: a second Play while the first is
// converting/deploying is cancelled, not queued.
// ---------------------------------------------------------------------------
let playFlowRunning = false;
function userCanceledError(message) {
  // Direct `new` first, as Vortex's own code constructs it
  // (v0.3.33; see deploymentCanceledError).
  if (util && typeof util.UserCanceled === 'function') {
    try {
      const err = new util.UserCanceled();
      err.f34UserCanceled = true;
      return err;
    } catch (err) { /* try Reflect below */ }
    try {
      const err = Reflect.construct(util.UserCanceled, []);
      err.f34UserCanceled = true;
      return err;
    } catch (err) { /* fall through */ }
  }
  const err = new Error(message || 'Canceled');
  err.name = 'UserCanceled';
  err.f34UserCanceled = true;
  return err;
}
function isFallout34Launch(api, input) {
  try {
    if (!input || !input.executable) return false;
    if (!selectors || typeof selectors.activeGameId !== 'function'
      || selectors.activeGameId(api.getState()) !== GAME_ID) return false;
    const base = winPath.basename(String(input.executable)).toLowerCase();
    if (base !== 'f4se_loader.exe' && base !== 'fallout4.exe') return false;
    const settings = getSettings(api);
    const dedicated = settings.dedicatedFo4Path;
    if (!dedicated) return false;
    const exe = String(input.executable);
    const cwd = String((input.options || {}).cwd || '');
    if (isPathInside(exe, dedicated) || isPathInside(cwd, dedicated)
      || cwd.toLowerCase() === String(dedicated).toLowerCase()) return true;
    // v0.3.31: Vortex may hand the hook a bare/relative tool
    // executable (supportedTools declares 'f4se_loader.exe') with no
    // cwd. While Fallout 34 is the active game that launch is ours;
    // only an explicit absolute path elsewhere (main FO4) passes.
    const exeAbs = winPath.isAbsolute(exe);
    const cwdAbs = cwd && winPath.isAbsolute(cwd);
    if (!exeAbs && !cwdAbs) return true;
    if (!exeAbs && cwdAbs) return false;
    return false;
  } catch (err) {
    return false;
  }
}
function checkPlayPending(api) {
  const settings = getSettings(api);
  if (!settings.autoConvert) {
    // User opted out of automatic conversion; Vortex's own
    // check-deployment prompt (priority 100) handles the rest.
    return { needsWork: false, reason: 'autoConvert-off' };
  }
  const records = getPersistent(api).conversionRecords || {};
  const described = enrichDescribedMods(api,
    describeMods(api, null, { fresh: true }), records, { fresh: true });
  const pending = pendingConversions(
    described, records, installerVersion(settings));
  const basePending = baseConversionPending(api, settings);
  // Missing masters (v0.3.9): skipped enabled mods and blocked
  // plugins must surface on the Conversion tab instead of launching
  // into an unexplained crash or a silently disabled mod.
  let missingMasters = 0;
  try {
    const dataHeaders = dataPluginHeadersSync(
      api, settings, { fresh: true });
    missingMasters = missingMasterState({
      described, records, pending, basePending,
      dataPlugins: dataHeaders
        ? dataHeaders.map((pl) => pl.name) : undefined,
      dataPluginHeaders: dataHeaders || [],
    }).entries.length;
  } catch (err) { missingMasters = 0; }
  let needToDeploy = false;
  try {
    const state = api.getState();
    needToDeploy = !!((((state.persistent || {}).deployment || {})
      .needToDeploy || {})[GAME_ID]);
  } catch (err) { needToDeploy = false; }
  return {
    needsWork: basePending || pending.length > 0 || needToDeploy
      || missingMasters > 0,
    basePending, pendingCount: pending.length, needToDeploy,
    missingMasters,
  };
}
function deployModsAndWait(api) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (err) => {
      if (!settled) { settled = true; resolve(err || null); }
    };
    try {
      // deploy-mods(callback, profileId?) — callback receives err.
      api.events.emit('deploy-mods', (err) => {
        // Halted conversion cancels deployment by design; the
        // pipeline outcome already carries the reason, so Play
        // shows one clear notification, not a deploy error too.
        if (err && isDeploymentCanceled(err)
          && lastPipelineOutcome && lastPipelineOutcome.halted) {
          done(null);
        } else done(err);
      });
    } catch (err) {
      done(err);
    }
  });
}
async function prepareLaunchInput(api, input, hooks) {
  const h = hooks || {};
  const settings = getSettings(api);
  const next = {
    ...input,
    options: { ...(input.options || {}) },
  };
  next.options.env = {
    SteamAppId: STEAMAPP_ID,
    ...(next.options.env || {}),
  };
  // Play autosort (v0.3.13): after any convert/deploy the start hook
  // awaited, LOOT sorts before launch when the toggle is on. Failure
  // warns once and falls back to recomputing files unsorted — it never
  // blocks launch by itself (missing-master gating stays separate).
  // Sorting writes both profile files and refreshes redirect copies.
  if (settings.lootSort) {
    const sort = h.sortLoot || sortLoadOrderWithLoot;
    await sort(api, {
      reason: 'loot-autosort-play',
      fallbackWrite: true,
      fallbackReason: 'play-launch',
    }, h.lootHooks);
  } else if (settings.redirectLaunch) {
    await refreshRedirectPluginsTxt(api);
  } else {
    await writeProfileFiles(api, null, { reason: 'play-launch' });
  }
  if (settings.redirectLaunch) {
    next.options.env.LOCALAPPDATA = path.join(
      holdingRoot(api), 'game-appdata');
  }
  return next;
}
function playBlockReason(outcome, deployErr, recheck) {
  if (deployErr) return shortNotificationText(
      `Deployment failed: ${deployErr.message || deployErr}`);
  if (outcome && outcome.halted) {
    // Short: full error detail is on the Conversion tab (v0.3.33).
    return 'Conversion failed — see the Conversion tab.';
  }
  if (outcome && outcome.gate) {
    const g = outcome.gate;
    if ((g.deployNeededDependencies || []).length
      && !(g.missingDependencies || []).length) {
      return 'Conversion is waiting on deployment of required mods: '
        + g.deployNeededDependencies.join(', ') + '.';
    }
    return 'Conversion is waiting: '
      + ((g.missing || []).join(', ') || 'preconditions unmet') + '.';
  }
  if (outcome && outcome.skippedMods && outcome.skippedMods.length) {
    return 'Mods were skipped (missing masters) — see the Conversion tab.';
  }
  if (outcome && outcome.blocked && outcome.blocked.length) {
    return 'Plugins are blocked by missing masters — see the Conversion tab.';
  }
  if (recheck && recheck.pendingCount > 0) {
    return `${recheck.pendingCount} mod(s) are still awaiting conversion.`;
  }
  if (recheck && recheck.basePending) return 'Base games are not converted yet.';
  if (recheck && recheck.missingMasters > 0) {
    return 'Missing masters must be installed before launch.';
  }
  if (recheck && recheck.needToDeploy) return 'Deployment is still pending.';
  return 'Conversion did not complete; the game was not launched.';
}
function makeStartHook(api, hooks) {
  const h = hooks || {};
  return async (input) => {
    if (!(h.isLaunch || isFallout34Launch)(api, input)) return input;
    if (playFlowRunning) {
      throw userCanceledError(
        'Fallout 34 is already converting/deploying before launch.');
    }
    const checkPending = h.checkPending
      ? () => h.checkPending(api) : () => checkPlayPending(api);
    let pending;
    try {
      pending = await checkPending();
    } catch (err) {
      // Never silent-bypass on a check error (v0.3.31).
      log('error', 'fallout34: Play pending check failed; launch blocked', err);
      showMainPage(api, F34_PROGRESS_PAGE_ID);
      try {
        api.sendNotification({
          id: 'fallout34-play-blocked', type: 'warning',
          title: 'Fallout 34 launch blocked',
          message: 'Could not verify conversions before launch — '
            + 'see the Conversion tab.',
        });
      } catch (e) { /* tab still shows */ }
      throw userCanceledError('Fallout 34 launch blocked: pending check failed.');
    }
    if (!pending.needsWork) {
      return (h.prepareInput || prepareLaunchInput)(api, input);
    }
    playFlowRunning = true;
    try {
      log('info', 'fallout34: Play with pending work; converting first', pending);
      let deployErr = null;
      let outcome = null;
      let recheck = pending;
      // Up to two deploys: first may gate-wait deploy-needed (purged
      // deployment); second runs conversion, then lands output.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        // eslint-disable-next-line no-await-in-loop
        deployErr = await (h.deploy || deployModsAndWait)(api);
        outcome = h.outcome ? h.outcome() : lastPipelineOutcome;
        if (deployErr || (outcome && outcome.halted)) break;
        // eslint-disable-next-line no-await-in-loop
        recheck = await checkPending();
        const gateDeployOnly = outcome && outcome.waiting && outcome.gate
          && (outcome.gate.deployNeededDependencies || []).length
          && !(outcome.gate.missingDependencies || []).length
          && !(outcome.gate.missingFolders || []).length;
        if (!recheck.needsWork) break;
        if (!gateDeployOnly) break;
        log('info', 'fallout34: Play gate waiting on deployment; '
          + 'deploying again to convert', {});
      }
      const stillWaiting = outcome && (outcome.halted
        || (outcome.skippedMods && outcome.skippedMods.length)
        || (outcome.blocked && outcome.blocked.length)
        || (outcome.waiting && recheck.needsWork));
      if (deployErr || stillWaiting || recheck.needsWork) {
        const reason = playBlockReason(outcome, deployErr, recheck);
        log('warn', 'fallout34: Play blocked', { reason });
        showMainPage(api, F34_PROGRESS_PAGE_ID);
        if (getProgress(api).status === 'running'
          || getProgress(api).status === 'idle') {
          finishConversionUi(api, {
            status: 'waiting',
            summary: 'Launch blocked — conversion not complete.',
            error: reason + '\n\nThe game was not launched. '
              + 'Fix the above, then Play again.',
            notify: false,
          });
        }
        try {
          api.sendNotification({
            id: 'fallout34-play-blocked', type: 'warning',
            title: 'Fallout 34 launch blocked',
            message: reason,
            actions: [{
              title: 'Show progress',
              action: (dismiss) => {
                dismiss(); showMainPage(api, F34_PROGRESS_PAGE_ID);
              },
            }],
          });
        } catch (e) { /* tab still shows */ }
        throw userCanceledError(
          'Fallout 34 conversion did not complete; launch canceled.');
      }
      return await (h.prepareInput || prepareLaunchInput)(api, input);
    } finally {
      playFlowRunning = false;
    }
  };
}
// Convert now (v0.3.31, live testing .30: click did nothing visible).
// Always a visible outcome: conversion starts, or a notification +
// Conversion-tab status line naming the exact reason. Gate
// deploy-needed-only: deploy once first, then convert — no silent
// waiting when one deploy fixes it.
async function convertNow(api, hooks) {
  const h = hooks || {};
  log('info', 'fallout34: Convert now clicked', { version: EXTENSION_VERSION });
  const notify = (title, message) => {
    try {
      api.sendNotification({
        id: 'fallout34-convert-now', type: 'warning', title,
        message: shortNotificationText(message),
        actions: [{
          title: 'Show progress',
          action: (dismiss) => {
            dismiss(); showMainPage(api, F34_PROGRESS_PAGE_ID);
          },
        }],
      });
    } catch (e) { /* status line below still shows */ }
  };
  const showStatus = (summary, error) => {
    showMainPage(api, F34_PROGRESS_PAGE_ID);
    setProgress(api, {
      ...idleProgress(), status: 'waiting', reason: 'manual',
      phase: summary, summary, error: error || summary,
      finishedAt: Date.now(),
    });
  };
  try {
    const running = h.isRunning ? h.isRunning() : !!pipelinePromise;
    if (running) {
      showMainPage(api, F34_PROGRESS_PAGE_ID);
      notify('Fallout 34 conversion already running',
        'A conversion is already running — watch the Conversion tab.');
      log('info', 'fallout34: Convert now: already running', {});
      return { converted: 0, waiting: true, alreadyRunning: true };
    }
    // Deploy-needed gate: land dependency files first.
    try {
      const pending = h.checkPending
        ? await h.checkPending(api) : checkPlayPending(api);
      if (pending && (pending.pendingCount > 0 || pending.basePending)) {
        const settings = getSettings(api);
        const gate = h.checkPreconditions
          ? h.checkPreconditions(settings)
          : conversionPreconditions(settings, api);
        if (!gate.ok
          && (gate.deployNeededDependencies || []).length
          && !(gate.missingDependencies || []).length
          && !(gate.missingFolders || []).length) {
          log('info', 'fallout34: Convert now gate deploy-needed; '
            + 'deploying first', { missing: gate.missing });
          notify('Fallout 34: deploying required mods first',
            'Required mods are installed and enabled; deploying so '
            + 'their files land, then converting.');
          const deployErr = await (h.deploy || deployModsAndWait)(api);
          if (deployErr) {
            const msg = `Deployment failed: ${deployErr.message || deployErr}`;
            showStatus('Convert now blocked — deployment failed.', msg);
            notify('Fallout 34 conversion blocked', msg);
            return { converted: 0, halted: true, error: deployErr };
          }
        }
      }
    } catch (err) {
      log('warn', 'fallout34: Convert now pre-check failed', err);
    }
    const outcome = await (h.runPipeline || runConversionPipeline)(api, 'manual');
    log('info', 'fallout34: Convert now outcome', {
      converted: outcome && outcome.converted,
      waiting: !!(outcome && outcome.waiting),
      halted: !!(outcome && outcome.halted),
    });
    if (outcome && outcome.halted) {
      // Pipeline already presented error on the tab; add explicit notice.
      notify('Fallout 34 conversion failed',
        'See the Conversion tab for details.');
      return outcome;
    }
    if (outcome && outcome.waiting) {
      // Gate/missing-master presentation already fired; ensure a
      // Convert-now-specific visible line if tab is idle.
      if (getProgress(api).status === 'idle') {
        const reason = playBlockReason(outcome, null, null);
        showStatus('Conversion waiting.', reason);
        notify('Fallout 34 conversion waiting', reason);
      }
      return outcome;
    }
    if (!outcome || !outcome.converted) {
      const msg = 'Nothing to convert: no enabled Fallout 3 / New Vegas '
        + 'mods are awaiting conversion in the active profile, and '
        + 'the base games are converted. If a mod shows Awaiting '
        + 'below, enable it in this profile, then Convert now again.';
      showStatus('Nothing to convert.', msg);
      notify('Fallout 34: nothing to convert', msg);
      return outcome || { converted: 0 };
    }
    return outcome;
  } catch (err) {
    log('error', 'fallout34: Convert now failed', err);
    showStatus('Convert now failed.', String(err.message || err));
    notify('Fallout 34 conversion failed', String(err.message || err));
    return { converted: 0, halted: true, error: err };
  }
}
// Page Launch button: go through api.runExecutable so the same start
// hook (conversion -> deployment -> launch) applies as native Play.
// Fallback direct spawn only if runExecutable is unavailable, after
// running the same pipeline+deploy sequence manually.
async function launchFallout34(api) {
  const settings = getSettings(api);
  const fo4Path = settings.dedicatedFo4Path;
  if (!fo4Path) return;
  const exe = path.join(fo4Path, 'f4se_loader.exe');
  if (typeof api.runExecutable === 'function') {
    await api.runExecutable(exe, [], {
      cwd: fo4Path, suggestDeploy: true, detach: true,
      env: { SteamAppId: STEAMAPP_ID },
    });
    return;
  }
  const hook = makeStartHook(api);
  const input = await hook({
    executable: exe, args: [],
    options: { cwd: fo4Path, env: { SteamAppId: STEAMAPP_ID } },
  });
  const child = childProcess.spawn(String(input.executable),
    (input.args || []).map((arg) => String(arg)), {
    cwd: fo4Path, detached: true, stdio: 'ignore',
    env: { ...process.env, ...((input.options || {}).env || {}) },
  });
  child.unref();
}

// ---------------------------------------------------------------------------
// Clean reset / uninstall (v0.3.7, design decision: testing-grade, repeatable full
// conversion). Two levels:
// - Reset conversion: keep settings/downloads/mod entries; purge
//   deployment, remove base conversion + records, restore FO3/NV
//   originals from source cache (entries stay, type f34-pending),
//   redeploy remaining mods with conversion suppressed once, then
//   recompute remaining Fallout 34 profile files. Native profile sync
//   restores Fallout 4 files on switch; switch to Fallout 4 before
//   unmanaging Fallout 34. Fresh-manage conversion state, paths intact.
// - Remove Fallout 34 management: additionally clear extension
//   settings/persistent state and do not redeploy.
// Never deletes dedicated FO4 copy, FO3/FNV installs, installer
// folder, downloads, or FO4-native mod entries/staging. Work/source
// caches are explicit choices with sizes. Purge uses Vortex's
// documented purge-mods event (allowFallback, callback) FIRST, so
// hardlinks are removed by Vortex's own manifest before staging is
// touched. Every step reports; failures are listed, never silent.
// ---------------------------------------------------------------------------
let resetInProgress = false;
function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = n / 1024;
  let unit = units[0];
  for (let i = 1; i < units.length && value >= 1024; i += 1) {
    value /= 1024; unit = units[i];
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1).replace(/\.0$/, '')} ${unit}`;
}
function dirSizeSync(dir) {
  let total = 0;
  let seen = 0;
  const walk = (current) => {
    let entries = [];
    try { entries = nodeFs.readdirSync(current, { withFileTypes: true }); }
    catch (err) { return; }
    entries.forEach((entry) => {
      seen += 1;
      if (seen > 2000000) return;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        try { total += nodeFs.statSync(full).size; } catch (err) { /* race */ }
      }
    });
  };
  if (dir) walk(dir);
  return total;
}
function sameOrInsideWin(child, parent) {
  if (!child || !parent) return false;
  const c = winPath.resolve(String(child));
  const p = winPath.resolve(String(parent));
  return c.toLowerCase() === p.toLowerCase() || isPathInside(c, p);
}
function isSafeResetDeletePath(candidate, protectedPaths) {
  if (!candidate) return false;
  const resolved = winPath.resolve(String(candidate));
  if (resolved === winPath.parse(resolved).root) return false;
  return !(protectedPaths || []).some((protectedPath) => {
    if (!protectedPath) return false;
    const prot = winPath.resolve(String(protectedPath));
    // Refuse the protected folder itself and any ancestor of it.
    // Known children (base staging, Fallout34_Work) are allowed.
    return resolved.toLowerCase() === prot.toLowerCase()
      || isPathInside(prot, resolved);
  });
}
function workCachePath(settings) {
  const s = settings || {};
  return s.workFolder
    || (s.dedicatedFo4Path
      ? winPath.join(s.dedicatedFo4Path, 'Fallout34_Work') : '');
}
function buildResetPlan(input) {
  const opts = input || {};
  const level = opts.level === 'full' ? 'full' : 'reset';
  const settings = opts.settings || {};
  const staging = opts.stagingPath || '';
  const holding = opts.holdingRoot || '';
  const records = opts.records || {};
  const mods = opts.mods || [];
  const options = {
    deleteSourceCache: false,
    deleteWorkCache: false,
    deletePluginsBackups: level === 'full',
    ...(opts.options || {}),
  };
  const protectedPaths = [
    settings.dedicatedFo4Path, settings.fo3Path, settings.fnvPath,
    settings.installerPath, staging,
  ].filter(Boolean);
  const sourceCache = holding ? winPath.join(holding, 'source-cache') : '';
  const workCache = workCachePath(settings);
  const convertedMods = mods.filter((m) => m.id !== BASE_MOD_ID
    && (records[m.id] || m.origin === 'fo3' || m.origin === 'fnv')
    && records[m.id]);
  const cacheExists = new Set(opts.cacheExists || []);
  const restoreMods = convertedMods
    .filter((m) => cacheExists.has(m.id))
    .map((m) => ({
      id: m.id, stagingDir: m.dir,
      cacheDir: winPath.join(sourceCache, m.id),
    }));
  const quarantineMods = convertedMods
    .filter((m) => !cacheExists.has(m.id))
    .map((m) => ({
      id: m.id, stagingDir: m.dir,
      quarantineDir: holding
        ? winPath.join(holding, 'reset-quarantine', m.id) : '',
    }));
  const deleteCandidates = [];
  const addDelete = (label, target) => {
    if (target) deleteCandidates.push({ label, path: target });
  };
  if (staging) addDelete('Fallout 34 base conversion staging', winPath.join(staging, BASE_MOD_ID));
  ['convert-out', 'convert-inbox', 'pending-no-deploy', 'base-no-deploy',
    'fo3-source-holding', 'fnv-source-holding', 'installer-appdata',
    'game-appdata', 'modconv-work'].forEach((sub) => {
    if (holding) addDelete(`holding folder ${sub}`, winPath.join(holding, sub));
  });
  if (options.deleteSourceCache) addDelete('original FO3/NV source cache', sourceCache);
  if (options.deleteWorkCache) addDelete('installer work cache', workCache);
  if (options.deletePluginsBackups) {
    (opts.pluginsBackups || []).forEach((backup) => {
      addDelete('plugins.txt backup', backup);
    });
  }
  const seen = new Set();
  const deletePaths = [];
  const refusedPaths = [];
  deleteCandidates.forEach((item) => {
    const key = winPath.resolve(item.path).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    if (isSafeResetDeletePath(item.path, protectedPaths)) deletePaths.push(item);
    else refusedPaths.push(item);
  });
  const remainingMods = mods
    .filter((m) => m.id !== BASE_MOD_ID)
    .map((m) => m.id);
  const actions = [
    'Purge deployed Fallout 34 profile mods through Vortex first '
      + '(hardlinks removed by Vortex deployment manifest; staging kept).',
    'Remove Fallout 34 base mod entry, dependency rules and converted '
      + 'base-game staging.',
    restoreMods.length
      ? `Restore original files for ${restoreMods.length} converted `
        + 'FO3/NV mod(s) from source cache; entries remain as '
        + 'awaiting-conversion mods.'
      : 'No converted FO3/NV mod originals to restore.',
    quarantineMods.length
      ? `Move ${quarantineMods.length} converted mod staging folder(s) `
        + 'without a source cache to reset-quarantine (reinstall those '
        + 'mods before reconverting).'
      : 'No converted mods need quarantine.',
    'Clear conversion records, stale state, load-order seed and '
      + 'dependency-rule/tag stamps made by this extension.',
    'Recompute the remaining Fallout 34 plugins.txt/loadorder.txt if '
      + 'Fallout 34 is active; Vortex native profile sync restores '
      + 'Fallout 4 profile files on switch. Switch to Fallout 4 before '
      + 'unmanaging Fallout 34.',
    options.deleteSourceCache
      ? `Delete source cache (${formatBytes(opts.sourceCacheSize)}).`
      : `Keep source cache (${formatBytes(opts.sourceCacheSize)}).`,
    options.deleteWorkCache
      ? `Delete installer work cache ${workCache} `
        + `(${formatBytes(opts.workCacheSize)}).`
      : `Keep installer work cache ${workCache} `
        + `(${formatBytes(opts.workCacheSize)}); keeping it makes `
        + 'reconversion much faster.',
    level === 'full'
      ? 'Clear Fallout 34 extension settings and persistent state; '
        + 'do not redeploy.'
      : 'Keep extension settings/paths and downloads; redeploy '
        + 'remaining mods once with conversion suppressed.',
  ];
  return {
    level, options, protectedPaths, sourceCache, workCache,
    restoreMods, quarantineMods, deletePaths, refusedPaths,
    remainingMods, actions,
    clearSettings: level === 'full',
    redeploy: level !== 'full',
    neverDelete: [
      'dedicated Fallout 4 copy itself', 'Fallout 3 install',
      'Fallout: New Vegas install', 'Fallout 34 installer folder',
      'user downloads', 'FO4-native mod entries and staging',
    ],
  };
}
function purgeModsAndWait(api, hooks) {
  if (hooks && hooks.purge) return hooks.purge(api);
  return new Promise((resolve) => {
    let settled = false;
    const done = (err) => {
      if (!settled) { settled = true; resolve(err || null); }
    };
    const timer = setTimeout(
      () => done(new Error('purge-mods timed out after 120s')), 120000);
    try {
      api.events.emit('purge-mods', true, (err) => {
        clearTimeout(timer); done(err);
      });
    } catch (err) {
      clearTimeout(timer); done(err);
    }
  });
}
function stripExtensionStamps(api) {
  const mods = (((api.getState().persistent || {}).mods || {})[GAME_ID]) || {};
  Object.values(mods).forEach((mod) => {
    if (!mod || !actions || typeof actions.setModAttribute !== 'function') return;
    const attrs = mod.attributes || {};
    const tags = [].concat(attrs.referenceTags || [])
      .filter((tag) => !String(tag).startsWith('fallout34-required-'));
    try {
      api.store.dispatch(actions.setModAttribute(
        GAME_ID, mod.id, 'referenceTags', tags));
      if (attrs.f34Origin) {
        api.store.dispatch(actions.setModAttribute(
          GAME_ID, mod.id, 'f34Origin', undefined));
      }
    } catch (err) { log('warn', 'fallout34: stamp strip failed', err); }
  });
  if (actions && typeof actions.removeModRule === 'function') {
    const fo4Version = getFo4Version(getSettings(api).dedicatedFo4Path);
    [...legacyDependencyRules(), ...legacyDependencyRulesV2(),
      ...dependencyRules('1.10.163'), ...dependencyRules('1.10.984'),
      ...dependencyRules('1.11.240'), ...dependencyRules(null),
      ...dependencyRules(fo4Version)].forEach((rule) => {
      try {
        api.store.dispatch(actions.removeModRule(GAME_ID, BASE_MOD_ID, rule));
      } catch (err) { /* rule may not exist */ }
    });
  }
}
async function executeResetPlan(api, plan, hooks) {
  const h = hooks || {};
  const done = [];
  const failures = [];
  if (resetInProgress) {
    return { done, failures: ['Another reset is already running.'] };
  }
  if (pipelinePromise || installerRunning) {
    return { done, failures: ['Conversion is running; reset refused.'] };
  }
  resetInProgress = true;
  try {
    const purgeErr = await purgeModsAndWait(api, h);
    if (purgeErr) {
      failures.push(`Purge failed, reset aborted before deleting `
        + `anything: ${purgeErr.message || purgeErr}`);
      return { done, failures };
    }
    done.push('Purged deployed mods through Vortex.');
    stripExtensionStamps(api);
    done.push('Removed dependency rules and extension tags.');
    // Restore/quarantine converted source mods before cache deletion.
    for (const item of plan.restoreMods) {
      try {
        if (h.restoreMod) await h.restoreMod(item);
        else {
          nodeFs.rmSync(item.stagingDir, { recursive: true, force: true });
          nodeFs.cpSync(item.cacheDir, item.stagingDir, { recursive: true });
        }
        if (actions && typeof actions.setModType === 'function') {
          api.store.dispatch(actions.setModType(GAME_ID, item.id, 'f34-pending'));
        }
        done.push(`Restored originals for ${item.id}.`);
      } catch (err) {
        failures.push(`Restore ${item.id}: ${err.message}`);
      }
    }
    for (const item of plan.quarantineMods) {
      try {
        if (h.quarantineMod) await h.quarantineMod(item);
        else if (nodeFs.existsSync(item.stagingDir)) {
          nodeFs.mkdirSync(path.dirname(item.quarantineDir), { recursive: true });
          nodeFs.rmSync(item.quarantineDir, { recursive: true, force: true });
          nodeFs.renameSync(item.stagingDir, item.quarantineDir);
          nodeFs.mkdirSync(item.stagingDir, { recursive: true });
        }
        if (actions && typeof actions.setModType === 'function') {
          api.store.dispatch(actions.setModType(GAME_ID, item.id, 'f34-pending'));
        }
        done.push(`Quarantined converted staging for ${item.id}.`);
      } catch (err) {
        failures.push(`Quarantine ${item.id}: ${err.message}`);
      }
    }
    // Remove base mod entry before deleting its staging folder.
    try {
      if (h.removeBaseMod) await h.removeBaseMod(api);
      else if (baseModExists(api)) {
        if (actions && typeof actions.removeMod === 'function') {
          api.store.dispatch(actions.removeMod(GAME_ID, BASE_MOD_ID));
        } else {
          api.events.emit('remove-mod', GAME_ID, BASE_MOD_ID);
        }
      }
      done.push('Removed Fallout 34 base mod entry.');
    } catch (err) {
      failures.push(`Remove base mod entry: ${err.message}`);
    }
    for (const item of plan.deletePaths) {
      try {
        if (h.deletePath) await h.deletePath(item);
        else nodeFs.rmSync(item.path, { recursive: true, force: true });
        done.push(`Deleted ${item.label}: ${item.path}`);
      } catch (err) {
        failures.push(`Delete ${item.label} (${item.path}): ${err.message}`);
      }
    }
    plan.refusedPaths.forEach((item) => {
      failures.push(`Refused unsafe delete path ${item.path} (${item.label}).`);
    });
    // Persistent conversion state. Full also clears import memory.
    setPersistent(api, 'conversionRecords', {});
    setPersistent(api, 'logPluginOrder', []);
    setPersistent(api, 'pluginLoadOrder', []);
    setPersistent(api, 'pluginLoadOrderByProfile', {});
    setPersistent(api, 'blockedPlugins', []);
    setPersistent(api, 'blockedPluginsByProfile', {});
    setPersistent(api, 'lastWrittenProfileFiles', {});
    setPersistent(api, 'dependencyRulesAttached', false);
    setPersistent(api, 'dependencyRulesVersion', 0);
    setPersistent(api, 'lastConvertedInstallerVersion', '');
    setPersistent(api, 'installerUpdateSignature', '');
    setPersistent(api, 'staleConvertedCheck', null);
    if (plan.level === 'full') {
      setPersistent(api, 'importedDownloadIds', {});
      setPersistent(api, 'loadOrderRules', []);
    }
    done.push('Cleared conversion records and stale state.');
    if (plan.redeploy) {
      const deployErr = h.deploy
        ? await h.deploy(api) : await deployModsAndWait(api);
      if (deployErr) {
        failures.push(`Redeploy remaining mods: `
          + `${deployErr.message || deployErr}`);
      } else {
        done.push('Redeployed remaining mods (conversion suppressed).');
      }
    }
    // Native profile sync owns restoring Fallout 4 files on switch.
    // Reset only makes the live Fallout 34 files match what remains
    // deployed, so switch-away import cannot capture a stale converted
    // list into this Fallout 34 profile. Do this before clearing
    // settings on a full removal, while the dedicated path is known.
    if (isFallout34Active(api)) {
      try {
        const result = h.writeProfileFiles
          ? await h.writeProfileFiles(api, null, {
            reason: 'reset-recompute',
          })
          : await writeProfileFiles(api, null, {
            reason: 'reset-recompute',
          });
        if (result && result.written) {
          done.push('Recomputed remaining Fallout 34 '
            + 'plugins.txt/loadorder.txt.');
        } else {
          failures.push('Recompute Fallout 34 profile files skipped: '
            + `${(result && result.skipped) || 'unknown reason'}.`);
        }
      } catch (err) {
        failures.push(`Recompute Fallout 34 profile files: ${err.message}`);
      }
    } else {
      done.push('Fallout 34 profile files left to native profile sync '
        + '(Fallout 34 was not active).');
    }
    if (plan.clearSettings) {
      Object.keys(SETTING_DEFAULTS).forEach((key) => {
        setSetting(api, key, SETTING_DEFAULTS[key]);
      });
      done.push('Cleared Fallout 34 extension settings.');
    }
    setPersistent(api, 'pluginsSwap', {});
    setPersistent(api, 'pluginsTxtBackedUp', false);
    setProgress(api, idleProgress());
    lastWaitingSignature = '';
    lastMissingSignature = '';
    notifiedSignatures.clear();
    return { done, failures };
  } finally {
    resetInProgress = false;
  }
}
function currentResetPlan(api, level, options) {
  const settings = getSettings(api);
  const holding = holdingRoot(api);
  const records = getPersistent(api).conversionRecords || {};
  const described = describeMods(api);
  const cacheExists = described
    .filter((d) => nodeFs.existsSync(
      path.join(holding, 'source-cache', d.id)))
    .map((d) => d.id);
  const target = pluginsTxtPath(api);
  let backups = [];
  try {
    backups = nodeFs.readdirSync(path.dirname(target))
      .filter((name) => name.startsWith('plugins.txt.fallout34-backup'))
      .map((name) => path.join(path.dirname(target), name));
  } catch (err) { backups = []; }
  return buildResetPlan({
    level, settings, stagingPath: stagingPath(api), holdingRoot: holding,
    records, mods: described, cacheExists, options,
    sourceCacheSize: dirSizeSync(path.join(holding, 'source-cache')),
    workCacheSize: dirSizeSync(workCachePath(settings)),
    pluginsBackups: backups,
  });
}
async function showResetDialog(api, level) {
  const title = level === 'full'
    ? 'Remove Fallout 34 management?' : 'Reset Fallout 34 conversion?';
  const ask = async (question, text, labels) => {
    const result = await api.showDialog('question', question,
      { text }, labels.map((label) => ({ label })));
    return result && result.action;
  };
  let plan = currentResetPlan(api, level, {});
  const sourceChoice = await ask(title,
    `Original FO3/NV source cache is `
      + `${formatBytes(dirSizeSync(plan.sourceCache))}. Keeping it lets `
      + 'reset restore originals and reconversion start immediately. '
      + 'Delete it only for a completely clean test.',
    ['Cancel', 'Keep source cache', 'Delete source cache']);
  if (!sourceChoice || sourceChoice === 'Cancel') return null;
  const workChoice = await ask(title,
    `Installer work cache (${plan.workCache}) is `
      + `${formatBytes(dirSizeSync(plan.workCache))}. Keeping it makes `
      + 'reconversion much faster; deleting it forces a full reconvert.',
    ['Cancel', 'Keep work cache', 'Delete work cache']);
  if (!workChoice || workChoice === 'Cancel') return null;
  let backupChoice = 'Keep plugins.txt backups';
  if (level === 'full') {
    backupChoice = await ask(title,
      'Delete timestamped plugins.txt backups made by older versions '
        + 'of this extension? Native Vortex profile copies are not '
        + 'deleted here; switch to Fallout 4 before unmanaging.',
      ['Cancel', 'Keep plugins.txt backups', 'Delete plugins.txt backups']);
    if (!backupChoice || backupChoice === 'Cancel') return null;
  }
  plan = currentResetPlan(api, level, {
    deleteSourceCache: sourceChoice === 'Delete source cache',
    deleteWorkCache: workChoice === 'Delete work cache',
    deletePluginsBackups: backupChoice === 'Delete plugins.txt backups',
  });
  const text = [
    'This will:',
    ...plan.actions.map((action) => `• ${action}`),
    '',
    'Delete paths:',
    ...(plan.deletePaths.length
      ? plan.deletePaths.map((item) => `• ${item.path}`)
      : ['• (none)']),
    '',
    `Mods remaining in the list: ${plan.remainingMods.join(', ') || '(none)'}`,
    `Never deleted: ${plan.neverDelete.join('; ')}.`,
  ].join('\n');
  const confirm = await ask(title, text,
    ['Cancel', level === 'full' ? 'Remove management' : 'Reset conversion']);
  if (!confirm || confirm === 'Cancel') return null;
  const result = await executeResetPlan(api, plan);
  api.sendNotification({
    id: 'fallout34-reset-complete',
    type: result.failures.length ? 'warning' : 'success',
    title: level === 'full'
      ? 'Fallout 34 management removed' : 'Fallout 34 conversion reset',
    message: result.failures.length
      ? `Completed with ${result.failures.length} problem(s):\n`
        + result.failures.join('\n')
      : (level === 'full'
        ? 'Conversion state, settings and extension stamps cleared. '
          + 'Games, installer, downloads and mod entries were kept.'
        : 'Ready for a fresh conversion. Settings, downloads and mod '
          + 'entries were kept; remaining mods were redeployed.'),
  });
  return result;
}

// ---------------------------------------------------------------------------
// Import bridge: FO3/FNV/FO4 downloads land in those profiles (nxm domain
// routing); offer one-click import into Fallout 34. Primary route:
// set-download-games + start-install-download (EVENTS.md). Fallback:
// copy archive into Fallout 34 downloads + import-downloads/start-install.
// ---------------------------------------------------------------------------
function listImportCandidates(api) {
  const state = api.getState();
  const downloads = (state.persistent.downloads || {}).files || {};
  const imported = getPersistent(api).importedDownloadIds || {};
  return Object.keys(downloads)
    .map((dlId) => ({ dlId, dl: downloads[dlId] }))
    .filter(({ dlId, dl }) => dl
      && dl.game && SOURCE_GAME_IDS.includes(dl.game)
      && dl.state === 'finished'
      && dl.localPath
      && !imported[dlId]);
}

function emitAsync(api, event, ...args) {
  // set-download-games / start-install-download are registered
  // with api.onAsync in Vortex 2.10.1 (download_management
  // index.ts) and must be called through api.emitAndAwait, as
  // core does (queryDLInfo, guessModID). Emitting them through
  // api.events.emit with a trailing callback produced the
  // "Invalid event handler" notifications (v0.3.15, x2).
  if (api && typeof api.emitAndAwait === 'function') {
    return Promise.race([
      Promise.resolve(api.emitAndAwait(event, ...args)),
      new Promise((resolve, reject) => {
        setTimeout(
          () => reject(new Error(`${event} timed out`)), 30000);
      }),
    ]);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${event} timed out`)), 30000);
    api.events.emit(event, ...args, (err, result) => {
      clearTimeout(timer);
      if (err) reject(err); else resolve(result);
    });
  });
}

async function importOne(api, candidate) {
  const { dlId, dl } = candidate;
  try {
    // Primary: reassign download to fallout34, then install from it.
    await emitAsync(api, 'set-download-games', dlId, [GAME_ID]);
    await emitAsync(api, 'start-install-download', dlId, true);
  } catch (primaryErr) {
    log('warn', 'fallout34: download reassignment failed, trying archive copy',
      { dlId, error: primaryErr.message });
    // Fallback: copy archive into Fallout 34's download folder and install
    // from the archive path while Fallout 34 is active.
    const state = api.getState();
    const srcDir = selectors.downloadPathForGame(state, dl.game);
    const dstDir = selectors.downloadPathForGame(state, GAME_ID);
    await fs.ensureDirWritableAsync(dstDir);
    const dst = path.join(dstDir, dl.localPath);
    await fs.copyAsync(path.join(srcDir, dl.localPath), dst);
    await emitAsync(api, 'start-install', dst);
  }
  api.store.dispatch({
    type: ACT_MARK_IMPORTED,
    payload: { downloadId: dlId, timestamp: new Date().toISOString() },
  });
}

// ---------------------------------------------------------------------------
// Download routing race fix (v0.3.15, testing: a test mod of
// the Commonwealth downloaded while Fallout 34 was active, Vortex
// prompted "already installed — Replace existing mod on all
// profiles" against his Fallout 4 copy).
//
// Why the old did-finish-download -> async importOne lost: Vortex
// 2.10.1 IPCDownloadAdapter settleCompleted dispatches
// finishDownload, synchronously emits did-finish-download, then
// immediately emits start-install-download when automation install
// is on. Our handler awaited set-download-games (async file move),
// so auto-install read the download's original game (fallout4)
// first. onStartInstallDownload picks forcedGameId = active game
// IF the download's compatible-games list includes it, else the
// primary game; the archive path is resolved from the PRIMARY
// game's download folder. So the winning move is synchronous and
// early: add fallout34 to the compatible list while keeping the
// source game primary — [source, 'fallout34'] — before
// start-install-download can fire. Install then targets the
// active Fallout 34 profile (existing Fallout 4 copy untouched,
// no replace-all-profiles prompt), archive still read from the
// source download folder, and after did-install-mod we move the
// archive under Fallout 34 with set-download-games.
//
// Decision is recorded when the download first appears
// (onStateChange on persistent.downloads.files): route only if
// Fallout 34 is active then and the toggle is on. A download
// started under another game is never stolen, even if the user
// switches to Fallout 34 before it finishes. did-finish-download
// re-applies the synchronous mark as belt-and-braces for adopted
// browser downloads that may appear already finished.
// ---------------------------------------------------------------------------
const routedDownloadIds = new Set();
const ignoredDownloadIds = new Set();
const pendingRoutedInstalls = new Map(); // dlId -> { source, localPath }

function downloadGamesOf(dl) {
  if (!dl) return [];
  if (Array.isArray(dl.game)) return dl.game.filter(Boolean);
  return dl.game ? [dl.game] : [];
}
function downloadSourceGame(dl) {
  const games = downloadGamesOf(dl);
  return games.find((g) => SOURCE_GAME_IDS.includes(g)) || '';
}
// Pure: compatible-games list that makes Vortex auto-install target
// Fallout 34 while the archive path still resolves from the source
// game's download folder. Null when nothing to do.
function compatibleGamesForRouting(dl) {
  const games = downloadGamesOf(dl);
  const source = games[0];
  if (!source || !SOURCE_GAME_IDS.includes(source)) return null;
  if (games.includes(GAME_ID)) return null;
  return [source, GAME_ID];
}
function markDownloadRoutable(api, dlId, dl) {
  const games = compatibleGamesForRouting(dl);
  if (!games) return false;
  // Synchronous dispatch — this must land before Vortex emits
  // start-install-download in the same settle sequence.
  api.store.dispatch({
    type: 'SET_COMPATIBLE_GAMES',
    payload: { id: dlId, games },
  });
  log('info', 'fallout34: download routed to Fallout 34 '
    + '(compatible games marked before auto-install)',
    { dlId, games, localPath: dl && dl.localPath });
  return true;
}
// Pure decision for a newly-seen download.
function downloadRouteDecision(input) {
  const i = input || {};
  if (!i.routeDownloads) return 'ignore';
  if (i.activeGameId !== GAME_ID) return 'ignore';
  if (!downloadSourceGame(i.dl)) return 'ignore';
  return 'route';
}
function observeDownloads(api, prevFiles, curFiles) {
  const prev = prevFiles || {};
  const cur = curFiles || {};
  let activeGameId = '';
  try { activeGameId = selectors.activeGameId(api.getState()); }
  catch (err) { activeGameId = ''; }
  const settings = getSettings(api);
  Object.keys(cur).forEach((dlId) => {
    // v0.3.23: downloads state changes on every progress tick;
    // unchanged records (same object reference) need no work.
    if (prev[dlId] && prev[dlId] === cur[dlId]) return;
    if (routedDownloadIds.has(dlId)) {
      // Metadata lookup can rewrite compatible games; re-mark if
      // fallout34 fell out before the download finished.
      const dlNow = cur[dlId];
      if (dlNow && dlNow.state !== 'finished'
        && !downloadGamesOf(dlNow).includes(GAME_ID)) {
        markDownloadRoutable(api, dlId, dlNow);
      }
      return;
    }
    if (ignoredDownloadIds.has(dlId)) return;
    const dl = cur[dlId];
    const isNew = !prev[dlId];
    const gameArrived = prev[dlId]
      && !downloadSourceGame(prev[dlId]) && downloadSourceGame(dl);
    if (!isNew && !gameArrived) return;
    // Downloads already finished when first seen are old records
    // (startup/state load), not a live routing decision — except a
    // just-adopted browser download, which did-finish-download
    // handles synchronously. Never retro-steal finished records.
    if (dl && dl.state === 'finished' && isNew && prevFiles !== undefined
      && Object.keys(prev).length > 0) {
      ignoredDownloadIds.add(dlId);
      return;
    }
    const decision = downloadRouteDecision({
      activeGameId, routeDownloads: settings.routeDownloads, dl,
    });
    if (decision === 'route') {
      routedDownloadIds.add(dlId);
      markDownloadRoutable(api, dlId, dl);
    } else if (downloadSourceGame(dl) || (dl && dl.state === 'finished')) {
      ignoredDownloadIds.add(dlId);
    }
    // else: game not known yet — decide when it arrives.
  });
}
function handleDidFinishDownload(api, downloadId) {
  const settings = getSettings(api);
  const downloads = (api.getState().persistent.downloads || {}).files || {};
  const dl = downloads[downloadId];
  if (!dl || !downloadSourceGame(dl)) return 'noop';
  const activeGameId = (() => {
    try { return selectors.activeGameId(api.getState()); }
    catch (err) { return ''; }
  })();
  if (!settings.routeDownloads) {
    if (activeGameId === GAME_ID && settings.offerImportOnDownload) {
      api.sendNotification({
        id: `fallout34-import-offer-${downloadId}`,
        type: 'info',
        title: 'Import into Fallout 34?',
        message: `${dl.localPath} downloaded under ${downloadSourceGame(dl)}.`,
        actions: [{
          title: 'Import',
          action: (dismiss) => {
            dismiss();
            importOne(api, { dlId: downloadId, dl }).catch((err) => {
              api.showErrorNotification('Fallout 34 import failed', err);
            });
          },
        }],
      });
      return 'offered';
    }
    return 'noop';
  }
  const decidedRoute = routedDownloadIds.has(downloadId);
  const decidedIgnore = ignoredDownloadIds.has(downloadId);
  if (decidedIgnore && !decidedRoute) return 'ignored';
  if (!decidedRoute && activeGameId !== GAME_ID) return 'ignored';
  // Synchronous mark BEFORE returning: Vortex emits
  // start-install-download immediately after did-finish-download
  // handlers return (automation install on).
  routedDownloadIds.add(downloadId);
  markDownloadRoutable(api, downloadId, dl);
  const state = api.getState();
  const automationInstall = !!(((state.settings || {}).automation || {}).install)
    || !!(dl.modInfo && dl.modInfo.startedAsUpdate);
  if (automationInstall) {
    // Vortex auto-install will target Fallout 34 (active + in
    // compatible list). Do NOT start a second install. Move the
    // archive under Fallout 34 once installation completes.
    pendingRoutedInstalls.set(downloadId, {
      source: downloadSourceGame(dl), localPath: dl.localPath,
    });
    api.sendNotification({
      id: `fallout34-routed-${downloadId}`, type: 'success',
      title: 'Download routed to Fallout 34',
      message: `${dl.localPath} arrived under ${downloadSourceGame(dl)} `
        + 'and is installing into Fallout 34.',
    });
    return 'routed-auto';
  }
  // Automation install off: no race. Move + install ourselves.
  importOne(api, { dlId: downloadId, dl }).then(() => {
    api.sendNotification({
      id: `fallout34-routed-${downloadId}`, type: 'success',
      title: 'Download routed to Fallout 34',
      message: `${dl.localPath} arrived under ${downloadSourceGame(dl)} `
        + 'and was moved into Fallout 34.',
    });
  }).catch((err) => {
    api.showErrorNotification('Fallout 34 download routing failed', err);
  });
  return 'routed-manual';
}
function sourceGameToOrigin(game) {
  return game === 'fallout3' ? 'fo3'
    : (game === 'falloutnv' || game === 'newvegas') ? 'fnv'
      : game === 'fallout4' ? 'fo4' : null;
}
// Stamp f34Origin at install (v0.3.17, testing: NV MCM
// showed Origin Fallout 4). Routed installs lose/overwrite Nexus
// domain attributes under the fallout34 target, so the routed
// download's source game is the authoritative evidence; plugin
// masters are the fallback. Backfill repairs existing rows (the
// MCM) on activation without reinstall: download record, recursive
// staging masters, pending type + masters.
function stampModOrigin(api, mod, origin) {
  if (!mod || !origin || mod.id === BASE_MOD_ID) return false;
  const attrs = mod.attributes || {};
  if (attrs.f34Origin === origin) return false;
  if (!actions || typeof actions.setModAttribute !== 'function') return false;
  api.store.dispatch(actions.setModAttribute(
    GAME_ID, mod.id, 'f34Origin', origin));
  originCalcCache.clear();
  log('info', 'fallout34: stamped mod origin', { modId: mod.id, origin });
  return true;
}
function originEvidenceForMod(api, mod, archiveId) {
  const state = api.getState();
  const downloads = (((state.persistent || {}).downloads || {}).files) || {};
  const dlId = archiveId || (mod && mod.archiveId);
  const pending = dlId ? pendingRoutedInstalls.get(dlId) : null;
  if (pending && pending.source) return sourceGameToOrigin(pending.source);
  const dl = dlId ? downloads[dlId] : null;
  const fromDownload = sourceGameToOrigin(dl ? downloadSourceGame(dl) : '');
  if (fromDownload) return fromDownload;
  let masters = []; let names = [];
  try {
    const staging = stagingPath(api);
    const dir = staging
      ? path.join(staging, String(mod.installationPath || mod.id || '')) : '';
    const evidence = pluginEvidenceInModDir(dir);
    masters = evidence.masters; names = evidence.names;
  } catch (err) { /* best-effort */ }
  return detectModOrigin(mod, masters, names);
}
function stampOriginOnInstall(api, gameId, archiveId) {
  try {
    if (gameId !== GAME_ID || !archiveId) return [];
    const mods = ((((api.getState().persistent || {}).mods || {})[GAME_ID]) || {});
    const stamped = [];
    Object.values(mods).forEach((mod) => {
      if (!mod || mod.archiveId !== archiveId) return;
      const origin = originEvidenceForMod(api, mod, archiveId);
      if (origin && stampModOrigin(api, mod, origin)) stamped.push(mod.id);
    });
    return stamped;
  } catch (err) {
    log('warn', 'fallout34: origin stamp on install failed', err);
    return [];
  }
}
function backfillModOrigins(api) {
  try {
    const mods = ((((api.getState().persistent || {}).mods || {})[GAME_ID]) || {});
    const stamped = [];
    Object.values(mods).forEach((mod) => {
      if (!mod || mod.id === BASE_MOD_ID) return;
      if (mod.attributes && mod.attributes.f34Origin) return;
      const origin = originEvidenceForMod(api, mod, null);
      // Only stamp positive evidence; unstamped FO4 rows stay FO4
      // by default and are not churned on every activation.
      if ((origin === 'fo3' || origin === 'fnv')
        && stampModOrigin(api, mod, origin)) stamped.push(mod.id);
    });
    return stamped;
  } catch (err) {
    log('warn', 'fallout34: origin backfill failed', err);
    return [];
  }
}
// Backfill required-source mod types for entries already in the
// profile (installed before v0.3.20, imported, or type changed by
// hand). Descriptors optional; without them reads mods state and
// matches on Nexus identity only. Returns assigned mod ids.
function assignSourceModTypes(api, described) {
  const assigned = [];
  try {
    if (!actions || typeof actions.setModType !== 'function') return assigned;
    const rows = described || Object.values(
      (((api.getState().persistent || {}).mods || {})[GAME_ID]) || {})
      .map((mod) => ({ id: mod && mod.id, mod }));
    rows.forEach((desc) => {
      if (!desc || !desc.mod || desc.id === BASE_MOD_ID) return;
      const requiredSource = desc.requiredSource
        ? REQUIRED_SOURCE_MODS.find((m) => m.key === desc.requiredSource)
        : requiredSourceModForMod(desc.mod, desc.pluginNames);
      if (!requiredSource) return;
      if (desc.mod.type !== requiredSource.modType) {
        api.store.dispatch(actions.setModType(
          GAME_ID, desc.id, requiredSource.modType));
        assigned.push(desc.id);
        log('info', 'fallout34: required source mod typed for '
          + 'source-Data deployment', { modId: desc.id,
            key: requiredSource.key, type: requiredSource.modType });
      }
    });
  } catch (err) {
    log('warn', 'fallout34: source mod type assignment failed', err);
  }
  return assigned;
}
// Assign f34-pending the moment a FO3/FNV mod lands in Fallout 34
// (v0.3.16): pipeline will-deploy assignment can lose to Vortex's
// post-install auto-deploy, letting an original NV plugin reach
// dedicated Data / the load order pre-conversion (the v0.3.15
// video listed The Mod Configuration Menu.esp). Origin evidence:
// mod attributes/domain, else the routed download's source game.
function assignPendingTypeOnInstall(api, gameId, archiveId) {
  try {
    if (gameId !== GAME_ID) return [];
    const state = api.getState();
    const mods = (((state.persistent || {}).mods || {})[GAME_ID]) || {};
    const records = (getPersistent(api) || {}).conversionRecords || {};
    const dl = archiveId
      ? (((state.persistent || {}).downloads || {}).files || {})[archiveId]
      : null;
    const dlSource = dl ? downloadSourceGame(dl) : '';
    const assigned = [];
    Object.keys(mods).forEach((id) => {
      const mod = mods[id] || {};
      if (id === BASE_MOD_ID) return;
      if (archiveId && mod.archiveId && mod.archiveId !== archiveId) return;
      // F4SE: root deployment (v0.3.21). Only on (re)install, when
      // staging layout is the new root-preserving one; pre-v0.3.21
      // installs must be reinstalled, not just retyped.
      if (Number((mod.attributes || {}).modId) === 42147) {
        if (mod.type !== 'f34-fo4-root'
          && actions && typeof actions.setModType === 'function') {
          api.store.dispatch(actions.setModType(
            GAME_ID, id, 'f34-fo4-root'));
          assigned.push(id);
          log('info', 'fallout34: F4SE typed for root deployment',
            { modId: id });
        }
        return;
      }
      // Required source mod: deploy to source Data, never convert.
      const requiredSource = requiredSourceModForMod(mod);
      if (requiredSource) {
        if (mod.type !== requiredSource.modType
          && actions && typeof actions.setModType === 'function') {
          api.store.dispatch(actions.setModType(
            GAME_ID, id, requiredSource.modType));
          assigned.push(id);
          log('info', 'fallout34: required source mod typed for '
            + 'source-Data deployment', { modId: id,
              key: requiredSource.key, type: requiredSource.modType });
        }
        return;
      }
      if (mod.type === 'f34-pending') return;
      const origin = detectModOrigin(mod, [])
        || (mod.archiveId === archiveId
          ? (dlSource === 'fallout3' ? 'fo3'
            : (dlSource === 'falloutnv' || dlSource === 'newvegas')
              ? 'fnv' : null)
          : null);
      if (origin !== 'fo3' && origin !== 'fnv') return;
      if (records[id] && records[id].sourceHash) return; // converted
      if (actions && typeof actions.setModType === 'function') {
        api.store.dispatch(actions.setModType(GAME_ID, id, 'f34-pending'));
        assigned.push(id);
        log('info', 'fallout34: source mod set to f34-pending on install',
          { modId: id, origin });
      }
    });
    return assigned;
  } catch (err) {
    log('warn', 'fallout34: pending type assignment failed', err);
    return [];
  }
}
function handleDidInstallMod(api, gameId, archiveId) {
  if (gameId === GAME_ID) repairNexusIdentity(api, archiveId);
  stampOriginOnInstall(api, gameId, archiveId);
  assignPendingTypeOnInstall(api, gameId, archiveId);
  if (!archiveId || !pendingRoutedInstalls.has(archiveId)) return false;
  const pending = pendingRoutedInstalls.get(archiveId);
  pendingRoutedInstalls.delete(archiveId);
  if (gameId !== GAME_ID) return false;
  // Install landed in Fallout 34; now move the archive record/file
  // under Fallout 34 so Downloads shows it there, not under the
  // source game. Async file move is safe now — install is done.
  emitAsync(api, 'set-download-games', archiveId, [GAME_ID])
    .then(() => log('info',
      'fallout34: routed download archive moved under Fallout 34',
      { dlId: archiveId, source: pending.source }))
    .catch((err) => log('warn',
      'fallout34: could not move routed download archive; it stays '
      + 'listed under both games', { dlId: archiveId, err: err.message }));
  return true;
}

async function importBridgeAction(api) {
  const candidates = listImportCandidates(api);
  if (candidates.length === 0) {
    api.sendNotification({
      id: 'fallout34-import-none', type: 'info',
      title: 'Import into Fallout 34',
      message: 'No un-imported downloads from Fallout 3 / New Vegas / '
        + 'Fallout 4 profiles. Download a mod from any of those Nexus '
        + 'pages and it will appear here.',
    });
    return;
  }
  const listing = candidates
    .map(({ dl }) => `• ${dl.localPath} (${dl.game})`).join('\n');
  const result = await api.showDialog('question',
    `Import ${candidates.length} download(s) into Fallout 34?`,
    { text: listing },
    [{ label: 'Cancel' }, { label: 'Import all' }]);
  if (!result || result.action !== 'Import all') return;
  let ok = 0;
  const failures = [];
  for (const candidate of candidates) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await importOne(api, candidate);
      ok += 1;
    } catch (err) {
      failures.push(`${candidate.dl.localPath}: ${err.message}`);
    }
  }
  api.sendNotification({
    id: 'fallout34-import-done',
    type: failures.length ? 'warning' : 'success',
    title: 'Import into Fallout 34',
    message: `Imported ${ok}/${candidates.length}.`
      + (failures.length ? `\nFailed:\n${failures.join('\n')}` : '')
      + '\nFO3/NV mods: set mod type to convert/source as needed; '
      + 'FO4 mods install normally.',
  });
}

// ---------------------------------------------------------------------------
// Fallout 34 page (registerMainPage, group 'per-game'). Styled after
// Vortex's native Settings tabs (design decision: the old page was a
// wall of orange buttons and help paragraphs): section headings with a
// short muted description, toggle switches, compact dropdowns, dividers,
// restrained buttons. Uses Vortex theme CSS variables with fallbacks so
// it follows the active theme. Presentation only — same settings keys.
// ---------------------------------------------------------------------------
// Prerequisites rows for the Fallout 34 tab (v0.3.15). This section
// is the working missing-masters-style surface requested: —
// missing mod + required-by + exact file + Fix button — because
// Vortex 2.10.1's Health Check page hardcodes only its two native
// requirement checks and never lists custom registerHealthCheck
// entries (verified in HealthCheckPage.tsx / content registry;
// game-witcher3 mirrors to notifications for the same reason).
function prerequisiteRows(entries) {
  return (entries || []).map((e) => ({
    key: e.key,
    name: e.name,
    status: e.statusLabel || (e.missing
      ? (e.wrongVariant ? 'Wrong version' : 'Missing') : 'Present'),
    state: e.state || (e.missing ? 'missing' : 'present'),
    missing: !!e.missing,
    requiredBy: e.requiredBy,
    version: e.version,
    fileHint: e.fileHint || '',
    note: e.note || '',
    detail: e.wrongVariant || e.detail || '',
    url: e.url || '',
    extraUrl: e.extraUrl || '', extraLabel: e.extraLabel || '',
    runtimeLabel: e.runtimeLabel || '',
  }));
}
// Scroll container (v0.3.17, design decision: the Fallout 34 tab needs
// a scroll bar still so i cant see everything on the page").
// height:100% failed live: Vortex 2.10.1's main-page parent has no
// definite height, so 100% resolved to content height, the page
// overflowed the window, and no scrollbar ever appeared. A
// viewport-relative height always constrains the box; overflowY
// 'scroll' (not auto) keeps a visible scrollbar; full-width root
// puts it at the window edge, content capped inside.
const PAGE_SCROLL_STYLE = {
  height: 'calc(100vh - 118px)',
  maxHeight: 'calc(100vh - 118px)',
  overflowY: 'scroll',
  overflowX: 'hidden',
  scrollbarGutter: 'stable',
  boxSizing: 'border-box',
};
const PAGE_SCROLL_CSS = `
  .f34-scroll::-webkit-scrollbar { width: 14px; }
  .f34-scroll::-webkit-scrollbar-track {
    background: var(--theme-border, rgba(128,128,128,.18)); }
  .f34-scroll::-webkit-scrollbar-thumb {
    background: var(--theme-primary, #d97706); border-radius: 7px;
    border: 3px solid transparent; background-clip: padding-box; }
  .f34-page-inner, .f34-progress-inner { max-width: 760px;
    padding: 8px 16px 48px 4px; box-sizing: border-box; }
`;
function makeFallout34PageComponent(api) {
  const h = React.createElement;
  const css = `
    .f34-page { }
    .f34-page h2 { margin: 0 0 4px; font-size: 20px; }
    .f34-page .f34-sub { opacity: .65; margin: 0 0 8px; }
    .f34-section { padding: 12px 0 4px; border-top: 1px solid
      var(--theme-border, rgba(128,128,128,.25)); margin-top: 12px; }
    .f34-section:first-of-type { border-top: none; margin-top: 6px; }
    .f34-section h3 { margin: 0 0 2px; font-size: 15px; font-weight: 600; }
    .f34-section .f34-desc { opacity: .65; margin: 0 0 14px; font-size: 12.5px; }
    .f34-row { display: flex; align-items: center; gap: 12px; margin: 0 0 8px; }
    .f34-row label { flex: 0 0 240px; margin: 0; font-weight: normal; }
    .f34-row .form-control { flex: 1; }
    .f34-help { opacity: .6; font-size: 12px; margin: -4px 0 8px 252px; }
    .f34-toggle { display: flex; align-items: center; gap: 10px; margin: 0 0 8px; cursor: pointer; }
    .f34-toggle input { display: none; }
    .f34-switch { flex: 0 0 36px; width: 36px; height: 20px; border-radius: 10px;
      background: var(--theme-border, rgba(128,128,128,.45)); position: relative;
      transition: background .15s; }
    .f34-switch::after { content: ''; position: absolute; top: 2px; left: 2px;
      width: 16px; height: 16px; border-radius: 50%; background: #fff;
      transition: left .15s; }
    .f34-toggle input:checked + .f34-switch {
      background: var(--theme-primary, #d97706); }
    .f34-toggle input:checked + .f34-switch::after { left: 18px; }
    .f34-checks { display: grid; grid-template-columns: 1fr 1fr; gap: 4px 18px; margin: 6px 0 8px; }
    .f34-page details { margin: 0 0 8px; }
    .f34-page summary { cursor: pointer; opacity: .85; }
    .f34-checks label { font-weight: normal; margin: 0; cursor: pointer; }
    .f34-actions { display: flex; gap: 8px; flex-wrap: wrap; margin: 0 0 4px; }
    .f34-link { background: none; border: none; padding: 4px 2px; cursor: pointer;
      color: var(--theme-link, #e08a2e); font-size: 14px; }
    .f34-link:hover { text-decoration: underline; }
    .f34-prereq { display: flex; align-items: flex-start; gap: 10px;
      padding: 7px 0; border-top: 1px solid
      var(--theme-border, rgba(128,128,128,.18)); }
    .f34-prereq:first-of-type { border-top: none; }
    .f34-prereq .st { flex: 0 0 92px; font-size: 12px; font-weight: 600; }
    .f34-prereq .st.missing { color: var(--theme-warning, #d97706); }
    .f34-prereq .st.present { opacity: .55; }
    .f34-prereq .body { flex: 1; }
    .f34-prereq .meta { opacity: .65; font-size: 12.5px; }
  `;

  function Section(props) {
    return h('div', { className: 'f34-section' },
      h('h3', null, props.title),
      props.desc ? h('p', { className: 'f34-desc' }, props.desc) : null,
      props.children);
  }

  function PathRow(props) {
    const browse = () => {
      if (typeof api.selectDir === 'function') {
        api.selectDir({ title: props.label }).then((dir) => {
          if (dir) props.onChange(dir);
        }).catch(() => {});
      }
    };
    return h('div', null,
      h('div', { className: 'f34-row' },
        h('label', null, props.label),
        h('input', {
          className: 'form-control', type: 'text',
          value: props.value || '',
          placeholder: props.placeholder || '',
          onChange: (evt) => props.onChange(evt.target.value),
        }),
        typeof api.selectDir === 'function'
          ? h('button', { className: 'btn btn-default', onClick: browse }, 'Browse')
          : null),
      props.hint ? h('p', { className: 'f34-help' }, props.hint) : null);
  }

  function ToggleRow(props) {
    return h('label', { className: 'f34-toggle' },
      h('input', {
        type: 'checkbox', checked: !!props.value,
        onChange: (evt) => props.onChange(evt.target.checked),
      }),
      h('span', { className: 'f34-switch' }),
      h('span', null, props.label));
  }

  function SelectRow(props) {
    return h('div', { className: 'f34-row' },
      h('label', null, props.label),
      h('select', {
        className: 'form-control', value: props.value,
        onChange: (evt) => props.onChange(evt.target.value),
      }, props.options.map((o) => h('option',
        { key: o.value, value: o.value }, o.label))));
  }

  class Fallout34Page extends React.Component {
    render() {
      const s = this.props.settings;
      const set = (key) => (value) => this.props.onSetSetting(key, value);
      const selected = s.optionsSelected || [];
      const toggleOption = (id) => (checked) => {
        const next = checked
          ? [...selected, id]
          : selected.filter((x) => x !== id);
        this.props.onSetSetting('optionsSelected', next);
        this.props.onSetSetting('optionsTouched', true);
      };
      const runtime = detectFo4Runtime(s.dedicatedFo4Path);
      return h('div', {
        className: 'f34-page f34-scroll', style: PAGE_SCROLL_STYLE,
      }, h('div', { className: 'f34-page-inner' },
        h('style', null, css + PAGE_SCROLL_CSS),
        h('h2', null, 'Fallout 34'),
        h('p', { className: 'f34-sub' },
          'Fallout 3 + New Vegas inside Fallout 4, managed as its own game. '
          + 'Your main Fallout 4 install is never touched. '
          + `Extension v${EXTENSION_VERSION}.`),
        h(Section, {
          title: 'Game folders',
          desc: 'The dedicated copy is where Fallout 34 lives; '
            + 'Fallout 3 and New Vegas are converted from your installs.',
        },
          h(PathRow, {
            label: 'Dedicated Fallout 4', value: s.dedicatedFo4Path,
            onChange: set('dedicatedFo4Path'),
            hint: 'Folder with Fallout4.exe (1.10.163 / 1.10.984 / 1.11.x).',
          }),
          h('p', { className: 'f34-help' },
            runtime.version
              ? `Detected game version: ${runtime.label}`
                + (runtime.supported
                  ? ' — dependency links select files for this version.'
                  : ' — unsupported runtime; dependency links list all variants.')
              : 'Detected game version: undetected '
                + '(set the dedicated Fallout 4 folder above).'),
          h(PathRow, {
            label: 'Fallout 3', value: s.fo3Path, onChange: set('fo3Path'),
          }),
          h(PathRow, {
            label: 'Fallout New Vegas', value: s.fnvPath,
            onChange: set('fnvPath'),
          }),
          h(PathRow, {
            label: 'Fallout 34 installer', value: s.installerPath,
            onChange: set('installerPath'),
            hint: 'Folder with Fallout34Setup.exe (from the Cobalt Discord).',
          }),
          h(PathRow, {
            label: 'Work folder', value: s.workFolder,
            onChange: set('workFolder'),
            placeholder: 'Leave blank — installer default',
            hint: WORK_FOLDER_HINT,
          })),
        h(Section, {
          title: 'Prerequisites',
          desc: 'Required by Fallout 34 (installer) for detected game '
            + 'version ' + (runtime.label || 'undetected') + '. '
            + 'Vortex\'s Health Check page only lists Nexus-declared '
            + 'mod requirements, so Fallout 34 prerequisites are '
            + 'listed here instead — Fix opens the exact file version '
            + 'for your detected game version.',
        },
          (() => {
            let rows = [];
            let masters = [];
            try { rows = prerequisiteRows(dependencyEntries(api)); }
            catch (err) { rows = []; }
            try { masters = missingMasterEntries(api); }
            catch (err) { masters = []; }
            const missingCount = rows.filter((r) => r.missing).length;
            return h('div', null,
              h('p', { className: 'f34-desc' },
                missingCount
                  ? `${missingCount} prerequisite(s) missing or wrong `
                    + `version, ${rows.length - missingCount} present. `
                    + 'Present means installed and enabled in the '
                    + 'Fallout 34 profile. Conversion waits until '
                    + 'these are present.'
                  : `All ${rows.length} prerequisites present.`),
              rows.map((r) => h('div',
                { className: 'f34-prereq', key: r.key },
                h('span', {
                  className: `st ${r.missing ? 'missing' : 'present'}`,
                }, r.status),
                h('div', { className: 'body' },
                  h('div', null, r.name),
                  h('div', { className: 'meta' },
                    `Required by ${r.requiredBy} · Version: ${r.version}`
                    + (r.fileHint ? ` · File: ${r.fileHint}` : '')
                    + (r.note ? ` · ${r.note}` : '')),
                  r.detail
                    ? h('div', { className: 'meta' }, r.detail) : null),
                r.missing && r.url
                  ? h('span', null,
                    h('button', {
                      className: 'btn btn-default',
                      onClick: () => openExternal(r.url),
                    }, 'Fix'),
                    r.extraUrl
                      ? h('button', {
                        className: 'btn btn-default',
                        title: r.extraLabel,
                        onClick: () => openExternal(r.extraUrl),
                      }, 'Fix: Old-Gen Replacers')
                      : null)
                  : null)),
              masters.length
                ? h('div', null,
                  h('p', { className: 'f34-desc' },
                    'Missing masters (conversion of the dependent mod '
                    + 'is blocked until installed and enabled):'),
                  masters.map((e) => h('div',
                    { className: 'f34-prereq', key: e.key },
                    h('span', { className: 'st missing' }, 'Missing'),
                    h('div', { className: 'body' },
                      h('div', null, e.original),
                      h('div', { className: 'meta' },
                        `Required by ${e.requiredBy}. ${e.detail || ''}`)),
                    h('button', {
                      className: 'btn btn-default',
                      onClick: () => {
                        if (e.fixAction === 'mods' || !e.url) {
                          showMainPage(api, 'Mods');
                        } else openExternal(e.url);
                      },
                    }, 'Fix'))))
                : null,
              missingCount
                ? h('div', { className: 'f34-actions' },
                  h('button', {
                    className: 'btn btn-default',
                    onClick: () => showRequiredModsDialog(api),
                  }, 'Install missing mods'))
                : null);
          })()),
        h(Section, {
          title: 'Conversion',
          desc: 'New or updated Fallout 3 / New Vegas mods convert '
            + 'automatically before deployment, like load-order sorting.',
        },
          h(ToggleRow, {
            label: 'Convert automatically before deploying',
            value: s.autoConvert, onChange: set('autoConvert'),
          }),
          h(SelectRow, {
            label: 'Packaging', value: s.packaging,
            onChange: set('packaging'),
            options: [
              { value: 'archives', label: 'BA2 archives (recommended)' },
              { value: 'loose', label: 'Loose files' },
            ],
          }),
          h(SelectRow, {
            label: 'Distant LOD quality', value: s.lodQuality,
            onChange: set('lodQuality'),
            options: [
              { value: 'low', label: 'Low' },
              { value: 'medium', label: 'Medium (default)' },
              { value: 'high', label: 'High' },
            ],
          }),
          h(ToggleRow, {
            label: 'Max speed conversion',
            value: s.maxSpeed, onChange: set('maxSpeed'),
          }),
          h(ToggleRow, {
            label: 'Move files instead of copying',
            value: s.moveFiles, onChange: set('moveFiles'),
          }),
          h('details', null,
            h('summary', null,
              'Optional components (untouched = installer defaults)'),
            h('div', { className: 'f34-checks' },
            OPTIONAL_COMPONENTS.map((opt) => h('label', { key: opt.id },
              h('input', {
                type: 'checkbox',
                checked: selected.includes(opt.id),
                onChange: (evt) => toggleOption(opt.id)(evt.target.checked),
              }),
              ` ${opt.label}`))))),
        h(Section, {
          title: 'Downloads & deployment',
          desc: 'While Fallout 34 is the active game, downloads for all '
            + 'three games land here. Before downloading a mod, open '
            + 'its Nexus page and download the prerequisites shown '
            + 'there too.',
        },
          h(ToggleRow, {
            label: 'Route Fallout 3 / New Vegas / Fallout 4 downloads to Fallout 34',
            value: s.routeDownloads, onChange: set('routeDownloads'),
          }),
          h(ToggleRow, {
            label: 'Offer import when a download finishes (routing off)',
            value: s.offerImportOnDownload,
            onChange: set('offerImportOnDownload'),
          }),
          h(ToggleRow, {
            label: 'Sort load order with LOOT after deploying',
            value: s.lootSort, onChange: set('lootSort'),
          }),
          h('p', { className: 'f34-help' },
            'First sort is fed the installer load order; LOOT handles '
            + 'it from there. Off preserves manual drag order.'),
          h(ToggleRow, {
            label: 'Separate plugin files at launch (redirect, experimental)',
            value: s.redirectLaunch, onChange: set('redirectLaunch'),
          })),
        h(Section, { title: 'Actions' },
          h('div', { className: 'f34-actions' },
            h('button', {
              className: 'btn btn-default',
              onClick: () => convertNow(api),
            }, 'Convert now'),
            h('button', {
              className: 'btn btn-default',
              onClick: () => sortLoadOrderWithLoot(api, {
                manual: true, reason: 'loot-sort',
              }).catch(() => {}),
            }, 'Sort with LOOT'),
            h('button', {
              className: 'btn btn-default',
              onClick: () => prepareForModding(
                api, { path: s.dedicatedFo4Path }, true),
            }, 'Check setup'),
            h('button', {
              className: 'btn btn-default',
              onClick: () => showRequiredModsDialog(api),
            }, 'Install required mods'),
            h('button', {
              className: 'btn btn-default',
              onClick: () => importBridgeAction(api),
            }, 'Import downloads'),
            h('button', {
              className: 'btn btn-default',
              onClick: () => launchFallout34(api),
            }, 'Launch Fallout 34'),
            h('button', {
              className: 'btn btn-default',
              onClick: () => showResetDialog(api, 'reset').catch(() => {}),
            }, 'Reset conversion'),
            h('button', {
              className: 'btn btn-default',
              onClick: () => showResetDialog(api, 'full').catch(() => {}),
            }, 'Remove Fallout 34 management')),
          h('div', { className: 'f34-actions' },
            h('button', {
              className: 'f34-link',
              onClick: () => openNexusPage('fallout3'),
            }, NEXUS_PAGES.fallout3.label),
            h('button', {
              className: 'f34-link',
              onClick: () => openNexusPage('newvegas'),
            }, NEXUS_PAGES.newvegas.label),
            h('button', {
              className: 'f34-link',
              onClick: () => openNexusPage('fallout4'),
            }, NEXUS_PAGES.fallout4.label)),
          h('p', { className: 'f34-sub' },
            `Fallout 34 Support extension v${EXTENSION_VERSION}`))));
    }
  }

  return connect(
    (state) => {
      const stored = { ...SETTING_DEFAULTS, ...((state.settings || {})[GAME_ID] || {}) };
      const suggested = suggestPathsForState(state);
      if (!stored.fo3Path) stored.fo3Path = suggested.fo3Path;
      if (!stored.fnvPath) stored.fnvPath = suggested.fnvPath;
      if (!stored.installerPath) stored.installerPath = suggested.installerPath;
      return {
        settings: stored,
        // rerender Prerequisites when mods land/change
        f34Mods: (((state.persistent || {}).mods || {})[GAME_ID]) || {},
      };
    },
    (dispatch) => ({
      onSetSetting: (key, value) => dispatch({
        type: ACT_SET_SETTING, payload: { key, value },
      }),
    }),
)(Fallout34Page);
}


// ---------------------------------------------------------------------------
// Conversion progress tab (v0.3.6, design decision: dedicated progress tab). A dedicated
// per-game main page next to Fallout 34 — it is
// tab, and a section inside the settings page could not receive focus
// as its own destination or stay put on error. It is visible only
// while Fallout 34 is active, so it never pollutes other games' menus.
// Shows: progress bar, current phase (Cobalt's wording from installer
// output), elapsed time, conversion queue, warnings, bounded log tail.
// Idle: last result, or "no conversion running".
// ---------------------------------------------------------------------------

// Idle Conversion-tab status (v0.3.27, request): when nothing is
// running the tab is a status board, not one sentence. Pure data
// builder (harness-tested) + live wrapper reusing cached describe /
// dependency / missing-master scans; rendered sections/tables,
// native-looking, scrollable via PAGE_SCROLL_STYLE.
function buildConversionStatusData(input) {
  const o = input || {};
  const described = o.described || [];
  const records = o.records || {};
  const pendingIds = new Set((o.pending || []).map((d) => d.id));
  const missingByMod = new Map();
  (o.missingEntries || []).forEach((e) => {
    const key = e.dependentId || e.requiredBy || '';
    if (!missingByMod.has(key)) missingByMod.set(key, []);
    missingByMod.get(key).push(e.original || e.master || '');
  });
  const label = (d) => d.label || modLabel(d);
  const converted = []; const awaiting = []; const blocked = [];
  const sourceMods = []; let fo4Count = 0;
  described.forEach((d) => {
    if (d.id === BASE_MOD_ID) return;
    if (d.requiredSource) {
      sourceMods.push({ label: label(d), origin: d.origin,
        enabled: !!d.enabled,
        plugins: (d.pluginNames || []).join(', ') });
      return;
    }
    if (d.origin !== 'fo3' && d.origin !== 'fnv') { fo4Count += 1; return; }
    const rec = records[d.id];
    const missing = missingByMod.get(d.id) || missingByMod.get(label(d)) || [];
    const row = { label: label(d), origin: d.origin,
      enabled: !!d.enabled,
      plugins: rec && rec.outputPlugins && rec.outputPlugins.length
        ? rec.outputPlugins.join(', ')
        : (d.pluginNames || []).join(', '),
      convertedAt: rec ? (rec.convertedAt || '') : '',
      installerVersion: rec ? (rec.installerVersion || '') : '',
      stale: !!(rec && (rec.stale
        || (o.installerVersion && rec.installerVersion
          && rec.installerVersion !== o.installerVersion))),
      missingMasters: missing.filter(Boolean) };
    if (!d.enabled) { awaiting.push({ ...row, state: 'disabled' }); }
    else if (pendingIds.has(d.id) && row.missingMasters.length) {
      blocked.push({ ...row, state: 'blocked' });
    } else if (pendingIds.has(d.id)) {
      awaiting.push({ ...row, state: rec ? 'stale' : 'awaiting' });
    } else if (rec) converted.push({ ...row, state: 'converted' });
    else awaiting.push({ ...row, state: 'awaiting' });
  });
  const base = o.baseRecord || records.base || null;
  const prereq = o.prerequisiteRows || [];
  const prereqPresent = prereq.filter((r) => !r.missing).length;
  let nextAction = 'Ready to play. Deploy/Play converts and sorts '
    + 'automatically when anything changes.';
  if (o.basePending) {
    nextAction = prereqPresent < prereq.length
      ? 'Install/enable the missing prerequisites on the Fallout 34 '
        + 'tab, deploy, then Convert now.'
      : 'Base games not converted yet — Convert now (or deploy/Play).';
  } else if (blocked.length) {
    nextAction = 'Install/enable the missing masters listed below '
      + '(dependent mod Nexus page prerequisites), then deploy.';
  } else if (awaiting.some((r) => r.state === 'awaiting'
    || r.state === 'stale')) {
    nextAction = o.autoConvert === false
      ? 'Automatic conversion is OFF: Convert now to convert awaiting '
        + 'mods. Play will not convert them first.'
      : 'Mods awaiting conversion convert on next deploy, or '
        + 'Convert now. Play converts and deploys first and will '
        + 'not launch until conversion completes.';
  } else if (prereqPresent < prereq.length) {
    nextAction = 'Some prerequisites are not present — see Fallout 34 tab.';
  }
  return {
    base: {
      converted: !o.basePending && !!(base && base.exitCode === 0),
      pending: !!o.basePending,
      installerVersion: base ? (base.installerVersion || '') : '',
      finishedAt: base ? (base.finishedAt || base.timestamp || '') : '',
      durationMs: base ? (base.durationMs || null) : null,
      plugins: o.basePlugins || [],
    },
    converted, awaiting, blocked, sourceMods, fo4Count,
    prerequisites: { present: prereqPresent, total: prereq.length,
      missing: prereq.filter((r) => r.missing).map((r) => r.name) },
    lastLootSort: o.lastLootSort || null,
    nextAction,
  };
}
let conversionStatusCache = { at: 0, key: '', value: null };
function buildConversionStatus(api) {
  try {
    const key = healthStateFingerprint(api, 'describe');
    const now = Date.now();
    if (conversionStatusCache.value
      && conversionStatusCache.key === key
      && now - conversionStatusCache.at < 5000) {
      return conversionStatusCache.value;
    }
    const profileId = currentFallout34ProfileId(api)
      || (activeFallout34Profile(api) || {}).id || '';
    const live = liveMissingMasterState(api, profileId);
    const settings = live.settings;
    const baseDir = baseModDir(api);
    const value = buildConversionStatusData({
      described: live.described,
      records: live.records,
      pending: live.pending,
      missingEntries: live.entries,
      baseRecord: live.records.base || null,
      basePending: baseConversionPending(api, settings),
      basePlugins: baseDir
        ? pluginHeadersInDir(baseDir).map((pl) => pl.name) : [],
      prerequisiteRows: prerequisiteRows(dependencyEntries(api)),
      lastLootSort: getPersistent(api).lastLootSort || null,
      installerVersion: installerVersion(settings),
      autoConvert: settings.autoConvert,
    });
    conversionStatusCache = { at: now, key, value };
    return value;
  } catch (err) {
    log('warn', 'fallout34: conversion status failed', err);
    return null;
  }
}
function makeConversionProgressComponent(api) {
  const h = React.createElement;
  const css = `
    .f34-progress { }
    .f34-progress h2 { margin: 0 0 4px; font-size: 20px; }
    .f34-progress .f34-sub { opacity: .65; margin: 0 0 14px; }
    .f34-bar { height: 14px; border-radius: 7px; overflow: hidden;
      background: var(--theme-border, rgba(128,128,128,.3)); }
    .f34-bar-fill { height: 100%;
      background: var(--theme-primary, #d97706);
      transition: width .3s; }
    .f34-bar-fill.indeterminate { width: 35% !important;
      animation: f34-slide 1.6s ease-in-out infinite alternate; }
    @keyframes f34-slide { from { margin-left: 0; }
      to { margin-left: 65%; } }
    .f34-phase { margin: 10px 0 2px; font-size: 14px; }
    .f34-meta { opacity: .65; font-size: 12.5px; margin: 0 0 14px; }
    .f34-queue { margin: 0 0 14px; padding: 0; list-style: none; }
    .f34-queue li { padding: 3px 0; font-size: 13px; }
    .f34-queue .st { opacity: .6; margin-left: 8px; font-size: 12px; }
    .f34-warnings { color: var(--theme-warning, #d97706);
      font-size: 12.5px; margin: 0 0 14px; white-space: pre-wrap; }
    .f34-error { white-space: pre-wrap; font-size: 13px;
      border: 1px solid var(--theme-danger, #c0392b);
      border-radius: 6px; padding: 10px 12px; margin: 0 0 14px; }
    .f34-log { font-family: Consolas, monospace; font-size: 11.5px;
      white-space: pre-wrap; word-break: break-all;
      height: 340px; overflow-y: auto;
      border: 1px solid var(--theme-border, rgba(128,128,128,.3));
      border-radius: 6px; padding: 8px 10px; margin: 0 0 14px; }
    .f34-actions { display: flex; gap: 8px; flex-wrap: wrap; }
    .f34-section { margin: 18px 0 6px; font-size: 15px; }
    .f34-table { width: 100%; border-collapse: collapse;
      font-size: 12.5px; margin: 0 0 10px; }
    .f34-table th, .f34-table td { text-align: left;
      padding: 4px 8px 4px 0; vertical-align: top;
      border-bottom: 1px solid var(--theme-border, rgba(128,128,128,.25)); }
    .f34-table th { opacity: .65; font-weight: 600; }
    .f34-next { border: 1px solid var(--theme-border, rgba(128,128,128,.3));
      border-radius: 6px; padding: 10px 12px; margin: 14px 0;
      font-size: 13px; }
  `;
  class ConversionProgressPage extends React.Component {
    constructor(props) {
      super(props);
      this.state = { now: Date.now() };
      // v0.3.24 live log: follow the tail like a CLI until the user
      // scrolls up to read; scrolling back to the bottom resumes.
      this.followLog = true;
      this.logEl = null;
    }
    componentDidMount() {
      this.timer = setInterval(
        () => this.setState({ now: Date.now() }), 1000);
      this.scrollLogToBottom();
    }
    componentDidUpdate() {
      this.scrollLogToBottom();
    }
    componentWillUnmount() {
      if (this.timer) clearInterval(this.timer);
    }
    scrollLogToBottom() {
      if (this.logEl && this.followLog) {
        this.logEl.scrollTop = this.logEl.scrollHeight;
      }
    }
    onLogScroll() {
      if (!this.logEl) return;
      const el = this.logEl;
      this.followLog =
        el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    }
    render() {
      const progress = this.props.progress || idleProgress();
      const running = progress.status === 'running';
      const percent = progress.percent === null
        || progress.percent === undefined
        ? null : Math.max(0, Math.min(100, progress.percent));
      const elapsed = progress.startedAt
        ? formatElapsed((running ? this.state.now
          : (progress.finishedAt || this.state.now))
          - progress.startedAt)
        : null;

      const statusSections = () => {
        if (running) return [];
        const st = buildConversionStatus(api);
        if (!st) return [];
        const out = [];
        const fmtDate = (v) => v
          ? new Date(v).toLocaleString() : '—';
        const table = (key, title, heads, rows) => {
          out.push(h('h3', { key: `${key}-h`, className: 'f34-section' },
            title));
          if (!rows.length) {
            out.push(h('p', { key: `${key}-none`, className: 'f34-meta' },
              'None.'));
            return;
          }
          out.push(h('table', { key, className: 'f34-table' },
            h('thead', null, h('tr', null,
              heads.map((hd) => h('th', { key: hd }, hd)))),
            h('tbody', null, rows.map((cells, i) => h('tr',
              { key: `${key}-${i}` },
              cells.map((c, j) => h('td', { key: j }, String(c))))))));
        };
        out.push(h('div', { key: 'next', className: 'f34-next' },
          `Next: ${st.nextAction} (Extension v${EXTENSION_VERSION})`));
        table('base', 'Base games', ['State', 'Installer', 'Finished',
          'Duration', 'Plugins'], [[
          st.base.converted ? 'Converted'
            : st.base.pending ? 'Not converted / stale' : 'Unknown',
          st.base.installerVersion || '—',
          fmtDate(st.base.finishedAt),
          st.base.durationMs ? formatElapsed(st.base.durationMs) : '—',
          st.base.plugins.join(', ') || '—',
        ]]);
        const modRow = (r) => [r.label, originLabel(r.origin),
          r.state + (r.stale && r.state === 'converted' ? ' (stale)' : ''),
          r.plugins || '—', fmtDate(r.convertedAt),
          r.missingMasters.length
            ? r.missingMasters.join(', ') : '—'];
        table('converted', `Converted mods (${st.converted.length})`,
          ['Mod', 'Origin', 'State', 'Converted plugins', 'Converted',
            'Missing masters'], st.converted.map(modRow));
        table('awaiting', 'Awaiting conversion',
          ['Mod', 'Origin', 'State', 'Plugins', 'Converted',
            'Missing masters'], st.awaiting.map(modRow));
        table('blocked', 'Blocked — missing masters',
          ['Mod', 'Origin', 'State', 'Plugins', 'Converted',
            'Missing masters'], st.blocked.map(modRow));
        table('source', 'Required source mods (deploy to source Data)',
          ['Mod', 'Origin', 'Enabled', 'Plugins'],
          st.sourceMods.map((r) => [r.label, originLabel(r.origin),
            r.enabled ? 'Yes' : 'No', r.plugins || '—']));
        table('prereq', 'Prerequisites', ['Present', 'Missing'], [[
          `${st.prerequisites.present}/${st.prerequisites.total}`,
          st.prerequisites.missing.join(', ') || 'None',
        ]]);
        table('loot', 'LOOT', ['Last sort', 'Result', 'Plugins'], [[
          st.lastLootSort ? fmtDate(st.lastLootSort.at) : 'Never (this build)',
          st.lastLootSort
            ? `${st.lastLootSort.ok ? 'Sorted' : 'Failed'} `
              + `(${st.lastLootSort.inputSource || ''} input, `
              + `${st.lastLootSort.reason || ''})` : '—',
          st.lastLootSort ? String(st.lastLootSort.validCount || 0) : '—',
        ]]);
        out.push(h('p', { key: 'fo4count', className: 'f34-meta' },
          `Fallout 4-native mods in profile: ${st.fo4Count} `
          + '(no conversion needed).'));
        return out;
      };
      const children = [
        h('style', { key: 'css' }, css),
        h('h2', { key: 'title' }, 'Conversion'),
      ];
      if (progress.status === 'idle') {
        const last = this.props.lastBaseRecord;
        children.push(h('p', { key: 'idle', className: 'f34-sub' },
          last && last.exitCode === 0
            ? 'No conversion running. Last base conversion finished '
              + `successfully${last.finishedAt
                ? ` (${new Date(last.finishedAt).toLocaleString()})`
                : ''}.`
            : 'No conversion running.'));
        children.push(h('div', { key: 'actions', className: 'f34-actions' },
          h('button', {
            className: 'btn btn-default',
            onClick: () => convertNow(api),
          }, 'Convert now')));
        children.push(...statusSections());
        return h('div', { className: 'f34-progress f34-scroll',
          style: PAGE_SCROLL_STYLE },
          h('div', { className: 'f34-progress-inner' },
            h('style', { key: 'scroll-css' }, PAGE_SCROLL_CSS), children));
      }
      children.push(h('p', { key: 'sub', className: 'f34-sub' },
        running
          ? 'Converting — a full base conversion can take ~2 hours. '
            + 'Do not close Vortex or sleep the PC.'
          : (progress.summary || '')));
      children.push(h('div', { key: 'bar', className: 'f34-bar' },
        h('div', {
          className: 'f34-bar-fill'
            + (percent === null && running ? ' indeterminate' : ''),
          style: { width: `${percent === null ? 0 : percent}%` },
        })));
      if (progress.stageSummary) {
        children.push(h('p', { key: 'stages', className: 'f34-meta' },
          progress.stageSummary));
      }
      children.push(h('p', { key: 'phase', className: 'f34-phase' },
        (progress.phase || 'Converting…')
        + (percent !== null
          ? ` — ${percent.toFixed(1).replace(/\.0$/, '')}%` : '')));
      if (elapsed) {
        children.push(h('p', { key: 'meta', className: 'f34-meta' },
          `${running ? 'Elapsed' : 'Took'}: ${elapsed}`));
      }
      if (progress.queue && progress.queue.length) {
        children.push(h('ul', { key: 'queue', className: 'f34-queue' },
          progress.queue.map((q) => h('li', { key: q.id },
            q.label,
            h('span', { className: 'st' }, q.status)))));
      }
      if (progress.warnings && progress.warnings.length) {
        children.push(h('div', { key: 'warn', className: 'f34-warnings' },
          progress.warnings.join('\n')));
      }
      if ((progress.status === 'error' || progress.status === 'waiting')
        && progress.error) {
        children.push(h('div', { key: 'error', className: 'f34-error' },
          progress.error));
      }
      if (running || (progress.logLines && progress.logLines.length)) {
        children.push(h('div', {
          key: 'log', className: 'f34-log',
          ref: (el) => { this.logEl = el; this.scrollLogToBottom(); },
          onScroll: () => this.onLogScroll(),
        }, (progress.logLines && progress.logLines.length)
          ? progress.logLines.slice(-200).join('\n')
          : 'Waiting for installer output…'));
      }
      const actions = [];
      if (!running) {
        actions.push(h('button', {
          key: 'retry', className: 'btn btn-primary',
          onClick: () => convertNow(api),
        }, progress.status === 'done' ? 'Convert now' : 'Retry conversion'));
      }
      if (progress.logPath
        || (progress.logCandidates && progress.logCandidates.length)) {
        actions.push(h('button', {
          key: 'log', className: 'btn btn-default',
          onClick: () => openLogFile(api, progress),
        }, 'Open log'));
        actions.push(h('button', {
          key: 'log-location', className: 'btn btn-default',
          onClick: () => openLogLocation(api, progress),
        }, 'Open log location'));
      }
      actions.push(h('button', {
        key: 'back', className: 'btn btn-default',
        onClick: () => showMainPage(
          api, progress.priorPage || F34_PAGE_ID),
      }, 'Back'));
      children.push(h('div',
        { key: 'actions', className: 'f34-actions' }, actions));
      children.push(...statusSections());
      return h('div', { className: 'f34-progress f34-scroll',
        style: PAGE_SCROLL_STYLE },
        h('div', { className: 'f34-progress-inner' },
          h('style', { key: 'scroll-css' }, PAGE_SCROLL_CSS), children));
    }
  }
  return connect(
    (state) => ({
      progress: { ...idleProgress(),
        ...((((state.session || {})[GAME_ID]) || {}).progress || {}) },
      lastBaseRecord: (((((state.persistent || {})[GAME_ID]) || {})
        .conversionRecords || {}).base) || null,
    }),
    () => ({}),
)(ConversionProgressPage);
}

// ---------------------------------------------------------------------------
// Discovery: only ever return the user-located dedicated copy.
// ---------------------------------------------------------------------------
function makeFindGame(api) {
  return () => {
    const settings = getSettings(api);
    if (settings.dedicatedFo4Path) {
      return Promise.resolve(settings.dedicatedFo4Path);
    }
    return Promise.reject(new util.GameNotFound(GAME_ID));
  };
}

// Selector (Spine) icon cache invalidation (v0.3.3). Vortex's Spine
// caches game images on disk for 3 days keyed by game id
// (views/components/Spine/utils.ts: {userData}/icon_cache/
// game_image_cache.json + {gameId}.jpg, IMAGE_TTL_MS 3 days, fresh
// cache served before any source, downloads written with flag 'wx'
// so an existing file is never overwritten). Fallout 34 was first
// managed while it still carried nexusPageId 'fallout4', so the
// Fallout 4 Vault Boy thumbnail is cached under 'fallout34' and beats
// our local logo until it expires — and the 'wx' write means even a
// refresh can't replace the file. Prune exactly our game's entry.
function pruneSpineIconCache(userDataDir) {
  if (!userDataDir) return false;
  const cacheDir = path.join(userDataDir, 'icon_cache');
  let pruned = false;
  try {
    const jsonPath = path.join(cacheDir, 'game_image_cache.json');
    if (nodeFs.existsSync(jsonPath)) {
      const data = JSON.parse(nodeFs.readFileSync(jsonPath, 'utf8'));
      if (data && typeof data === 'object' && data[GAME_ID]) {
        delete data[GAME_ID];
        nodeFs.writeFileSync(jsonPath, JSON.stringify(data));
        pruned = true;
      }
    }
  } catch (err) {
    log('warn', 'fallout34: icon cache json prune failed', err);
  }
  try {
    if (nodeFs.existsSync(cacheDir)) {
      nodeFs.readdirSync(cacheDir)
        .filter((f) => f.toLowerCase().startsWith(`${GAME_ID}.`))
        .forEach((f) => {
          nodeFs.unlinkSync(path.join(cacheDir, f));
          pruned = true;
        });
    }
  } catch (err) {
    log('warn', 'fallout34: icon cache file prune failed', err);
  }
  if (pruned) log('info', 'fallout34: pruned stale Spine icon cache');
  return pruned;
}
function vortexUserDataDir() {
  try {
    if (util && typeof util.getVortexPath === 'function') {
      return util.getVortexPath('userData');
    }
  } catch (err) { /* fall through */ }
  return process.env.APPDATA
    ? path.join(process.env.APPDATA, 'Vortex') : '';
}

function main(context) {
  const api = context.api;
  // Native profile sync (v0.3.12): register the shared Fallout 4
  // plugin files for Fallout 34 synchronously during init, exactly
  // once each. This must be a non-optional call: during init Vortex's
  // extension-context proxy fabricates recorders, so typeof/optional
  // checks cannot prove availability, and silently running without
  // profile-file protection would be worse than failing visibly if a
  // future Vortex removed the API. Function form defers store/path
  // resolution until Vortex actually syncs profile files.
  context.registerProfileFile('fallout34', () => Promise.resolve([pluginsTxtPath(api)]));
  context.registerProfileFile('fallout34', () => Promise.resolve([loadOrderTxtPath(api)]));
  // Before the Spine first renders: drop our cached selector
  // image (see pruneSpineIconCache). Runs every init, so an
  // updated logo asset (v0.3.28 cap-centred recompose) is picked
  // up on the restart after installing overtop — no 3-day TTL wait.
  pruneSpineIconCache(vortexUserDataDir());

  context.registerReducer(['settings', GAME_ID], settingsReducer);
  context.registerReducer(['persistent', GAME_ID], persistentReducer);
  context.registerReducer(['session', GAME_ID], sessionReducer);

  // Settings live on a per-game main page (left menu, next to Mods),
  // visible only while Fallout 34 is active. Fallback for a Vortex
  // without registerMainPage: settings section scoped by the visible
  // callback RegisterSettings supports. Either way the form and its
  // persisted state are the same single copy.
  const fallout34Active = () => {
    try {
      return selectors.activeGameId(api.getState()) === GAME_ID;
    } catch (err) {
      return false;
    }
  };
  if (typeof context.registerMainPage === 'function') {
    context.registerMainPage('settings', 'Fallout 34',
      makeFallout34PageComponent(api), {
        id: F34_PAGE_ID,
        group: 'per-game',
        visible: fallout34Active,
        priority: 90,
      });
    // Conversion progress tab (v0.3.6): dedicated per-game page so
    // focus can switch to it when conversion begins and stay on error.
    context.registerMainPage('refresh', 'Conversion',
      makeConversionProgressComponent(api), {
        id: F34_PROGRESS_PAGE_ID,
        group: 'per-game',
        visible: fallout34Active,
        priority: 91,
      });
  } else if (typeof context.registerSettings === 'function') {
    context.registerSettings('Fallout 34',
      makeFallout34PageComponent(api), undefined, fallout34Active);
  }

  // Play flow (v0.3.6): intercept F4SE launch of the dedicated copy
  // before Vortex's check-deployment hook (priority 100). Pending
  // conversions -> Conversion tab -> convert -> deploy -> launch.
  if (typeof context.registerStartHook === 'function') {
    try {
      context.registerStartHook(90, 'fallout34-conversion',
        makeStartHook(api));
    } catch (err) {
      log('warn', 'fallout34: registerStartHook failed', err);
    }
  }

  // Health Check presentation when the API exists (current Vortex);
  // otherwise presentSetupIssues falls back to per-category
  // notifications with action buttons.
  if (typeof context.registerHealthCheck === 'function') {
    try {
      healthCheckRegistrar = (hc) => context.registerHealthCheck(hc);
      const checks = makeHealthChecks(api);
      checks.forEach((hc) => context.registerHealthCheck(hc));
      healthChecksRegistered = true;
      // v0.3.15 diagnostic: Vortex 2.10.1's Health Check PAGE only
      // lists its two native checks (check-nexus-mod-requirements /
      // check-file-level-requirements; HealthCheckPage.tsx +
      // views/content/registry.ts hardcode them). Custom checks run
      // and land in session.healthCheck.results but never render on
      // that page — testing: health check passed
      // with every prerequisite missing. So these registrations are
      // for results/log evidence only; the user-facing surface is
      // the Fallout 34 tab Prerequisites section + notification ->
      // required-mods dialog. Log count so the next log proves it.
      log('info', 'fallout34: registered health checks '
        + '(results only; Vortex page does not list custom checks)',
        { count: checks.length });
    } catch (err) {
      log('warn', 'fallout34: registerHealthCheck failed; '
        + 'using notification fallback', err);
      healthChecksRegistered = false;
    }
  }

  // Load Order tab (v0.3.8): FBLO framework, same slot/hotkey as
  // the native Plugins tab this game cannot join. Guarded for older
  // Vortex without registerLoadOrder.
  if (typeof context.registerLoadOrder === 'function') {
    try {
      context.registerLoadOrder(makeLoadOrderGameInfo(api));
    } catch (err) {
      log('warn', 'fallout34: registerLoadOrder failed', err);
    }
  }
  // Origin column in the mixed Mods list (design decision, wants FO3/FNV/FO4
  // together, readable). Guarded; calc blanks outside Fallout 34.
  if (typeof context.registerTableAttribute === 'function') {
    try {
      context.registerTableAttribute('mods', makeOriginTableAttribute(api));
    } catch (err) {
      log('warn', 'fallout34: registerTableAttribute failed', err);
    }
  }

  context.registerGame({
    id: GAME_ID,
    name: 'Fallout 34',
    mergeMods: true,
    queryPath: makeFindGame(api),
    queryModPath: () => 'Data',
    // Spine selector + Games tile both resolve the single local
    // 'logo' (docs/game-art-assets.md); 'icon' is OS-shortcut only,
    // there is no separate selector asset field in Vortex 2.10.1.
    // v0.3.28 (design decision: square cap-only selector like icon.png):
    // gameart.jpg recomposed so its centre square (the Spine
    // centre-crop, per testing) is the bottle cap alone,
    // centred, on plain gradient — subtitle/skyline moved to the
    // bottom band outside the crop, so the portrait Games tile
    // keeps its art. icon.png (256x256 cap) stays the OS icon.
    logo: 'gameart.jpg',
    icon: 'icon.png',
    executable: () => 'f4se_loader.exe',
    // FOMOD game-version checks (v0.3.20): Vortex 2.10.1
    // SharedDelegates gets the version via getInstalledVersion ->
    // resolveGameVersion, which prefers IGame.getGameVersion(
    // gamePath, exePath) and otherwise reads the executable's
    // version — ours is f4se_loader.exe, whose version reads 0.0.0,
    // so ILO's FOMOD refused install ("requires v1.4.0.525... You
    // have 0.0.0", live testing. Report the dedicated
    // Fallout4.exe version instead (cached detectFo4Runtime).
    // Minimum-version checks then pass on both sides: FO4 FOMODs
    // see the real runtime they target; FO3/FNV FOMOD minimums
    // (<=1.7.x / 1.4.0.525) are below every supported FO4 runtime
    // (1.10.163+). exePath is ignored on purpose.
    getGameVersion: (gamePath) => Promise.resolve(
      detectFo4Runtime(gamePath
        || getSettings(api).dedicatedFo4Path).version || '0.0.0'),
    requiredFiles: ['Fallout4.exe', 'Data\\Fallout4.esm'],
    supportedTools: [
      {
        id: 'f4se',
        name: 'Fallout 4 Script Extender (F4SE)',
        logo: 'f4se.png',
        executable: () => 'f4se_loader.exe',
        requiredFiles: ['f4se_loader.exe'],
        relative: true,
        exclusive: true,
        defaultPrimary: true,
        environment: { SteamAppId: STEAMAPP_ID },
      },
      {
        id: 'fallout34-installer',
        name: 'Fallout 34 Installer',
        logo: 'installer.png',
        executable: () => 'Fallout34Setup.exe',
        requiredFiles: ['Fallout34Setup.exe'],
        relative: false,
        queryPath: () => {
          const settings = getSettings(api);
          return settings.installerPath
            ? Promise.resolve(path.join(settings.installerPath, 'Fallout34Setup.exe'))
            : Promise.reject(new Error('Installer folder not set (Fallout 34 page)'));
        },
      },
    ],
    setup: (discovery) => prepareForModding(api, discovery),
    // No game-level environment SteamAppId: Vortex 2's game selector
    // resolves its icon via Steam/Nexus identity, which gave Fallout 34
    // the Fallout 4 Vault Boy icon (testing). SteamAppId now
    // lives on the F4SE tool only, where launch needs it.
    details: {
      // No steamAppId / nexusPageId on purpose: either makes Vortex
      // resolve Fallout 4 Nexus/Steam art over our gameart.jpg.
      hashFiles: ['Fallout4.exe'],
    },
  });

  // Mod list model (the design ruling): FO4 mods and converted FO3/NV mods
  // use the default mod type (hardlink to dedicated Data). An
  // unconverted FO3/NV mod gets f34-pending, deploying to a holding
  // folder so original files NEVER reach FO4; the pipeline converts it
  // (staging content replaced with converted output, entry/metadata
  // untouched) and resets the type to default before deployment.
  const modTypePaths = () => {
    let staging = '';
    try {
      staging = selectors.installPathForGame(api.getState(), GAME_ID) || '';
    } catch (err) { staging = ''; }
    return resolveModTypePaths(getSettings(api), staging, os.tmpdir());
  };
  const ensureDir = (dir) => {
    if (process.platform === 'win32' && dir) {
      try { nodeFs.mkdirSync(dir, { recursive: true }); } catch (err) {
        log('warn', 'fallout34: could not create holding folder', { dir, err });
      }
    }
    return dir;
  };
  context.registerModType(
    'f34-base', 30,
    (gameId) => gameId === GAME_ID,
    () => {
      const fo4 = getSettings(api).dedicatedFo4Path;
      return ensureDir(fo4
        ? path.join(fo4, 'Data')
        : path.join(modTypePaths().holdingRoot, 'base-no-deploy'));
    },
    () => Promise.resolve(false),
    { name: 'Fallout 34 (managed by extension)', deploymentEssential: true },
);
  // F4SE root deployment (v0.3.21): loader/DLLs in dedicated-copy
  // root, Data\\Scripts under it. Staging preserves that layout
  // (normalizeArchiveFiles F4SE case); type assigned on install.
  context.registerModType(
    'f34-fo4-root', 26,
    (gameId) => gameId === GAME_ID,
    () => {
      const fo4 = getSettings(api).dedicatedFo4Path;
      return ensureDir(fo4
        || path.join(modTypePaths().holdingRoot, 'fo4-root-no-deploy'));
    },
    () => Promise.resolve(false),
    { name: 'Fallout 4 root mod (deploys to dedicated copy root)' },
);
  // Required source mods (v0.3.20): installed inside Fallout 34,
  // deployed by Vortex into the source game's Data where the
  // converter consumes them. Unset source path -> holding folder
  // (presence stays Missing, guidance names the folder setting);
  // configuring the path + redeploy moves them to real Data.
  context.registerModType(
    'f34-fo3-source', 26,
    (gameId) => gameId === GAME_ID,
    () => ensureDir(modTypePaths().fo3Source),
    () => Promise.resolve(false),
    { name: 'Fallout 3 required source mod (deploys to Fallout 3 Data)' },
);
  context.registerModType(
    'f34-fnv-source', 26,
    (gameId) => gameId === GAME_ID,
    () => ensureDir(modTypePaths().fnvSource),
    () => Promise.resolve(false),
    { name: 'Fallout New Vegas required source mod '
      + '(deploys to New Vegas Data)' },
);
  context.registerModType(
    'f34-pending', 25,
    (gameId) => gameId === GAME_ID,
    () => ensureDir(path.join(modTypePaths().holdingRoot, 'pending-no-deploy')),
    () => Promise.resolve(false),
    { name: 'Fallout 3 / New Vegas mod awaiting conversion' },
);

  // Archive installer: normalises FO3/NV/FO4 archive layout (strip Data/
  // wrapper). FOMOD archives are left to Vortex's FOMOD installer by
  // declining archives containing ModuleConfig.xml.
  context.registerInstaller(
    'fallout34-archive', 25,
    (files, gameId) => Promise.resolve({
      supported: isSupportedArchive(files, gameId)
        && !files.some((f) => /ModuleConfig\.xml$/i.test(f)),
      requiredFiles: [],
    }),
    (files) => Promise.resolve({
      instructions: normalizeArchiveFiles(files).map((i) => ({
        type: 'copy',
        source: i.source,
        destination: i.destination,
      })),
    }),
);

  // Nexus buttons: simply "Fallout 3" / "Fallout New Vegas" /
  // "Fallout 4" (design decision). Toolbar pair + page links + Get-more-mods
  // dropdown entries. The default Vortex entry is registered by
  // nexus_integration as id 'nexus', name 'Nexus Mods' — no API to
  // rename or suppress it. While Fallout 34 is active we relabel and
  // repoint that entry to Fallout 4 (guarded, restored on switch away)
  // so the dropdown reads exactly Fallout 3 / Fallout New Vegas /
  // Fallout 4 in that order.
  const f34Only = () => selectors.activeGameId(api.getState()) === GAME_ID;
  context.registerAction('mod-icons', 90, 'nexus', {},
    NEXUS_PAGES.fallout3.label,
    () => { openNexusPage('fallout3'); }, f34Only);
  context.registerAction('mod-icons', 91, 'nexus', {},
    NEXUS_PAGES.newvegas.label,
    () => { openNexusPage('newvegas'); }, f34Only);
  context.registerAction('mod-icons', 92, 'nexus', {},
    NEXUS_PAGES.fallout4.label,
    () => { openNexusPage('fallout4'); }, f34Only);
  if (typeof context.registerModSource === 'function') {
    try {
      context.registerModSource('fallout34-fo3', NEXUS_PAGES.fallout3.label,
        () => { openNexusPage('fallout3'); },
        { icon: 'nexus', condition: f34Only });
      context.registerModSource('fallout34-fnv', NEXUS_PAGES.newvegas.label,
        () => { openNexusPage('newvegas'); },
        { icon: 'nexus', condition: f34Only });
      context.registerModSource('fallout34-fo4', NEXUS_PAGES.fallout4.label,
        () => { openNexusPage('fallout4'); },
        { icon: 'nexus', condition: f34Only });
    } catch (err) {
      log('warn', 'fallout34: registerModSource failed', err);
    }
  }
  let nexusSourceBackup = null;
  const applyModSourceLabels = (active) => {
    try {
      const getSources = api.getModSources
        || (util && util.getModSources);
      if (typeof getSources !== 'function') return;
      const sources = getSources();
      const nexus = sources.find((src) => src.id === 'nexus');
      if (!nexus) return;
      if (active && !nexusSourceBackup) {
        nexusSourceBackup = { name: nexus.name, onBrowse: nexus.onBrowse };
        nexus.name = NEXUS_PAGES.fallout4.label;
        nexus.onBrowse = () => { openNexusPage('fallout4'); };
        // Order: Fallout 3, Fallout New Vegas, Fallout 4 first.
        const ours = ['fallout34-fo3', 'fallout34-fnv', 'nexus']
          .map((id) => sources.find((src) => src.id === id))
          .filter(Boolean);
        const rest = sources.filter((src) => !ours.includes(src)
          && src.id !== 'fallout34-fo4');
        sources.splice(0, sources.length, ...ours, ...rest);
      } else if (!active && nexusSourceBackup) {
        nexus.name = nexusSourceBackup.name;
        nexus.onBrowse = nexusSourceBackup.onBrowse;
        nexusSourceBackup = null;
      }
    } catch (err) {
      log('warn', 'fallout34: mod source relabel failed', err);
    }
  };
  context.registerAction('mod-icons', 100, 'import', {},
    'Import into Fallout 34',
    () => { importBridgeAction(api); }, f34Only);
  context.registerAction('mod-icons', 101, 'refresh', {},
    'Convert now',
    () => { convertNow(api); }, f34Only);
  context.registerAction('mod-icons', 102, 'check', {},
    'Check Fallout 34 setup',
    () => {
      const settings = getSettings(api);
      prepareForModding(api, { path: settings.dedicatedFo4Path }, true);
    }, f34Only);
  context.registerAction('mod-icons', 103, 'settings', {},
    'Fallout 34 Settings',
    () => { openFallout34Page(api); }, f34Only);
  // Open-folder entries (item 12): Vortex's Open Folder dropdown group
  // is not documented for extensions; register into likely groups and
  // fall back to adjacent toolbar actions. Converted output lives in
  // each mod's staging folder; source cache holds originals.
  const openHolding = (sub) => () => {
    const dir = path.join(holdingRoot(api), sub);
    ensureDir(dir);
    if (util && typeof util.opn === 'function') util.opn(dir);
  };
  ['open-folder-icons', 'mod-open-folder'].forEach((group) => {
    try {
      context.registerAction(group, 90, 'open-ext', {},
        'Converted mods (source cache)', openHolding('source-cache'), f34Only);
    } catch (err) { /* group may not exist in this Vortex */ }
  });
  context.registerAction('mod-icons', 104, 'open-ext', {},
    'Open source cache', openHolding('source-cache'), f34Only);
  // Right-click mod context menu (item 12): converted info + folders.
  // 'mods-action-icons' is the mod row/context action group; condition
  // limits to FO3/NV-origin mods in Fallout 34.
  const isSourceMod = (instanceIds) => {
    try {
    if (!f34Only() || !instanceIds || !instanceIds.length) return false;
    // Fast path (v0.3.23): stamped origin / domain / conversion
    // record answers without describing every mod; only unknown
    // rows fall back to the cached describe scan. This condition
    // runs on Mods-table renders.
    const mods = (((api.getState().persistent || {}).mods || {})
      [GAME_ID]) || {};
    const records = (getPersistent(api) || {}).conversionRecords || {};
    let described = null;
    return instanceIds.some((id) => {
      const mod = mods[id] || {};
      const attrs = mod.attributes || {};
      const stamped = attrs.f34Origin
        || (records[id] && records[id].origin);
      if (stamped) return stamped === 'fo3' || stamped === 'fnv';
      const domain = attrs.domainName || attrs.gameId
        || attrs.nexusGameId || '';
      if (domain) {
        return domain === 'fallout3' || domain === 'newvegas'
          || domain === 'falloutnv';
      }
      if (!described) described = describeMods(api);
      const d = described.find((x) => x.id === id);
      return d && (d.origin === 'fo3' || d.origin === 'fnv');
    });
    } catch (err) { return false; }
  };
  try {
    context.registerAction('mods-action-icons', 90, 'info', {},
      'Fallout 34 conversion…',
      (instanceIds) => { showConvertedInfo(api, instanceIds[0]); },
      isSourceMod);
    context.registerAction('mods-action-icons', 91, 'open-ext', {},
      'Open converted folder',
      (instanceIds) => {
        const mods = (((api.getState().persistent || {}).mods || {})
          [GAME_ID]) || {};
        const mod = mods[instanceIds[0]] || {};
        const staging = stagingPath(api);
        const dir = staging ? path.join(staging,
          String(mod.installationPath || instanceIds[0])) : '';
        if (dir && util && typeof util.opn === 'function') util.opn(dir);
      },
      isSourceMod);
  } catch (err) {
    log('warn', 'fallout34: mod context actions failed', err);
  }

  context.once(() => {
    if (isFallout34Active(api)) {
      // Defer + coalesce off the startup path (v0.3.22/23): Vortex's
      // own health checks run at load and must not queue behind our
      // scans. Snapshot caches dedupe with any health check first.
      setTimeout(() => {
        scheduleModOperationRefresh(api, 'startup', 'full');
      }, 2000);
    }
    // Conversion intercepts deployment: Vortex awaits will-deploy
    // handlers (emitAndAwait in mod_management), so this promise blocks
    // deployment until conversion finishes. Waiting on preconditions
    // resolves (deployment proceeds); genuine failure throws a
    // controlled ProcessCanceled (deployment halts, no unhandled-error
    // dialog). See makeWillDeployHandler.
    api.onAsync('will-deploy', makeWillDeployHandler(api));
    // Vortex emits 'unfulfilled-rules' per mod and a handler returning
    // true claims it, suppressing Vortex's generic "Some mod
    // dependencies are not fulfilled" notification for that mod
    // (mod-dependency-manager checkRulesFulfilled; collections use
    // the same hook). Claim only our base mod: stamp tags first (a
    // manually installed required mod may already satisfy a rule),
    // then funnel into the one setup summary with an Install action.
    if (typeof api.onAsync === 'function') {
      api.onAsync('unfulfilled-rules', (profileId, modId, rules) => {
        if (modId !== BASE_MOD_ID) return Promise.resolve(false);
        stampRequiredModTags(api);
        const mods = (((api.getState().persistent || {}).mods || {})[GAME_ID]) || {};
        const missing = missingRequiredMods(mods);
        if (missing.length > 0) {
          notifyMissingDependencies(api, dependencyEntries(api), false);
        }
        void profileId; void rules;
        return Promise.resolve(true);
      });
    }
    if (api.events && typeof api.events.on === 'function') {
      // Stamp tags as mods land so rules turn green without a restart.
      api.events.on('did-install-mod', (gameId, archiveId) => {
        invalidateHealthSnapshots();
        stampRequiredModTags(api);
        // Immediate: origin stamp + pending/source/F4SE typing must
        // land before Vortex post-install auto-deploy can race it.
        try { handleDidInstallMod(api, gameId, archiveId); }
        catch (err) {
          log('warn', 'fallout34: routed archive move failed', err);
        }
        // Coalesced: backfill/assignment/missing-master refresh
        // collapse across install bursts (v0.3.23).
        if (gameId === GAME_ID) {
          scheduleModOperationRefresh(api, 'did-install-mod', 'masters');
        }
      });
    }
    // Profile-switch sequencing guards for native profile sync.
    // profile-will-change fires after Vortex imports the outgoing
    // profile's live files into its stored copies; enqueued work is
    // awaited before pending/target deployment and export continue.
    api.events.on('profile-will-change', (targetProfileId, enqueue) => {
      const fromProfile = currentActiveProfile(api);
      const targetProfile = profileByIdFromState(api, targetProfileId);
      profileSwitchState = {
        fromProfileId: fromProfile ? fromProfile.id : '',
        fromGameId: fromProfile ? fromProfile.gameId : '',
        toProfileId: targetProfileId || '',
        toGameId: targetProfile ? targetProfile.gameId : '',
      };
      if (fromProfile && fromProfile.gameId === GAME_ID
        && targetProfile && targetProfile.gameId === 'fallout4'
        && typeof enqueue === 'function') {
        enqueue(async () => {
          guardPendingFallout4Profile(api, targetProfileId);
        });
      }
    });
    api.events.on('profile-did-change', (profileId) => {
      invalidateHealthSnapshots();
      const profile = profileByIdFromState(api, profileId);
      const switchState = profileSwitchState;
      if (profile && profile.gameId === GAME_ID) {
        scheduleModOperationRefresh(api, 'profile-did-change', 'full');
        // Cross-game arrival autosorts now the target is active
        // (did-deploy during the switch only recomputed files, to
        // protect native sync sequencing). Same-game arrival was
        // already autosorted on the target did-deploy.
        const lootDecision = lootProfileDidChangeDecision(
          switchState, profileId, getSettings(api).lootSort);
        const work = lootDecision.sort
          ? sortLoadOrderWithLoot(api, {
            profileId,
            reason: 'loot-autosort-profile-change',
            allowInactiveDuringSwitch: !!switchState
              && switchState.toProfileId === profileId,
            fallbackWrite: true,
            fallbackReason: 'profile-did-change',
          })
          : writeProfileFiles(api, null, {
            profileId,
            reason: 'profile-did-change',
            allowInactiveDuringSwitch: !!switchState
              && switchState.toProfileId === profileId,
          });
        work.catch((err) => log(
          'warn', 'fallout34 profile files', err))
          .finally(() => {
            if (profileSwitchState === switchState) {
              profileSwitchState = null;
            }
          });
      } else if (profileSwitchState
        && profileSwitchState.toProfileId === profileId) {
        profileSwitchState = null;
      }
    });
    api.events.on('gamemode-activated', (gameId) => {
      invalidateHealthSnapshots();
      clearRuntimeCache(); // re-detect game version per activation
      applyModSourceLabels(gameId === GAME_ID);
      if (gameId === GAME_ID) {
        scheduleModOperationRefresh(api, 'gamemode-activated', 'full');
        // Late base mod: migrate away an empty one; if a converted
        // base mod exists keep it enabled + tags stamped. Never
        // create it here.
        removeEmptyBaseMod(api)
          .then(() => {
            if (baseModExists(api)) {
              enableBaseModInActiveProfile(api);
              stampRequiredModTags(api);
            }
          })
          .catch((err) => log('warn', 'fallout34 base mod migration', err));
        notifyInstallerUpdate(api, getSettings(api), false);
        const profileId = currentFallout34ProfileId(api)
          || (profileSwitchState
            && profileSwitchState.toGameId === GAME_ID
            ? profileSwitchState.toProfileId : '');
        writeProfileFiles(api, null, {
          profileId,
          reason: 'gamemode-activated',
          allowInactiveDuringSwitch: !!profileSwitchState
            && profileSwitchState.toGameId === GAME_ID,
        }).catch((err) => log('warn', 'fallout34 profile files', err));
      }
      // Switching away: do nothing to the shared files. Vortex native
      // profile sync imported Fallout 34's copies and exports the
      // incoming profile's copies; legacy capture/restore is gone.
    });
    api.onAsync('did-deploy', (profileId) => {
      const profile = profileByIdFromState(api, profileId)
        || selectors.profileById(api.getState(), profileId);
      if (!profile || profile.gameId !== GAME_ID) {
        return Promise.resolve();
      }
      invalidateHealthSnapshots();
      if (resetInProgress) return Promise.resolve();
      const decision = didDeployWriteDecision({
        deployedProfileId: profileId,
        deployedGameId: profile.gameId,
        activeGameId: (() => {
          try { return selectors.activeGameId(api.getState()); }
          catch (err) { return ''; }
        })(),
        activeProfileId: currentFallout34ProfileId(api),
        switchFromGameId: profileSwitchState
          ? profileSwitchState.fromGameId : '',
        switchToProfileId: profileSwitchState
          ? profileSwitchState.toProfileId : '',
        switchToGameId: profileSwitchState
          ? profileSwitchState.toGameId : '',
      });
      if (!decision.write) return Promise.resolve();
      const lootDecision = lootAutosortDecision(
        decision, getSettings(api).lootSort);
      const work = lootDecision.sort
        ? sortLoadOrderWithLoot(api, {
          profileId: lootDecision.profileId,
          reason: 'loot-autosort',
          allowInactiveDuringSwitch:
            lootDecision.allowInactiveDuringSwitch,
          fallbackWrite: true,
          fallbackReason: `did-deploy:${decision.reason}`,
        })
        : writeProfileFiles(api, null, {
          profileId: decision.profileId,
          reason: `did-deploy:${decision.reason}`,
          allowInactiveDuringSwitch:
            !!decision.allowInactiveDuringSwitch,
        });
      // v0.3.30: deployment just restored dependency files the
      // gate was waiting on — retry conversion automatically.
      return Promise.resolve(work).then(() => {
        maybeRetryConversionAfterDeploy(api, profileId);
      });
    });
    // Purge removes deployed dependency files without any mod
    // state change, so fingerprint-keyed snapshots would keep
    // reading Present (v0.3.30 gate/prerequisites divergence).
    if (api.events && typeof api.events.on === 'function') {
      api.events.on('will-purge', () => invalidateHealthSnapshots());
      api.events.on('did-purge', () => invalidateHealthSnapshots());
    }
    // Download routing (v0.3.15 race fix): decide + mark compatible
    // games when the download first appears, and again synchronously
    // on did-finish-download, before Vortex's auto-install emit.
    if (typeof api.onStateChange === 'function') {
      try {
        api.onStateChange(['persistent', 'downloads', 'files'],
          (prev, cur) => {
            try { observeDownloads(api, prev, cur); }
            catch (err) {
              log('warn', 'fallout34: download observer failed', err);
            }
          });
      } catch (err) {
        log('warn', 'fallout34: onStateChange downloads failed; '
          + 'did-finish-download routing still active', err);
      }
    }
    api.events.on('did-finish-download', (downloadId) => {
      try {
        handleDidFinishDownload(api, downloadId);
      } catch (err) {
        log('warn', 'fallout34: did-finish-download handler failed', err);
      }
    });
    // One-time legacy swap migration, then startup recompute if
    // Fallout 34 is already active. Vortex startup imports live files
    // into the active profile rather than exporting stored copies, so
    // recomputing here makes extension state authoritative again.
    migrateNativeProfileSync(api)
      .then((result) => {
        if (isFallout34Active(api) && !(result && result.wroteLive)) {
          return writeProfileFiles(api, null, {
            reason: 'startup-active',
          });
        }
        return null;
      })
      .catch((err) => log(
        'warn', 'fallout34 native profile sync startup', err));
    void actions;
  });

  return true;
}

module.exports = {
  default: main,
  // Pure functions exposed for the Node test harness (tests/run-tests.js).
  __test: {
    EXTENSION_VERSION,
    SETTING_DEFAULTS,
    buildInstallerArgs,
    parsePluginHeader,
    pluginCategory,
    orderPlugins,
    renderPluginsTxt,
    normalizeArchiveFiles,
    isSupportedArchive,
    isF4seArchive,
    archiveWrapperFolder,
    settingsReducer,
    persistentReducer,
    resolveModTypePaths,
    isPathInside,
    addressLibraryBinsFromListing,
    suggestPaths,
    WORK_FOLDER_HINT,
    SOURCE_GAME_IDS,
    NEXUS_PAGES,
    F34_PAGE_ID,
    ISSUE_CATEGORIES,
    issueNotifications,
    makeHealthChecks,
    collectSetupIssues,
    invalidateHealthSnapshots,
    healthStateFingerprint,
    HEALTH_SNAPSHOT_TTL_MS,
    memoizeListDir,
    openNexusPage,
    buildConvertModArgs, installerBinDir, describeConvertFailure, buildConvertModEnv, sourceMasterFor,
    modconvLogPath, modconvLogCandidates, resolveLogFile, openLogFile,
    openLogLocation,
    shortNotificationText,
    deploymentCanceledError, isDeploymentCanceled,
    isSupportedFo4Version,
    addressLibraryBinForVersion,
    parseInstallLogOrder,
    parseProgressLine,
    detectModOrigin,
    classifyOriginEvidence,
    pendingConversions,
    dependencyRules,
    legacyDependencyRules,
    legacyDependencyRulesV2,
    nexusModUrl,
    requiredModUrl,
    requiredModTag,
    installedRequiredKeys,
    missingRequiredMods,
    requiredModProfileStates,
    stampRequiredModTags,
    showRequiredModsDialog,
    sendSetupSummary,
    pruneSpineIconCache,
    REQUIRED_SOURCE_MODS,
    ensureBaseMod,
    removeEmptyBaseMod,
    baseModExists,
    baseModIsEmptyPlaceholder,
    buildDependencyEntries,
    dependencyEntries,
    missingDependencyEntries,
    notifyMissingDependencies,
    installMissingDependencies,
    requiredModVersion,
    requiredModFileUrl,
    normalizeFo4Version,
    classifyRuntime,
    runtimeKey,
    requiredModName,
    requiredModFileHint,
    wrongVariantDetail,
    detectFo4Runtime,
    clearRuntimeCache,
    getFo4Version,
    sourceModFileUrl,
    requiredSourceModForMod,
    isRequiredSourcePluginName,
    isRequiredSourceDescriptor,
    isRequiredSourceDescriptor,
    assignSourceModTypes,
    SOURCE_MOD_TYPES,
    globMatches,
    enableBaseModInActiveProfile,
    activeFallout34Profile,
    dispatchSetBaseModEnabled,
    ORIGIN_LABELS,
    originLabel,
    isLockedPlugin,
    lockedPluginRank,
    seedPluginOrder,
    parsePluginsTxt,
    renderPluginsTxtEntries,
    renderLoadOrderEntries,
    PROFILE_FILE_HEADER,
    buildLoadOrderEntries,
    validateLoadOrderEntries,
    normalizeStoredLoadOrder,
    LOAD_ORDER_USAGE_INSTRUCTIONS,
    modOrigin,
    makeOriginTableAttribute,
    pluginOwnerMap,
    scanDataPlugins,
    buildCurrentLoadOrderEntries,
    computeProfileFileContents,
    computePluginsTxtContent,
    writeProfileFiles,
    writePluginsTxt,
    refreshRedirectPluginsTxt,
    fallout4AppDataFolderName,
    fallout4Discovery,
    sharedFallout4AppDataDir,
    pluginsTxtPath,
    loadOrderTxtPath,
    didDeployWriteDecision,
    profileFileWriteAllowed,
    writeFileAtomic,
    storedProfileFilePath,
    seedStoredProfileFile,
    guardPendingFallout4Profile,
    migrateNativeProfileSync,
    migrateLegacyProfileState,
    storedLoadOrderForProfile,
    blockedPluginsForProfile,
    setStoredLoadOrderForProfile,
    setBlockedPluginsForProfile,
    currentFallout34ProfileId,
    profileForGame,
    trustedCurrentPluginOrder,
    enqueuePluginsTxtWrite,
    deserializeLoadOrder,
    serializeLoadOrder,
    validateLoadOrder,
    makeLoadOrderGameInfo,
    LOOT_MASTERLIST_URL,
    LOOT_PRELUDE_URL,
    lootModulePath,
    lootCachePaths,
    lootListNeedsDownload,
    generatedLootUserlist,
    ensureLootLists,
    makeLootForkFunction,
    createLootInstance,
    validateLootSortedNames,
    mergeInvalidPlugins,
    applyLockedCorrection,
    enforceMasterOrderNames,
    correctLoadOrderEntries,
    buildConversionStatusData,
    buildConversionStatus,
    lootAutosortDecision,
    lootProfileDidChangeDecision,
    sortLoadOrderWithLoot,
    sortLoadOrderWithLootNow,
    prepareLaunchInput,
    isFallout34Active,
    REQUIRED_FO4_MODS,
    OPTIONAL_COMPONENTS,
    BASE_MOD_ID,
    makeFallout34PageComponent,
    FO4_DEPENDENCIES,
    fo4DependencyChecks,
    checkConversionPreconditions,
    parseInstallerDependencyFailure,
    runConversionPipeline,
    makeWillDeployHandler,
    maybeRetryConversionAfterDeploy,
    presentConversionWaiting,
    sessionReducer,
    idleProgress,
    getProgress,
    setProgress,
    currentMainPage,
    conversionFocusDecision,
    formatElapsed,
    beginConversionUi,
    finishConversionUi,
    noteConversionLine,
    makeLogTailer,
    resetConversionLogBuffer,
    flushConversionLog,
    progressLineBuffer,
    spawnAndWait,
    makeConversionProgressComponent,
    makeStartHook,
    convertNow,
    playBlockReason,
    isFallout34Launch,
    checkPlayPending,
    userCanceledError,
    F34_PROGRESS_PAGE_ID,
    parseProgressLine,
    deploymentCanceledError,
    isDeploymentCanceled,
    parseInstallerVersion,
    compareInstallerVersions,
    installerVersion,
    installerUpdateState,
    markConversionsStale,
    notifyInstallerUpdate,
    buildConvertCheckArgs,
    parseStaleConvertedCheck,
    formatBytes,
    isSafeResetDeletePath,
    workCachePath,
    buildResetPlan,
    executeResetPlan,
    currentResetPlan,
    showResetDialog,
    BASE_MASTER_SOURCES,
    convertedPluginName,
    mapMasterName,
    makeMissingMasterEntry,
    missingMasterFix,
    dependentNexusIdentity,
    nexusMasterSearchUrl,
    resolveConversionMasters,
    validateConvertedMasters,
    missingMasterState,
    enrichDescribedMods,
    pluginHeadersInDir,
    missingMasterEntries,
    makeMissingMasterHealthCheck,
    ensureMissingMasterHealthChecks,
    presentMissingMasters,
    prerequisiteRows,
    downloadGamesOf,
    downloadSourceGame,
    compatibleGamesForRouting,
    downloadRouteDecision,
    markDownloadRoutable,
    observeDownloads,
    handleDidFinishDownload,
    handleDidInstallMod,
    repairNexusIdentity,
    downloadNexusIds,
    assignPendingTypeOnInstall,
    sourceGameToOrigin,
    stampOriginOnInstall,
    backfillModOrigins,
    pluginEvidenceInModDir,
    PAGE_SCROLL_STYLE,
    refreshPrerequisiteState,
    emitAsync,
    routedDownloadIds,
    ignoredDownloadIds,
    pendingRoutedInstalls,
    missingMasterDetail,
    perfStats,
    resetPerfStats,
    getPerfStats,
    makeCoalescedScheduler,
    scheduleModOperationRefresh,
    modOperationRefresh,
    describeMods,
    hashDirSync,
    readPluginHeaderSync,
    dataPluginHeadersSync,
    getSettings,
  },
};
