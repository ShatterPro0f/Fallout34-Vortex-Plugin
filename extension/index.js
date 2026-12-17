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
const EXTENSION_VERSION = '0.6.37';
// Set only when a full uninstall verifies clean (v0.6.10, live
// leftovers): event handlers must not resurrect collection,
// notifications or profile files afterwards. Cleared when a
// Fallout 34 profile exists again (fresh setup).
let uninstallCompleted = false;
function fallout34Managed(api) {
  try {
    const profiles = (((api.getState().persistent || {}).profiles)
      || {});
    return Object.values(profiles)
      .some((p) => p && p.gameId === GAME_ID);
  } catch (err) { return false; }
}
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
      (settings.optionsSelected || []).join(','),
      settings.optionsTouched ? 1 : 0,
      (settings.appliedOptionalComponents || []).join(','),
      // v0.4.10: deployment-pending is part of the snapshot identity:
      // a pre-deploy scan must never be reused after Apply/Deploy
      // settles (live switch FO4->Fallout 34 read 12 required mods
      // missing until Deploy + manual Check setup).
      ((((state.persistent || {}).deployment || {}).needToDeploy
        || {})[GAME_ID]) ? 'deploy-pending' : 'deployed',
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
        rec.complete ? 1 : 0, (rec.outputPlugins || []).join(','),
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
  { id: 'SSRFix', label: 'SSR Fix - nicer reflections', help: 'Fixes screen-space reflections (shiny/wet surfaces) in the converted worlds. The installer treats this as required.' },
  { id: 'F34Online', label: 'Fallout 34 Online Multiplayer', help: 'Adds Fallout 34 Online multiplayer support. Only needed if you want to play online with others.', evidence: ['F34Online.esp'] },
  { id: 'ReactorEnbInis', label: 'Reactor ENB tweaks', help: 'Settings tweaks for the Reactor ENB graphics preset. Only does anything if you use Reactor ENB.' },
  { id: 'FallUIGreen', label: 'FallUI: green Pip-Boy item colours', help: 'Makes FallUI Pip-Boy item colours green, closer to Fallout 3 / New Vegas. Purely cosmetic.' },
  { id: 'RecommendedInis', label: 'Recommended view distances', help: 'Raises view distances, grass density and shadow distance. Looks better, needs a stronger PC. Changes game settings files.' },
  { id: 'RecommendedInisGrids', label: 'Advanced: uGridsToLoad 7', help: 'Loads more of the world around you at once (uGridsToLoad 7). More detail, heavier on performance and stability. Advanced — leave off unless you know you want it.' },
  { id: 'Precombines', label: 'Generate precombines & previs', help: 'Combines scenery into bigger chunks so areas load faster with less stutter, like Fallout 4\'s own world. Recommended; generation adds time to conversion.' },
  { id: 'Plugin.casino_games', label: 'Gambling and Caravan', help: 'Brings back gambling and Caravan card games from New Vegas.', evidence: ['F34_CasinoGames.esl'] },
  { id: 'Plugin.karma_patch', label: 'Karma patch', help: 'Brings back the Karma system from Fallout 3 / New Vegas (good/evil reputation effects).', evidence: ['F34_KARMA.esp'] },
  { id: 'Plugin.legendaries', label: 'Legendaries', help: 'Adds legendary enemies and legendary item effects to the converted worlds.', evidence: ['F34_Legendaries.esp'] },
  { id: 'Plugin.nvss_patch', label: 'NVSS patch', help: 'Support patch for New Vegas Skill System (NVSS). Only tick if you install NVSS itself; see Community Supported Mods.', evidence: ['F34_NVSS.esp'] },
  { id: 'Plugin.power_armor', label: 'Power armor', help: 'Classic-style power armour behaviour/frames for the converted worlds.', evidence: ['F34_ClassicPowerArmor_FO3.esp', 'F34_ClassicPowerArmor_FNV.esp'] },
  { id: 'Plugin.settlements', label: 'Settlements', help: 'Lets you build settlements in the Capital Wasteland and Mojave, not just the Commonwealth.', evidence: ['F34_Settlements.esp'] },
  { id: 'Plugin.workbenches', label: 'Workbenches', help: 'Adds weapon/armour workbench crafting support in the converted worlds.', evidence: ['F34_Workbenches.esp', 'F34_Workbenches_NV.esp'] },
];

// v0.6.26 optional-component prerequisites (installer.ini Requires /
// WarnIfMissing + community plugin f34plugin.json "needs", verified
// against installer 0.9.213 payload). When a component is ticked (or
// already applied), these are listed as required in Health Check /
// Check setup. Prerequisites already in REQUIRED_FO4_MODS (F4SE,
// Address Library, FallUI, LevelUpMenuEx, Workshop Framework) are
// not duplicated. F34Online prerequisite pins supplied/verified
// 2026-12-16: Fallsouls mod 29119 file 379262, F4SE Menu
// Framework mod 105090 file 410383 (direct download links).
const OPTIONAL_COMPONENT_PREREQUISITES = {
  'Plugin.power_armor': [
    { key: 'opt-outcast-paintjob', name: 'Outcast Paintjob',
      domain: 'fallout4', modId: 6962, evidence: ['T45Outcast.esp'],
      note: 'Required by the Power armor optional component '
        + '(installer warning: T45Outcast.esp missing).' },
  ],
  'Plugin.nvss_patch': [
    { key: 'opt-nvss', name: 'New Vegas Skill System (NVSS)',
      domain: 'fallout4', modId: 89337,
      evidence: ['Classic Skill System.esp'],
      note: 'Version 2.25 only. Required by the NVSS patch '
        + 'optional component.' },
    { key: 'opt-garden-of-eden',
      name: 'Garden of Eden Papyrus Script Extender',
      domain: 'fallout4', modId: 74160,
      evidence: ['GardenOfEdenPapyrusExtender.dll'],
      note: 'Required by NVSS.' },
    { key: 'opt-robco-patcher', name: 'RobCo Patcher',
      domain: 'fallout4', modId: 69798,
      evidence: ['RobCo_Patcher.dll'], note: 'Required by NVSS.' },
    { key: 'opt-runtime-database',
      name: 'Runtime Database for RobCo Patcher',
      domain: 'fallout4', modId: 108394,
      evidence: ['f4rd-runtime.bin'],
      note: 'Required by RobCo Patcher / NVSS.' },
    { key: 'opt-perk-conditions',
      name: 'Perk Conditions Framework',
      domain: 'fallout4', modId: 109515,
      evidence: ['PerkConditionsFramework.dll'],
      note: 'Required by NVSS.' },
  ],
  'Plugin.karma_patch': [
    { key: 'opt-karma', name: 'KARMA', domain: 'fallout4',
      modId: 80425, fileId: 416526, evidence: ['KARMA.esm'],
      note: 'Required by the Karma patch optional component.' },
  ],
  ReactorEnbInis: [
    { key: 'opt-reactor-enb', name: 'REACTOR ENB (ENB installed)',
      domain: 'fallout4', modId: 57321, fileId: 402523,
      evidence: ['d3d11.dll', 'enbseries.ini'],
      note: 'The Reactor ENB tweaks component only does anything '
        + 'with ENB / Reactor ENB installed.' },
  ],
  F34Online: [
    { key: 'opt-f4se-menu-framework', name: 'F4SE Menu Framework',
      domain: 'fallout4', modId: 105090, fileId: 410383,
      evidence: ['F4SEMenuFramework.dll'],
      note: 'Required by Fallout 34 Online.' },
    { key: 'opt-fallsouls',
      name: 'Fallsouls - Unpaused Game Menus',
      domain: 'fallout4', modId: 29119, fileId: 379262,
      evidence: ['FallSouls.dll'],
      note: 'Required by Fallout 34 Online.' },
  ],
  'Plugin.casino_games': [
    { key: 'opt-dead-money', name: 'Dead Money (New Vegas DLC)',
      domain: 'newvegas', modId: 0, evidence: ['DeadMoney.esm'],
      sourceGame: 'fnv',
      note: 'Gambling and Caravan needs the Dead Money DLC in '
        + 'your New Vegas folder.' },
  ],
};
function optionalPrerequisiteEntries(selectedIds, presence) {
  const selected = new Set(selectedIds || []);
  const seen = new Set();
  const entries = [];
  Object.keys(OPTIONAL_COMPONENT_PREREQUISITES).forEach((compId) => {
    if (!selected.has(compId)) return;
    const comp = OPTIONAL_COMPONENTS.find((o) => o.id === compId);
    OPTIONAL_COMPONENT_PREREQUISITES[compId].forEach((req) => {
      if (seen.has(req.key)) return;
      seen.add(req.key);
      const state = (presence && presence[req.key]) || 'missing';
      entries.push({
        key: req.key, name: req.name, kind: 'optional',
        requiredBy: `${comp ? comp.label : compId} `
          + '(ticked optional component)',
        version: req.key === 'opt-nvss' ? '2.25 only' : 'latest',
        url: req.modId
          ? `https://www.nexusmods.com/${req.domain}/mods/${req.modId}`
            + `?tab=files${req.fileId ? `&file_id=${req.fileId}&nmm=1` : ''}`
          : '',
        note: req.note || '', fileHint: '',
        runtimeKey: '', runtimeLabel: '', detectedVersion: '',
        wrongVariant: '', installerBlocking: false,
        missing: state !== 'present', state,
        statusLabel: { missing: 'Missing', disabled: 'Disabled',
          'deploy-needed': 'Deploy needed', present: 'Present',
        }[state] || state,
        installedInProfile: state !== 'missing',
        enabledInProfile: state === 'present'
          || state === 'deploy-needed',
        modIds: [], detail: state === 'present'
          ? 'Installed and enabled in the Fallout 34 profile.'
          : state === 'disabled'
            ? 'Installed in the Fallout 34 profile but disabled '
              + '— enable it in Mods, then deploy.'
            : 'Not installed in the Fallout 34 profile. '
              + 'It is required because its optional component '
              + 'is ticked; untick the component if you do not '
              + 'want it.',
      });
    });
  });
  return entries;
}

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
    key: 'f4se', author: 'F4SE Team', name: 'Fallout 4 Script Extender (F4SE)', modIds: [42147],
    installerBlocking: true,
    // OG/NG/AE file_ids verified live
    // (1.10.163 / 1.10.984 / 1.11.240).
    fileIdByRuntime: { og: 253313, ng: 316287, ae: 407709 },
    exactVersionByRuntime: { og: '0.6.23', ng: '0.7.2', ae: '0.7.9' },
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
    key: 'address-library', author: 'Ryan', name: 'Address Library for F4SE Plugins',
    modIds: [47327], installerBlocking: true,
    // All-in-One file for every runtime (design ruling.
    fileId: 408268, exactVersion: '1.11.240',
    versionNote: 'All-in-One file (covers every game version)',
    fileHint: 'the All-in-One file, no matter your game version',
  },
  { key: 'backpacks', author: 'BmanBlazer', name: 'Backpacks of the Commonwealth', modIds: [29447], installerBlocking: false, fileId: 415750, exactVersion: '2.1.3', versionNote: 'latest main file (one version for all game versions; file_id verified' },
  {
    key: 'buffout-addictol', author: 'alandtse', name: 'Buffout 4 / Addictol', modIds: [47359, 64880, 84214],
    nameByRuntime: { og: 'Buffout 4', ng: 'Buffout 4 NG', ae: 'Addictol' },
    installerBlocking: true,
    urlByRuntime: { og: 47359, ng: 64880, ae: 84214 },
    // File_ids verified: NG earlier; OG/AE supplied from
    // Mod manager download links 2026-12-15 (v0.5.3).
    fileIdByRuntime: { og: 284106, ng: 418142, ae: 425867 },
    exactVersionByRuntime: { og: '1.28.6', ng: '1.38.5', ae: '1.9.0' },
    versionByRuntime: {
      og: 'Buffout 4 1.28.6 (OG page, runtime 1.10.163)',
      ng: 'Buffout 4 NG 1.38.5 (NG page, runtime 1.10.984)',
      ae: 'Addictol 1.9.0 (AE page, runtime 1.11.x)',
    },
  },
  { key: 'xdi', author: 'reg2k and Neanka', name: 'Extended Dialogue Interface', modIds: [27216], installerBlocking: true,
    fileIdByRuntime: { og: 172181, ng: 321359, ae: 409623 },
    exactVersionByRuntime: { og: '1.3.6', ng: '1.4.0', ae: '1.11.240' },
    versionByRuntime: {
      og: '1.3.6 (for runtime 1.10.163)',
      ng: '1.4.0 beta (for runtime 1.10.984)',
      ae: '"Extended Dialogue Interface 1.11.240" file (for runtime 1.11.240; other 1.11.x: file named for your runtime)',
    } },
  { key: 'fallui-inventory', author: 'm8r98a4f2', name: 'FallUI - Inventory', modIds: [48758], installerBlocking: false, fileId: 254844, exactVersion: '2.2.1', note: 'do not use M8rDisablePipboyEffects', versionNote: 'latest main file (one file for all game versions; file_id verified' },
  { key: 'high-fps-physics-fix', author: 'Antonix35', name: 'High FPS Physics Fix', modIds: [44798], installerBlocking: true, fileId: 410628, exactVersion: '0.8.23', versionNote: 'latest main file (one file for all game versions; file_id verified — not the archived NG/OldGen files)' },
  { key: 'levelupmenuex', author: 'Neanka', name: 'LevelUpMenuEx', modIds: [28822], installerBlocking: true,
    fileIdByRuntime: { og: 172070, ng: 318312, ae: 410282 },
    exactVersionByRuntime: { og: '1.10.163', ng: '1.10.984', ae: '1.11.240' },
    versionByRuntime: {
      og: 'LevelUpMenuEx file for runtime 1.10.163 (OG file, near the bottom of the files list)',
      ng: 'LevelUpMenuEx file for runtime 1.10.984 (NG file, near the bottom of the files list)',
      ae: '"LevelUpMenuEx" 1.11.240 file (for runtime 1.11.240)',
    } },
  {
    key: 'mcm', author: 'reg2k - Neanka - shadowslasher410', name: 'Mod Configuration Menu', modIds: [21497],
    installerBlocking: true, note: '1.40 or newer',
    fileIdByRuntime: { og: 172180, ng: 316359, ae: 409624 },
    exactVersionByRuntime: { og: '1.39', ng: '1.40-BETA2', ae: '1.11.240' },
    versionByRuntime: {
      og: '1.39 (for runtime 1.10.163)',
      ng: '1.40 BETA 2 or newer (for runtime 1.10.984; installer floor: 1.40+)',
      ae: '"Mod Configuration Menu 1.11.240" file (for runtime 1.11.240; installer floor: 1.40+)',
    },
  },
  { key: 'ssr-fixes', author: 'Cobalt1', name: 'Screen Space Reflections (SSR) Fixes', modIds: [110081], installerBlocking: false,
    fileId: 416639, exactVersion: '1.10.1',
    versionNote: 'latest main file (one file for all game versions; file_id verified' },
  { key: 'workshop-framework', author: 'kinggath', name: 'Workshop Framework', modIds: [35004], installerBlocking: false,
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
    exactVersionByRuntime: { og: '2.6.1', ng: '2.4.10', ae: '2.6.1' },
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
// source games' Data folders by the installer/converter and baked
// into the base mod. design ruling: they must install from within
// the Fallout 34 game in Vortex — never send the user to switch to
// the source game. So each installs as a normal Fallout 34 profile
// mod and gets mod type f34-fo3-source / f34-fnv-source.
// v0.5.10 (prerequisite nesting): staging contents nest under
// 'Source Files' like converted mods' kept originals, file-overridden
// so NOTHING deploys loose (not into dedicated FO4 Data, not into
// source Data). The installer/converter still read them from source
// Data, so the extension temporarily materialises the nested files
// there (hardlink, copy fallback) only while an installer/converter
// run is in flight and removes exactly the links it created after;
// pre-existing unmanaged source-Data files are never overwritten or
// removed. Presence = installed+enabled in the profile with a
// matching plugin in staging 'Source Files' (evidence scan), or a
// matching plugin already in source Data (manual install). Plugin
// globs from the installer's known_mods.json "recommended" list
// (verified in the tested copy). No version pinned by Cobalt: latest.
const REQUIRED_SOURCE_MODS = [
  { key: 'src-ilo', author: 'Sarge198 and Killergrimm', game: 'newvegas', modType: 'f34-fnv-source', label: 'Fallout New Vegas', name: 'Interior Lighting Overhaul', modId: 35794, fileId: 1000029961, exactVersion: '6.9', plugins: ['Interior Lighting Overhaul - *.esm', 'Interior Lighting Overhaul - *.esp', 'ILO - *.esp'] },
  { key: 'src-mim', author: 'RoyBatty and SciRika', game: 'newvegas', modType: 'f34-fnv-source', label: 'Fallout New Vegas', name: 'Mesh Improvement Mod', modId: 74295, fileId: 1000183826, exactVersion: '1.14.hf2', plugins: ['NVMIM*.esp'] },
  { key: 'src-atmos', author: 'TheKetzku', game: 'fallout3', modType: 'f34-fo3-source', label: 'Fallout 3', name: 'ATMOS Interior Lighting Overhaul', modId: 25911, fileId: 1000025897, exactVersion: '1.2', plugins: ['Interior Lighting.esp'] },
  { key: 'src-dc-interiors', author: 'chuckSteel', game: 'fallout3', modType: 'f34-fo3-source', label: 'Fallout 3', name: 'DC Interiors', modId: 5573, fileId: 1000016117, exactVersion: '2.9.2', plugins: ['DCInteriors*.esm', 'DCInteriors*.esp'] },
  { key: 'src-street-lights', author: 'SpeedyB64 and RW2112', game: 'fallout3', modType: 'f34-fo3-source', label: 'Fallout 3', name: 'Street Lights', modId: 8069, fileId: 72840, exactVersion: '2.0', plugins: ['StreetLights*.esm', 'StreetLights*.esp'] },
];
const SOURCE_MOD_TYPES = ['f34-fo3-source', 'f34-fnv-source'];
// v0.3.55: prerequisite source mods keep original files in staging
// (installer bakes converted copy into base mod) — label the folder
// so Open in File Manager is not a mystery. Converted user mods can
// keep originals in a 'Source Files' subfolder (setting, default on
// for recovery); that subfolder is excluded from deployment (Vortex
// file overrides + manifest reconcile), load order, plugin evidence,
// hashing, and converter input. v0.5.10: prerequisite source mods
// nest under 'Source Files' unconditionally (not the keep-originals
// setting — their originals ARE the mod), with the same deployment
// exclusion; only their evidence scan looks inside (see
// prerequisiteEvidenceInModDir), never load order/hashing.
const SOURCE_FILES_DIR = 'Source Files';
const PREREQUISITE_README = 'README - Installer Prerequisite.txt';
function prerequisiteReadmeText(required) {
  const name = (required && required.name) || 'This mod';
  const game = (required && required.label) || 'Fallout 3 / New Vegas';
  return [
    'INSTALLER PREREQUISITE — DO NOT DELETE',
    '',
    `${name} is a required ${game} source mod for the Fallout 34`,
    'installer. The ORIGINAL mod files are in the Source Files',
    'subfolder. They stay there on purpose and deploy nowhere:',
    'the installer bakes the converted copy into the Fallout 34',
    'base mod, so there is no converted plugin in this folder.',
    'While the installer/converter runs, the extension places the',
    `Source Files contents in your ${game} Data folder temporarily`,
    'and removes them again afterwards.',
    '',
    'Do not delete or edit these files. Removing them breaks',
    'reconversion and installer updates. To remove the mod, disable',
    'or uninstall it in Vortex instead.',
    '',
  ].join('\r\n');
}
function prerequisiteMarkerName(required) {
  const key = (required && required.key) || 'source';
  return `Fallout34-Prerequisite-${key}.txt`;
}
function ensurePrerequisiteReadmes(described, fsx) {
  const f = fsx || nodeFs;
  const written = [];
  (described || []).forEach((desc) => {
    if (!desc || !desc.dir || !isRequiredSourceDescriptor(desc)) return;
    const required = REQUIRED_SOURCE_MODS.find(
      (m) => m.key === desc.requiredSource)
      || requiredSourceModForMod(desc.mod, desc.pluginNames);
    const target = path.join(desc.dir, PREREQUISITE_README);
    const text = prerequisiteReadmeText(required);
    try {
      let current = '';
      try { current = f.readFileSync(target, 'utf8'); } catch (err) {}
      if (current !== text) {
        f.writeFileSync(target, text);
        written.push(desc.id);
      }
      // v0.6.26 redundant-warning fix: Vortex reportRedundant
      // flags enabled mods with no deployed files; prerequisite
      // originals are ignoreDeploy-excluded, so all five read
      // redundant. A unique marker per prerequisite deploys to
      // the holding folder, giving each mod a real activation
      // entry without deploying originals anywhere.
      const marker = path.join(desc.dir,
        prerequisiteMarkerName(required));
      let markerCurrent = '';
      try { markerCurrent = f.readFileSync(marker, 'utf8'); }
      catch (err) {}
      if (markerCurrent !== text) f.writeFileSync(marker, text);
    } catch (err) { /* labelling must never block deployment */ }
  });
  return written;
}
function listRelativeFiles(dir, fsx) {
  const f = fsx || nodeFs;
  const out = [];
  const walk = (candidate, rel) => {
    let entries = [];
    try { entries = f.readdirSync(candidate, { withFileTypes: true }); }
    catch (err) { return; }
    entries.forEach((entry) => {
      const name = typeof entry === 'string' ? entry : entry.name;
      const r = rel ? `${rel}/${name}` : name;
      const isDir = entry && typeof entry.isDirectory === 'function'
        ? entry.isDirectory() : false;
      if (isDir) walk(path.join(candidate, name), r);
      else out.push(r);
    });
  };
  walk(dir, '');
  return out;
}


// Prerequisites tab sections (design ruling): Required /
// Optional but Recommended / Community Supported Mods. The two
// non-required catalogs share one entry shape so lists can grow
// by adding data rows only:
// { key, name, domain, modId?, url?, note?, pinnedVersion?,
//   needs?, patchPlugin?, optionId?, evidence? }
// evidence = verified plugin filename globs only (installer
// payload/known_mods/perks scan, live base staging). Entries
// without a known plugin filename rely on Nexus identity alone;
// never invent evidence. v0.3.44: evidence in base staging,
// dedicated Data, or an enabled mod's staging (converted
// plugins) marks Present even when the mod arrived via the
// installer rather than as a Vortex mod with Nexus identity
// (live: F34Online.esp in base staging showed Install).
// modId only where verified; otherwise url points at the source
// list. Nothing in either catalog ever blocks conversion/Play.
const COBALT_OPTIONAL_URL =
  'https://github.com/cobaltmods/Fallout34_Installer'
  + '#optional-but-recommended-mods';
// Cobalt's "Optional but recommended mods" list (installer README).
const OPTIONAL_BUT_RECOMMENDED_MODS = [
  { key: 'campsite', author: 'fadingsignal', name: 'Campsite - Simple Wasteland Camping', domain: 'fallout4', modId: 11734, fileId: 238612, exactVersion: '1.0.4', evidence: ['Campsite.esp'] },
  { key: 'more-grass', name: 'More Grass', domain: 'fallout4', evidence: ['More Grass*.esp'] },
  { key: 'no-more-screen-blur', name: 'No More Screen Blur When Hit', domain: 'fallout4', evidence: ['NoBlurOnHit.esp'] },
  { key: 'power-armor-classic-green', name: 'Power Armor Classic Green Interface', domain: 'fallout4' },
  { key: 'reactor-enb', author: 'Sevenence', name: 'REACTOR - A Fallout 4 ENB', domain: 'fallout4', modId: 57321, fileId: 402523, exactVersion: '1.8.0', evidence: ['ReactorENBWaterPatch*.esp'] },
  { key: 'screen-flicker-killer', name: 'Screen Flicker Killer and no blur effect', domain: 'fallout4', evidence: ['Screen Flicker Killer_*.esp'] },
  { key: 'synth-mules', name: 'Synth Mules - On-demand delivery', domain: 'fallout4' },
  { key: 'true-storms', author: 'fadingsignal', name: 'True Storms - Wasteland Edition', domain: 'fallout4', modId: 4472, fileId: 413119, exactVersion: '2.0.4', evidence: ['TrueStormsFO4.esm'] },
  { key: 'upscaling-custom', author: 'doodlum', name: 'Upscaling - DLSS/FSR/XeSS', domain: 'fallout4', modId: 99130, fileIdByRuntime: { og: 378668, ng: 378666, ae: 378665 }, exactVersion: '1.1.1' },
  { key: 'vivid-weathers', author: 'Mangaclub', name: 'Vivid Weathers - Fallout 4 Edition', domain: 'fallout4', modId: 15466, fileId: 250910, exactVersion: '2.23', evidence: ['Vivid Weathers - FO4.esp'] },
  { key: 'weather-synergy-2x', name: 'Weather Synergy - True Storms 2.x patch', domain: 'fallout4' },
  { key: 'weather-synergy-merge', author: 'Wenderer', name: 'Weather Synergy - True Storms and Vivid Weathers merge patch', domain: 'fallout4', modId: 15908, fileId: 259967, exactVersion: '1.11' },
  { key: 'cube-experimental', name: 'Cube Experimental', domain: 'fallout3', note: 'Fallout 3 mod — converts like other FO3 mods', evidence: ['CubeExperimental*_F34.esp', 'CubeExperimental*_F34.esm', 'CubeExperimental*_F34.esl'] },
  { key: 'custom-vector-maps', author: 'Xiphos', name: 'Custom Vector Maps (Monochrome version)', domain: 'fallout3', modId: 566, fileId: 33434, exactVersion: '3.0' },
];
// Generic catalog rows. installedByModId keys are
// "<domain>:<modId>" where the domain is known, bare modId where
// it is not (harness/back-compat). evidencePlugins is a list of
// plugin filenames found in base staging / dedicated Data /
// enabled mods' staging; an entry whose verified evidence glob
// matches is Present regardless of Nexus identity.

// ---------------------------------------------------------------------------
// Collection system: manifest data embedded above in the
// required/optional catalogs; a collection.json is generated per
// profile (runtime OG/NG/AE auto-detected from the dedicated copy)
// and registered into Vortex collections storage as a collection mod
// (type 'collection', staging folder holding collection.json),
// uninstalled (disabled) in each profile until the user installs it
// from the Collections tab. Required mods are phase 0, recommended
// mods phase 0 too (v0.6.21: a phase-1 recommends rule is a
// regular install phase Vortex walks before the review popup;
// log 2026-12-16: missing=1, then all 7 recommended downloads
// started as phase 1, popup click later gathered count=0);
// sources span fallout4 / fallout3 / newvegas
// domains. v0.5.0 ruling: ONE collection, simply named
// "Fallout 34 Prerequisites", containing the correct mod versions
// for the detected game version. The v0.4.3-v0.4.16 side-by-side
// OG/NG/AE testing collections and their toggle are removed;
// existing testing collection mods are cleaned up on registration.
// Manifest shape: Vortex collection.json { info, mods, modRules,
// tools, plugins, pluginRules }; mod entry { name, version, optional,
// domainName, phase, source: { type:'nexus', modId, fileId,
// updatePolicy } }.
const COLLECTION_MOD_ID = 'Fallout 34 Collection';
const COLLECTION_NAME = 'Fallout 34 Prerequisites';
// Legacy testing collection mod ids (v0.4.3-v0.4.16), removed on
// registration in v0.5.0. Exact ids only, and only when the mod is
// recognisably one of ours (collection type / f34Collection flag).
const LEGACY_TESTING_COLLECTION_MOD_IDS = [
  'Fallout 34 Collection OG',
  'Fallout 34 Collection NG',
  'Fallout 34 Collection AE',
];
function collectionDescriptor(fo4Version) {
  return {
    modId: COLLECTION_MOD_ID,
    name: COLLECTION_NAME,
    version: fo4Version,
    runtimeKey: classifyRuntime(fo4Version).key,
  };
}
// Back-compat wrapper: settings argument is ignored now that the
// testing toggle is gone; there is always exactly one collection.
function collectionDescriptors(settings, fo4Version) {
  void settings;
  return [collectionDescriptor(fo4Version)];
}
function collectionModEntry(name, domainName, modId, fileId, optional,
  phase, exactVersion, author) {
  const entry = {
    name,
    // Exact pinned-file version where verified, '' where not: a
    // placeholder version would read as the required version.
    // Vortex transformCollection: updatePolicy 'exact' turns this
    // into a non-fuzzy versionMatch ('' -> undefined), which makes
    // testModReference decide on repo fileId equality alone.
    version: exactVersion || '',
    ...(author ? { author } : {}),
    optional: !!optional,
    domainName,
    phase,
    source: {
      type: 'nexus',
      // Direct download-page link (ruling: straight to the
      // download page, not the mod page). Vortex
      // collectionModToRule copies source.url into
      // rule.extra.url; pending-row attributes are built from
      // rule.extra (CollectionPageView modFromRule), so this is
      // the link a not-yet-installed row carries.
      url: `https://www.nexusmods.com/${domainName}/mods/${modId}?tab=files`
        + (fileId ? `&file_id=${fileId}` : ''),
      modId,
      // fileId omitted when unpinned: Vortex schema types it as an
      // optional number; 0 is not a real Nexus file.
      ...(fileId ? { fileId } : {}),
      updatePolicy: fileId ? 'exact' : 'latest',
    },
  };
  return entry;
}

// v0.4.9: no per-mod instructions. ShatterPro0f live .4.8: the per-mod
// list duplicates the Mods tab. Vortex CollectionInstructions.tsx
// (source-checked) skips rules whose extra.instructions is empty,
// so clearing it removes the Required/Optional instruction tables
// and their Open instructions buttons entirely. One simple
// installInstructions text remains.
function buildCollectionManifest(fo4Version) {
  const runtime = classifyRuntime(fo4Version);
  const mods = [];
  REQUIRED_FO4_MODS.forEach((m) => {
    const fileId = (m.fileIdByRuntime
      && m.fileIdByRuntime[runtime.key]) || m.fileId || 0;
    const modId = (m.urlByRuntime && m.urlByRuntime[runtime.key])
      || m.modIds[0];
    mods.push(collectionModEntry(
      requiredModName(m, fo4Version), 'fallout4', modId, fileId,
      false, 0,
      (m.exactVersionByRuntime
        && m.exactVersionByRuntime[runtime.key])
        || m.exactVersion || '', m.author));
  });
  REQUIRED_SOURCE_MODS.forEach((m) => {
    mods.push(collectionModEntry(
      m.name, m.game, m.modId, m.fileId || 0, false, 0,
      m.exactVersion || '', m.author));
  });
  OPTIONAL_BUT_RECOMMENDED_MODS.forEach((m) => {
    if (!m.modId) return;
    const fileId = (m.fileIdByRuntime
      && m.fileIdByRuntime[runtime.key]) || m.fileId || 0;
    // v0.6.16: native Vortex collection behaviour (ruling:
    // stop after required and confirm optional mods, like any
    // other collection). Recommended mods carry the native
    // optional/recommends tag (transformCollection:
    // type = mod.optional ? 'recommends' : 'requires') and
    // generated rules are undecided (no ignored flag), so
    // status starts "Not installed" (reconstructModStatus:
    // pending + recommends). InstallDriver installs required
    // mods, then its review step shows the collection-complete
    // popup (InstallFinishedDialog: optionals = recommends
    // rules with no installed mod) offering Install optional
    // mods / View optional mods / No Thanks. Ignore appears
    // only if the user chooses No Thanks. Fallout 34 works
    // without them; disable any later in Mods.
    mods.push(collectionModEntry(
      m.name, m.domain, m.modId, fileId, true, 0,
      (m.exactVersionByRuntime
        && m.exactVersionByRuntime[runtime.key])
        || m.exactVersion || '', m.author));
  });
  return {
    info: {
      author: 'ShatterPro0f',
      // authorUrl is REQUIRED by Vortex's ICollectionInfo schema;
      // omitting it (v0.4.0) invalidated the whole manifest and
      // the Collections detail Mods list rendered empty.
      authorUrl: '',
      name: COLLECTION_NAME,
      description: 'Everything Fallout 34 needs, in one install.\n\n'
        + 'Required mods: Fallout 34 needs these to work '
        + 'properly, so install all of them. Some support the '
        + 'converted game itself. The Fallout 3 and New Vegas '
        + 'ones are built into the converted worlds by the '
        + 'installer.\n\n'
        + 'Recommended mods: extras Cobalt Mods suggests, '
        + 'tagged Recommended in the Mods tab. Fallout 34 '
        + 'works without them.\n\n'
        + 'Install order: required mods first. When they are '
        + 'done, Vortex shows the collection-complete popup '
        + 'and asks whether to install the optional '
        + '(recommended) mods: choose Install optional mods '
        + 'to get them, or No Thanks to skip them.\n\n'
        + 'What to do:\n'
        + '1. Install this collection and let every download '
        + 'finish. Answer the optional-mods popup when the '
        + 'required mods are done.\n'
        + '2. Deploy mods. Deploying does not start conversion.\n'
        + '3. Open the Fallout 34 tab and run Check setup. '
        + 'Fix anything it lists.\n'
        + '4. Convert now. The first conversion takes hours.\n'
        + '5. Play from Vortex.\n\n'
        + 'Contents credit: Cobalt Mods. Collection created '
        + 'by ShatterPro0f.',
      installInstructions: 'Required mods are needed for '
        + 'Fallout 34 to work properly, so install all of them. '
        + 'Recommended mods are extras Cobalt Mods suggests, '
        + 'tagged Recommended; they start as Not installed. '
        + 'When the required mods are done, Vortex shows the '
        + 'collection-complete popup: choose Install optional '
        + 'mods to install them, or No Thanks to skip them.\n\n'
        + '1. Let every download finish. 2. Deploy mods '
        + '(deploying does not start conversion). '
        + '3. Fallout 34 tab, then Check setup. Fix anything '
        + 'it lists. 4. Convert now. The first conversion '
        + 'takes hours. 5. Play from Vortex.\n\n'
        + 'Contents credit: Cobalt Mods. Collection created '
        + 'by ShatterPro0f.',
      domainName: 'fallout4',
      gameVersions: runtime.version ? [runtime.version] : [],
    },
    mods,
    modRules: [],
    plugins: [],
    // pluginRules is an OBJECT { plugins, groups } in Vortex's
    // schema, not an array; [] (v0.4.0) also invalidated it.
    pluginRules: { plugins: [], groups: [] },
  };
}
function collectionManifestJson(fo4Version) {
  return `${JSON.stringify(buildCollectionManifest(fo4Version), null, 2)}\n`;
}

// Dependency rules for the collection mod: Vortex Collections detail
// Mods list renders from mod.rules (requires/recommends), created by
// its installer for Nexus collections. A locally generated collection
// must carry equivalent rules or the list is empty. Reference repo
// ids are strings with fileId only when pinned (see dependencyRules).

// v0.4.15/.16: per-mod Nexus detail data for collection rows.
// CollectionModDetails (Vortex source) builds the uploader link as
// nexusmods.com/users/<uploaderId> from local attributes, which for
// a local collection are rule.extra spread verbatim -- for EVERY
// row, installed or pending (live .4.14: all rows, installed
// included, opened /users/undefined because extra carried the
// uploader NAME but no uploaderId, and a local collection has no
// remote revision to fall back to). Same attributes feed the
// detail pane image (pictureUrl), description (shortDescription)
// and version. Regular Nexus collections get all of this from the
// revision modFiles data; a locally generated collection must
// carry it in extra. Values below verified from Nexus mod pages /
// forum profile URLs / avatar URLs 2026-12-15; uploader account
// often differs from the free-text author (Created by). Never
// invent an ID: entries without a verified uploaderId/picture
// simply omit the field. Known gaps: Xiphos (fallout3/566)
// uploaderId not found; SSR Fixes (110081), Upscaling (99130) and
// Street Lights (fallout3/8069) main picture not verified.
const COLLECTION_MOD_DETAILS = {
  'fallout4:42147': { uploader: 'ianpatt', uploaderId: 2166624, pictureUrl: 'https://images.nexusmods.com/mod-headers/1151/42147.jpg', shortDescription: 'Expands Fallout 4 scripting capabilities without modifying executable files on disk.' },
  'fallout4:47327': { uploader: 'Fudgyduff', uploaderId: 5687342, pictureUrl: 'https://staticdelivery.nexusmods.com/mods/1151/images/thumbnails/47327/47327-1599728447-276378518.png', shortDescription: 'Version-independent IDs for dynamically relocating offsets at runtime; resource for CommonLibF4 plugins.' },
  'fallout4:29447': { uploader: 'bmanzzs', uploaderId: 4791865, pictureUrl: 'https://images.nexusmods.com/mod-headers/1151/29447.jpg', shortDescription: 'Adds backpacks in hand-picked world locations, with level-list spawns, workbench mods and skins.' },
  'fallout4:47359': { author: 'Ryan', uploader: 'Fudgyduff', uploaderId: 5687342, pictureUrl: 'https://staticdelivery.nexusmods.com/mods/1151/images/thumbnails/47359/47359-1599900935-173191707.png', shortDescription: 'Engine bug fixes and a crash logger for Fallout 4.' },
  'fallout4:64880': { author: 'alandtse', uploader: 'alandtse', uploaderId: 95120793, pictureUrl: 'https://staticdelivery.nexusmods.com/mods/1151/images/thumbnails/64880/64880-1678088740-2112622496.png', shortDescription: 'Engine fixes and a crash logger for the Next-Gen and VR versions.' },
  'fallout4:84214': { author: 'Dear Modding FO4 and DoubleYouC', uploader: 'perchik71', uploaderId: 113904913, pictureUrl: 'https://staticdelivery.nexusmods.com/mods/1151/images/headers/84214_1771097650.jpg', shortDescription: 'Combined engine fixes and optimization modules for Fallout 4.' },
  'fallout4:27216': { uploader: 'registrator2000', uploaderId: 17152929, pictureUrl: 'https://staticdelivery.nexusmods.com/mods/1151/images/27216-0-1507513151.png', shortDescription: 'Removes the hardcoded 4-option dialogue limit and shows full dialogue text.' },
  'fallout4:48758': { uploader: 'm8r98a4f2', uploaderId: 13457320, pictureUrl: 'https://staticdelivery.nexusmods.com/mods/1151/images/headers/48758_1608061230.jpg', shortDescription: 'Optimized PC inventory interface overhaul for Pip-Boy, containers, traders and workshops.' },
  'fallout4:44798': { uploader: 'Antonix35', uploaderId: 1133204, pictureUrl: 'https://staticdelivery.nexusmods.com/mods/1151/images/headers/44798_1588329662.png', shortDescription: 'Unties game speed from framerate, fixes physics bugs and reduces loading times.' },
  'fallout4:28822': { uploader: 'Neanka', uploaderId: 6719842, pictureUrl: 'https://images.nexusmods.com/mod-headers/1151/28822.jpg', shortDescription: 'New level-up menu allowing brand-new perks, skills and traits. Requires F4SE.' },
  'fallout4:21497': { uploader: 'registrator2000', uploaderId: 17152929, pictureUrl: 'https://staticdelivery.nexusmods.com/mods/1151/images/thumbnails/21497-0-1504319702.png', shortDescription: 'Central mod settings page, accessible from the Pause menu.' },
  'fallout4:110081': { uploader: 'Cobalt1', uploaderId: 1037846, shortDescription: 'Higher-quality screen space reflections; mainly fixes reflection flicker while moving.' },
  'fallout4:35004': { uploader: 'kinggath', uploaderId: 21096919, pictureUrl: 'https://images.nexusmods.com/mod-headers/1151/35004.jpg', shortDescription: 'Opens up the settlement system for mod authors with faster, more stable workshop scripts.' },
  'newvegas:35794': { uploader: 'Sarge198', uploaderId: 1131642, pictureUrl: 'https://images.nexusmods.com/mod-headers/130/35794.jpg', shortDescription: 'Realistic interior lighting for all cells, with added light fixtures where they were missing.' },
  'newvegas:74295': { uploader: 'SciRika', uploaderId: 46750228, pictureUrl: 'https://staticdelivery.nexusmods.com/mods/130/images/headers/74295_1636150181.jpg', shortDescription: 'Optimizations and fixes for a large selection of meshes in the base game and DLC.' },
  'fallout3:25911': { uploader: 'TheKetzku', uploaderId: 4704668, pictureUrl: 'https://staticdelivery.nexusmods.com/mods/120/images/headers/25911_1697745612.jpg', shortDescription: 'Hand-crafted interior lighting with global illumination, bloom and emissive tweaks.' },
  'fallout3:5573': { uploader: 'chucksteel', uploaderId: 981385, pictureUrl: 'https://images.nexusmods.com/mod-headers/120/5573.jpg', shortDescription: 'Fallout 3 interiors mod, built into the converted world by the Fallout 34 installer.' },
  'fallout3:8069': { uploader: 'SpeedyB64', uploaderId: 848517, shortDescription: 'Adds lights and FX beams to most street lights and signs in the DC ruins.' },
  'fallout4:11734': { uploader: 'fadingsignal', uploaderId: 2546964, displayVersion: '1.0.4', pictureUrl: 'https://staticdelivery.nexusmods.com/mods/1151/images/11734-0-1460009964.jpg', shortDescription: 'Lightweight camping: craftable tents, sleeping bags, dog beds, fires, lanterns and a cooking pot.' },
  'fallout4:57321': { uploader: 'Sevenence', uploaderId: 1633437, displayVersion: '1.8.0', pictureUrl: 'https://staticdelivery.nexusmods.com/mods/1151/images/headers/57321_1783457647.jpg', shortDescription: 'ENB preset with high dynamic range, extensive colour correction and customization.' },
  'fallout4:4472': { uploader: 'fadingsignal', uploaderId: 2546964, displayVersion: '2.0.4', pictureUrl: 'https://staticdelivery.nexusmods.com/mods/1151/images/4472-2-1467304977.jpg', shortDescription: 'Storm and weather overhaul: heavy rain, dust storms, radiation rain and radstorm ghoul hordes.' },
  'fallout4:99130': { uploader: 'doodlum', uploaderId: 28038035, displayVersion: '1.1.1', shortDescription: 'F4SE plugin implementing DLSS and FSR upscaling for all game versions, with DLAA for ENB.' },
  'fallout4:15466': { uploader: 'Mangaclub', uploaderId: 1632043, displayVersion: '2.23', pictureUrl: 'https://images.nexusmods.com/mod-headers/1151/15466.jpg', shortDescription: 'Lore-friendly weather and climate overhaul with 75+ weathers and 110+ cloud textures.' },
  'fallout4:15908': { uploader: 'Wenderer', uploaderId: 10324035, displayVersion: '1.11', pictureUrl: 'https://staticdelivery.nexusmods.com/mods/1151/images/thumbnails/15908-0-1467472479.jpg', shortDescription: 'Merge patches letting True Storms and Vivid Weathers work together.' },
  'fallout3:566': { uploader: 'Xiphos', displayVersion: '3.0', pictureUrl: 'https://staticdelivery.nexusmods.com/mods/120/images/566-3-1227392997.jpg', shortDescription: 'Modular map pack with colour or monochrome Pip-Boy map replacements.' },
};
function collectionModDetails(domainName, modId) {
  return COLLECTION_MOD_DETAILS[`${domainName}:${modId}`] || {};
}
function collectionRules(desc) {
  const manifest = buildCollectionManifest(desc.version);
  const runtimeKey = desc.runtimeKey
    || classifyRuntime(desc.version).key;
  return manifest.mods.map((m) => {
    const url = m.source.url;
    const pinned = !!m.source.fileId;
    // Rule shape mirrors Vortex collectionModToRule
    // (collections/util/transformCollection.ts, source-checked
    // v0.4.13): reference.gameId is the Vortex game id
    // (convertGameIdReverse: newvegas domain -> falloutnv),
    // repo ids are strings with campaign 'collection', phase is
    // top-level on the rule, extra carries author/version/url/
    // name. Nexus-source rules carry NO downloadHint: Vortex
    // only sets one for manual/browse/direct sources, and a
    // browse hint unshifts a page-scrape lookup result ahead of
    // the Nexus repo lookup in gatherDependenciesGraph, so
    // Install would browse the mod page instead of downloading
    // the pinned file (live .4.12 pending rows had no usable
    // download/info). v0.5.3: every collection entry is pinned
    // (REACTOR/Upscaling per-runtime/Vivid Weathers/Weather
    // Synergy/Buffout OG/Addictol AE file links supplied
    // 2026-12-15), so no collection rule carries a browse hint
    // at all; Install always downloads the exact Nexus file
    // directly instead of Vortex's internal browse window.
    const reference = {
      description: m.name,
      gameId: m.domainName === 'newvegas' ? 'falloutnv' : m.domainName,
      // Tag unique per runtime + pinned file: Vortex testModReference
      // returns true on a tag match without checking repo/fileId/
      // version at all, so a tag shared across OG/NG/AE let one
      // runtime's install satisfy every collection (live .4.11).
      tag: `f34-collection-${runtimeKey}-${m.domainName}`
        + `-${m.source.modId}-${m.source.fileId || 'latest'}`,
    };
    if (pinned) {
      reference.repo = {
        repository: 'nexus', gameId: m.domainName,
        modId: String(m.source.modId),
        fileId: String(m.source.fileId),
        campaign: 'collection',
      };
      // Strict approval (v0.4.12): NO fuzzy versionMatch on pinned
      // entries. isFuzzyVersion('*') is true, and testRef then skips
      // the repo fileId comparison, so ANY file from the same mod
      // page satisfied the rule (live .4.11). An exact version
      // string, or no versionMatch at all, is non-fuzzy: testRef
      // returns repo.fileId === installed fileId, definitively.
      // Detail Version column for a pending row reads
      // reference.versionMatch ?? '0.0.0', so every pinned entry
      // carries its exact/display version (runtime-named files
      // use the runtime they are named for).
      if (m.version) reference.versionMatch = m.version;
    } else {
      // Unpinned (latest intended): fuzzy match on the mod page.
      reference.versionMatch = '*';
    }
    return {
      // v0.6.16: native tag -- required = requires,
      // recommended = recommends, phase 0 like required:
      // Vortex holds recommends for its review popup; giving
      // them phase 1 made them a regular phase walked before
      // the popup (live log 2026-12-16, v0.6.20).
      // No ignored flag: undecided, status Not installed.
      // InstallDriver stops after required mods and its
      // review popup asks about the optional mods; only the
      // user's No Thanks sets ignored:true (status Ignore),
      // and Install optional mods sets ignored:false and
      // installs them (installRecommended).
      type: m.optional ? 'recommends' : 'requires',
      reference,
      phase: m.phase,
      extra: (() => {
        // Row attributes are rule.extra spread verbatim
        // (modFromRule) for pending AND installed rows alike.
        // v0.4.14 carried uploader name only, so the detail
        // pane built nexusmods.com/users/undefined for every
        // row. Carry the verified uploader account + numeric
        // uploaderId, picture and summary (COLLECTION_MOD_DETAILS)
        // so link, image, description and version all render.
        // displayVersion only fills the detail pane where a
        // pinned entry carries no exact version string.
        const d = collectionModDetails(m.domainName,
          m.source.modId);
        return {
          author: d.author || m.author,
          uploader: d.uploader || m.author,
          ...(d.uploaderId ? {
            uploaderId: d.uploaderId,
            uploaderAvatar:
              `https://avatars.nexusmods.com/${d.uploaderId}/100`,
            uploaderUrl:
              `https://www.nexusmods.com/users/${d.uploaderId}`,
          } : {}),
          ...(d.pictureUrl ? { pictureUrl: d.pictureUrl } : {}),
          ...(d.shortDescription ? {
            shortDescription: d.shortDescription,
            description: d.shortDescription,
          } : {}),
          modId: m.source.modId,
          gameId: reference.gameId,
          // v0.5.4 Origin column in collection Mods list: row
          // attributes are rule.extra spread verbatim, so stamp
          // origin here; calc reads it (fallback reference.gameId).
          f34Origin: m.domainName === 'fallout3' ? 'fo3'
            : m.domainName === 'newvegas' ? 'fnv' : 'fo4',
          // v0.5.5 short labels (FO3/NV/FO4) so Origin column
          // stays one line at its default width (live screenshot:
          // 'Fallout New Vegas' and 'Fallout 34' wrapped).
          f34OriginLabel: m.domainName === 'fallout3' ? 'FO3'
            : m.domainName === 'newvegas' ? 'NV' : 'FO4',
          version: m.version || d.displayVersion || 'latest',
          url,
          name: m.name,
          phase: m.phase,
          optional: !!m.optional,
          recommended: !!m.optional,
        };
      })(),
    };
  });
}


// v0.6.4: collection Resume re-downloaded already-installed
// (disabled) members and installed duplicate variants (live
// second-profile test: F4SE 0.7.2 ()-, FallUI 2.2.1 (default)-).
// Normal Vortex behaviour is to reuse an exact installed copy and
// enable it in the target profile; disabled alone never causes a
// re-download. Source-checked (Vortex HEAD 87eb8e9):
// InstallDriver.startImpl gathers dependencies from ALL mods in
// the game (not the profile-enabled subset) via
// findModByRef(rule.reference, mods, undefined, ruleInstallSpec);
// testModReference matches by collection tag, else by
// source==='nexus' + modId + exact repo fileId (non-fuzzy
// versionMatch). Our members were installed outside the
// collection (routed downloads / Fix links), so they carry no
// collection tag, and routed installs often lose
// source/fileId attributes -- identity repair only read one
// download-record shape (modInfo.nexus.ids) while Vortex itself
// reads modInfo.meta.details / nexus.ids / ids
// (lookupFromDownload), so fileId never landed and every rule
// read "not installed". Fix: read every documented id shape,
// and stamp the collection tag + repaired identity onto the
// installed copy (and tag onto its archive) when the evidence
// is exact. Evidence-only: exact pinned fileId from mod
// attributes or its download record; failing that, exact
// pinned version + modId + domain + file/name evidence, never
// for a member whose pinned files share one version across
// runtimes (Upscaling 1.1.1 OG/NG/AE). A present-but-wrong
// fileId is definitive: no fallback, the pinned file still
// downloads. When duplicates already exist, only the preferred
// copy (exact evidence, enabled somewhere, earliest install,
// non-variant-looking id) is stamped.
function collectionMembers(desc) {
  const manifest = buildCollectionManifest(desc.version);
  const rules = collectionRules(desc);
  return manifest.mods.map((m, i) => ({
    name: m.name,
    domain: m.domainName,
    modId: m.source.modId,
    fileId: m.source.fileId || 0,
    version: m.version || '',
    optional: !!m.optional, // recommended group (phase 1)
    tag: rules[i] && rules[i].reference.tag,
    // Pinned files sharing one version string across runtimes:
    // version evidence cannot tell them apart.
    ambiguousVersion: m.source.modId === 99130,
  })).filter((m) => m.modId && m.fileId && m.tag);
}
// v0.6.13 setup gate (live AE setup): deploying between the
// collection's required and recommended phases started the
// hours-long base conversion before setup/mod list was finished.
// Base conversion is an explicit step, never a deployment side
// effect: it starts only from Convert now (reason 'manual') or
// Play (explicit deploy). Collection completeness + prerequisites
// are reported as readiness in the waiting state; even a complete
// collection does not auto-start it, because the user may still
// be adding their own mods. After the base exists, Deploy/Play/
// Convert now convert awaiting source mods as before.
function collectionSetupState(members, described, downloads) {
  const missing = [];
  const disabled = [];
  const list = described || [];
  (members || []).forEach((member) => {
    const matches = list.filter((desc) => {
      if (!desc || !desc.mod || desc.id === BASE_MOD_ID
        || desc.id === COLLECTION_MOD_ID
        || desc.mod.type === 'collection') return false;
      const attrs = desc.mod.attributes || {};
      const tags = [].concat(attrs.referenceTag || [],
        attrs.referenceTags || []);
      if (member.tag && tags.includes(member.tag)) return true;
      const download = desc.mod.archiveId && downloads
        ? downloads[desc.mod.archiveId] : null;
      return !!collectionMemberMatch(member, desc.mod, download);
    });
    if (!matches.length) missing.push(member.name);
    else if (!matches.some((desc) => desc.enabled)) {
      disabled.push(member.name);
    }
  });
  return {
    complete: !(members || []).length
      ? false : missing.length === 0 && disabled.length === 0,
    missing, disabled,
    total: (members || []).length,
    ready: (members || []).length - missing.length - disabled.length,
  };
}
function collectionSetupStateForPipeline(api, settings, described) {
  try {
    const desc = collectionDescriptor(
      getFo4Version((settings || {}).dedicatedFo4Path));
    if (!desc.runtimeKey || desc.runtimeKey === 'unknown') {
      return { complete: false, missing: [], disabled: [],
        total: 0, ready: 0, unknownRuntime: true };
    }
    const downloads = (((api.getState().persistent || {})
      .downloads || {}).files) || {};
    return collectionSetupState(
      collectionMembers(desc), described, downloads);
  } catch (err) {
    return { complete: false, missing: [], disabled: [],
      total: 0, ready: 0, unknownRuntime: true };
  }
}
function baseConversionStartDecision(input) {
  const o = input || {};
  if (!o.basePending) return { start: true, reason: 'base-ready' };
  if (o.reason === 'manual') return { start: true, reason: 'convert-now' };
  if (o.explicit) return { start: true, reason: 'play' };
  return { start: false, reason: 'setup-not-confirmed' };
}
function normalizeNexusDomain(domain) {
  const d = String(domain || '').toLowerCase();
  if (d === 'falloutnv') return 'newvegas';
  return d;
}
function identityDomainEvidence(mod, download) {
  const attrs = (mod && mod.attributes) || {};
  const out = new Set();
  [attrs.domainName, attrs.downloadGame].forEach((d) => {
    const n = normalizeNexusDomain(d);
    if (n && n !== GAME_ID) out.add(n);
  });
  const originDomain = { fo4: 'fallout4', fo3: 'fallout3',
    fnv: 'newvegas' }[attrs.f34Origin];
  if (originDomain) out.add(originDomain);
  if (mod && mod.type === 'f34-fo3-source') out.add('fallout3');
  if (mod && mod.type === 'f34-fnv-source') out.add('newvegas');
  downloadGamesOf(download).forEach((g) => {
    const n = normalizeNexusDomain(g);
    if (n && n !== GAME_ID) out.add(n);
  });
  return [...out];
}
function normalizeIdentityName(value) {
  return String(value || '').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').trim();
}
function collectionMemberMatch(member, mod, download) {
  if (!member || !mod) return null;
  const attrs = mod.attributes || {};
  const dlIds = downloadNexusIds(download);
  const domains = identityDomainEvidence(mod, download);
  if (domains.length && !domains.includes(member.domain)) return null;
  const modIds = [Number(attrs.modId) || 0, dlIds.modId]
    .filter(Boolean);
  if (!modIds.length || modIds.some((id) => id !== member.modId)) {
    return null;
  }
  const fileIds = [Number(attrs.fileId) || 0, dlIds.fileId]
    .filter(Boolean);
  if (fileIds.includes(member.fileId)) return 'exact-file';
  if (fileIds.length) return null; // wrong file: definitive
  if (member.ambiguousVersion || !member.version) return null;
  const info = (download && download.modInfo) || {};
  const versions = [attrs.version, attrs.modVersion, info.version,
    info.meta && info.meta.fileVersion]
    .filter(Boolean).map(String);
  if (!versions.includes(member.version)) return null;
  if (!domains.includes(member.domain)) return null;
  const memberName = normalizeIdentityName(member.name);
  const names = [attrs.logicalFileName, attrs.fileName, attrs.name,
    attrs.modName, mod.installationPath, mod.id]
    .map(normalizeIdentityName).filter(Boolean);
  const nameHit = names.some((n) => n === memberName
    || n.startsWith(`${memberName} `)
    || memberName.startsWith(`${n} `));
  const localPath = String((download && download.localPath) || '');
  const archiveHit = localPath.includes(`-${member.modId}-`)
    && localPath.includes(member.version);
  return (nameHit || archiveHit) ? 'exact-version' : null;
}
function collectionDownloadMatch(member, download) {
  if (!member || !download) return false;
  if (download.state && download.state !== 'finished') return false;
  const dlIds = downloadNexusIds(download);
  if (dlIds.modId !== member.modId
    || dlIds.fileId !== member.fileId) return false;
  const domains = identityDomainEvidence(null, download);
  return !domains.length || domains.includes(member.domain);
}
function stampCollectionMemberIdentity(api, descIn) {
  const result = { mods: [], downloads: [] };
  try {
    if (!actions || typeof actions.setModAttribute !== 'function') {
      return result;
    }
    const desc = descIn || collectionDescriptor(
      getFo4Version(getSettings(api).dedicatedFo4Path));
    if (!desc.runtimeKey || desc.runtimeKey === 'unknown') {
      return result;
    }
    const state = api.getState();
    const mods = (((state.persistent || {}).mods || {})[GAME_ID]) || {};
    const downloads = (((state.persistent || {}).downloads || {})
      .files) || {};
    const profiles = ((state.persistent || {}).profiles) || {};
    const enabledSomewhere = new Set();
    Object.values(profiles).forEach((profile) => {
      if (!profile || profile.gameId !== GAME_ID) return;
      Object.entries(profile.modState || {}).forEach(([id, st]) => {
        if (st && st.enabled) enabledSomewhere.add(id);
      });
    });
    const variantLooking = (id) => /\(\)|\(default\)/i.test(String(id));
    collectionMembers(desc).forEach((member) => {
      const candidates = Object.values(mods)
        .filter((mod) => mod && mod.id !== BASE_MOD_ID
          && mod.id !== COLLECTION_MOD_ID && mod.type !== 'collection')
        .map((mod) => ({
          mod,
          kind: collectionMemberMatch(member, mod,
            mod.archiveId ? downloads[mod.archiveId] : null),
        }))
        .filter((c) => c.kind)
        .sort((a, b) => {
          const rank = (c) => (c.kind === 'exact-file' ? 0 : 1);
          if (rank(a) !== rank(b)) return rank(a) - rank(b);
          const en = (c) => (enabledSomewhere.has(c.mod.id) ? 0 : 1);
          if (en(a) !== en(b)) return en(a) - en(b);
          const t = (c) => String(
            (c.mod.attributes || {}).installTime || '9999');
          if (t(a) !== t(b)) return t(a) < t(b) ? -1 : 1;
          const v = (c) => (variantLooking(c.mod.id) ? 1 : 0);
          if (v(a) !== v(b)) return v(a) - v(b);
          return String(a.mod.id) < String(b.mod.id) ? -1 : 1;
        });
      const chosen = candidates[0];
      if (chosen) {
        const mod = chosen.mod;
        const attrs = mod.attributes || {};
        const want = {
          source: 'nexus',
          domainName: member.domain,
          downloadGame: member.domain,
          modId: member.modId,
        };
        // fileId only on exact-file evidence; a version/name
        // match stamps the collection tag, never invents the id.
        if (chosen.kind === 'exact-file') want.fileId = member.fileId;
        let changed = false;
        Object.entries(want).forEach(([key, value]) => {
          if (attrs[key] !== value) {
            api.store.dispatch(actions.setModAttribute(
              GAME_ID, mod.id, key, value));
            changed = true;
          }
        });
        const tags = [...new Set([].concat(attrs.referenceTag || [],
          attrs.referenceTags || []).filter(Boolean))];
        if (!tags.includes(member.tag)) {
          api.store.dispatch(actions.setModAttribute(
            GAME_ID, mod.id, 'referenceTags', [...tags, member.tag]));
          if (!attrs.referenceTag) {
            api.store.dispatch(actions.setModAttribute(
              GAME_ID, mod.id, 'referenceTag', member.tag));
          }
          changed = true;
        }
        if (changed) result.mods.push(mod.id);
      }
      // Tag the archive itself too: Vortex resolves a rule's
      // download by tag regardless of the download's game list,
      // so an already-downloaded pinned file is installed from
      // disk instead of downloaded again (routed downloads sit
      // under fallout34, the rule reference points at the source
      // game, so the plain download lookup misses them).
      Object.entries(downloads).forEach(([dlId, download]) => {
        if (!collectionDownloadMatch(member, download)) return;
        const info = download.modInfo || {};
        const tags = [...new Set([].concat(info.referenceTag || [],
          info.referenceTags || []).filter(Boolean))];
        if (tags.includes(member.tag)) return;
        const dispatchInfo = (key, value) => {
          if (typeof actions.setDownloadModInfo === 'function') {
            api.store.dispatch(actions.setDownloadModInfo(
              dlId, key, value));
          } else {
            api.store.dispatch({ type: 'SET_DOWNLOAD_MODINFO',
              payload: { id: dlId, key, value } });
          }
        };
        dispatchInfo('referenceTags', [...tags, member.tag]);
        if (!info.referenceTag) {
          dispatchInfo('referenceTag', member.tag);
        }
        result.downloads.push(dlId);
      });
    });
    if (result.mods.length || result.downloads.length) {
      log('info', 'fallout34: collection member identity stamped',
        { mods: result.mods, downloads: result.downloads });
    }
  } catch (err) {
    log('warn', 'fallout34: collection identity stamp failed', err);
  }
  return result;
}

// Vortex Collections detail reads installInstructions / author /
// revisionNumber from mod attributes; the Mods list comes from
// dependency rules the collections installer creates, not from
// collection.json. attributes.collection is NOT the manifest: in
// Vortex source it is a small config object
// ({ collectionConfig, installMode, includedTools, rule }).
// v0.4.4 stored the whole manifest there and the collection
// vanished from the Collections tab live. Never set it; clear any
// stale value left by v0.4.4 during refresh below.
function collectionAttributes(desc, dir) {
  const manifest = buildCollectionManifest(desc.version);
  return {
    name: desc.name,
    author: 'ShatterPro0f',
    // Detail 'Curated by' reads attributes.uploader, not author
    // (Vortex CollectionOverview.tsx, source-checked 2026-12-15).
    uploader: 'ShatterPro0f',
    // v0.6.5: locally generated, not a Nexus mod. Without a
    // source Vortex flags the row with a warning triangle in
    // the Version column (live screenshot); 'other' is the
    // native non-Nexus source and clears it. Version tracks
    // the extension version and refreshes on registration.
    source: 'other',
    version: EXTENSION_VERSION,
    editable: false,
    pictureUrl: path.join(dir, 'gameart.png'),
    shortDescription: 'Required + recommended mods for Fallout 34',
    description: manifest.info.description,
    installInstructions: manifest.info.installInstructions,
    f34Collection: true,
  };
}
// v0.5.10: Resume did nothing live. Source-checked (Vortex HEAD
// 87eb8e9): Collections resume -> resume-collection handler ->
// InstallDriver.start(), which silently returns when
// collection.archiveId === undefined (query/start/startImpl all
// gate on it; editable/revision/status do not). A locally
// generated collection mod created via create-mod carried no
// archiveId, so Resume was a dead button and every member had to
// be installed by hand. A synthetic archiveId with no download
// record would unblock the driver (downstream reads are
// optional-chained) but break Vortex's invariant that archiveId
// points at a real download, visibly (Downloads tab, removal,
// reinstall). Proper fix: generate the collection archive
// (collection.json + gameart.png) into the Fallout 34 downloads
// folder and register a REAL download record for it, then point
// the collection mod's top-level archiveId at that record.
//
// Registration route, source-checked: actions.addLocalDownload
// (download_management/actions/state.ts, "add a file that has
// been found on disk but where we weren't involved in the
// download") is exactly what Vortex itself dispatches for a
// local archive (postImport, download-folder watcher) and what
// the bundled mo-import / nmm-import extensions dispatch via
// vortex-api actions. Its reducer creates the native record
// shape { state:'finished', game:[gameId], localPath, size,
// received:size, fileTime, urls:[], modInfo:{} }.
// import-downloads was rejected: it copies/moves the file into
// the ACTIVE game's download folder, prompts "File exists /
// Replace" when the destination is already there, mints a fresh
// random download id every time (unstable archiveId), and posts
// a "File imported" notification -- none of which is idempotent
// refresh behaviour. start-download with a file:// URL would
// run the network downloader for a file already on disk.
// archiveId itself is a top-level IMod field; the supported
// setter is actions.setModArchiveId (mod_management/actions/
// mods.ts, SET_MOD_ARCHIVEID), the same action refreshMods uses
// to rebind a mod to its archive. Raw action-type dispatch is
// kept as fallback if an action creator is not exposed, the
// same pattern as setModEnabled below.
//
// Idempotence / stability: the zip is a deterministic stored
// (uncompressed) archive -- fixed entry timestamps, manifest
// bytes from collectionManifestJson -- rewritten only when its
// bytes actually change (extension update / runtime change).
// The download id is stable: an existing collection archiveId
// or download record for our archive file is adopted, then the
// persisted collectionDownloadId, then a fixed id. Re-registering
// with an unchanged archive dispatches nothing. Writing the zip
// into the downloads folder also trips Vortex's download-folder
// watcher, but it delays 1s and then looks the file up by name
// (findDownload), by which time our record exists, so no
// duplicate record is minted.
const COLLECTION_ARCHIVE_FILE = 'Fallout 34 Prerequisites.zip';
const COLLECTION_DOWNLOAD_ID = 'fallout34-prerequisites-collection';

let crc32Table = null;
function crc32(buffer) {
  if (!crc32Table) {
    crc32Table = [];
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) {
        c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      }
      crc32Table.push(c >>> 0);
    }
  }
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = crc32Table[(crc ^ buffer[i]) & 0xFF] ^ (crc >>> 8);
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}
// Minimal deterministic ZIP writer (STORE method, no compression,
// fixed 2020-01-01 entry timestamps): the collection archive is
// two small files and the extension ships no zip library.
// Identical inputs produce identical bytes, which is what makes
// "rewrite only when changed" below exact.
function buildStoredZip(entries) {
  const dosTime = 0;
  const dosDate = ((2020 - 1980) << 9) | (1 << 5) | 1;
  const locals = [];
  const centrals = [];
  let offset = 0;
  (entries || []).forEach((entry) => {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.isBuffer(entry.data)
      ? entry.data : Buffer.from(entry.data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 filenames
    local.writeUInt16LE(0, 8); // STORE
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  });
  const centralSize = centrals.reduce((sum, b) => sum + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE((entries || []).length, 8);
  end.writeUInt16LE((entries || []).length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}
function collectionArchiveBytes(desc) {
  const entries = [{
    name: 'collection.json',
    data: Buffer.from(collectionManifestJson(desc.version), 'utf8'),
  }];
  try {
    const img = path.join(__dirname, 'gameart.png');
    if (nodeFs.existsSync(img)) {
      entries.push({ name: 'gameart.png', data: nodeFs.readFileSync(img) });
    }
  } catch (err) { /* image best-effort, manifest is the archive */ }
  return buildStoredZip(entries);
}
function downloadsPath(api) {
  try {
    return selectors.downloadPathForGame(api.getState(), GAME_ID) || '';
  } catch (err) { return ''; }
}
// Dispatch a Vortex action through its creator when exposed,
// else as the raw redux-act shape { type, payload } the core
// reducers are registered under.
function dispatchVortexAction(api, actionName, type, payload, args) {
  if (actions && typeof actions[actionName] === 'function') {
    api.store.dispatch(actions[actionName](...args));
  } else {
    api.store.dispatch({ type, payload });
  }
}
function downloadRecords(api) {
  return (((api.getState().persistent || {}).downloads || {}).files) || {};
}
function isCollectionArchiveRecord(record) {
  return !!record
    && typeof record.localPath === 'string'
    && record.localPath.toLowerCase()
      === COLLECTION_ARCHIVE_FILE.toLowerCase()
    && downloadGamesOf(record).includes(GAME_ID);
}
// Stable download id for the generated archive: adopt the
// collection mod's existing archiveId when it already points at
// our archive, else any existing record for the archive file
// (e.g. minted by the download-folder watcher), else the id we
// persisted last time, else the fixed id. A candidate id whose
// record is some other file is never stolen.
function resolveCollectionDownloadId(api, existingMod) {
  const files = downloadRecords(api);
  const persisted = getPersistent(api).collectionDownloadId || '';
  const candidates = [
    existingMod && existingMod.archiveId,
    persisted,
    ...Object.keys(files).filter(
      (id) => isCollectionArchiveRecord(files[id])),
    COLLECTION_DOWNLOAD_ID,
  ].filter(Boolean);
  for (const id of candidates) {
    const record = files[id];
    if (!record || isCollectionArchiveRecord(record)) return id;
  }
  let suffix = 2;
  while (files[`${COLLECTION_DOWNLOAD_ID}-${suffix}`]
    && !isCollectionArchiveRecord(
      files[`${COLLECTION_DOWNLOAD_ID}-${suffix}`])) {
    suffix += 1;
  }
  return `${COLLECTION_DOWNLOAD_ID}-${suffix}`;
}
// Generate/refresh the collection archive in the Fallout 34
// downloads folder and make sure a real download record exists
// for it. Returns { archiveId, ... }; archiveId is '' when the
// downloads folder is unknown or the write fails, in which case
// collection registration continues without it (listing must
// never break) and the next registration retries.
function ensureCollectionArchive(api, desc, existingMod) {
  const dir = downloadsPath(api);
  if (!dir) return { archiveId: '', reason: 'no-download-path' };
  const archivePath = path.join(dir, COLLECTION_ARCHIVE_FILE);
  const bytes = collectionArchiveBytes(desc);
  let wroteArchive = false;
  try {
    nodeFs.mkdirSync(dir, { recursive: true });
    let current = null;
    try { current = nodeFs.readFileSync(archivePath); }
    catch (err) { /* first generation */ }
    if (!current || !current.equals(bytes)) {
      const tmp = path.join(dir, `.${COLLECTION_ARCHIVE_FILE}.tmp`);
      nodeFs.writeFileSync(tmp, bytes);
      nodeFs.renameSync(tmp, archivePath);
      wroteArchive = true;
    }
  } catch (err) {
    log('warn', 'fallout34: collection archive write failed', err);
    return { archiveId: '', reason: 'write-failed', archivePath };
  }
  const archiveId = resolveCollectionDownloadId(api, existingMod);
  const record = downloadRecords(api)[archiveId];
  let createdRecord = false;
  let refreshedRecord = false;
  if (!isCollectionArchiveRecord(record)
    || record.state !== 'finished') {
    // Missing, foreign, or unfinished record: (re)create it in
    // the native local-download shape. This replaces the record
    // wholesale (modInfo/installed reset), so both are restamped
    // below.
    dispatchVortexAction(api, 'addLocalDownload',
      'ADD_LOCAL_DOWNLOAD',
      { id: archiveId, game: GAME_ID,
        localPath: COLLECTION_ARCHIVE_FILE, fileSize: bytes.length },
      [archiveId, GAME_ID, COLLECTION_ARCHIVE_FILE, bytes.length]);
    createdRecord = true;
  } else if (record.size !== bytes.length
    || record.received !== bytes.length) {
    // Archive changed under a stable id (extension update /
    // runtime change): refresh size in place, keeping modInfo
    // and the installed link.
    dispatchVortexAction(api, 'downloadProgress',
      'DOWNLOAD_PROGRESS',
      { id: archiveId, received: bytes.length,
        total: bytes.length, urls: undefined },
      [archiveId, bytes.length, bytes.length, undefined]);
    refreshedRecord = true;
  }
  // Readable Downloads row + installed link, stamped only when
  // missing/different so an unchanged registration is a no-op.
  const fresh = downloadRecords(api)[archiveId] || {};
  const modInfo = fresh.modInfo || {};
  [['name', COLLECTION_NAME], ['game', GAME_ID]].forEach(([k, v]) => {
    if (modInfo[k] !== v) {
      dispatchVortexAction(api, 'setDownloadModInfo',
        'SET_DOWNLOAD_MODINFO',
        { id: archiveId, key: k, value: v }, [archiveId, k, v]);
    }
  });
  const installed = fresh.installed || {};
  if (installed.gameId !== GAME_ID || installed.modId !== desc.modId) {
    dispatchVortexAction(api, 'setDownloadInstalled',
      'SET_DOWNLOAD_INSTALLED',
      { id: archiveId, gameId: GAME_ID, modId: desc.modId },
      [archiveId, GAME_ID, desc.modId]);
  }
  if (getPersistent(api).collectionDownloadId !== archiveId) {
    setPersistent(api, 'collectionDownloadId', archiveId);
  }
  return {
    archiveId, archivePath, fileName: COLLECTION_ARCHIVE_FILE,
    size: bytes.length, wroteArchive, createdRecord, refreshedRecord,
  };
}

// Register (or refresh) the generated collection for a profile.
// Idempotent: manifest rewritten only when content changes; mod
// created once; disabled only on first registration per profile so a
// user-installed collection is never fought. Returns a status object.
async function ensureOneCollection(api, profile, desc, settings, fo4Version) {
  const staging = stagingPath(api);
  if (!staging) return { registered: false, reason: 'no-staging' };
  const dir = path.join(staging, desc.modId);
  const manifestPath = path.join(dir, 'collection.json');
  const json = collectionManifestJson(desc.version);
  let wrote = false;
  try {
    nodeFs.mkdirSync(dir, { recursive: true });
    let current = '';
    try { current = nodeFs.readFileSync(manifestPath, 'utf8'); }
    catch (err) { /* first generation */ }
    // Force rewrite every registration: stale .4.0 manifest must
    // never survive an extension update.
    nodeFs.writeFileSync(manifestPath, json);
    wrote = current !== json;
    // Collection image: same art as the managed game, 16:9
    // (gameart.png 640x360). Copied beside collection.json;
    // pictureUrl attribute points at it for the tile/detail.
    try {
      const imgSrc = path.join(__dirname, 'gameart.png');
      const imgDst = path.join(dir, 'gameart.png');
      if (nodeFs.existsSync(imgSrc)
        && (!nodeFs.existsSync(imgDst)
          || nodeFs.statSync(imgDst).size
            !== nodeFs.statSync(imgSrc).size)) {
        nodeFs.copyFileSync(imgSrc, imgDst);
      }
    } catch (err) { /* image best-effort */ }
  } catch (err) {
    log('warn', 'fallout34: collection manifest write failed', err);
    return { registered: false, reason: 'write-failed' };
  }
  const mods = (((api.getState().persistent || {}).mods || {})[GAME_ID]) || {};
  // v0.5.10: real collection archive + download record, and the
  // mod's archiveId pointing at it -- without archiveId the
  // Collections Resume button silently does nothing
  // (InstallDriver.start gate). Repairs collections registered
  // by earlier versions, which have no archiveId at all. Failure
  // here never blocks registration/listing; it retries next time.
  let archive = { archiveId: '' };
  try {
    archive = ensureCollectionArchive(api, desc, mods[desc.modId]);
  } catch (err) {
    log('warn', 'fallout34: collection archive registration failed', err);
  }
  const archiveId = archive.archiveId || '';
  let created = false;
  if (!mods[desc.modId]) {
    try {
      await emitAsync(api, 'create-mod', GAME_ID, {
        id: desc.modId,
        state: 'installed',
        type: 'collection',
        installationPath: desc.modId,
        ...(archiveId ? { archiveId } : {}),
        attributes: { ...collectionAttributes(desc, dir),
          installTime: new Date().toISOString() },
      });
      created = true;
    } catch (err) {
      log('warn', 'fallout34: collection create-mod failed', err);
      return { registered: false, reason: 'create-failed', wrote, archiveId };
    }
  } else {
    if (archiveId && mods[desc.modId].archiveId !== archiveId) {
      try {
        dispatchVortexAction(api, 'setModArchiveId',
          'SET_MOD_ARCHIVEID',
          { gameId: GAME_ID, modId: desc.modId, archiveId },
          [GAME_ID, desc.modId, archiveId]);
        log('info', 'fallout34: collection archiveId repaired',
          { modId: desc.modId, archiveId });
      } catch (err) {
        log('warn', 'fallout34: collection archiveId repair failed',
          { modId: desc.modId, archiveId, err: String(err) });
      }
    }
    if (actions && typeof actions.setModAttribute === 'function') {
      const attrs = mods[desc.modId].attributes || {};
      // Clear the wrong-shaped v0.4.4 manifest attribute first;
      // it hid the collection from the Collections tab.
      if (attrs.collection !== undefined
        && attrs.collection
        && (attrs.collection.mods || attrs.collection.info)) {
        try {
          api.store.dispatch(actions.setModAttribute(
            GAME_ID, desc.modId, 'collection', undefined));
          log('info',
            'fallout34: cleared stale collection attribute',
            desc.modId);
        } catch (err) {
          log('warn',
            'fallout34: clearing stale collection attribute failed',
            err);
        }
      }
      // v0.4.6: revisionNumber without collectionSlug/revisionId
      // makes StartPage.updateSorted call getRevisionInfo(undefined,
      // undefined, 1); its rejection empties the whole Added list
      // (live .4.5: mod present disabled, Collections tab empty).
      // Local generated collections carry NO revision attributes.
      ['revisionNumber', 'revisionId', 'collectionSlug',
        'collectionId'].forEach((k) => {
        if (attrs[k] !== undefined) {
          try {
            api.store.dispatch(actions.setModAttribute(
              GAME_ID, desc.modId, k, undefined));
          } catch (err) { /* repair best-effort */ }
        }
      });
      if (!attrs.installTime) {
        try {
          api.store.dispatch(actions.setModAttribute(
            GAME_ID, desc.modId, 'installTime',
            new Date().toISOString()));
        } catch (err) { /* best-effort */ }
      }
      const wanted = collectionAttributes(desc, dir);
      Object.entries(wanted).forEach(([k, v]) => {
        if (JSON.stringify(attrs[k]) !== JSON.stringify(v)) {
          try {
            api.store.dispatch(actions.setModAttribute(
              GAME_ID, desc.modId, k, v));
          } catch (err) {
            log('warn',
              'fallout34: collection attribute refresh failed',
              { modId: desc.modId, attribute: k, err: String(err) });
          }
        }
      });
    }
    if (actions && typeof actions.setModState === 'function'
      && mods[desc.modId].state !== 'installed') {
      try {
        api.store.dispatch(actions.setModState(
          GAME_ID, desc.modId, 'installed'));
      } catch (err) { /* state repair best-effort */ }
    }
    if (actions && typeof actions.setModType === 'function'
      && mods[desc.modId].type !== 'collection') {
    try {
        api.store.dispatch(actions.setModType(
          GAME_ID, desc.modId, 'collection'));
      } catch (err) { /* type repair best-effort */ }
    }
  }
  // Dependency rules sync (detail Mods list). Dedupe by tag;
  // remove stale f34-collection rules no longer in manifest.
  if (actions && typeof actions.addModRule === 'function') {
    try {
      const fresh = (((api.getState().persistent || {}).mods || {})[GAME_ID]
        || {})[desc.modId] || {};
      const existing = Array.isArray(fresh.rules) ? fresh.rules : [];
      const wantedRules = collectionRules(desc);
      const wantedTags = new Set(wantedRules.map((r) => r.reference.tag));
      if (typeof actions.removeModRule === 'function') {
        existing.filter((r) => r && r.reference
          && typeof r.reference.tag === 'string'
          && r.reference.tag.startsWith('f34-collection-')
          && !wantedTags.has(r.reference.tag))
          .forEach((r) => {
            try {
              api.store.dispatch(actions.removeModRule(
                GAME_ID, desc.modId, r));
            } catch (err) { /* stale rule removal best-effort */ }
          });
      }
      // Replace changed rules, not just add missing: a stale rule
      // keeps its old type forever otherwise (e.g. the v0.6.12-
      // v0.6.14 requires rules would keep recommended mods
      // labelled Required). Preserve fields Vortex itself
      // writes onto rules (extra.fileName from augmentRules)
      // and never churn an unchanged rule: replacing rules
      // wholesale mid-install is what made the optional-mods
      // prompt freeze and return (live AE setup), because
      // InstallDriver.installRecommended persists ignored:false
      // on the rule when "Install optional mods" is clicked and
      // a sync that wiped it resurrected the skip. v0.6.16
      // native flow: ignored:true (user chose No Thanks, or
      // Vortex skipped undecided optionals for this session)
      // is preserved. A stale ignored:false left by v0.6.15's
      // auto-selection is reset to ignored:true (deselected)
      // here at registration, NOT cleared to undecided:
      // v0.6.16 cleared it and live AE setup still queued the
      // recommended mods' free-user download prompts (17-23
      // of 23) before the collection-complete popup, because
      // a resumed/paused session keeps its earlier selection
      // and the dependency gather includes every recommends
      // rule that is not ignored. Deselected is the only
      // state the gather reliably excludes; the native popup
      // still lists every recommends rule with no installed
      // mod and Install optional mods re-selects them
      // (ignored:false). Fresh rules stay undecided (status
      // Not installed); only a previously selected rule reads
      // Ignored until the popup. A session already paused
      // with optionals queued must be cancelled and resumed
      // fresh for this to take effect.
      // v0.6.20 (source-checked against Vortex InstallDriver):
      // a Resume keeps the earlier optional selection
      // (isResume skips the fresh-install reset), and the
      // driver's poll queues every selected optional during
      // the REQUIRED phase -- that is why live AE setup
      // prompted REACTOR..Weather Synergy (17-23 of 23)
      // BEFORE the collection-complete popup, and skipping
      // those prompts left paused download records that then
      // wedged the popup's Install optional mods click
      // (session status 'downloading' is neither 'pending'
      // for driveSelectedOptionals nor 'downloaded' for the
      // optional phase, so nothing ever installed and the
      // popup looped). The v0.6.18 one-time migration could
      // not fix a selection persisted after it ran. Standing
      // rule instead: at registration (game/profile
      // activation, before any Resume) reset a persisted
      // selection to deselected UNLESS this collection has
      // an active install session right now -- during a live
      // session ignored:false is the user's popup click and
      // is preserved untouched. With no session, the next
      // Resume installs required mods only, then Vortex's
      // native popup asks about the optional mods again.
      const activeSession = (((api.getState() || {}).session || {})
        .collections || {}).activeSession;
      const resetStaleSelection = !(activeSession
        && activeSession.collectionId === desc.modId);
      const byTag = new Map(existing
        .filter((r) => r && r.reference && r.reference.tag)
        .map((r) => [r.reference.tag, r]));
      wantedRules.forEach((r) => {
        const cur = byTag.get(r.reference.tag);
        let wanted = r;
        if (cur) {
          wanted = mergeRulePreservingVortexFields(cur, r);
          delete wanted.extra.groupLabel;
          if (cur.ignored === true) wanted.ignored = true;
          else if (cur.ignored === false
            && wanted.type === 'recommends'
            && resetStaleSelection) wanted.ignored = true;
          else if (cur.ignored === false) wanted.ignored = false;
          else delete wanted.ignored;
        }
        if (cur && JSON.stringify(cur) === JSON.stringify(wanted)) return;
        if (cur && typeof actions.removeModRule === 'function') {
          try {
            api.store.dispatch(actions.removeModRule(
              GAME_ID, desc.modId, cur));
          } catch (err) { /* replace best-effort */ }
        }
        api.store.dispatch(actions.addModRule(GAME_ID, desc.modId, wanted));
      });
    } catch (err) {
      log('warn', 'fallout34: collection rules sync failed', err);
    }
  }
  // v0.6.4: stamp collection identity onto exact installed
  // members/archives so Resume enables/reuses them instead of
  // re-downloading duplicate variants. Silent, no popup.
  stampCollectionMemberIdentity(api, desc);
  const targetProfile = profile || activeFallout34Profile(api);
  let disabled = false;
  if (targetProfile && targetProfile.gameId === GAME_ID) {
    const persistent = getPersistent(api);
    const seen = persistent.collectionRegisteredProfiles || {};
    const seenKey = targetProfile.id;
    if (!seen[seenKey]) {
      if (actions && typeof actions.setModEnabled === 'function') {
        api.store.dispatch(actions.setModEnabled(
          targetProfile.id, desc.modId, false));
      } else {
        api.store.dispatch({
          type: 'SET_MOD_ENABLED',
          payload: {
            profileId: targetProfile.id,
            modId: desc.modId, enabled: false,
          },
        });
      }
      setPersistent(api, 'collectionRegisteredProfiles',
        { ...seen, [seenKey]: EXTENSION_VERSION });
      disabled = true;
    }
  }
  logOptionalSelection(api, 'registration');
  log('info', 'fallout34: collection registered',
    { profile: targetProfile ? targetProfile.id : '', wrote, created,
      disabled, archiveId,
      archiveWrote: !!archive.wroteArchive,
      downloadCreated: !!archive.createdRecord });
  return { registered: true, wrote, created, disabled, archiveId,
    archiveWrote: !!archive.wroteArchive,
    downloadCreated: !!archive.createdRecord,
    downloadRefreshed: !!archive.refreshedRecord };
}

// v0.5.0 cleanup: remove the v0.4.3-v0.4.16 OG/NG/AE testing
// collection mods, their generated staging folders, their
// per-profile registration records, and the retired testing
// toggle setting. Only exact legacy ids recognisably ours
// (collection type or f34Collection attribute) are touched; a
// staging folder is deleted only when it holds nothing but the
// files we generated (collection.json / gameart.png). The mods
// those collections referenced are never touched. Idempotent.
function removeLegacyTestingCollections(api) {
  const removed = [];
  try {
    const mods = (((api.getState().persistent || {}).mods || {})[GAME_ID]) || {};
    const staging = stagingPath(api);
    LEGACY_TESTING_COLLECTION_MOD_IDS.forEach((modId) => {
      const mod = mods[modId];
      if (!mod) return;
      const attrs = mod.attributes || {};
      if (mod.type !== 'collection' && !attrs.f34Collection) return;
      try {
        if (actions && typeof actions.removeMod === 'function') {
          api.store.dispatch(actions.removeMod(GAME_ID, modId));
        } else if (api.events && typeof api.events.emit === 'function') {
          // Documented Vortex event (EVENTS.md): remove-mod(gameId, modId).
          api.events.emit('remove-mod', GAME_ID, modId, (err) => {
            if (err) log('warn', 'fallout34: remove-mod failed',
              { modId, err: String(err) });
          });
        } else {
          return;
        }
      } catch (err) {
        log('warn', 'fallout34: legacy testing collection removal failed',
          { modId, err: String(err) });
        return;
      }
      removed.push(modId);
      if (staging) {
        const dir = path.join(staging, modId);
        try {
          const entries = nodeFs.readdirSync(dir);
          if (entries.every((e) => e === 'collection.json'
            || e === 'gameart.png')) {
            nodeFs.rmSync(dir, { recursive: true, force: true });
          }
        } catch (err) { /* Vortex may own cleanup */ }
      }
    });
    if (removed.length) {
      log('info', 'fallout34: removed legacy testing collections', removed);
    }
    // Registration records for testing collections were keyed
    // "<profileId>:<modId>"; the single collection uses the bare
    // profile id, which is kept.
    const persistent = getPersistent(api);
    const seen = persistent.collectionRegisteredProfiles || {};
    const kept = {};
    let pruned = false;
    Object.entries(seen).forEach(([k, v]) => {
      if (LEGACY_TESTING_COLLECTION_MOD_IDS.some(
        (id) => k.endsWith(`:${id}`))) {
        pruned = true;
      } else {
        kept[k] = v;
      }
    });
    if (pruned) {
      setPersistent(api, 'collectionRegisteredProfiles', kept);
    }
    // Retired toggle: clear any stored value so it cannot linger.
    const stored = (((api.getState().settings || {})[GAME_ID]) || {});
    if (stored.showAllRuntimeCollections !== undefined) {
      setSetting(api, 'showAllRuntimeCollections', undefined);
    }
  } catch (err) {
    log('warn', 'fallout34: legacy testing collection cleanup failed', err);
  }
  return removed;
}

async function ensureCollectionRegistration(api, profile) {
  // Managed status derives from profiles: with no Fallout 34
  // profile the game is unmanaged (e.g. just uninstalled), and
  // registering would resurrect the collection mod + staging
  // manifest into the clean state. Fresh setup always creates a
  // profile first, so this never blocks a real setup.
  const profiles = (((api.getState().persistent || {}).profiles)
    || {});
  const managed = (profile && profile.gameId === GAME_ID)
    || Object.values(profiles)
      .some((prof) => prof && prof.gameId === GAME_ID);
  if (!managed) return { registered: false, reason: 'not-managed' };
  removeLegacyTestingCollections(api);
  const settings = getSettings(api);
  const fo4Version = getFo4Version(settings.dedicatedFo4Path);
  return ensureOneCollection(
    api, profile, collectionDescriptor(fo4Version), settings, fo4Version);
}

function catalogEvidenceMatch(entry, evidencePlugins) {
  const patterns = (entry && entry.evidence) || [];
  if (!patterns.length) return '';
  for (const name of evidencePlugins || []) {
    if (patterns.some((pat) => globMatches(pat, name))) return name;
  }
  return '';
}
function buildCatalogEntries(catalog, installedByModId, sectionLabel,
  evidencePlugins) {
  return (catalog || []).map((m) => {
    const map = installedByModId || {};
    const inst = m.modId
      ? (map[`${m.domain}:${m.modId}`] || map[m.modId]) : null;
    const evidence = catalogEvidenceMatch(m, evidencePlugins);
    const present = !!((inst && inst.enabled) || evidence);
    return {
      key: m.key, name: m.name, kind: 'catalog', optional: true,
      missing: false,
      state: present ? 'present' : 'not-installed',
      statusLabel: present ? 'Present' : 'Optional',
      requiredBy: sectionLabel,
      version: m.pinnedVersion ? `${m.pinnedVersion} only` : 'latest',
      url: m.modId
        ? `${nexusModUrl(m.domain, m.modId)}?tab=files`
        : (m.url || COBALT_OPTIONAL_URL),
      fileHint: '', note: m.note || '',
      detail: evidence && !(inst && inst.enabled)
        ? `Detected from ${evidence} in the Fallout 34 install.`
        : '',
      evidencePlugin: evidence || '',
    };
  });
}
function catalogInstalledByModId(api) {
  const mods = (((api.getState().persistent || {}).mods || {})[GAME_ID]) || {};
  const profile = activeFallout34Profile(api);
  const modState = (profile && profile.modState) || {};
  const out = {};
  Object.values(mods).forEach((mod) => {
    if (!mod || mod.id === BASE_MOD_ID) return;
    if (!Object.prototype.hasOwnProperty.call(modState, mod.id)) return;
    const attrs = mod.attributes || {};
    const modId = Number(attrs.modId);
    if (!modId) return;
    const domain = String(attrs.downloadGame || attrs.domainName
      || { fallout3: 'fallout3', newvegas: 'newvegas',
        fallout4: 'fallout4' }[attrs.f34Origin] || '');
    const rec = {
      enabled: !!(modState[mod.id] && modState[mod.id].enabled),
      version: String(attrs.version || attrs.modVersion || ''),
    };
    if (domain) out[`${domain}:${modId}`] = rec;
    else out[modId] = rec;
  });
  return out;
}
// Plugin filenames that can prove an optional/community entry is
// already present: base mod staging (installer options land
// there), dedicated Data (deployed), and every enabled profile
// mod's staging root (converted plugins, FO4-native plugins).
// Top level only; failures are evidence-only and ignored.
function catalogEvidencePluginNames(api) {
  const names = new Set();
  const addDir = (dir) => {
    if (!dir) return;
    let entries = [];
    try { entries = nodeFs.readdirSync(dir); } catch (err) { return; }
    entries.forEach((name) => {
      if (/\.(esp|esm|esl)$/i.test(name)) names.add(name);
    });
  };
  try {
    const settings = getSettings(api);
    const staging = stagingPath(api);
    if (staging) {
      addDir(path.join(staging, BASE_MOD_ID));
      addDir(path.join(staging, 'Fallout 34'));
      const mods = (((api.getState().persistent || {}).mods || {})[GAME_ID]) || {};
      const profile = activeFallout34Profile(api);
      const modState = (profile && profile.modState) || {};
      Object.values(mods).forEach((mod) => {
        if (!mod || mod.id === BASE_MOD_ID) return;
        if (!(modState[mod.id] && modState[mod.id].enabled)) return;
        addDir(path.join(staging, mod.id));
      });
    }
    if (settings.dedicatedFo4Path) {
      addDir(path.join(settings.dedicatedFo4Path, 'Data'));
    }
  } catch (err) {
    log('warn', 'fallout34: catalog evidence scan failed', err);
  }
  return [...names];
}
// Optional / recommended mods (v0.3.39): shown under Prerequisites
// but NEVER blocking — not in dependencyEntries, the conversion
// gate, missing-prerequisite notifications, or Play checks.
// NVSS evidence (installer 0.9.213 community plugin manifest
// payload/community_plugins/nvss_patch/f34plugin.json): NVSS is a
// Fallout 4 mod (Classic NV Skill System, Nexus fallout4 89337),
// not a New Vegas mod and nothing is converted. The Fallout 34
// patch is a community plugin (Plugin.nvss_patch, default OFF)
// built by the installer at conversion time into F34_NVSS.esp; it
// is not present unless that option was selected, and the mod
// converter never applies it. Adding it later needs no full
// reconvert: install NVSS + its needs, tick "NVSS patch" under
// Optional components, then re-apply optional components
// (installer --options-only, no conversion). Version pinned to
// exactly 2.25 (installer notice + 0.9.195 release notes: older
// or newer breaks the game slowly; saves self-repair on 2.25).
// No file_id is pinned (unverified) — Fix opens the files tab.
const COMMUNITY_SUPPORTED_MODS = [
  {
    key: 'nvss', name: 'Classic NV Skill System (NVSS)',
    modIds: [89337], domain: 'fallout4', pinnedVersion: '2.25',
    plugin: 'Classic Skill System.esp', patchPlugin: 'F34_NVSS.esp',
    optionId: 'Plugin.nvss_patch',
    needs: [
      { name: 'Garden of Eden Papyrus Script Extender', modId: 74160 },
      { name: 'RobCo Patcher', modId: 69798 },
      { name: 'Runtime Database (RobCo Patcher needs it)', modId: 108394 },
      { name: 'Perk Conditions Framework', modId: 109515 },
      { name: 'LevelUpMenuEx (already a prerequisite)', modId: 28822 },
    ],
  },
];
// Proven Fallout 3 rows from the community conversion spreadsheet
// (full structured copy: COMMUNITY-MODS.md; source:
// https://docs.google.com/spreadsheets/d/19KZxvdAAQ-u3bdwpHom1uUzdIMuByr_BqFWrzwG6fIY/export?format=csv&gid=0
// — the sheet carries no last-updated date). Included ONLY where
// the sheet records Mod convert = X and Verified in game = X with
// no warning comment (do-not-install / broken / error / crash /
// CTD / doesn't-work / unable / visual-bugs / only-works-with-
// full-convert). Game-convert-only rows are excluded: this
// extension converts installed mods with the mod converter, so
// only mod-convert evidence proves that route. 54 of 204 sheet
// rows qualify; deduped by modId. No file_id is pinned for any
// row (unverified) — Install opens the Nexus files tab. These
// render through buildCatalogEntries, merged after the NVSS row
// above; like NVSS they never block conversion or Play.
const COMMUNITY_SUPPORTED_FO3_MODS = [
  { key: 'fo3-19864', name: 'FO3 Flora Overhaul', domain: 'fallout3', modId: 19864, note: 'Fallout 3 · Texture overall · mod-converted, verified in game' },
  { key: 'fo3-27730', name: 'Vurt\'s Animated Flora Overhaul', domain: 'fallout3', modId: 27730, note: 'Fallout 3 · Texture overall · mod-converted, verified in game' },
  { key: 'fo3-12056', name: 'NMCs_Texture_Pack_for_FO3', domain: 'fallout3', modId: 12056, note: 'Fallout 3 · Texture overall · mod-converted, verified in game' },
  { key: 'fo3-18101', name: 'MGs Neat Clutter', domain: 'fallout3', modId: 18101, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-19949', name: 'Precision Collision - Clutter', domain: 'fallout3', modId: 19949, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-23943', name: '4K Capital Wastescape', domain: 'fallout3', modId: 23943, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-19361', name: 'Decorative items', domain: 'fallout3', modId: 19361, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-22323', name: '6IXES Clutter Texture Pack', domain: 'fallout3', modId: 22323, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-21946', name: 'Collision Meshes', domain: 'fallout3', modId: 21946, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-23022', name: 'Zeta Clutter Items', domain: 'fallout3', modId: 23022, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-4157', name: 'Typewritter', domain: 'fallout3', modId: 4157, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-6894', name: 'Retextured Clutter Collection', domain: 'fallout3', modId: 6894, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-11922', name: 'Violin Retextured', domain: 'fallout3', modId: 11922, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-12378', name: 'Bobbleheads Retextured', domain: 'fallout3', modId: 12378, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-13036', name: 'Schematics', domain: 'fallout3', modId: 13036, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-15704', name: 'Detailed Collisions', domain: 'fallout3', modId: 15704, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-22904', name: 'Coffee Maker Retextured and improved', domain: 'fallout3', modId: 22904, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-24550', name: 'The Divine Bomb of Atom', domain: 'fallout3', modId: 24550, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-24551', name: 'High Quality Metal Barrels', domain: 'fallout3', modId: 24551, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-24702', name: 'Vault Meshes Vanilla Improved', domain: 'fallout3', modId: 24702, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-25893', name: 'Fallout 3 Billboards HD', domain: 'fallout3', modId: 25893, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-25907', name: 'Posters HD', domain: 'fallout3', modId: 25907, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-25924', name: 'FO3 Graffiti Redone', domain: 'fallout3', modId: 25924, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-26826', name: 'Suburban Furniture HD Collection', domain: 'fallout3', modId: 26826, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-26968', name: 'Fire Barrels', domain: 'fallout3', modId: 26968, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-27324', name: 'Sandbag', domain: 'fallout3', modId: 27324, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-27330', name: 'Clutter Collection', domain: 'fallout3', modId: 27330, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-27339', name: 'All Fridges', domain: 'fallout3', modId: 27339, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-27344', name: 'Bearly Hurts - HD Bear Traps', domain: 'fallout3', modId: 27344, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-27389', name: 'Improved Paintings', domain: 'fallout3', modId: 27389, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-21210', name: 'Pickable and placeable ashtray with cigar', domain: 'fallout3', modId: 21210, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-20436', name: 'Smaller Holotapes', domain: 'fallout3', modId: 20436, note: 'Fallout 3 · World Textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-24546', name: 'Vanilla Hair Retextured', domain: 'fallout3', modId: 24546, note: 'Fallout 3 · NPCs textures and meshes · mod-converted, verified in game' },
  { key: 'fo3-27783', name: 'Bounty System', domain: 'fallout3', modId: 27783, evidence: ['Bounty System*_F34.esp'], note: 'Fallout 3 · Content · mod-converted, verified in game' },
  { key: 'fo3-27527', name: 'Outcasts - Infinitum', domain: 'fallout3', modId: 27527, note: 'Fallout 3 · Content · mod-converted, verified in game' },
  { key: 'fo3-27530', name: 'Reilly\'s rangers - Infinitum', domain: 'fallout3', modId: 27530, note: 'Fallout 3 · Content · mod-converted, verified in game' },
  { key: 'fo3-27521', name: 'Brotherhood of Steel - Infinitum', domain: 'fallout3', modId: 27521, note: 'Fallout 3 · Content · mod-converted, verified in game' },
  { key: 'fo3-27772', name: 'Rivet City Waterfront', domain: 'fallout3', modId: 27772, note: 'Fallout 3 · Content · mod-converted, verified in game' },
  { key: 'fo3-24352', name: 'Installation 101', domain: 'fallout3', modId: 24352, note: 'Fallout 3 · Content · mod-converted, verified in game' },
  { key: 'fo3-24351', name: 'Jin\'s Revenge', domain: 'fallout3', modId: 24351, note: 'Fallout 3 · Content · mod-converted, verified in game' },
  { key: 'fo3-19249', name: 'Early Enclave', domain: 'fallout3', modId: 19249, note: 'Fallout 3 · Content · mod-converted, verified in game' },
  { key: 'fo3-19253', name: 'Enhanced Enclave Encampments', domain: 'fallout3', modId: 19253, note: 'Fallout 3 · Content · mod-converted, verified in game' },
  { key: 'fo3-19433', name: 'Vault 691', domain: 'fallout3', modId: 19433, note: 'Fallout 3 · Content · mod-converted, verified in game' },
  { key: 'fo3-25713', name: 'Mole Rat Raider Race Improved', domain: 'fallout3', modId: 25713, note: 'Fallout 3 · Immersion · mod-converted, verified in game' },
  { key: 'fo3-25746', name: 'Shanty Arefu', domain: 'fallout3', modId: 25746, note: 'Fallout 3 · Immersion · mod-converted, verified in game' },
  { key: 'fo3-24152', name: 'Army Trucks Overhaul', domain: 'fallout3', modId: 24152, note: 'Fallout 3 · Immersion · mod-converted, verified in game' },
  { key: 'fo3-24161', name: 'Megaton - Beyond the Walls', domain: 'fallout3', modId: 24161, note: 'Fallout 3 · Immersion · mod-converted, verified in game' },
  { key: 'fo3-24144', name: 'Floating Fix', domain: 'fallout3', modId: 24144, note: 'Fallout 3 · Immersion · mod-converted, verified in game' },
  { key: 'fo3-24163', name: 'Ships of the sea', domain: 'fallout3', modId: 24163, note: 'Fallout 3 · Immersion · mod-converted, verified in game' },
  { key: 'fo3-5253', name: 'Delay DLC', domain: 'fallout3', modId: 5253, note: 'Fallout 3 · Immersion · mod-converted, verified in game' },
  { key: 'fo3-27060', name: 'Paradise Falls Expanded', domain: 'fallout3', modId: 27060, note: 'Fallout 3 · Immersion · mod-converted, verified in game' },
  { key: 'fo3-27314', name: 'Living Canterburry Commons', domain: 'fallout3', modId: 27314, note: 'Fallout 3 · Immersion · mod-converted, verified in game' },
  { key: 'fo3-27833', name: 'Capital Skyline', domain: 'fallout3', modId: 27833, note: 'Fallout 3 · Immersion · mod-converted, verified in game' },
  { key: 'fo3-25267', name: 'The Megaton Walkway', domain: 'fallout3', modId: 25267, note: 'Fallout 3 · Immersion · mod-converted, verified in game' },
];
function nvssGuidance(patchPresent) {
  return 'Optional — never blocks conversion or Play. Use version '
    + '2.25 only; older or newer breaks the game slowly (saves '
    + 'self-repair once 2.25 is installed). Also install its '
    + 'needs: Garden of Eden Papyrus Script Extender (74160), '
    + 'RobCo Patcher (69798), Runtime Database (108394), Perk '
    + 'Conditions Framework (109515); LevelUpMenuEx is already a '
    + 'prerequisite. The Fallout 34 patch (F34_NVSS.esp) is built '
    + 'by the installer only — installing NVSS alone does not add '
    + 'it, and mod conversion does not apply it. '
    + (patchPresent
      ? 'Patch plugin detected in the dedicated copy / base mod.'
      : 'No patch plugin detected: tick "NVSS patch" under '
        + 'Optional components on this tab (Fix opens it), then '
        + '"Apply optional '
        + 'components" — that re-applies installer options '
        + '(--options-only) with no full reconvert.');
}
// Pure optional-row builder. input: { installed, enabled, version,
// patchPresent } for the NVSS entry. missing is always false.
function buildOptionalEntries(input) {
  const o = input || {};
  return COMMUNITY_SUPPORTED_MODS.map((m) => {
    const version = String(o.version || '').trim();
    const wrongVersion = !!o.installed && !!version
      && version !== m.pinnedVersion;
    let state; let statusLabel;
    if (!o.installed) { state = 'not-installed'; statusLabel = 'Optional'; }
    else if (wrongVersion) { state = 'wrong-version'; statusLabel = 'Wrong version'; }
    else if (!o.enabled) { state = 'disabled'; statusLabel = 'Disabled'; }
    else if (!o.patchPresent) { state = 'present-no-patch'; statusLabel = 'Patch not applied'; }
    else { state = 'present'; statusLabel = 'Present'; }
    return {
      key: m.key, name: m.name, kind: 'optional', optional: true,
      missing: false, state, statusLabel,
      requiredBy: 'Community Supported Mods',
      version: `${m.pinnedVersion} only`
        + (version ? ` (installed: ${version})` : ''),
      url: `${nexusModUrl(m.domain, m.modIds[0])}?tab=files`,
      fileHint: `the ${m.pinnedVersion} file on the files tab`,
      note: '', detail: nvssGuidance(!!o.patchPresent),
      // v0.6.25: Patch not applied is fixed in Optional
      // components (installer option), not on the mod page.
      // Install (not-installed) and wrong-version keep the
      // Nexus files-tab link.
      fixTarget: state === 'present-no-patch'
        ? 'optional-components' : '',
      patchPresent: !!o.patchPresent, wrongVersion,
    };
  });
}
function optionalEntries(api) {
  try {
    const settings = getSettings(api);
    const mods = (((api.getState().persistent || {}).mods || {})[GAME_ID]) || {};
    const profile = activeFallout34Profile(api);
    const modState = (profile && profile.modState) || {};
    let installed = false; let enabled = false; let version = '';
    Object.values(mods).forEach((mod) => {
      if (!mod || mod.id === BASE_MOD_ID) return;
      const attrs = mod.attributes || {};
      if (!COMMUNITY_SUPPORTED_MODS[0].modIds.includes(Number(attrs.modId))) return;
      if (!Object.prototype.hasOwnProperty.call(modState, mod.id)) return;
      installed = true;
      if (modState[mod.id] && modState[mod.id].enabled) enabled = true;
      version = String(attrs.version || attrs.modVersion || version || '');
    });
    if (!installed
      && catalogEvidenceMatch(
        { evidence: [COMMUNITY_SUPPORTED_MODS[0].plugin] },
        catalogEvidencePluginNames(api))) {
      installed = true; enabled = true;
    }
    let patchPresent = false;
    const candidates = [];
    if (settings.dedicatedFo4Path) {
      candidates.push(path.join(settings.dedicatedFo4Path, 'Data', 'F34_NVSS.esp'));
    }
    try {
      const staging = stagingPath(api);
      if (staging) {
        candidates.push(path.join(staging, BASE_MOD_ID, 'F34_NVSS.esp'));
        candidates.push(path.join(staging, 'Fallout 34', 'F34_NVSS.esp'));
      }
    } catch (err) { /* evidence only */ }
    patchPresent = candidates.some((f) => {
      try { return nodeFs.existsSync(f); } catch (err) { return false; }
    });
    return buildOptionalEntries({ installed, enabled, version, patchPresent });
  } catch (err) {
    log('warn', 'fallout34: optionalEntries failed', err);
    return buildOptionalEntries({});
  }
}
// Re-apply installer optional components without reconverting
// (installer --options-only). This is how a community-plugin
// patch such as NVSS is added after the base conversion.
// v0.3.43: Apply must respect ticked + already-installed state.
// Pure planner (harness): selected = ticked ids, installed = ids with
// evidence present. Only ticked-not-installed run.
// v0.3.46 (live): installed components are shown ticked automatically
// (evidence/applied list), so the user never searches for which of
// the installed ones to tick. Effective ticked set = user-ticked
// union installed, in catalog order, unknown ids dropped. Display
// and Apply both use it; Apply still skips installed, so ticking by
// detection never re-applies anything. Unticking an installed
// component is not offered: --options-only cannot remove one, so
// installed rows render ticked + disabled with guidance
// (v0.6.1: no ticked/installed descriptor beside the section
// title or component names; installed components are part of
// the base conversion and apply to every profile).
function effectiveOptionalSelection(selected, installed) {
  const wanted = new Set([...(selected || []), ...(installed || [])]);
  return OPTIONAL_COMPONENTS.map((o) => o.id)
    .filter((id) => wanted.has(id));
}
function planOptionalApply(selected, installed) {
  const sel = (selected || []).filter((id) =>
    OPTIONAL_COMPONENTS.some((o) => o.id === id));
  const inst = new Set(installed || []);
  const toApply = sel.filter((id) => !inst.has(id));
  const skipped = sel.filter((id) => inst.has(id));
  return { selected: sel, toApply, skipped,
    action: !sel.length ? 'none-selected'
      : (!toApply.length ? 'all-installed' : 'apply') };
}
function optionalLabel(id) {
  const o = OPTIONAL_COMPONENTS.find((x) => x.id === id);
  return o ? o.label : id;
}
// Detect installed components from evidence files in base staging or
// dedicated Data, plus ids recorded after a successful apply.
function detectInstalledOptionalComponents(api, settings) {
  const installed = new Set(
    (settings && settings.appliedOptionalComponents) || []);
  const roots = [];
  try {
    const staging = stagingPath(api);
    if (staging) {
      roots.push(path.join(staging, BASE_MOD_ID));
      roots.push(path.join(staging, 'Fallout 34'));
    }
  } catch (err) { /* evidence only */ }
  if (settings && settings.dedicatedFo4Path) {
    roots.push(path.join(settings.dedicatedFo4Path, 'Data'));
  }
  OPTIONAL_COMPONENTS.forEach((opt) => {
    (opt.evidence || []).forEach((file) => {
      if (roots.some((r) => {
        try { return nodeFs.existsSync(path.join(r, file)); }
        catch (err) { return false; }
      })) installed.add(opt.id);
    });
  });
  return [...installed];
}
async function applyOptionalComponents(api) {
  const settings = getSettings(api);
  const installedComponents = detectInstalledOptionalComponents(
    api, settings);
  const plan = planOptionalApply(
    effectiveOptionalSelection(settings.optionsSelected || [],
      installedComponents),
    installedComponents);
  if (plan.action === 'none-selected') {
    api.sendNotification({
      id: 'fallout34-options-applied', type: 'warning',
      title: 'No optional components ticked',
      message: 'Tick components on the Fallout 34 tab first.',
    });
    return { ok: false, noneSelected: true, plan };
  }
  if (plan.action === 'all-installed') {
    syncOptionalDependencyRules(api);
    api.sendNotification({
      id: 'fallout34-options-applied', type: 'success',
      title: 'Optional components already installed',
      message: shortNameList(plan.skipped.map(optionalLabel)),
    });
    return { ok: true, allInstalled: true, plan };
  }
  const lines = ['Apply these optional components (no reconvert)?',
    '', ...plan.toApply.map((id) => `- ${optionalLabel(id)}`)];
  if (plan.skipped.length) {
    lines.push('', 'Already installed, skipped:',
      ...plan.skipped.map((id) => `- ${optionalLabel(id)}`));
  }
  const choice = await api.showDialog('question',
    'Fallout 34 — apply optional components',
    { text: lines.join('\n') }, [{ label: 'Cancel' }, { label: 'Apply' }]);
  if (!choice || choice.action !== 'Apply') {
    return { ok: false, cancelled: true, plan };
  }
  const result = await runInstallerSilent(api,
    { optionsOnly: true, optionsOverride: plan.toApply });
  if (result && result.ok) {
    const applied = [...new Set([
      ...(settings.appliedOptionalComponents || []), ...plan.toApply])];
    setSetting(api, 'appliedOptionalComponents', applied);
    syncOptionalDependencyRules(api);
    api.sendNotification({
      id: 'fallout34-options-applied', type: 'success',
      title: 'Optional components applied',
      message: shortNameList(plan.toApply.map(optionalLabel)),
    });
  } else if (result && result.alreadyRunning) {
    api.sendNotification({
      id: 'fallout34-options-applied', type: 'warning',
      title: 'Installer already running',
      message: 'Wait for conversion to finish, then try again.',
    });
  } else {
    api.sendNotification({
      id: 'fallout34-options-applied', type: 'warning',
      title: 'Optional components failed',
      message: 'See the Conversion tab log.',
    });
  }
  return result;
}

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
// Check entries, summary notification, native install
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
  autoConvert: false,      // v0.3.57 default off: build list first;
                           // Deploy/Play/Convert now still convert
  routeDownloads: true,    // FO3/NV/FO4 downloads land in F34 while active
  lootSort: true,          // LOOT autosort after deploy / before Play
  redirectLaunch: false,   // LOCALAPPDATA-redirect launch (test first)
  optionsTouched: false,   // false = omit --options (installer defaults)
  optionsSelected: [],
  appliedOptionalComponents: [],
  cancelConfirmHidden: false, // v0.3.50 Don't show again on cancel dialog
  keepOriginalFiles: true, // v0.3.55 originals in 'Source Files' subfolder
};

// Work-folder help text (live-test question: "what is it, must I
// create it?" — answer: no, never; installer creates/manages it).
const WORK_FOLDER_HINT = 'Conversion cache. Leave blank — the installer '
  + 'creates it automatically; you never need to create it.';

// v0.3.58: plain-language hover help for every setting/toggle/button
// on the Fallout 34 and Conversion tabs. Shown as a tooltip (title)
// and, for toggles/selects, a short help line under the control.
// Wording assumes no knowledge of installer/plugin internals.
const HELP_TEXTS = {
  dedicatedFo4Path: 'Your separate copy of Fallout 4 that Fallout 34 '
    + 'lives in. It must contain Fallout4.exe. Your main Fallout 4 '
    + 'install is never touched — do not point this at it.',
  fo3Path: 'Your Fallout 3 install folder (the one containing '
    + 'Fallout3.exe). Fallout 34 is converted from these game files; '
    + 'nothing here is changed.',
  fnvPath: 'Your Fallout New Vegas install folder (the one containing '
    + 'FalloutNV.exe). Fallout 34 is converted from these game files; '
    + 'nothing here is changed.',
  installerPath: 'Folder containing Fallout34Setup.exe, the Fallout 34 '
    + 'installer from the Cobalt Discord. This extension runs it for '
    + 'you; you do not need to run it yourself.',
  workFolder: WORK_FOLDER_HINT + ' It can grow large during '
    + 'conversion, so only set it if the default drive is short on '
    + 'space.',
  autoConvert: 'Off (default): build your mod list first — installing, '
    + 'reinstalling, or enabling mods does not start conversion. '
    + 'The first base conversion never starts from deploying: '
    + 'finish setup and your mod list, then Convert now (or Play). '
    + 'After the base games are converted, Deploy, Play, or '
    + 'Convert now converts awaiting mods. On: mod conversion also '
    + 'starts automatically after install/reinstall/enable.',
  keepOriginalFiles: 'Converted Fallout 3 / New Vegas mods keep their '
    + 'original files in a Source Files subfolder, excluded from '
    + 'deployment and the load order. Turn off to remove them; '
    + 'reconversion still uses the preserved source cache.',
  packaging: 'How converted mod files are stored. BA2 archives '
    + '(recommended) pack files into Fallout 4 archive files — '
    + 'faster loading, fewer loose files. Loose files leaves every '
    + 'file separate, which is easier to inspect or patch by hand. '
    + 'Applies to conversions run after you change it.',
  lodQuality: 'Detail of distant scenery (buildings and terrain seen '
    + 'from far away) generated during conversion. Higher looks '
    + 'better far away but conversion takes longer and uses more '
    + 'disk. Medium is the installer default.',
  maxSpeed: 'Lets the installer use all CPU cores at high priority '
    + 'during conversion. Faster, but the PC may feel sluggish '
    + 'until it finishes. Memory limits still apply.',
  moveFiles: 'Moves converted files into place instead of copying '
    + 'them. Faster and saves disk space, but the copies in the '
    + 'work folder are not kept, so some recovery/retry paths have '
    + 'less to fall back on. Leave off if unsure.',
  routeDownloads: 'While Fallout 34 is the active game, Fallout 3, '
    + 'New Vegas and Fallout 4 downloads from Nexus are added to '
    + 'Fallout 34 instead of their own games, so all three kinds of '
    + 'mods live in one mod list. Turn off if you also manage those '
    + 'games separately in Vortex.',
  offerImportOnDownload: 'Only matters when download routing above '
    + 'is off: when a Fallout 3 / New Vegas / Fallout 4 download '
    + 'finishes while Fallout 34 is active, Vortex asks whether to '
    + 'import it into Fallout 34.',
  lootSort: 'After deploying, automatically sorts the load order '
    + 'with LOOT (a load-order sorting tool) so plugins load in a '
    + 'safe order. First sort is fed the installer load order; '
    + 'LOOT handles it from there. Off preserves your manual drag '
    + 'order.',
  redirectLaunch: 'Experimental. Launches with a separate plugin-list '
    + 'folder for Fallout 34, so its plugins.txt/loadorder.txt '
    + 'cannot mix with your main Fallout 4 list. Leave off unless '
    + 'you are testing it — if the game ignores the redirect, '
    + 'plugins may not load.',
  checkSetup: 'Runs every setup check (folders, game version, '
    + 'required mods, pending conversions, missing masters) and '
    + 'prints each problem with the fix to follow.',
  cancelConversion: 'Stops the running conversion. Progress is '
    + 'removed, partial output is deleted, original mods and the '
    + 'log are kept, and the mods must convert again later.',
  applyOptional: 'Adds the ticked optional components that are not '
    + 'installed yet, without reconverting the games. Installed '
    + 'components are skipped. Deploy afterwards.',
  convertNow: 'Converts everything awaiting conversion now: the base '
    + 'games if needed, then enabled Fallout 3 / New Vegas mods. '
    + 'Can take a long time for the base games.',
  sortLoot: 'Sorts the load order with LOOT now, so plugins load in '
    + 'a safe order. Your manual drag order is replaced by the '
    + 'sorted order.',
  installRequired: 'Installs the missing required mods through '
    + 'Vortex, one by one at the right version for your game, '
    + 'exactly like a collection install. Mods already installed '
    + 'are enabled and deployed instead of downloaded again.',
  importDownloads: 'Brings Fallout 3 / New Vegas / Fallout 4 mods you '
    + 'already downloaded for those games into Fallout 34.',
  launch: 'Starts Fallout 34 through F4SE. Anything awaiting '
    + 'conversion converts and deploys first; the game only '
    + 'launches once everything is ready.',
  resetConversion: 'Deletes converted output so the games/mods '
    + 'convert again from scratch. Your original mods and downloads '
    + 'are kept. Asks for confirmation first.',
  uninstallFallout34: 'Deletes every Fallout 34 trace except '
    + 'the installer and this extension — all Fallout 34 mods, '
    + 'downloads, profiles and records — sweeps Fallout 34 '
    + 'files out of the dedicated folder, leaving a clean '
    + 'Fallout 4 copy there, and stops Vortex managing '
    + 'Fallout 34, forgetting every root location. Your main '
    + 'Fallout 4, Fallout 3 and New Vegas installs are not '
    + 'deleted. Asks for confirmation first; this cannot be '
    + 'undone. A log of the uninstall is saved to your '
    + 'Downloads folder.',
  refreshConversion: 'Refreshes the conversion and setup state '
    + 'shown on this tab.',
  viewSetup: 'Opens the Fallout 34 tab: setup checks, folders, '
    + 'optional components and settings.',
  openLog: 'Opens the full conversion log file — the detailed '
    + 'record to send when reporting a conversion problem.',
  openLogLocation: 'Opens the folder containing the conversion log '
    + 'in File Explorer, with the log file selected.',
  back: 'Returns to the tab you were on before conversion started.',
  retryConversion: 'Runs conversion again for everything still '
    + 'awaiting it.',
  catalogFilter: 'Type part of a mod name to narrow the Community '
    + 'Supported Mods list.',
  catalogInstall: 'Opens this mod on Nexus so you can download it. '
    + 'It then installs like a regular mod and converts on '
    + 'Deploy/Play/Convert now if needed.',
  catalogFix: 'Opens this mod on Nexus — the installed copy is '
    + 'missing or the wrong version/file.',
  catalogFixOptionalComponents: 'Opens Optional components on '
    + 'this tab — tick "NVSS patch" there, then Apply optional '
    + 'components. The patch is built by the Fallout 34 '
    + 'installer, not downloaded from the mod page.',
  browse: 'Pick the folder with a file dialog instead of typing '
    + 'the path.',
};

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
    autoConvertDefaultMigratedV57: false,
    collectionDownloadId: '',
    collectionRegisteredProfiles: {},
    sourceHashCache: {},
    lastLootSort: null,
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
    title: 'Converting',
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
    // v0.6.26: keep every distinct warning for the expandable
    // all-warnings section (bounded only against runaway output).
    if (progressLineBuffer.warnings.length > 500) {
      progressLineBuffer.warnings.splice(
        0, progressLineBuffer.warnings.length - 500);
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
  const limit = max || 120;
  const first = String(text || '').split(/\r?\n/)[0].trim();
  return first.length > limit ? `${first.slice(0, limit - 1)}…` : first;
}
// Native Vortex shape (nexus_integration/util.ts,
// download_management/index.ts): short title, group
// 'download-finished', message is just the name. Never show the
// archive filename (mod id / version / timestamp / hash soup).
function cleanDownloadName(dl) {
  const info = (dl && dl.modInfo) || {};
  const named = info.name || info.modName
    || (info.nexus && info.nexus.name);
  if (named) return shortNotificationText(named, 80);
  let base = String((dl && dl.localPath) || 'Download')
    .split(/[\\/]/).pop()
    .replace(/\.(zip|7z|rar)$/i, '');
  // Nexus archive shape: Name-Version-ModId-Version-Timestamp-Hash
  // (also Name-ModId-Version-...). Cut at the first version/id tail.
  base = base
    .replace(/\s+-?\d[\d.-]*\s+\d+\s+.*$/, '')
    .replace(/-\d{3,}(-.*)?$/, '')
    .replace(/\s+\d{4}-\d{2}-\d{2}T.*$/, '')
    .trim();
  return shortNotificationText(base || 'Download', 80);
}
function shortNameList(names, max) {
  const list = (names || []).filter(Boolean);
  const limit = max || 3;
  if (list.length <= limit) return list.join(', ');
  return `${list.slice(0, limit).join(', ')} and `
    + `${list.length - limit} more`;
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
      title: 'Conversion complete',
      message: shortNotificationText(outcome.summary
          || 'Converted mods are ready to deploy.'),
    });
    // v0.6.28: components baked in by this conversion carry
    // their prerequisite rules on the base mod.
    syncOptionalDependencyRules(api);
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
          ? 'Conversion waiting'
          : 'Conversion failed',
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
    // v0.6.10: no suggestions while unmanaged. After uninstall the
    // stored roots are blank, but rediscovery refilled the tab and
    // looked exactly like remembered locations. Fresh setup
    // creates a profile first (managed), so suggestions return
    // then; stored paths always show.
    const managed = fallout34Managed(api)
      || !!stored.dedicatedFo4Path;
    if (!managed) return merged;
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
// v0.3.57: autoConvert shipped default-on through .56, so a stored
// true is the old default, not necessarily a user choice. One-time
// migration to the new default (off: build the mod list first, then
// Deploy/Play/Convert now). Turning it back on afterwards sticks.
function migrateAutoConvertDefault(api) {
  try {
    if (getPersistent(api).autoConvertDefaultMigratedV57) return false;
    setSetting(api, 'autoConvert', false);
    setPersistent(api, 'autoConvertDefaultMigratedV57', true);
    log('info', 'fallout34: Convert mods automatically defaulted '
      + 'off (v0.3.57); Deploy/Play/Convert now still convert', {});
    return true;
  } catch (err) {
    log('warn', 'fallout34: autoConvert migration failed', err);
    return false;
  }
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
  if (o.optionsOverride) {
    args.push('--options', o.optionsOverride.length
      ? o.optionsOverride.join(',') : 'none');
  } else if (settings.optionsTouched) {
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
// same missing helper. v0.3.42 correction (live .41): convert_mod.py
// does NOT accept --texconv/--ffmpeg (exit 2, unrecognized arguments;
// usage is --mod/--check/--out/--game/--name/--work/--loose/--jobs/
// --f34 only) — those flags belong to another installer entry point
// and the strings audit misled. Helpers are found via
// F34P_TEXCONV/F34P_FFMPEG env + payload/bin PATH prepend only, so
// child processes (build_plugin.py --jobs 1) inherit the lookup.
function installerBinDir(settings) {
  return settings && settings.installerPath
    ? path.join(settings.installerPath, 'payload', 'bin') : '';
}
function buildConvertModArgs(settings, o) {
  const args = ['convert_mod.py', '--mod', o.modDir, '--out', o.outDir,
    '--game', o.game];
  if (o.f34Dir) args.push('--f34', o.f34Dir);
  if (o.workDir) args.push('--work', o.workDir);
  // No --texconv/--ffmpeg args: convert_mod.py rejects them (v0.3.42).
  if (settings.packaging === 'loose') args.push('--loose');
  return args;
}
// Accurate stage report for a failed mod conversion: the converted
// plugin may already be written when a later asset stage crashes
// (design decision, .34 the NV test mod). Never discard that silently — name the stage.
function describeConvertFailure(tail) {
  const text = String(tail || '');
  const wroteNames = parseConvertedPluginWrites(text);
  const wrote = wroteNames.length ? [null, wroteNames[0]] : null;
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
  // buildConvertModArgs). Env + PATH only, never CLI args; PATH
  // prepend preserves the inherited PATH for child processes.
  const bin = installerBinDir(settings);
  if (bin) {
    // v0.3.50 evidence (f34conv.exe 0.9.213 strings, f34/paths.py):
    // TEXCONV = env F34_TEXCONV or TOOLS_DIR/texconv.exe, TOOLS_DIR =
    // env F34_TOOLS_DIR or <repo>/_tools (absent in shipped layout,
    // helpers live in payload/bin). F34P_* is the installer-entry
    // config mapping; convert_mod children read F34_* directly, which
    // is why .42-.49 still hit WinError 2 in _write_dds. Set both.
    env.F34_TEXCONV = path.join(bin, 'texconv.exe');
    env.F34_FFMPEG = path.join(bin, 'ffmpeg.exe');
    env.F34_TOOLS_DIR = bin;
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
        title: 'Fallout 34 log', message: shortNotificationText(message),
      });
    } catch (err) { /* nothing left to surface with */ }
  };
  if (!target) {
    log('warn', 'fallout34: Open log: no log file found', { candidates });
    notify('No conversion log yet.');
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
        title: 'Fallout 34 log', message: shortNotificationText(message),
      });
    } catch (err) { /* nothing left to surface with */ }
  };
  if (!target) {
    log('warn', 'fallout34: Open log location: no log file found',
      { candidates });
    notify('No conversion log yet.');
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
    // Required source mods nest in staging; never convert them.
    if (isRequiredSourceDescriptor(m)) return false;
    if (!m.enabled || (m.origin !== 'fo3' && m.origin !== 'fnv')) return false;
    if (m.id === BASE_MOD_ID) return false;
    const rec = (records || {})[m.id];
    // v0.3.49 atomic conversion: a complete record whose staging
    // holds converted output only is done, even though staging hash
    // (converted files) differs from record sourceHash (originals).
    // Comparing those two hashes made converted mods look pending
    // forever and invited reconversion over partial output.
    const state = conversionStateForDescriptor(m, rec);
    if (state.partial) return true;
    if (state.complete && !state.stagingOriginalNames.length) {
      // v0.5.7 loose-only bypass: no converter ran, so an installer
      // update never reconverts it. A changed staging hash against
      // the recorded output hash means the mod was updated/reinstalled.
      if (rec && rec.looseBypass) {
        return !!(m.sourceHash && rec.outputHash
          && m.sourceHash !== rec.outputHash);
      }
      return !!(installerVersion && rec && rec.installerVersion
        && rec.installerVersion !== installerVersion);
    }
    // v0.3.53: output-only staging (converted plugin, no original)
    // is never reconverted, record or no record — reconversion
    // would feed converted output back as source and destroy the
    // preserved original cache. Record recovery rebuilds the
    // complete record in the pipeline.
    if (state.outputOnly) return false;
    if (state.stagingOriginalNames.length) return true;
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
// - v0.6.31: verified fileId -> pinned repo, NO downloadHint
//   (collection shape). A browse hint unshifts an external-page
//   lookup ahead of the Nexus repo lookup (dependencies.ts
//   gatherDependenciesGraph), producing the Attention external-
//   page prompt instead of Download manually/Skip (live 22:05
//   EST). Browse hint only where fileId is genuinely unknown.
// - v0.6.33: reference.logicalFileName is the per-mod discriminator
//   Vortex's gather dedupe needs. tagDuplicates/lookupFulfills
//   (dependencies.ts) decides one gathered dependency makes
//   another redundant by gameId/fileMD5/fileSize/logicalFileName/
//   fileExpression/versionMatch only -- it ignores description,
//   tag and repo modId, and repo fileId only counts when
//   versionMatch is non-fuzzy. Our rules all carried
//   versionMatch '*' and no logicalFileName, so EVERY rule's
//   lookup fulfilled EVERY other rule: native Install
//   Dependencies gathered all base rules, kept one winner
//   (an already-installed required mod) and silently did
//   nothing; Install required mods gathered KARMA + F4SE Menu
//   Framework + Fallsouls and prompted only the winner,
//   F4SE Menu Framework 1/1 (live 22:17 EST). Collection rules
//   survive because exact versionMatch + repo fileId
//   discriminate. A distinct logicalFileName per mod makes
//   collateral fulfilment false while tag stamping still
//   fulfils installed copies (tag match returns before the
//   logicalFileName check in testModReference).
// - Fulfilment: testModReference matches reference.tag against a mod's
//   attributes.referenceTag/referenceTags. We stamp that tag on any
//   installed mod whose Nexus modId matches (stampRequiredModTags),
//   so manually-installed copies also turn the rule green.
// v0.6.26 preset known conflict resolution: Fallout 34 base and
// FallUI - Inventory both ship Data\\MCM\\Settings\\FallUI.ini;
// unresolved, Play is blocked on a fresh run. Vortex conflict
// rules are mod rules type after/before (reducers/mods.ts
// addModRule replaces same-reference after/before). Preset
// base-after-FallUI only when the user has no existing
// after/before rule referencing FallUI -- never override a
// user's own resolution.
function fallUiConflictRule(falluiModId) {
  return {
    type: 'after',
    reference: { id: falluiModId, versionMatch: '*' },
    extra: { name: 'FallUI - Inventory',
      reason: 'Fallout 34 loads after FallUI - Inventory so '
        + 'its MCM FallUI.ini settings win.' },
  };
}
function ensureFallUiConflictRule(api) {
  try {
    if (!api || !api.store || !actions
      || typeof actions.addModRule !== 'function') return false;
    const mods = (((api.getState().persistent || {}).mods || {})
      [GAME_ID]) || {};
    const base = mods[BASE_MOD_ID];
    if (!base) return false;
    // ConflictEditor dispatches reference {id, versionMatch:'*'}
    // with the installed mod's actual id; identify FallUI by
    // Nexus identity 48758, never display name.
    const falluiEntry = Object.entries(mods).find(([, mod]) => mod
      && Number((mod.attributes || {}).modId) === 48758);
    if (!falluiEntry) return false;
    const falluiId = falluiEntry[0];
    const pairRule = (rules, otherId) => (rules || []).some((r) => r
      && (r.type === 'after' || r.type === 'before'
        || r.type === 'conflicts')
      && r.reference && r.reference.id === otherId);
    if (pairRule(base.rules, falluiId)
      || pairRule((falluiEntry[1] || {}).rules, BASE_MOD_ID)) {
      return false;
    }
    const wanted = fallUiConflictRule(falluiId);
    const existing = [];
    if (existing.length) return false;
    api.store.dispatch(actions.addModRule(
      GAME_ID, BASE_MOD_ID, wanted));
    log('info', 'fallout34: preset FallUI conflict rule '
      + '(Fallout 34 after FallUI - Inventory)');
    return true;
  } catch (err) {
    log('warn', 'fallout34: FallUI conflict rule failed', err);
    return false;
  }
}
// v0.6.30: conflict rule alone cannot stop External Changes.
// Base mod deploys as type f34-base, FallUI as default type; Vortex
// deploys per type with separate manifests, so both own
// Data\MCM\Settings\FallUI.ini and whichever hardlink is not in
// place reads as refchange on every deploy (live 21:43 EST:
// staged 12/16/2026, deployed 5/10/2022, Use newer default).
// Prevention: fileOverrides on the losing mod. Vortex
// fileOverrideEntries turns each absolute dest path into a skip
// entry for that mod's own staging file (modActivation), so the
// loser copy never deploys and only one manifest entry exists.
// Correct action shape setFileOverride(gameId, modId, files[])
// replaces the array (actions/mods.ts); merge existing, dispatch
// only on change (needToDeploy churn lesson v0.6.29). A user rule
// making FallUI win flips the override onto the base mod.
function ensureFallUiFileOverride(api) {
  try {
    if (!api || !api.store || !actions
      || typeof actions.setFileOverride !== 'function') return false;
    const settings = getSettings(api);
    if (!settings.dedicatedFo4Path) return false;
    const mods = (((api.getState().persistent || {}).mods || {})[GAME_ID]) || {};
    const base = mods[BASE_MOD_ID];
    if (!base) return false;
    const falluiEntry = Object.entries(mods).find(([, mod]) => mod
      && Number((mod.attributes || {}).modId) === 48758);
    if (!falluiEntry) return false;
    const falluiId = falluiEntry[0];
    const dest = path.join(settings.dedicatedFo4Path, 'Data',
      'MCM', 'Settings', 'FallUI.ini');
    const norm = (v) => String(v || '').replace(/\\/g, '/').toLowerCase();
    const ruleSays = (rules, otherId, type) => (rules || []).some((r) => r
      && r.type === type && r.reference && r.reference.id === otherId);
    // User resolution FallUI wins: base before FallUI, or FallUI
    // after base. Our preset is base after FallUI (base wins).
    const falluiWins = ruleSays(base.rules, falluiId, 'before')
      || ruleSays((falluiEntry[1] || {}).rules, BASE_MOD_ID, 'after');
    const loserId = falluiWins ? BASE_MOD_ID : falluiId;
    const winnerId = falluiWins ? falluiId : BASE_MOD_ID;
    let dispatched = false;
    const applyTo = (modId, want) => {
      const mod = mods[modId] || {};
      const existing = Array.isArray(mod.fileOverrides)
        ? mod.fileOverrides : [];
      const has = existing.some((f) => norm(f) === norm(dest));
      if (want === has) return;
      const next = want
        ? [...existing, dest]
        : existing.filter((f) => norm(f) !== norm(dest));
      api.store.dispatch(actions.setFileOverride(GAME_ID, modId, next));
      dispatched = true;
    };
    applyTo(loserId, true);
    applyTo(winnerId, false);
    if (dispatched) {
      log('info', 'fallout34: FallUI.ini single-owner file override', {
        loser: loserId, dest });
    }
    return dispatched;
  } catch (err) {
    log('warn', 'fallout34: FallUI file override failed', err);
    return false;
  }
}
function requiredModRepoId(mod, fo4Version) {
  const key = runtimeKey(fo4Version);
  const modId = (mod.urlByRuntime && mod.urlByRuntime[key])
    || mod.modIds[0];
  const fileId = (mod.fileIdByRuntime
    && (mod.fileIdByRuntime[key] || mod.fileIdByRuntime.ae))
    || mod.fileId || 0;
  return { modId, fileId };
}
function dependencyRules(fo4Version) {
  return REQUIRED_FO4_MODS.map((m) => {
    const url = requiredModUrl(m, fo4Version);
    const { modId, fileId } = requiredModRepoId(m, fo4Version);
    const reference = {
      description: requiredModName(m, fo4Version),
      logicalFileName: requiredModName(m, fo4Version),
      tag: requiredModTag(m),
      versionMatch: '*',
    };
    // v0.6.31: pinned repo reference, NO downloadHint, mirroring
    // collection rules. A browse hint unshifts an external-page
    // lookup ahead of the Nexus repo lookup in Vortex
    // gatherDependenciesGraph, so Install Dependencies showed
    // "Attention: Vortex is about to open an external web page"
    // instead of the collection Download manually/Skip prompt
    // (live 22:05 EST). Every required mod has a verified
    // fileId per runtime, so repo is always complete here.
    if (modId && fileId) {
      reference.repo = {
        repository: 'nexus', gameId: 'fallout4',
        modId: String(modId), fileId: String(fileId),
      };
    }
    const rule = {
      type: 'requires',
      reference,
      extra: { name: requiredModName(m, fo4Version), url },
    };
    if (!reference.repo) {
      rule.downloadHint = {
        mode: 'browse', url,
        instructions: `Download ${requiredModName(m, fo4Version)} `
          + 'for Fallout 34.',
      };
    }
    return rule;
  });
}
// Pre-v0.6.31 browse-hint shape, kept only so reset/migration
// removal lists can still name those rules.
function legacyBrowseDependencyRules(fo4Version) {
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
// Diff-sync required rules on the base mod by tag (v0.6.31),
// same contract as optional sync: unchanged = zero dispatches,
// Vortex-augmented fields + user ignored preserved, user rules
// untouched, old browse rules migrated to pinned repo shape.
function syncRequiredDependencyRules(api, fo4Version) {
  const result = { added: 0, removed: 0, kept: 0 };
  try {
    if (!api || !api.store || !actions
      || typeof actions.addModRule !== 'function'
      || typeof actions.removeModRule !== 'function') return result;
    const mods = (((api.getState().persistent || {}).mods || {})[GAME_ID]) || {};
    const base = mods[BASE_MOD_ID];
    if (!base) return result;
    const wanted = dependencyRules(fo4Version);
    const wantedByTag = new Map(
      wanted.map((r) => [r.reference.tag, r]));
    const existing = (Array.isArray(base.rules) ? base.rules : [])
      .filter((r) => r && r.type === 'requires' && r.reference
        && typeof r.reference.tag === 'string'
        && r.reference.tag.startsWith('fallout34-required-'));
    const existingByTag = new Map(
      existing.map((r) => [r.reference.tag, r]));
    existing.forEach((rule) => {
      if (!wantedByTag.has(rule.reference.tag)) {
        api.store.dispatch(actions.removeModRule(
          GAME_ID, BASE_MOD_ID, rule));
        result.removed += 1;
      }
    });
    wanted.forEach((rule) => {
      const cur = existingByTag.get(rule.reference.tag);
      if (!cur) {
        api.store.dispatch(actions.addModRule(
          GAME_ID, BASE_MOD_ID, rule));
        result.added += 1;
        return;
      }
      const merged = mergeRulePreservingVortexFields(cur, rule);
      if (cur.ignored !== undefined) merged.ignored = cur.ignored;
      else delete merged.ignored;
      if (JSON.stringify(cur) === JSON.stringify(merged)) {
        result.kept += 1;
        return;
      }
      api.store.dispatch(actions.removeModRule(
        GAME_ID, BASE_MOD_ID, cur));
      api.store.dispatch(actions.addModRule(
        GAME_ID, BASE_MOD_ID, merged));
      result.added += 1;
      result.removed += 1;
    });
    if (result.added || result.removed) {
      log('info', 'fallout34: required dependency rules synced',
        { ...result });
    }
  } catch (err) {
    log('warn', 'fallout34: required dependency rules sync failed', err);
  }
  return result;
}
// v0.6.28: optional components are baked into the base mod's
// files, so their prerequisites are dependency rules ON the base
// mod. v0.6.31 shape: tag reference (fulfilment via stamped
// referenceTags) + pinned repo where fileId verified, browse
// hint only where fileId unknown. Rules exist only
// while the component is ticked or applied; sync is diff-based,
// manages only its own fallout34-optional-* tagged requires
// rules, and never touches user rules or after/before/conflicts
// rules (FallUI preset). Dead Money (modId 0, DLC in the New
// Vegas folder) cannot be a Nexus rule and stays a Health
// Check / Check setup entry only.
function optionalPrerequisiteTag(req) {
  return `fallout34-optional-${req.key}`;
}
function optionalPrerequisiteUrl(req) {
  return req.modId
    ? `https://www.nexusmods.com/${req.domain}/mods/${req.modId}`
      + `?tab=files${req.fileId ? `&file_id=${req.fileId}&nmm=1` : ''}`
    : '';
}
function optionalDependencyRules(selectedIds) {
  const selected = new Set(selectedIds || []);
  const seen = new Set();
  const rules = [];
  Object.keys(OPTIONAL_COMPONENT_PREREQUISITES).forEach((compId) => {
    if (!selected.has(compId)) return;
    const comp = OPTIONAL_COMPONENTS.find((o) => o.id === compId);
    OPTIONAL_COMPONENT_PREREQUISITES[compId].forEach((req) => {
      if (!req.modId || seen.has(req.key)) return;
      seen.add(req.key);
      const url = optionalPrerequisiteUrl(req);
      const reference = {
        description: req.name,
        logicalFileName: req.name,
        tag: optionalPrerequisiteTag(req),
        versionMatch: '*',
      };
      // v0.6.31: verified fileId -> pinned repo reference, NO
      // downloadHint (collection shape; browse hint caused the
      // external-page Attention prompt live 22:05 EST, even
      // though the direct links supplied were correct).
      // Unknown fileId -> browse hint remains, explicitly: a
      // repo reference without fileId can stall Install
      // Dependencies, and no fileId is ever invented.
      if (req.fileId) {
        reference.repo = {
          repository: 'nexus', gameId: req.domain,
          modId: String(req.modId), fileId: String(req.fileId),
        };
      }
      const rule = {
        type: 'requires',
        reference,
        extra: { name: req.name, url,
          f34OptionalComponent: compId },
      };
      if (!reference.repo) {
        rule.downloadHint = {
          mode: 'browse',
          url,
          instructions: `Download ${req.name} for Fallout 34. `
            + `Required by the ${comp ? comp.label : compId} `
            + 'optional component, which is installed as part of '
            + 'the Fallout 34 base mod.'
            + (req.key === 'opt-nvss' ? ' Pick version 2.25 only.' : '')
            + (req.note ? ` Note: ${req.note}` : ''),
        };
      }
      rules.push(rule);
    });
  });
  return rules;
}
// Stamp referenceTags on installed optional-prerequisite mods so
// Vortex rule matching marks the base-mod rules fulfilled.
// Identity: Nexus modId + compatible domain (absent domain is
// the routed-install case, same as presence detection).
function stampOptionalPrerequisiteTags(api) {
  let stamped = 0;
  try {
    if (!actions || typeof actions.setModAttribute !== 'function') return 0;
    const mods = (((api.getState().persistent || {}).mods || {})[GAME_ID]) || {};
    const reqs = Object.values(OPTIONAL_COMPONENT_PREREQUISITES).flat()
      .filter((req) => req.modId);
    Object.values(mods).forEach((mod) => {
      if (!mod || mod.id === BASE_MOD_ID) return;
      const attrs = mod.attributes || {};
      const match = reqs.find((req) => Number(attrs.modId) === req.modId
        && (!attrs.domainName || attrs.domainName === req.domain
          || attrs.downloadGame === req.domain));
      if (!match) return;
      const tag = optionalPrerequisiteTag(match);
      const tags = [].concat(attrs.referenceTags || []);
      if (attrs.referenceTag === tag || tags.includes(tag)) return;
      api.store.dispatch(actions.setModAttribute(
        GAME_ID, mod.id, 'referenceTags', [...tags, tag]));
      stamped += 1;
    });
  } catch (err) {
    log('warn', 'fallout34: stampOptionalPrerequisiteTags failed', err);
  }
  return stamped;
}
// Evidence-present but no matching mod entry (e.g. ENB installed
// by hand into the dedicated copy): a tag rule could never be
// fulfilled and would read permanently missing in Mods
// dependencies while Health Check reads Present. Skip the rule
// for that prerequisite until/unless it is installed as a mod.
function optionalEvidenceOnlyKeys(api, settings) {
  const keys = new Set();
  try {
    const mods = (((api.getState().persistent || {}).mods || {})[GAME_ID]) || {};
    const listLower = (dir) => {
      try {
        return new Set(nodeFs.readdirSync(dir)
          .map((f) => String(f).toLowerCase()));
      } catch (err) { return new Set(); }
    };
    const fo4 = settings.dedicatedFo4Path || '';
    const data = fo4 ? listLower(path.join(fo4, 'Data')) : new Set();
    const f4se = fo4
      ? listLower(path.join(fo4, 'Data', 'F4SE', 'Plugins')) : new Set();
    const root = fo4 ? listLower(fo4) : new Set();
    Object.values(OPTIONAL_COMPONENT_PREREQUISITES).flat()
      .forEach((req) => {
        if (!req.modId || req.sourceGame) return;
        const hasMod = Object.values(mods).some((mod) => mod
          && Number((mod.attributes || {}).modId) === req.modId
          && (!(mod.attributes || {}).domainName
            || (mod.attributes || {}).domainName === req.domain
            || (mod.attributes || {}).downloadGame === req.domain));
        if (hasMod) return;
        const evidence = (req.evidence || []).some((ev) => {
          const lower = ev.toLowerCase();
          return data.has(lower) || f4se.has(lower) || root.has(lower);
        });
        if (evidence) keys.add(req.key);
      });
  } catch (err) { /* evidence check best-effort */ }
  return keys;
}
// Diff-sync optional-prerequisite rules on the base mod.
// opts.selectedIds overrides the ticked set (tick handler passes
// the new selection before settings state settles); applied
// components always count, matching dependencyEntries.
function syncOptionalDependencyRules(api, opts) {
  const o = opts || {};
  const result = { added: 0, removed: 0, kept: 0 };
  try {
    if (!api || !api.store || !actions
      || typeof actions.addModRule !== 'function'
      || typeof actions.removeModRule !== 'function') return result;
    if (typeof resetInProgress !== 'undefined' && resetInProgress) {
      return result;
    }
    const mods = (((api.getState().persistent || {}).mods || {})[GAME_ID]) || {};
    const base = mods[BASE_MOD_ID];
    if (!base) return result;
    const settings = getSettings(api);
    const selected = [...new Set([
      ...(o.selectedIds || settings.optionsSelected || []),
      ...(settings.appliedOptionalComponents || []),
    ])];
    const evidenceOnly = o.evidenceOnlyKeys
      || optionalEvidenceOnlyKeys(api, settings);
    const wanted = optionalDependencyRules(selected)
      .filter((rule) => !evidenceOnly.has(
        rule.reference.tag.replace('fallout34-optional-', '')));
    const wantedByTag = new Map(
      wanted.map((rule) => [rule.reference.tag, rule]));
    const existing = (Array.isArray(base.rules) ? base.rules : [])
      .filter((rule) => rule && rule.type === 'requires'
        && rule.reference
        && typeof rule.reference.tag === 'string'
        && rule.reference.tag.startsWith('fallout34-optional-'));
    const existingByTag = new Map(
      existing.map((rule) => [rule.reference.tag, rule]));
    existing.forEach((rule) => {
      if (!wantedByTag.has(rule.reference.tag)) {
        api.store.dispatch(actions.removeModRule(
          GAME_ID, BASE_MOD_ID, rule));
        result.removed += 1;
      }
    });
    wanted.forEach((rule) => {
      const cur = existingByTag.get(rule.reference.tag);
      if (!cur) {
        api.store.dispatch(actions.addModRule(
          GAME_ID, BASE_MOD_ID, rule));
        result.added += 1;
        return;
      }
      // Preserve Vortex-written fields and a user's ignored flag;
      // replace only on real change (no churn).
      const merged = mergeRulePreservingVortexFields(cur, rule);
      if (cur.ignored !== undefined) merged.ignored = cur.ignored;
      else delete merged.ignored;
      if (JSON.stringify(cur) === JSON.stringify(merged)) {
        result.kept += 1;
        return;
      }
      api.store.dispatch(actions.removeModRule(
        GAME_ID, BASE_MOD_ID, cur));
      api.store.dispatch(actions.addModRule(
        GAME_ID, BASE_MOD_ID, merged));
      result.added += 1;
      result.removed += 1;
    });
    stampOptionalPrerequisiteTags(api);
    if (result.added || result.removed) {
      log('info', 'fallout34: optional dependency rules synced',
        { ...result, selected });
    }
  } catch (err) {
    log('warn', 'fallout34: optional dependency rules sync failed', err);
  }
  return result;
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

// Per-required-source-mod state in the Fallout 34 profile (v0.4.10):
// same profile/staging evidence rule as requiredModProfileStates, so
// an installed+enabled source mod whose plugin has not deployed into
// source Data yet reads deploy-needed, never missing.
// v0.5.10 nesting: opts.evidenceNames(dir) supplies staging plugin
// names including the nested 'Source Files' folder; a glob match
// sets evidence=true (prerequisite present without anything deployed
// loose) and also identifies manual installs with no Nexus modId.
function requiredSourceModProfileStates(modsById, profile, opts) {
  const o = opts || {};
  const modState = (profile && profile.modState) || {};
  const states = {};
  REQUIRED_SOURCE_MODS.forEach((m) => {
    states[m.key] = {
      installed: false, enabled: false, evidence: false, modIds: [],
    };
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
    if (!Object.prototype.hasOwnProperty.call(modState, id)) return;
    if (stagingRootExists) {
      const dir = path.join(o.stagingPath,
        mod.installationPath || id);
      let stagingExists = false;
      try { stagingExists = !!o.exists(dir); } catch (err) { /* no */ }
      if (!stagingExists) return;
    }
    const modId = Number((mod.attributes || {}).modId);
    let names = null;
    const evidenceNames = () => {
      if (names === null) {
        names = [];
        if (o.stagingPath && typeof o.evidenceNames === 'function') {
          try {
            names = o.evidenceNames(path.join(o.stagingPath,
              mod.installationPath || id)) || [];
          } catch (err) { names = []; }
        }
      }
      return names;
    };
    REQUIRED_SOURCE_MODS.forEach((m) => {
      const byId = modId === m.modId;
      const byEvidence = !byId && !modId
        && (requiredSourceModForMod(mod, evidenceNames()) || {}).key
          === m.key;
      if (!byId && !byEvidence) return;
      states[m.key].installed = true;
      states[m.key].modIds.push(id);
      if (modState[id] && modState[id].enabled) {
        states[m.key].enabled = true;
      }
      if (evidenceNames().some((name) => (m.plugins || [])
        .some((glob) => globMatches(glob, name)))) {
        states[m.key].evidence = true;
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
  // Every shape Vortex itself reads (lookupFromDownload /
  // downloadToModRef, source-checked v0.6.4): meta.details,
  // nexus.ids, ids -- plus the older flat spots. Reading only
  // nexus.ids (pre-.6.4) missed meta.details records, so fileId
  // repair never landed and collection Resume re-downloaded
  // installed members as duplicate variants.
  const info = (dl && dl.modInfo) || {};
  const candidates = [
    info.meta && info.meta.details,
    info.nexus && info.nexus.ids,
    info.ids,
    dl && dl.nexus && dl.nexus.ids,
    dl && dl.ids,
    info.nexus,
    info,
    dl,
  ].filter((c) => c && typeof c === 'object');
  const pick = (key) => {
    for (const c of candidates) {
      const n = Number(c[key]);
      if (Number.isInteger(n) && n > 0) return n;
    }
    return 0;
  };
  return { modId: pick('modId'), fileId: pick('fileId') };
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
      // Recommended collection members (v0.6.4): same identity
      // repair as required mods, domain from the catalog row,
      // only when no domain evidence contradicts it.
      const knownRecommended = OPTIONAL_BUT_RECOMMENDED_MODS.find(
        (m) => m.modId
          && (m.modId === existingModId || m.modId === dlIds.modId)
          && (!dlDomain || dlDomain === m.domain));
      let modId = 0; let domain = '';
      if (knownFo4) {
        modId = knownFo4.modIds.includes(existingModId)
          ? existingModId
          : (dlIds.modId || knownFo4.modIds[0]);
        domain = 'fallout4';
      } else if (knownSource) {
        modId = knownSource.modId; domain = knownSource.game;
      } else if (knownRecommended) {
        modId = knownRecommended.modId;
        domain = knownRecommended.domain;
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
      // v0.4.16: installed required rows showed no uploader avatar/
      // link data while pending recommended rows did (live .4.15).
      // Pending rows render from rule.extra (COLLECTION_MOD_DETAILS,
      // v0.4.15); installed rows render from the installed mod's own
      // attributes, which routed installs often lack uploader data
      // in. Stamp the same verified detail onto the installed mod:
      // uploader account/id/avatar/url corrected to the verified
      // values, author/picture/summary filled only when missing so
      // Nexus-provided or user-edited values are never overwritten.
      const detail = collectionModDetails(domain, modId);
      if (detail.uploader) want.uploader = detail.uploader;
      if (detail.uploaderId) {
        want.uploaderId = detail.uploaderId;
        want.uploaderAvatar =
          `https://avatars.nexusmods.com/${detail.uploaderId}/100`;
        want.uploaderUrl =
          `https://www.nexusmods.com/users/${detail.uploaderId}`;
      }
      if (detail.author && !attrs.author) want.author = detail.author;
      if (detail.pictureUrl && !attrs.pictureUrl) {
        want.pictureUrl = detail.pictureUrl;
      }
      if (detail.shortDescription && !attrs.shortDescription) {
        want.shortDescription = detail.shortDescription;
      }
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
      modIds: profileState ? [...(profileState.modIds || [])] : [],
      filesInDedicatedCopy,
      detail,
    });
  });
  REQUIRED_SOURCE_MODS.forEach((m) => {
    const inSourceData = sourceModPresent(m, settings, input.listDir);
    // v0.4.10: installed+enabled in profile but plugin not yet in
    // source Data = deployment pending (game/profile switch purges
    // deployment until Apply/Deploy), not a missing mod.
    // v0.5.10 nesting: nothing deploys loose any more, so present
    // also = installed+enabled with plugin evidence in staging
    // 'Source Files'. A plugin already in source Data (manual /
    // unmanaged install) still counts: the installer consumes it
    // from there exactly as before.
    const profileState = (input.sourceProfileStates || {})[m.key];
    const installed = profileState
      ? !!profileState.installed : inSourceData;
    const enabled = profileState
      ? !!profileState.enabled : inSourceData;
    const stagingEvidence = !!(profileState && profileState.evidence);
    const present = inSourceData
      || (installed && enabled && stagingEvidence);
    const state = present ? 'present'
      : (installed && enabled) ? 'deploy-needed'
        : installed ? 'disabled' : 'missing';
    entries.push({
      key: m.key, name: m.name, kind: 'source',
      requiredBy: `Fallout 34 (installer) — consumed from your ${m.label} folder`,
      version: 'latest', url: sourceModFileUrl(m),
      note: '', fileHint: 'install from within Fallout 34 (this profile); '
        + 'its files nest under Source Files in staging and deploy '
        + 'nowhere loose — the installer bakes it into the base mod',
      runtimeKey: runtime.key, runtimeLabel: runtime.label,
      detectedVersion: runtime.version, wrongVariant: '',
      installerBlocking: false, missing: state !== 'present',
      state,
      statusLabel: {
        missing: 'Missing', disabled: 'Disabled',
        'deploy-needed': 'Deploy needed', present: 'Present',
      }[state],
      installedInProfile: installed, enabledInProfile: enabled,
      modIds: profileState ? [...(profileState.modIds || [])] : [],
      detail: present && stagingEvidence && installed && enabled
        ? 'Installed and enabled in the Fallout 34 profile; original '
          + 'files nest under Source Files in staging and deploy '
          + 'nowhere loose. The extension places them in your '
          + `${m.label} Data folder only while the installer/converter `
          + 'runs, and the converted copy is baked into the base mod.'
        : present
          ? `Present in your ${m.label} Data folder (consumed from `
            + 'there by the installer).'
          : state === 'deploy-needed'
            ? 'Installed and enabled in the Fallout 34 profile, but '
              + 'its plugin was not found in staging Source Files and '
              + `not deployed into your ${m.label} Data folder — `
              + 'press Deploy Mods / Apply (staging is nested and '
              + 'rechecked automatically), or reinstall it if the '
              + 'folder is empty.'
            : state === 'disabled'
              ? 'Installed in the Fallout 34 profile but disabled '
                + '— enable it in Mods, then deploy.'
              : 'Plugin not found in the Fallout 34 profile or your '
                + `${m.label} Data folder. Install it from within `
                + 'Fallout 34 (Fix opens the exact file; downloads '
                + 'route into this profile), enable it, then deploy. '
                + 'Do not switch games to install it.',
    });
  });
  // v0.6.26: ticked/applied optional-component prerequisites are
  // required entries too (Health Check + Check setup surface).
  entries.push(...optionalPrerequisiteEntries(
    input.optionalSelected || [], input.optionalPresence || {}));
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
  const profile = activeFallout34Profile(api);
  const modState = (profile && profile.modState) || {};
  const dataEntries = settings.dedicatedFo4Path
    ? listDir(path.join(settings.dedicatedFo4Path, 'Data')) : [];
  const dataLower = new Set(dataEntries.map(
    (f) => String(f).toLowerCase()));
  const f4seLower = new Set(f4sePluginEntries.map(
    (f) => String(f).toLowerCase()));
  const rootLower = new Set((settings.dedicatedFo4Path
    ? listDir(settings.dedicatedFo4Path) : []).map(
    (f) => String(f).toLowerCase()));
  const fnvDataLower = new Set((settings.fnvPath
    ? listDir(path.join(settings.fnvPath, 'Data')) : []).map(
    (f) => String(f).toLowerCase()));
  const optionalPresence = {};
  Object.values(OPTIONAL_COMPONENT_PREREQUISITES).flat()
    .forEach((req) => {
      let installed = false; let enabled = false;
      Object.values(mods).forEach((mod) => {
        if (!mod) return;
        const attrs = mod.attributes || {};
        if (req.modId && Number(attrs.modId) === req.modId
          && (!attrs.domainName || attrs.domainName === req.domain
            || attrs.downloadGame === req.domain)) {
          installed = true;
          if (modState[mod.id] && modState[mod.id].enabled) {
            enabled = true;
          }
        }
      });
      const evidencePresent = (req.evidence || []).some((ev) => {
        const lower = ev.toLowerCase();
        return req.sourceGame === 'fnv'
          ? fnvDataLower.has(lower)
          : dataLower.has(lower) || f4seLower.has(lower)
            || rootLower.has(lower);
      });
      optionalPresence[req.key] = enabled || evidencePresent
        ? 'present' : installed ? 'disabled' : 'missing';
    });
  const optionalSelected = [...new Set([
    ...(settings.optionsSelected || []),
    ...(settings.appliedOptionalComponents || []),
  ])];
  return buildDependencyEntries({
    settings, runtime, fo4Version: runtime.version, gateMissingKeys,
    optionalSelected, optionalPresence,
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
    sourceProfileStates: requiredSourceModProfileStates(
      mods, activeFallout34Profile(api), {
        stagingPath: stagingPath(api),
        exists: (f) => {
          try { return nodeFs.existsSync(f); } catch (err) { return false; }
        },
        // v0.5.10: staging root (pre-migration) + nested
        // 'Source Files' plugin names, cached evidence scans.
        evidenceNames: (dir) => [...new Set([
          ...pluginEvidenceInModDir(dir).names,
          ...prerequisiteEvidenceInModDir(dir).names,
        ])],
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
// v0.6.30: dedupe only while visible/unacted. Previously the
// signature was set on send and never cleared on act/dismiss/
// cancel/failure, so one click silenced that missing set for the
// whole session (live 21:46 EST: cancelled three installs,
// notification never returned though masters still missing).
const missingDepsNotice = { signature: '', acted: false };
const missingMastersNotice = { signature: '', acted: false };
function noticeProfileId(api) {
  try {
    const profile = activeFallout34Profile(api);
    return profile ? profile.id : '';
  } catch (err) { return ''; }
}
function rearmMissingNotifications() {
  missingDepsNotice.acted = false;
  missingMastersNotice.acted = false;
  lastMissingSignature = '';
  lastMissingMasterSignature = '';
  try { notifiedSignatures.clear(); } catch (err) { /* early */ }
}
function isUserCancelError(err) {
  const text = `${(err && err.name) || ''} ${(err && err.message) || err || ''}`;
  return /UserCanceled|ProcessCanceled|cancel/i.test(text);
}
// v0.6.32 (live report 22:10 EST): Vortex's native "Some mod
// dependencies are not fulfilled" notification is the sole
// surface for prerequisites carried as base-mod requires
// rules. Our duplicate still-missing / missing-prerequisites
// notification stacked above it. Native does not cover:
// source FO3/NV mods (no base rule), Dead Money DLC (no
// rule), wrong-variant installs (rule reads fulfilled by
// the wrong file). Those keep our notification.
function nativeRuleCoveredDependency(entry) {
  if (!entry || !entry.missing) return false;
  if (entry.key === 'opt-dead-money') return false;
  if (entry.state === 'wrong-variant' || entry.wrongVariant) {
    return false;
  }
  return (entry.kind === 'fo4' || entry.kind === 'optional')
    && (entry.state === 'missing' || entry.state === 'disabled');
}

// v0.6.35 regression fix (live 22:28 EST): v0.6.34 claimed
// base-mod unfulfilled rules and sent our own bottom
// notification, but both notifications stacked again. Vortex
// checkRulesFulfilled only consults result[0] of the
// unfulfilled-rules emitAndAwait, so another handler's false
// (registered before ours) wins and our claim return is
// ignored in Vortex 2.10.1; legitimate suppression is not
// available to this extension. Restore v0.6.32: Vortex native
// notification is the sole surface, handler never claims and
// never sends ours for rule-covered prerequisites. After a
// cancel/skip-all pass (cancel changes no mods, so Vortex
// does not recheck on its own), trigger Vortex's own
// update-conflicts-and-rules recheck so the native
// notification returns. Native More -> Unresolved -> Install
// confirmation remains Vortex's path; Check setup Install
// required mods stays the direct-to-prompts action.
let nativeRecheckInFlight = false;
function triggerNativeUnfulfilledRecheck(api) {
  if (nativeRecheckInFlight) return false;
  try {
    if (!baseModExists(api)) return false;
  } catch (err) { /* harness state: proceed */ }
  try {
    if (typeof collectionSession === 'function'
      && collectionSession(api)) return false;
  } catch (err) { /* proceed */ }
  nativeRecheckInFlight = true;
  const done = () => { nativeRecheckInFlight = false; };
  try {
    if (api && typeof api.emitAndAwait === 'function') {
      Promise.resolve(api.emitAndAwait(
        'update-conflicts-and-rules', false))
        .then(done, done);
      return true;
    }
    if (api && api.events
      && typeof api.events.emit === 'function') {
      api.events.emit('update-conflicts-and-rules', false);
      setTimeout(done, 3000);
      return true;
    }
  } catch (err) { done(); return false; }
  done();
  return false;
}
function handleUnfulfilledRules(api, profileId, modId, rules) {
  void profileId; void rules;
  if (modId === BASE_MOD_ID) {
    stampRequiredModTags(api);
    stampOptionalPrerequisiteTags(api);
  }
  // Never claim: return false so Vortex native notification
  // is the only one (v0.6.32 sole surface, restored).
  return false;
}
// v0.6.36 (22:33-22:34 EST clarification): neither popup in
// the native path is ours. Vortex native notification -> native
// Unresolved mod-list popup (keep both: "get rid of yours
// and keep vortexs native one") -> clicking Install Dependencies
// there calls native installDependencies silent=false, which
// shows a SECOND confirmation (InstallManager.showMemoDialog,
// Vortex 2.10.1): title "Install Dependencies", bbcode
// "{{modName}} requires the following dependencies:", checkbox
// "Do this for all dependencies", buttons Don't install/Install.
// Only that second popup goes: notification -> mod
// list -> Install Dependencies -> straight download prompts.
// No legitimate API/event suppresses the memo (batch-context
// remember is internal to Vortex modules; claim suppression
// regressed in v0.6.34). Scoped auto-confirm instead: subscribe
// to the store, match the memo dialog EXACTLY (type, title,
// bbcode marker, parameters.modName === base mod, remember
// checkbox, action labels), then resolve it as Install exactly
// as Vortex closeDialog does (DISMISS_MODAL_DIALOG dispatch +
// global.__dialogCallbacks[id]('Install', {remember:false}),
// callbacks are global-shared across extensions per
// actions/notifications.ts). Subscription fires synchronously
// on the SHOW_MODAL_DIALOG dispatch, before render, so the
// dialog should never paint. Any mismatch/uncertainty: leave
// the dialog alone (fail safe). Other mods/dialogs untouched.
// Native notification is never dismissed or replaced.
// v0.6.37 live mismatch: matcher never fired.
// Vortex InstallManager.showMemoDialog builds bbcode via
// t('{{modName}} requires...', {replace:{modName:name}}), so
// dispatched bbcode is ALREADY substituted: 'Fallout 34
// requires the following dependencies:<br/>[h4]Require
// Download & Install[/h4]...' — placeholder never present.
// v0.6.36 required placeholder, fail-safe left dialog.
// Accept substituted exact form (and placeholder form for
// older/other Vortex builds), everything else exact.
function dependencyMemoMismatchReasons(dialog) {
  const reasons = [];
  if (!dialog || typeof dialog !== 'object') return ['not-object'];
  if (dialog.type !== 'question') reasons.push('type');
  if (dialog.title !== 'Install Dependencies') reasons.push('title');
  const actions = dialog.actions || [];
  if (actions.length !== 2 || actions[0] !== "Don't install"
    || actions[1] !== 'Install') reasons.push('actions');
  const content = dialog.content || {};
  const params = content.parameters || {};
  if (params.modName !== BASE_MOD_ID) reasons.push('modName');
  const bbcode = String(content.bbcode || '');
  if (!bbcode.startsWith(
    `${BASE_MOD_ID} requires the following dependencies:`)
    && !bbcode.includes(
      '{{modName}} requires the following dependencies:')) {
    reasons.push('bbcode');
  }
  const checkboxes = content.checkboxes || [];
  if (checkboxes.length !== 1 || checkboxes[0].id !== 'remember'
    || checkboxes[0].text !== 'Do this for all dependencies') {
    reasons.push('checkbox');
  }
  if (typeof dialog.id !== 'string' || !dialog.id.length) {
    reasons.push('id');
  }
  return reasons;
}
function isFallout34DependencyMemoDialog(dialog) {
  return dependencyMemoMismatchReasons(dialog).length === 0;
}
const loggedMemoNearMatchIds = new Set();
const memoCallbackRetryIds = new Set();
const autoConfirmedMemoDialogIds = new Set();
let dependencyMemoWatcherInstalled = false;
function autoConfirmDependencyMemoDialogs(api) {
  let dialogs = [];
  try {
    const state = api.getState() || {};
    dialogs = (((state.session || {}).notifications || {})
      .dialogs) || [];
  } catch (err) { return 0; }
  let confirmed = 0;
  (dialogs || []).forEach((dialog) => {
    if (!isFallout34DependencyMemoDialog(dialog)) {
      // Near-match diagnostic, once per dialog id, no spam:
      // title or bbcode marker present but exact match failed.
      try {
        const bb = String(((dialog || {}).content || {}).bbcode || '');
        const near = dialog && dialog.id
          && (dialog.title === 'Install Dependencies'
            || bb.includes('requires the following dependencies:'));
        if (near && !loggedMemoNearMatchIds.has(dialog.id)) {
          loggedMemoNearMatchIds.add(dialog.id);
          log('warn', 'fallout34: dependency memo dialog '
            + 'near-match not auto-confirmed',
            { dialogId: dialog.id,
              reasons: dependencyMemoMismatchReasons(dialog),
              modName: (((dialog.content || {}).parameters)
                || {}).modName });
        }
      } catch (err) { /* diagnostic only */ }
      return;
    }
    if (autoConfirmedMemoDialogIds.has(dialog.id)) return;
    // Only while Fallout 34 is the active game; uncertain
    // active-game read leaves the dialog for the user.
    try {
      if (!isFallout34Active(api)) return;
    } catch (err) { return; }
    const callbacks = (typeof global !== 'undefined')
      ? global.__dialogCallbacks : null;
    const cb = callbacks && callbacks[dialog.id];
    if (typeof cb !== 'function') {
      // Vortex showDialog dispatches SHOW_MODAL_DIALOG BEFORE
      // registering DialogCallbacks[id] (actions/notifications
      // .ts), so synchronous store subscriber sees dialog with
      // no callback yet and no later dispatch retries it.
      // Defer one tick and re-scan; callback exists by then.
      if (!memoCallbackRetryIds.has(dialog.id)) {
        memoCallbackRetryIds.add(dialog.id);
        setTimeout(() => {
          memoCallbackRetryIds.delete(dialog.id);
          try { autoConfirmDependencyMemoDialogs(api); }
          catch (err) { /* fail safe: dialog left to user */ }
        }, 0);
      }
      return;
    }
    autoConfirmedMemoDialogIds.add(dialog.id);
    try {
      api.store.dispatch({
        type: 'DISMISS_MODAL_DIALOG', payload: dialog.id,
      });
    } catch (err) { /* callback below still resolves */ }
    try {
      cb('Install', { remember: false });
      confirmed += 1;
      log('info', 'fallout34: auto-confirmed dependency '
        + 'install memo dialog (second confirmation removed)',
        { dialogId: dialog.id });
    } catch (err) {
      log('warn', 'fallout34: dependency memo auto-confirm '
        + 'failed; dialog left to user', err);
    } finally {
      try { delete callbacks[dialog.id]; } catch (err) { /* */ }
    }
  });
  return confirmed;
}
function installDependencyMemoWatcher(api) {
  if (dependencyMemoWatcherInstalled) return false;
  if (!api || !api.store
    || typeof api.store.subscribe !== 'function') return false;
  dependencyMemoWatcherInstalled = true;
  api.store.subscribe(() => {
    try { autoConfirmDependencyMemoDialogs(api); }
    catch (err) { /* never break Vortex store subscribers */ }
  });
  return true;
}
function notifyInstallStillMissing(api, names, reason, retry, title) {
  if (!names || !names.length) return false;
  try {
    api.sendNotification({
      id: 'fallout34-install-still-missing', type: 'warning',
      title: title || 'Fallout 34: still missing',
      message: `${shortNameList(names)} — ${reason}`,
      actions: [{
        title: 'Retry install',
        action: (dismiss) => { dismiss(); retry(); },
      }, {
        title: 'View setup',
        action: (dismiss) => { dismiss(); openFallout34Page(api); },
      }],
    });
    return true;
  } catch (err) { return false; }
}
function notifyMissingDependencies(api, entries, force) {
  // Rule-covered prerequisites: Vortex native unfulfilled
  // notification only (v0.6.32). Ours names only what native
  // cannot see (source mods, Dead Money, wrong variant, or
  // entries with no rule kind, e.g. disabled-prerequisite
  // reconciliation while the base mod itself is off).
  const nativeSent = false; // native notification sole surface
  const missing = (entries || []).filter(
    (e) => e.missing && e.state !== 'deploy-needed'
      && !nativeRuleCoveredDependency(e));
  const signature = `${noticeProfileId(api)}:`
    + missing.map((e) => `${e.key}:${e.runtimeKey || ''}:`
      + `${e.state || (e.wrongVariant ? 'wrong' : 'missing')}`)
      .sort().join('|');
  if (missing.length === 0) {
    lastMissingSignature = '';
    missingDepsNotice.signature = '';
    missingDepsNotice.acted = false;
    return nativeSent;
  }
  if (!force && signature === missingDepsNotice.signature
    && !missingDepsNotice.acted) return nativeSent;
  missingDepsNotice.signature = signature;
  missingDepsNotice.acted = false;
  lastMissingSignature = signature;
  const disabledOnly = missing.every((e) => e.state === 'disabled');
  api.sendNotification({
    id: 'fallout34-missing-prerequisites', type: 'warning',
    title: disabledOnly ? 'Prerequisites disabled' : 'Missing prerequisites',
    message: shortNameList(missing.map((e) => e.name)),
    actions: [{
      title: disabledOnly ? 'Enable prerequisites' : 'Install required mods',
      action: (dismiss) => {
        dismiss();
        missingDepsNotice.acted = true;
        if (disabledOnly) {
          enablePrerequisitesInProfile(api);
          deployModsAndWait(api);
        } else {
          installRequiredMods(api).catch((err) => log(
            'warn', 'fallout34: install required mods failed', err));
        }
      },
    }, {
      title: 'View setup',
      action: (dismiss) => {
        dismiss();
        missingDepsNotice.acted = true;
        openFallout34Page(api);
      },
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

// ---------------------------------------------------------------------------
// Atomic conversion state (v0.3.49, live testing: Bounty System_F34.esp
// AND original Bounty System.esp both enabled in dedicated load order).
// A converted plugin is deployable ONLY with a complete-success record
// (exit 0, output installed atomically). Converted output with no such
// record, or original+converted present together, is partial evidence
// from a failed/interrupted conversion: it is excluded from load
// order/plugins.txt/LOOT and purged before the next conversion, which
// then reconverts cleanly from the preserved original. Original
// FO3/FNV plugins are never deployable to dedicated Data at all.
// ---------------------------------------------------------------------------
function isConvertedPluginName(name) {
  return /_(?:F34|FNV34)\.(?:esm|esp|esl)$/i.test(String(name || ''));
}
function originalPluginNameForConverted(name) {
  return String(name || '').replace(/_(?:F34|FNV34)(\.(?:esm|esp|esl))$/i, '$1');
}
// v0.3.51 (live .49/.50 logs): the converter names mod output after
// the mod FOLDER, not the plugin — original 'Bounty System.esp' in
// folder 'Bounty System v1.0.0 - Initial Release 27783 1.0.0' wrote
// '...27783 1.0_F34.esp'. Predicted plugin-name counterparts are
// therefore not a completeness test. Converted output is any NEW
// _F34/_FNV34 plugin in the output that was not in the source;
// the converter log's 'wrote ..._F34.esp' lines name the actual
// files and are preferred for ordering/record mapping. Incomplete
// means zero converted plugins, nothing else.
function parseConvertedPluginWrites(text) {
  const names = [];
  const re = /(?:^|\n)\s*(?:mod-only:\s*)?wrote\s+(.+?\.(?:esm|esp|esl))(?::|\s|$)/gi;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    const base = m[1].trim().split(/[\\/]/).pop();
    if (base && isConvertedPluginName(base)
      && !names.some((n) => n.toLowerCase() === base.toLowerCase())) {
      names.push(base);
    }
  }
  return names;
}
// v0.3.56 (live .54/.55): source-cache lost the original plugin in
// the External Changes delete chain; converter ran on an empty mod
// folder, wrote an empty light 'carrier' plugin (+0 files, no
// archives) and exit 0 was declared Conversion complete. False
// success is unacceptable: no original plugin in converter input,
// a no-plugin/empty-carrier log, or carrier-only output (tiny
// converted plugin(s), no archives, no other files) is a FAILURE.
const CARRIER_PLUGIN_MAX_BYTES = 4096;
// v0.5.6 (live Custom Vector Maps): a legitimate FO3/FNV mod may
// be texture/loose-only with NO plugin at all. The converter
// explicitly supports that shape ('no plugin in the mod: X is an
// empty light plugin carrying its archives'); the empty-source
// false success is the same carrier with +0 files. Distinguish by
// actual asset payload in the source/output, never by plugin
// presence alone. Docs/screenshots/FOMOD files are not payload.
const LOOSE_PAYLOAD_DIRS = new Set(['meshes', 'textures', 'sound',
  'music', 'video', 'scripts', 'interface', 'materials', 'shaders',
  'strings', 'lodsettings', 'vis', 'mcm', 'config']);
const LOOSE_PAYLOAD_EXTS = new Set(['dds', 'nif', 'kf', 'hkt', 'tri',
  'egm', 'egt', 'wav', 'mp3', 'ogg', 'xwm', 'fuz', 'lip', 'bik',
  'swf', 'pex', 'psc', 'bsa', 'ba2']);
function isLoosePayloadFile(rel) {
  const norm = String(rel || '').replace(/\\/g, '/')
    .replace(/^\.\//, '');
  const lower = norm.toLowerCase();
  if (!lower || lower.startsWith(`${SOURCE_FILES_DIR.toLowerCase()}/`)
    || lower.includes('/fomod/') || lower.startsWith('fomod/')) {
    return false;
  }
  const base = lower.split('/').pop();
  if (base === 'modconv_report.json'
    || /\.(?:esm|esp|esl)$/.test(base)) return false;
  const ext = base.includes('.') ? base.split('.').pop() : '';
  if (LOOSE_PAYLOAD_EXTS.has(ext)) return true;
  const parts = lower.split('/').filter(Boolean);
  // Asset under a known loose dir (root, Data/, or wrapper/Data/).
  // Interface/config text/xml/ini counts; root readme does not.
  return parts.slice(0, -1).some((part) => LOOSE_PAYLOAD_DIRS.has(part))
    && !['md', 'jpg', 'jpeg', 'png', 'gif', 'pdf', 'html'].includes(ext);
}
function loosePayloadFilesInDir(dir, fsx) {
  if (!dir) return [];
  try {
    return listRelativeFiles(dir, fsx || nodeFs)
      .filter(isLoosePayloadFile);
  } catch (err) { return []; }
}
// v0.5.7 (live Custom Vector Maps report): the converter does NOT
// carry loose assets for a no-plugin mod — it wrote the carrier
// plugin with archives [] and files [] (+0 files), so .5.6 still
// failed validation and deployment halted. Loose-only mods bypass
// the converter entirely: original payload assets are installed
// into staging as-is (normalised layout: wrapper/Data stripped,
// docs/FOMOD/Source Files excluded, no carrier plugin), recorded
// complete, and deploy like any FO4 loose-file mod.
function looseOnlyInstallPlan(cacheDir, fsx) {
  const f = fsx || nodeFs;
  const payload = listRelativeFiles(cacheDir, f)
    .filter(isLoosePayloadFile);
  const seen = new Set();
  return normalizeArchiveFiles(payload)
    .map((entry) => ({
      source: String(entry.source).replace(/\\/g, '/'),
      destination: String(entry.destination).replace(/\\/g, '/'),
    }))
    .filter((entry) => {
      const key = entry.destination.toLowerCase();
      if (!entry.destination || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}
function installLooseOnlyAssets(cacheDir, outDir, fsx) {
  const f = fsx || nodeFs;
  const plan = looseOnlyInstallPlan(cacheDir, f);
  try { f.rmSync(outDir, { recursive: true, force: true }); }
  catch (err) { /* fresh */ }
  f.mkdirSync(outDir, { recursive: true });
  plan.forEach((entry) => {
    const dest = path.join(outDir, ...entry.destination.split('/'));
    f.mkdirSync(path.dirname(dest), { recursive: true });
    const srcFile = path.join(cacheDir, ...entry.source.split('/'));
    f.copyFileSync(srcFile, dest);
    try {
      const st = f.statSync(srcFile);
      f.utimesSync(dest, st.atime, st.mtime);
    } catch (err) { /* mtime only feeds external-change reconcile */ }
  });
  return plan.map((entry) => entry.destination);
}
function pluginStatsInDir(dir, fsx) {
  const f = fsx || nodeFs;
  const stats = [];
  if (!dir) return stats;
  [dir, path.join(dir, 'Data')].forEach((candidate) => {
    let entries = [];
    try { entries = f.readdirSync(candidate); } catch (err) { return; }
    entries.filter((name) => /\.(?:esm|esp|esl)$/i.test(name))
      .forEach((name) => {
        if (stats.some((pl) => pl.name.toLowerCase()
          === name.toLowerCase())) return;
        let size = 0;
        try { size = f.statSync(path.join(candidate, name)).size; }
        catch (err) { size = 0; }
        stats.push({ name, size, dir: candidate });
      });
  });
  return stats;
}
function archiveNamesInDir(dir, fsx) {
  const f = fsx || nodeFs;
  const names = [];
  if (!dir) return names;
  [dir, path.join(dir, 'Data')].forEach((candidate) => {
    let entries = [];
    try { entries = f.readdirSync(candidate); } catch (err) { return; }
    entries.filter((name) => /\.ba2$/i.test(name)).forEach((name) => {
      if (!names.some((n) => n.toLowerCase() === name.toLowerCase())) {
        names.push(name);
      }
    });
  });
  return names;
}
// Inspect a folder that claims to hold converted output. Carrier-only
// = converted plugin(s) present but every one tiny, no BA2 archives
// and no other payload files — the empty light plugin convert_mod
// writes for a mod folder containing no plugin at all.
function inspectConvertedOutputDir(dir, fsx) {
  const f = fsx || nodeFs;
  const plugins = pluginStatsInDir(dir, f);
  const converted = plugins.filter((pl) => isConvertedPluginName(pl.name));
  const originals = plugins.filter((pl) => !isConvertedPluginName(pl.name));
  const archives = archiveNamesInDir(dir, f);
  let otherFiles = [];
  try {
    otherFiles = listRelativeFiles(dir, f).filter((rel) => {
      const base = rel.split('/').pop();
      return !/\.(?:esm|esp|esl|ba2)$/i.test(base)
        && !rel.startsWith(`${SOURCE_FILES_DIR}/`)
        && base !== 'modconv_report.json';
    });
  } catch (err) { otherFiles = []; }
  const payloadFiles = otherFiles.filter(isLoosePayloadFile);
  const carrierOnly = converted.length > 0
    && converted.every((pl) => pl.size <= CARRIER_PLUGIN_MAX_BYTES)
    && archives.length === 0 && payloadFiles.length === 0;
  return { plugins, converted, originals, archives, otherFiles,
    payloadFiles, carrierOnly };
}
function converterLogShowsNoPlugin(text) {
  const t = String(text || '');
  return /no plugin in the mod/i.test(t)
    || /empty light plugin/i.test(t)
    || /plugins:\s*\(none\)/i.test(t);
}
function validateConvertedOutput(input) {
  const opts = input || {};
  const outputPlugins = pluginNamesOf(opts.outputPlugins);
  const sourcePlugins = pluginNamesOf(
    opts.sourcePlugins || opts.originalNames)
    .filter((name) => !isConvertedPluginName(name));
  const sourceNames = new Set(pluginNamesOf(
    opts.sourcePlugins || opts.originalNames)
    .map((name) => name.toLowerCase()));
  const logText = opts.logText || opts.tail || '';
  const logPlugins = parseConvertedPluginWrites(logText);
  const converted = outputPlugins.filter((name) => (
    isConvertedPluginName(name)
    && !sourceNames.has(name.toLowerCase())));
  // Log-named files first (actual converter output), then any other
  // new converted plugins found in the output folder.
  const convertedPlugins = [
    ...logPlugins.filter((name) => converted.some(
      (c) => c.toLowerCase() === name.toLowerCase()))
      .map((name) => converted.find(
        (c) => c.toLowerCase() === name.toLowerCase())),
    ...converted.filter((name) => !logPlugins.some(
      (c) => c.toLowerCase() === name.toLowerCase())),
  ];
  const originalInOutput = outputPlugins.filter((name) => (
    !isConvertedPluginName(name)
    && sourceNames.has(name.toLowerCase())));
  // v0.3.56 false-success guards, v0.5.6 loose-only exception:
  // sourcePlugins explicitly empty is only source-missing when the
  // converter input also held no asset payload. A texture/loose-
  // only mod (Custom Vector Maps) legitimately converts to a
  // carrier plugin + archives, or loose converted assets with no
  // plugin at all. Empty input / carrier with no payload fails.
  const sourcePayloadFiles = (opts.sourcePayloadFiles
    || opts.sourceLooseFiles || []).filter(isLoosePayloadFile);
  const sourceDeclared = opts.sourcePlugins !== undefined
    || opts.originalNames !== undefined;
  const looseOnly = sourceDeclared && sourcePlugins.length === 0
    && sourcePayloadFiles.length > 0;
  const sourceMissing = sourceDeclared && sourcePlugins.length === 0
    && !looseOnly;
  const stats = opts.outputPluginStats || [];
  const convertedStats = stats.filter((pl) => pl && pl.name
    && convertedPlugins.some((name) => name.toLowerCase()
      === String(pl.name).toLowerCase()));
  const archives = opts.outputArchives || [];
  const otherFiles = opts.outputOtherFiles || [];
  const outputPayloadFiles = [
    ...archives,
    ...(opts.outputPayloadFiles || otherFiles)
      .filter(isLoosePayloadFile),
  ];
  const hasOutputPayload = outputPayloadFiles.length > 0;
  const carrierByStats = convertedPlugins.length > 0
    && convertedStats.length === convertedPlugins.length
    && convertedStats.every((pl) => (pl.size || 0)
      <= CARRIER_PLUGIN_MAX_BYTES)
    && !hasOutputPayload
    && (opts.outputArchives !== undefined
      || opts.outputOtherFiles !== undefined
      || opts.outputPayloadFiles !== undefined);
  const carrierOnly = carrierByStats
    || (converterLogShowsNoPlugin(logText)
      && !hasOutputPayload
      && (opts.outputArchives !== undefined
        || opts.outputOtherFiles !== undefined
        || opts.outputPayloadFiles !== undefined
        || looseOnly || sourceMissing));
  // Plugin-bearing source still requires a converted plugin.
  // Loose-only source requires converted payload (carrier optional).
  const noConvertedPlugin = convertedPlugins.length === 0
    && !looseOnly;
  const noLooseOutput = looseOnly && !hasOutputPayload;
  const reason = sourceMissing ? 'source-missing'
    : carrierOnly ? 'carrier-only'
      : noLooseOutput ? 'no-loose-output'
        : noConvertedPlugin ? 'no-converted-plugin' : '';
  return {
    outputPlugins,
    convertedPlugins,
    logPlugins,
    originalInOutput,
    sourceMissing,
    looseOnly,
    sourcePayloadFiles,
    outputPayloadFiles,
    carrierOnly,
    reason,
    incomplete: !!reason,
  };
}
// Partial converted plugins must never be converter INPUT: live log
// showed 'loadorder: Bounty System_F34.esp skipped, masters not
// loaded' and the partial counted as a second mod plugin to convert.
// Strip _F34/_FNV34 plugins (and same-stem archives) from the
// source-cache copy before spawning the converter. The preserved
// originals stay; staging itself is untouched here.
function stripConvertedPluginsFromDir(dir, fsx) {
  const f = fsx || nodeFs;
  const removed = [];
  const walk = (candidate, depth) => {
    if (!candidate || depth > 4) return;
    let entries = [];
    try { entries = f.readdirSync(candidate, { withFileTypes: true }); }
    catch (err) { return; }
    const stems = new Set();
    entries.forEach((entry) => {
      const name = typeof entry === 'string' ? entry : entry.name;
      const isDir = entry && typeof entry.isDirectory === 'function'
        ? entry.isDirectory() : false;
      if (isDir) { walk(path.join(candidate, name), depth + 1); return; }
      if (isConvertedPluginName(name)) {
        stems.add(name.replace(/\.(?:esm|esp|esl)$/i, '').toLowerCase());
        try {
          f.rmSync(path.join(candidate, name), { force: true });
          removed.push(path.join(candidate, name));
        } catch (err) { /* converter input check below still runs */ }
      }
    });
    entries.forEach((entry) => {
      const name = typeof entry === 'string' ? entry : entry.name;
      const lower = String(name).toLowerCase();
      const isArchive = [...stems].some((stem) => lower === `${stem}.ba2`
        || lower === `${stem} - main.ba2`
        || lower === `${stem} - textures.ba2`
        || lower === `${stem} - voices.ba2`);
      if (!isArchive) return;
      try {
        f.rmSync(path.join(candidate, name), { force: true });
        removed.push(path.join(candidate, name));
      } catch (err) { /* best effort */ }
    });
  };
  walk(dir, 0);
  return removed;
}
function listOutputPluginNames(outDir, fsx) {
  const f = fsx || nodeFs;
  const names = [];
  [outDir, outDir ? path.join(outDir, 'Data') : ''].forEach((dir) => {
    if (!dir) return;
    let entries = [];
    try { entries = f.readdirSync(dir); } catch (err) { return; }
    entries.filter((name) => /\.(?:esm|esp|esl)$/i.test(name))
      .forEach((name) => {
        if (!names.some((n) => n.toLowerCase() === name.toLowerCase())) {
          names.push(name);
        }
      });
  });
  return names;
}
function pluginNamesOf(list) {
  return (list || []).map((entry) => (typeof entry === 'string'
    ? entry : entry && entry.name)).filter(Boolean);
}
function descriptorPluginNameSets(desc, rec) {
  const staging = [...new Set([
    ...pluginNamesOf(desc && desc.stagingPlugins),
    ...pluginNamesOf(desc && desc.pluginNames),
  ])];
  const original = [...new Set([
    ...pluginNamesOf(desc && desc.originalPlugins),
  ])];
  const stagingOriginalNames = staging.filter(
    (name) => !isConvertedPluginName(name));
  const stagingConvertedNames = staging.filter(isConvertedPluginName);
  const recordedOriginalNames = pluginNamesOf(rec && rec.originalPlugins)
    .filter((name) => !isConvertedPluginName(name));
  const originalNames = [...new Set([
    ...original.filter((name) => !isConvertedPluginName(name)),
    ...recordedOriginalNames,
    ...stagingOriginalNames,
    // Folder-named converted output (v0.3.51) does not strip back to
    // the original plugin name, so derivation is only a fallback
    // when no recorded originals exist.
    ...(recordedOriginalNames.length || (rec && rec.looseOnly)
      ? [] : [
        ...stagingConvertedNames.map(originalPluginNameForConverted),
        ...pluginNamesOf(rec && rec.outputPlugins)
          .map(originalPluginNameForConverted),
      ]),
  ])];
  const convertedNames = [...new Set([
    ...stagingConvertedNames,
    ...pluginNamesOf(rec && rec.outputPlugins)
      .filter(isConvertedPluginName),
    ...originalNames.map((name) => convertedPluginName(
      name, desc && desc.origin)),
  ])];
  return {
    staging, stagingOriginalNames, stagingConvertedNames,
    originalNames, convertedNames,
  };
}
function conversionStateForDescriptor(desc, rec, dataNames) {
  const sets = descriptorPluginNameSets(desc, rec);
  const data = new Set((dataNames || [])
    .map((name) => String(name).toLowerCase()));
  const dataOriginalNames = sets.originalNames.filter(
    (name) => data.has(name.toLowerCase()));
  const dataConvertedNames = sets.convertedNames.filter(
    (name) => data.has(name.toLowerCase()));
  const convertedPresent = sets.stagingConvertedNames.length > 0
    || dataConvertedNames.length > 0
    || pluginNamesOf(rec && rec.outputPlugins)
      .some(isConvertedPluginName);
  // v0.3.53 (live .52): Bigguns converted successfully, then Deploy
  // reconverted it and both converted mods vanished from the load
  // order. Cause: a stale ORIGINAL plugin still sitting in dedicated
  // Data beside the converted plugin counted as both-present
  // partial evidence, overriding the explicit complete record;
  // partial cleanup then purged the converted staging and deleted
  // the record. Staging is the truth about conversion state: only
  // original+converted together IN STAGING is partial evidence.
  // An original in Data is stale deployment to remove/exclude,
  // never a reason to destroy a completed conversion.
  const stagingBothPresent = sets.stagingOriginalNames.length > 0
    && sets.stagingConvertedNames.length > 0;
  const dataBothPresent = dataOriginalNames.length > 0
    && dataConvertedNames.length > 0;
  const bothPresent = stagingBothPresent;
  const outputOnly = sets.stagingConvertedNames.length > 0
    && !sets.stagingOriginalNames.length;
  const archiveNames = [...new Set([
    ...pluginNamesOf(desc && desc.archiveNames),
    ...pluginNamesOf(desc && desc.stagingArchives),
  ])];
  const hasConvertedArchive = archiveNames.some((name) => {
    const lower = String(name).toLowerCase();
    return lower.endsWith('.ba2') && sets.stagingConvertedNames
      .some((plugin) => {
        const stem = plugin.replace(/\.(?:esm|esp|esl)$/i, '')
          .toLowerCase();
        return lower === `${stem}.ba2`
          || lower.startsWith(`${stem} - `);
      });
  });
  const explicitComplete = !!(rec && rec.complete === true
    && rec.exitCode === 0);
  const explicitIncomplete = !!(rec && (rec.complete === false
    || (rec.exitCode !== undefined && rec.exitCode !== 0)));
  // Legacy records (pre-v0.3.49) carry no complete flag. Infer
  // completion only from clean evidence: record + converted staging
  // only + no original beside it in staging.
  const legacyComplete = !!(rec && !explicitIncomplete
    && rec.convertedAt && pluginNamesOf(rec.outputPlugins).length
    && outputOnly);
  // Record lost (deleted/never persisted) but staging holds only
  // converted output plus its BA2 archive: that staging shape is
  // only produced by the atomic install after exit 0, so infer
  // complete and let the pipeline rebuild the record. Never purge
  // or reconvert output-only staging.
  const inferredComplete = !explicitComplete && !legacyComplete
    && outputOnly && hasConvertedArchive;
  const stagingPayloadNames = [...new Set([
    ...(desc && desc.loosePayloadNames || []),
    ...(desc && desc.payloadNames || []),
  ].filter(isLoosePayloadFile))];
  // v0.5.6: loose-only conversion may install converted assets
  // with a carrier plugin, or no plugin at all. Explicit complete
  // record + payload still in staging (or its BA2) is complete;
  // payload alone without a record is indistinguishable from an
  // unconverted loose mod, so it is never inferred complete.
  const looseOnlyComplete = explicitComplete && !!(rec && rec.looseOnly)
    && !sets.stagingOriginalNames.length
    && (stagingPayloadNames.length > 0 || archiveNames.length > 0
      || sets.stagingConvertedNames.length > 0);
  const complete = (explicitComplete || legacyComplete
    || inferredComplete) && !stagingBothPresent
    && (sets.stagingConvertedNames.length > 0 || looseOnlyComplete);
  const partial = !!desc && (desc.origin === 'fo3' || desc.origin === 'fnv')
    && !isRequiredSourceDescriptor(desc)
    && convertedPresent && !complete
    && (stagingBothPresent || explicitIncomplete
      || (dataBothPresent && !outputOnly));
  return {
    ...sets, dataOriginalNames, dataConvertedNames,
    convertedPresent, bothPresent, stagingBothPresent,
    dataBothPresent, outputOnly, archiveNames,
    hasConvertedArchive, complete, partial, stagingPayloadNames,
    looseOnly: !!(rec && rec.looseOnly), looseOnlyComplete,
    explicitComplete, legacyComplete, inferredComplete,
  };
}
function isCompleteConversionRecord(desc, rec, dataNames) {
  return conversionStateForDescriptor(desc, rec, dataNames).complete;
}
// Plugin names that must never enter dedicated load order /
// plugins.txt / LOOT: every FO3/FNV original, required-source
// originals, and converted output of partial (incomplete) mods.
function excludedSourcePluginNames(described, records, dataNames) {
  const excluded = new Map();
  const add = (name, reason) => {
    if (name) excluded.set(String(name).toLowerCase(), reason);
  };
  (described || []).forEach((desc) => {
    if (!desc || desc.id === BASE_MOD_ID) return;
    if (isRequiredSourceDescriptor(desc)) {
      descriptorPluginNameSets(desc, (records || {})[desc.id])
        .originalNames.forEach((name) => add(name, 'required-source'));
      return;
    }
    if (desc.origin !== 'fo3' && desc.origin !== 'fnv') return;
    const rec = (records || {})[desc.id];
    const state = conversionStateForDescriptor(desc, rec, dataNames);
    state.originalNames.forEach((name) => add(name, 'source-original'));
    if (state.partial) {
      state.convertedNames.forEach(
        (name) => add(name, 'partial-conversion'));
    }
  });
  REQUIRED_SOURCE_MODS.forEach((mod) => (mod.plugins || [])
    .forEach((glob) => {
      // Glob names are patterns; concrete stray names are caught by
      // isRequiredSourcePluginName at scan time.
      if (!glob.includes('*')) add(glob, 'required-source');
    }));
  return excluded;
}
function isSourceOriginalPlugin(plugin, excluded) {
  if (!plugin || !plugin.name) return false;
  const name = String(plugin.name);
  if (isConvertedPluginName(name)) {
    return !!(excluded
      && excluded.get(name.toLowerCase()) === 'partial-conversion');
  }
  if (excluded && excluded.has(name.toLowerCase())) return true;
  if (isRequiredSourcePluginName(name)) return true;
  const masters = (plugin.masters || [])
    .map((master) => String(master).toLowerCase());
  // A plugin mastering the original FO3/FNV base can only be an
  // unconverted original; converted output masters Fallout34.esm /
  // FalloutNV34.esm. This catches strays with no descriptor at all.
  if (masters.includes('fallout3.esm')
    || masters.includes('falloutnv.esm')) return true;
  if ((plugin.origin === 'fo3' || plugin.origin === 'fnv')
    && plugin.modId) return true;
  return false;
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
    if (desc.origin === 'fo3' || desc.origin === 'fnv') {
      // Only COMPLETE converted output is deployable (v0.3.49).
      // Mapping an awaiting original's name to its future
      // _F34/_FNV34 name, or partial output from a failed
      // conversion, must not satisfy another plugin's master.
      if (!isCompleteConversionRecord(desc, records[desc.id],
        opts.dataPlugins)) return;
      descriptorStagingPlugins(desc).forEach((plugin) => {
        if (plugin && plugin.name && isConvertedPluginName(plugin.name)) {
          deployable.add(String(plugin.name).toLowerCase());
        }
      });
      (((records[desc.id] || {}).outputPlugins) || [])
        .forEach((n) => deployable.add(String(n).toLowerCase()));
      return;
    }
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
      // Original base masters (Fallout3.esm, FalloutNV.esm, DLC)
      // are satisfied by their converted counterparts once the
      // base exists — Fallout3.esm -> Fallout34.esm etc. Flagging
      // the original name after a successful base conversion was
      // the v0.3.48 live false positive (awaiting FO3 mod whose
      // original header names Fallout3.esm).
      if (mapped.kind === 'base'
        && (opts.basePending
          || deployable.has(mapped.converted.toLowerCase()))) return;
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
  // Awaiting source mods: originals are not FO4 deployables and
  // must never be validated as such, including a stray copy that
  // reached dedicated Data before conversion (v0.3.48 live:
  // Bounty System.esp flagged for Fallout3.esm). Record every
  // original/staging name as owned so the unmanaged-Data pass
  // below cannot re-flag it.
  described.forEach((desc) => {
    if (!pendingIds.has(desc.id)) return;
    [...descriptorOriginalPlugins(desc),
      ...descriptorStagingPlugins(desc)].forEach((plugin) => {
      if (plugin && plugin.name) {
        ownedNames.add(String(plugin.name).toLowerCase());
      }
    });
  });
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
      // Arbitrary awaiting FO3/FNV originals (not just required
      // source mods): staging still holds the original plugin,
      // which deploys to source Data / holding, never dedicated
      // FO4 Data. Only converted output (_F34/_FNV34 or recorded
      // output) is validated here; originals are owned above so
      // stray Data copies are not re-flagged (v0.3.48).
      if ((desc.origin === 'fo3' || desc.origin === 'fnv')
        && !/_(?:F34|FNV34)\.(?:esm|esp|esl)$/i.test(plugin.name)
        && !(((records[desc.id] || {}).outputPlugins) || [])
          .some((n) => String(n).toLowerCase()
            === String(plugin.name).toLowerCase())) {
        return;
      }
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
// v0.5.5: Origin table columns use short labels so every value
// fits one line at default column width. Long labels stay in
// load-order tables / prose where width is ours to set.
const ORIGIN_SHORT_LABELS = {
  fo3: 'FO3', fnv: 'NV', fo4: 'FO4', f34: 'F34',
};
function originShortLabel(origin) {
  return ORIGIN_SHORT_LABELS[origin] || ORIGIN_SHORT_LABELS.fo4;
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
  const excluded = opts.excludedPluginNames instanceof Map
    ? opts.excludedPluginNames
    : new Map((opts.excludedPluginNames || [])
      .map((name) => [String(name).toLowerCase(), 'source-original']));
  const plugins = (opts.plugins || [])
    .filter((plugin) => plugin && plugin.name
      && String(plugin.name).toLowerCase() !== 'fallout4.esm'
      // v0.3.49: originals + partial converted output never enter
      // the load order, whatever stored/current order claims.
      && !isSourceOriginalPlugin(plugin, excluded));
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

// The dependency surface (v0.6.29). Live report 2026-12-16:
// the old custom required-mods dialog was a wall of orange per-mod
// buttons over a wall of text. Install required mods now acts the
// same way collections install: one explicit click hands the
// Fallout 34 base mod's live requires rules (base required mods +
// ticked optional-component prerequisites, v0.6.28) to Vortex's
// native install-from-dependencies flow, which prompts/downloads/
// installs/enables missing mods one by one through its own UI,
// browse downloadHint to the exact pinned file, free-account
// browser flow included. No custom dialog, no per-mod buttons.
// States route plainly: missing -> native install; wrong variant
// -> native browse-for-download of the exact pinned file (a tag
// rule with versionMatch '*' reads fulfilled by the wrong file, so
// rules alone would never refetch it); installed but disabled ->
// enable, then deploy; installed+enabled but deploy-needed ->
// deploy only, nothing downloads. Mixed missing + deploy-needed
// installs first, deployment after. Source FO3/NV prerequisites
// and Dead Money DLC cannot be fulfilled by base-mod rules, so
// they get one concise guidance notification that never blocks
// the native flow. Explicit user click only: never a startup
// popup, and never during an active collection install, where
// Vortex's own required phase owns these downloads (collection
// popup hand-off / pre-review hold untouched).
function baseModExists(api) {
  const mods = (((api.getState().persistent || {}).mods || {})[GAME_ID]) || {};
  return !!mods[BASE_MOD_ID];
}

// Pure routing plan over dependencyEntries output.
function requiredModsActionPlan(entries) {
  const missing = (entries || []).filter((e) => e && e.missing);
  const install = [];
  const guidance = [];
  const disabled = [];
  const deployNeeded = [];
  missing.forEach((e) => {
    if (e.state === 'disabled') { disabled.push(e); return; }
    if (e.state === 'deploy-needed') { deployNeeded.push(e); return; }
    // Source mods and Dead Money (no Nexus file) have no base-mod
    // rule Vortex could fulfil; guidance only.
    if (e.kind === 'source' || !e.url) { guidance.push(e); return; }
    install.push(e);
  });
  return { missing, install, guidance, disabled, deployNeeded };
}

function notifyRequiredModsGuidance(api, guidance) {
  if (!guidance || !guidance.length) return false;
  const parts = guidance.map((e) => (e.key === 'opt-dead-money'
    ? 'Dead Money DLC must be installed in your New Vegas folder'
    : `${e.name} — install it from within Fallout 34 `
      + '(Collections tab prerequisites, or download it while '
      + 'Fallout 34 is the active game), enable it, then deploy'));
  try {
    api.sendNotification({
      id: 'fallout34-required-guidance', type: 'warning',
      title: 'Fallout 34: still needed',
      message: parts.join('; ') + '.',
      actions: [{
        title: 'View setup',
        action: (dismiss) => { dismiss(); openFallout34Page(api); },
      }],
    });
  } catch (err) {
    log('warn', 'fallout34: guidance notification failed', err);
    return false;
  }
  return true;
}

// Tag a base-mod requires rule carries for this entry, matching
// dependencyRules / optionalDependencyRules.
function dependencyEntryRuleTag(entry) {
  if (!entry) return '';
  if (entry.kind === 'optional') {
    return `fallout34-optional-${entry.key}`;
  }
  const mod = REQUIRED_FO4_MODS.find((m) => m.key === entry.key);
  return mod ? requiredModTag(mod) : '';
}

// One exact-file download through Vortex's native browse prompt
// (the primitive downloadHint browse mode uses under the hood):
// used before the base mod exists (no carrier for rules), for
// wrong-variant files rules cannot refetch, and as fallback if a
// rule is missing. Sequential, one prompt at a time, like a
// collection install; download routing lands it in Fallout 34.
async function browseForDependencyResult(api, entry) {
  const instruction = entry.instruction
    || (`Download ${entry.name} — required by `
    + `${entry.requiredBy || 'Fallout 34'}.`
    + (entry.runtimeLabel
      ? ` Detected game version: ${entry.runtimeLabel}.` : '')
    + (entry.version ? ` Required version: ${entry.version}.` : '')
    + (entry.fileHint ? ` Pick exactly: ${entry.fileHint}.` : '')
    + (entry.note ? ` Note: ${entry.note}.` : ''));
  try {
    if (typeof api.emitAndAwait !== 'function') {
      throw new Error('no emitAndAwait');
    }
    // Native Vortex browse prompt, one by one like a collection
    // install (Download manually / Skip for free accounts).
    // Never openExternal as primary action (live report 21:48 EST).
    await api.emitAndAwait(
      'browse-for-download', entry.url, instruction, true);
    return { ok: true, cancelled: false, error: '' };
  } catch (err) {
    const cancelled = isUserCancelError(err);
    log('warn', 'fallout34: browse-for-download '
      + (cancelled ? 'cancelled by user' : 'failed'),
      { mod: entry.name, err: err && err.message });
    return { ok: false, cancelled,
      error: cancelled ? 'cancelled'
        : String((err && err.message) || err || 'download failed') };
  }
}
async function browseForDependency(api, entry) {
  return (await browseForDependencyResult(api, entry)).ok;
}

// Enable installed-but-disabled optional prerequisites (the
// required/source ones are enablePrerequisitesInProfile's job).
function enableDisabledOptionalPrerequisites(api, disabledEntries) {
  const enabled = [];
  const profile = activeFallout34Profile(api);
  if (!profile) return enabled;
  const mods = (((api.getState().persistent || {}).mods || {})[GAME_ID]) || {};
  const modState = profile.modState || {};
  const reqs = Object.values(OPTIONAL_COMPONENT_PREREQUISITES).flat();
  (disabledEntries || []).filter((e) => e.kind === 'optional')
    .forEach((entry) => {
      const req = reqs.find((r) => r.key === entry.key);
      if (!req || !req.modId) return;
      Object.values(mods).forEach((mod) => {
        if (!mod || mod.id === BASE_MOD_ID) return;
        const attrs = mod.attributes || {};
        if (Number(attrs.modId) !== req.modId) return;
        if (attrs.domainName && attrs.domainName !== req.domain
          && attrs.downloadGame !== req.domain) return;
        if (modState[mod.id] && modState[mod.id].enabled) return;
        dispatchSetModEnabled(api, profile.id, mod.id);
        enabled.push(mod.id);
      });
    });
  return enabled;
}

async function installRequiredMods(api, entriesOverride, hooks) {
  const h = hooks || {};
  const entries = entriesOverride || dependencyEntries(api);
  const plan = requiredModsActionPlan(entries);
  // A collection install owns required downloads while it runs;
  // starting a second native pass here would duplicate prompts
  // and break the required -> popup -> optional sequence.
  if (typeof collectionSession === 'function'
    && collectionSession(api)) {
    try {
      api.sendNotification({
        id: 'fallout34-required-collection-active', type: 'info',
        title: 'Fallout 34: collection install in progress',
        message: 'Finish the Prerequisites collection install '
          + 'first — it installs the required mods. Then press '
          + 'Install required mods again if anything is still '
          + 'missing.',
      });
    } catch (err) { /* notification is best-effort */ }
    return { mode: 'collection-active', count: plan.install.length };
  }
  if (!plan.missing.length) {
    try {
      api.sendNotification({
        id: 'fallout34-required-present', type: 'success',
        title: 'Fallout 34: required mods present',
        message: 'All required mods are present.',
      });
    } catch (err) { /* notification is best-effort */ }
    return { mode: 'present', count: 0 };
  }
  // Guidance never blocks the native flow below.
  notifyRequiredModsGuidance(api, plan.guidance);
  // Disabled first, base mod excluded while installs are pending:
  // enabling the base mod makes Vortex silently install missing
  // prerequisites itself, which would duplicate the native pass
  // this click is about to start.
  let enabled = [];
  if (plan.disabled.length) {
    enabled = enablePrerequisitesInProfile(api, null,
      { excludeBase: plan.install.length > 0 });
    enabled = enabled.concat(
      enableDisabledOptionalPrerequisites(api, plan.disabled));
  }
  const wrongVariant = plan.install.filter(
    (e) => e.state === 'wrong-variant' || e.wrongVariant);
  const toInstall = plan.install.filter(
    (e) => !wrongVariant.includes(e));
  let nativeCount = 0;
  let cancelled = false;
  const failures = [];
  const browseQueue = [...wrongVariant];
  if (toInstall.length && baseModExists(api)) {
    // Rules must be current before Vortex reads them: ticked
    // optional prerequisites sync on, installed mods carry tags.
    syncRequiredDependencyRules(api,
      getFo4Version(getSettings(api).dedicatedFo4Path));
    syncOptionalDependencyRules(api);
    stampRequiredModTags(api);
    stampOptionalPrerequisiteTags(api);
    const mods = (((api.getState().persistent || {}).mods || {})[GAME_ID]) || {};
    const liveRules = ((mods[BASE_MOD_ID] || {}).rules || [])
      .filter((rule) => rule && rule.type === 'requires'
        && rule.reference && rule.reference.tag);
    const wantedTags = new Set(toInstall.map(dependencyEntryRuleTag));
    // Live rule objects themselves: Vortex filters the rules it
    // is handed against the mod's live rules by equality (the
    // collection optional hand-off relies on the same contract).
    const rules = liveRules.filter(
      (rule) => wantedTags.has(rule.reference.tag));
    const coveredTags = new Set(rules.map((r) => r.reference.tag));
    toInstall.forEach((e) => {
      if (!coveredTags.has(dependencyEntryRuleTag(e))) {
        browseQueue.push(e);
      }
    });
    if (rules.length) {
      const profile = activeFallout34Profile(api);
      try {
        if (typeof api.emitAndAwait !== 'function') {
          throw new Error('no emitAndAwait');
        }
        // Same native call the Collections UI uses, recommended
        // = false: these are requires rules. Vortex prompts,
        // downloads, installs and enables one by one.
        await api.emitAndAwait('install-from-dependencies',
          BASE_MOD_ID, rules, false, profile && profile.id);
        nativeCount = rules.length;
      } catch (err) {
        if (isUserCancelError(err)) {
          // Cancel is not failure: no browse re-prompt of the
          // same mods; still-missing notification re-arms below.
          cancelled = true;
          log('info', 'fallout34: native dependency install '
            + 'cancelled by user');
        } else {
          log('warn', 'fallout34: native dependency install failed; '
            + 'falling back to browse prompts', err);
          failures.push({ key: 'native',
            reason: String((err && err.message) || err) });
          toInstall.forEach((e) => {
            if (coveredTags.has(dependencyEntryRuleTag(e))) {
              browseQueue.push(e);
            }
          });
        }
      }
    }
  } else {
    browseQueue.push(...toInstall);
  }
  let browsed = 0;
  for (const entry of browseQueue) {
    if (cancelled) break;
    // eslint-disable-next-line no-await-in-loop
    const res = await browseForDependencyResult(api, entry);
    if (res.ok) browsed += 1;
    else if (res.cancelled) { cancelled = true; break; }
    else failures.push({ key: entry.key, name: entry.name,
      reason: res.error });
    if (entry.extraUrl && !cancelled) {
      // eslint-disable-next-line no-await-in-loop
      const extra = await browseForDependencyResult(api, {
        ...entry, name: `${entry.name}: ${entry.extraLabel || 'extra file'}`,
        url: entry.extraUrl, fileHint: '', note: '',
      });
      if (extra.cancelled) cancelled = true;
      else if (!extra.ok) failures.push({ key: entry.key,
        name: entry.name, reason: extra.error });
    }
  }
  // Base mod back on after installs (its enable no longer races
  // a second silent install pass), then deployment last: mixed
  // missing + deploy-needed installs first, deploy after.
  if (plan.install.length && baseModExists(api)) {
    const profile = activeFallout34Profile(api);
    const baseState = profile && (profile.modState || {})[BASE_MOD_ID];
    if (profile && !(baseState && baseState.enabled)) {
      dispatchSetModEnabled(api, profile.id, BASE_MOD_ID);
    }
  }
  let deployed = false;
  if (plan.deployNeeded.length || enabled.length) {
    await deployModsAndWait(api);
    deployed = true;
  }
  // v0.6.30: rescan attempted installs. Emit resolving is not
  // success if user cancelled inside Vortex flow; still-missing
  // re-arms notification with reason + Retry, never silenced.
  let stillMissing = [];
  if (plan.install.length) {
    try {
      invalidateHealthSnapshots();
      const after = h.rescanEntries
        ? h.rescanEntries(api) : dependencyEntries(api);
      const attempted = new Set(plan.install.map((e) => e.key));
      stillMissing = (after || []).filter((e) => e.missing
        && e.state !== 'deploy-needed' && attempted.has(e.key));
    } catch (err) {
      stillMissing = failures.filter((f) => f.name)
        .map((f) => ({ key: f.key, name: f.name }));
    }
    // v0.6.32: no duplicate still-missing notification for
    // rule-covered prerequisites; Vortex native unfulfilled
    // notification (More -> Unresolved -> Install
    // Dependencies) is the sole surface after cancel/failure.
    // Check setup still lists everything persistently.
    const uncovered = stillMissing.filter(
      (e) => !nativeRuleCoveredDependency(e));
    if (stillMissing.some(nativeRuleCoveredDependency)
      && !h.suppressStillMissingNotice) {
      triggerNativeUnfulfilledRecheck(api);
    }
    if (uncovered.length && !h.suppressStillMissingNotice) {
      rearmMissingNotifications();
      const reason = cancelled
        ? 'install was cancelled; they are still missing.'
        : failures.length
          ? `install did not finish (${failures[0].reason}).`
          : 'install finished but they are still missing '
            + '(cancelled, or not enabled/deployed).';
      notifyInstallStillMissing(api,
        uncovered.map((e) => e.name), reason,
        () => { installRequiredMods(api); });
    } else if (!stillMissing.length) {
      missingDepsNotice.signature = '';
      missingDepsNotice.acted = false;
      lastMissingSignature = '';
    }
  }
  const mode = nativeCount ? 'install-from-dependencies'
    : browsed ? 'browse-for-download'
      : deployed ? 'deploy'
        : enabled.length ? 'enabled' : 'guidance';
  log('info', 'fallout34: install required mods', {
    mode, native: nativeCount, browsed,
    enabled: enabled.length, deployed,
    guidance: plan.guidance.map((e) => e.name),
  });
  return {
    mode, count: nativeCount + browsed, native: nativeCount,
    browsed, enabled: enabled.length, deployed,
    guidance: plan.guidance.map((e) => e.name),
    stillMissing: stillMissing.map((e) => e.name),
    failures, cancelled,
  };
}
// Back-compat name for the harness / older callers.
const installMissingDependencies = installRequiredMods;

// v0.6.30 missing-master install: same native Vortex flow as
// collection installs / Install required mods. Known provider:
// exact pinned file browse prompt. Unknown provider: browse
// prompt on dependent page / search with clear instruction to
// pick the prerequisite providing the master. Never
// openExternal as primary action (live report 21:48 EST). Cancel stops
// queue and re-arms notification; failure surfaces reason+Retry.
async function installMissingMasters(api, entriesOverride, hooks) {
  const h = hooks || {};
  let entries = entriesOverride;
  if (!entries) {
    try { entries = missingMasterEntries(api); }
    catch (err) { entries = []; }
  }
  entries = entries || [];
  if (!entries.length) {
    missingMastersNotice.signature = '';
    missingMastersNotice.acted = false;
    lastMissingMasterSignature = '';
    return { mode: 'present', count: 0, stillMissing: [],
      failures: [], cancelled: false };
  }
  let browsed = 0;
  let cancelled = false;
  const failures = [];
  const seen = new Set();
  for (const entry of entries) {
    if (cancelled) break;
    if (entry.providerState === 'disabled') {
      failures.push({ key: entry.key, name: entry.original,
        reason: `${entry.providerLabel || 'provider mod'} is `
          + 'installed but disabled — enable it in Mods' });
      continue;
    }
    const url = entry.url || '';
    const dedupeKey = `${url}|${entry.original}`;
    if (!url || seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const instruction = entry.fixKind === 'known'
      ? `Download ${entry.fixLabel.replace(/^Get /, '')} — `
        + `provides missing master ${entry.original} required by `
        + `${entry.requiredBy}. Pick exactly the file shown; `
        + 'it installs into Fallout 34 like a collection mod.'
      : `Missing master ${entry.original} required by `
        + `${entry.requiredBy}. Download the prerequisite mod `
        + 'that provides it (check it contains '
        + `${entry.original} before downloading); it installs `
        + 'into Fallout 34 like a collection mod.';
    // eslint-disable-next-line no-await-in-loop
    const res = await browseForDependencyResult(api, {
      name: entry.original, requiredBy: entry.requiredBy,
      url, instruction,
    });
    if (res.ok) browsed += 1;
    else if (res.cancelled) cancelled = true;
    else failures.push({ key: entry.key, name: entry.original,
      reason: res.error });
  }
  let stillMissing = [];
  try {
    invalidateHealthSnapshots();
    const after = h.rescanEntries
      ? h.rescanEntries(api) : missingMasterEntries(api);
    stillMissing = after || [];
  } catch (err) {
    stillMissing = entries;
  }
  if (stillMissing.length && !h.suppressStillMissingNotice) {
    rearmMissingNotifications();
    const reason = cancelled
      ? 'install was cancelled; masters are still missing.'
      : failures.length
        ? `install did not finish (${failures[0].reason}).`
        : 'install finished but masters are still missing '
          + '(cancelled, or not enabled/deployed).';
    // Missing masters are not dependency rules, so Vortex
    // native unfulfilled notification does not cover them;
    // this notification stays, titled distinctly so it does
    // not read as a duplicate when both surfaces show.
    notifyInstallStillMissing(api,
      stillMissing.map((e) => e.original), reason,
      () => { installMissingMasters(api); },
      'Fallout 34: missing masters still missing');
  } else if (!stillMissing.length) {
    missingMastersNotice.signature = '';
    missingMastersNotice.acted = false;
    lastMissingMasterSignature = '';
  }
  return { mode: browsed ? 'browse-for-download' : 'guidance',
    count: browsed, browsed,
    stillMissing: stillMissing.map((e) => e.original),
    failures, cancelled };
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
      + 'Workshop Framework) are installed; fix installs the missing '
      + 'ones through Vortex, like a collection install.',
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
  const deployNeeded = depEntries.filter(
    (e) => e.missing && e.state === 'deploy-needed');
  depEntries.filter((e) => e.missing && e.state !== 'deploy-needed')
    .forEach((e) => {
      issues.dependencies.push(
        `${e.name}${e.wrongVariant ? ' (wrong version installed)' : ''} `
        + `— required by ${e.requiredBy}; detected game version: `
        + `${e.runtimeLabel}; required version: ${e.version}`);
    });
  if (deployNeeded.length > 0) {
    // v0.4.10: one deployment-pending line, not N false-missing
    // lines. Installed+enabled mods whose files have not landed
    // yet (game/profile switch, purge) only need Deploy/Apply.
    issues.dependencies.push(
      `Deployment pending: ${deployNeeded.length} required mod(s) `
      + 'are installed and enabled but not deployed yet ('
      + `${deployNeeded.map((e) => e.name).join(', ')}) — press `
      + 'Deploy Mods / Apply. Check setup re-runs automatically '
      + 'after deployment finishes.');
  }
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
        : 'Base games not converted yet — finish setup, then Convert now.');
    }
  }
  // Missing masters (v0.3.9): per-master Health Check entries are
  // registered dynamically; the category line feeds the one summary
  // notification / fallback presentation.
  try {
    const masterEntries = missingMasterEntries(api);
    ensureMissingMasterHealthChecks(api, masterEntries);
    masterEntries.forEach((e) => issues.masters.push(
      `${e.message} — ${e.fixLabel}. ${e.guidance}`));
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
        message: shortNotificationText(items[0]
          + (items.length > 1 ? ` (+${items.length - 1} more)` : '')),
        fixLabel: ISSUE_CATEGORIES[cat].fixLabel,
        signature: `${cat}:${items.join('|')}`,
      };
    });
}

// Check setup section data (v0.3.46, live: the summary notification
// said "see the Fallout 34 tab" but the tab printed no problem
// detail anywhere). Pure builder over collectSetupIssues output:
// every category, every problem line, an exact followable
// instruction per category, and the action button that applies.
// The Fallout 34 tab renders this at the very top; the summary
// notification points at that section by name.
const SETUP_CHECK_GUIDANCE = {
  paths: {
    instruction: 'Fix the folder in Setup & paths below: set it to '
      + 'the folder named in the problem line (Browse button), then '
      + 'press Check setup again.',
    action: null,
  },
  version: {
    instruction: 'Point Dedicated Fallout 4 (Setup & paths below) '
      + 'at a copy on a supported runtime: 1.10.163, 1.10.984 or '
      + '1.11.x, then press Check setup again.',
    action: null,
  },
  knownBad: {
    instruction: 'Remove or disable the named mod in its source '
      + 'game folder / profile — the installer flags it as '
      + 'breaking conversion — then press Check setup again.',
    action: null,
  },
  dependencies: {
    instruction: 'Press Install required mods: Vortex installs '
      + 'the missing mods one by one, like a collection install, '
      + 'at the right version for your game. Mods already '
      + 'installed are enabled and deployed instead — if the '
      + 'problem only says deployment pending, nothing downloads. '
      + 'Then press Check setup again.',
    action: 'install-required',
  },
  conversions: {
    instruction: 'Press Convert now (or Play) and let '
      + 'conversion finish; do not deploy again mid-conversion.',
    action: 'convert',
  },
  masters: {
    instruction: 'Press Install missing masters: Vortex prompts '
      + 'for each master mod one by one, like a collection '
      + 'install. Then enable them and deploy. The Conversion '
      + 'tab lists every missing master.',
    action: 'install-masters',
  },
  installerUpdate: {
    instruction: 'Press Convert now to reconvert with the current '
      + 'installer, or deploy / Play to convert automatically. '
      + 'For a downgrade, convert only if it is intentional.',
    action: 'convert',
  },
};
function buildSetupCheckData(issues) {
  const src = issues || {};
  const categories = Object.keys(ISSUE_CATEGORIES)
    .filter((cat) => (src[cat] || []).length > 0)
    .map((cat) => ({
      id: cat,
      title: ISSUE_CATEGORIES[cat].title,
      fixLabel: ISSUE_CATEGORIES[cat].fixLabel,
      instruction: SETUP_CHECK_GUIDANCE[cat].instruction,
      // v0.4.10: deployment-pending-only dependencies get a Deploy
      // button, not Install (nothing is actually missing).
      action: (cat === 'dependencies' && src[cat].length === 1
        && /^Deployment pending:/.test(src[cat][0]))
        ? 'deploy' : SETUP_CHECK_GUIDANCE[cat].action,
      fixLabelOverride: (cat === 'dependencies'
        && src[cat].length === 1
        && /^Deployment pending:/.test(src[cat][0]))
        ? 'Deploy mods' : null,
      items: [...src[cat]],
    }));
  const total = categories.reduce((n, c) => n + c.items.length, 0);
  return {
    total,
    checkCount: categories.length,
    ok: total === 0,
    statusLine: total === 0
      ? 'All checks pass — folders, game version, required mods, '
        + 'masters and conversions are in order.'
      : `${total} problem(s) in ${categories.length} check(s) — `
        + 'each problem and its fix are listed below.',
    categories,
  };
}

let healthChecksRegistered = false;
const notifiedSignatures = new Set();

// ONE summary notification for everything setup-related (v0.3.3: the
// first-manage produced four stacked notifications). Setup issues,
// conversion-waiting and Vortex's unfulfilled-rules all funnel here,
// deduped by signature; details live in Health Check, and the action
// starts the native dependency install when dependencies are the problem.
function sendSetupSummary(api, signature, message, withInstallAction, force) {
  if (!force && notifiedSignatures.has(signature)) return false;
  notifiedSignatures.add(signature);
  const notification = {
    id: 'fallout34-check-setup', type: 'warning',
    title: 'Fallout 34 setup',
    message,
  };
  notification.actions = [withInstallAction
    ? {
      title: 'Install required mods',
      action: (dismiss) => {
        dismiss();
        notifiedSignatures.delete(signature);
        installRequiredMods(api);
      },
    }
    : {
      title: 'Open Fallout 34 tab',
      action: (dismiss) => {
        dismiss();
        notifiedSignatures.delete(signature);
        openFallout34Page(api);
      },
    }];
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
        message: 'All checks pass.',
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
      if (force) rearmMissingNotifications();
      const sent = notifyMissingDependencies(api, depEntries, force);
      // Masters are not shadowed by prerequisites (v0.6.30).
      try {
        const masters = missingMasterEntries(api);
        if (masters.length) {
          presentMissingMasters(api, 'setup', {
            entries: masters, notificationOnly: true, force });
        }
      } catch (err) { /* Check setup still lists them */ }
      // Rule-covered prerequisites are Vortex native
      // notification's job (v0.6.32); only return early when
      // nothing else needs our summary.
      const otherSpecs = specs.filter(
        (spec) => spec.category !== 'dependencies'
          && spec.category !== 'masters');
      if (sent || !otherSpecs.length) return;
    }
    notifyMissingDependencies(api, depEntries, false); // clears signature
    if ((issues.installerUpdate || []).length > 0) {
      notifyInstallerUpdate(api, getSettings(api), force);
      return;
    }
    const total = specs.reduce(
      (n, spec) => n + (issues[spec.category] || []).length, 0);
    const signature = specs.map((spec) => spec.signature).join(';;');
    const firstProblem = (issues[specs[0].category] || [])[0] || '';
    sendSetupSummary(api, signature,
      shortNotificationText(`${total} problem(s): ${firstProblem}`),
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
          notifiedSignatures.delete(spec.signature);
          if (spec.category === 'masters') {
            installMissingMasters(api);
          } else if (spec.category === 'conversions' || spec.category === 'installerUpdate') {
            convertNow(api);
          } else if (spec.category === 'dependencies') installRequiredMods(api);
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
  // Health Check (per-mod entries) + native install + one notification.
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
  // v0.3.46: return issues so the tab's Check setup section can
  // print exactly what the notification summarised.
  return { issues, fo4Path };
}

// Health checks (registerHealthCheck, types/IHealthCheck.ts). Guarded:
// older Vortex without the API gets issueNotifications() instead.
function makeHealthChecks(api) {
  const checks = [];
  // One entry per required mod (v0.3.4, the missing-masters
  // requirement): IHealthCheckResult carries a single result, so
  // per-mod entries mean one registered check per dependency.
  // Category/severity match Vortex's native modRequirementsCheck
  // ('requirements' / warning). Fix runs the native dependency
  // install (v0.6.29), guidance only for source mods / DLC.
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
        message: entry.state === 'deploy-needed'
          ? `${entry.name} is installed and enabled but not `
            + 'deployed yet — press Deploy Mods / Apply. '
            + `Required by ${entry.requiredBy}.`
          : entry.state === 'disabled'
            ? `${entry.name} is installed but disabled — enable `
              + `it in Mods, then deploy. Required by ${entry.requiredBy}.`
            : entry.wrongVariant
              ? `${entry.name} wrong version installed — required by `
                + `${entry.requiredBy}. Detected game version: `
                + `${entry.runtimeLabel}. Required version: ${entry.version}.`
              : `${entry.name} is missing — required by ${entry.requiredBy}. `
                + `Detected game version: ${entry.runtimeLabel}. `
                + `Required version: ${entry.version}.`,
        details: `${entry.detail}`
          + (entry.runtimeLabel
            ? `\nDetected game version: ${entry.runtimeLabel}.` : '')
          + (entry.fileHint ? `\nFile to get: ${entry.fileHint}.` : '')
          + (entry.note ? `\nNote: ${entry.note}.` : '')
          + (entry.state === 'deploy-needed'
            ? '\nUse Fix to deploy.'
            : entry.state === 'disabled'
              ? '\nUse Fix to enable it and deploy.'
              : entry.kind === 'source' || !entry.url
                ? '\nUse Fix for how to install it.'
                : '\nUse Fix to install it through Vortex.'),
        fixAvailable: true,
        executionTime: Date.now() - started, timestamp: ts,
      };
    },
    fix: async () => {
      const entry = dependencyEntries(api).find((e) => e.key === key);
      if (entry && (entry.kind === 'source' || !entry.url)
        && entry.state !== 'disabled'
        && entry.state !== 'deploy-needed') {
        notifyRequiredModsGuidance(api, [entry]);
        return;
      }
      await installRequiredMods(api);
    },
  });
  REQUIRED_FO4_MODS.forEach((m) => {
    checks.push(depCheck(m.key, m.name, 'Fallout 34 (installer)',
      'Fix installs it through Vortex at the exact file for '
      + 'your detected game version, like a collection install.',
      () => requiredModFileUrl(m,
        getFo4Version(getSettings(api).dedicatedFo4Path))));
  });
  REQUIRED_SOURCE_MODS.forEach((m) => {
    checks.push(depCheck(m.key, m.name,
      `Fallout 34 (installer) — consumed from your ${m.label} folder`,
      'Required version: latest. Install from within Fallout 34; '
        + 'its files nest under Source Files in staging, deploy '
        + 'nowhere loose, and are baked into the base mod.',
      () => sourceModFileUrl(m)));
  });

  Object.values(OPTIONAL_COMPONENT_PREREQUISITES).flat()
    .forEach((req) => {
      checks.push(depCheck(req.key, req.name,
        'a ticked Fallout 34 optional component',
        req.note || 'Required when its optional component is ticked.',
        () => req.modId
          ? `https://www.nexusmods.com/${req.domain}/mods/${req.modId}?tab=files`
          : ''));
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
  // v0.3.53 annotation: Vortex's native Suggestions still list the
  // original Nexus author requirements of converted mods (FOSE for
  // a converted FO3 mod, ENB/Vivid Weathers for optional SSR/ENB
  // content). Those cannot be suppressed from an extension — the
  // native check is keyed to Nexus identity — so say plainly here
  // that they do not apply after conversion.
  checks.push({
    id: 'fallout34-converted-requirements-note',
    name: 'Fallout 34: converted-mod requirement suggestions',
    description: 'Why FOSE/NVSE/ENB suggestions for converted mods '
      + 'can be ignored.',
    category: 'requirements',
    severity: 'info',
    gameId: GAME_ID,
    triggers: ['game-changed', 'profile-changed', 'mods-changed',
      'settings-changed', 'manual'],
    check: async () => ({
      checkId: 'fallout34-converted-requirements-note',
      status: 'passed',
      severity: 'info',
      message: 'Suggestions such as FOSE/NVSE for converted '
        + 'Fallout 3 / New Vegas mods, or ENB / Vivid Weathers for '
        + 'optional content, come from the original Nexus mod '
        + 'pages. After conversion they are not required: script '
        + 'extender functions are converted by the installer, and '
        + 'ENB/Vivid Weathers are only needed if you choose those '
        + 'optional mods. Ignore those suggestions for Fallout 34. '
        + 'A converted mod briefly flagged redundant after an '
        + 'External Changes dialog is restored automatically on '
        + 'the next deploy when its converted output survives.',
      executionTime: 0,
      timestamp: new Date(),
    }),
    fix: async () => { openFallout34Page(api); },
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
      ? 'Installer updated' : 'Installer downgrade detected',
    message: state.status === 'update'
      ? 'Reconversion recommended.'
      : 'Automatic conversion paused.',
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


// --- New-profile prerequisite enablement (v0.6.2) ---------------------
// Live: a second Fallout 34 profile starts with every installed mod
// disabled. Activation force-enabled the base mod, whose dependency
// rules then read unfulfilled (disabled mods do not fulfil them), so
// Vortex opened its browse-for-download flow for F4SE on startup and
// our notification called installed mods "missing". Fix: prerequisites
// are enabled BEFORE the base mod; the base mod is never
// force-enabled while a required mod is disabled or not installed,
// so no browse window can fire on startup. v0.6.3 (live ruling: no
// popups on startup at all): disabled prerequisites surface only as
// the "Prerequisites disabled" notification with an Enable action —
// never a dialog the user must answer before doing anything else.
function prerequisiteEnablePlan(modsById, profile, opts) {
  const o = opts || {};
  const modState = (profile && profile.modState) || {};
  const disabledIds = [];
  const enabledKeys = new Set();
  const installedKeys = new Set();
  let stagingRootExists = false;
  if (o.stagingPath && typeof o.exists === 'function') {
    try { stagingRootExists = !!o.exists(o.stagingPath); }
    catch (err) { stagingRootExists = false; }
  }
  const consider = (id, mod, key) => {
    if (stagingRootExists) {
      const dir = path.join(o.stagingPath, mod.installationPath || id);
      let ok = false;
      try { ok = !!o.exists(dir); } catch (err) { ok = false; }
      if (!ok) return;
    }
    if (key) installedKeys.add(key);
    if (modState[id] && modState[id].enabled) {
      if (key) enabledKeys.add(key);
    } else if (!disabledIds.includes(id)) {
      disabledIds.push(id);
    }
  };
  Object.entries(modsById || {}).forEach(([key, mod]) => {
    if (!mod) return;
    const id = mod.id || key;
    const attrs = mod.attributes || {};
    const modId = Number(attrs.modId);
    const tags = [].concat(attrs.referenceTag || [],
      attrs.referenceTags || []);
    if (id === BASE_MOD_ID || id === COLLECTION_MOD_ID) {
      consider(id, mod, null);
      return;
    }
    const fo4 = REQUIRED_FO4_MODS.find((m) => m.modIds.includes(modId)
      || (!modId && tags.includes(requiredModTag(m))));
    if (fo4) { consider(id, mod, fo4.key); return; }
    const src = REQUIRED_SOURCE_MODS.find((m) => m.modId === modId);
    if (src) consider(id, mod, src.key);
  });
  // Base mod last: enabling it first is what triggered the browse flow.
  disabledIds.sort((a, b) => (a === BASE_MOD_ID ? 1 : 0)
    - (b === BASE_MOD_ID ? 1 : 0));
  const allKeys = [...REQUIRED_FO4_MODS, ...REQUIRED_SOURCE_MODS]
    .map((m) => m.key);
  return {
    disabledIds,
    missingKeys: allKeys.filter((k) => !installedKeys.has(k)),
    disabledKeys: allKeys.filter((k) => installedKeys.has(k)
      && !enabledKeys.has(k)),
  };
}
function dispatchSetModEnabled(api, profileId, modId) {
  if (actions && typeof actions.setModEnabled === 'function') {
    api.store.dispatch(actions.setModEnabled(profileId, modId, true));
    return true;
  }
  api.store.dispatch({
    type: 'SET_MOD_ENABLED',
    payload: { profileId, modId, enabled: true },
  });
  return true;
}
function enablePrerequisitesInProfile(api, profileIn, opts) {
  const profile = profileIn || activeFallout34Profile(api);
  if (!profile) return [];
  const mods = (((api.getState().persistent || {}).mods || {})[GAME_ID])
    || {};
  const plan = prerequisiteEnablePlan(mods, profile, {
    stagingPath: stagingPath(api),
    exists: (f) => {
      try { return nodeFs.existsSync(f); } catch (err) { return false; }
    },
  });
  const toEnable = (opts && opts.excludeBase)
    ? plan.disabledIds.filter((id) => id !== BASE_MOD_ID)
    : plan.disabledIds;
  toEnable.forEach((id) => {
    dispatchSetModEnabled(api, profile.id, id);
  });
  if (toEnable.length) {
    invalidateHealthSnapshots();
    log('info', 'fallout34: enabled prerequisites in profile', {
      profileId: profile.id, count: toEnable.length,
    });
    scheduleModOperationRefresh(api, 'prerequisites-enabled', 'full');
  }
  return toEnable;
}
// Startup/profile-change reconciliation for disabled prerequisites.
// Notification only (v0.6.3): no dialog on startup or profile switch.
// The base mod is never enabled past disabled/missing required mods
// — that is the startup browse popup. Returns a status string for
// the harness/log. When some prerequisites are genuinely missing
// too, the missing-prerequisites notification (refresh flow) is the
// one surface, so nothing is sent from here.
function reconcilePrerequisiteEnablement(api) {
  const profile = activeFallout34Profile(api);
  if (!profile || !baseModExists(api)) return 'no-profile-or-base';
  const mods = (((api.getState().persistent || {}).mods || {})[GAME_ID])
    || {};
  const plan = prerequisiteEnablePlan(mods, profile, {
    stagingPath: stagingPath(api),
    exists: (f) => {
      try { return nodeFs.existsSync(f); } catch (err) { return false; }
    },
  });
  const disabledPrereqs = plan.disabledIds
    .filter((id) => id !== BASE_MOD_ID);
  if (!disabledPrereqs.length) {
    if (plan.missingKeys.length) return 'missing-not-enabled';
    enableBaseModInActiveProfile(api);
    return 'base-enabled';
  }
  if (plan.missingKeys.length) return 'missing-not-enabled';
  const nameByKey = {};
  [...REQUIRED_FO4_MODS, ...REQUIRED_SOURCE_MODS].forEach((m) => {
    nameByKey[m.key] = m.name;
  });
  const sent = notifyMissingDependencies(api,
    plan.disabledKeys.map((key) => ({
      key, name: nameByKey[key] || key, missing: true,
      state: 'disabled',
    })), false);
  return sent ? 'notified-disabled' : 'already-notified-disabled';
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
      api.events.emit('remove-mod', GAME_ID, BASE_MOD_ID, (err) => {
          if (err) log('warn', 'fallout34: remove-mod failed', err);
        });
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
    message: 'Placeholder mod removed.',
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
          // v0.6.5: same warning-triangle fix as the collection.
          source: 'other',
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
  // v0.6.5: repair existing base mods created before source was
  // stamped, so the Version-column warning clears on update.
  try {
    const baseAttrs = (mods[BASE_MOD_ID] || {}).attributes || {};
    if (baseAttrs.source !== 'other'
      && actions && typeof actions.setModAttribute === 'function') {
      api.store.dispatch(actions.setModAttribute(
        GAME_ID, BASE_MOD_ID, 'source', 'other'));
    }
  } catch (err) { log('warn', 'fallout34: base source stamp failed', err); }
  enableBaseModInActiveProfile(api);
  stampRequiredModTags(api);
  const persistent = getPersistent(api);
  const rulesVersion = persistent.dependencyRulesVersion
    || (persistent.dependencyRulesAttached ? 1 : 0);
  if (rulesVersion < 4
    && actions && typeof actions.removeModRule === 'function') {
    // Remove legacy shapes; removing a rule that was never
    // attached is a no-op in Vortex's reducer.
    [...legacyDependencyRules(), ...legacyDependencyRulesV2()]
      .forEach((rule) => {
        try {
          api.store.dispatch(actions.removeModRule(GAME_ID, BASE_MOD_ID, rule));
        } catch (err) { /* old rule may not exist */ }
      });
  }
  // v0.6.31: diff-sync required rules on every ensure (pinned
  // repo shape; migrates v0.6.30 browse rules, zero dispatch
  // when unchanged).
  syncRequiredDependencyRules(api,
    getFo4Version(getSettings(api).dedicatedFo4Path));
  if (rulesVersion < 5) {
    setPersistent(api, 'dependencyRulesAttached', true);
    setPersistent(api, 'dependencyRulesVersion', 5);
    log('info', 'fallout34: attached dependency rules v5 to base mod');
  }
  // v0.6.28: optional-component prerequisites as base-mod rules,
  // diff-synced on every ensure (tick before base exists is a
  // no-op; rules materialise when the base appears).
  syncOptionalDependencyRules(api);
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

// v0.3.50 cancel: the currently running converter/installer child.
let activeConversionChild = null;
let conversionCancelRequested = false;
function mergeEnvCaseInsensitive(base, extra) {
  // Windows env keys are case-insensitive but JS objects are not:
  // process.env carries 'Path', our override 'PATH' — both keys in
  // the spawn env can leave the ORIGINAL Path winning, silently
  // dropping the payload/bin prepend. Extra keys win, duplicates
  // differing only by case are removed.
  const out = { ...(base || {}) };
  Object.keys(extra || {}).forEach((key) => {
    Object.keys(out).forEach((existing) => {
      if (existing.toLowerCase() === key.toLowerCase()
        && existing !== key) delete out[existing];
    });
    out[key] = extra[key];
  });
  return out;
}
function killProcessTree(child) {
  if (!child || child.killed) return false;
  try {
    if (process.platform === 'win32' && child.pid) {
      childProcess.spawn('taskkill.exe',
        ['/PID', String(child.pid), '/T', '/F'],
        { windowsHide: true, stdio: 'ignore' });
    } else {
      child.kill('SIGTERM');
    }
    return true;
  } catch (err) { return false; }
}
// Cancel conversion (v0.3.50): confirmation explains progress is
// removed and mods must convert again; Don't show again persists.
// Killing the child makes the running unit fail, which runs the
// atomic purge (partial output deleted, original + log kept) and
// the pipeline stops instead of continuing the queue.
async function requestCancelConversion(api) {
  if (getProgress(api).status !== 'running') return false;
  const settings = getSettings(api);
  if (!settings.cancelConfirmHidden) {
    let result = null;
    try {
      result = await api.showDialog('question', 'Cancel conversion?', {
        text: 'Cancelling removes all progress from this conversion. '
          + 'Partial output is deleted (your original mods and the '
          + 'conversion log are kept), and the mods will have to '
          + 'convert again from the start next time.',
        checkboxes: [{
          id: 'dontShowAgain', value: false,
          text: "Don't show this again",
        }],
      }, [{ label: 'Keep converting' }, { label: 'Cancel conversion' }]);
    } catch (err) { result = null; }
    if (!result || result.action !== 'Cancel conversion') return false;
    if (result.input && result.input.dontShowAgain) {
      setSetting(api, 'cancelConfirmHidden', true);
    }
  }
  conversionCancelRequested = true;
  setProgress(api, { phase: 'Cancelling…' });
  killProcessTree(activeConversionChild);
  return true;
}
// v0.6.26 hidden installer console: the root launcher is a GUI
// exe; windowsHide on it does not stop its console payload
// (payload\\app\\f34conv.exe) allocating a NEW visible console.
// Hosting the launch in a hidden cmd.exe console gives the
// payload an existing (hidden) console to attach to, so no
// window appears; stdout/stderr still pipe to us and the --log
// tail remains the live source shown in Vortex. Quoting: every
// token double-quoted, embedded quotes doubled for cmd.
function hiddenConsoleCommand(exe, args) {
  const quote = (v) => `"${String(v).replace(/"/g, '""')}"`;
  const line = [exe, ...(args || [])].map(quote).join(' ');
  return { command: 'cmd.exe', args: ['/d', '/s', '/c', line],
    windowsHide: true };
}
function spawnAndWait(exe, args, opts) {
  return new Promise((resolve, reject) => {
    const spawnSpec = opts && opts.hiddenConsole
      ? hiddenConsoleCommand(exe, args)
      : { command: String(exe),
        args: (args || []).map((arg) => String(arg)) };
    const child = childProcess.spawn(spawnSpec.command,
      spawnSpec.args, {
      cwd: opts.cwd, windowsHide: true,
      env: mergeEnvCaseInsensitive(process.env, opts.env || {}),
    });
    if (opts.trackCancel) activeConversionChild = child;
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
    child.on('error', (err) => {
      if (activeConversionChild === child) activeConversionChild = null;
      reject(err);
    });
    child.on('close', (code) => {
      if (activeConversionChild === child) activeConversionChild = null;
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

  // v0.6.26 hidden CLI, mechanism verified against installer
  // 0.9.213: root Fallout34Setup.exe is a GUI dispatcher that
  // CreateProcessW's payload\\app\\f34conv.exe (console) with
  // flags 0, so Windows allocates a new visible console and our
  // windowsHide/pipes never reach the grandchild. Spawn the
  // payload directly (as mod conversion already does) so
  // windowsHide applies to the console process itself. Fallback
  // to root launcher + hidden cmd host if layout changes.
  const payloadExe = path.join(settings.installerPath,
    'payload', 'app', 'f34conv.exe');
  const usePayload = nodeFs.existsSync(payloadExe);
  const exe = usePayload ? payloadExe
    : path.join(settings.installerPath, 'Fallout34Setup.exe');
  const logDir = path.join(os.tmpdir(), 'fallout34-vortex');
  await fs.ensureDirWritableAsync(logDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logPath = path.join(logDir, `install-${stamp}.log`);
  const args = buildInstallerArgs(settings,
    { ...(opts || {}), logPath, outDir, appdataDir });

  installerRunning = true;
  // v0.5.10: prerequisite originals nest in staging and deploy
  // nowhere; the installer reads them from source Data, so place
  // them there for this run only (removed in the finally below,
  // exactly the links created here).
  let materialized = null;
  try {
    materialized = materializePrerequisiteSources(api, settings);
  } catch (err) {
    log('warn', 'fallout34: prerequisite materialise failed', err);
  }
  setProgress(api, { logPath, logCandidates: [logPath] });
  log('info', 'fallout34: running installer', { exe, args });
  // v0.3.24 live logging: a live photo shows the installer in
  // its OWN visible console (payload\app\f34conv.exe) printing
  // '[FO3] === plugin: ...' lines, while our spawn pipes stdout
  // with windowsHide — the root launcher dispatches the payload
  // into a new console, so those lines never reach our pipe. The
  // --log file tail is therefore the live source; stdout/stderr
  // merge is belt-and-braces. v0.6.26: console hidden via a
  // hidden cmd.exe host (hiddenConsoleCommand); the plugin shows
  // the same information from the log tail + pipe.
  const emitLine = (line, source) => {
    if (opts && typeof opts.onProgress === 'function') {
      opts.onProgress(line, source);
    }
  };
  const logTailer = makeLogTailer(
    logPath, (line) => emitLine(line, 'log')).start();
  try {
    const { code, tail } = await spawnAndWait(exe, args, {
      cwd: settings.installerPath, trackCancel: true,
      hiddenConsole: !usePayload,
      env: buildConvertModEnv(settings, ''),
      onLine: (line) => emitLine(line, 'stdout'),
    }).finally(() => logTailer.stop());
    const records = { ...(getPersistent(api).conversionRecords || {}) };
    const attempt = {
      timestamp: new Date().toISOString(), exitCode: code, logPath,
      installerVersion: installerVersion(settings),
      packaging: settings.packaging,
    };
    if (code === 0 && opts && opts.optionsOnly) {
      // Re-applying optional components is not a base conversion:
      // keep the original conversion record/duration/order seed.
      return { ok: true, code, logPath, optionsOnly: true };
    }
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
    if (materialized) {
      try { materialized.remove(); }
      catch (err) {
        log('warn', 'fallout34: prerequisite materialise cleanup '
          + 'failed', err);
      }
    }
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
      // v0.3.55: kept originals never change conversion identity.
      if (!rel && e.isDirectory() && e.name === SOURCE_FILES_DIR) return;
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
        return hit.map((d) => ({ ...d, pluginNames: [...d.pluginNames],
          archiveNames: [...(d.archiveNames || [])],
          loosePayloadNames: [...(d.loosePayloadNames || [])] }));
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
    let evidence = dir && id !== BASE_MOD_ID
      ? pluginEvidenceInModDir(dir, 0, o)
      : { masters: [], names: [], archives: [] };
    let requiredSource = requiredSourceModForMod(mod, evidence.names);
    // v0.5.10 prerequisite nesting: originals live under
    // 'Source Files', which the evidence scan deliberately skips
    // for converted user mods. For a required-source mod (Nexus
    // identity, source mod type, or nested plugin matching a
    // required-source glob — manual installs with no identity)
    // merge the nested evidence so identification, origin, and
    // the prerequisite check still find it. Converted mods never
    // merge: their kept originals must not read as staging plugins.
    if (dir && id !== BASE_MOD_ID
      && (requiredSource || SOURCE_MOD_TYPES.includes(mod.type)
        || !evidence.names.length)) {
      const nested = prerequisiteEvidenceInModDir(dir, o);
      if (nested.names.length
        && (requiredSource || SOURCE_MOD_TYPES.includes(mod.type)
          || requiredSourceModForMod(mod, nested.names))) {
        const union = (a, b) => [...new Set([...(a || []), ...(b || [])])];
        evidence = {
          names: union(evidence.names, nested.names),
          masters: union(evidence.masters, nested.masters),
          archives: union(evidence.archives, nested.archives),
        };
        requiredSource = requiredSource
          || requiredSourceModForMod(mod, evidence.names);
      }
    }
    const origin = id === BASE_MOD_ID ? 'fo4'
      : detectModOrigin(mod, evidence.masters, evidence.names);
    // sourceHash only decides (re)conversion of FO3/FNV user mods.
    // Hashing every staging folder recursively (incl. the converted
    // base mod: gigabytes, thousands of files) on every health
    // check was the startup stall (v0.3.22).
    const needsHash = dir && !requiredSource
      && (origin === 'fo3' || origin === 'fnv');
    return {
      id, mod, dir, origin,
      pluginNames: evidence.names,
      archiveNames: evidence.archives || [],
      // v0.5.6 loose-only state evidence (converted assets with
      // no/carrier plugin). FO3/FNV only; hash walk already runs.
      loosePayloadNames: dir && (origin === 'fo3' || origin === 'fnv')
        ? loosePayloadFilesInDir(dir)
        : [],
      requiredSource: requiredSource ? requiredSource.key : '',
      enabled: !!(modState[id] && modState[id].enabled),
      sourceHash: needsHash
        ? hashDirSync(dir, { api, fresh: !!o.fresh }) : '',
    };
  });
  if (cacheKey) {
    if (describeModsCache.size > 20) describeModsCache.clear();
    describeModsCache.set(cacheKey, described);
    return described.map((d) => ({ ...d, pluginNames: [...d.pluginNames],
      archiveNames: [...(d.archiveNames || [])],
      loosePayloadNames: [...(d.loosePayloadNames || [])] }));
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
  if (!dir || level > 3) return { names: [], masters: [], archives: [] };
  let cacheKey = '';
  let rootMtime = null;
  if (level === 0 && !o.fresh) {
    rootMtime = dirMtimeMs(dir);
    if (rootMtime !== null) {
      cacheKey = dir;
      const hit = pluginEvidenceCache.get(cacheKey);
      if (hit && hit.rootMtimeMs === rootMtime) {
        perfStats.evidenceCacheHits += 1;
        return { names: [...hit.names], masters: [...hit.masters],
          archives: [...(hit.archives || [])] };
      }
    }
  }
  if (level === 0) perfStats.evidenceWalks += 1;
  const out = { names: [], masters: [], archives: [] };
  let entries = [];
  try { entries = nodeFs.readdirSync(dir, { withFileTypes: true }); }
  catch (err) { return out; }
  entries.forEach((entry) => {
    const name = typeof entry === 'string' ? entry : entry.name;
    const full = path.join(dir, name);
    const isDir = entry && typeof entry.isDirectory === 'function'
      ? entry.isDirectory() : false;
    if (isDir) {
      // v0.3.55: kept originals are not staging plugins — counting
      // them would read a converted mod as both-present partial.
      if (level === 0 && name === SOURCE_FILES_DIR) return;
      const sub = pluginEvidenceInModDir(full, level + 1, o);
      out.names.push(...sub.names); out.masters.push(...sub.masters);
      out.archives.push(...(sub.archives || []));
    } else if (/\.(esm|esp|esl)$/i.test(name)) {
      out.names.push(name);
      const header = readPluginHeaderSync(full, o);
      if (header) out.masters.push(...header.masters);
    } else if (/\.ba2$/i.test(name)) {
      out.archives.push(name);
    }
  });
  if (cacheKey) {
    if (pluginEvidenceCache.size > 500) pluginEvidenceCache.clear();
    pluginEvidenceCache.set(cacheKey, {
      rootMtimeMs: rootMtime, names: out.names, masters: out.masters,
      archives: out.archives,
    });
  }
  return out;
}
// v0.5.10: plugin evidence inside a prerequisite mod's nested
// 'Source Files' folder (root + Data/, bounded like the staging
// scan). Empty when the folder does not exist (pre-migration
// staging, converted mods without kept originals).
function prerequisiteEvidenceInModDir(dir, opts) {
  if (!dir) return { names: [], masters: [], archives: [] };
  const nestedDir = path.join(dir, SOURCE_FILES_DIR);
  let exists = false;
  try { exists = nodeFs.existsSync(nestedDir); } catch (err) {}
  if (!exists) return { names: [], masters: [], archives: [] };
  return pluginEvidenceInModDir(nestedDir, 0, opts);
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
      // v0.5.10: nested prerequisite originals are the mod's
      // plugins for master resolution (a dependent mod mastering
      // e.g. DCInteriors must still resolve its provider), even
      // though they never deploy or enter the FO4 load order.
      if (desc.dir && isRequiredSourceDescriptor(desc)) {
        const nested = pluginHeadersInModDir(
          path.join(desc.dir, SOURCE_FILES_DIR), opts);
        const seen = new Set(out.stagingPlugins
          .map((pl) => pl.name.toLowerCase()));
        out.stagingPlugins = [...out.stagingPlugins,
          ...nested.filter((pl) => !seen.has(pl.name.toLowerCase()))];
      }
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
      // v0.6.30 native install flow, never external download.
      const current = missingMasterEntries(api)
        .find((e) => e.key === entry.key) || entry;
      if (current.fixAction === 'mods' || !current.url) {
        showMainPage(api, 'Mods');
      } else {
        await installMissingMasters(api, [current]);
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
  if (uninstallCompleted && !fallout34Managed(api)) {
    return { entries: [], missing: [], masters: [] };
  }
  perfStats.prerequisiteRefreshes += 1;
  try {
    const entries = entriesOverride || dependencyEntries(api);
    const missing = entries.filter((e) => e.missing);
    // Activation/profile/startup/manual refresh re-arms both
    // surfaces while problems remain (v0.6.30).
    rearmMissingNotifications();
    notifyMissingDependencies(api, entries, false);
    const masters = refreshMissingMasterHealthChecks(api);
    if (masters.length) {
      presentMissingMasters(api, reason || 'refresh', {
        entries: masters, notificationOnly: true });
    }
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
    try { stampCollectionMemberIdentity(api); } catch (err) { /* logged inside */ }
    try { backfillModOrigins(api); } catch (err) { /* logged inside */ }
    try { assignSourceModTypes(api); } catch (err) { /* logged inside */ }
    if (mode === 'masters') {
      // v0.6.30 did-install must re-present, not only register
      // invisible Health Checks.
      refreshPrerequisiteState(api, reason);
    } else {
      refreshPrerequisiteState(api, reason);
    }
  }, 250);
function scheduleModOperationRefresh(api, reason, mode) {
  if (resetInProgress
    || (uninstallCompleted && !fallout34Managed(api))) {
    return modOperationRefresh.stats();
  }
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


// --- Atomic conversion cleanup (v0.3.49) -------------------------------
// Failed/partial conversion evidence is deleted; original mod and
// failed conversion log are kept. Data files are removed ONLY with
// ownership evidence: a Vortex deployment-manifest entry sourced to
// this mod, or a hardlink to this mod's staging/source-cache file.
// Unmanaged copies are excluded from load order but never deleted.
function replaceDirWithCopy(sourceDir, destDir, fsx, opts) {
  const f = fsx || nodeFs;
  const parent = path.dirname(destDir);
  const stamp = `${process.pid}-${Date.now()}`;
  const nextDir = path.join(parent,
    `.fallout34-next-${path.basename(destDir)}-${stamp}`);
  const backupDir = path.join(parent,
    `.fallout34-backup-${path.basename(destDir)}-${stamp}`);
  f.mkdirSync(parent, { recursive: true });
  try { f.rmSync(nextDir, { recursive: true, force: true }); } catch (err) {}
  const excludeTop = new Set(((opts && opts.excludeTopLevel) || [])
    .map((n) => String(n).toLowerCase()));
  f.cpSync(sourceDir, nextDir, { recursive: true, preserveTimestamps: true,
    filter: excludeTop.size ? (src) => {
      const rel = path.relative(sourceDir, src);
      const top = rel.split(path.sep)[0];
      return !top || !excludeTop.has(top.toLowerCase());
    } : undefined });
  let backedUp = false;
  try {
    if (f.existsSync(destDir)) {
      try {
        f.renameSync(destDir, backupDir);
      } catch (renameErr) {
        f.cpSync(destDir, backupDir, { recursive: true });
        f.rmSync(destDir, { recursive: true, force: true });
      }
      backedUp = true;
    }
    try {
      f.renameSync(nextDir, destDir);
    } catch (renameErr) {
      f.cpSync(nextDir, destDir, { recursive: true });
      f.rmSync(nextDir, { recursive: true, force: true });
    }
  } catch (err) {
    try { f.rmSync(destDir, { recursive: true, force: true }); } catch (e) {}
    if (backedUp && f.existsSync(backupDir)) {
      try { f.renameSync(backupDir, destDir); }
      catch (e) { f.cpSync(backupDir, destDir, { recursive: true }); }
    }
    try { f.rmSync(nextDir, { recursive: true, force: true }); } catch (e) {}
    throw err;
  }
  if (backedUp) {
    try { f.rmSync(backupDir, { recursive: true, force: true }); }
    catch (err) { /* next cleanup can remove the backup */ }
  }
}
function convertedArtifactNames(state) {
  const names = new Set();
  [...(state.originalNames || []), ...(state.convertedNames || [])]
    .forEach((name) => {
      names.add(String(name).toLowerCase());
      const stem = String(name).replace(/\.(?:esm|esp|esl)$/i, '');
      names.add(`${stem.toLowerCase()}.ba2`);
      names.add(`${stem.toLowerCase()} - main.ba2`);
      names.add(`${stem.toLowerCase()} - textures.ba2`);
      names.add(`${stem.toLowerCase()} - voices.ba2`);
    });
  return names;
}
function removeArtifactsFromDir(dir, artifactNames, fsx) {
  const f = fsx || nodeFs;
  const removed = [];
  [dir, dir ? path.join(dir, 'Data') : ''].forEach((candidate) => {
    if (!candidate) return;
    let entries = [];
    try { entries = f.readdirSync(candidate); } catch (err) { return; }
    entries.forEach((name) => {
      if (!artifactNames.has(String(name).toLowerCase())) return;
      try {
        f.rmSync(path.join(candidate, name), { force: true });
        removed.push(path.join(candidate, name));
      } catch (err) { /* reported by caller state */ }
    });
  });
  return removed;
}
// External Changes auto-confirm (v0.3.52): conversion swaps staging
// content (original -> converted) and the installer rewrites base
// staging/Data stamp files while Vortex deployment manifests still
// describe the old deployment. On the next deploy Vortex therefore
// showed its External Changes dialog (live: base 3 modified,
// converted mods' originals "source deleted") and made the user
// pick Use newer / Save by hand. Vortex runs will-deploy handlers
// before its external-change check, so reconcile the manifests
// here, in the background, with the same outcomes those choices
// produce (Vortex externalChanges.ts applyFileActions):
//   source deleted  -> drop deployed file + manifest entry (Save)
//   dest deleted    -> drop manifest entry, redeploy from staging
//   same file (hardlink) modified -> entry time updated (content
//                      is already in staging through the link)
//   link replaced, staging newer -> drop dest + entry, redeploy
//   link replaced, dest newer    -> import dest into staging
//                      (Use newer), drop entry, redeploy
// Scoped to Fallout 34's own targets (dedicated copy + holding
// folders); other games' manifests and move deployment are left
// alone. Merged-mod entries are Vortex-auto-resolved already.
function deploymentManifestTargets(api, settings) {
  const s = settings || {};
  const targets = [];
  if (s.dedicatedFo4Path) {
    targets.push(path.join(s.dedicatedFo4Path, 'Data'));
    targets.push(s.dedicatedFo4Path);
  }
  // v0.5.10 prerequisite nesting: source mods used to deploy loose
  // into FO3/FNV Data; their manifests live there and must be
  // reconciled (entries dropped, links removed) or Vortex shows
  // External Changes for the nested staging. Only manifests with
  // our gameId + stagingPath are touched (guard in the caller), so
  // the source games' own Vortex deployments are never affected.
  // Holding targets cover the path-unset case exactly as the mod
  // types resolve them.
  try {
    const paths = resolveModTypePaths(s, stagingPath(api), os.tmpdir());
    targets.push(paths.fo3Source);
    targets.push(paths.fnvSource);
    targets.push(paths.fo3Holding);
    targets.push(paths.fnvHolding);
  } catch (err) { /* dedicated/holding targets still reconcile */ }
  let holding = '';
  try { holding = holdingRoot(api); } catch (err) { holding = ''; }
  if (holding) {
    targets.push(path.join(holding, 'pending-no-deploy'));
    targets.push(path.join(holding, 'base-no-deploy'));
    targets.push(path.join(holding, 'fo4-root-no-deploy'));
  }
  const seen = new Set();
  return targets.filter((target) => {
    const key = String(target).replace(/\\/g, '/').toLowerCase();
    if (!target || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
// v0.6.27: MCM settings files are player-owned. The game/MCM
// rewrites Data\\MCM\\Settings\\*.ini (e.g. FallUI.ini) when the
// player changes settings; that updated file is the truth and
// must persist across deploy/Play/profile switch. Reconcile
// therefore imports the deployed settings file into staging
// (Vortex "Use newer file" outcome) instead of reverting it,
// for any mod, and dest wins regardless of mtime so a fresh
// conversion/update shipping a newer default cannot overwrite
// player settings. Fresh installs still deploy the shipped
// default (no dest file yet). Tradeoff: a mod update's new
// default keys do not replace existing player settings; MCM
// supplies defaults for missing keys.
function isMcmSettingsIniPath(relPath) {
  const parts = String(relPath || '').split(/[\\/]+/)
    .filter(Boolean).map((part) => part.toLowerCase());
  return parts.length >= 3
    && parts[parts.length - 3] === 'mcm'
    && parts[parts.length - 2] === 'settings'
    && parts[parts.length - 1].endsWith('.ini');
}
function reconcileExternalChanges(api, settings, hooks) {
  const h = hooks || {};
  const f = h.fs || nodeFs;
  const staging = h.staging !== undefined ? h.staging : stagingPath(api);
  const targets = h.targets || deploymentManifestTargets(api, settings);
  const result = {
    manifests: 0, entries: 0, dropped: 0, restored: 0,
    imported: 0, retimed: 0, removedEntries: 0, skipped: 0,
    reverted: 0, duplicateDropped: 0, changes: [],
  };
  if (!staging) return result;
  const norm = (value) => String(value || '')
    .replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const statOrNull = (file) => {
    try { return f.statSync(file); } catch (err) { return null; }
  };

  // v0.6.30 cross-manifest duplicate ownership: base type
  // f34-base and default type both deploy Data\MCM\Settings\
  // FallUI.ini, each manifest owning the same dest. Processing
  // both ping-ponged the hardlink; the first-processed entry was
  // left refchange and Vortex dialogued on every manual Deploy
  // (live 21:43 EST, Load order tab). Pre-pass: group entries by
  // dest across ALL manifests, pick one winner (MCM settings:
  // base mod; else dest-linked source, then base, then sorted
  // manifest name for determinism), drop loser entries from
  // their manifests without importing/relinking them. Runs at
  // activation/startup/did-deploy too, so the next deploy's
  // in-memory manifest load is already single-owner; will-deploy
  // alone cannot suppress that deploy's dialog.
  const duplicateLosers = new Set();
  const duplicateWinnerLosers = new Map();
  {
    const groups = new Map();
    targets.forEach((targetDir) => {
      let names = [];
      try { names = f.readdirSync(targetDir); } catch (err) { return; }
      names.filter((name) => /^vortex\.deployment(?:\..+)?\.json$/i
        .test(name)).sort().forEach((manifestName) => {
        let manifest = null;
        try {
          manifest = JSON.parse(f.readFileSync(
            path.join(targetDir, manifestName), 'utf8'));
        } catch (err) { return; }
        if (!manifest || !Array.isArray(manifest.files)
          || (manifest.gameId && manifest.gameId !== GAME_ID)
          || (manifest.stagingPath
            && norm(manifest.stagingPath) !== norm(staging))
          || manifest.deploymentMethod === 'move') return;
        manifest.files.forEach((entry) => {
          const relPath = entry && String(entry.relPath || '');
          const source = entry && String(entry.source || '');
          const parts = relPath.split(/[\\/]+/).filter(Boolean);
          const targetParts = String((entry && entry.target) || '')
            .split(/[\\/]+/).filter(Boolean);
          if (!relPath || !source || parts.includes('..')
            || targetParts.includes('..')
            || source.startsWith('__') || entry.merge) return;
          const dst = path.join(targetDir, ...targetParts, ...parts);
          const key = norm(dst);
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push({
            entry, manifestName, relPath, source, dst,
            src: path.join(staging, source, ...parts),
          });
        });
      });
    });
    const linkedTo = (a, b) => {
      const sa = statOrNull(a); const sb = statOrNull(b);
      return !!(sa && sb && sa.ino !== 0
        && sa.dev === sb.dev && sa.ino === sb.ino);
    };
    groups.forEach((group) => {
      if (group.length < 2) return;
      // Same source listed twice is Vortex's own dedupe domain.
      if (new Set(group.map((g) => g.source)).size < 2) return;
      const isMcm = isMcmSettingsIniPath(group[0].relPath);
      const winner = (isMcm
        && group.find((g) => g.source === BASE_MOD_ID))
        || group.find((g) => linkedTo(g.dst, g.src))
        || group.find((g) => g.source === BASE_MOD_ID)
        || group[0];
      const losers = group.filter((g) => g !== winner);
      const entryKey = (g) => `${g.manifestName}|${g.source}|`
        + `${norm(g.relPath)}|${norm(g.entry.target || '')}`;
      losers.forEach((g) => duplicateLosers.add(entryKey(g)));
      duplicateWinnerLosers.set(entryKey(winner), losers);
    });
  }
  targets.forEach((targetDir) => {
    let names = [];
    try { names = f.readdirSync(targetDir); } catch (err) { return; }
    names.filter((name) => /^vortex\.deployment(?:\..+)?\.json$/i
      .test(name)).forEach((manifestName) => {
      const manifestPath = path.join(targetDir, manifestName);
      let manifest = null;
      try {
        manifest = JSON.parse(f.readFileSync(manifestPath, 'utf8'));
      } catch (err) { result.skipped += 1; return; }
      if (!manifest || !Array.isArray(manifest.files)) {
        result.skipped += 1;
        return;
      }
      // Another game's manifest, a staging folder we do not own, or
      // move deployment (staging files legitimately absent): leave
      // Vortex's own handling in charge.
      if ((manifest.gameId && manifest.gameId !== GAME_ID)
        || (manifest.stagingPath
          && norm(manifest.stagingPath) !== norm(staging))
        || manifest.deploymentMethod === 'move') {
        result.skipped += 1;
        return;
      }
      result.manifests += 1;
      let changed = false;
      const kept = [];
      manifest.files.forEach((entry) => {
        result.entries += 1;
        const relPath = entry && String(entry.relPath || '');
        const source = entry && String(entry.source || '');
        const parts = relPath.split(/[\\/]+/).filter(Boolean);
        if (!relPath || !source || parts.includes('..')
          || source.startsWith('__') || (entry && entry.merge)) {
          kept.push(entry);
          return;
        }
        const src = path.join(staging, source, ...parts);
        // v0.6.26: Vortex deployedFilePath joins target+relPath;
        // ignoring entry.target reconciled the wrong dest path
        // and left the real refchange for the dialog.
        const targetParts = String(entry.target || '')
          .split(/[\\/]+/).filter(Boolean);
        if (targetParts.includes('..')) { kept.push(entry); return; }
        const dst = path.join(targetDir, ...targetParts, ...parts);
        const srcStat = statOrNull(src);
        const dstStat = statOrNull(dst);
        const noteChange = (action) => {
          if (result.changes.length < 50) {
            result.changes.push({ relPath, source,
              target: entry.target || '', action });
          }
        };
        const dupKey = `${manifestName}|${source}|`
          + `${norm(relPath)}|${norm(entry.target || '')}`;
        if (duplicateLosers.has(dupKey)) {
          // Loser of duplicate dest ownership: drop only the
          // manifest entry; dest belongs to the winner.
          noteChange('duplicate-dropped');
          result.duplicateDropped += 1;
          result.removedEntries += 1;
          changed = true;
          return;
        }
        const dropDestAndEntry = (counter) => {
          noteChange(counter);
          try { f.rmSync(dst, { force: true }); } catch (err) {}
          result[counter] += 1;
          result.removedEntries += 1;
          changed = true;
        };
        // Import deployed file into staging (Use newer outcome),
        // relink dest to it, keep manifest entry: no dialog,
        // content preserved through purge/redeploy/profile switch.
        const importDestToStaging = () => {
          const temp = `${src}.fallout34-import-${process.pid}`;
          f.mkdirSync(path.dirname(src), { recursive: true });
          f.copyFileSync(dst, temp);
          f.renameSync(temp, src);
          const dstNow = statOrNull(dst);
          const when = entry.time
            ? new Date(entry.time)
            : (dstNow ? dstNow.mtime : new Date());
          try { f.rmSync(dst, { force: true }); } catch (err) {}
          try { f.linkSync(src, dst); }
          catch (linkErr) { f.copyFileSync(src, dst); }
          try { f.utimesSync(src, when, when); } catch (err) {}
          try { f.utimesSync(dst, when, when); } catch (err) {}
          entry.time = Math.round(when.getTime());
          result.imported += 1;
          noteChange('imported');
          changed = true;
          kept.push(entry);
        };
        // v0.3.55: kept originals never deploy. If Vortex linked
        // them before file overrides landed, drop dest + entry.
        // v0.5.10: same for the prerequisite README (staging-root
        // label, file-overridden; previously deployed loose into
        // source Data) and, via the source-missing branch below,
        // for pre-nesting prerequisite files whose staging copy
        // moved under 'Source Files' (rename keeps the inode, so
        // dropping the dest name leaves the nested file intact).
        if ((parts[0] && parts[0].toLowerCase()
          === SOURCE_FILES_DIR.toLowerCase())
          || relPath.toLowerCase()
            === PREREQUISITE_README.toLowerCase()) {
          if (dstStat) dropDestAndEntry('dropped');
          else { result.removedEntries += 1; changed = true; }
          return;
        }
        if (!srcStat && !dstStat) {
          result.removedEntries += 1;
          changed = true;
          return;
        }
        if (!srcStat) {
          // v0.6.27: player settings survive even if staging copy
          // was removed (conversion swap): recreate staging from
          // the deployed settings file instead of deleting it.
          if (isMcmSettingsIniPath(relPath) && dstStat
            && !dstStat.isDirectory()) {
            try { importDestToStaging(); return; }
            catch (err) {
              log('warn', 'fallout34: settings import failed; '
                + 'leaving entry for Vortex', { relPath, source, err });
              kept.push(entry);
              return;
            }
          }
          dropDestAndEntry('dropped');
          return;
        }
        if (!dstStat) {
          // 'Links were deleted' (v0.3.54, live .53): the deployed
          // hardlink is gone but staging holds the converted file.
          // Dropping the entry was not enough — Vortex's external
          // check can run before will-deploy, so the dialog still
          // appeared and its Save choice deleted the STAGING file,
          // emptying the mod. Recreate the link (copy fallback)
          // and keep+retime the entry: Vortex then sees no change
          // at all, whenever its check runs.
          try {
            f.mkdirSync(path.dirname(dst), { recursive: true });
            try { f.linkSync(src, dst); }
            catch (linkErr) { f.copyFileSync(src, dst); }
            try { f.utimesSync(dst, srcStat.atime, srcStat.mtime); }
            catch (err) { /* link shares mtime anyway */ }
            entry.time = Math.round(srcStat.mtimeMs);
            result.restored += 1;
            changed = true;
            kept.push(entry);
          } catch (err) {
            log('warn', 'fallout34: external-change relink failed; '
              + 'leaving entry for Vortex', { relPath, source, err });
            kept.push(entry);
          }
          return;
        }
        if (srcStat.isDirectory() || dstStat.isDirectory()) {
          kept.push(entry);
          return;
        }
        const sameFile = srcStat.ino !== 0
          && srcStat.dev === dstStat.dev && srcStat.ino === dstStat.ino;
        if (sameFile) {
          // Modified through the hardlink (game/installer wrote the
          // deployed name): staging already holds the new content.
          if (Math.abs((entry.time || 0) - srcStat.mtimeMs) > 2) {
            entry.time = Math.round(srcStat.mtimeMs);
            result.retimed += 1;
            changed = true;
          }
          kept.push(entry);
          return;
        }
        // Duplicate winner, dest still linked to an unchanged
        // loser copy (e.g. FallUI shipped default, mtime = loser
        // entry time): relink to winner staging WITHOUT importing
        // loser content over winner settings. Dest newer than
        // loser entry time means the player wrote through the
        // loser link; that falls through to MCM import below.
        const dupLosers = duplicateWinnerLosers.get(dupKey) || [];
        const unchangedLoser = dupLosers.find((g) => {
          const ls = statOrNull(g.src);
          return ls && dstStat.ino !== 0 && ls.dev === dstStat.dev
            && ls.ino === dstStat.ino
            && dstStat.mtimeMs <= (g.entry.time || ls.mtimeMs) + 2;
        });
        if (unchangedLoser) {
          try {
            f.rmSync(dst, { force: true });
            try { f.linkSync(src, dst); }
            catch (linkErr) { f.copyFileSync(src, dst); }
            const when = entry.time
              ? new Date(entry.time) : srcStat.mtime;
            try { f.utimesSync(src, when, when); } catch (err) {}
            try { f.utimesSync(dst, when, when); } catch (err) {}
            entry.time = Math.round(when.getTime());
            result.restored += 1;
            noteChange('duplicate-winner-relinked');
            changed = true;
            kept.push(entry);
          } catch (err) { kept.push(entry); }
          return;
        }
        if (isMcmSettingsIniPath(relPath)) {
          // v0.6.27: deployed player settings are truth, even
          // when staging default is newer (fresh conversion).
          // Identical content needs no action beyond retime.
          let identical = false;
          try {
            identical = srcStat.size === dstStat.size
              && f.readFileSync(src).equals(f.readFileSync(dst));
          } catch (err) { identical = false; }
          if (identical) {
            try {
              f.rmSync(dst, { force: true });
              try { f.linkSync(src, dst); }
              catch (linkErr) { f.copyFileSync(src, dst); }
              const when = entry.time
                ? new Date(entry.time) : srcStat.mtime;
              try { f.utimesSync(src, when, when); } catch (err) {}
              try { f.utimesSync(dst, when, when); } catch (err) {}
              entry.time = Math.round(when.getTime());
              result.restored += 1;
              changed = true;
              kept.push(entry);
            } catch (err) { kept.push(entry); }
            return;
          }
          try { importDestToStaging(); }
          catch (err) {
            log('warn', 'fallout34: settings import failed; '
              + 'leaving entry for Vortex', { relPath, source, err });
            kept.push(entry);
          }
          return;
        }
        if (srcStat.mtimeMs >= dstStat.mtimeMs) {
          // v0.5.9 (live loose-only bypass): staging swap replaced
          // the staging file (new inode, same relPath); dropping
          // the deployed dest here left Vortex's external check
          // seeing a manifest entry whose link was deleted --
          // 'Links were deleted' dialog for Custom Vector Maps.
          // Relink dest to the new staging file and restore the
          // manifest time on both names, so the check sees no
          // change at all whenever it runs.
          try {
            f.rmSync(dst, { force: true });
            try { f.linkSync(src, dst); }
            catch (linkErr) { f.copyFileSync(src, dst); }
            const when = entry.time
              ? new Date(entry.time) : srcStat.mtime;
            try { f.utimesSync(src, when, when); } catch (err) {}
            try { f.utimesSync(dst, when, when); } catch (err) {}
            entry.time = Math.round(when.getTime());
            result.restored += 1;
            changed = true;
            kept.push(entry);
          } catch (err) {
            log('warn', 'fallout34: external-change relink failed; '
              + 'leaving entry for Vortex', { relPath, source, err });
            kept.push(entry);
          }
          return;
        }
        // v0.6.26: Fallout 34 base-mod files revert to staging
        // (standing rule Revert -> Confirm, never Save/Use newer).
        // The game/installer rewriting a deployed base file must
        // not silently become the new staging content.
        if (source === BASE_MOD_ID) {
          try {
            f.rmSync(dst, { force: true });
            try { f.linkSync(src, dst); }
            catch (linkErr) { f.copyFileSync(src, dst); }
            const when = entry.time
              ? new Date(entry.time) : srcStat.mtime;
            try { f.utimesSync(src, when, when); } catch (err) {}
            try { f.utimesSync(dst, when, when); } catch (err) {}
            entry.time = Math.round(when.getTime());
            result.reverted += 1;
            noteChange('reverted');
            changed = true;
            kept.push(entry);
          } catch (err) {
            log('warn', 'fallout34: external-change revert failed; '
              + 'leaving entry for Vortex', { relPath, source, err });
            kept.push(entry);
          }
          return;
        }
        // Deployed file is newer and no longer linked: Use newer —
        // import it into staging, then redeploy from there.
        try { importDestToStaging(); }
        catch (err) {
          log('warn', 'fallout34: external-change import failed; '
            + 'leaving entry for Vortex', { relPath, source, err });
          kept.push(entry);
        }
      });
      if (changed) {
        manifest.files = kept;
        const temp = `${manifestPath}.fallout34-tmp-${process.pid}`;
        try {
          f.writeFileSync(temp, JSON.stringify(manifest));
          f.renameSync(temp, manifestPath);
        } catch (err) {
          // Locked/held manifest must not abort reconcile for the
          // remaining targets (dialog would return): direct write.
          try { f.writeFileSync(manifestPath, JSON.stringify(manifest)); }
          catch (err2) {
            log('warn', 'fallout34: deployment manifest write failed',
              { manifestPath, err: err2 });
          }
        }
      }
    });
  });
  const acted = result.dropped + result.restored + result.imported
    + result.retimed + result.reverted + result.duplicateDropped;
  if (acted) {
    log('info', 'fallout34: external changes auto-confirmed '
      + '(no dialog)', result);
  }
  return result;
}
function deploymentManifestDataCleanup(dataDir, desc, artifactNames,
  counterpartPaths, fsx) {
  const f = fsx || nodeFs;
  const removed = [];
  if (!dataDir) return removed;
  const sourceIds = new Set([
    desc && desc.id,
    desc && desc.mod && desc.mod.installationPath,
    desc && desc.dir ? path.basename(desc.dir) : '',
  ].filter(Boolean).map((value) => String(value).toLowerCase()));
  const isArtifactRelPath = (relPath) => {
    const normalized = String(relPath || '').replace(/\\/g, '/');
    const base = normalized.split('/').pop().toLowerCase();
    return artifactNames.has(base);
  };
  let entries = [];
  try { entries = f.readdirSync(dataDir); } catch (err) { return removed; }
  entries.filter((name) => /^vortex\.deployment(?:\..+)?\.json$/i.test(name))
    .forEach((manifestName) => {
      const manifestPath = path.join(dataDir, manifestName);
      let manifest = null;
      try {
        manifest = JSON.parse(f.readFileSync(manifestPath, 'utf8'));
      } catch (err) { return; }
      if (!manifest || !Array.isArray(manifest.files)) return;
      let changed = false;
      manifest.files = manifest.files.filter((entry) => {
        const owned = entry && sourceIds.has(
          String(entry.source || '').toLowerCase())
          && isArtifactRelPath(entry.relPath);
        if (!owned) return true;
        const target = path.join(dataDir,
          String(entry.relPath).replace(/[\\/]+/g, path.sep));
        // Never follow a manifest path outside dedicated Data.
        const relative = path.relative(dataDir, target);
        if (relative.startsWith('..') || path.isAbsolute(relative)) {
          return true;
        }
        try {
          f.rmSync(target, { force: true });
          removed.push(target);
        } catch (err) { return true; }
        changed = true;
        return false;
      });
      if (changed) {
        const temp = `${manifestPath}.fallout34-tmp-${process.pid}`;
        f.writeFileSync(temp, JSON.stringify(manifest));
        f.renameSync(temp, manifestPath);
      }
    });
  // Hardlink evidence: Data file is the same file object as this
  // mod's staging/source-cache counterpart. Removing the Data name
  // leaves the original staging/cache file intact.
  const counterparts = (counterpartPaths || []).filter(Boolean);
  entries.forEach((name) => {
    if (!artifactNames.has(String(name).toLowerCase())) return;
    const target = path.join(dataDir, name);
    if (removed.includes(target)) return;
    let targetStat = null;
    try { targetStat = f.statSync(target); } catch (err) { return; }
    if (!targetStat || !(targetStat.nlink > 1)) return;
    const linked = counterparts.some((counterpart) => {
      try {
        const stat = f.statSync(counterpart);
        return stat.dev === targetStat.dev
          && stat.ino === targetStat.ino && stat.ino !== 0;
      } catch (err) { return false; }
    });
    if (!linked) return;
    try {
      f.rmSync(target, { force: true });
      removed.push(target);
    } catch (err) { /* excluded from load order regardless */ }
  });
  return removed;
}
function purgeConversionWork(api, settings, desc, hooks) {
  const keepConvertOut = !!(hooks && hooks.keepConvertOut);
  const h = hooks || {};
  const f = h.fs || nodeFs;
  const removed = [];
  let holding = '';
  try { holding = h.holdingRoot || holdingRoot(api); } catch (err) {}
  const candidates = [];
  if (holding) {
    // v0.3.54: on success keep convert-out as the recovery copy —
    // if staging is later emptied (External Changes Save choice),
    // converted output restores from here without reconversion.
    if (!keepConvertOut) {
      candidates.push(path.join(holding, 'convert-out', desc.id));
    }
    candidates.push(path.join(holding, 'modconv-work',
      desc.origin, 'run'));
  }
  if (settings && settings.workFolder) {
    candidates.push(path.join(settings.workFolder, 'modconv',
      desc.origin, 'run'));
    candidates.push(path.join(settings.workFolder, 'modconv-work',
      desc.origin, 'run'));
  }
  // modconv.log lives beside run/, never inside it: failed log kept.
  [...new Set(candidates)].forEach((candidate) => {
    try {
      if (f.existsSync(candidate)) {
        f.rmSync(candidate, { recursive: true, force: true });
        removed.push(candidate);
      }
    } catch (err) { /* best effort, state still excluded */ }
  });
  return removed;
}
// v0.3.53 record recovery: staging holds only converted output
// (+ BA2) but the complete record is missing/incomplete — rebuild
// it instead of reconverting. Also restore deployable mod type for
// every complete conversion (a converted mod left f34-pending
// deploys to the holding folder and vanishes from the load order),
// and remove stale ORIGINAL plugins from dedicated Data for
// complete mods (manifest-owned/hardlink evidence only; unmanaged
// copies stay excluded from load order, never deleted blindly).
// v0.3.54 empty-staging recovery: External Changes 'Save' on a
// links-deleted entry deleted the converted staging files, leaving
// an empty (redundant) mod folder. If converted output survives in
// convert-out or the converter work run, restore it to staging —
// no reconversion. Only when nothing survives does the mod fall
// back to awaiting/reconverting in the pipeline.
function recoverEmptyStaging(api, described, records, settings, hooks) {
  const h = hooks || {};
  const f = h.fs || nodeFs;
  const result = { restored: [] };
  let holding = '';
  try { holding = h.holdingRoot || holdingRoot(api); } catch (err) {}
  (described || []).forEach((desc) => {
    if (!desc || desc.id === BASE_MOD_ID || !desc.dir
      || (desc.origin !== 'fo3' && desc.origin !== 'fnv')
      || isRequiredSourceDescriptor(desc)) return;
    let stagingEntries = [];
    try { stagingEntries = f.readdirSync(desc.dir); } catch (err) {}
    const stagingPlugins = pluginHeadersInModDir(desc.dir)
      .map((pl) => pl.name);
    if (stagingPlugins.length) return; // not empty of plugins
    // v0.5.6: asset-only converted staging is not empty.
    const existingRec = (records || {})[desc.id];
    if (existingRec && existingRec.complete && existingRec.looseOnly
      && loosePayloadFilesInDir(desc.dir, f).length) return;
    const sources = [];
    if (holding) {
      sources.push(path.join(holding, 'convert-out', desc.id));
      sources.push(path.join(holding, 'modconv-work', desc.origin,
        'run', 'Data'));
      sources.push(path.join(holding, 'modconv-work', desc.origin,
        'run'));
    }
    if (settings && settings.workFolder) {
      sources.push(path.join(settings.workFolder, 'modconv',
        desc.origin, 'run', 'Data'));
      sources.push(path.join(settings.workFolder, 'modconv-work',
        desc.origin, 'run', 'Data'));
    }
    const source = sources.find((candidate) => {
      try {
        if (!f.existsSync(candidate)) return false;
        // v0.3.56: never recover a carrier-only output (empty light
        // plugin, no archives/files) as a completed conversion.
        const inspected = inspectConvertedOutputDir(candidate, f);
        return (inspected.converted.length > 0
          && !inspected.carrierOnly)
          || (!inspected.originals.length
            && (inspected.archives.length > 0
              || inspected.payloadFiles.length > 0));
      } catch (err) { return false; }
    });
    if (!source) return;
    try {
      replaceDirWithCopy(source, desc.dir, f);
      // Work-run Data may also hold an original copy: converted
      // output only in staging.
      const originals = pluginHeadersInModDir(desc.dir)
        .map((pl) => pl.name)
        .filter((name) => !isConvertedPluginName(name));
      if (originals.length) {
        removeArtifactsFromDir(desc.dir, new Set(
          originals.map((name) => name.toLowerCase())), f);
      }
    } catch (err) {
      log('error', 'fallout34: empty-staging recovery failed',
        { id: desc.id, source, err });
      return;
    }
    const outputPlugins = pluginHeadersInModDir(desc.dir)
      .map((pl) => pl.name).filter(isConvertedPluginName);
    const restoredPayload = loosePayloadFilesInDir(desc.dir, f);
    if (!outputPlugins.length && !restoredPayload.length
      && !archiveNamesInDir(desc.dir, f).length) return;
    if (records && !(records[desc.id]
      && records[desc.id].complete)) {
      const cacheDir = holding
        ? path.join(holding, 'source-cache', desc.id) : '';
      records[desc.id] = {
        ...(records[desc.id] || {}),
        origin: desc.origin, complete: true, exitCode: 0,
        recovered: true,
        convertedAt: new Date().toISOString(),
        outputPlugins,
        looseOnly: !(cacheDir && f.existsSync(cacheDir)
          && pluginHeadersInModDir(cacheDir)
            .some((pl) => !isConvertedPluginName(pl.name))),
        originalPlugins: cacheDir && f.existsSync(cacheDir)
          ? pluginHeadersInModDir(cacheDir).map((pl) => pl.name)
            .filter((name) => !isConvertedPluginName(name)) : [],
        cacheDir,
        installerVersion: installerVersion(settings || {}),
      };
    }
    if (desc.mod && desc.mod.type === 'f34-pending'
      && actions && typeof actions.setModType === 'function'
      && api && api.store) {
      api.store.dispatch(actions.setModType(GAME_ID, desc.id, ''));
    }
    result.restored.push(desc.id);
    log('warn', 'fallout34: restored converted output to empty '
      + 'staging; not reconverting', { id: desc.id, source });
    void stagingEntries;
  });
  if (result.restored.length && api && api.store && records) {
    setPersistent(api, 'conversionRecords', { ...records });
    invalidateHealthSnapshots();
    clearPerfScanCaches();
  }
  return result;
}
// v0.3.56: a mod already declared converted whose staging is
// carrier-only AND whose source cache holds no original plugin is
// a false success (empty converter input). Purge the carrier,
// delete the record, return the mod to awaiting with reinstall
// guidance. A real converted staging (archives/payload/larger
// plugin) or a preserved original in cache is never touched.
function invalidateCarrierConversions(api, described, records,
  settings, hooks) {
  const h = hooks || {};
  const f = h.fs || nodeFs;
  const result = { invalidated: [] };
  let holding = '';
  try { holding = h.holdingRoot || holdingRoot(api); } catch (err) {}
  (described || []).forEach((desc) => {
    if (!desc || desc.id === BASE_MOD_ID || !desc.dir
      || (desc.origin !== 'fo3' && desc.origin !== 'fnv')
      || isRequiredSourceDescriptor(desc)) return;
    const rec = (records || {})[desc.id];
    const state = conversionStateForDescriptor(desc, rec);
    if (!state.outputOnly && !(rec && rec.complete)) return;
    if (!f.existsSync(desc.dir)) return;
    const staging = inspectConvertedOutputDir(desc.dir, f);
    if (!staging.carrierOnly) return;
    const cacheDir = (rec && rec.cacheDir)
      || (holding ? path.join(holding, 'source-cache', desc.id) : '');
    const cachedOriginals = cacheDir && f.existsSync(cacheDir)
      ? pluginStatsInDir(cacheDir, f)
        .filter((pl) => !isConvertedPluginName(pl.name)) : [];
    const keptOriginals = pluginStatsInDir(
      path.join(desc.dir, SOURCE_FILES_DIR), f)
      .filter((pl) => !isConvertedPluginName(pl.name));
    if (cachedOriginals.length || keptOriginals.length) return;
    try {
      removeArtifactsFromDir(desc.dir, new Set(
        staging.converted.map((pl) => pl.name.toLowerCase())), f);
    } catch (err) { /* excluded below regardless */ }
    purgeConversionWork(api, settings, desc, h);
    if (records && records[desc.id]) delete records[desc.id];
    if (actions && typeof actions.setModType === 'function'
      && api && api.store) {
      api.store.dispatch(actions.setModType(
        GAME_ID, desc.id, 'f34-pending'));
    }
    result.invalidated.push(desc.id);
    log('error', 'fallout34: false conversion invalidated — '
      + 'carrier-only output and no original plugin preserved; '
      + 'reinstall/redownload the mod, then convert again',
      { id: desc.id });
  });
  if (result.invalidated.length && api && api.store && records) {
    setPersistent(api, 'conversionRecords', { ...records });
    invalidateHealthSnapshots();
    clearPerfScanCaches();
  }
  return result;
}
function recoverConvertedRecords(api, described, records, settings,
  dataNames, hooks) {
  const h = hooks || {};
  const f = h.fs || nodeFs;
  const result = { recovered: [], retyped: [], removedDataFiles: [] };
  let holding = '';
  try { holding = h.holdingRoot || holdingRoot(api); } catch (err) {}
  const dataDir = settings && settings.dedicatedFo4Path
    ? path.join(settings.dedicatedFo4Path, 'Data') : '';
  (described || []).forEach((desc) => {
    if (!desc || desc.id === BASE_MOD_ID
      || (desc.origin !== 'fo3' && desc.origin !== 'fnv')
      || isRequiredSourceDescriptor(desc)) return;
    const rec = (records || {})[desc.id];
    const state = conversionStateForDescriptor(desc, rec, dataNames);
    if (!state.complete) return;
    if (!state.explicitComplete && records) {
      const cacheDir = (rec && rec.cacheDir)
        || (holding ? path.join(holding, 'source-cache', desc.id) : '');
      const cachedOriginals = cacheDir && f.existsSync(cacheDir)
        ? pluginHeadersInModDir(cacheDir).map((pl) => pl.name)
          .filter((name) => !isConvertedPluginName(name))
        : [];
      records[desc.id] = {
        ...(rec || {}),
        origin: desc.origin,
        sourceHash: (rec && rec.sourceHash)
          || (cacheDir && f.existsSync(cacheDir)
            ? hashDirSync(cacheDir, { fresh: true }) : ''),
        outputHash: desc.dir && f.existsSync(desc.dir)
          ? hashDirSync(desc.dir, { fresh: true }) : '',
        installerVersion: (rec && rec.installerVersion)
          || installerVersion(settings || {}),
        convertedAt: (rec && rec.convertedAt)
          || new Date().toISOString(),
        outputPlugins: state.stagingConvertedNames,
        originalPlugins: cachedOriginals.length
          ? cachedOriginals : state.originalNames,
        cacheDir,
        complete: true,
        exitCode: 0,
        recovered: true,
      };
      result.recovered.push(desc.id);
      log('warn', 'fallout34: rebuilt complete conversion record '
        + 'from converted staging output; not reconverting',
        { id: desc.id, outputPlugins: state.stagingConvertedNames });
    }
    if (desc.mod && desc.mod.type === 'f34-pending'
      && actions && typeof actions.setModType === 'function'
      && api && api.store) {
      api.store.dispatch(actions.setModType(GAME_ID, desc.id, ''));
      result.retyped.push(desc.id);
    }
    if (dataDir && state.dataOriginalNames.length) {
      const artifactNames = new Set(state.dataOriginalNames
        .map((name) => name.toLowerCase()));
      const cacheDir = ((records || {})[desc.id] || {}).cacheDir
        || (holding ? path.join(holding, 'source-cache', desc.id) : '');
      const counterpartPaths = [];
      state.dataOriginalNames.forEach((name) => {
        [cacheDir, cacheDir ? path.join(cacheDir, 'Data') : '']
          .forEach((dir) => {
            if (dir) counterpartPaths.push(path.join(dir, name));
          });
      });
      result.removedDataFiles.push(...deploymentManifestDataCleanup(
        dataDir, desc, artifactNames, counterpartPaths, f));
    }
  });
  if (result.recovered.length && api && api.store) {
    setPersistent(api, 'conversionRecords', { ...records });
    invalidateHealthSnapshots();
    clearPerfScanCaches();
  }
  return result;
}
function cleanupPartialConversions(api, described, records, settings,
  dataNames, hooks) {
  const h = hooks || {};
  const f = h.fs || nodeFs;
  const result = { cleaned: [], failures: [], removedDataFiles: [] };
  let holding = '';
  try { holding = h.holdingRoot || holdingRoot(api); } catch (err) {}
  const dataDir = settings && settings.dedicatedFo4Path
    ? path.join(settings.dedicatedFo4Path, 'Data') : '';
  (described || []).forEach((desc) => {
    if (!desc || desc.id === BASE_MOD_ID
      || (desc.origin !== 'fo3' && desc.origin !== 'fnv')
      || isRequiredSourceDescriptor(desc)) return;
    const rec = (records || {})[desc.id];
    const state = conversionStateForDescriptor(desc, rec, dataNames);
    if (!state.partial) return;
    const cacheDir = (rec && rec.cacheDir)
      || (holding ? path.join(holding, 'source-cache', desc.id) : '');
    const cacheExists = !!(cacheDir && f.existsSync(cacheDir));
    const stagingExists = !!(desc.dir && f.existsSync(desc.dir));
    // Nothing physical to clean (fixture / already purged): load
    // order exclusion still applies, no destructive guessing.
    if (!stagingExists && !cacheExists
      && !state.dataConvertedNames.length
      && !state.dataOriginalNames.length) return;
    try {
      const artifactNames = convertedArtifactNames(state);
      const counterpartPaths = [];
      [...state.originalNames, ...state.convertedNames].forEach((name) => {
        [desc.dir, desc.dir ? path.join(desc.dir, 'Data') : '',
          cacheDir, cacheDir ? path.join(cacheDir, 'Data') : '']
          .forEach((dir) => {
            if (dir) counterpartPaths.push(path.join(dir, name));
          });
      });
      result.removedDataFiles.push(...deploymentManifestDataCleanup(
        dataDir, desc, artifactNames, counterpartPaths, f));
      if (cacheExists && desc.dir) {
        // Original preserved in source cache: staging returns to
        // exactly the original mod, converted output gone.
        replaceDirWithCopy(cacheDir, desc.dir, f);
      } else if (stagingExists && state.stagingOriginalNames.length) {
        removeArtifactsFromDir(desc.dir, new Set(
          [...artifactNames].filter((name) => !state.originalNames
            .some((original) => original.toLowerCase() === name))), f);
      } else if (stagingExists) {
        throw new Error('original source cache missing; '
          + 'partial output left excluded, reinstall the mod');
      }
      purgeConversionWork(api, settings, desc, h);
      if (records && records[desc.id]) delete records[desc.id];
      if (actions && typeof actions.setModType === 'function'
        && api && api.store) {
        api.store.dispatch(actions.setModType(
          GAME_ID, desc.id, 'f34-pending'));
      }
      result.cleaned.push(desc.id);
      log('warn', 'fallout34: purged partial conversion output; '
        + 'mod returned to awaiting conversion', { id: desc.id });
    } catch (err) {
      result.failures.push({
        id: desc.id, error: err && err.message ? err.message : String(err),
      });
      log('error', 'fallout34: partial conversion cleanup failed',
        { id: desc.id, err });
    }
  });
  if (result.cleaned.length && api) {
    try {
      const persistent = getPersistent(api) || {};
      const targetNames = new Set();
      (described || []).filter((desc) => result.cleaned.includes(desc.id))
        .forEach((desc) => {
          const state = conversionStateForDescriptor(
            desc, null, dataNames);
          [...state.originalNames, ...state.convertedNames]
            .forEach((name) => targetNames.add(name.toLowerCase()));
        });
      const strip = (entries) => (entries || []).filter((entry) => {
        const name = entry && (entry.name || entry.id || entry);
        return !targetNames.has(String(name).toLowerCase());
      });
      if (persistent.conversionRecords) {
        const nextRecords = { ...persistent.conversionRecords };
        result.cleaned.forEach((id) => { delete nextRecords[id]; });
        setPersistent(api, 'conversionRecords', nextRecords);
      }
      if (persistent.pluginLoadOrderByProfile) {
        const byProfile = {};
        Object.keys(persistent.pluginLoadOrderByProfile)
          .forEach((profileId) => {
            byProfile[profileId] = strip(
              persistent.pluginLoadOrderByProfile[profileId]);
          });
        setPersistent(api, 'pluginLoadOrderByProfile', byProfile);
      }
      if (persistent.pluginLoadOrder) {
        setPersistent(api, 'pluginLoadOrder',
          strip(persistent.pluginLoadOrder));
      }
      if (persistent.blockedPluginsByProfile) {
        const byProfile = {};
        Object.keys(persistent.blockedPluginsByProfile)
          .forEach((profileId) => {
            byProfile[profileId] = strip(
              persistent.blockedPluginsByProfile[profileId]);
          });
        setPersistent(api, 'blockedPluginsByProfile', byProfile);
      }
      if (persistent.blockedPlugins) {
        setPersistent(api, 'blockedPlugins',
          strip(persistent.blockedPlugins));
      }
    } catch (err) {
      log('warn', 'fallout34: partial cleanup record update failed', err);
    }
    invalidateHealthSnapshots();
    clearPerfScanCaches();
  }
  return result;
}

// v0.3.55 Keep original files: mirror the preserved source cache
// into staging/'Source Files' for converted user mods (backfill for
// mods converted before the option existed), or remove that folder
// when the option is off. Awaiting mods are untouched — originals
// already sit at staging root and a running conversion must not be
// disturbed. Deployment exclusion is the game-level
// ignoreDeploy pattern (v0.6.20). Vortex fileOverrides are
// absolute destination paths a mod wins conflicts with --
// the relative 'Source Files/...' overrides dispatched
// before v0.6.20 excluded nothing and are cleared here;
// reconcile still drops any legacy deployed 'Source Files'
// manifest entry as a belt-and-braces guard.
function setSourceFilesOverrides(api, desc, relFiles, override) {
  if (!actions || typeof actions.setFileOverride !== 'function'
    || !api || !api.store) return 0;
  void override;
  // v0.6.30 correct action shape setFileOverride(gameId, modId,
  // files[]) replaces the array; the old (path, false) calls
  // no-oped, leaving bogus relative overrides in place. Clear
  // only our legacy relative entries, preserve absolute ones
  // (e.g. FallUI.ini single-owner override).
  const existing = Array.isArray(desc.mod && desc.mod.fileOverrides)
    ? desc.mod.fileOverrides : [];
  const legacy = new Set((relFiles || []).map((rel) =>
    `${SOURCE_FILES_DIR}/${rel}`.toLowerCase()));
  const next = existing.filter((f) => {
    const n = String(f).replace(/\\/g, '/').toLowerCase();
    return !legacy.has(n) && !n.startsWith(
      `${SOURCE_FILES_DIR.toLowerCase()}/`);
  });
  if (next.length === existing.length) return 0;
  try {
    api.store.dispatch(actions.setFileOverride(GAME_ID, desc.id, next));
    return 1;
  } catch (err) { return 0; }
}
// v0.3.59: old-format converted staging can still hold original
// archives/plugins beside converted output (duplicate of the
// Source Files copy). Remove root originals that exist in the
// preserved source set; never touch converted _F34/_FNV34 output,
// BA2s, or loose files (same-path loose files may be converted).
function cleanupConvertedStagingOriginals(desc, cacheDir, dest, f) {
  const preserved = new Set();
  [cacheDir, dest].forEach((dir) => {
    if (dir && f.existsSync(dir)) {
      listRelativeFiles(dir, f).forEach((rel) => {
        if (!rel.includes('/')) preserved.add(rel.toLowerCase());
      });
    }
  });
  let removed = 0;
  listRelativeFiles(desc.dir, f).forEach((rel) => {
    if (rel.includes('/')) return;
    if (!/\.(bsa|esp|esm|esl)$/i.test(rel)) return;
    if (/_F(NV)?34\.(esp|esm|esl)$/i.test(rel)) return;
    if (!preserved.has(rel.toLowerCase())) return;
    try { f.rmSync(path.join(desc.dir, rel), { force: true }); removed += 1; }
    catch (err) { /* leave for next pipeline run */ }
  });
  return removed;
}
function syncSourceFilesForMod(api, desc, settings, hooks) {
  const h = hooks || {};
  const f = h.fs || nodeFs;
  if (!desc || !desc.dir || desc.id === BASE_MOD_ID
    || isRequiredSourceDescriptor(desc)
    || (desc.origin !== 'fo3' && desc.origin !== 'fnv')) {
    return { id: desc && desc.id, action: 'skipped' };
  }
  const dest = path.join(desc.dir, SOURCE_FILES_DIR);
  const keep = !settings || settings.keepOriginalFiles !== false;
  // v0.3.59 cleanup runs regardless of the keep setting: converted
  // staging root holds converted output only.
  {
    const records0 = h.records || {};
    const state0 = conversionStateForDescriptor(desc, records0[desc.id]);
    if (state0.stagingConvertedNames.length > 0) {
      let holding0 = '';
      try { holding0 = h.holdingRoot || holdingRoot(api); } catch (err) {}
      const cache0 = h.cacheDir
        || (holding0 ? path.join(holding0, 'source-cache', desc.id) : '');
      cleanupConvertedStagingOriginals(desc, cache0, dest, f);
    }
  }
  if (!keep) {
    const relFiles = listRelativeFiles(dest, f);
    if (relFiles.length || f.existsSync(dest)) {
      try { f.rmSync(dest, { recursive: true, force: true }); }
      catch (err) { return { id: desc.id, action: 'remove-failed' }; }
      setSourceFilesOverrides(api, desc, relFiles, false);
      return { id: desc.id, action: 'removed', files: relFiles.length };
    }
    return { id: desc.id, action: 'absent' };
  }
  const records = h.records || {};
  const state = conversionStateForDescriptor(desc, records[desc.id]);
  const convertedStaging = (state.stagingConvertedNames.length > 0
    || state.complete)
    && !state.stagingOriginalNames.length;
  if (!convertedStaging && !h.justConverted) {
    return { id: desc.id, action: 'awaiting' };
  }
  let holding = '';
  try { holding = h.holdingRoot || holdingRoot(api); } catch (err) {}
  const cacheDir = h.cacheDir
    || (holding ? path.join(holding, 'source-cache', desc.id) : '');
  if (!cacheDir || !f.existsSync(cacheDir)) {
    return { id: desc.id, action: 'no-cache' };
  }
  // Idempotent: pipeline runs this every deploy, so only recopy
  // when the kept set differs from the cache (paths + sizes).
  const fingerprint = (dir) => listRelativeFiles(dir, f)
    .filter((rel) => !rel.startsWith(`${SOURCE_FILES_DIR}/`))
    .sort().map((rel) => {
      let size = 0;
      try { size = f.statSync(path.join(dir, rel)).size; }
      catch (err) { size = -1; }
      return `${rel}:${size}`;
    }).join(';');
  if (fingerprint(dest) !== fingerprint(cacheDir)) {
    replaceDirWithCopy(cacheDir, dest, f,
      { excludeTopLevel: [SOURCE_FILES_DIR] });
  }
  const relFiles = listRelativeFiles(dest, f);
  setSourceFilesOverrides(api, desc, relFiles, true);
  return { id: desc.id, action: 'kept', files: relFiles.length };
}
function syncSourceFiles(api, described, records, settings, hooks) {
  const h = hooks || {};
  const results = (described || []).map((desc) => {
    try {
      return syncSourceFilesForMod(api, desc, settings,
        { ...h, records });
    } catch (err) {
      log('warn', 'fallout34: Source Files sync failed',
        { id: desc && desc.id, err });
      return { id: desc && desc.id, action: 'failed' };
    }
  });
  return results;
}

// ---------------------------------------------------------------------------
// v0.5.10 prerequisite nesting: required FO3/FNV source mods
// (ATMOS/DC Interiors/Street Lights/ILO/Mesh Improvement, baked
// into the base mod by the installer) keep their staging contents
// under 'Source Files' exactly like converted mods' kept originals,
// so nothing deploys loose — not into dedicated FO4 Data, not into
// source Data. Staging root holds only 'Source Files' + the
// prerequisite README, both excluded by ignoreDeploy
// (reconcile drops any previously deployed copies/manifest entries,
// so migration never surfaces Vortex's External Changes dialog).
// Migration is idempotent: fresh installs nest on did-install /
// will-deploy, existing installs nest on activation / will-deploy /
// pipeline, and a second run moves nothing. Records, mod type, and
// Nexus identity are untouched. The installer/converter still read
// these mods from source Data, so materializePrerequisiteSources
// places the nested files there only for the duration of a run.
// ---------------------------------------------------------------------------
function setPrerequisiteFileOverrides(api, desc, relFiles) {
  let dispatched = setSourceFilesOverrides(api, desc, relFiles, true);
  if (actions && typeof actions.setFileOverride === 'function'
    && api && api.store) {
    const existing = Array.isArray(desc.mod && desc.mod.fileOverrides)
      ? desc.mod.fileOverrides : [];
    const next = existing.filter((f) => String(f)
      .replace(/\\/g, '/').toLowerCase()
      !== PREREQUISITE_README.toLowerCase());
    if (next.length !== existing.length) {
      try {
        api.store.dispatch(actions.setFileOverride(
          GAME_ID, desc.id, next));
        dispatched += 1;
      } catch (err) { /* reconcile guard still applies */ }
    }
  }
  return dispatched;
}
function sameFileOnDisk(f, a, b) {
  try {
    const sa = f.statSync(a);
    const sb = f.statSync(b);
    return sa.ino !== 0 && sa.dev === sb.dev && sa.ino === sb.ino;
  } catch (err) { return false; }
}
// Move every entry of srcDir into destDir (merge). Top level only:
// 'Source Files' itself and the prerequisite README stay at staging
// root. Rename preserves inode+timestamps (a previously deployed
// hardlink in source Data then points at the nested file, which is
// what lets reconcile drop it silently); copy fallback restores
// timestamps. Collision: identical size+mtime = duplicate left by
// an interrupted migration, drop the root copy; otherwise the root
// copy wins (reinstall/update landed at root over the old nest).
function moveContentsIntoSourceFiles(srcDir, destDir, f, topLevel) {
  let moved = 0;
  let entries = [];
  try { entries = f.readdirSync(srcDir, { withFileTypes: true }); }
  catch (err) { return moved; }
  f.mkdirSync(destDir, { recursive: true });
  entries.forEach((entry) => {
    const name = typeof entry === 'string' ? entry : entry.name;
    if (topLevel && (name === SOURCE_FILES_DIR
      || name === PREREQUISITE_README
      || /^Fallout34-Prerequisite-.+\.txt$/i.test(name))) return;
    const src = path.join(srcDir, name);
    const dest = path.join(destDir, name);
    const isDir = entry && typeof entry.isDirectory === 'function'
      ? entry.isDirectory() : false;
    try {
      if (isDir) {
        moved += moveContentsIntoSourceFiles(src, dest, f, false);
        try { f.rmdirSync(src); } catch (err) { /* leftovers retry */ }
        return;
      }
      if (f.existsSync(dest)) {
        let duplicate = false;
        try {
          const sa = f.statSync(src);
          const sb = f.statSync(dest);
          duplicate = sa.size === sb.size
            && Math.abs(sa.mtimeMs - sb.mtimeMs) <= 2;
        } catch (err) { duplicate = false; }
        if (duplicate) {
          f.rmSync(src, { force: true });
          moved += 1;
          return;
        }
        f.rmSync(dest, { force: true });
      }
      try {
        f.renameSync(src, dest);
      } catch (renameErr) {
        f.copyFileSync(src, dest);
        try {
          const st = f.statSync(src);
          f.utimesSync(dest, st.atime, st.mtime);
        } catch (err) { /* mtime only feeds reconcile */ }
        f.rmSync(src, { force: true });
      }
      moved += 1;
    } catch (err) {
      log('warn', 'fallout34: prerequisite nesting move failed',
        { src, dest, err });
    }
  });
  return moved;
}
function nestPrerequisiteMod(api, desc, hooks) {
  const h = hooks || {};
  const f = h.fs || nodeFs;
  if (!desc || !desc.dir || desc.id === BASE_MOD_ID
    || !isRequiredSourceDescriptor(desc)) {
    return { id: desc && desc.id, action: 'skipped', moved: 0 };
  }
  if (!f.existsSync(desc.dir)) {
    return { id: desc.id, action: 'skipped', moved: 0 };
  }
  const destDir = path.join(desc.dir, SOURCE_FILES_DIR);
  const moved = moveContentsIntoSourceFiles(desc.dir, destDir, f, true);
  const relFiles = listRelativeFiles(destDir, f);
  setPrerequisiteFileOverrides(api, desc, relFiles);
  // Remove previously deployed/materialised links in source Data
  // that are the same file as the nested copy (hardlink evidence
  // only — an unmanaged different file is never touched). The
  // manifest entry, if any, is dropped by the reconcile that
  // nestPrerequisiteSourceFiles runs right after, before Vortex's
  // external-change check can see a deleted link.
  let cleanedDest = 0;
  const settings = h.settings || {};
  const required = REQUIRED_SOURCE_MODS.find(
    (m) => m.key === desc.requiredSource)
    || requiredSourceModForMod(desc.mod, desc.pluginNames);
  const rootPath = required
    ? (required.game === 'fallout3'
      ? settings.fo3Path : settings.fnvPath) : '';
  if (rootPath && !installerRunning) {
    const dataDir = path.join(rootPath, 'Data');
    relFiles.forEach((rel) => {
      const dest = path.join(dataDir, ...rel.split('/'));
      const src = path.join(destDir, ...rel.split('/'));
      if (sameFileOnDisk(f, src, dest)) {
        try { f.rmSync(dest, { force: true }); cleanedDest += 1; }
        catch (err) { /* reconcile drops it instead */ }
      }
    });
  }
  const action = moved > 0 ? 'nested'
    : relFiles.length ? 'already-nested' : 'empty';
  if (moved > 0 || cleanedDest > 0) {
    log('info', 'fallout34: prerequisite source files nested',
      { id: desc.id, moved, cleanedDest, files: relFiles.length });
  }
  return { id: desc.id, action, moved, cleanedDest, files: relFiles };
}
function nestPrerequisiteSourceFiles(api, described, settings, hooks) {
  const h = hooks || {};
  const results = (described || []).map((desc) => {
    try {
      return nestPrerequisiteMod(api, desc, { ...h, settings });
    } catch (err) {
      log('warn', 'fallout34: prerequisite nesting failed',
        { id: desc && desc.id, err });
      return { id: desc && desc.id, action: 'failed', moved: 0 };
    }
  });
  const moved = results.reduce((n, r) => n + (r.moved || 0), 0);
  const cleanedDest = results.reduce(
    (n, r) => n + (r.cleanedDest || 0), 0);
  if ((moved > 0 || cleanedDest > 0) && api) {
    // Manifest entries for the old loose deployment (source Data
    // included) are dropped now, and evidence/health caches are
    // invalidated so the prerequisite check rescans the nest.
    try { reconcileExternalChanges(api, settings, h.reconcileHooks); }
    catch (err) {
      log('warn', 'fallout34: external-change reconcile failed', err);
    }
    invalidateHealthSnapshots();
  }
  return { results, moved, cleanedDest };
}
// Temporarily place enabled prerequisite mods' nested files into
// source Data for an installer/converter run (the only consumer
// that needs them loose), then remove exactly what was created.
// Existing dest files — unmanaged manual installs, a still-deployed
// pre-migration link, an outer run's materialisation — are left
// alone and never removed by this handle.
function materializePrerequisiteSources(api, settings, hooks) {
  const h = hooks || {};
  const f = h.fs || nodeFs;
  const s = settings || {};
  const described = h.described || describeMods(api);
  const created = [];
  const skipped = [];
  (described || []).forEach((desc) => {
    if (!desc || !desc.dir || !desc.enabled
      || !isRequiredSourceDescriptor(desc)) return;
    const required = REQUIRED_SOURCE_MODS.find(
      (m) => m.key === desc.requiredSource)
      || requiredSourceModForMod(desc.mod, desc.pluginNames);
    if (!required) return;
    const rootPath = required.game === 'fallout3'
      ? s.fo3Path : s.fnvPath;
    if (!rootPath) return;
    const nestedDir = path.join(desc.dir, SOURCE_FILES_DIR);
    const sourceRoot = f.existsSync(nestedDir) ? nestedDir : desc.dir;
    const dataDir = path.join(rootPath, 'Data');
    listRelativeFiles(sourceRoot, f)
      .filter((rel) => rel !== PREREQUISITE_README
        && !rel.startsWith(`${SOURCE_FILES_DIR}/`))
      .forEach((rel) => {
        const src = path.join(sourceRoot, ...rel.split('/'));
        const dest = path.join(dataDir, ...rel.split('/'));
        if (f.existsSync(dest)) {
          skipped.push({
            modId: desc.id, rel, dest,
            reason: sameFileOnDisk(f, src, dest)
              ? 'already-linked' : 'existing-file',
          });
          return;
        }
        try {
          f.mkdirSync(path.dirname(dest), { recursive: true });
          let linked = true;
          try { f.linkSync(src, dest); } catch (linkErr) {
            linked = false;
            f.copyFileSync(src, dest);
            try {
              const st = f.statSync(src);
              f.utimesSync(dest, st.atime, st.mtime);
            } catch (err) { /* timestamps only */ }
          }
          created.push({ modId: desc.id, rel, src, dest, dataDir, linked });
        } catch (err) {
          log('warn', 'fallout34: prerequisite materialise failed',
            { modId: desc.id, rel, err });
          skipped.push({ modId: desc.id, rel, dest, reason: 'failed' });
        }
      });
  });
  if (created.length) {
    log('info', 'fallout34: prerequisite sources placed in source '
      + 'Data for installer/converter run',
      { files: created.length, skipped: skipped.length });
  }
  const handle = { created, skipped };
  handle.remove = () => removeMaterializedPrerequisiteSources(handle, f);
  return handle;
}
function removeMaterializedPrerequisiteSources(handle, fsx) {
  const f = fsx || nodeFs;
  let removed = 0;
  ((handle && handle.created) || []).forEach((entry) => {
    try {
      if (!f.existsSync(entry.dest)) return;
      // Only remove the file this handle created: same inode for
      // hardlinks, same size+mtime for copies. A dest replaced
      // during the run is somebody else's file now — leave it.
      let ours = sameFileOnDisk(f, entry.src, entry.dest);
      if (!ours && !entry.linked) {
        try {
          const sa = f.statSync(entry.src);
          const sb = f.statSync(entry.dest);
          ours = sa.size === sb.size
            && Math.abs(sa.mtimeMs - sb.mtimeMs) <= 2;
        } catch (err) { ours = false; }
      }
      if (!ours) return;
      f.rmSync(entry.dest, { force: true });
      removed += 1;
      // Prune directories emptied by the removal, up to Data.
      let dir = path.dirname(entry.dest);
      while (dir && entry.dataDir && dir !== entry.dataDir
        && dir.startsWith(entry.dataDir)) {
        try { f.rmdirSync(dir); } catch (err) { break; }
        dir = path.dirname(dir);
      }
    } catch (err) { /* next nesting pass cleans same-inode links */ }
  });
  if (handle) handle.created = [];
  return removed;
}

async function convertOneMod(api, settings, desc, onProgress) {
  const holding = holdingRoot(api);
  const cacheDir = path.join(holding, 'source-cache', desc.id);
  const records = { ...(getPersistent(api).conversionRecords || {}) };
  const existing = records[desc.id];
  const existingState = conversionStateForDescriptor(desc, existing);
  // v0.3.56: carrier-only staging is not a complete conversion to
  // preserve on failure, whatever the record claims.
  const stagingCarrierOnly = desc.dir && nodeFs.existsSync(desc.dir)
    ? inspectConvertedOutputDir(desc.dir).carrierOnly : false;
  const hadComplete = existingState.complete && !stagingCarrierOnly;
  // Staging is source only when it actually holds originals (first
  // conversion, reinstall/update, or partial cleanup restored it).
  // A complete converted staging must never overwrite the preserved
  // original cache on reconversion (v0.3.49).
  // v0.5.7: a loose-only bypass mod updated/reinstalled in staging
  // has no original plugin to signal source; staging hash differing
  // from the recorded output hash is that signal, so the cache is
  // refreshed from staging instead of reinstalling stale assets.
  const looseStagingChanged = !!(existing && existing.looseBypass
    && desc.sourceHash && existing.outputHash
    && desc.sourceHash !== existing.outputHash);
  const stagingIsSource = existingState.stagingOriginalNames.length > 0
    || looseStagingChanged
    || (!hadComplete && !existingState.outputOnly);
  const outDir = path.join(holding, 'convert-out', desc.id);
  const workDir = settings.workFolder
    ? path.join(settings.workFolder, 'modconv')
    : path.join(holding, 'modconv-work');
  const failCleanup = () => {
    // Atomic failure: delete every converted artifact this attempt
    // produced (temp output + converter work run), keep original
    // mod/source cache and modconv.log. A previous COMPLETE
    // conversion stays installed; anything else returns to
    // awaiting with no record and pending type.
    purgeConversionWork(api, settings, desc, { holdingRoot: holding });
    if (!hadComplete) {
      const nextRecords = {
        ...(getPersistent(api).conversionRecords || {}),
      };
      if (nextRecords[desc.id]) {
        delete nextRecords[desc.id];
        setPersistent(api, 'conversionRecords', nextRecords);
      }
      try {
        cleanupPartialConversions(api, [desc], nextRecords, settings,
          undefined, { holdingRoot: holding });
      } catch (err) { /* exclusion still applies */ }
      if (actions && typeof actions.setModType === 'function') {
        api.store.dispatch(actions.setModType(
          GAME_ID, desc.id, 'f34-pending'));
      }
    }
    invalidateHealthSnapshots();
    clearPerfScanCaches();
  };
  // v0.5.10: a user mod may master a prerequisite plugin (e.g.
  // DCInteriors); the converter resolves masters from source Data,
  // where nested prerequisites no longer deploy loose. Place them
  // there for this conversion only (removed in the finally).
  let materialized = null;
  try {
    materialized = materializePrerequisiteSources(api, settings);
  } catch (err) {
    log('warn', 'fallout34: prerequisite materialise failed', err);
  }
  try {
    if (stagingIsSource) {
      await fs.ensureDirWritableAsync(cacheDir);
      // Replace cache atomically with current original staging.
      replaceDirWithCopy(desc.dir, cacheDir, undefined,
        { excludeTopLevel: [SOURCE_FILES_DIR] });
    } else if (!nodeFs.existsSync(cacheDir)) {
      throw new Error(`Cannot reconvert ${desc.id}: preserved `
        + 'original source cache is missing. Reinstall the mod, '
        + 'then convert again.');
    }
    // Converter input is originals only (v0.3.51): a partial
    // _F34/_FNV34 plugin left in staging/cache was fed back in as a
    // second mod plugin ('loadorder: ..._F34.esp skipped, masters
    // not loaded'). Strip converted artifacts from the cache copy.
    const strippedPartials = stripConvertedPluginsFromDir(cacheDir);
    if (strippedPartials.length) {
      log('warn', 'fallout34: stripped partial converted plugin(s) '
        + 'from converter input', { id: desc.id, strippedPartials });
    }
    const sourcePlugins = pluginHeadersInModDir(cacheDir, { fresh: true })
      .map((plugin) => plugin.name)
      .filter((name) => !isConvertedPluginName(name));
    const sourcePayloadFiles = loosePayloadFilesInDir(cacheDir);
    const looseOnly = !sourcePlugins.length
      && sourcePayloadFiles.length > 0;
    // v0.3.56 preflight, v0.5.6 loose-only exception: converter
    // input must contain original plugin(s) OR asset payload. An
    // empty source-cache otherwise produces an empty carrier
    // plugin and a false Conversion complete; a texture/loose-
    // only mod legitimately has no plugin to find.
    if (!sourcePlugins.length && !looseOnly) {
      throw new Error(`Cannot convert ${desc.id}: no original `
        + 'plugin or loose asset files were found in the mod '
        + 'folder/source cache, so there is nothing to convert. '
        + 'Reinstall the mod from its archive in Vortex Downloads '
        + '(or redownload it), enable it, then deploy/convert '
        + 'again. The empty carrier output was not installed; '
        + 'the mod is awaiting conversion.');
    }
    if (looseOnly) {
      log('info', 'fallout34: loose-only mod (no plugin), '
        + 'installing asset payload directly', { id: desc.id,
          payloadFiles: sourcePayloadFiles.length });
    }
    try { nodeFs.rmSync(outDir, { recursive: true, force: true }); }
    catch (err) { /* fresh */ }
    await fs.ensureDirWritableAsync(outDir);
    if (looseOnly) {
      // v0.5.7 bypass: converter writes carrier +0 files for
      // no-plugin mods (live report archives/files empty), so it
      // is never spawned. Original loose assets install directly
      // to staging, no carrier plugin, record complete.
      const installedAssets = installLooseOnlyAssets(cacheDir, outDir);
      if (!installedAssets.length) {
        throw new Error(`Cannot install ${desc.id}: no loose asset `
          + 'files were found to deploy. Reinstall the mod from '
          + 'its archive in Vortex Downloads (or redownload it), '
          + 'enable it, then deploy again.');
      }
      replaceDirWithCopy(outDir, desc.dir);
      try {
        syncSourceFilesForMod(api, desc, settings,
          { holdingRoot: holding, cacheDir, justConverted: true });
      } catch (err) {
        log('warn', 'fallout34: Source Files keep failed',
          { id: desc.id, err });
      }
      records[desc.id] = {
        origin: desc.origin,
        sourceHash: stagingIsSource ? desc.sourceHash
          : (existing && existing.sourceHash),
        outputHash: hashDirSync(desc.dir, { fresh: true }),
        installerVersion: installerVersion(settings),
        convertedAt: new Date().toISOString(),
        outputPlugins: [],
        originalPlugins: [],
        looseOnly: true,
        looseBypass: true,
        sourcePayloadFiles,
        outputPayloadFiles: installedAssets,
        cacheDir,
        complete: true,
        exitCode: 0,
      };
      setPersistent(api, 'conversionRecords', records);
      purgeConversionWork(api, settings, desc,
        { holdingRoot: holding, keepConvertOut: true });
      try { reconcileExternalChanges(api, settings); }
      catch (err) {
        log('warn', 'fallout34: external-change reconcile failed', err);
      }
      invalidateHealthSnapshots();
      clearPerfScanCaches();
      if (actions && typeof actions.setModType === 'function') {
        api.store.dispatch(actions.setModType(GAME_ID, desc.id, ''));
      }
      if (actions && typeof actions.setModAttribute === 'function') {
        api.store.dispatch(actions.setModAttribute(
          GAME_ID, desc.id, 'f34Origin', desc.origin));
      }
      log('info', 'fallout34: loose-only mod installed without '
        + 'conversion (converter bypassed, no carrier plugin)',
        { id: desc.id, assets: installedAssets.length });
      return;
    }
    const exe = path.join(settings.installerPath,
      'payload', 'app', 'f34conv.exe');
    const env = buildConvertModEnv(settings, desc.origin);
    const master = sourceMasterFor(desc.origin);
    if (!env.F34_SOURCE_DATA || (master
      && !nodeFs.existsSync(path.join(env.F34_SOURCE_DATA, master)))) {
      throw new Error(`Cannot convert ${desc.id}: ${master || 'source master'} `
        + `not found in ${env.F34_SOURCE_DATA || '(source folder not set)'}. `
        + 'Check the Fallout 3 / New Vegas folder on the Fallout 34 tab.');
    }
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
    const stampPaths = settings.dedicatedFo4Path ? [
      path.join(settings.dedicatedFo4Path, 'Data', 'F34', 'version.ini'),
      path.join(settings.dedicatedFo4Path, 'Data', '_f34_stamp.txt'),
      path.join(settings.dedicatedFo4Path, 'Fallout34_install.log'),
    ] : [];
    const stampSnapshot = stampPaths.map((f) => {
      try { return { f, data: nodeFs.readFileSync(f) }; }
      catch (err) { return { f, data: null }; }
    });
    // v0.3.50 helper preflight: never start a conversion that will
    // die mid-way on a missing texconv/ffmpeg. Log resolved paths.
    const helperPaths = [env.F34_TEXCONV, env.F34_FFMPEG].filter(Boolean);
    const missingHelpers = helperPaths.filter(
      (f) => !nodeFs.existsSync(f));
    if (!helperPaths.length || missingHelpers.length) {
      throw new Error(`Cannot convert ${desc.id}: converter helper(s) `
        + `not found (${missingHelpers.join(', ')
          || 'installer folder not set'}). Check the Fallout 34 `
        + 'installer folder on the Fallout 34 tab — texconv.exe and '
        + 'ffmpeg.exe ship in its payload\\bin folder.');
    }
    log('info', 'fallout34: converting mod',
      { id: desc.id, args, texconv: env.F34_TEXCONV,
        ffmpeg: env.F34_FFMPEG, toolsDir: env.F34_TOOLS_DIR });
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
      cwd: settings.dedicatedFo4Path || settings.installerPath,
      env, trackCancel: true,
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
          }
        } catch (err) { /* deploy dialog remains the fallback */ }
      });
    });
    if (code !== 0) {
      const failure = describeConvertFailure(tail);
      throw new Error(`Converting ${desc.id} failed (exit ${code}). `
        + `${failure.summary}\n${tail.slice(-2000)}`);
    }
    const texFailures = (String(tail).match(/texture failed:/g) || []).length;
    if (texFailures > 0) {
      log('warn', 'fallout34: mod converted with texture failures', {
        id: desc.id, textureFailures: texFailures,
      });
    }
    // Complete-success validation before anything installs
    // (v0.3.51): converted output is any new _F34/_FNV34 plugin
    // not in the source — the converter names it after the mod
    // folder, not the plugin, so predicted counterparts must not
    // gate success. Log 'wrote ...' names are preferred. Zero
    // converted plugins is the only incomplete shape; an original
    // plugin copied into output is removed, not a failure.
    const outputPlugins = listOutputPluginNames(outDir);
    const inspectedOutput = inspectConvertedOutputDir(outDir);
    const validation = validateConvertedOutput({
      outputPlugins,
      sourcePlugins,
      sourcePayloadFiles,
      outputPluginStats: inspectedOutput.plugins,
      outputArchives: inspectedOutput.archives,
      outputOtherFiles: inspectedOutput.otherFiles,
      outputPayloadFiles: inspectedOutput.payloadFiles,
      tail,
    });
    if (validation.incomplete) {
      throw new Error(validation.carrierOnly
        || validation.sourceMissing
        ? `Converting ${desc.id} produced only an empty carrier `
          + 'plugin with no converted assets — the converter input '
          + 'held no plugin or asset payload. Reinstall the mod '
          + 'from its archive in Vortex Downloads (or redownload '
          + 'it), enable it, then convert again. Carrier output '
          + 'was deleted; the mod is awaiting conversion.'
        : validation.reason === 'no-loose-output'
          ? `Converting ${desc.id} produced no converted assets `
            + 'for this loose-only mod. Partial output was '
            + 'deleted; original mod kept.'
          : `Converting ${desc.id} produced incomplete `
            + 'output (no converted _F34/_FNV34 plugin was written). '
            + 'Partial output was deleted; original mod kept.');
    }
    if (validation.originalInOutput.length) {
      removeArtifactsFromDir(outDir, new Set(
        validation.originalInOutput.map((n) => n.toLowerCase())));
      log('warn', 'fallout34: removed original plugin(s) from '
        + 'converted output before install',
        { id: desc.id, removed: validation.originalInOutput });
    }
    log('info', 'fallout34: mod conversion complete', {
      id: desc.id, convertedPlugins: validation.convertedPlugins,
      looseOnly, outputPayloadFiles: validation.outputPayloadFiles.length,
    });
    // Atomic install: staging swaps to converted output only now,
    // after exit 0 + validation. Record carries complete/exitCode;
    // only then does the mod type become deployable default.
    replaceDirWithCopy(outDir, desc.dir);
    // v0.3.55: kept originals beside converted output (excluded
    // from deployment/hash/evidence; see syncSourceFilesForMod).
    try {
      syncSourceFilesForMod(api, desc, settings,
        { holdingRoot: holding, cacheDir, justConverted: true });
    } catch (err) {
      log('warn', 'fallout34: Source Files keep failed',
        { id: desc.id, err });
    }
    records[desc.id] = {
      origin: desc.origin,
      sourceHash: stagingIsSource ? desc.sourceHash
        : (existing && existing.sourceHash),
      outputHash: hashDirSync(desc.dir, { fresh: true }),
      installerVersion: installerVersion(settings),
      convertedAt: new Date().toISOString(),
      outputPlugins: validation.convertedPlugins,
      originalPlugins: sourcePlugins,
      looseOnly,
      sourcePayloadFiles,
      cacheDir,
      complete: true,
      exitCode: 0,
    };
    setPersistent(api, 'conversionRecords', records);
    purgeConversionWork(api, settings, desc,
      { holdingRoot: holding, keepConvertOut: true });
    // Reconcile immediately after the staging swap, before any
    // deploy/external-change check can see stale manifest entries.
    try { reconcileExternalChanges(api, settings); }
    catch (err) {
      log('warn', 'fallout34: external-change reconcile failed', err);
    }
    invalidateHealthSnapshots();
    clearPerfScanCaches();
    if (actions && typeof actions.setModType === 'function') {
      api.store.dispatch(actions.setModType(GAME_ID, desc.id, ''));
    }
    if (actions && typeof actions.setModAttribute === 'function') {
      api.store.dispatch(actions.setModAttribute(
        GAME_ID, desc.id, 'f34Origin', desc.origin));
    }
  } catch (err) {
    failCleanup();
    throw err;
  } finally {
    if (materialized) {
      try { materialized.remove(); }
      catch (err) {
        log('warn', 'fallout34: prerequisite materialise cleanup '
          + 'failed', err);
      }
    }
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
        ? 'Conversion retries after this deployment.'
        : `Waiting on: ${shortNameList(
          missingDeps.length ? missingDeps : missingFolders)}`,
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
    message: 'See the Conversion tab.',
    actions: [{
      title: 'Show progress',
      action: (dismiss) => {
        dismiss();
        showMainPage(api, F34_PROGRESS_PAGE_ID);
      },
    }],
  });
}

// Base conversion deferred (v0.6.13): deployment proceeds, focus
// is not stolen, one deduped notice. The waiting state names what
// setup still lacks (collection members missing/disabled) or, when
// collection + prerequisites are ready, that Convert now is the
// explicit start.
let lastSetupGateSignature = '';
function presentBaseConversionDeferred(api, queue, setup) {
  const st = setup || { missing: [], disabled: [] };
  const incomplete = (st.missing || []).length
    + (st.disabled || []).length;
  const summary = incomplete
    ? 'Base conversion not started — setup is not finished.'
    : 'Base conversion ready — Convert now when your mod list '
      + 'is finished.';
  const lines = [
    'Deploying does not start the first base conversion, so it '
      + 'cannot begin while you are still installing the '
      + 'collection or building your mod list.',
  ];
  if ((st.missing || []).length) {
    lines.push(`Collection mods not installed yet: ${
      shortNameList(st.missing)}.`);
  }
  if ((st.disabled || []).length) {
    lines.push(`Collection mods installed but not enabled: ${
      shortNameList(st.disabled)}.`);
  }
  if (!incomplete && !st.unknownRuntime) {
    lines.push('The collection is installed and enabled and '
      + 'prerequisites are ready.');
  }
  lines.push('When setup and your mod list are complete, press '
    + 'Convert now on the Conversion tab (or Play). The first '
    + 'conversion takes hours.');
  setProgress(api, {
    ...idleProgress(), status: 'waiting', reason: 'setup-gate',
    phase: summary, summary, error: lines.join('\n\n'),
    queue: queue || [], finishedAt: Date.now(),
  });
  const signature = `setup-gate:${(st.missing || []).join('|')}`
    + `:${(st.disabled || []).join('|')}:${st.unknownRuntime ? 1 : 0}`;
  if (signature === lastSetupGateSignature) return;
  lastSetupGateSignature = signature;
  try {
    api.sendNotification({
      id: 'fallout34-setup-gate', type: 'info',
      title: incomplete ? 'Fallout 34 setup not finished'
        : 'Fallout 34 ready to convert',
      message: incomplete
        ? 'Base conversion waits until you press Convert now.'
        : 'Press Convert now when your mod list is finished.',
      actions: [{
        title: 'Show progress',
        action: (dismiss) => {
          dismiss(); showMainPage(api, F34_PROGRESS_PAGE_ID);
        },
      }],
    });
  } catch (err) { /* Conversion tab carries the state */ }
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
  if (o.notificationOnly) {
    // fall through to notification only
  } else if (o.uiBegun) {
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
  if (!entries.length) {
    missingMastersNotice.signature = '';
    missingMastersNotice.acted = false;
    lastMissingMasterSignature = '';
    return;
  }
  const signature = `${noticeProfileId(api)}:`
    + entries.map((e) => e.key).sort().join('|');
  // Dedupe only while visible/unacted; act/cancel/refresh re-arms.
  if (!o.force && signature === missingMastersNotice.signature
    && !missingMastersNotice.acted) return;
  missingMastersNotice.signature = signature;
  missingMastersNotice.acted = false;
  lastMissingMasterSignature = signature;
  api.sendNotification({
    id: 'fallout34-missing-masters', type: 'warning',
    title: 'Missing masters',
    message: shortNameList(entries.map((e) => e.original)),
    actions: [{
      title: 'Install missing masters',
      action: (dismiss) => {
        dismiss();
        missingMastersNotice.acted = true;
        installMissingMasters(api, entries).catch((err) => log(
          'warn', 'fallout34: install missing masters failed', err));
      },
    }, {
      title: 'Show progress',
      action: (dismiss) => {
        dismiss();
        missingMastersNotice.acted = true;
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
    let records = { ...(getPersistent(api).conversionRecords || {}) };
    // Fresh scan: will-deploy conversion gate must never decide on
    // a cached descriptor/hash (v0.3.23 cache correctness boundary).
    let described = enrichDescribedMods(api,
      (h.describeMods || describeMods)(api, profileId, { fresh: true }),
      records, { fresh: true });
    let dataHeaders = h.dataPluginHeaders !== undefined
      ? h.dataPluginHeaders
      : dataPluginHeadersSync(api, settings, { fresh: true });
    // Atomic conversion (v0.3.49): purge partial converted output
    // before anything deploys or converts. Original + log kept;
    // mod returns to awaiting and reconverts cleanly below.
    // v0.3.54: reconcile before anything else — Vortex's external
    // check can precede will-deploy, so stale manifest entries
    // (links deleted etc.) must already be auto-confirmed, and an
    // emptied staging restored, before deployment is considered.
    try { reconcileExternalChanges(api, settings); }
    catch (err) {
      log('warn', 'fallout34: external-change reconcile failed', err);
    }
    // v0.5.10 prerequisite nesting (migration + fresh installs):
    // nest before anything deploys/converts; reconcile inside the
    // nest drops the old loose source-Data deployment silently.
    try {
      const nesting = nestPrerequisiteSourceFiles(
        api, described, settings);
      if (nesting.moved > 0 || nesting.cleanedDest > 0) {
        described = enrichDescribedMods(api,
          (h.describeMods || describeMods)(api, profileId,
            { fresh: true }),
          records, { fresh: true });
      }
    } catch (err) {
      log('warn', 'fallout34: prerequisite nesting failed', err);
    }
    const carrierInvalidation = h.invalidateCarriers
      ? h.invalidateCarriers(api, described, records, settings)
      : invalidateCarrierConversions(api, described, records, settings);
    if (carrierInvalidation && carrierInvalidation.invalidated.length) {
      records = { ...(getPersistent(api).conversionRecords || {}) };
      described = enrichDescribedMods(api,
        (h.describeMods || describeMods)(api, profileId, { fresh: true }),
        records, { fresh: true });
    }
    const emptyRecovery = h.recoverEmpty
      ? h.recoverEmpty(api, described, records, settings)
      : recoverEmptyStaging(api, described, records, settings);
    if (emptyRecovery && emptyRecovery.restored.length) {
      records = { ...(getPersistent(api).conversionRecords || {}) };
      described = enrichDescribedMods(api,
        (h.describeMods || describeMods)(api, profileId, { fresh: true }),
        records, { fresh: true });
    }
    const recovery = h.recoverRecords
      ? h.recoverRecords(api, described, records, settings,
        dataHeaders ? dataHeaders.map((pl) => pl.name) : undefined)
      : recoverConvertedRecords(api, described, records, settings,
        dataHeaders ? dataHeaders.map((pl) => pl.name) : undefined);
    if (recovery && (recovery.recovered.length
      || recovery.removedDataFiles.length)) {
      records = { ...(getPersistent(api).conversionRecords || {}) };
      described = enrichDescribedMods(api,
        (h.describeMods || describeMods)(api, profileId, { fresh: true }),
        records, { fresh: true });
      dataHeaders = h.dataPluginHeaders !== undefined
        ? h.dataPluginHeaders
        : dataPluginHeadersSync(api, settings, { fresh: true });
    }
    const partialCleanup = h.cleanupPartials
      ? h.cleanupPartials(api, described, records, settings,
        dataHeaders ? dataHeaders.map((pl) => pl.name) : undefined)
      : cleanupPartialConversions(api, described, records, settings,
        dataHeaders ? dataHeaders.map((pl) => pl.name) : undefined);
    if (partialCleanup && partialCleanup.failures
      && partialCleanup.failures.length) {
      const detail = partialCleanup.failures.map((failure) =>
        `${failure.id}: ${failure.error}`).join('\n');
      finishConversionUi(api, {
        status: 'error',
        summary: 'Partial conversion cleanup failed — deployment '
          + 'was halted. See the Conversion tab.',
        error: `${detail}\n\nPartial converted output is excluded `
          + 'from the load order. Reinstall the mod, then deploy '
          + 'again to reconvert cleanly.',
      });
      lastPipelineOutcome = {
        converted: 0, halted: true,
        error: new Error(`Partial conversion cleanup failed: ${detail}`),
        partialCleanup,
      };
      return lastPipelineOutcome;
    }
    if (partialCleanup && partialCleanup.cleaned
      && partialCleanup.cleaned.length) {
      records = { ...(getPersistent(api).conversionRecords || {}) };
      described = enrichDescribedMods(api,
        (h.describeMods || describeMods)(api, profileId, { fresh: true }),
        records, { fresh: true });
      dataHeaders = h.dataPluginHeaders !== undefined
        ? h.dataPluginHeaders
        : dataPluginHeadersSync(api, settings, { fresh: true });
    }
    // v0.3.55: label prerequisite folders; backfill/remove kept
    // originals per setting. Awaiting mods untouched, so a running
    // or queued conversion is never disturbed by either.
    try { ensurePrerequisiteReadmes(described); }
    catch (err) { log('warn', 'fallout34: prerequisite label failed', err); }
    try { syncSourceFiles(api, described, records, settings); }
    catch (err) { log('warn', 'fallout34: Source Files sync failed', err); }
    const pending = pendingConversions(
      described, records, installerVersion(settings));
    const basePending = h.basePending !== undefined
      ? h.basePending : baseConversionPending(api, settings);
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
        basePending,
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
        converted: 0, waiting: true, skipped: true, gate, basePending,
        skippedMods: skippedIds, missingMasters: resolution.entries,
      };
      return lastPipelineOutcome;
    }
    // v0.6.13 setup gate: prerequisites ready is not permission
    // to start the hours-long base conversion. Only Convert now
    // (manual) or Play (explicit deploy) starts it; a deployment
    // -- collection phase switch, auto-deploy, manual Deploy --
    // defers with a waiting state and deployment proceeds.
    const explicitConversion = h.explicitConversion !== undefined
      ? !!h.explicitConversion
      : explicitConversionDeployDepth > 0;
    const startDecision = baseConversionStartDecision({
      basePending, reason, explicit: explicitConversion,
    });
    if (!startDecision.start) {
      const setup = h.collectionSetupState !== undefined
        ? h.collectionSetupState
        : collectionSetupStateForPipeline(api, settings, described);
      log('info', 'fallout34: base conversion deferred until '
        + 'Convert now / Play', { reason, setup });
      presentBaseConversionDeferred(api, queue, setup);
      lastPipelineOutcome = {
        converted: 0, waiting: true, skipped: true,
        setupGate: true, basePending: true, collectionSetup: setup,
        skippedMods: skippedIds, missingMasters: resolution.entries,
      };
      return lastPipelineOutcome;
    }
    lastWaitingSignature = '';
    lastSetupGateSignature = '';
    if (basePending) {
      // Gate passed and conversion is about to run: NOW the base mod
      // appears (enabled, rules attached), ready to receive output.
      await (h.ensureBaseMod || ensureBaseMod)(api);
    }
    // Conversion begins: focus to the progress tab (the design ruling),
    // one progress notification updated in place from here on.
    resetConversionLogBuffer();
    conversionCancelRequested = false;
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
          if (conversionCancelRequested) {
            const cancelErr = new Error('Conversion cancelled. '
              + 'Partial output was removed; convert again when ready.');
            cancelErr.cancelled = true;
            throw cancelErr;
          }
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
        if (conversionCancelRequested) {
          const cancelErr = new Error('Conversion cancelled.');
          cancelErr.cancelled = true;
          throw cancelErr;
        }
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
          if (conversionCancelRequested) {
            setQueueStatus(desc.id, 'failed');
            const cancelErr = new Error('Conversion cancelled. '
              + 'Partial output was removed, original mods and log '
              + 'kept; the mods will convert again next time.');
            cancelErr.cancelled = true;
            throw cancelErr;
          }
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
        summary: err.cancelled
          ? 'Conversion cancelled — partial output removed. '
            + 'Deployment was halted.'
          : 'Conversion failed — deployment was halted. See the '
            + 'Conversion tab.',
        error: err.cancelled
          ? `${err.message}\n\nDeployment was halted. Deploy or `
            + 'Convert now to convert the mods again.'
          : `${err.message}\n\nDeployment was halted so a `
            + 'half-converted state is not deployed. Fix the cause, then '
            + 'deploy again or use Convert now.',
        logPath: err.logPath || '',
      });
      lastPipelineOutcome = { converted: 0, halted: true,
        cancelled: !!err.cancelled, error: err };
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
  // v0.3.42: do NOT construct util.ProcessCanceled/UserCanceled.
  // Live through .41 both direct `new` and Reflect.construct still
  // surfaced as Vortex Error dialogs ('Class constructor
  // ProcessCanceled cannot be invoked without new', executable
  // f4se_loader) — the class identity crossing the vortex-api shim
  // is not recognised by Vortex's own cancellation handling.
  // Vortex source (shared errors/base): identity lives in
  // data.kind, not the class prototype, because prototype identity
  // does not survive every boundary; internal code checks
  // .data.kind. So throw a plain Error carrying the exact
  // VortexError wire shape: name + data.kind + isTransient.
  const err = new Error(message);
  err.name = 'ProcessCanceled';
  err.data = { kind: 'process-canceled' };
  err.isTransient = false;
  err.f34DeploymentCanceled = true;
  return err;
}
function isDeploymentCanceled(err) {
  return !!err && (err.f34DeploymentCanceled === true
    || (err.data && err.data.kind === 'process-canceled')
    || err.name === 'ProcessCanceled');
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
// v0.3.57 Convert mods automatically (default off). Vortex gives
// will-deploy no source, so explicit intent is tracked: Play and
// Convert now mark their deploys explicit; install/reinstall/enable
// arms a one-shot suppression for the auto-deploy that follows
// them. A later manual Deploy (suppression consumed/expired)
// converts. On = every deploy converts (previous behaviour).
let explicitConversionDeployDepth = 0;
let suppressAutoConversionArmed = false;
let suppressAutoConversionUntil = 0;
const SUPPRESS_AUTO_CONVERSION_MS = 15000;
function markModListChangedForAutoConvert(now) {
  suppressAutoConversionArmed = true;
  suppressAutoConversionUntil = (now || Date.now())
    + SUPPRESS_AUTO_CONVERSION_MS;
}
function clearAutoConvertSuppression() {
  suppressAutoConversionArmed = false;
  suppressAutoConversionUntil = 0;
}
function conversionDeployDecision(input) {
  const o = input || {};
  if (o.explicit) return { convert: true, reason: 'explicit' };
  if (o.autoConvert) return { convert: true, reason: 'auto' };
  if (o.suppressArmed && (o.now || Date.now()) <= (o.suppressUntil || 0)) {
    return { convert: false, reason: 'install-or-enable' };
  }
  return { convert: true, reason: 'deploy' };
}
// Pure: mod ids newly enabled in Fallout 34 profiles prev -> cur.
function profileEnableChanges(prev, cur) {
  const changed = [];
  const before = prev || {};
  const after = cur || {};
  Object.keys(after).forEach((profileId) => {
    const profile = after[profileId] || {};
    if (profile.gameId !== GAME_ID) return;
    const prevState = ((before[profileId] || {}).modState) || {};
    const curState = profile.modState || {};
    Object.keys(curState).forEach((modId) => {
      if (curState[modId] && curState[modId].enabled
        && !(prevState[modId] && prevState[modId].enabled)) {
        changed.push(modId);
      }
    });
  });
  return changed;
}
function maybeRetryConversionAfterDeploy(api, profileId, hooks) {
  const h = hooks || {};
  try {
    const outcome = h.outcome !== undefined
      ? h.outcome : lastPipelineOutcome;
    if (!outcome || !outcome.waiting || !outcome.gate) return false;
    // v0.6.13: a deploy-needed retry must never become the
    // explicit start of base conversion. Play/Convert now carry
    // their own explicit deploy/manual pipeline; a plain
    // deployment leaves base conversion deferred.
    if (outcome.setupGate) return false;
    if (outcome.basePending && explicitConversionDeployDepth === 0) {
      return false;
    }
    if (resetInProgress) return false;
    if (typeof playFlowRunning !== 'undefined' && playFlowRunning) return false;
    const settings = getSettings(api);
    if (!settings.autoConvert && explicitConversionDeployDepth === 0
      && !(typeof playFlowRunning !== 'undefined' && playFlowRunning)) {
      return false;
    }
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
    explicitConversionDeployDepth += 1;
    emit('deploy-mods', () => {
      explicitConversionDeployDepth = Math.max(
        0, explicitConversionDeployDepth - 1);
    });
    return true;
  } catch (err) {
    log('warn', 'fallout34: conversion retry after deploy failed', err);
    return false;
  }
}

// v0.6.18: deployment must never hang Vortex's collection
// finalizing step. The collection-complete popup's buttons are
// disabled while finalizing ("Finalizing installation -
// deploying mods and applying collection rules..."), so a
// will-deploy/did-deploy handler that never settles makes
// Install optional mods unclickable and the popup appears to
// loop (live AE setup: Applying... spinner, clicks did
// nothing). Cap the handlers: on timeout, log and let
// deployment proceed; the underlying work keeps running in
// the background and its own surfaces report the outcome.
function withDeployTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true, label }), ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([
    Promise.resolve(promise).then(
      (value) => ({ timedOut: false, value }),
      (error) => ({ timedOut: false, error })),
    timeout,
  ]).finally(() => { if (timer) clearTimeout(timer); });
}
const WILL_DEPLOY_SETUP_TIMEOUT_MS = 90000;
const DID_DEPLOY_TIMEOUT_MS = 90000;

// v0.6.19: setup-phase deployment must settle immediately.
// Vortex's phase engine deploys between collection phases and
// blocks installs while deploying (InstallManager isDeploying /
// deployedPhases walk): the optional phase is only admitted
// after the required phase's deployment settles, and the
// collection-complete popup's Install optional mods click
// re-runs install-dependencies into that same gate. Live AE
// setup on v0.6.18: required Enabled, Campsite Not installed,
// "Downloading 558.7 MB / 558.7 MB, Waiting to install" -- the
// click registered but the optional phase never started,
// because our will-deploy ran the full conversion pipeline
// scan (capped at 90s) and did-deploy ran LOOT/profile-file
// work (another 90s) on every setup deployment. Neither is
// needed before the base exists: conversion is deferred until
// Convert now / Play by design (v0.6.13), and the load order
// is recomputed then. So a non-explicit deployment while the
// base conversion is pending takes a light synchronous pass
// only -- reconcile, prerequisite nesting, pending typing,
// deferred waiting state -- and returns. Deployment settles
// in seconds, the phase walk advances, and the native popup
// flow (required -> popup -> optional choice installs) runs
// exactly like any other Vortex collection.
function setupPhaseDeployDecision(input) {
  const i = input || {};
  return {
    fastPath: !!i.basePending && !i.explicit,
    reason: i.basePending
      ? (i.explicit ? 'explicit-conversion' : 'setup-only')
      : 'base-converted',
  };
}
function setupPhaseDeployPass(api, profileId, settings) {
  try { reconcileExternalChanges(api, settings); }
  catch (err) {
    log('warn', 'fallout34: external-change reconcile failed', err);
  }
  let described = [];
  try {
    described = describeMods(api, profileId, { fresh: true });
    assignSourceModTypes(api, described);
    nestPrerequisiteSourceFiles(api, described, settings);
    ensurePrerequisiteReadmes(described);
    // Unconverted FO3/NV mods must never deploy originals into
    // the dedicated FO4 Data during a setup deployment.
    const records = getPersistent(api).conversionRecords || {};
    const pending = pendingConversions(
      described, records, installerVersion(settings));
    described.forEach((desc) => {
      if (isRequiredSourceDescriptor(desc)) return;
      if (pending.some((entry) => entry.id === desc.id)
        && actions && typeof actions.setModType === 'function'
        && desc.mod && desc.mod.type !== 'f34-pending') {
        api.store.dispatch(
          actions.setModType(GAME_ID, desc.id, 'f34-pending'));
      }
    });
  } catch (err) {
    log('warn', 'fallout34: setup-phase deploy pass failed', err);
  }
  // v0.6.22: setup-only. A collection postprocess / setup
  // deployment must not enter the conversion pipeline at all:
  // no deferred presentation, no progress/notification churn.
  // Conversion starts only from Convert now / Play.
  log('info', 'fallout34: setup deployment is setup-only; '
    + 'conversion pipeline not entered', { profileId });
  return { converted: 0, waiting: true, skipped: true,
    setupGate: true, setupOnly: true, basePending: true,
    fastPath: true };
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
    if (resetInProgress) return;
    // v0.6.22: classify setup deployments FIRST, regardless of
    // the auto-convert toggle. Live .6.21 log: the popup click's
    // postprocess deploy hit the auto-convert-off branch and ran
    // reconcile/nesting/progress presentation -- the conversion
    // decision pipeline -- during collection setup.
    if (setupPhaseDeployDecision({
      basePending: baseConversionPending(api, settings),
      explicit: explicitConversionDeployDepth > 0,
    }).fastPath) {
      setupPhaseDeployPass(api, profileId, settings);
      return;
    }
    const decision = conversionDeployDecision({
      autoConvert: !!settings.autoConvert,
      explicit: explicitConversionDeployDepth > 0,
      suppressArmed: suppressAutoConversionArmed,
      suppressUntil: suppressAutoConversionUntil,
      now: Date.now(),
    });
    if (!decision.convert) {
      // Install/reinstall/enable auto-deploy with automatic
      // conversion off: deploy the safe set only, mods stay
      // Awaiting until Deploy/Play/Convert now. One-shot: the
      // next Deploy converts. Reconcile still runs so staging
      // swaps never surface Vortex's External Changes dialog.
      clearAutoConvertSuppression();
      log('info', 'fallout34: automatic conversion off; '
        + 'install/enable deploy does not convert', {});
      // v0.5.10: nest prerequisites before this deploy too, so a
      // fresh install never deploys loose even with conversion off.
      try {
        const described = describeMods(api, profileId, { fresh: true });
        assignSourceModTypes(api, described);
        nestPrerequisiteSourceFiles(api, described, settings);
        ensurePrerequisiteReadmes(described);
      } catch (err) {
        log('warn', 'fallout34: prerequisite nesting failed', err);
      }
      try { reconcileExternalChanges(api, settings); }
      catch (err) {
        log('warn', 'fallout34: external-change reconcile failed', err);
      }
      try {
        if (getProgress(api).status !== 'running') {
          setProgress(api, {
            ...idleProgress(), status: 'waiting',
            reason: 'auto-convert-off',
            phase: 'Mods awaiting conversion',
            summary: 'Automatic conversion is off — mods stay '
              + 'Awaiting until you Deploy, Play, or Convert now.',
            finishedAt: Date.now(),
          });
        }
      } catch (err) { /* status board still shows Awaiting */ }
      return;
    }
    clearAutoConvertSuppression();
    try { reconcileExternalChanges(api, settings); }
    catch (err) {
      log('warn', 'fallout34: external-change reconcile failed', err);
    }
    let result;
    try {
      // Cap only the setup-phase deferral path: base conversion
      // pending and this deploy is not the explicit Convert
      // now / Play start, so the pipeline should defer in
      // seconds. A legitimately running conversion (explicit,
      // or pending mods after the base exists) is never capped.
      const capSetup = explicitConversionDeployDepth === 0
        && baseConversionPending(api, settings);
      if (capSetup) {
        const raced = await withDeployTimeout(
          run(api, 'will-deploy', profileId),
          WILL_DEPLOY_SETUP_TIMEOUT_MS, 'will-deploy-setup');
        if (raced.timedOut) {
          log('warn', 'fallout34: will-deploy setup check timed '
            + 'out; deployment proceeds, conversion stays '
            + 'deferred until Convert now / Play', {});
          result = { converted: 0, waiting: true, skipped: true,
            setupGate: true, basePending: true, timedOut: true };
        } else if (raced.error) {
          throw raced.error;
        } else {
          result = raced.value;
        }
      } else {
        result = await run(api, 'will-deploy', profileId);
      }
    } catch (err) {
      // v0.3.53: never throw a canceled error from will-deploy.
      // Live through .52 Vortex's runner surfaced it as an Error
      // dialog ('Class constructor ProcessCanceled cannot be
      // invoked without new', executable f4se_loader) whatever
      // shape we threw. Deployment proceeding is safe by
      // construction: unconverted mods are f34-pending (holding
      // folder), partial/original plugins are excluded from the
      // load order, and complete conversions deploy normally.
      log('error', 'fallout34: will-deploy pipeline error', err);
      try {
        finishConversionUi(api, {
          status: 'error',
          summary: 'Conversion failed — see the Conversion tab. '
            + 'Unconverted mods were not deployed.',
          error: `${err.message}\n\nUnconverted mods stay in the `
            + 'holding folder and out of the load order; fix the '
            + 'cause, then deploy again or use Convert now.',
        });
      } catch (surfaceErr) { /* nothing left to surface with */ }
      result = { halted: true, error: err };
    }
    if (result && result.halted) {
      log('warn', 'fallout34: conversion halted; deploying only '
        + 'the safe set (complete conversions), no canceled error');
    }
    // Auto-confirm conversion-caused external changes before
    // Vortex's own check runs: no External Changes dialog.
    try { reconcileExternalChanges(api, settings); }
    catch (err) {
      log('warn', 'fallout34: external-change reconcile failed', err);
    }
    // waiting / skipped / converted: deployment proceeds.
  };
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
    description: 'Which game this mod belongs to: FO3 (Fallout 3), '
      + 'NV (Fallout New Vegas, converted), or FO4 (Fallout 4). F34 '
      + 'means the base conversion, installer community-plugin output, '
      + 'or a cross-game patch. All share one Mods list in the '
      + 'Fallout 34 profile.',
    icon: 'filter',
    placement: 'table',
    position: 90,
    condition: () => isFallout34Active(api),
    calc: (mod) => {
      try {
        if (!isFallout34Active(api)) return '';
        // Collection Mods rows (tableId 'collection-mods',
        // CollectionPageView source-checked): attributes are
        // rule.extra spread verbatim; origin stamped there.
        const attrs = (mod && mod.attributes) || {};
        if (attrs.f34OriginLabel) return attrs.f34OriginLabel;
        const gid = attrs.gameId
          || (mod && mod.collectionRule
            && mod.collectionRule.reference
            && mod.collectionRule.reference.gameId);
        if (gid === 'fallout3') return 'FO3';
        if (gid === 'falloutnv' || gid === 'newvegas') return 'NV';
        if (gid === 'fallout4') return 'FO4';
        return originShortLabel(modOrigin(api, mod));
      } catch (err) {
        return '';
      }
    },
    isSortable: true,
    isGroupable: true,
    isToggleable: true,
    isDefaultVisible: true,
    // v0.5.5: ITableAttribute has no width field (Vortex source);
    // noShrink keeps column from narrowing while scrolling, and
    // short labels keep values one line.
    noShrink: true,
    edit: {},
  };
}
// Plugin filename -> owning mod, from conversion records first
// (converted output belongs to the original FO3/FNV entry), then
// staging folders of base/FO4/converted mods. Pending FO3/FNV
// staging holds originals and is deliberately NOT an owner source:
// original plugins must never be mapped into the FO4 load order.
function pluginOwnerMap(api, describedIn, recordsIn, dataNames) {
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
  const records = recordsIn
    || getPersistent(api).conversionRecords || {};
  let described = describedIn || [];
  if (!describedIn) {
    try {
      described = enrichDescribedMods(api, describeMods(api), records);
    } catch (err) { described = []; }
  }
  const excluded = excludedSourcePluginNames(
    described, records, dataNames);
  // Only complete converted output owns a load-order plugin
  // (v0.3.49): partial output and originals own nothing here.
  described.forEach((desc) => {
    const rec = records[desc.id];
    if ((desc.origin === 'fo3' || desc.origin === 'fnv')
      && isCompleteConversionRecord(desc, rec, dataNames)) {
      pluginNamesOf(rec && rec.outputPlugins).forEach((name) => {
        owners.set(String(name).toLowerCase(), {
          modId: desc.id, origin: desc.origin,
        });
      });
    }
  });
  described.forEach((desc) => {
    const converted = isCompleteConversionRecord(
      desc, records[desc.id], dataNames);
    if (desc.id !== BASE_MOD_ID && desc.origin !== 'fo4'
      && desc.origin !== 'f34' && !converted) {
      return;
    }
    [desc.dir, desc.dir ? path.join(desc.dir, 'Data') : ''].forEach((dir) => {
      if (!dir) return;
      let entries = [];
      try { entries = nodeFs.readdirSync(dir); } catch (err) { return; }
      entries.filter((f) => /\.(esm|esp|esl)$/i.test(f)
        && !excluded.has(f.toLowerCase())).forEach((name) => {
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
  const records = getPersistent(api).conversionRecords || {};
  let described = [];
  try {
    described = enrichDescribedMods(api, describeMods(api), records);
  } catch (err) { described = []; }
  const dataNames = entries.filter(
    (f) => /\.(esm|esp|esl)$/i.test(f));
  const excluded = excludedSourcePluginNames(
    described, records, dataNames);
  const owners = pluginOwnerMap(api, described, records, dataNames);
  // Originals and partial converted output never belong in
  // dedicated Data load order / plugins.txt / LOOT (v0.3.49 live:
  // Bounty System_F34.esp and original Bounty System.esp both
  // enabled). Exclusion here is immediate; manifest-owned file
  // cleanup runs in the conversion pipeline before deployment.
  // Header-master check in readOne catches descriptor-less strays.
  const names = dataNames.filter(
    (f) => !excluded.has(f.toLowerCase()));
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
  const deployablePlugins = plugins.filter(
    (plugin) => !isSourceOriginalPlugin(plugin, excluded));
  lastScannedPluginsByName = Object.fromEntries(
    deployablePlugins.map((plugin) => [plugin.name.toLowerCase(), plugin]));
  return deployablePlugins;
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
      title: warnings.length ? 'LOOT sort warnings' : 'Load order sorted',
      message: warnings.length
        ? `${result.validCount} plugins sorted. `
          + `${warnings.length} warning(s) — see the log.`
        : `${result.validCount} plugins sorted.`, 
    });
    return;
  }
  api.sendNotification({
    id: 'fallout34-loot-sort',
    type: manual ? 'error' : 'warning',
    title: 'LOOT sort failed',
    message: 'Previous load order kept.',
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
    const scannedPlugins = h.scanPlugins
      ? await h.scanPlugins(api) : await scanDataPlugins(api);
    const plugins = scannedPlugins
      ? scannedPlugins.filter((plugin) => !isSourceOriginalPlugin(plugin))
      : scannedPlugins;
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
  // Plain Error, same reasoning as deploymentCanceledError
  // (v0.3.42): data.kind 'user-canceled' is the identity Vortex
  // checks; constructing util.UserCanceled produced Error dialogs.
  const err = new Error(message || 'canceled by user');
  err.name = 'UserCanceled';
  err.data = { kind: 'user-canceled', skipped: false };
  err.isTransient = false;
  err.skipped = false;
  err.f34UserCanceled = true;
  return err;
}
// v0.3.53: Play block without throwing. Throwing UserCanceled /
// ProcessCanceled (real class, Reflect, or plain wire shape) all
// surfaced live as Vortex 'Failed to run tool' Error dialogs
// ('Class constructor ProcessCanceled cannot be invoked without
// new', executable f4se_loader). Returning a no-op executable
// instead: the tool runner spawns cmd.exe /c exit 0, nothing
// launches, no error surface; our one notification + Conversion
// tab already explained the block.
function blockedLaunchInput(input) {
  const base = input || {};
  return {
    ...base,
    executable: 'cmd.exe',
    args: ['/c', 'exit', '0'],
    options: { ...(base.options || {}) },
    f34LaunchBlocked: true,
  };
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
  // v0.3.57: Play always converts first, automatic setting or not.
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
// Deploy-state persistence (v0.6.29, live report 2026-12-16:
// "have to deploy again everytime i open vortex, and sometimes
// when switching profiles"). Mechanism, distinguished:
//  - Hardlinks + vortex.deployment.json manifest persist across
//    Vortex close/open and extension paste-over updates; nothing
//    purges them on close. Intact manifest + files present reads
//    Present here (file-existence detection), no prompt.
//  - Vortex's persistent deployment.needToDeploy flag is set by
//    mod/rule/type/attribute changes and only cleared by a
//    deployment; Vortex does not auto-apply a leftover flag on
//    startup. Our activation/profile/startup syncs could set it
//    every time by churning rules Vortex had augmented
//    (reference.idHint / extra.fileName dropped by the merge ->
//    remove+add all rules on every registration), and a real
//    change (extension update refreshing the collection version)
//    sets it legitimately. Either way the user was left clicking
//    Deploy/Apply on every open for a deployment that had not
//    materially changed.
//  - Profile switch purges the outgoing deployment and Vortex
//    re-deploys the incoming profile itself; if that leaves
//    needToDeploy set (auto-apply off, or our sync churn after
//    the switch), the same leftover-flag trap applied.
// Fix, without fighting manifest truth: (1) rule syncs preserve
// Vortex-augmented fields, so unchanged state dispatches
// nothing; (2) on startup / game activation / profile change,
// if Vortex itself says deployment is pending (needToDeploy)
// or required files are genuinely absent (deploy-needed
// entries), apply it automatically once -- the same deploy the
// user would click, setup-only while base conversion is
// pending, never during a collection session or a running
// conversion, deduped so a stuck flag cannot loop. Nothing is
// faked: files are really deployed by Vortex, or the pending
// state stays visible in Check setup.
function mergeRulePreservingVortexFields(cur, wanted) {
  const merged = { ...cur, ...wanted };
  merged.reference = {
    ...((cur && cur.reference) || {}),
    ...((wanted && wanted.reference) || {}),
  };
  if (wanted && wanted.downloadHint) {
    merged.downloadHint = {
      ...((cur && cur.downloadHint) || {}),
      ...wanted.downloadHint,
    };
  } else {
    // v0.6.31 migration: wanted pinned-repo rule must drop the
    // old browse hint, or Vortex keeps opening the external
    // page. Same for a stale repo reference.
    delete merged.downloadHint;
  }
  if (!(wanted && wanted.reference && wanted.reference.repo)) {
    delete merged.reference.repo;
  }
  merged.extra = {
    ...((cur && cur.extra) || {}),
    ...((wanted && wanted.extra) || {}),
  };
  return merged;
}
function autoDeployDecision(input) {
  const i = input || {};
  if (!i.active) return { deploy: false, reason: 'not-active' };
  if (i.collectionActive) {
    return { deploy: false, reason: 'collection-active' };
  }
  if (i.conversionRunning) {
    return { deploy: false, reason: 'conversion-running' };
  }
  if (i.resetOrUninstalled) {
    return { deploy: false, reason: 'reset-or-uninstalled' };
  }
  const deployNeededKeys = i.deployNeededKeys || [];
  if (!i.needToDeploy && !deployNeededKeys.length) {
    return { deploy: false, reason: 'already-deployed' };
  }
  const key = `${i.profileId || ''}|${i.needToDeploy ? 1 : 0}|`
    + deployNeededKeys.slice().sort().join(',');
  if (key === i.lastKey) return { deploy: false, reason: 'deduped', key };
  return {
    deploy: true,
    reason: i.needToDeploy ? 'need-to-deploy' : 'files-absent',
    key,
  };
}
let lastAutoDeployKey = '';
let autoDeployTimer = null;
function maybeAutoDeployPendingDeployment(api, reason, hooks) {
  const h = hooks || {};
  try {
    const state = api.getState();
    const profile = activeFallout34Profile(api);
    const needToDeploy = h.needToDeploy !== undefined
      ? !!h.needToDeploy
      : !!((((state.persistent || {}).deployment || {})
        .needToDeploy || {})[GAME_ID]);
    // Only scan entries when Vortex's own flag is clear: the
    // flag already proves pending work, and the scan exists to
    // catch purged files Vortex did not flag.
    const entries = h.entries
      || (needToDeploy ? [] : dependencyEntries(api));
    const deployNeededKeys = entries
      .filter((e) => e.missing && e.state === 'deploy-needed')
      .map((e) => e.key);
    const decision = autoDeployDecision({
      active: h.active !== undefined ? !!h.active
        : isFallout34Active(api),
      collectionActive: h.collectionActive !== undefined
        ? !!h.collectionActive
        : !!(typeof collectionSession === 'function'
          && collectionSession(api)),
      conversionRunning: h.conversionRunning !== undefined
        ? !!h.conversionRunning
        : getProgress(api).status === 'running',
      resetOrUninstalled: resetInProgress
        || (uninstallCompleted && !fallout34Managed(api)),
      needToDeploy,
      deployNeededKeys,
      profileId: profile ? profile.id : '',
      lastKey: lastAutoDeployKey,
    });
    if (!decision.deploy) return decision;
    lastAutoDeployKey = decision.key;
    log('info', 'fallout34: auto-applying pending deployment '
      + '(no manual Deploy needed)', {
      reason: reason || '', decision: decision.reason,
      deployNeeded: deployNeededKeys,
      profileId: profile ? profile.id : '',
    });
    const deploy = h.deploy || deployModsAndWait;
    Promise.resolve(deploy(api)).then((err) => {
      if (err) {
        log('warn', 'fallout34: auto-deploy failed; pending '
          + 'state stays visible in Check setup', err);
      }
    }).catch((err) => {
      log('warn', 'fallout34: auto-deploy failed', err);
    });
    return decision;
  } catch (err) {
    log('warn', 'fallout34: auto-deploy check failed', err);
    return { deploy: false, reason: 'error' };
  }
}
// Delayed + coalesced: let Vortex's own startup/profile-switch
// deployment settle first, then recheck the flag. If Vortex
// already applied it, the decision reads already-deployed and
// nothing is emitted.
function scheduleAutoDeployPendingDeployment(api, reason) {
  if (autoDeployTimer) clearTimeout(autoDeployTimer);
  autoDeployTimer = setTimeout(() => {
    autoDeployTimer = null;
    maybeAutoDeployPendingDeployment(api, reason);
  }, 2500);
  if (autoDeployTimer && typeof autoDeployTimer.unref === 'function') {
    autoDeployTimer.unref();
  }
  return true;
}
function resetAutoDeployDedupeForTest() {
  lastAutoDeployKey = '';
  if (autoDeployTimer) clearTimeout(autoDeployTimer);
  autoDeployTimer = null;
}
function deployModsAndWait(api, opts) {
  const explicit = !!(opts && opts.explicitConversion);
  if (explicit) explicitConversionDeployDepth += 1;
  return new Promise((resolve) => {
    let settled = false;
    const done = (err) => {
      if (!settled) {
        settled = true;
        if (explicit) {
          explicitConversionDeployDepth = Math.max(
            0, explicitConversionDeployDepth - 1);
        }
        resolve(err || null);
      }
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
      return blockedLaunchInput(input);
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
          title: 'Launch blocked',
          message: 'See the Conversion tab.',
        });
      } catch (e) { /* tab still shows */ }
      return blockedLaunchInput(input);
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
        deployErr = await (h.deploy || deployModsAndWait)(api,
          { explicitConversion: true });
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
        // One notification total: a halted conversion already sent
        // 'Fallout 34 conversion failed' from the pipeline; Play
        // adds its launch-blocked notice only for other reasons.
        try {
          if (!(outcome && outcome.halted)) api.sendNotification({
            id: 'fallout34-play-blocked', type: 'warning',
            title: 'Launch blocked',
            message: shortNotificationText(reason),
            actions: [{
              title: 'Show progress',
              action: (dismiss) => {
                dismiss(); showMainPage(api, F34_PROGRESS_PAGE_ID);
              },
            }],
          });
        } catch (e) { /* tab still shows */ }
        return blockedLaunchInput(input);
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
          const deployErr = await (h.deploy || deployModsAndWait)(api,
          { explicitConversion: true });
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
      .filter((tag) => !String(tag).startsWith('fallout34-required-')
        && !String(tag).startsWith('fallout34-optional-'));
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
      ...legacyBrowseDependencyRules('1.10.163'),
      ...legacyBrowseDependencyRules('1.10.984'),
      ...legacyBrowseDependencyRules('1.11.240'),
      ...legacyBrowseDependencyRules(null),
      ...dependencyRules('1.10.163'), ...dependencyRules('1.10.984'),
      ...dependencyRules('1.11.240'), ...dependencyRules(null),
      ...dependencyRules(fo4Version),
      ...optionalDependencyRules(
        Object.keys(OPTIONAL_COMPONENT_PREREQUISITES)),
    ].forEach((rule) => {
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
          api.events.emit('remove-mod', GAME_ID, BASE_MOD_ID, (err) => {
          if (err) log('warn', 'fallout34: remove-mod failed', err);
        });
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
    rearmMissingNotifications();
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
    ...(level === 'full'
      ? ['This is the lighter option: it undoes the conversion '
        + 'and clears extension settings/records, but keeps all '
        + 'your Fallout 34 mods, downloads and profiles. For '
        + 'deleting everything, use Uninstall Fallout 34 '
        + 'instead.', '']
      : []),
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
      ? 'Management removed' : 'Conversion reset',
    message: result.failures.length
      ? `${result.failures.length} problem(s) — see the log.`
      : 'Done. Downloads and mods kept.',
  });
  return result;
}

// ---------------------------------------------------------------------------
// Full uninstallation (v0.6.0; scope corrected v0.6.6). Distinct
// from Reset conversion and Remove management above, which
// deliberately keep mods/downloads: this removes every Fallout 34
// trace except the installer folder and this extension itself
// (needed to set up again). That means: purge deployment, delete
// every Fallout 34 mod entry (base + collection included), staging
// and download archives, Fallout 34 profiles and their stored
// profile files, holding/work caches, LOOT cache, all extension
// settings/persistent state and game discovery, sweep Fallout 34
// files out of the dedicated folder leaving a clean Fallout 4 copy
// intact there, and sweep extension-placed files out of the
// Fallout 3 / New Vegas Data folders. The dedicated Fallout 4
// copy itself, the source games, the main Fallout 4 install,
// shared Fallout 4 saves/config, and the installer are never
// deleted. Downloads also
// listed for another game keep their archive; only the Fallout 34
// listing is removed. Every step reports, and a verification pass
// re-reads state and disk afterwards instead of assuming success.
// ---------------------------------------------------------------------------
const UNINSTALL_PERSISTENT_KEYS = [
  'importedDownloadIds', 'conversionRecords', 'loadOrderRules',
  'pluginLoadOrder', 'pluginLoadOrderByProfile', 'pluginsTxtBackedUp',
  'logPluginOrder', 'pluginsSwap', 'profileSyncMigrationVersion',
  'lastWrittenProfileFiles', 'dependencyRulesAttached',
  'dependencyRulesVersion', 'lastConvertedInstallerVersion',
  'installerUpdateSignature', 'staleConvertedCheck', 'blockedPlugins',
  'blockedPluginsByProfile', 'autoConvertDefaultMigratedV57',
  'collectionDownloadId', 'collectionRegisteredProfiles',
  'prerequisiteEnablePromptedProfiles', // legacy v0.6.2 prompt state
  'sourceHashCache', 'lastLootSort',
];
function uninstallPersistentResetValue(key) {
  const defaults = persistentReducer.defaults || {};
  if (Object.prototype.hasOwnProperty.call(defaults, key)) {
    const value = defaults[key];
    return Array.isArray(value) ? [] : value && typeof value === 'object'
      ? {} : value;
  }
  return null;
}
function pathsOverlapWin(a, b) {
  if (!a || !b) return false;
  return sameOrInsideWin(a, b) || sameOrInsideWin(b, a);
}
function buildUninstallPlan(input) {
  const opts = input || {};
  const settings = opts.settings || {};
  const dedicated = settings.dedicatedFo4Path || '';
  const staging = opts.stagingPath || '';
  const downloadsPath = opts.downloadsPath || '';
  const holding = opts.holdingRoot || '';
  const userDataDir = opts.userDataDir || '';
  const mainFo4Path = opts.mainFo4Path || '';
  const blockers = [];
  const evidence = opts.dedicatedEvidence || {};
  if (!dedicated) {
    blockers.push('Dedicated Fallout 4 copy folder is not set.');
  } else if (winPath.resolve(dedicated)
    === winPath.parse(winPath.resolve(dedicated)).root) {
    blockers.push(`Dedicated folder ${dedicated} is a drive root; `
      + 'refusing to sweep it.');
  } else if (!evidence.hasExe && !evidence.empty) {
    blockers.push(`Dedicated folder ${dedicated} does not contain `
      + 'Fallout4.exe, so it does not look like the dedicated copy; '
      + 'refusing to sweep it. Fix the path on the Fallout 34 tab.');
  } else if (evidence.hasExe && !evidence.hasEsm) {
    blockers.push(`Dedicated folder ${dedicated} has Fallout4.exe `
      + 'but no Data\\Fallout4.esm, so it does not look like a '
      + 'complete dedicated copy; refusing to sweep it.');
  }
  if (dedicated && mainFo4Path
    && pathsOverlapWin(dedicated, mainFo4Path)) {
    blockers.push(`Dedicated folder ${dedicated} overlaps your main `
      + `Fallout 4 install (${mainFo4Path}); refusing. The main `
      + 'install is never touched.');
  }
  [['Fallout 3 install', settings.fo3Path],
    ['Fallout: New Vegas install', settings.fnvPath],
    ['installer folder', settings.installerPath]].forEach(
    ([label, target]) => {
      if (dedicated && target && pathsOverlapWin(dedicated, target)) {
        blockers.push(`Dedicated folder ${dedicated} overlaps the `
          + `${label} (${target}); refusing, because sweeping it `
          + 'could delete files that must be kept.');
      }
    });
  [['staging folder', staging], ['downloads folder', downloadsPath]]
    .forEach(([label, target]) => {
      if (dedicated && target && pathsOverlapWin(dedicated, target)) {
        blockers.push(`Fallout 34 ${label} (${target}) overlaps the `
          + `dedicated folder (${dedicated}); refusing. Move the `
          + `${label} outside the dedicated copy first.`);
      }
      if (target && settings.installerPath
        && pathsOverlapWin(target, settings.installerPath)) {
        blockers.push(`Fallout 34 ${label} (${target}) overlaps the `
          + 'installer folder; refusing, the installer is kept.');
      }
      if (target && mainFo4Path && pathsOverlapWin(target, mainFo4Path)) {
        blockers.push(`Fallout 34 ${label} (${target}) overlaps your `
          + 'main Fallout 4 install; refusing.');
      }
    });
  const mods = (opts.mods || []).filter((m) => m && m.id);
  const downloadsIn = Array.isArray(opts.downloads)
    ? opts.downloads
    : Object.keys(opts.downloads || {}).map((id) => ({
      id, ...((opts.downloads || {})[id] || {}),
    }));
  const deleteDownloads = [];
  const unlinkDownloads = [];
  downloadsIn.forEach((dl) => {
    if (!dl || !dl.id) return;
    const games = downloadGamesOf(dl);
    if (!games.includes(GAME_ID)) return;
    if (games.length === 1) deleteDownloads.push(dl);
    else unlinkDownloads.push(dl);
  });
  const profiles = (opts.profiles || [])
    .filter((p) => p && p.id && p.gameId === GAME_ID);
  const emptyDirs = [];
  const deletePaths = [];
  const addEmpty = (label, target) => {
    if (target) emptyDirs.push({ label, path: target });
  };
  const addDelete = (label, target) => {
    if (target) deletePaths.push({ label, path: target });
  };
  addEmpty('Fallout 34 mod staging folder', staging);
  addEmpty('Fallout 34 downloads folder', downloadsPath);
  addDelete('Fallout 34 holding folder', holding);
  if (userDataDir) {
    addDelete('Fallout 34 Vortex user-data folder (LOOT cache + '
      + 'stored profile files)', path.join(userDataDir, GAME_ID));
    // Profile folders live at userData/<gameId>/profiles/<id>
    // (Vortex profile_management), inside the folder above.
  }
  // Explicit dedicated traces (v0.6.10 live leftovers), whatever
  // the work-folder setting says: the default work cache and the
  // installer's success log inside the dedicated copy.
  if (dedicated) {
    addDelete('installer work cache in dedicated folder',
      winPath.join(dedicated, 'Fallout34_Work'));
    addDelete('installer success log in dedicated folder',
      winPath.join(dedicated,
        'latest_successful_installer_fallout34.log'));
  }
  const workCache = workCachePath(settings);
  if (workCache && dedicated
    && winPath.resolve(workCache) !== winPath.resolve(dedicated)) {
    if (winPath.basename(workCache).toLowerCase()
      === 'fallout34_work') {
      addDelete('installer work cache', workCache);
    } else {
      addDelete('installer work cache (modconv)',
        path.join(workCache, 'modconv'));
      addDelete('holding folder inside work folder',
        path.join(workCache, 'vortex-holding'));
    }
  }
  (opts.pluginsBackups || []).forEach((backup) => {
    addDelete('plugins.txt backup', backup);
  });
  const seen = new Set();
  const dedupe = (items) => items.filter((item) => {
    const key = `${item.label}|${winPath.resolve(item.path).toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const sourceSweeps = [
    { label: 'Fallout 3', root: settings.fo3Path || '' },
    { label: 'Fallout: New Vegas', root: settings.fnvPath || '' },
  ].filter((sweep) => sweep.root
    && !pathsOverlapWin(sweep.root, dedicated)
    && !pathsOverlapWin(sweep.root, mainFo4Path))
    .map((sweep) => ({
      ...sweep, dataDir: path.join(sweep.root, 'Data'),
    }));
  const actions = [
    'Purge deployed Fallout 34 mods through Vortex first.',
    `Delete all ${mods.length} Fallout 34 mod entries (base mod `
      + 'and Prerequisites collection included) and empty the '
      + 'staging folder.',
    `Delete ${deleteDownloads.length} Fallout 34 download `
      + 'record(s) and archive(s)'
      + (unlinkDownloads.length
        ? `; ${unlinkDownloads.length} download(s) also listed for `
          + 'another game keep their archive, only the Fallout 34 '
          + 'listing is removed.'
        : '.'),
    `Delete ${profiles.length} Fallout 34 profile(s) and their `
      + 'stored plugin-list copies.',
    'Delete holding/work caches and the LOOT cache.',
    dedicated
      ? `Sweep Fallout 34 files out of the dedicated folder `
        + `${dedicated} (deployed mod files, Fallout34_Work, `
        + 'converted plugins, installer logs), leaving the clean '
        + 'Fallout 4 copy intact.'
      : 'Dedicated copy folder is not set.',
    ...sourceSweeps.map((sweep) => 'Sweep extension-placed files '
      + `out of ${sweep.dataDir} (prerequisite copies, deployment `
      + 'links/manifests, Fallout 34 artifacts); the game and '
      + 'unmanaged mods stay.'),
    'Remove Fallout 34 lines from the shared plugins.txt/'
      + 'loadorder.txt (the files and your Fallout 4 entries stay).',
    'Save one uninstall log file to your Downloads folder '
      + '(plan, actions, failures and verification leftovers).',
    'Stop Vortex managing Fallout 34: clear all extension '
      + 'settings including every root location (dedicated copy, '
      + 'Fallout 3, New Vegas, installer and work folders), '
      + 'records and game discovery, so Fallout 34 returns to '
      + 'Unmanaged with no location remembered, then verify '
      + 'everything above on disk and in Vortex state.',
  ];
  return {
    blockers, actions, settings, dedicated, staging, downloadsPath,
    holding, userDataDir, mainFo4Path,
    modIds: mods.map((m) => m.id),
    deleteDownloads, unlinkDownloads,
    profileIds: profiles.map((p) => p.id),
    profiles,
    emptyDirs: dedupe(emptyDirs),
    deletePaths: dedupe(deletePaths),
    sourceSweeps,
    dedicatedSweep: dedicated ? { path: dedicated } : null,
    keep: [
      'clean Fallout 4 copy in the dedicated folder',
      'Fallout 34 installer folder', 'this extension',
      'main Fallout 4 install', 'Fallout 3 install',
      'Fallout: New Vegas install',
      'shared Fallout 4 saves and config',
    ],
  };
}
// Robust delete (v0.6.10, live leftovers: Fallout34_Work cache and
// latest_successful log survived uninstall). A single rmSync
// recursive aborts on the first read-only/locked file on Windows
// and leaves the rest of the tree. Walk bottom-up instead: clear
// read-only bits, delete every entry independently, retry the
// whole path once. Returns true only when the path is gone.
function removePathRobust(target, fsx) {
  const f = fsx || nodeFs;
  if (!target) return true;
  const gone = () => {
    try { return !f.existsSync(target); } catch (err) { return false; }
  };
  if (gone()) return true;
  const attempt = () => {
    const walk = (current) => {
      let stat = null;
      try { stat = f.lstatSync(current); } catch (err) { return; }
      try { f.chmodSync(current, stat.isDirectory() ? 0o777 : 0o666); }
      catch (err) { /* best effort */ }
      if (stat.isDirectory()) {
        let names = [];
        try { names = f.readdirSync(current); } catch (err) { names = []; }
        names.forEach((name) => walk(path.join(current, name)));
        try { f.rmdirSync(current); } catch (err) { /* retry below */ }
      } else {
        try { f.unlinkSync(current); } catch (err) { /* retry below */ }
      }
    };
    walk(target);
    try { f.rmSync(target, { recursive: true, force: true }); }
    catch (err) { /* verified by caller */ }
  };
  attempt();
  if (!gone()) attempt();
  return gone();
}
function emptyDirContents(dir, fsx) {
  const f = fsx || nodeFs;
  let removed = 0;
  let entries = [];
  try { entries = f.readdirSync(dir); } catch (err) { return removed; }
  entries.forEach((name) => {
    if (removePathRobust(path.join(dir, name), f)) removed += 1;
  });
  return removed;
}
function dirEntryCount(dir, fsx) {
  const f = fsx || nodeFs;
  try { return f.readdirSync(dir).length; } catch (err) { return 0; }
}
// Fallout 34 plugin names in a shared plugin list. Converted output
// is *_F34 / *_FNV34, base masters Fallout34*/FalloutNV34*, installer
// patches F34_*.
function isFallout34PluginLine(line) {
  const name = String(line || '').trim().replace(/^\*/, '');
  return /^(fallout34|falloutnv34)(_\d+)?\.(esm|esl|esp)$/i.test(name)
    || /_(f34|fnv34)\.(esm|esl|esp)$/i.test(name)
    || /^f34_.+\.(esm|esl|esp)$/i.test(name);
}
function stripFallout34PluginLines(content) {
  const lines = String(content || '').split(/\r?\n/);
  const kept = lines.filter((line) => !isFallout34PluginLine(line));
  return { content: kept.join('\r\n'), removed: lines.length - kept.length };
}
// Evidence for the source-Data sweep, captured BEFORE staging is
// deleted: every file of every required-source mod (nested Source
// Files layout) with size+mtime, so a copy placed in source Data by
// materialisation/deployment (hardlink or copy) can be recognised
// without touching unmanaged mods that merely share a folder.
function prerequisiteSweepEvidence(described, fsx) {
  const f = fsx || nodeFs;
  const evidence = [];
  (described || []).forEach((desc) => {
    if (!desc || !desc.dir || !isRequiredSourceDescriptor(desc)) return;
    const required = REQUIRED_SOURCE_MODS.find(
      (m) => m.key === desc.requiredSource)
      || requiredSourceModForMod(desc.mod, desc.pluginNames);
    if (!required) return;
    const nested = path.join(desc.dir, SOURCE_FILES_DIR);
    const root = f.existsSync(nested) ? nested : desc.dir;
    listRelativeFiles(root, f)
      .filter((rel) => rel !== PREREQUISITE_README
        && !rel.startsWith(`${SOURCE_FILES_DIR}/`))
      .forEach((rel) => {
        const src = path.join(root, ...rel.split('/'));
        try {
          const stat = f.statSync(src);
          evidence.push({
            game: required.game, rel, src,
            size: stat.size, mtimeMs: stat.mtimeMs,
          });
        } catch (err) { /* staging race: skip */ }
      });
  });
  return evidence;
}
// Sweep one source Data folder: deployment-manifest entries owned by
// Fallout 34 (dest files + the manifest itself), prerequisite copies
// matching captured evidence (same inode, or same size+mtime), and
// Fallout 34 artifacts by name. Anything else stays.
function sweepSourceData(sweep, evidence, staging, fsx) {
  const f = fsx || nodeFs;
  const removed = [];
  const dataDir = sweep.dataDir;
  const norm = (value) => String(value || '')
    .replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  let names = [];
  try { names = f.readdirSync(dataDir); } catch (err) { return removed; }
  names.filter((name) => /^vortex\.deployment(?:\..+)?\.json$/i
    .test(name)).forEach((manifestName) => {
    const manifestPath = path.join(dataDir, manifestName);
    let manifest = null;
    try {
      manifest = JSON.parse(f.readFileSync(manifestPath, 'utf8'));
    } catch (err) { return; }
    if (!manifest || !Array.isArray(manifest.files)) return;
    if ((manifest.gameId && manifest.gameId !== GAME_ID)
      || (manifest.stagingPath && staging
        && norm(manifest.stagingPath) !== norm(staging))) return;
    manifest.files.forEach((entry) => {
      const parts = String((entry && entry.relPath) || '')
        .split(/[\\/]+/).filter(Boolean);
      if (!parts.length || parts.includes('..')) return;
      const dest = path.join(dataDir, ...parts);
      try {
        if (f.existsSync(dest)) {
          if (removePathRobust(dest, f)) removed.push(dest);
        }
      } catch (err) { /* verification reports leftovers */ }
    });
    try {
      if (removePathRobust(manifestPath, f)) removed.push(manifestPath);
    } catch (err) { /* verification reports leftovers */ }
  });
  const game = sweep.label === 'Fallout 3' ? 'fallout3' : 'newvegas';
  (evidence || []).filter((item) => item.game === game)
    .forEach((item) => {
      const dest = path.join(dataDir, ...item.rel.split('/'));
      try {
        if (!f.existsSync(dest)) return;
        let ours = sameFileOnDisk(f, item.src, dest);
        if (!ours) {
          const stat = f.statSync(dest);
          ours = stat.size === item.size
            && Math.abs(stat.mtimeMs - item.mtimeMs) <= 2;
        }
        if (!ours) return;
        if (removePathRobust(dest, f)) removed.push(dest);
        let dir = path.dirname(dest);
        while (dir && dir !== dataDir && dir.startsWith(dataDir)) {
          try { f.rmdirSync(dir); } catch (err) { break; }
          dir = path.dirname(dir);
        }
      } catch (err) { /* verification reports leftovers */ }
    });
  // Artifacts by name at Data root (converted plugins, prerequisite
  // README, converter reports) — never a source game's own files.
  let rootNames = [];
  try { rootNames = f.readdirSync(dataDir); } catch (err) {
    rootNames = [];
  }
  rootNames.forEach((name) => {
    if (name === PREREQUISITE_README
      || isFallout34PluginLine(name)
      || /^modconv(_report)?[._-]/i.test(name)
      || /^fallout34[._-]/i.test(name)) {
      const dest = path.join(dataDir, name);
      try {
        if (removePathRobust(dest, f)) removed.push(dest);
      } catch (err) { /* verification reports leftovers */ }
    }
  });
  return removed;
}

// Dedicated-folder sweep (v0.6.6): remove Fallout 34 traces only,
// leaving a clean Fallout 4 copy intact. Evidence, in order:
// (1) deployment-manifest destinations captured before purge (every
// file Vortex deployed for Fallout 34, root + Data) — purge should
// already have removed them, leftovers go now; (2) Fallout 34
// artifacts by name (work cache, installer logs, converted
// plugins/archives, converter reports). Everything else — the
// vanilla Fallout 4 install — is never touched, and known vanilla
// filenames are preserved even if a manifest somehow lists them.
const VANILLA_DEDICATED_FILES = new Set([
  'fallout4.exe', 'fallout4launcher.exe', 'fallout4_default.ini',
  'fallout4.ccc', 'fallout4ids.ccc', 'high.ini', 'low.ini',
  'medium.ini', 'ultra.ini', 'installscript.vdf', 'steam_api64.dll',
  'bink2w64.dll', 'cudart64_75.dll', 'flexextrelease_x64.dll',
  'flexrelease_x64.dll', 'gfsdk_godrayslib.x64.dll',
  'gfsdk_ssao_d3d11.win64.dll', 'msvcp110.dll', 'msvcr110.dll',
  'nvdebris.txt', 'nvtoolsext64_1.dll',
]);
const VANILLA_DATA_FILES = new Set([
  'fallout4.esm', 'dlcrobot.esm', 'dlcworkshop01.esm',
  'dlccoast.esm', 'dlcworkshop02.esm', 'dlcworkshop03.esm',
  'dlcnukaworld.esm',
]);
function isFallout34ArtifactName(name) {
  return /^fallout34/i.test(name)
    || /^falloutnv34/i.test(name)
    || /^f34_.+/i.test(name)
    || /_(f34|fnv34)\.[^.]+$/i.test(name)
    || /^modconv(_report)?[._-]/i.test(name)
    || /fallout34.*\.log$/i.test(name)
    || name === PREREQUISITE_README;
}
function captureDedicatedDeploymentEvidence(dedicated, staging, fsx) {
  const f = fsx || nodeFs;
  const evidence = [];
  if (!dedicated) return evidence;
  const norm = (value) => String(value || '')
    .replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  [dedicated, path.join(dedicated, 'Data')].forEach((targetDir) => {
    let names = [];
    try { names = f.readdirSync(targetDir); } catch (err) { return; }
    names.filter((name) => /^vortex\.deployment(?:\..+)?\.json$/i
      .test(name)).forEach((manifestName) => {
      let manifest = null;
      try {
        manifest = JSON.parse(f.readFileSync(
          path.join(targetDir, manifestName), 'utf8'));
      } catch (err) { return; }
      if (!manifest || !Array.isArray(manifest.files)) return;
      if ((manifest.gameId && manifest.gameId !== GAME_ID)
        || (manifest.stagingPath && staging
          && norm(manifest.stagingPath) !== norm(staging))) return;
      manifest.files.forEach((entry) => {
        const parts = String((entry && entry.relPath) || '')
          .split(/[\\/]+/).filter(Boolean);
        if (!parts.length || parts.includes('..')) return;
        evidence.push(path.join(targetDir, ...parts));
      });
      evidence.push(path.join(targetDir, manifestName));
    });
  });
  return evidence;
}
function sweepDedicatedFolder(dedicated, staging, evidence, fsx) {
  const f = fsx || nodeFs;
  const removed = [];
  if (!dedicated) return removed;
  const dataDir = path.join(dedicated, 'Data');
  const root = path.resolve(dedicated);
  const isVanilla = (dest) => {
    const base = path.basename(dest).toLowerCase();
    const dir = path.resolve(path.dirname(dest));
    if (dir === root) return VANILLA_DEDICATED_FILES.has(base);
    if (dir === path.resolve(dataDir)) {
      return VANILLA_DATA_FILES.has(base)
        || /^fallout4 - .+\.ba2$/i.test(base)
        || /^dlc(robot|workshop01|coast|workshop02|workshop03|nukaworld) - .+\.ba2$/i
          .test(base);
    }
    return false;
  };
  const pruneParents = [];
  const removeDest = (dest) => {
    if (isVanilla(dest)) return;
    try {
      if (!f.existsSync(dest)) return;
      if (!removePathRobust(dest, f)) return;
      removed.push(dest);
      pruneParents.push(path.dirname(dest));
    } catch (err) { /* verification reports leftovers */ }
  };
  // Manifest evidence captured before purge, plus a fresh capture
  // in case purge left the manifests behind.
  const dests = [...(evidence || []),
    ...captureDedicatedDeploymentEvidence(dedicated, staging, f)];
  [...new Set(dests)].forEach(removeDest);
  // Artifacts by name at dedicated root and Data root.
  [dedicated, dataDir].forEach((dir) => {
    let names = [];
    try { names = f.readdirSync(dir); } catch (err) { names = []; }
    names.forEach((name) => {
      if (isFallout34ArtifactName(name)) {
        removeDest(path.join(dir, name));
      }
    });
  });
  // Prune folders emptied by the sweep (never dedicated/Data).
  pruneParents.forEach((start) => {
    let dir = start;
    while (dir && dir !== dedicated && dir !== dataDir
      && dir.startsWith(dedicated)) {
      try { f.rmdirSync(dir); } catch (err) { break; }
      dir = path.dirname(dir);
    }
  });
  return removed;
}


// Uninstall log (v0.6.11): one file in the user's Downloads
// folder per uninstall attempt, appended synchronously line by
// line so the log survives even if Vortex crashes mid-uninstall
// (live v0.6.10: "callback is not a function" after mods were
// removed, with no record of how far it got). Records the plan,
// every completed action, every failure, and the verification
// leftovers.
function userDownloadsDir(env, homeDir, platform) {
  const e = env || process.env;
  const home = homeDir || os.homedir();
  const plat = platform || process.platform;
  if (plat === 'win32' && e.USERPROFILE) {
    return winPath.join(e.USERPROFILE, 'Downloads');
  }
  return home ? path.join(home, 'Downloads') : '';
}
function uninstallLogFileName(now) {
  const d = now || new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `Fallout34-uninstall-${d.getFullYear()}${pad(d.getMonth() + 1)}`
    + `${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
    + `${pad(d.getSeconds())}.log`;
}
function createUninstallLogger(opts) {
  const o = opts || {};
  const f = o.fs || nodeFs;
  const dir = o.dir || userDownloadsDir(o.env, o.homeDir, o.platform);
  const now = o.now || (() => new Date());
  let filePath = '';
  let error = null;
  try {
    if (!dir) throw new Error('Downloads folder not found');
    f.mkdirSync(dir, { recursive: true });
    filePath = path.join(dir, uninstallLogFileName(now()));
    // One file per attempt; never append to an earlier uninstall.
    let suffix = 2;
    while (f.existsSync(filePath)) {
      filePath = path.join(dir, uninstallLogFileName(now())
        .replace(/\.log$/, `-${suffix}.log`));
      suffix += 1;
    }
    f.writeFileSync(filePath,
      `Fallout 34 uninstall log\n`
      + `Extension version: ${EXTENSION_VERSION}\n`
      + `Started: ${now().toISOString()}\n\n`);
  } catch (err) {
    error = err;
    filePath = '';
  }
  const write = (section, message) => {
    if (!filePath) return;
    try {
      f.appendFileSync(filePath,
        `[${now().toISOString()}] ${section}: ${message}\n`);
    } catch (err) { error = error || err; }
  };
  return {
    path: filePath,
    get error() { return error; },
    log: write,
    plan(plan) {
      write('PLAN', `${(plan.modIds || []).length} mod(s), `
        + `${(plan.deleteDownloads || []).length} download(s) to `
        + `delete, ${(plan.unlinkDownloads || []).length} shared `
        + `download(s) to unlink, ${(plan.profileIds || []).length} `
        + 'profile(s)');
      (plan.actions || []).forEach((action) => write('PLAN', action));
      (plan.blockers || []).forEach(
        (blocker) => write('BLOCKER', blocker));
      write('KEEP', (plan.keep || []).join('; '));
      const st = plan.settings || {};
      write('PATHS', `dedicated=${st.dedicatedFo4Path || ''} `
        + `fo3=${st.fo3Path || ''} fnv=${st.fnvPath || ''} `
        + `installer=${st.installerPath || ''} `
        + `staging=${plan.staging || ''} `
        + `downloads=${plan.downloadsPath || ''}`);
    },
    done(message) { write('DONE', message); },
    failure(message) { write('FAILURE', message); },
    leftover(message) { write('LEFTOVER', message); },
    finish(outcome) {
      const problems = [...((outcome || {}).failures || []),
        ...((outcome || {}).leftovers || [])];
      write('RESULT', problems.length
        ? `finished with ${problems.length} problem(s)/leftover(s)`
        : 'verification clean');
    },
  };
}

function emitWithCallback(api, event, args, timeoutMs, argsAfter) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (err) => {
      if (!settled) { settled = true; resolve(err || null); }
    };
    const timer = setTimeout(
      () => done(new Error(`${event} timed out`)), timeoutMs || 120000);
    try {
      api.events.emit(event, ...args, (err) => {
        clearTimeout(timer); done(err);
      }, ...(argsAfter || []));
    } catch (err) {
      clearTimeout(timer); done(err);
    }
  });
}
async function defaultRemoveMods(api, modIds) {
  if (!modIds.length) return null;
  // Native remove-mods: undeploys, deletes staging folders, drops
  // state (Vortex mod_management eventHandlers.onRemoveMods).
  // Signature is remove-mods(gameId, modIds, callback, options) —
  // callback BEFORE options, like remove-mod(gameId, modId,
  // callback). v0.6.10 passed options third and the callback
  // fourth; Vortex removed the mods, then tried to call the
  // options object: live "callback is not a function"
  // unrecoverable crash mid-uninstall.
  const err = await emitWithCallback(api, 'remove-mods',
    [GAME_ID, modIds], 600000,
    [{ reason: 'stop_managing_game', ignoreInstalling: true }]);
  if (!err) return null;
  log('warn', 'fallout34: remove-mods failed, falling back to '
    + 'state removal + staging sweep', err);
  modIds.forEach((modId) => {
    try {
      if (actions && typeof actions.removeMod === 'function') {
        api.store.dispatch(actions.removeMod(GAME_ID, modId));
      }
    } catch (dispatchErr) { /* verification reports leftovers */ }
  });
  return err;
}
async function defaultRemoveDownload(api, dl) {
  if (api.ext && typeof api.ext.removeDownload === 'function') {
    await api.ext.removeDownload(dl.id);
    return;
  }
  const err = await emitWithCallback(api, 'remove-download',
    [dl.id], 120000);
  if (err) throw err;
}
async function defaultUnlinkDownload(api, dl) {
  const games = downloadGamesOf(dl).filter((g) => g !== GAME_ID);
  await emitAsync(api, 'set-download-games', dl.id, games);
}
function profileStillPresent(api, profileId) {
  const profiles = ((api.getState().persistent || {}).profiles) || {};
  return !!profiles[profileId];
}
// Delete one profile in Vortex's native order (v0.6.10, live:
// profiles survived uninstall; action shapes source-checked at
// Vortex HEAD 87eb8e9): willRemoveProfile marks pendingRemove so
// profile-file refresh skips the dying profile, setNextProfile
// unselects it, CLEAR_LAST_ACTIVE_PROFILE (creator not exported
// to extensions, raw dispatch is exact), removeProfile deletes.
// REMOVE_PROFILE/WILL_REMOVE_PROFILE payloads are the bare
// profileId string. Each step independent; deletion verified
// against state, never assumed from a dispatch.
function defaultDeleteProfile(api, profileId) {
  const tried = [];
  const attempt = (label, fn) => {
    if (!profileStillPresent(api, profileId)) return;
    tried.push(label);
    try { fn(); } catch (err) { /* next mechanism */ }
  };
  const activeId = (((api.getState().settings || {}).profiles) || {})
    .activeProfileId;
  attempt('willRemoveProfile', () => {
    if (actions && typeof actions.willRemoveProfile === 'function') {
      api.store.dispatch(actions.willRemoveProfile(profileId));
    } else {
      api.store.dispatch({ type: 'WILL_REMOVE_PROFILE',
        payload: profileId });
    }
  });
  if (activeId === profileId) {
    attempt('setNextProfile', () => {
      if (actions && typeof actions.setNextProfile === 'function') {
        api.store.dispatch(actions.setNextProfile(undefined));
      } else {
        api.store.dispatch({ type: 'SET_NEXT_PROFILE',
          payload: { profileId: undefined } });
      }
    });
  }
  attempt('CLEAR_LAST_ACTIVE_PROFILE', () => {
    api.store.dispatch({ type: 'CLEAR_LAST_ACTIVE_PROFILE',
      payload: { gameId: GAME_ID } });
  });
  attempt('removeProfile', () => {
    if (actions && typeof actions.removeProfile === 'function') {
      api.store.dispatch(actions.removeProfile(profileId));
    } else {
      api.store.dispatch({ type: 'REMOVE_PROFILE',
        payload: profileId });
    }
  });
  if (profileStillPresent(api, profileId)) {
    throw new Error(`profile ${profileId} still present after `
      + `trying: ${tried.join(', ')}`);
  }
}
// Stop Vortex managing Fallout 34 (v0.6.9): profiles are already
// deleted by the uninstall order (managed status derives from
// them, and deleting the last active profile switches the active
// game away); this forgets the rest — discovery/root location,
// last-active profile, active game mode — so the game tile is
// Unmanaged with no location remembered, exactly like a fresh
// install. Every dispatch is guarded: an action this Vortex does
// not export is skipped and verification reports the leftover
// instead of assuming success.
function stopManagingFallout34(api) {
  const state = api.getState();
  const profiles = ((state.persistent || {}).profiles) || {};
  const activeId = (((state.settings || {}).profiles) || {})
    .activeProfileId;
  // Independent attempts with raw-dispatch fallbacks (v0.6.10):
  // an action creator this Vortex does not export, or one that
  // throws, must not block forgetting the rest.
  const attempt = (fn) => { try { fn(); } catch (err) { /* next */ } };
  if (activeId && profiles[activeId]
    && profiles[activeId].gameId === GAME_ID) {
    attempt(() => {
      if (actions && typeof actions.setNextProfile === 'function') {
        api.store.dispatch(actions.setNextProfile(undefined));
      } else {
        api.store.dispatch({ type: 'SET_NEXT_PROFILE',
          payload: { profileId: undefined } });
      }
    });
  }
  // clearDiscoveredGame strips path/pathSetManually; no Vortex
  // action deletes the discovery entry itself.
  attempt(() => {
    if (actions && typeof actions.clearDiscoveredGame === 'function') {
      api.store.dispatch(actions.clearDiscoveredGame(GAME_ID));
    } else {
      api.store.dispatch({ type: 'UNDISCOVER_GAME',
        payload: { id: GAME_ID } });
    }
  });
  // clearLastActiveProfile is not exported to extensions; best-effort
  // raw dispatch, verification reports it if the entry survives.
  attempt(() => {
    api.store.dispatch({
      type: 'CLEAR_LAST_ACTIVE_PROFILE', payload: { gameId: GAME_ID },
    });
  });
  // No setGameMode action exists in Vortex (source-checked
  // HEAD 87eb8e9): active game derives from the active profile,
  // so setNextProfile(undefined) + profile deletion is the
  // whole unselect mechanism.
  // Forget suggested root locations held in memory too.
  suggestedPathsCache = null;
}
function clearUninstallState(api) {
  const persistent = getPersistent(api) || {};
  const keys = [...new Set([
    ...UNINSTALL_PERSISTENT_KEYS, ...Object.keys(persistent),
  ])];
  keys.forEach((key) => {
    setPersistent(api, key, uninstallPersistentResetValue(key));
  });
  Object.keys(SETTING_DEFAULTS).forEach((key) => {
    setSetting(api, key, SETTING_DEFAULTS[key]);
  });
  // Stop managing last (purge/undeploy need the path): forget
  // discovery/root location, last-active profile and active game.
  stopManagingFallout34(api);
  setProgress(api, idleProgress());
  lastWaitingSignature = '';
  lastMissingSignature = '';
  notifiedSignatures.clear();
  invalidateHealthSnapshots();
}
function verifyUninstall(api, plan, hooks) {
  const h = hooks || {};
  const f = h.fs || nodeFs;
  const state = api.getState();
  const leftovers = [];
  const mods = (((state.persistent || {}).mods || {})[GAME_ID]) || {};
  Object.keys(mods).forEach((id) => {
    leftovers.push(`mod entry still present: ${id}`);
  });
  const downloads = (((state.persistent || {}).downloads || {})
    .files) || {};
  Object.keys(downloads).forEach((id) => {
    if (downloadGamesOf(downloads[id]).includes(GAME_ID)) {
      leftovers.push(`download still listed for Fallout 34: ${id}`);
    }
  });
  const profiles = ((state.persistent || {}).profiles) || {};
  Object.values(profiles).forEach((profile) => {
    if (profile && profile.gameId === GAME_ID) {
      leftovers.push(`profile still present: ${profile.id}`);
    }
  });
  const discovered = ((((state.settings || {}).gameMode) || {})
    .discovered || {})[GAME_ID] || {};
  if (discovered.path) {
    leftovers.push('game discovery path still set');
  }
  if (discovered.pathSetManually) {
    leftovers.push('game location still remembered as manually set');
  }
  if ((((state.settings || {}).gameMode) || {}).current
    === GAME_ID) {
    leftovers.push('Vortex still has Fallout 34 as the active '
      + 'managed game');
  }
  const activeProfileId = (((state.settings || {}).profiles) || {})
    .activeProfileId;
  if (activeProfileId
    && (plan.profileIds || []).includes(activeProfileId)) {
    leftovers.push('active profile still points at a deleted '
      + 'Fallout 34 profile');
  }
  const storedSettings = ((state.settings || {})[GAME_ID]) || {};
  ['dedicatedFo4Path', 'fo3Path', 'fnvPath', 'installerPath',
    'workFolder'].forEach((key) => {
    if (storedSettings[key]) {
      leftovers.push(`root location still remembered: ${key}`);
    }
  });
  const lastActive = ((((state.settings || {}).profiles) || {})
    .lastActiveProfile || {})[GAME_ID];
  if (lastActive) {
    leftovers.push('Vortex last-active-profile entry for Fallout 34 '
      + 'remains (no extension API clears it; harmless, overwritten '
      + 'on next setup)');
  }
  const persistent = getPersistent(api) || {};
  UNINSTALL_PERSISTENT_KEYS.forEach((key) => {
    const value = persistent[key];
    const reset = uninstallPersistentResetValue(key);
    if (JSON.stringify(value) !== JSON.stringify(reset)
      && value !== undefined) {
      leftovers.push(`extension record not cleared: ${key}`);
    }
  });
  plan.emptyDirs.forEach((item) => {
    const count = dirEntryCount(item.path, f);
    if (count > 0) {
      leftovers.push(`${item.label} not empty (${count} item(s)): `
        + item.path);
    }
  });
  plan.deletePaths.forEach((item) => {
    if (f.existsSync(item.path)) {
      leftovers.push(`${item.label} still present: ${item.path}`);
    }
  });
  if (plan.dedicatedSweep) {
    const dedicated = plan.dedicatedSweep.path;
    const dataDir = path.join(dedicated, 'Data');
    // Clean Fallout 4 copy must remain intact.
    if (!f.existsSync(path.join(dedicated, 'Fallout4.exe'))) {
      leftovers.push('dedicated folder no longer contains '
        + 'Fallout4.exe (clean Fallout 4 copy should be kept)');
    }
    if (!f.existsSync(path.join(dataDir, 'Fallout4.esm'))) {
      leftovers.push('dedicated Data no longer contains '
        + 'Fallout4.esm (clean Fallout 4 copy should be kept)');
    }
    [dedicated, dataDir].forEach((dir) => {
      let names = [];
      try { names = f.readdirSync(dir); } catch (err) { names = []; }
      names.forEach((name) => {
        if (isFallout34ArtifactName(name)) {
          leftovers.push(`Fallout 34 file left in dedicated `
            + `folder: ${path.join(dir, name)}`);
        }
        if (/^vortex\.deployment(?:\..+)?\.json$/i.test(name)) {
          try {
            const manifest = JSON.parse(f.readFileSync(
              path.join(dir, name), 'utf8'));
            if (manifest && manifest.gameId === GAME_ID) {
              leftovers.push('Fallout 34 deployment manifest left '
                + `in dedicated folder: ${path.join(dir, name)}`);
            }
          } catch (err) { /* unreadable manifest: not ours to flag */ }
        }
      });
    });
  }
  plan.sourceSweeps.forEach((sweep) => {
    let names = [];
    try { names = f.readdirSync(sweep.dataDir); } catch (err) {
      names = [];
    }
    names.forEach((name) => {
      if (name === PREREQUISITE_README
        || isFallout34PluginLine(name)
        || /^vortex\.deployment(?:\..+)?\.json$/i.test(name)) {
        // A deployment manifest for the source game itself is not
        // ours; only flag it when it names Fallout 34.
        if (/^vortex\.deployment/i.test(name)) {
          try {
            const manifest = JSON.parse(f.readFileSync(
              path.join(sweep.dataDir, name), 'utf8'));
            if (!manifest || manifest.gameId !== GAME_ID) return;
          } catch (err) { return; }
        }
        leftovers.push(`Fallout 34 file left in ${sweep.label} `
          + `Data: ${name}`);
      }
    });
  });
  const installerPath = plan.settings.installerPath;
  if (installerPath && !f.existsSync(
    path.join(installerPath, 'Fallout34Setup.exe'))) {
    leftovers.push('installer Fallout34Setup.exe not found where it '
      + 'was (it should have been kept)');
  }
  return leftovers;
}
async function executeUninstallPlan(api, plan, hooks) {
  const h = hooks || {};
  const logger = h.logger || null;
  const done = [];
  const failures = [];
  // Every result line goes to the Downloads uninstall log as it
  // happens (synchronous append), not only at the end.
  const recordDone = (message) => {
    done.push(message);
    if (logger) logger.done(message);
  };
  const recordFailure = (message) => {
    failures.push(message);
    if (logger) logger.failure(message);
  };
  const finish = (leftovers) => {
    if (logger) {
      (leftovers || []).forEach((line) => logger.leftover(line));
      logger.finish({ done, failures, leftovers: leftovers || [] });
    }
    return { done, failures, leftovers: leftovers || [],
      logPath: logger ? logger.path : '',
      logError: logger && logger.error
        ? String(logger.error.message || logger.error) : '' };
  };
  if (logger) logger.plan(plan);
  if (plan.blockers && plan.blockers.length) {
    plan.blockers.forEach((b) => recordFailure(b));
    return finish([]);
  }
  if (resetInProgress) {
    recordFailure('Another reset/uninstall is already running.');
    return finish([]);
  }
  if (pipelinePromise || installerRunning) {
    recordFailure('Conversion is running; uninstall refused.');
    return finish([]);
  }
  resetInProgress = true;
  try {
    // Evidence before anything is deleted.
    const evidence = h.evidence
      || prerequisiteSweepEvidence(describeMods(api));
    const dedicatedEvidence = h.dedicatedEvidence
      || (plan.dedicatedSweep
        ? captureDedicatedDeploymentEvidence(
          plan.dedicatedSweep.path, plan.staging)
        : []);
    if (logger) logger.log('STEP', 'Purging deployed mods');
    const purgeErr = await purgeModsAndWait(api, h);
    if (purgeErr) {
      recordFailure(`Purge failed, uninstall aborted before `
        + `deleting anything: ${purgeErr.message || purgeErr}`);
      return finish([]);
    }
    recordDone('Purged deployed mods through Vortex.');
    for (const sweep of plan.sourceSweeps) {
      try {
        const removed = h.sweepSource
          ? await h.sweepSource(sweep, evidence)
          : sweepSourceData(sweep, evidence, plan.staging);
        recordDone(`Swept ${removed.length} Fallout 34 file(s) from `
          + `${sweep.label} Data.`);
      } catch (err) {
        recordFailure(`Sweep ${sweep.label} Data: ${err.message}`);
      }
    }
    if (logger) logger.log('STEP', `Removing ${plan.modIds.length} mod entr${plan.modIds.length === 1 ? 'y' : 'ies'}: ${plan.modIds.join(', ')}`);
    try {
      const err = h.removeMods
        ? await h.removeMods(api, plan.modIds)
        : await defaultRemoveMods(api, plan.modIds);
      if (err) {
        recordFailure(`Remove mod entries: ${err.message || err} `
          + '(state removal + staging sweep applied)');
      }
      recordDone(`Removed ${plan.modIds.length} mod entr`
        + `${plan.modIds.length === 1 ? 'y' : 'ies'}.`);
    } catch (err) {
      recordFailure(`Remove mod entries: ${err.message}`);
    }
    if (logger) logger.log('STEP', `Removing ${plan.deleteDownloads.length} download(s), unlinking ${plan.unlinkDownloads.length} shared download(s)`);
    for (const dl of plan.deleteDownloads) {
      try {
        if (h.removeDownload) await h.removeDownload(api, dl);
        else await defaultRemoveDownload(api, dl);
      } catch (err) {
        recordFailure(`Remove download ${dl.id}: ${err.message}`);
      }
    }
    if (plan.deleteDownloads.length) {
      recordDone(`Removed ${plan.deleteDownloads.length} download `
        + 'record(s) and archive(s).');
    }
    for (const dl of plan.unlinkDownloads) {
      try {
        if (h.unlinkDownload) await h.unlinkDownload(api, dl);
        else await defaultUnlinkDownload(api, dl);
      } catch (err) {
        recordFailure(`Unlink download ${dl.id}: ${err.message}`);
      }
    }
    if (plan.unlinkDownloads.length) {
      recordDone(`Removed Fallout 34 listing from `
        + `${plan.unlinkDownloads.length} shared download(s); `
        + 'archives kept for their other game.');
    }
    if (logger) logger.log('STEP', `Deleting ${plan.profileIds.length} profile(s): ${plan.profileIds.join(', ')}`);
    for (const profileId of plan.profileIds) {
      try {
        if (h.deleteProfile) await h.deleteProfile(api, profileId);
        else defaultDeleteProfile(api, profileId);
      } catch (err) {
        recordFailure(`Delete profile ${profileId}: ${err.message}`);
      }
    }
    if (plan.profileIds.length) {
      recordDone(`Deleted ${plan.profileIds.length} Fallout 34 `
        + 'profile(s).');
    }
    // Shared plugin lists: strip Fallout 34 lines, keep the files.
    try {
      const strip = h.stripPluginFiles || (() => {
        let removed = 0;
        [pluginsTxtPath(api), loadOrderTxtPath(api)].forEach(
          (target) => {
            let content = '';
            try {
              content = nodeFs.readFileSync(target, 'utf8');
            } catch (err) { return; }
            const result = stripFallout34PluginLines(content);
            if (result.removed) {
              nodeFs.writeFileSync(target, result.content);
              removed += result.removed;
            }
          });
        return removed;
      });
      const removedLines = await strip(api);
      recordDone(`Removed ${removedLines} Fallout 34 line(s) from `
        + 'shared plugins.txt/loadorder.txt.');
    } catch (err) {
      recordFailure(`Strip shared plugin lists: ${err.message}`);
    }
    // Disk pass, run twice (v0.6.10): mod/profile removal and the
    // profile switch it triggers can recreate holding/user-data
    // folders after the first pass, and locked/read-only trees
    // need the robust delete. Second pass is idempotent.
    const diskPass = async (label) => {
      for (const sweep of plan.sourceSweeps) {
        try {
          if (h.sweepSource) await h.sweepSource(sweep, evidence);
          else sweepSourceData(sweep, evidence, plan.staging);
        } catch (err) {
          recordFailure(`Sweep ${sweep.label} Data (${label}): `
            + err.message);
        }
      }
      for (const item of plan.deletePaths) {
        try {
          if (h.deletePath) await h.deletePath(item);
          else if (!removePathRobust(item.path)) {
            throw new Error('still present after robust delete');
          }
          if (label === 'first') recordDone(`Deleted ${item.label}.`);
        } catch (err) {
          recordFailure(`Delete ${item.label} (${item.path}): `
            + err.message);
        }
      }
      for (const item of plan.emptyDirs) {
        try {
          const removed = h.emptyDir
            ? await h.emptyDir(item) : emptyDirContents(item.path);
          if (label === 'first') {
            recordDone(`Emptied ${item.label} (${removed} item(s)): `
              + item.path);
          }
        } catch (err) {
          recordFailure(`Empty ${item.label} (${item.path}): `
            + err.message);
        }
      }
      if (plan.dedicatedSweep) {
        try {
          const removed = h.sweepDedicated
            ? await h.sweepDedicated(plan.dedicatedSweep,
              dedicatedEvidence)
            : sweepDedicatedFolder(plan.dedicatedSweep.path,
              plan.staging, dedicatedEvidence);
          if (label === 'first') {
            recordDone(`Swept ${removed.length} Fallout 34 file(s) `
              + 'from the dedicated folder; clean Fallout 4 copy '
              + 'kept.');
          }
        } catch (err) {
          recordFailure(`Sweep dedicated folder: ${err.message}`);
        }
      }
    };
    if (logger) logger.log('STEP', 'Disk pass (first)');
    await diskPass('first');
    // Let Vortex's async profile switch / event handlers settle,
    // then sweep anything they recreated.
    const settle = h.settle
      || (() => new Promise((resolve) => setTimeout(resolve, 500)));
    await settle();
    if (logger) logger.log('STEP', 'Disk pass (second)');
    await diskPass('second');
    // Roots/discovery are forgotten only once everything else is
    // clean (v0.6.10): clearing them on a partial uninstall left
    // no way to re-run and finish the job.
    const stateClearLeftover = (line) => /discovery path|manually set|active managed game|deleted Fallout 34 profile|root location still remembered|last-active-profile|extension record not cleared/
      .test(line);
    let leftovers = h.verify
      ? await h.verify(api, plan) : verifyUninstall(api, plan, h);
    if (logger) logger.log('VERIFY', `${leftovers.length} leftover(s) before clearing state`);
    const blocking = leftovers.filter(
      (line) => !stateClearLeftover(line));
    if (blocking.length) {
      recordFailure('Uninstall incomplete; root locations kept so '
        + 'Uninstall can be run again to finish. Leftovers: '
        + blocking.join('; '));
      return finish(leftovers);
    }
    try {
      if (h.clearState) await h.clearState(api);
      else clearUninstallState(api);
      recordDone('Cleared extension settings (root locations '
        + 'forgotten) and records; Vortex stopped managing '
        + 'Fallout 34.');
    } catch (err) {
      recordFailure(`Clear extension state: ${err.message}`);
    }
    await settle();
    leftovers = h.verify
      ? await h.verify(api, plan) : verifyUninstall(api, plan, h);
    if (logger) logger.log('VERIFY', `${leftovers.length} leftover(s) after clearing state`);
    if (leftovers.length) {
      // State removal may have been undone by the profile switch
      // settling late: retry profiles + stop-managing + disk once.
      for (const profileId of plan.profileIds) {
        try {
          if (h.deleteProfile) await h.deleteProfile(api, profileId);
          else if (profileStillPresent(api, profileId)) {
            defaultDeleteProfile(api, profileId);
          }
        } catch (err) {
          recordFailure(`Delete profile ${profileId} (retry): `
            + err.message);
        }
      }
      try {
        if (h.clearState) await h.clearState(api);
        else clearUninstallState(api);
      } catch (err) {
        recordFailure(`Clear extension state (retry): ${err.message}`);
      }
      await diskPass('retry');
      leftovers = h.verify
        ? await h.verify(api, plan) : verifyUninstall(api, plan, h);
    }
    if (!leftovers.length) {
      uninstallCompleted = true;
      recordDone('Verification clean: Vortex no longer manages '
        + 'Fallout 34, no Fallout 34 mods, downloads, profiles, '
        + 'records, root locations or files remain; installer '
        + 'and clean Fallout 4 copy kept.');
    }
    return finish(leftovers);
  } finally {
    resetInProgress = false;
  }
}
function currentUninstallPlan(api) {
  const settings = getSettings(api);
  const state = api.getState();
  const mods = (((state.persistent || {}).mods || {})[GAME_ID]) || {};
  const downloads = (((state.persistent || {}).downloads || {})
    .files) || {};
  const profiles = Object.values(
    ((state.persistent || {}).profiles) || {});
  const discovered = (((state.settings || {}).gameMode) || {})
    .discovered || {};
  const dedicated = settings.dedicatedFo4Path || '';
  let dedicatedEvidence = { hasExe: false, hasEsm: false, empty: false };
  if (dedicated) {
    dedicatedEvidence = {
      hasExe: nodeFs.existsSync(path.join(dedicated, 'Fallout4.exe')),
      hasEsm: nodeFs.existsSync(
        path.join(dedicated, 'Data', 'Fallout4.esm')),
      empty: dirEntryCount(dedicated) === 0
        && nodeFs.existsSync(dedicated),
    };
  }
  const target = pluginsTxtPath(api);
  let backups = [];
  try {
    backups = nodeFs.readdirSync(path.dirname(target))
      .filter((name) => name.startsWith('plugins.txt.fallout34-backup'))
      .map((name) => path.join(path.dirname(target), name));
  } catch (err) { backups = []; }
  let downloadsPath = '';
  try {
    downloadsPath = selectors.downloadPathForGame(state, GAME_ID) || '';
  } catch (err) { downloadsPath = ''; }
  return buildUninstallPlan({
    settings,
    stagingPath: stagingPath(api),
    downloadsPath,
    holdingRoot: holdingRoot(api),
    userDataDir: vortexUserDataDir(),
    mainFo4Path: (discovered.fallout4 || {}).path || '',
    dedicatedEvidence,
    mods: Object.keys(mods).map((id) => ({ id, ...mods[id] })),
    downloads,
    profiles,
    pluginsBackups: backups,
  });
}
async function showUninstallDialog(api) {
  const plan = currentUninstallPlan(api);
  const title = 'Uninstall Fallout 34?';
  if (plan.blockers.length) {
    const logger = createUninstallLogger();
    logger.plan(plan);
    logger.finish({ failures: plan.blockers, leftovers: [] });
    await api.showDialog('error', title, {
      text: ['Uninstall refused:', '',
        ...plan.blockers.map((b) => `• ${b}`),
        ...(logger.path
          ? ['', `Log saved to ${logger.path}`] : [])].join('\n'),
    }, [{ label: 'Close' }]);
    return null;
  }
  const text = [
    'This deletes every Fallout 34 trace except the installer '
      + 'and this extension. It cannot be undone.',
    '',
    ...plan.actions.map((action) => `• ${action}`),
    '',
    `Kept: ${plan.keep.join('; ')}.`,
  ].join('\n');
  const result = await api.showDialog('question', title, {
    text,
    checkboxes: [{
      id: 'understand', value: false,
      text: 'I understand this deletes all Fallout 34 mods, '
        + 'downloads and profiles, and sweeps Fallout 34 files out '
        + 'of the dedicated folder (the clean Fallout 4 copy and '
        + 'the installer are kept)',
    }],
  }, [{ label: 'Cancel' }, { label: 'Uninstall everything' }]);
  if (!result || result.action !== 'Uninstall everything') return null;
  if (!result.input || !result.input.understand) {
    api.sendNotification({
      id: 'fallout34-uninstall-aborted', type: 'info',
      title: 'Uninstall cancelled',
      message: 'Confirmation box was not ticked; nothing deleted.',
    });
    return null;
  }
  // One log file in the user's Downloads folder for this
  // uninstall, appended as each step completes.
  const logger = createUninstallLogger();
  const outcome = await executeUninstallPlan(api, plan, { logger });
  const problems = [...outcome.failures, ...outcome.leftovers];
  const report = [
    ...outcome.done.map((line) => `• ${line}`),
    ...(problems.length
      ? ['', 'Problems / leftovers:',
        ...problems.map((line) => `• ${line}`)]
      : []),
    '',
    ...(outcome.logPath
      ? [`Log saved to ${outcome.logPath}`, '']
      : outcome.logError
        ? [`Uninstall log could not be written: ${outcome.logError}`, '']
        : []),
    'Kept: clean Fallout 4 copy in the dedicated folder, '
      + 'installer folder, this extension, main Fallout 4, '
      + 'Fallout 3, New Vegas, shared saves/config.',
    'Vortex no longer manages Fallout 34 and has forgotten its '
      + 'root locations. To set up again: manage Fallout 34 in '
      + 'Vortex again, set the paths (the dedicated folder '
      + 'already holds a clean Fallout 4 copy), and install the '
      + 'Prerequisites collection.',
  ].join('\n');
  log(problems.length ? 'warn' : 'info',
    'fallout34: full uninstall finished', outcome);
  api.sendNotification({
    id: 'fallout34-uninstall-complete',
    type: problems.length ? 'warning' : 'success',
    title: problems.length
      ? 'Uninstall finished with leftovers' : 'Fallout 34 uninstalled',
    message: problems.length
      ? `${problems.length} problem(s) — see the report.`
      : 'All traces removed; installer and clean Fallout 4 kept.',
  });
  await api.showDialog(problems.length ? 'warning' : 'info',
    'Fallout 34 uninstall report', { text: report },
    [{ label: 'Close' }]);
  return outcome;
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
// v0.6.20: selected optional mods whose download record is
// paused (the free-user prompt was skipped in an earlier
// session) wedge Vortex's InstallDriver: reconstruct marks
// the session member 'downloading', driveSelectedOptionals
// only drives 'pending' members and the optional phase only
// admits 'downloaded' ones, so Install optional mods loops
// the popup forever (live AE setup). Required mods do not
// wedge because the required gather resumes paused records
// itself. Resume the paused record (allowInstall:false, the
// same call InstallManager makes for required mods) so the
// download finishes and Vortex queues the optional phase.
function pausedSelectedOptionalDownloads(rules, downloads, mods) {
  const out = [];
  (rules || []).forEach((rule) => {
    if (!rule || rule.type !== 'recommends'
      || rule.ignored !== false || !rule.reference) return;
    if (rule.reference.id && mods && mods[rule.reference.id]) return;
    Object.keys(downloads || {}).forEach((dlId) => {
      const dl = downloads[dlId];
      if (!dl || dl.state !== 'paused') return;
      const info = dl.modInfo || {};
      const nexus = info.nexus || {};
      const ids = [info.modId, nexus.modId, info.ids && info.ids.modId];
      const fileIds = [info.fileId, nexus.fileId,
        info.ids && info.ids.fileId];
      const tagMatch = rule.reference.tag
        && dl.referenceTag === rule.reference.tag;
      const repo = rule.reference.repo || {};
      const refModId = rule.reference.modId ?? repo.modId;
      const refFileId = rule.reference.fileId ?? repo.fileId;
      const idMatch = refModId !== undefined
        && refFileId !== undefined
        && ids.some((v) => String(v) === String(refModId))
        && fileIds.some(
          (v) => String(v) === String(refFileId));
      if (tagMatch || idMatch) out.push(dlId);
    });
  });
  return [...new Set(out)];
}
const resumedOptionalDownloadIds = new Set();
// v0.6.23 native optional pass. Source-verified Vortex
// 2.10.1 (tag 0514276) + the live .6.22 log:
// installRecommended() itself selects the recommends rules
// (durable ignored:false) and resyncs session members to
// pending -- that part always worked; session rule copies
// staying ignored:true and recommendationsArg:false are
// native and harmless (install-dependencies' 4th argument is
// "silent", and will-install-dependencies always reports
// false for that pass). The gather in installDependenciesImpl
// only ever gathers "requires" rules; selected optionals are
// normally driven by the completion poll
// (driveSelectedOptionals). But when every required mod is
// already installed, the unfulfilled list is empty, no phase
// state is created, and the poll resolves immediately
// ("Phase state cleared, all phases considered complete" in
// the live log) before driving anything -- a native dead end
// for exactly the Resume-after-required-complete case. Give
// the work back to Vortex's own recommendations gather
// instead of inventing selection machinery: cancel that
// empty pass and emit install-from-dependencies with the
// selected recommends rules and recommended=true, the same
// native call the Collections UI uses for optionals
// (CollectionList.installManually). Silent, no extra dialog;
// downloads/installs/enabling/session writes are all Vortex.
// Only at the popup boundary: review reached, required all
// installed+enabled (otherwise the native poll has work and
// drives optionals itself), selected optionals still pending.
// Never on Resume, never on No Thanks (no pass starts).
const optionalSelectionLogSignatures = {};
let optionalReviewState = {
  sessionId: '', collectionId: '', reviewReady: false,
  repairAttemptedKey: '', ownRerunDepth: 0,
};
function optionalRuleName(rule) {
  const ref = (rule && rule.reference) || {};
  return ref.description || ref.logicalFileName || ref.tag || '';
}
function optionalSelectionSnapshot(rules, session) {
  const sessionMods = (session && session.mods) || {};
  const byTag = {};
  Object.values(sessionMods).forEach((info) => {
    const tag = info && info.rule && info.rule.reference
      && info.rule.reference.tag;
    if (tag) byTag[tag] = info;
  });
  return (rules || [])
    .filter((rule) => rule && rule.type === 'recommends')
    .map((rule) => {
      const tag = (rule.reference && rule.reference.tag) || '';
      const info = byTag[tag];
      return {
        name: optionalRuleName(rule),
        tag,
        ignored: rule.ignored === undefined ? null : !!rule.ignored,
        sessionStatus: info ? info.status : null,
        sessionIgnored: info && info.rule
          ? (info.rule.ignored === undefined
            ? null : !!info.rule.ignored)
          : null,
      };
    });
}
function collectionSession(api) {
  try {
    const session = (((api.getState().session || {}).collections
      || {}).activeSession) || null;
    return session && session.gameId === GAME_ID ? session : null;
  } catch (err) { return null; }
}
function logOptionalSelection(api, stage, extra) {
  try {
    const state = api.getState();
    const mods = ((state.persistent || {}).mods || {})[GAME_ID] || {};
    const collection = mods[COLLECTION_MOD_ID];
    if (!collection) return null;
    const session = collectionSession(api);
    const selection = optionalSelectionSnapshot(
      collection.rules || [], session);
    const signature = JSON.stringify({
      stage, selection,
      sessionId: session && session.sessionId,
      reviewReady: optionalReviewState.reviewReady,
      extra: extra || null,
    });
    if (optionalSelectionLogSignatures[stage] === signature) {
      return selection;
    }
    optionalSelectionLogSignatures[stage] = signature;
    log('info', 'fallout34: optional selection diagnostic', {
      stage,
      sessionId: session ? session.sessionId : null,
      reviewReady: optionalReviewState.reviewReady,
      selection,
      ...(extra || {}),
    });
    return selection;
  } catch (err) {
    log('warn', 'fallout34: optional selection diagnostic failed', err);
    return null;
  }
}
function sessionRequiredSettled(session) {
  if (!session || !session.mods) return false;
  const required = Object.values(session.mods)
    .filter((info) => info && info.type === 'requires');
  return required.length > 0 && required.every((info) =>
    ['installed', 'failed', 'ignored'].includes(info.status));
}
// True only when the native required pass will gather zero
// unfulfilled dependencies: every required member installed
// and enabled in the session profile. Anything else gives
// Vortex's phase engine real work, and its completion poll
// drives selected optionals natively -- do not interfere.
function sessionRequiredAllInstalledEnabled(api, session) {
  if (!session || !session.mods) return false;
  const required = Object.values(session.mods)
    .filter((info) => info && info.type === 'requires');
  if (!required.length) return false;
  const profile = (((api.getState().persistent || {}).profiles
    || {})[session.profileId]) || {};
  const modState = profile.modState || {};
  return required.every((info) => info.status === 'installed'
    && info.modId
    && !!(modState[info.modId] && modState[info.modId].enabled));
}
function decisionTagsKey(tags) {
  return (tags || []).slice().sort().join(',');
}
// Pure decision, harness-simulated with the exact .6.22
// logged state: durable recommends ignored:false, session
// status pending, session rule ignored:true,
// recommendationsArg:false, required all installed.
function optionalRepairDecision(input) {
  const inp = input || {};
  const installed = new Set(inp.installedTags || []);
  const selection = inp.selection || [];
  const selectedPending = selection.filter((entry) =>
    entry.ignored === false
    && ['pending', 'downloading', 'ignored']
      .includes(entry.sessionStatus)
    && !installed.has(entry.tag));
  const base = {
    repair: false,
    selectedPendingTags: selectedPending.map((e) => e.tag),
  };
  if (inp.ownRerun) return { ...base, reason: 'own-rerun' };
  if (!inp.reviewReady) {
    return { ...base, reason: 'review-not-reached' };
  }
  if (!inp.nativePass) return { ...base, reason: 'no-native-pass' };
  if (!selectedPending.length) {
    return { ...base, reason: 'no-selected-pending-optionals' };
  }
  if (!inp.requiredAllInstalledEnabled) {
    return { ...base, reason: 'native-poll-will-drive' };
  }
  if (inp.alreadyAttempted) {
    return { ...base, reason: 'already-attempted' };
  }
  return { ...base, repair: true,
    reason: 'empty-required-pass-native-recommendations' };
}
// v0.6.24 pre-popup guard. Live .6.23 log: registration
// reset every recommends rule to ignored:true, yet by the
// Resume dependency pass all seven were already selected
// (durable ignored:false, session pending, review not
// reached), so Vortex's completion poll drove their
// download prompts during the required phase, before the
// collection-complete popup. Skipping them reset the
// selection and the popup click then worked (the .6.23
// native hand-off, first live success -- do not regress
// it). Whatever re-selects them between registration and
// Resume, the required pass is the last boundary before
// the poll can drive them: will-install-dependencies fires
// after rule filtering but before the gather/poll, and
// driveSelectedOptionals only drives recommends rules that
// are not ignored (selectedOptionalRules: ignored !== true,
// so undecided counts as selected too) with session status
// pending. So at a pre-review required pass, deselect any
// selected pending recommends (durable ignored:true, the
// same state InstallDriver defaults fresh optionals to,
// plus session status ignored so they stay terminal) and
// let the required gather proceed untouched. The native
// popup still lists every uninstalled recommends rule and
// Install optional mods re-selects them; review-ready
// passes (the popup click), our own rerun, and native
// recommendations passes (manual optional install) are
// never touched.
function preReviewOptionalDeselectDecision(input) {
  const inp = input || {};
  const installed = new Set(inp.installedTags || []);
  const selectedPending = (inp.selection || []).filter((entry) =>
    entry.ignored !== true
    && ['pending', 'downloading'].includes(entry.sessionStatus)
    && !installed.has(entry.tag));
  const base = {
    deselect: false,
    selectedPendingTags: selectedPending.map((e) => e.tag),
  };
  if (inp.ownRerun) return { ...base, reason: 'own-rerun' };
  if (inp.reviewReady) return { ...base, reason: 'review-reached' };
  if (inp.recommendationsArg) {
    return { ...base, reason: 'recommendations-pass' };
  }
  if (!selectedPending.length) {
    return { ...base, reason: 'no-selected-pending-optionals' };
  }
  return { ...base, deselect: true,
    reason: 'hold-optionals-for-popup' };
}
function installedCollectionTags(api, session) {
  const tags = new Set();
  Object.values((session && session.mods) || {}).forEach((info) => {
    if (info && info.status === 'installed'
      && info.rule && info.rule.reference && info.rule.reference.tag) {
      tags.add(info.rule.reference.tag);
    }
  });
  const mods = (((api.getState().persistent || {}).mods || {})
    [GAME_ID]) || {};
  Object.values(mods).forEach((mod) => {
    const list = ((mod && mod.attributes) || {}).referenceTags || [];
    list.forEach((tag) => tags.add(tag));
  });
  return [...tags];
}
// Returns true when the empty native pass was cancelled and
// Vortex's own recommendations gather was emitted instead.
function repairOptionalSelectionAtPopup(api, args) {
  const a = args || {};
  const state = api.getState();
  const mods = ((state.persistent || {}).mods || {})[GAME_ID] || {};
  const collection = mods[COLLECTION_MOD_ID];
  if (!collection) return false;
  const session = collectionSession(api);
  const sessionId = session ? session.sessionId : '';
  const reviewReady = optionalReviewState.reviewReady
    && optionalReviewState.collectionId === COLLECTION_MOD_ID
    && (!optionalReviewState.sessionId
      || optionalReviewState.sessionId === sessionId);
  const selection = optionalSelectionSnapshot(
    collection.rules || [], session);
  const installedTags = installedCollectionTags(api, session);
  // v0.6.24: hold selected optionals for the popup when a
  // required pass starts before review (see
  // preReviewOptionalDeselectDecision). Deselect only; the
  // required pass itself is never cancelled or altered.
  const holdDecision = preReviewOptionalDeselectDecision({
    reviewReady,
    ownRerun: optionalReviewState.ownRerunDepth > 0,
    recommendationsArg: !!a.recommendations,
    selection,
    installedTags,
  });
  if (holdDecision.deselect) {
    const heldRules = (collection.rules || []).filter((rule) =>
      rule && rule.type === 'recommends'
      && holdDecision.selectedPendingTags.includes(
        (rule.reference && rule.reference.tag) || ''));
    heldRules.forEach((rule) => {
      const deselected = { ...rule, ignored: true };
      dispatchVortexAction(api, 'addModRule', 'ADD_MOD_RULE',
        { gameId: GAME_ID, modId: COLLECTION_MOD_ID,
          rule: deselected },
        [GAME_ID, COLLECTION_MOD_ID, deselected]);
    });
    if (session && session.mods) {
      Object.entries(session.mods).forEach(([ruleId, info]) => {
        const tag = info && info.rule && info.rule.reference
          && info.rule.reference.tag;
        if (tag && holdDecision.selectedPendingTags.includes(tag)
          && ['pending', 'downloading'].includes(info.status)) {
          dispatchVortexAction(api, 'updateModStatus',
            'COLLECTION_UPDATE_MOD_STATUS',
            { sessionId, ruleId, status: 'ignored' },
            [sessionId, ruleId, 'ignored']);
        }
      });
    }
    log('info', 'fallout34: holding recommended mods for the '
      + 'collection-complete popup', {
      held: heldRules.map(optionalRuleName),
    });
  }
  const decision = optionalRepairDecision({
    reviewReady,
    nativePass: true,
    ownRerun: optionalReviewState.ownRerunDepth > 0,
    selection,
    installedTags,
    requiredAllInstalledEnabled:
      sessionRequiredAllInstalledEnabled(api, session),
    alreadyAttempted: !!sessionId
      && optionalReviewState.repairAttemptedKey
        === `${sessionId}:${decisionTagsKey(
          selection.filter((e) => e.ignored === false)
            .map((e) => e.tag))}`,
  });
  logOptionalSelection(api, 'recommendations-pass', {
    recommendationsArg: a.recommendations === undefined
      ? null : !!a.recommendations,
    repairDecision: decision,
    preReviewHoldDecision: holdDecision,
  });
  if (!decision.repair) return false;
  const selectedRules = (collection.rules || []).filter((rule) =>
    rule && rule.type === 'recommends'
    && decision.selectedPendingTags.includes(
      (rule.reference && rule.reference.tag) || ''));
  optionalReviewState.repairAttemptedKey =
    `${sessionId}:${decisionTagsKey(decision.selectedPendingTags)}`;
  log('info', 'fallout34: handing selected optional mods to '
    + 'native Vortex recommendations install', {
    selected: selectedRules.map(optionalRuleName),
  });
  if (typeof a.onCancel === 'function') a.onCancel();
  const profileId = a.profileId
    || (session && session.profileId)
    || currentFallout34ProfileId(api);
  optionalReviewState.ownRerunDepth += 1;
  const done = () => {
    optionalReviewState.ownRerunDepth -= 1;
    logOptionalSelection(api, 'after-repair');
  };
  try {
    // Native onAsync handler (InstallManager): filters the
    // rules against the collection's live rules by equality,
    // so pass the live rule objects themselves. No timeout:
    // free-user download prompts legitimately wait on the user.
    const result = typeof api.emitAndAwait === 'function'
      ? api.emitAndAwait('install-from-dependencies',
        COLLECTION_MOD_ID, selectedRules, true, profileId)
      : null;
    if (result && typeof result.then === 'function') {
      result.then(done, (err) => {
        log('warn', 'fallout34: native optional install failed', err);
        done();
      });
    } else {
      done();
    }
  } catch (err) {
    log('warn', 'fallout34: native optional install failed', err);
    done();
  }
  return true;
}
function noteCollectionDependencyPass(api, first, modId,
  recommendations, onCancel) {
  if (modId !== COLLECTION_MOD_ID) return false;
  // Vortex emits (gameId, modId, recommendations, onCancel);
  // some listeners name the first arg profileId. Accept either.
  const profileId = first && first !== GAME_ID ? first : '';
  return repairOptionalSelectionAtPopup(api, {
    profileId, recommendations, onCancel,
  });
}
function noteCollectionDependenciesDone(api, gameId, modId) {
  if (gameId !== GAME_ID || modId !== COLLECTION_MOD_ID) return;
  const session = collectionSession(api);
  if (sessionRequiredSettled(session)) {
    const wasReady = optionalReviewState.reviewReady
      && optionalReviewState.sessionId === session.sessionId;
    optionalReviewState = {
      ...optionalReviewState,
      sessionId: session.sessionId,
      collectionId: COLLECTION_MOD_ID,
      reviewReady: true,
      repairAttemptedKey: wasReady
        ? optionalReviewState.repairAttemptedKey : '',
    };
    logOptionalSelection(api, 'required-complete');
  }
}
function noteCollectionInstallClosed(api, gameId, modId) {
  if (gameId !== GAME_ID || modId !== COLLECTION_MOD_ID) return;
  logOptionalSelection(api, 'install-closed');
  optionalReviewState = {
    sessionId: '', collectionId: '', reviewReady: false,
    repairAttemptedKey: '', ownRerunDepth: 0,
  };
}
function resetOptionalReviewStateForTest() {
  optionalReviewState = {
    sessionId: '', collectionId: '', reviewReady: false,
    repairAttemptedKey: '', ownRerunDepth: 0,
  };
  Object.keys(optionalSelectionLogSignatures)
    .forEach((key) => delete optionalSelectionLogSignatures[key]);
}

function resumePausedSelectedOptionals(api) {
  try {
    const state = api.getState() || {};
    const mods = (((state.persistent || {}).mods || {})[GAME_ID]) || {};
    const collection = Object.values(mods).find((mod) => mod
      && mod.type === 'collection'
      && mod.attributes && mod.attributes.f34Collection);
    if (!collection) return [];
    const downloads = ((state.persistent || {}).downloads || {})
      .files || {};
    const paused = pausedSelectedOptionalDownloads(
      collection.rules || [], downloads, mods);
    [...resumedOptionalDownloadIds].forEach((dlId) => {
      if (!paused.includes(dlId)) {
        resumedOptionalDownloadIds.delete(dlId);
      }
    });
    const resumed = [];
    paused.forEach((dlId) => {
      if (resumedOptionalDownloadIds.has(dlId)) return;
      resumedOptionalDownloadIds.add(dlId);
      resumed.push(dlId);
      log('info', 'fallout34: resuming paused optional download',
        { dlId });
      api.events.emit('resume-download', dlId, (err) => {
        if (err) {
          resumedOptionalDownloadIds.delete(dlId);
          log('warn', 'fallout34: optional download resume failed',
            { dlId, err });
        }
      }, { allowInstall: false });
    });
    return resumed;
  } catch (err) {
    log('warn', 'fallout34: optional download resume check failed',
      err);
    return [];
  }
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
  resumePausedSelectedOptionals(api);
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
        title: 'Download finished',
        group: 'download-finished',
        message: cleanDownloadName(dl),
        actions: [{
          title: 'Import into Fallout 34',
          action: (dismiss) => {
            dismiss();
            importOne(api, { dlId: downloadId, dl }).catch((err) => {
              log('error', 'fallout34: import failed', err);
              api.sendNotification({
                id: `fallout34-import-failed-${downloadId}`,
                type: 'error', title: 'Import failed',
                message: cleanDownloadName(dl),
              });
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
      title: 'Installing into Fallout 34',
      group: 'download-finished',
      message: cleanDownloadName(dl),
    });
    return 'routed-auto';
  }
  // Automation install off: no race. Move + install ourselves.
  importOne(api, { dlId: downloadId, dl }).then(() => {
    api.sendNotification({
      id: `fallout34-routed-${downloadId}`, type: 'success',
      title: 'Installing into Fallout 34',
      group: 'download-finished',
      message: cleanDownloadName(dl),
    });
  }).catch((err) => {
    log('error', 'fallout34: download routing failed', err);
    api.sendNotification({
      id: `fallout34-routed-failed-${downloadId}`,
      type: 'error', title: 'Import failed',
      message: cleanDownloadName(dl),
    });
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
          + 'prerequisite nesting', { modId: desc.id,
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
      // Required source mod: nest in staging, never convert.
      const requiredSource = requiredSourceModForMod(mod);
      if (requiredSource) {
        if (mod.type !== requiredSource.modType
          && actions && typeof actions.setModType === 'function') {
          api.store.dispatch(actions.setModType(
            GAME_ID, id, requiredSource.modType));
          assigned.push(id);
          log('info', 'fallout34: required source mod typed for '
            + 'prerequisite nesting', { modId: id,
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
      if (records[id] && records[id].complete === true
        && records[id].exitCode === 0) return; // complete conversion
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
  if (gameId === GAME_ID) stampCollectionMemberIdentity(api);
  stampOriginOnInstall(api, gameId, archiveId);
  assignPendingTypeOnInstall(api, gameId, archiveId);
  // v0.5.10: fresh prerequisite install nests under Source Files
  // right away (identification still sees the just-installed root
  // plugins), before Vortex's post-install auto-deploy can deploy
  // anything loose. Reinstall/update lands at root over the old
  // nest and re-nests the same way.
  if (gameId === GAME_ID) {
    try {
      const settings = getSettings(api);
      const described = describeMods(api, null, { fresh: true })
        .filter((desc) => !archiveId
          || (desc.mod && desc.mod.archiveId === archiveId));
      assignSourceModTypes(api, described);
      nestPrerequisiteSourceFiles(api, described, settings);
      ensurePrerequisiteReadmes(described);
    } catch (err) {
      log('warn', 'fallout34: prerequisite nesting failed', err);
    }
  }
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
      message: 'No downloads to import.',
    });
    return;
  }
  const listing = candidates
    .map(({ dl }) => `• ${cleanDownloadName(dl)}`).join('\n');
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
      failures.push(cleanDownloadName(candidate.dl));
    }
  }
  api.sendNotification({
    id: 'fallout34-import-done',
    type: failures.length ? 'warning' : 'success',
    title: failures.length ? 'Import finished with errors' : 'Import finished',
    message: failures.length
      ? `Imported ${ok}/${candidates.length}. Failed: `
        + shortNameList(failures)
      : `Imported ${ok}/${candidates.length}.`,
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
    fixTarget: e.fixTarget || '',
    extraUrl: e.extraUrl || '', extraLabel: e.extraLabel || '',
    runtimeLabel: e.runtimeLabel || '',
  }));
}
// Catalog row button decision (v0.6.25). Pure, harness-tested:
// Patch not applied (fixTarget optional-components) opens the
// Optional components subsection on this tab; Install and other
// Fix states keep the external mod-page link; Present, no button.
function catalogRowAction(row) {
  if (!row || row.status === 'Present') return null;
  if (row.fixTarget === 'optional-components') {
    return { label: 'Fix', target: 'optional-components', url: '' };
  }
  if (!row.url) return null;
  return {
    label: row.status === 'Optional' ? 'Install' : 'Fix',
    target: 'external', url: row.url,
  };
}
// Tab organisation (v0.3.41): one home for prerequisites on the
// Fallout 34 tab, split into collapsible subsections so the page
// stays clean as catalogs grow. Pure helpers, harness-tested.
// Collapsed subsections render no rows at all (lazy), so a large
// community catalog costs nothing until opened.
function catalogCounts(rows) {
  const list = rows || [];
  const present = list.filter((r) => !r.missing
    && (r.status === 'Present' || r.statusLabel === 'Present'
      || r.state === 'present')).length;
  return { present, total: list.length };
}
function subsectionDefaultOpen(id, counts) {
  if (id === 'checksetup') return true;
  if (id === 'setup') return true;
  if (id === 'tools') return true;
  return false;
}
function filterCatalogRows(rows, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return rows || [];
  return (rows || []).filter((r) => [r.name, r.requiredBy, r.note,
    r.detail, r.version].join(' ').toLowerCase().includes(q));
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
    .f34-help-toggle { opacity: .6; font-size: 12px; margin: -4px 0 8px 46px; }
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
    .f34-subhead { display: flex; align-items: center; gap: 8px;
      width: 100%; text-align: left; background: none; border: none;
      padding: 6px 0; cursor: pointer; color: inherit; }
    .f34-subhead h3 { margin: 0; font-size: 15px; font-weight: 600; }
    .f34-subhead .count { opacity: .65; font-size: 12.5px; }
    .f34-subhead .chev { opacity: .65; font-size: 12px; }
    .f34-filter { margin: 0 0 8px; max-width: 320px; }
    .f34-setup-status { font-size: 13px; font-weight: 600;
      margin: 0 0 8px; }
    .f34-setup-status.ok { opacity: .65; font-weight: normal; }
    .f34-setup-cat { margin: 0 0 10px; }
    .f34-setup-cat h4 { margin: 0 0 4px; font-size: 13.5px; }
    .f34-setup-line { font-family: Consolas, monospace;
      font-size: 12px; white-space: pre-wrap; word-break: break-word;
      border-left: 3px solid var(--theme-warning, #d97706);
      padding: 3px 8px; margin: 0 0 4px; }
    .f34-setup-fix { opacity: .75; font-size: 12.5px;
      margin: 0 0 6px; }
  `;

  function Subsection(props) {
    return h('div', { className: 'f34-section', id: props.id || undefined },
      h('button', {
        className: 'f34-subhead', onClick: props.onToggle,
        'aria-expanded': !!props.open,
        title: props.help || props.desc || props.title,
      },
        h('span', { className: 'chev' }, props.open ? '▾' : '▸'),
        h('h3', null, props.title),
        props.countLabel
          ? h('span', { className: 'count' }, props.countLabel) : null),
      props.open && props.desc
        ? h('p', { className: 'f34-desc' }, props.desc) : null,
      props.open
        ? (typeof props.children === 'function'
          ? props.children() : props.children)
        : null);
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
      h('div', { className: 'f34-row', title: props.help || props.hint || '' },
        h('label', { title: props.help || props.hint || '' }, props.label),
        h('input', {
          className: 'form-control', type: 'text',
          value: props.value || '',
          placeholder: props.placeholder || '',
          title: props.help || props.hint || '',
          onChange: (evt) => props.onChange(evt.target.value),
        }),
        typeof api.selectDir === 'function'
          ? h('button', {
            className: 'btn btn-default', onClick: browse,
            title: HELP_TEXTS.browse,
          }, 'Browse')
          : null),
      props.hint ? h('p', { className: 'f34-help' }, props.hint) : null);
  }

  function ToggleRow(props) {
    return h('div', null,
      h('label', { className: 'f34-toggle', title: props.help || '' },
        h('input', {
          type: 'checkbox', checked: !!props.value,
          title: props.help || '',
          onChange: (evt) => props.onChange(evt.target.checked),
        }),
        h('span', { className: 'f34-switch', title: props.help || '' }),
        h('span', { title: props.help || '' }, props.label)),
      props.help
        ? h('p', { className: 'f34-help-toggle' }, props.help) : null);
  }

  function SelectRow(props) {
    return h('div', null,
      h('div', { className: 'f34-row', title: props.help || '' },
        h('label', { title: props.help || '' }, props.label),
        h('select', {
          className: 'form-control', value: props.value,
          title: props.help || '',
          onChange: (evt) => props.onChange(evt.target.value),
        }, props.options.map((o) => h('option',
          { key: o.value, value: o.value, title: o.help || '' },
          o.label)))),
      props.help ? h('p', { className: 'f34-help' }, props.help) : null);
  }

  class Fallout34Page extends React.Component {
    constructor(props) {
      super(props);
      this.state = { openSections: {}, catalogFilter: '',
        setupCheck: null, setupChecking: false };
      this.setupCheckGeneration = 0;
      this.setupCheckTimer = null;
      this.setupCheckListeners = [];
    }
    componentDidMount() {
      // v0.3.46: Check setup section at the top prints the actual
      // problems; load them when the tab opens (no notification —
      // collect only; the button below re-runs with presentation).
      this.loadSetupCheck(false);
      // v0.4.10: re-run automatically once deployment/switch state
      // settles. Live: switching FO4 -> Fallout 34 left deployment
      // pending; Check setup read 12 required mods missing, and
      // only Deploy + manual Check setup cleared it. Vortex events
      // (EVENTS.md): did-deploy fires after deployment completes,
      // gamemode-activated/profile-did-change on game/profile swap
      // (both fire on game swap), did-purge after a purge. Debounced
      // so a switch burst (purge -> deploy -> activate) scans once,
      // after the last event; snapshots invalidated first so a
      // pre-deploy TTL scan is never reused.
      const rerun = () => {
        if (this.setupCheckTimer) clearTimeout(this.setupCheckTimer);
        this.setupCheckTimer = setTimeout(() => {
          this.setupCheckTimer = null;
          invalidateHealthSnapshots();
          this.loadSetupCheck(false);
        }, 400);
        if (this.setupCheckTimer
          && typeof this.setupCheckTimer.unref === 'function') {
          this.setupCheckTimer.unref();
        }
      };
      if (api.events && typeof api.events.on === 'function') {
        ['did-deploy', 'gamemode-activated', 'profile-did-change',
          'did-purge', 'did-install-mod',
          'did-install-dependencies'].forEach((eventName) => {
          try {
            api.events.on(eventName, rerun);
            this.setupCheckListeners.push([eventName, rerun]);
          } catch (err) { /* older Vortex: manual button remains */ }
        });
      }
    }
    componentWillUnmount() {
      this.setupCheckGeneration += 1;
      if (this.setupCheckTimer) {
        clearTimeout(this.setupCheckTimer);
        this.setupCheckTimer = null;
      }
      const off = api.events
        && (api.events.removeListener || api.events.off);
      if (typeof off === 'function') {
        this.setupCheckListeners.forEach(([eventName, fn]) => {
          try { off.call(api.events, eventName, fn); }
          catch (err) { /* listener cleanup best-effort */ }
        });
      }
      this.setupCheckListeners = [];
    }
    loadSetupCheck(force) {
      const settings = (this.props && this.props.settings) || {};
      // Generation guard: a slow pre-deploy scan resolving after a
      // post-deploy scan must not overwrite the fresh result.
      const generation = ++this.setupCheckGeneration;
      this.setState({ setupChecking: true });
      const done = (issues) => {
        if (generation !== this.setupCheckGeneration) return;
        this.setState({
          setupCheck: buildSetupCheckData(issues),
          setupChecking: false,
        });
      };
      const fail = () => {
        if (generation === this.setupCheckGeneration) {
          // Keep last-good data, show retry line (v0.6.30).
          this.setState({ setupChecking: false,
            setupCheckError: 'Check failed — press Check setup '
              + 'to retry. Problems listed above may be stale.' });
        }
      };
      try {
        if (force) {
          prepareForModding(api,
            { path: settings.dedicatedFo4Path }, true)
            .then((res) => done(res && res.issues))
            .catch(fail);
        } else {
          collectSetupIssues(api,
            { path: settings.dedicatedFo4Path })
            .then((res) => done(res && res.issues))
            .catch(fail);
        }
      } catch (err) { fail(); }
    }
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
        // v0.6.28: base-mod prerequisite rules follow the tick.
        syncOptionalDependencyRules(api, { selectedIds: next });
      };
      const runtime = detectFo4Runtime(s.dedicatedFo4Path);
      // One scan set for summary + subsections (v0.3.41).
      // v0.3.45: tab is installer setup/management + community
      // resource. Required/optional mod lists are not displayed
      // here (detection/gate/health logic unchanged elsewhere).
      let nvssRows = []; let communityRows = [];
      try { nvssRows = prerequisiteRows(optionalEntries(api)); }
      catch (err) { nvssRows = []; }
      let installedMap = {};
      try { installedMap = catalogInstalledByModId(api); }
      catch (err) { installedMap = {}; }
      let evidencePlugins = [];
      try { evidencePlugins = catalogEvidencePluginNames(api); }
      catch (err) { evidencePlugins = []; }
      try {
        communityRows = prerequisiteRows(buildCatalogEntries(
          COMMUNITY_SUPPORTED_FO3_MODS, installedMap,
          'Community Supported Mods', evidencePlugins));
      } catch (err) { communityRows = []; }
      const allCommunityRows = [...nvssRows, ...communityRows];
      const comCounts = catalogCounts(allCommunityRows);
      let installedComponents = [];
      try {
        installedComponents = detectInstalledOptionalComponents(api, s);
      } catch (err) { installedComponents = []; }
      // v0.3.46: installed components render ticked automatically.
      const effectiveSelected = effectiveOptionalSelection(
        selected, installedComponents);
      const setupCheck = this.state.setupCheck;
      const filter = this.state.catalogFilter;
      const shownCommunity = filterCatalogRows(allCommunityRows, filter);
      const isOpen = (id, counts) => {
        const chosen = this.state.openSections[id];
        if (chosen !== undefined) return chosen;
        if (filter && id === 'community') {
          return true;
        }
        return subsectionDefaultOpen(id, counts);
      };
      const toggle = (id, counts) => () => this.setState((prev) => ({
        openSections: { ...prev.openSections,
          [id]: !(prev.openSections[id] !== undefined
            ? prev.openSections[id]
            : subsectionDefaultOpen(id, counts)) },
      }));
      const countLabel = (c, shown) => `${c.present}/${c.total} present`
        + (filter && shown !== undefined
          ? ` · ${shown} match filter` : '');
      const filterInput = () => h('input', {
        className: 'form-control f34-filter', type: 'text',
        placeholder: 'Filter mods by name…', value: filter,
        title: HELP_TEXTS.catalogFilter,
        onChange: (evt) => this.setState(
          { catalogFilter: evt.target.value }),
      });
      const openOptionalComponents = () => {
        this.setState((prev) => ({
          openSections: { ...prev.openSections, components: true },
        }), () => {
          try {
            const el = typeof document !== 'undefined'
              && document.getElementById('f34-optional-components');
            if (el && typeof el.scrollIntoView === 'function') {
              el.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
          } catch (err) { /* subsection is open regardless */ }
        });
      };
      const catalogRow = (r) => {
        const action = catalogRowAction(r);
        return h('div',
          { className: 'f34-prereq', key: r.key },
          h('span', {
            className: `st ${r.status === 'Present' ? 'present' : 'missing'}`,
          }, r.status),
          h('div', { className: 'body' },
            h('div', null, r.name),
            h('div', { className: 'meta' },
              `${r.requiredBy} · Version: ${r.version}`
              + (r.fileHint ? ` · File: ${r.fileHint}` : '')
              + (r.note ? ` · ${r.note}` : '')),
            r.detail ? h('div', { className: 'meta' }, r.detail) : null),
          action
            ? h('button', {
              className: 'btn btn-default',
              title: action.target === 'optional-components'
                ? HELP_TEXTS.catalogFixOptionalComponents
                : (action.label === 'Install'
                  ? HELP_TEXTS.catalogInstall : HELP_TEXTS.catalogFix),
              onClick: () => (action.target === 'optional-components'
                ? openOptionalComponents()
                : openExternal(action.url)),
            }, action.label)
            : null);
      };
      return h('div', {
        className: 'f34-page f34-scroll', style: PAGE_SCROLL_STYLE,
      }, h('div', { className: 'f34-page-inner' },
        h('style', null, css + PAGE_SCROLL_CSS),
        h('h2', null, 'Fallout 34'),
        h('p', { className: 'f34-sub' },
          'Fallout 3 + New Vegas inside Fallout 4, managed as its own game. '
          + 'Your main Fallout 4 install is never touched. '
          + `Extension v${EXTENSION_VERSION}.`),
        h(Subsection, {
          title: 'Check setup', open: isOpen('checksetup'),
          onToggle: toggle('checksetup'),
          countLabel: this.state.setupChecking
            ? 'checking…'
            : (setupCheck
              ? (setupCheck.ok ? 'all checks pass'
                : `${setupCheck.total} problem(s) in `
                  + `${setupCheck.checkCount} check(s)`)
              : 'not checked yet'),
          desc: 'Every setup problem, printed here with the fix '
            + 'to follow. The setup notification summarises this '
            + 'section.',
        },
          h('p', {
            className: 'f34-setup-status'
              + (setupCheck && setupCheck.ok ? ' ok' : ''),
          }, this.state.setupChecking && !setupCheck
            ? 'Checking setup…'
            : (setupCheck ? setupCheck.statusLine
              : 'Press Check setup to run the checks.')),
          setupCheck && !setupCheck.ok
            ? setupCheck.categories.map((cat) => h('div', {
              className: 'f34-setup-cat', key: cat.id,
            },
              h('h4', null, cat.title),
              cat.items.map((item, i) => h('p', {
                className: 'f34-setup-line', key: `${cat.id}-${i}`,
              }, item)),
              h('p', { className: 'f34-setup-fix' },
                `Fix: ${cat.instruction}`),
              cat.action
                ? h('div', { className: 'f34-actions' },
                  h('button', {
                    className: 'btn btn-default',
                    title: cat.instruction,
                    onClick: () => {
                      if (cat.action === 'deploy') {
                        try {
                          api.events.emit('deploy-mods', () => {
                            this.loadSetupCheck(false);
                          });
                        } catch (err) { this.loadSetupCheck(false); }
                      } else if (cat.action === 'install-required') {
                        installRequiredMods(api)
                          .finally(() => this.loadSetupCheck(false));
                      } else if (cat.action === 'convert') {
                        convertNow(api);
                      } else if (cat.action === 'install-masters') {
                        installMissingMasters(api)
                          .finally(() => this.loadSetupCheck(false));
                      } else if (cat.action === 'conversion-tab') {
                        showMainPage(api, F34_PROGRESS_PAGE_ID);
                      }
                    },
                  }, cat.fixLabelOverride || cat.fixLabel))
                : null))
            : null,
          this.state.setupCheckError
            ? h('p', { className: 'f34-setup-line' },
              this.state.setupCheckError)
            : null,
          h('div', { className: 'f34-actions' },
            h('button', {
              className: 'btn btn-default',
              title: HELP_TEXTS.checkSetup,
              disabled: !!this.state.setupChecking,
              onClick: () => this.loadSetupCheck(true),
            }, this.state.setupChecking
              ? 'Checking…' : 'Check setup'),
            this.props.progress
              && this.props.progress.status === 'running'
              ? h('button', {
                className: 'btn btn-danger',
                title: HELP_TEXTS.cancelConversion,
                onClick: () => requestCancelConversion(api),
              }, 'Cancel conversion')
              : null)),
        h(Subsection, {
          title: 'Setup & paths', open: isOpen('setup'),
          onToggle: toggle('setup'),
          desc: 'The dedicated copy is where Fallout 34 lives; '
            + 'Fallout 3 and New Vegas are converted from your installs.',
        },
          h(PathRow, {
            label: 'Dedicated Fallout 4', value: s.dedicatedFo4Path,
            onChange: set('dedicatedFo4Path'),
            help: HELP_TEXTS.dedicatedFo4Path,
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
            help: HELP_TEXTS.fo3Path,
            hint: 'Folder with Fallout3.exe. Read from, never changed.',
          }),
          h(PathRow, {
            label: 'Fallout New Vegas', value: s.fnvPath,
            onChange: set('fnvPath'),
            help: HELP_TEXTS.fnvPath,
            hint: 'Folder with FalloutNV.exe. Read from, never changed.',
          }),
          h(PathRow, {
            label: 'Fallout 34 installer', value: s.installerPath,
            onChange: set('installerPath'),
            help: HELP_TEXTS.installerPath,
            hint: 'Folder with Fallout34Setup.exe (from the Cobalt Discord).',
          }),
          h(PathRow, {
            label: 'Work folder', value: s.workFolder,
            onChange: set('workFolder'),
            placeholder: 'Leave blank — installer default',
            help: HELP_TEXTS.workFolder,
            hint: WORK_FOLDER_HINT,
          })),
        h(Subsection, {
          id: 'f34-optional-components',
          title: 'Optional components',
          open: isOpen('components'), onToggle: toggle('components'),
          desc: 'Part of the installer itself, not Nexus mods. '
            + 'Installed components are part of the Fallout 34 '
            + 'base conversion, so they apply to every Fallout 34 '
            + 'profile — they are not chosen separately for each '
            + 'profile. Installed components are ticked '
            + 'automatically. Tick more and Apply to add them '
            + 'without reconverting; Apply skips installed ones. '
            + 'Unticking cannot remove an installed component — '
            + 'disable its plugin in the load order, or reconvert '
            + 'without it.',
        },
          h('div', { className: 'f34-checks' },
            OPTIONAL_COMPONENTS.map((opt) => {
              const installed = installedComponents.includes(opt.id);
              return h('label', {
                key: opt.id,
                title: (opt.help || opt.label)
                  + (installed
                    ? ' Installed — ticked automatically. Apply '
                      + 'skips it; unticking cannot remove it.'
                    : ' Tick, then Apply optional components to add it.'),
              },
                h('input', {
                  type: 'checkbox',
                  checked: effectiveSelected.includes(opt.id),
                  disabled: installed,
                  onChange: (evt) => toggleOption(opt.id)(
                    evt.target.checked),
                }),
                ` ${opt.label}`);
            })),
          h('div', { className: 'f34-actions' },
            h('button', {
              className: 'btn btn-default',
              title: HELP_TEXTS.applyOptional,
              onClick: () => applyOptionalComponents(api),
            }, 'Apply optional components')),
          h('p', { className: 'f34-help' },
            'To add a component later: tick it, press Apply, '
            + 'then deploy. Only newly ticked components are '
            + 'added; installed ones are skipped.')),
        h(Subsection, {
          title: 'Community Supported Mods',
          open: isOpen('community', comCounts),
          onToggle: toggle('community', comCounts),
          countLabel: countLabel(comCounts, shownCommunity.length),
          desc: 'Resource list: mods the community has used and '
            + 'proven in Fallout 34, sourced from Nexus and treated '
            + 'as regular mods. Never blocks conversion or Play. '
            + 'Fallout 3 entries install like any Fallout 3 mod '
            + 'and convert on Deploy/Play/Convert now.',
        },
          () => [filterInput(),
          shownCommunity.length
            ? shownCommunity.map(catalogRow)
            : h('p', { className: 'f34-desc' }, 'No matches.')]),
        h(Subsection, {
          title: 'Conversion & deployment',
          open: isOpen('conversion'), onToggle: toggle('conversion'),
          desc: 'New or updated Fallout 3 / New Vegas mods convert '
            + 'on Deploy, Play, or Convert now. Turn on automatic '
            + 'conversion to also convert right after install, '
            + 'reinstall, or enabling a mod.',
        },
          h(ToggleRow, {
            label: 'Convert mods automatically on install / reinstall / enable',
            value: !!s.autoConvert, onChange: set('autoConvert'),
            help: HELP_TEXTS.autoConvert,
          }),
          h(ToggleRow, {
            label: 'Keep original files (Source Files subfolder)',
            value: s.keepOriginalFiles !== false,
            onChange: set('keepOriginalFiles'),
            help: HELP_TEXTS.keepOriginalFiles,
          }),
          h(SelectRow, {
            label: 'Packaging', value: s.packaging,
            onChange: set('packaging'),
            help: HELP_TEXTS.packaging,
            options: [
              { value: 'archives', label: 'BA2 archives (recommended)',
                help: 'Pack converted files into Fallout 4 BA2 '
                  + 'archives. Recommended.' },
              { value: 'loose', label: 'Loose files',
                help: 'Leave converted files loose/separate. Easier '
                  + 'to inspect or patch by hand.' },
            ],
          }),
          h(SelectRow, {
            label: 'Distant LOD quality', value: s.lodQuality,
            onChange: set('lodQuality'),
            help: HELP_TEXTS.lodQuality,
            options: [
              { value: 'low', label: 'Low',
                help: 'Fastest conversion, least distant detail.' },
              { value: 'medium', label: 'Medium (default)',
                help: 'Installer default balance of detail and '
                  + 'conversion time.' },
              { value: 'high', label: 'High',
                help: 'Most distant detail, longest conversion, '
                  + 'more disk space.' },
            ],
          }),
          h(ToggleRow, {
            label: 'Max speed conversion',
            value: s.maxSpeed, onChange: set('maxSpeed'),
            help: HELP_TEXTS.maxSpeed,
          }),
          h(ToggleRow, {
            label: 'Move files instead of copying',
            value: s.moveFiles, onChange: set('moveFiles'),
            help: HELP_TEXTS.moveFiles,
          })),
        h(Subsection, {
          title: 'Downloads & deployment',
          open: isOpen('downloads'), onToggle: toggle('downloads'),
          desc: 'While Fallout 34 is the active game, downloads for all '
            + 'three games land here. Before downloading a mod, open '
            + 'its Nexus page and download the prerequisites shown '
            + 'there too.',
        },
          h(ToggleRow, {
            label: 'Route Fallout 3 / New Vegas / Fallout 4 downloads to Fallout 34',
            value: s.routeDownloads, onChange: set('routeDownloads'),
            help: HELP_TEXTS.routeDownloads,
          }),
          h(ToggleRow, {
            label: 'Offer import when a download finishes (routing off)',
            value: s.offerImportOnDownload,
            onChange: set('offerImportOnDownload'),
            help: HELP_TEXTS.offerImportOnDownload,
          }),
          h(ToggleRow, {
            label: 'Sort load order with LOOT after deploying',
            value: s.lootSort, onChange: set('lootSort'),
            help: HELP_TEXTS.lootSort,
          }),
          h(ToggleRow, {
            label: 'Separate plugin files at launch (redirect, experimental)',
            value: s.redirectLaunch, onChange: set('redirectLaunch'),
            help: HELP_TEXTS.redirectLaunch,
          })),
        h(Subsection, {
          title: 'Tools & actions', open: isOpen('tools'),
          onToggle: toggle('tools'),
          desc: 'Uninstall Fallout 34 deletes its mods, downloads, '
            + 'profiles and records, stops Vortex managing it and '
            + 'forgets its root locations, leaving only the '
            + 'installer and a clean Fallout 4 copy in the '
            + 'dedicated folder.',
        },
          h('div', { className: 'f34-actions' },
            h('button', {
              className: 'btn btn-default',
              title: HELP_TEXTS.uninstallFallout34,
              onClick: () => showUninstallDialog(api).catch(() => {}),
            }, 'Uninstall Fallout 34')),
          h('div', { className: 'f34-actions' },
            h('button', {
              className: 'f34-link',
              title: 'Opens the ' + NEXUS_PAGES.fallout3.label
                + ' page on Nexus. Downloads land in Fallout 34 '
                + 'while it is the active game (if routing is on).',
              onClick: () => openNexusPage('fallout3'),
            }, NEXUS_PAGES.fallout3.label),
            h('button', {
              className: 'f34-link',
              title: 'Opens the ' + NEXUS_PAGES.newvegas.label
                + ' page on Nexus. Downloads land in Fallout 34 '
                + 'while it is the active game (if routing is on).',
              onClick: () => openNexusPage('newvegas'),
            }, NEXUS_PAGES.newvegas.label),
            h('button', {
              className: 'f34-link',
              title: 'Opens the ' + NEXUS_PAGES.fallout4.label
                + ' page on Nexus. Downloads land in Fallout 34 '
                + 'while it is the active game (if routing is on).',
              onClick: () => openNexusPage('fallout4'),
            }, NEXUS_PAGES.fallout4.label)),
          h('p', { className: 'f34-sub' },
            `Fallout 34 Support extension v${EXTENSION_VERSION}`))));
    }
  }

  return connect(
    (state) => {
      const stored = { ...SETTING_DEFAULTS, ...((state.settings || {})[GAME_ID] || {}) };
      const progress = { ...idleProgress(),
        ...((((state.session || {})[GAME_ID]) || {}).progress || {}) };
      const suggested = suggestPathsForState(state);
      if (!stored.fo3Path) stored.fo3Path = suggested.fo3Path;
      if (!stored.fnvPath) stored.fnvPath = suggested.fnvPath;
      if (!stored.installerPath) stored.installerPath = suggested.installerPath;
      return {
        settings: stored,
        progress,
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
        : rec && rec.looseOnly ? '(loose files)'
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
    } else if (isCompleteConversionRecord(d, rec)
      || conversionStateForDescriptor(d, rec).outputOnly) {
      converted.push({ ...row, state: 'converted' });
    }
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
      : 'Base games not converted yet — finish setup, then Convert now.';
  } else if (blocked.length) {
    nextAction = 'Install/enable the missing masters listed below '
      + '(dependent mod Nexus page prerequisites), then deploy.';
  } else if (awaiting.some((r) => r.state === 'awaiting'
    || r.state === 'stale')) {
    nextAction = o.autoConvert === false
      ? 'Automatic conversion is OFF: mods stay Awaiting until '
        + 'you Deploy, Play, or Convert now. Play converts and '
        + 'deploys first and will not launch until conversion '
        + 'completes.'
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
// v0.6.26 warnings display: one (latest) warning at a time,
// replaced by the next; all warnings available expanded.
// v0.6.26 Refresh button: drop cached status/health scans so the
// tab re-reads conversion/setup state from disk + Vortex state.
function refreshConversionStatus() {
  conversionStatusCache = { at: 0, key: '', value: null };
  invalidateHealthSnapshots();
  return true;
}
function warningDisplay(warnings) {
  const all = (warnings || []).filter(Boolean);
  return { latest: all.length ? all[all.length - 1] : '',
    all, count: all.length };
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
        table('source', 'Required source mods (nested in Source Files)',
          ['Mod', 'Origin', 'Enabled', 'Plugins'],
          st.sourceMods.map((r) => [r.label, originLabel(r.origin),
            r.enabled ? 'Yes' : 'No', r.plugins || '—']));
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
            title: HELP_TEXTS.convertNow,
            onClick: () => convertNow(api),
          }, 'Convert now'),
          h('button', {
            className: 'btn btn-default',
            title: HELP_TEXTS.applyOptional,
            onClick: () => applyOptionalComponents(api),
          }, 'Apply optional components'),
          h('button', {
            className: 'btn btn-default',
            title: HELP_TEXTS.viewSetup,
            onClick: () => showMainPage(api, F34_PAGE_ID),
          }, 'View setup'),
          h('button', {
            className: 'btn btn-default',
            title: HELP_TEXTS.refreshConversion,
            onClick: () => { refreshConversionStatus();
              this.setState({ now: Date.now() }); },
          }, 'Refresh')));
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
      const warn = warningDisplay(progress.warnings);
      if (warn.count) {
        children.push(h('div', { key: 'warn', className: 'f34-warnings' },
          warn.latest));
        if (warn.count > 1) {
          children.push(h('details', { key: 'warn-all',
            className: 'f34-warnings' },
            h('summary', null,
              `All warnings (${warn.count})`),
            h('div', null, warn.all.join('\n'))));
        }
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
      if (running) {
        actions.push(h('button', {
          key: 'cancel', className: 'btn btn-danger',
          title: HELP_TEXTS.cancelConversion,
          onClick: () => requestCancelConversion(api),
        }, 'Cancel conversion'));
      }
      if (!running) {
        actions.push(h('button', {
          key: 'retry', className: 'btn btn-primary',
          title: progress.status === 'done'
            ? HELP_TEXTS.convertNow : HELP_TEXTS.retryConversion,
          onClick: () => convertNow(api),
        }, progress.status === 'done' ? 'Convert now' : 'Retry conversion'));
      }
      if (progress.logPath
        || (progress.logCandidates && progress.logCandidates.length)) {
        actions.push(h('button', {
          key: 'log', className: 'btn btn-default',
          title: HELP_TEXTS.openLog,
          onClick: () => openLogFile(api, progress),
        }, 'Open log'));
        actions.push(h('button', {
          key: 'log-location', className: 'btn btn-default',
          title: HELP_TEXTS.openLogLocation,
          onClick: () => openLogLocation(api, progress),
        }, 'Open log location'));
      }
      if (!running) {
        actions.push(h('button', {
          key: 'apply-optional', className: 'btn btn-default',
          title: HELP_TEXTS.applyOptional,
          onClick: () => applyOptionalComponents(api),
        }, 'Apply optional components'));
        actions.push(h('button', {
          key: 'view-prereq', className: 'btn btn-default',
          title: HELP_TEXTS.viewSetup,
          onClick: () => showMainPage(api, F34_PAGE_ID),
        }, 'View setup'));
      }
      actions.push(h('button', {
        key: 'refresh', className: 'btn btn-default',
        title: HELP_TEXTS.refreshConversion,
        onClick: () => { refreshConversionStatus();
          this.setState({ now: Date.now() }); },
      }, 'Refresh'));
      actions.push(h('button', {
        key: 'back', className: 'btn btn-default',
        title: HELP_TEXTS.back,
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
      // the Fallout 34 tab Check setup + notification -> native
      // dependency install. Log count so the next log proves it.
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
      // v0.5.4: same Origin column in collection Mods list.
      // CollectionPageView renders <Table tableId="collection-mods"
      // staticElements={mAttributes}> (Vortex source-checked);
      // registerTableAttribute is keyed by tableId, so this adds
      // Origin beside Status/Required/Name/Version/Uploader.
      context.registerTableAttribute('collection-mods',
        makeOriginTableAttribute(api));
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
      // v0.6.20: 'Source Files' (kept originals / nested
      // prerequisites) and the prerequisite README must never
      // deploy. The previous per-file setFileOverride calls
      // could not do this: Vortex fileOverrides are absolute
      // DESTINATION paths a mod wins conflicts with, not
      // staging exclusions, so nested files deployed loose
      // into FO3/FNV Data and reconcile deleting those links
      // produced the External Changes dialog (StreetLights
      // 78 / DC 3 / ATMOS 1 / ILO 6 / NVMIM 3865 links
      // deleted, live AE setup). ignoreDeploy patterns are
      // Vortex's native deployment exclusion (BlacklistSet).
      ignoreDeploy: [
        '**/Source Files/**',
        '**/README - Installer Prerequisite.txt',
      ],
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
  // Required source mods (v0.3.20, nesting v0.5.10): installed
  // inside Fallout 34; staging contents nest under 'Source Files'
  // and ignoreDeploy excludes them, so nothing deploys loose.
  // v0.6.20: target is the holding folder, NOT source Data --
  // deploying into FO3/FNV Data is what produced the External
  // Changes dialog when reconcile removed the links. The
  // installer/converter get the files via temporary
  // materialisation, not deployment. Reconcile still covers
  // the legacy source-Data manifests.
  context.registerModType(
    'f34-fo3-source', 26,
    (gameId) => gameId === GAME_ID,
    () => ensureDir(modTypePaths().fo3Holding),
    () => Promise.resolve(false),
    { name: 'Fallout 3 required source mod (nested in Source Files)' },
);
  context.registerModType(
    'f34-fnv-source', 26,
    (gameId) => gameId === GAME_ID,
    () => ensureDir(modTypePaths().fnvHolding),
    () => Promise.resolve(false),
    { name: 'Fallout New Vegas required source mod '
      + '(nested in Source Files)' },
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
  // v0.5.11: no right-click entries on FO3/NV mods (removed
  // at the user's request); conversion controls live on
  // the Conversion tab.

  context.once(() => {
    if (isFallout34Active(api)) {
      // Defer + coalesce off the startup path (v0.3.22/23): Vortex's
      // own health checks run at load and must not queue behind our
      // scans. Snapshot caches dedupe with any health check first.
      setTimeout(() => {
        // v0.6.30: single-owner FallUI.ini + manifest dedupe
        // before any auto/manual deploy can dialogue.
        ensureFallUiFileOverride(api);
        try { reconcileExternalChanges(api, getSettings(api)); }
        catch (err) { /* will-deploy reconcile remains */ }
        scheduleModOperationRefresh(api, 'startup', 'full');
        // v0.6.29: leftover needToDeploy (extension update,
        // rule refresh) applies itself; no Deploy click on open.
        scheduleAutoDeployPendingDeployment(api, 'startup');
      }, 2000);
    }
    // Conversion intercepts deployment: Vortex awaits will-deploy
    // handlers (emitAndAwait in mod_management), so this promise blocks
    // deployment until conversion finishes. Waiting on preconditions
    // resolves (deployment proceeds); genuine failure throws a
    // controlled ProcessCanceled (deployment halts, no unhandled-error
    // dialog). See makeWillDeployHandler.
    migrateAutoConvertDefault(api);
    api.onAsync('will-deploy', makeWillDeployHandler(api));
    // Vortex emits 'unfulfilled-rules' per mod and a handler
    // returning true claims it, suppressing Vortex's generic
    // "Some mod dependencies are not fulfilled" notification
    // for that mod (mod-dependency-manager
    // checkRulesFulfilled). v0.6.32  (live report 22:10 EST: "we dont
    // need the top version of the notif, only the bottom").
    // v0.6.35: claim regressed (result[0] only); never claim,
    // native notification sole surface, recheck after cancel.
    if (typeof api.onAsync === 'function') {
      api.onAsync('unfulfilled-rules', (profileId, modId, rules) =>
        Promise.resolve(handleUnfulfilledRules(
          api, profileId, modId, rules)));
    }
    // v0.6.36: remove only Vortex's second Install confirmation
    // (memo dialog) for Fallout 34 base dependencies; native
    // notification + Unresolved mod-list popup stay native.
    installDependencyMemoWatcher(api);
    if (api.events && typeof api.events.on === 'function') {
      // Stamp tags as mods land so rules turn green without a restart.
      api.events.on('did-install-mod', (gameId, archiveId) => {
        // v0.6.26: reconcile before any following deploy's
        // external-change check (mid-conversion downloads too).
        try { reconcileExternalChanges(api, getSettings(api)); }
        catch (err) { /* will-deploy reconcile remains */ }
        ensureFallUiConflictRule(api);
        ensureFallUiFileOverride(api);
        if (gameId === GAME_ID) syncOptionalDependencyRules(api);
        if (gameId === GAME_ID) markModListChangedForAutoConvert();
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
      if (profile && profile.gameId === GAME_ID) {
        uninstallCompleted = false; // managed again: fresh setup
      }
      const switchState = profileSwitchState;
      if (profile && profile.gameId === GAME_ID) {
        try { reconcilePrerequisiteEnablement(api); }
        catch (err) {
          log('warn', 'fallout34: prerequisite enablement reconcile failed', err);
        }
        syncOptionalDependencyRules(api);
        ensureFallUiFileOverride(api);
        try { reconcileExternalChanges(api, getSettings(api)); }
        catch (err) { /* will-deploy reconcile remains */ }
        scheduleModOperationRefresh(api, 'profile-did-change', 'full');
        // v0.6.29: if Vortex's switch deployment left work
        // pending, apply it; unchanged profile needs nothing.
        scheduleAutoDeployPendingDeployment(api, 'profile-did-change');
        ensureCollectionRegistration(api, profile).catch((err) => log(
          'warn', 'fallout34 collection registration', err));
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
      if (gameId === GAME_ID && uninstallCompleted
        && !fallout34Managed(api)) {
        return; // uninstalled: nothing may resurrect
      }
      if (gameId === GAME_ID) {
        uninstallCompleted = false;
        // v0.5.10 migration on activation: existing prerequisite
        // installs nest under Source Files and their old loose
        // source-Data deployment is reconciled away before the
        // user ever deploys — no External Changes dialog.
        try {
          const settings = getSettings(api);
          const described = describeMods(api, null, { fresh: true });
          assignSourceModTypes(api, described);
          nestPrerequisiteSourceFiles(api, described, settings);
          ensurePrerequisiteReadmes(described);
        } catch (err) {
          log('warn', 'fallout34: prerequisite nesting failed', err);
        }
        try { reconcileExternalChanges(api, getSettings(api)); }
        catch (err) {
          log('warn', 'fallout34: external-change reconcile failed', err);
        }
        ensureFallUiConflictRule(api);
        ensureFallUiFileOverride(api);
        scheduleModOperationRefresh(api, 'gamemode-activated', 'full');
        scheduleAutoDeployPendingDeployment(api, 'gamemode-activated');
        ensureCollectionRegistration(api).catch((err) => log(
          'warn', 'fallout34 collection registration', err));
        // Late base mod: migrate away an empty one; if a converted
        // base mod exists keep it enabled + tags stamped. Never
        // create it here.
        removeEmptyBaseMod(api)
          .then(() => {
            if (baseModExists(api)) {
              stampRequiredModTags(api);
              syncOptionalDependencyRules(api);
              reconcilePrerequisiteEnablement(api);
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
      lastAutoDeployKey = '';
      const profile = profileByIdFromState(api, profileId)
        || selectors.profileById(api.getState(), profileId);
      if (!profile || profile.gameId !== GAME_ID) {
        return Promise.resolve();
      }
      invalidateHealthSnapshots();
      if (resetInProgress) return Promise.resolve();
      // v0.6.19: setup-phase deployment settles immediately --
      // no LOOT sort or profile-file write while the base
      // conversion is pending and this is not the explicit
      // Convert now / Play deploy. The load order is recomputed
      // when conversion actually runs; holding deployment here
      // stalls Vortex's collection phase walk and the optional
      // mods never start (live AE setup, v0.6.18).
      if (setupPhaseDeployDecision({
        basePending: baseConversionPending(api, getSettings(api)),
        explicit: explicitConversionDeployDepth > 0,
      }).fastPath) {
        // v0.6.30: still dedupe duplicate manifest ownership so
        // the next deploy's external check is single-owner.
        try { reconcileExternalChanges(api, getSettings(api)); }
        catch (err) { /* next deploy reconcile remains */ }
        return Promise.resolve();
      }
      // v0.4.10: deployment settled — refresh prerequisite state so
      // a pre-deploy false-missing signature clears instead of
      // lingering until the next switch/install. v0.6.22: only
      // outside setup; a collection postprocess deploy must not
      // trigger the full prerequisite scan/presentation.
      scheduleModOperationRefresh(api, 'did-deploy', 'full');
      try { reconcileExternalChanges(api, getSettings(api)); }
      catch (err) {
        log('warn', 'fallout34: external-change reconcile failed', err);
      }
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
      return withDeployTimeout(work, DID_DEPLOY_TIMEOUT_MS,
        'did-deploy').then((raced) => {
        if (raced.timedOut) {
          log('warn', 'fallout34: did-deploy load-order work '
            + 'timed out; deployment finalizes anyway, work '
            + 'continues in the background', { profileId });
          return undefined;
        }
        if (raced.error) throw raced.error;
        maybeRetryConversionAfterDeploy(api, profileId);
        return undefined;
      });
    });
    // Purge removes deployed dependency files without any mod
    // state change, so fingerprint-keyed snapshots would keep
    // reading Present (v0.3.30 gate/prerequisites divergence).
    if (api.events && typeof api.events.on === 'function') {
      api.events.on('will-purge', () => {
        invalidateHealthSnapshots();
        // Purge also runs external-change check after will-purge.
        try { reconcileExternalChanges(api, getSettings(api)); }
        catch (err) { /* dialog remains fallback */ }
      });
      api.events.on('did-purge', () => invalidateHealthSnapshots());
      // v0.6.22 optional-selection boundary. will-install-
      // dependencies fires after Vortex filtered the rules but
      // before the gather; onCancel stops the empty pass so the
      // repaired rerun is the only recommendations gather.
      api.events.on('will-install-dependencies',
        (first, modId, recommendations, onCancel) => {
          try {
            noteCollectionDependencyPass(
              api, first, modId, recommendations, onCancel);
          } catch (err) {
            log('warn', 'fallout34: optional selection repair '
              + 'check failed', err);
          }
        });
      api.events.on('did-install-dependencies', (gameId, modId) => {
        try { noteCollectionDependenciesDone(api, gameId, modId); }
        catch (err) { /* handled below */ }
        try {
          if (gameId === GAME_ID && modId === BASE_MOD_ID
            && !(typeof collectionSession === 'function'
              && collectionSession(api))) {
            setTimeout(() => {
              try {
                if (dependencyEntries(api)
                  .some(nativeRuleCoveredDependency)) {
                  triggerNativeUnfulfilledRecheck(api);
                }
              } catch (err) { /* Check setup lists them */ }
            }, 1500);
          }
        } catch (err) { /* Check setup lists them */ }
      });
      api.events.on('did-install-collection', (gameId, modId) => {
        try { noteCollectionInstallClosed(api, gameId, modId); }
        catch (err) {
          log('warn', 'fallout34: install-closed note failed', err);
        }
      });
    }
    // Download routing (v0.3.15 race fix): decide + mark compatible
    // games when the download first appears, and again synchronously
    // on did-finish-download, before Vortex's auto-install emit.
    if (typeof api.onStateChange === 'function') {
      try {
        api.onStateChange(['persistent', 'profiles'], (prev, cur) => {
          try {
            if (profileEnableChanges(prev, cur).length) {
              markModListChangedForAutoConvert();
            }
          } catch (err) {
            log('warn', 'fallout34: enable observer failed', err);
          }
        });
        api.onStateChange(['persistent', 'mods', GAME_ID], () => {
          try { resumePausedSelectedOptionals(api); }
          catch (err) {
            log('warn', 'fallout34: optional resume observer failed',
              err);
          }
        });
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
      try { reconcileExternalChanges(api, getSettings(api)); }
      catch (err) { /* will-deploy reconcile remains */ }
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
    HELP_TEXTS,
    COLLECTION_MOD_ID, COLLECTION_NAME,
    buildCollectionManifest, collectionManifestJson, collectionDescriptor,
    collectionMembers, collectionMemberMatch, collectionDownloadMatch,
    collectionSetupState, baseConversionStartDecision,
    presentBaseConversionDeferred,
    stampCollectionMemberIdentity,
    collectionDescriptors, collectionAttributes, collectionRules,
    COLLECTION_ARCHIVE_FILE, COLLECTION_DOWNLOAD_ID,
    crc32, buildStoredZip, collectionArchiveBytes,
    resolveCollectionDownloadId, ensureCollectionArchive,
    ensureOneCollection,
    LEGACY_TESTING_COLLECTION_MOD_IDS, removeLegacyTestingCollections,
    ensureCollectionRegistration,
    OPTIONAL_COMPONENTS,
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
    cleanDownloadName,
    shortNameList,
    deploymentCanceledError, isDeploymentCanceled,
    isSupportedFo4Version,
    addressLibraryBinForVersion,
    parseInstallLogOrder,
    parseProgressLine,
    detectModOrigin,
    classifyOriginEvidence,
    pendingConversions,
    isConvertedPluginName, originalPluginNameForConverted,
    parseConvertedPluginWrites, validateConvertedOutput,
    pluginStatsInDir, archiveNamesInDir, inspectConvertedOutputDir,
    converterLogShowsNoPlugin, invalidateCarrierConversions,
    isLoosePayloadFile, loosePayloadFilesInDir,
    looseOnlyInstallPlan, installLooseOnlyAssets,
    stripConvertedPluginsFromDir, listOutputPluginNames,
    conversionStateForDescriptor, isCompleteConversionRecord,
    excludedSourcePluginNames, isSourceOriginalPlugin,
    cleanupPartialConversions, recoverConvertedRecords,
    purgeConversionWork,
    deploymentManifestDataCleanup, replaceDirWithCopy,
    reconcileExternalChanges, isMcmSettingsIniPath,
    deploymentManifestTargets,
    SOURCE_FILES_DIR, PREREQUISITE_README, prerequisiteReadmeText,
    ensurePrerequisiteReadmes, listRelativeFiles,
    syncSourceFilesForMod, syncSourceFiles, cleanupConvertedStagingOriginals,
    nestPrerequisiteMod, nestPrerequisiteSourceFiles,
    materializePrerequisiteSources,
    removeMaterializedPrerequisiteSources,
    prerequisiteEvidenceInModDir,
    recoverEmptyStaging, purgeConversionWork,
    dependencyRules, legacyBrowseDependencyRules,
    syncRequiredDependencyRules,
    legacyDependencyRules,
    legacyDependencyRulesV2,
    nexusModUrl,
    requiredModUrl,
    requiredModTag,
    installedRequiredKeys,
    missingRequiredMods,
    requiredModProfileStates, requiredSourceModProfileStates,
    stampRequiredModTags,
    installRequiredMods, installMissingMasters,
    browseForDependencyResult, rearmMissingNotifications,
    requiredModsActionPlan,
    sendSetupSummary,
    pruneSpineIconCache,
    REQUIRED_SOURCE_MODS,
    ensureBaseMod,
    removeEmptyBaseMod,
    baseModExists,
    baseModIsEmptyPlaceholder,
    buildDependencyEntries, buildOptionalEntries, optionalEntries,
    OPTIONAL_BUT_RECOMMENDED_MODS, COMMUNITY_SUPPORTED_MODS,
    COMMUNITY_SUPPORTED_FO3_MODS,
    buildCatalogEntries, catalogEvidenceMatch,
    catalogEvidencePluginNames, catalogInstalledByModId, nvssGuidance,
    catalogCounts, subsectionDefaultOpen, filterCatalogRows,
    catalogRowAction,
    dependencyEntries,
    missingDependencyEntries,
    notifyMissingDependencies, nativeRuleCoveredDependency,
    triggerNativeUnfulfilledRecheck, handleUnfulfilledRules,
    isFallout34DependencyMemoDialog, dependencyMemoMismatchReasons,
    autoConfirmDependencyMemoDialogs, installDependencyMemoWatcher,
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
    prerequisiteEnablePlan,
    enablePrerequisitesInProfile,
    reconcilePrerequisiteEnablement,
    activeFallout34Profile,
    dispatchSetBaseModEnabled,
    ORIGIN_LABELS,
    originLabel,
    originShortLabel,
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
    buildConversionStatusData, warningDisplay, refreshConversionStatus,
    OPTIONAL_COMPONENT_PREREQUISITES, optionalPrerequisiteEntries,
    optionalPrerequisiteTag, optionalDependencyRules,
    stampOptionalPrerequisiteTags, syncOptionalDependencyRules,
    prerequisiteMarkerName, fallUiConflictRule,
    ensureFallUiConflictRule, ensureFallUiFileOverride,
    buildConversionStatus,
    lootAutosortDecision,
    lootProfileDidChangeDecision,
    sortLoadOrderWithLoot,
    sortLoadOrderWithLootNow,
    prepareLaunchInput,
    isFallout34Active,
    REQUIRED_FO4_MODS,
    OPTIONAL_COMPONENTS, planOptionalApply,
    effectiveOptionalSelection, buildSetupCheckData,
    SETUP_CHECK_GUIDANCE,
    BASE_MOD_ID,
    makeFallout34PageComponent,
    FO4_DEPENDENCIES,
    fo4DependencyChecks,
    checkConversionPreconditions,
    parseInstallerDependencyFailure,
    runConversionPipeline,
    makeWillDeployHandler,
    setupPhaseDeployDecision,
    optionalSelectionSnapshot, optionalRepairDecision,
    preReviewOptionalDeselectDecision,
    sessionRequiredAllInstalledEnabled,
    repairOptionalSelectionAtPopup, noteCollectionDependencyPass,
    noteCollectionDependenciesDone, noteCollectionInstallClosed,
    resetOptionalReviewStateForTest, sessionRequiredSettled,
    pausedSelectedOptionalDownloads,
    withDeployTimeout,
    maybeRetryConversionAfterDeploy,
    conversionDeployDecision, profileEnableChanges,
    markModListChangedForAutoConvert, clearAutoConvertSuppression,
    migrateAutoConvertDefault, deployModsAndWait,
    mergeRulePreservingVortexFields, autoDeployDecision,
    maybeAutoDeployPendingDeployment, resetAutoDeployDedupeForTest,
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
    spawnAndWait, hiddenConsoleCommand, mergeEnvCaseInsensitive,
    killProcessTree,
    requestCancelConversion,
    makeConversionProgressComponent,
    makeStartHook,
    convertNow,
    playBlockReason,
    isFallout34Launch,
    checkPlayPending,
    userCanceledError, blockedLaunchInput,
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
    buildUninstallPlan,
    executeUninstallPlan,
    createUninstallLogger, userDownloadsDir, uninstallLogFileName,
    defaultRemoveMods, emitWithCallback,
    currentUninstallPlan,
    showUninstallDialog,
    verifyUninstall,
    sweepSourceData,
    sweepDedicatedFolder,
    captureDedicatedDeploymentEvidence,
    isFallout34ArtifactName,
    prerequisiteSweepEvidence,
    stripFallout34PluginLines,
    isFallout34PluginLine,
    emptyDirContents,
    UNINSTALL_PERSISTENT_KEYS,
    stopManagingFallout34, verifyUninstall,
    removePathRobust, defaultDeleteProfile, profileStillPresent,
    fallout34Managed,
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
