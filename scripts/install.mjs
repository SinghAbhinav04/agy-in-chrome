#!/usr/bin/env node
// Installs Agy in Chrome as an Antigravity (agy) plugin.
//   node scripts/install.mjs            link ~/.gemini/config/plugins/agy-in-chrome -> this repo
//   node scripts/install.mjs --copy     copy the plugin files instead of linking
//   node scripts/install.mjs --disable-old   also disable the older "agy-chrome-pilot" plugin
//   node scripts/install.mjs --allow-tools   pre-approve only this plugin's tools in agy
//   node scripts/install.mjs --uninstall     remove the plugin and those approvals
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGINS_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins');
const TARGET = path.join(PLUGINS_DIR, 'agy-in-chrome');
const args = new Set(process.argv.slice(2));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function step(msg) {
  console.log(`\n> ${msg}`);
}

const SETTINGS = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json');
const TOOL_PREFIX = 'mcp(agy-in-chrome_agy-in-chrome/';

function readSettings() {
  const raw = fs.existsSync(SETTINGS) ? fs.readFileSync(SETTINGS, 'utf8').replace(/^﻿/, '') : '{}';
  return JSON.parse(raw || '{}');
}

function writeSettings(settings) {
  fs.mkdirSync(path.dirname(SETTINGS), {recursive: true});
  if (fs.existsSync(SETTINGS)) fs.copyFileSync(SETTINGS, `${SETTINGS}.bak`);
  fs.writeFileSync(SETTINGS, `${JSON.stringify(settings, null, 2)}\n`);
}

if (args.has('--uninstall')) {
  if (fs.existsSync(TARGET)) {
    // A link only points at this repo: remove the link, never the repo.
    if (fs.lstatSync(TARGET).isSymbolicLink()) fs.unlinkSync(TARGET);
    else fs.rmSync(TARGET, {recursive: true, force: true});
    step(`Removed ${TARGET}`);
  }
  if (fs.existsSync(SETTINGS)) {
    const settings = readSettings();
    const allow = settings.permissions?.allow || [];
    const kept = allow.filter(e => !String(e).startsWith(TOOL_PREFIX));
    if (kept.length !== allow.length) {
      settings.permissions.allow = kept;
      writeSettings(settings);
      step(`Removed ${allow.length - kept.length} tool approval(s) from ${SETTINGS} (backup: settings.json.bak)`);
    }
  }
  console.log(`
Done. Also remove the extension: chrome://extensions > Agy in Chrome > Remove, then restart agy.
This folder (${ROOT}) can now be deleted.
`);
  process.exit(0);
}

step('Installing server dependencies');
const r = spawnSync(`${npm} install --omit=dev --no-audit --no-fund`, {
  cwd: path.join(ROOT, 'server'),
  stdio: 'inherit',
  shell: true,
});
if (r.status !== 0) process.exit(r.status ?? 1);

const pluginRoot = args.has('--copy') ? TARGET : ROOT;

step(`Installing plugin at ${TARGET}`);
fs.mkdirSync(PLUGINS_DIR, {recursive: true});
if (fs.existsSync(TARGET)) {
  const st = fs.lstatSync(TARGET);
  if (st.isSymbolicLink()) fs.unlinkSync(TARGET);
  else if (args.has('--copy')) fs.rmSync(TARGET, {recursive: true, force: true});
  else {
    console.error(`${TARGET} already exists and is not a link. Remove it or use --copy.`);
    process.exit(1);
  }
}
if (args.has('--copy')) {
  for (const item of ['plugin.json', 'assets', 'extension', 'rules', 'skills', 'server']) {
    fs.cpSync(path.join(ROOT, item), path.join(TARGET, item), {recursive: true});
  }
} else {
  fs.symlinkSync(ROOT, TARGET, process.platform === 'win32' ? 'junction' : 'dir');
}

// agy needs an absolute path to the server, so mcp_config.json is generated here.
const mcpConfig = {
  mcpServers: {
    'agy-in-chrome': {
      command: 'node',
      args: [path.join(pluginRoot, 'server', 'index.mjs')],
      env: {AGY_PILOT_GROUP: 'Antigravity', AGY_PILOT_COLOR: 'blue'},
    },
  },
};
fs.writeFileSync(path.join(pluginRoot, 'mcp_config.json'), `${JSON.stringify(mcpConfig, null, 2)}\n`);

const old = path.join(PLUGINS_DIR, 'agy-chrome-pilot');
if (fs.existsSync(old)) {
  if (args.has('--disable-old')) {
    step('Disabling the older agy-chrome-pilot plugin (re-enable with: agy plugin enable agy-chrome-pilot)');
    spawnSync('agy plugin disable agy-chrome-pilot', {stdio: 'inherit', shell: true});
  } else {
    console.log('\nNote: the older "agy-chrome-pilot" plugin is also installed and uses the same port.');
    console.log('Disable it with: agy plugin disable agy-chrome-pilot');
  }
}

// --allow-tools: pre-approve this plugin's tools in agy so it never asks
// "allow?" for them. Only these tools are added; nothing else changes.
if (args.has('--allow-tools')) {
  const settings = readSettings();
  const src = fs.readFileSync(path.join(ROOT, 'server', 'index.mjs'), 'utf8');
  const tools = [...src.matchAll(/registerTool\(\s*'([\w-]+)'/g)].map(m => m[1]);
  settings.permissions ??= {};
  const allow = new Set(settings.permissions.allow || []);
  const before = allow.size;
  tools.forEach(t => allow.add(`${TOOL_PREFIX}${t})`));
  settings.permissions.allow = [...allow];
  writeSettings(settings);
  step(`Pre-approved ${allow.size - before} agy-in-chrome tool(s) in ${SETTINGS} (backup: settings.json.bak)`);
}

const ff = spawnSync('ffmpeg -hide_banner -version', {stdio: 'ignore', shell: true});
console.log(`\nffmpeg: ${ff.status === 0 ? 'found (recordings saved as mp4)' : 'not found (recordings fall back to .avi; install ffmpeg for mp4)'}`);

console.log(`
Done. Two one-time steps:
  1. In Chrome open chrome://extensions, turn on Developer mode, click "Load unpacked" and pick:
       ${path.join(pluginRoot, 'extension')}
     (If an older "Antigravity Chrome Pilot" extension is loaded, remove it.)
  2. Restart agy. The extension badge shows ON once agy is connected.
`);
