// The room lifecycle for the app. One call builds a profile, starts the relay,
// opens the browser and writes a run file. The app reads that file for status
// and calls stop to end it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { newRoomKey } from '../core/seal.mjs';
import { addBraveLists } from './brave-lists.mjs';
import { prepareProfile } from '../zen/profile.mjs';
import { buildChrome, buildXpi } from '../zen/package.mjs';
import { detect, find, launchArgs, pinChromeExtension, rememberStart } from './browsers.mjs';
import { holdChrome } from './chrome-hold.mjs';
import { blockerCopy, stageBlocker } from './blockers.mjs';
import { pstreamCopy, stagePStream, why } from './pstream.mjs';
import { bindHost } from './friends.mjs';
import { dedicatedRelay, relayStatus } from './relay.mjs';
import { formatAddress, parseInviteLink } from '../core/friends.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.join(here, '..');

// ROOT holds the sources. The app bundle seals them, so nothing may write
// there. The state folder comes from the app, which points it at the user data
// directory. A dev run keeps the old layout under host/.run.
const STATE = process.env.BROSR_STATE ? path.resolve(process.env.BROSR_STATE) : path.join(here, '.run');
const RUNTIME = process.env.BROSR_ZEN_RUNTIME
  ? path.resolve(process.env.BROSR_ZEN_RUNTIME)
  : path.join(ROOT, 'zen', '.runtime');
export const RUN_DIR = STATE;
const RUN_FILE = path.join(RUN_DIR, 'room.json');
const JOIN_FILE = path.join(RUN_DIR, 'join.json');
const PROFILE = path.join(RUN_DIR, 'profile');
// A person can host and join. A second window on one profile is refused by the
// browser, so a join keeps its own folder.
const PROFILE_GUEST = path.join(RUN_DIR, 'profile-guest');

// Chromium builds keep one profile per browser. Brave and Edge write different
// vendor state into the same folder, and Edge exits when it inherits a folder
// that Brave created.
function chromiumProfile(browser, guest) {
  return path.join(
    RUN_DIR,
    guest ? `profile-guest-${browser.id}` : `profile-${browser.id}`
  );
}
const CHROME_BRIDGE = path.join(RUNTIME, 'bridge-chrome');
const BRIDGE = path.join(RUNTIME, 'bridge.xpi');
const RELAY = path.join(ROOT, 'spike', 'relay.js');
// The trusted input helper. It owns the BiDi session and the loopback agent.
const TRUST = path.join(here, 'trust.mjs');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// The relay serves the fixtures, so the bridge has to be in the build the relay
// hands to the page. The build is refreshed when it is missing or older than a
// source file. Without the second check a room could install a panel from an
// earlier tree, which is how the toolbar once kept an older surface.
const SOURCE_DIRS = ['bridge', 'core', 'assets'].map((name) => path.join(ROOT, name));

function newestMtime(dir) {
  let newest = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    newest = Math.max(newest, entry.isDirectory() ? newestMtime(file) : fs.statSync(file).mtimeMs);
  }
  return newest;
}

export function ensureBridge() {
  let built = !fs.existsSync(BRIDGE);
  if (!built) {
    const builtAt = fs.statSync(BRIDGE).mtimeMs;
    built = SOURCE_DIRS.some((dir) => newestMtime(dir) > builtAt);
  }
  if (built) {
    ensureDir(RUNTIME);
    buildXpi(BRIDGE);
  }
  return { file: BRIDGE, built };
}

function portOpen(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, host);
  });
}

export async function freePort(start = 8787, host = '127.0.0.1') {
  for (let port = start; port < start + 40; port += 1) {
    if (await portOpen(port, host)) return port;
  }
  throw new Error(`no free port between ${start} and ${start + 39}`);
}

// The browser debugger and the loopback trusted-input agent each need their
// own loopback port so #tp= points at the agent rather than CDP/BiDi.
export async function allocateTrustPorts({
  debugStart = 9330,
  agentStart = 9400,
  host = '127.0.0.1',
} = {}) {
  const debugPort = await freePort(debugStart, host);
  let agentPort = await freePort(agentStart, host);
  if (agentPort === debugPort) {
    agentPort = await freePort(agentPort + 1, host);
  }
  return { debugPort, agentPort };
}

function relayReady(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const request = http.get(
      { host, port, path: '/', timeout: 800 },
      (response) => {
        response.resume();
        resolve(response.statusCode === 200);
      }
    );
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve(false));
  });
}

async function waitForRelay(port, host = '127.0.0.1', ms = 12000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await relayReady(port, host)) return true;
    await delay(120);
  }
  return false;
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// A browser starts helper processes. On POSIX the spawn is a group leader, so
// one signal reaches the whole tree. Windows needs taskkill for the same job.
function killTree(pid) {
  if (!alive(pid)) return false;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      process.kill(-pid, 'SIGTERM');
    }
    return true;
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
      return true;
    } catch {
      return false;
    }
  }
}

// A Chromium launch can hand the URL to an existing browser and exit, leaving
// the actual window under a different PID. Windows also lets a launcher exit
// while its browser tree stays alive. The room profile is unique to this app, so
// every process carrying that profile belongs to the room. Stop each tree, not
// only the PID that spawn returned.
function killProfile(profile) {
  if (!profile || !fs.existsSync(profile)) return false;
  if (process.platform === 'win32') {
    const script = [
      '$hits = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:BROSR_PROFILE) })',
      'foreach ($hit in $hits) { taskkill.exe /PID $hit.ProcessId /T /F 2>$null | Out-Null }',
      '$hits.Count',
    ].join('; ');
    const result = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      {
        env: { ...process.env, BROSR_PROFILE: profile },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 10000,
        windowsHide: true,
      }
    );
    return Number.parseInt(String(result.stdout || '0').trim(), 10) > 0;
  }
  try {
    const result = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' });
    const hits = String(result.stdout || '')
      .split(/\r?\n/)
      .filter((line) => line.includes(profile));
    for (const line of hits) {
      const pid = Number(line.trim().split(/\s+/)[0]);
      if (!pid || pid === process.pid) continue;
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // The process exited between listing and signaling.
      }
    }
    return hits.length > 0;
  } catch {
    return false;
  }
}

// A Windows launcher can exit while the browser it started keeps the profile
// open, so a dead pid is not proof the browser is gone. Ask for a process that
// still carries this room's profile. Other platforms hand back the browser pid
// from spawn, so the scan stays on Windows.
function profileAlive(profile) {
  if (process.platform !== 'win32' || !profile || !fs.existsSync(profile)) return false;
  const script = [
    '$hits = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:BROSR_PROFILE) })',
    '$hits.Count',
  ].join('; ');
  try {
    const result = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      {
        env: { ...process.env, BROSR_PROFILE: profile },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 10000,
        windowsHide: true,
      }
    );
    return Number.parseInt(String(result.stdout || '0').trim(), 10) > 0;
  } catch {
    return false;
  }
}

function roomProfiles() {
  try {
    return fs
      .readdirSync(RUN_DIR, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          (entry.name === 'profile' || entry.name.startsWith('profile-'))
      )
      .map((entry) => path.join(RUN_DIR, entry.name));
  } catch {
    return [];
  }
}

function stopProfiles() {
  return roomProfiles().map((profile) => killProfile(profile));
}

export function readRun() {
  try {
    return JSON.parse(fs.readFileSync(RUN_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function writeRun(run) {
  ensureDir(RUN_DIR);
  // The run file can hold a trusted input token, so only this user reads it.
  fs.writeFileSync(RUN_FILE, JSON.stringify(run, null, 2), { mode: 0o600 });
  return run;
}

export function roomId() {
  const bytes = new Uint8Array(3);
  crypto.getRandomValues(bytes);
  return `room-${[...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

// The room page reads the key from the fragment, so the relay never sees it.
export function roomUrl({
  host = '127.0.0.1',
  port,
  protocol = 'http:',
  room,
  key,
  name,
  roomName = 'Room',
  role = 'host',
  peer = 'host',
  panel = true,
  panelToken = null,
  trust = null,
  docs = null,
}) {
  // The landing page is the front door of a room. The room params below are
  // what mark it as the room tab, so no second fixture page is needed.
  const url = new URL(`${protocol}//${formatAddress(host, port)}/`);
  url.searchParams.set('role', role);
  url.searchParams.set('room', room);
  url.searchParams.set('peer', peer);
  url.searchParams.set('name', name);
  url.searchParams.set('rname', roomName);
  // The page connects to the relay on this port. Without it the page falls back
  // to 8787, which is wrong as soon as the first port is busy.
  url.searchParams.set('relay', String(port));
  // The app control channel carries its own token. The old value of 1 still
  // marks a room page, but it does not unlock the host controls.
  if (panel) url.searchParams.set('panel', panelToken || '1');
  // The key and the trusted token ride in the fragment, so neither reaches the
  // relay or a request line. The token opens the loopback agent and nothing
  // else, and only while a peer holds a grant.
  const fragment = [`k=${key}`];
  const trustPort = trust && (trust.agentPort || trust.port);
  if (trust && trustPort && trust.token) {
    fragment.push(`t=${trust.token}`, `tp=${trustPort}`);
  }
  // The docs token lets the host tab read and write the canvas and note
  // library. A guest invite never carries it, so a peer only sees the room copy.
  if (docs) fragment.push(`dt=${docs}`);
  url.hash = fragment.join('&');
  return url.toString();
}

// A guest link needs its own peer id. The room keys its member map by peer id,
// so a guest that reuses 'host' replaces the host entry and the panel never
// shows a second person.
export function guestId() {
  const bytes = new Uint8Array(2);
  crypto.getRandomValues(bytes);
  return `guest-${[...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

export function guestInvite({ host = '127.0.0.1', port, protocol, room, key, name = 'Guest', roomName = 'Room' }) {
  return roomUrl({
    host,
    port,
    protocol,
    room,
    key,
    name,
    roomName,
    role: 'peer',
    peer: guestId(),
    panel: false,
  });
}

// A Chromium room loads the bridge as an unpacked folder, so the build is a
// directory and not an XPI.
function ensureChromeBridge() {
  ensureDir(RUNTIME);
  return { dir: buildChrome(CHROME_BRIDGE).dir, built: true };
}

// The Chromium blocker is a release zip, not an add-on file. A cold start
// fetches and unpacks it once, and a later start reads the folder beside the
// bridge. A failed fetch leaves the room without a blocker and says so, so a
// network problem never stops the room.
async function ensureChromeBlocker() {
  ensureDir(RUNTIME);
  try {
    const hit = await stageBlocker(RUNTIME);
    return { dir: hit.dir, staged: Boolean(hit.staged), tag: hit.tag || null, error: null };
  } catch (error) {
    return { dir: blockerCopy(RUNTIME), staged: false, tag: null, error: error.message };
  }
}

// P-Stream is a Chrome Web Store CRX on Chromium. It stages beside the blocker,
// and a failed download leaves the room with the extensions it already has.
async function ensureChromePStream() {
  ensureDir(RUNTIME);
  try {
    const hit = await stagePStream(RUNTIME);
    return {
      dir: hit.dir,
      staged: Boolean(hit.staged),
      version: hit.version || null,
      error: null,
    };
  } catch (error) {
    return {
      dir: pstreamCopy(RUNTIME),
      staged: false,
      version: null,
      error: why(error),
    };
  }
}

// A prepared profile is the slow step. The app shows the result line by line,
// so this returns a report instead of only a path.
export async function prepare({ browser: browserId, bridge = true, onProgress, guest = false } = {}) {
  const browser = find(browserId);
  // A build that refuses the add-on cannot host a room. The reason is the same
  // one the setup screen shows, so nothing is hidden behind a silent launch.
  if (!browser.supported) {
    throw new Error(browser.reason || `${browser.name} cannot host a room`);
  }
  if (browser.family === 'chromium') {
    const profileDir = chromiumProfile(browser, guest);
    const existed = fs.existsSync(profileDir);
    if (typeof onProgress === 'function') {
      onProgress({ step: 1, total: 3, label: 'Building the bridge' });
    }
    const bridge = ensureChromeBridge();
    if (typeof onProgress === 'function') {
      onProgress({ step: 2, total: 3, label: 'Loading the blocker' });
    }
    const blocker = await ensureChromeBlocker();
    if (typeof onProgress === 'function') {
      onProgress({ step: 3, total: 3, label: 'Loading P-Stream' });
    }
    const pstream = await ensureChromePStream();
    // The bridge goes first, because the room panel lives in it. The blocker
    // and P-Stream follow when their folders are there.
    const lists = /brave/i.test(browser.id) ? await addBraveLists(browser.path, profileDir) : null;
    const dirs = [bridge.dir, blocker.dir, pstream.dir].filter(Boolean);
    ensureDir(profileDir);
    const pins = pinChromeExtension(profileDir, dirs);
    return {
      browser,
      profile: profileDir,
      bridge: { file: bridge.dir, built: bridge.built, version: bridgeVersion() },
      extension: bridge.dir,
      extensionDirs: dirs,
      pinned: pins.ids,
      extensions: dirs.length,
      reused: existed,
      blocker: Boolean(blocker.dir),
      listError: lists?.error || null,
      blockerError: blocker.error,
      pstream: Boolean(pstream.dir),
      pstreamError: pstream.error,
      staged: blocker.staged ? { tag: blocker.tag, dir: blocker.dir } : null,
    };
  }
  const bridgeInfo = bridge ? ensureBridge() : { file: BRIDGE, built: false };
  const profileDir = guest ? PROFILE_GUEST : PROFILE;
  const report = await prepareProfile(profileDir, {
    bridge: bridgeInfo.file,
    native: browser.native,
    // The first start of a profile opens it headless once to add the lists.
    lists: true,
    binary: browser.path,
    onProgress,
    // A room profile that already matches its inputs is ready as it stands, so
    // the second start of a room does not copy anything.
    reuse: true,
  });
  const extensions = report.safeBrowsing ? report.safeBrowsing.installed.length : 0;
  return {
    browser,
    profile: report.profile,
    bridge: {
      file: bridgeInfo.file,
      built: bridgeInfo.built,
      version: bridgeVersion(),
    },
    extensions,
    reused: Boolean(report.reused),
    blocker: Boolean(report.blocker),
    listError: report.safeBrowsing?.error || null,
    staged: report.safeBrowsing ? report.safeBrowsing.staged : null,
  };
}

function bridgeVersion() {
  try {
    const manifest = path.join(ROOT, 'bridge', 'manifest.json');
    return JSON.parse(fs.readFileSync(manifest, 'utf8')).version || null;
  } catch {
    return null;
  }
}

// A branded Chrome closes when its devtools pipe closes, and that pipe is what
// installs the add-ons. So a helper process owns both: it starts the window,
// installs each folder, reports the ids and stays alive beside the window. Every
// other build takes the flags on the command line and is spawned here.
export function trustHelperArgs(room, trust, family = 'gecko') {
  if (!trust || !trust.token) return null;
  const debugPort = Number(trust.debugPort || trust.port) || 0;
  if (!debugPort) return null;
  const args = [
    TRUST,
    `--debug-port=${debugPort}`,
    `--room=${room}`,
    `--token=${trust.token}`,
    `--family=${family}`,
  ];
  const agentPort = Number(trust.agentPort || 0) || 0;
  if (agentPort > 0) args.push(`--agent-port=${agentPort}`);
  return args;
}

function startTrustHelper(room, trust, family) {
  const args = trustHelperArgs(room, trust, family);
  if (!args) return null;
  const helper = spawn(process.execPath, args, {
    cwd: ROOT,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  helper.unref();
  return helper.pid;
}

async function launch(browser, args, dirs) {
  if (browser.family !== 'chromium' || !browser.branded) {
    const child = spawn(browser.path, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return { pid: child.pid, holderPid: null, ids: null, errors: [] };
  }
  const held = await holdChrome({ bin: browser.path, args, dirs, state: RUN_DIR });
  if (!held.pid) {
    killTree(held.holderPid);
    const detail = held.errors.map((hit) => hit.error).filter(Boolean).join('; ');
    throw new Error(`${browser.name} did not load its add-ons${detail ? `: ${detail}` : ''}`);
  }
  return { pid: held.pid, holderPid: held.holderPid, ids: held.ids, errors: held.errors };
}

// A packaged bundle places the Rust relay next to host/ under ../relay/.
export function stagedRelayBinary(root = ROOT, platform = process.platform) {
  const name = platform === 'win32' ? 'brosr-relay.exe' : 'brosr-relay';
  const candidate = path.join(root, 'relay', name);
  try {
    return fs.statSync(candidate).isFile() ? candidate : '';
  } catch {
    return '';
  }
}

// One room at a time. A second start stops the first, because two relays on one
// port and two windows on one profile would fight.
// Build the command and environment for the room relay. Priority order:
// 1. Explicit RELAY_BIN override
// 2. Auto-discovered staged ../relay/brosr-relay(.exe) beside host/
// 3. Node relay (spike/relay.js) portable fallback
export function relayLaunch({
  host,
  port,
  docsDir,
  docsToken,
  relayBin = process.env.RELAY_BIN || '',
  root = ROOT,
  platform = process.platform,
}) {
  const baseEnv = {
    PORT: String(port),
    HOST: host,
    BROSR_DOCS_DIR: docsDir,
    BROSR_DOCS_TOKEN: docsToken,
  };
  const explicit = String(relayBin || '').trim();
  const staged = explicit ? '' : stagedRelayBinary(root, platform);
  const binary = explicit || staged;
  if (binary) {
    return {
      command: binary,
      args: [],
      source: explicit ? 'env' : 'staged',
      env: {
        ...baseEnv,
        LANDING: path.join(root, 'landing'),
        FIXTURES: path.join(root, 'spike', 'fixtures'),
        ASSETS: path.join(root, 'assets'),
        MEDIA: path.join(root, 'spike', '.runtime'),
      },
    };
  }
  return {
    command: process.execPath,
    args: [root === ROOT ? RELAY : path.join(root, 'spike', 'relay.js')],
    source: 'node',
    env: baseEnv,
  };
}

export async function start(options = {}) {
  const previous = readRun();
  if (previous) stop();

  // Each leg is timed, because the whole wait is the sum of three steps and the
  // report says which one cost the time.
  const began = Date.now();
  const browser = find(options.browser);
  const room = options.room || roomId();
  const name = options.name || 'Host';
  const roomName = options.roomName || 'Room';
  const key = newRoomKey();
  // The app control panel talks to the host room tab over a local panel peer.
  // This token keeps a guest from sending the same app command.
  const panelToken = crypto.randomBytes(18).toString('base64url');
  // The docs folder holds the host canvas and note library. It sits beside the
  // run file, which is the app data folder in a packaged run.
  const docsDir = ensureDir(path.join(STATE, 'docs'));
  const docsToken = crypto.randomBytes(24).toString('base64url');
  // Trusted input follows the browser family. Gecko opens a BiDi session and
  // Chromium a CDP one, and the helper picks its client from the family.
  let trust = null;
  if (options.trusted) {
    const { debugPort, agentPort } = await allocateTrustPorts();
    trust = {
      token: crypto.randomBytes(32).toString('base64url'),
      debugPort,
      agentPort,
      port: agentPort,
    };
  }

  // Check the dedicated relay while the browser profile is being prepared.
  const relayChoice = dedicatedRelay(options.relayUrl ?? (options.port ? 'local' : undefined), room);
  const preparation = prepare({ browser: browser.id }).then((prepared) => ({
    prepared,
    preparedAt: Date.now(),
  }));
  let relayPid = null;
  const selection = relayChoice.then(async (remote) => {
    if (remote) return remote;
    const host = bindHost();
    const port = Number(options.port) || (await freePort(8787, host));
    const spec = relayLaunch({ host, port, docsDir, docsToken });
    const relay = spawn(spec.command, spec.args, {
      cwd: ROOT,
      env: { ...process.env, ...spec.env },
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    await new Promise((resolve, reject) => {
      relay.once('spawn', resolve);
      relay.once('error', reject);
    });
    relay.unref();
    relayPid = relay.pid;
    return { host, port, protocol: 'http:' };
  });
  const [profileResult, relayResult] = await Promise.allSettled([preparation, selection]);
  const failed = [profileResult, relayResult].find((result) => result.status === 'rejected');
  if (failed) {
    killTree(relayPid);
    throw failed.reason;
  }
  const { prepared, preparedAt } = profileResult.value;
  const { host, port, protocol } = relayResult.value;
  const remote = protocol === 'https:';
  if (!remote && (!relayPid || !(await waitForRelay(port, host)))) {
    killTree(relayPid);
    throw new Error(`the relay did not answer on port ${port}`);
  }
  const relayAt = Date.now();

  const url = roomUrl({
    host,
    port,
    protocol,
    room,
    key,
    name,
    roomName,
    panelToken,
    trust,
    docs: remote ? null : docsToken,
  });
  const args = launchArgs(browser, {
    profile: prepared.profile,
    url,
    headless: Boolean(options.headless),
    extension: prepared.extensionDirs || prepared.extension || null,
    remotePort: trust ? trust.debugPort || trust.port : null,
  });
  const launched = await launch(browser, args, prepared.extensionDirs || []).catch((error) => {
    killTree(relayPid);
    throw error;
  });
  const launchedAt = Date.now();

  // The helper waits for the room tab, then binds its listener only when the
  // page reports a granted peer. A room with no grant keeps the port closed.
  const helperPid = startTrustHelper(room, trust, browser.family);

  const run = writeRun({
    ok: true,
    started: new Date().toISOString(),
    browser: { id: browser.id, name: browser.name, path: browser.path, family: browser.family },
    room,
    roomName,
    name,
    host,
    port,
    protocol,
    docsDir,
    url,
    panelToken,
    invite: guestInvite({ host, port, protocol, room, key, roomName }),
    profile: prepared.profile,
    relayPid,
    browserPid: launched.pid,
    // The helper that holds the devtools pipe on a branded Chrome. It exits
    // with the window, and stop closes it with the window.
    pipePid: launched.holderPid,
    extensionIds: launched.ids,
    extensionErrors: launched.errors.length ? launched.errors : null,
    // The token stays here. Only the helper and the room tab read it, and the
    // status command reports the port and the helper without the token.
    trust: trust
      ? {
          port: trust.agentPort,
          debugPort: trust.debugPort,
          agentPort: trust.agentPort,
          token: trust.token,
          helperPid,
          url: `http://127.0.0.1:${trust.agentPort}`,
        }
      : null,
    bridge: prepared.bridge,
    extensions: prepared.extensions,
    pstream: prepared.pstream,
    pstreamError: prepared.pstreamError,
    timings: {
      prepareMs: preparedAt - began,
      relayMs: relayAt - preparedAt,
      launchMs: launchedAt - relayAt,
      totalMs: launchedAt - began,
      reused: Boolean(prepared.reused),
    },
  });
  return run;
}

export function stop() {
  const run = readRun();
  const joined = readJoin();
  const relay = run ? killTree(run.relayPid) : false;
  const browser = run ? killTree(run.browserPid) : false;
  // The pipe helper shares the window's process group, so it goes with it. A
  // helper that outlived a failed launch is closed here too.
  if (run && run.pipePid) killTree(run.pipePid);
  // The helper closes the listener before it exits. Killing it here is the
  // app-exit rule, so no control channel outlives the room.
  const trust = run && run.trust && run.trust.helperPid ? killTree(run.trust.helperPid) : false;
  const guest = joined ? killTree(joined.browserPid) : false;
  if (joined && joined.pipePid) killTree(joined.pipePid);
  const profiles = stopProfiles();
  const profileStopped = profiles.some(Boolean);
  for (const file of [RUN_FILE, JOIN_FILE]) {
    try {
      fs.rmSync(file);
    } catch {
      // A second stop has nothing to remove.
    }
  }
  if (!run && !joined) {
    return {
      ok: true,
      stopped: profileStopped,
      reason: profileStopped ? 'stale room browser stopped' : 'no room is running',
    };
  }
  return {
    ok: true,
    stopped: relay || browser || guest || profileStopped,
    relay,
    browser,
    guest,
    profileStopped,
    room: run ? run.room : joined.room,
  };
}

export function readJoin() {
  try {
    return JSON.parse(fs.readFileSync(JOIN_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function writeJoin(run) {
  ensureDir(RUN_DIR);
  // The join file carries the app panel token, so only this user reads it.
  fs.writeFileSync(JOIN_FILE, JSON.stringify(run, null, 2), { mode: 0o600 });
  return run;
}

// Join a room someone invited this machine to. The link decides the relay, so
// this launches one browser on the guest profile and keeps no local relay.
// Every address in the link was checked against the loopback and tailnet rules
// before the first byte is written to disk.
export async function joinRoom({ url, browser: browserId, name = '' } = {}) {
  const link = parseInviteLink(url);
  const previous = readJoin();
  if (previous && alive(previous.browserPid)) killTree(previous.browserPid);
  if (previous && previous.pipePid) killTree(previous.pipePid);

  const available = detect();
  const chosen = browserId || (available[0] && available[0].id);
  if (!chosen) throw new Error('No browser can join a room. Run detect to see the builds.');
  const browser = find(chosen);
  if (!browser.supported) {
    throw new Error(browser.reason || `${browser.name} cannot join a room`);
  }

  const guestName = String(name || link.name || 'Guest').trim() || 'Guest';
  // The invite names the guest 'Guest'. The person who joins has a name in
  // this app, so it replaces the URL parameter the room tab reads as its own.
  const openUrl = new URL(link.url);
  openUrl.searchParams.set('name', guestName);
  // The invite names one default peer. Every app join needs its own id, or two
  // people using the same link replace each other in the room roster.
  const peer = guestId();
  openUrl.searchParams.set('peer', peer);
  // The app reads the people list from this tab. The token stays in the join
  // record and the tab URL, so another peer cannot ask this browser for it.
  const panelToken = crypto.randomBytes(18).toString('base64url');
  openUrl.searchParams.set('panel', panelToken);
  const prepared = await prepare({ browser: browser.id, guest: true });
  const args = launchArgs(browser, {
    profile: prepared.profile,
    url: openUrl.toString(),
    extension: prepared.extensionDirs || prepared.extension || null,
  });
  const launched = await launch(browser, args, prepared.extensionDirs || []);

  return writeJoin({
    ok: true,
    joined: true,
    started: new Date().toISOString(),
    browser: { id: browser.id, name: browser.name, path: browser.path, family: browser.family },
    room: link.room,
    roomName: link.roomName || 'Room',
    host: link.host,
    port: link.relayPort,
    protocol: link.protocol,
    url: openUrl.toString(),
    name: guestName,
    peer,
    panelToken,
    profile: prepared.profile,
    browserPid: launched.pid,
    pipePid: launched.holderPid,
    bridge: prepared.bridge,
    extensions: prepared.extensions,
  });
}

// Reopen the browser for a room that is already open. The relay and the room
// file stay as they are, so this brings the same room, profile and invite back
// instead of starting a second room. A guest uses its join file the same way.
export async function reopen({ guest = false } = {}) {
  const run = guest ? null : readRun();
  if (run) {
    if (alive(run.browserPid) || profileAlive(run.profile)) {
      return { ...run, reopened: false, alreadyOpen: true };
    }
    const host = run.host || '127.0.0.1';
    const ready = run.protocol === 'https:'
      ? await relayStatus(run)
      : alive(run.relayPid) && (await relayReady(run.port, host));
    if (!ready) throw new Error('The room relay is closed. Start a new room.');
    const browser = find(run.browser.id);
    const prepared = await prepare({ browser: browser.id });
    const args = launchArgs(browser, {
      profile: prepared.profile,
      url: run.url,
      extension: prepared.extensionDirs || prepared.extension || null,
      remotePort:
        run.trust && (run.trust.debugPort || run.trust.port)
          ? run.trust.debugPort || run.trust.port
          : null,
    });
    const launched = await launch(browser, args, prepared.extensionDirs || []);
    const helperPid =
      run.trust && run.trust.helperPid && alive(run.trust.helperPid)
        ? run.trust.helperPid
        : startTrustHelper(run.room, run.trust, browser.family);
    const next = writeRun({
      ...run,
      browserPid: launched.pid,
      pipePid: launched.holderPid,
      profile: prepared.profile,
      bridge: prepared.bridge,
      extensions: prepared.extensions,
      ...(launched.ids ? { extensionIds: launched.ids } : {}),
      trust: run.trust ? { ...run.trust, helperPid } : null,
      reopenedAt: new Date().toISOString(),
    });
    return { ...next, reopened: true };
  }

  const join = readJoin();
  if (!join) throw new Error('No room or guest browser is open.');
  if (alive(join.browserPid) || profileAlive(join.profile)) {
    return { ...join, reopened: false, alreadyOpen: true };
  }
  const browser = find(join.browser.id);
  const prepared = await prepare({ browser: browser.id, guest: true });
  const args = launchArgs(browser, {
    profile: prepared.profile,
    url: join.url,
    extension: prepared.extensionDirs || prepared.extension || null,
  });
  const launched = await launch(browser, args, prepared.extensionDirs || []);
  const next = writeJoin({
    ...join,
    browserPid: launched.pid,
    pipePid: launched.holderPid,
    profile: prepared.profile,
    bridge: prepared.bridge,
    extensions: prepared.extensions,
    ...(launched.ids ? { extensionIds: launched.ids } : {}),
    reopenedAt: new Date().toISOString(),
  });
  return { ...next, reopened: true };
}

// A machine that joined someone else's room runs no local relay, so it has no
// room.json. Its join file is the record, and the relay it reports on is the
// one the invite named.
async function guestStatus() {
  const join = readJoin();
  if (!join) return { ok: true, running: false };
  const browser = alive(join.browserPid);
  const link = await relayStatus(join);
  const ready = Boolean(link);
  // The app counts people. A relay that has the distinct count reports it, and
  // an older relay only has sockets, which is the closest number it can give.
  const peers = link ? (Number.isFinite(link.people) ? link.people : link.peers) : 0;
  // On Windows the launcher that spawn returns can exit while the browser it
  // started stays up, so a dead pid alone does not mean the guest is gone. Ask
  // for a process that still carries the room profile.
  const browserOpen = browser || profileAlive(join.profile);
  return {
    ...join,
    role: 'peer',
    running: browserOpen || peers > 0,
    relayAlive: ready,
    browserAlive: browserOpen,
    relayReady: ready,
    peers,
  };
}

export async function status({ guest = false } = {}) {
  if (guest) return guestStatus();
  const run = readRun();
  if (!run) return guestStatus();
  const remote = run.protocol === 'https:';
  const localAlive = alive(run.relayPid);
  const browser = alive(run.browserPid);
  const link = remote || localAlive ? await relayStatus(run) : null;
  const ready = Boolean(link);
  const peers = link ? (Number.isFinite(link.people) ? link.people : link.peers) : 0;
  // The first peer proves the page loaded and the bridge ran. That wait is the
  // start time a person feels, so it is recorded once and kept for the order.
  if (peers > 0 && !run.liveMs) {
    run.liveMs = Date.now() - Date.parse(run.started);
    writeRun(run);
    rememberStart(run.browser.id, run.liveMs);
  }
  // The pid from spawn can be a Windows launcher that exits at once. The room
  // profile is unique to this app, so a process carrying it is the browser.
  const browserOpen = browser || profileAlive(run.profile);
  return {
    ...run,
    running: localAlive || browserOpen || peers > 0,
    relayAlive: remote ? ready : localAlive,
    browserAlive: browserOpen,
    relayReady: ready,
    peers,
  };
}

export { RUN_FILE, PROFILE };
