// The landing page is Live tabs, a row of four media cards and the room apps.
// This check reads boxes at six widths, the label sizes and contrast, and the
// Live tabs rows: faults the link check cannot see.
//
//   node scripts/check-landing-layout.mjs
//   BROSR_CHECK_BROWSER=/path/to/chrome node scripts/check-landing-layout.mjs
//   BROSR_SHOTS=/tmp/shots node scripts/check-landing-layout.mjs
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createBrowserLog, describeSilentRenderer } from './lane-diagnostics.mjs';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIVE = process.env.BROSR_RELAY || '';
const SHOTS = process.env.BROSR_SHOTS || '';
const WIDTHS = [1440, 1024, 900, 760, 640, 360];
const BROWSERS = [
  process.env.BROSR_CHECK_BROWSER,
  '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round = (value) => Math.round(value * 10) / 10;

async function freePort(start) {
  for (let port = start; port < start + 40; port += 1) {
    const open = await new Promise((resolve) => {
      const server = net.createServer();
      server.once('error', () => resolve(false));
      server.once('listening', () => server.close(() => resolve(true)));
      server.listen(port, '127.0.0.1');
    });
    if (open) return port;
  }
  throw new Error(`no free port from ${start}`);
}

async function waitFor(fn, label, timeout = 15000) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeout) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(120);
  }
  throw new Error(`timeout: ${label}${last ? ` (${last.message})` : ''}`);
}

class Tab {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (!message.id) return;
      const held = this.pending.get(message.id);
      if (!held) return;
      this.pending.delete(message.id);
      if (message.error) held.reject(new Error(JSON.stringify(message.error)));
      else held.resolve(message.result);
    });
  }

  send(method, params = {}, timeoutMs = 15000) {
    return this.sendOnce(method, params, timeoutMs);
  }

  // A busy renderer can drop the navigate reply while the page itself loads.
  // The page change is then made from inside the renderer, and the readiness
  // wait after it decides whether the page arrived.
  async navigate(url, timeoutMs = 20000) {
    const started = Date.now();
    try {
      return await this.sendOnce('Page.navigate', { url }, timeoutMs);
    } catch (error) {
      if (!String(error.message).startsWith('cdp timeout')) throw error;
      const answered = await this.sendOnce(
        'Runtime.evaluate',
        { expression: '1 + 1', returnByValue: true },
        5000
      )
        .then((out) => Boolean(out && out.result && out.result.value === 2))
        .catch(() => false);
      if (!answered) {
        throw new Error(
          `the page stopped answering after Page.navigate timed out: ${describeSilentRenderer({
            url,
            elapsedMs: Date.now() - started,
            socketOpen: this.ws.readyState === 1,
            child: chrome,
            browserLog,
          })}`
        );
      }
      await this.sendOnce(
        'Runtime.evaluate',
        { expression: `location.href = ${JSON.stringify(url)}` },
        5000
      ).catch(() => null);
      console.log('  Page.navigate did not answer, set the location from the page');
      return { fallback: true };
    }
  }

  sendOnce(method, params = {}, timeoutMs = 15000) {
    const id = (this.nextId += 1);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`cdp timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const out = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (out.exceptionDetails) {
      throw new Error(out.exceptionDetails.text + ' ' + (out.exceptionDetails.exception?.description || ''));
    }
    return out.result.value;
  }
}

// One snapshot answers every lane, so a failure names the box that moved.
const SNAPSHOT = `(() => {
  const round = (value) => Math.round(value * 100) / 100;
  const box = (node) => {
    const rect = node.getBoundingClientRect();
    return { left: round(rect.left), top: round(rect.top), right: round(rect.right), bottom: round(rect.bottom), height: round(rect.height) };
  };
  const cards = [...document.querySelectorAll('.media-card')].map((card) => {
    const name = card.querySelector('.tile-name');
    const foot = card.querySelector('.media-card-foot');
    return {
      cls: card.className,
      ...box(card),
      footHeight: box(foot).height,
      footSpill: round(Math.max(...[...foot.children].map((node) => node.getBoundingClientRect().right)) - card.getBoundingClientRect().right),
      clipped: name.scrollWidth - name.clientWidth,
    };
  });
  const labels = [...document.querySelectorAll('.tile-name, .workspace-title, .live-title, .live-note, .live-count, .live-owner-name, .live-role, .live-tab-title, .live-tab-host, .live-empty, .live-action, .live-state, .live-stop, .live-play')].map((node) => ({
    cls: node.className,
    size: round(parseFloat(getComputedStyle(node).fontSize)),
  }));
  return {
    inner: innerWidth,
    scroll: document.scrollingElement.scrollWidth,
    cards,
    labels,
    live: box(document.querySelector('.live')),
    deck: box(document.querySelector('.deck-media')),
  };
})()`;

const browser = BROWSERS.find((file) => fs.existsSync(file));
if (!browser) {
  console.error('No Chromium found. Set BROSR_CHECK_BROWSER to one.');
  process.exit(1);
}

let relay = null;
let base = LIVE.replace(/\/$/, '');
const profile = await mkdtemp(path.join(tmpdir(), 'brosr-landing-layout-'));
let chrome = null;
const browserLog = createBrowserLog();
let tab = null;
const failures = [];
const fail = (message) => {
  failures.push(message);
  console.error(`  FAIL ${message}`);
};
const pass = (message) => console.log(`  ok ${message}`);
const same = (values) => Math.max(...values) - Math.min(...values) <= 0.5;

let laneRetry = false;

try {
  if (!base) {
    const port = await freePort(9620);
    base = `http://127.0.0.1:${port}`;
    relay = spawn(process.execPath, [path.join(root, 'spike', 'relay.js')], {
      cwd: root,
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', RELAY_QUIET: '1' },
      stdio: 'ignore',
    });
    await waitFor(async () => (await fetch(`${base}/health`)).ok, 'relay');
  }
  console.log(`relay ${base}, browser ${path.basename(browser)}`);

  const devPort = await freePort(9745);
  chrome = spawn(
    browser,
    [
      '--headless=new',
      `--remote-debugging-port=${devPort}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-extensions',
      '--window-size=1440,1000',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );
  chrome.stderr.on('data', (chunk) => browserLog.push(chunk));
  const cdp = `http://127.0.0.1:${devPort}`;
  await waitFor(async () => (await fetch(`${cdp}/json/version`)).ok, 'devtools endpoint');

  const target = await (await fetch(`${cdp}/json/new?about:blank`, { method: 'PUT' })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('debug socket')), { once: true });
  });
  tab = new Tab(ws);
  await tab.send('Page.enable');
  await tab.send('Runtime.enable');

  async function visit(width, height) {
    await tab.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await tab.navigate(`${base}/`);
    await waitFor(
      () => tab.eval('document.readyState === "complete" && document.querySelectorAll(".media-card").length >= 4'),
      'the landing page'
    );
    await tab.eval('document.fonts.ready');
    await sleep(250);
    return tab.eval(SNAPSHOT);
  }

  async function shot(name, width, height) {
    if (!SHOTS) return;
    await tab.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await sleep(250);
    const out = await tab.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(SHOTS, `landing-${name}.png`), Buffer.from(out.data, 'base64'));
  }

  // 1. Every width keeps the page inside the window and every card name whole,
  // in the column count the stylesheet promises.
  for (const width of WIDTHS) {
    const page = await visit(width, width < 700 ? 2000 : 1200);
    if (page.scroll > page.inner + 1) {
      fail(`${width} px scrolls sideways by ${page.scroll - page.inner} px`);
    } else {
      pass(`${width} px does not scroll sideways`);
    }
    const broken = page.cards.filter((card) => card.footSpill > 0.5 || card.clipped > 1);
    if (broken.length) {
      fail(`${width} px cuts off ${broken.map((card) => card.cls.split(' ').pop()).join(', ')}`);
    }
    const want = width > 1024 ? 4 : width > 560 ? 2 : 1;
    const got = page.cards.filter((card) => Math.abs(card.top - page.cards[0].top) < 1).length;
    if (got !== want) fail(`${width} px puts ${got} cards in a row and not ${want}`);
    else pass(`${width} px puts ${want} cards in a row`);
  }

  // 2. The four cards are one set, and they share the column with Live tabs.
  const wide = await visit(1440, 1200);
  if (!same(wide.cards.map((card) => card.height)) || !same(wide.cards.map((card) => card.footHeight))) {
    fail(`the cards differ in height: ${wide.cards.map((card) => card.height).join(', ')}`);
  } else {
    pass(`all four cards are ${round(wide.cards[0].height)} px tall`);
  }
  if (Math.abs(wide.live.left - wide.deck.left) > 0.5 || Math.abs(wide.live.right - wide.deck.right) > 0.5) {
    fail('Live tabs and the media cards do not share their edges');
  } else {
    pass('Live tabs and the media cards share their edges');
  }

  // 3. Labels are readable.
  const small = wide.labels.filter((label) => label.size < 11.5);
  if (small.length) {
    fail(`a label is smaller than 11.5 px: ${[...new Set(small.map((label) => `${label.cls} at ${label.size} px`))].join(', ')}`);
  } else {
    pass('every label is at least 11.5 px');
  }

  // 4. Muted and card text stay readable in both colour schemes. The lane
  // paints every background behind the text, so a tint is measured as seen.
  const CONTRAST = `(() => [['.live-note'], ['.live-empty'], ['.tile-name']].map(([selector]) => {
    const node = document.querySelector(selector);
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const paint = (css) => { ctx.fillStyle = css; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data]; };
    const chain = [];
    for (let at = node; at; at = at.parentElement) chain.unshift(getComputedStyle(at).backgroundColor);
    paint('#ffffff');
    let ground;
    for (const colour of chain) ground = paint(colour);
    const ink = paint(getComputedStyle(node).color);
    const lum = (rgb) => {
      const f = (v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
      return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
    };
    const a = lum(ink);
    const b = lum(ground);
    return { selector, ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) };
  }))()`;
  for (const scheme of ['light', 'dark']) {
    await tab.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: scheme }],
    });
    await visit(1440, 1200);
    await sleep(600);
    for (const { selector, ratio } of await tab.eval(CONTRAST)) {
      if (ratio < 4.5) fail(`${scheme} ${selector} is ${ratio.toFixed(2)}:1`);
      else pass(`${scheme} ${selector} is ${ratio.toFixed(2)}:1`);
    }
  }

  // 11. Live tabs are offers, not instructions. The core sends one group per
  // person with the host first, and the page must keep that order. Every row
  // starts at Join until someone joins it, a click joins one row, and Stop
  // puts that row back without closing anything. A hidden section with two
  // offers is a page a peer cannot use.
  const LIVE = `(async () => {
    const fixture = {
      role: 'peer',
      peerId: 'peer-2',
      hostId: 'host-1',
      joined: [],
      groups: [
        {
          ownerId: 'host-1',
          owner: 'Ana',
          role: 'host',
          tabs: [{ key: '1', url: 'https://www.youtube.com/watch?v=1', title: 'A long film', playing: true }],
        },
        {
          ownerId: 'peer-3',
          owner: 'Bo',
          role: 'control',
          tabs: [{ key: '2', url: 'https://example.com/notes', title: 'Notes for the room', playing: false }],
        },
      ],
    };
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    // The lane stands in for the core. It records what the page asked for and
    // answers with the state that request would produce.
    const sent = [];
    const push = (state) => {
      document.documentElement.dataset.brosrTabs = JSON.stringify(state);
      window.postMessage({ source: 'brosr-tabs', type: 'state', state: state }, location.origin);
    };
    window.addEventListener('message', (event) => {
      if (event.source !== window) return;
      const message = event.data;
      if (!message || message.source !== 'brosr-app') return;
      if (message.type === 'join-tab') {
        sent.push({ type: 'join-tab', key: message.key });
        push(Object.assign({}, fixture, { joined: [message.key] }));
      }
      if (message.type === 'leave-tab') {
        sent.push({ type: 'leave-tab', key: message.key });
        push(Object.assign({}, fixture, { joined: [] }));
      }
    });
    // Asks the lane for a real pointer click and waits until it has landed.
    const press = async (node) => {
      node.scrollIntoView({ block: 'center' });
      const rect = node.getBoundingClientRect();
      window.__press = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      for (let i = 0; i < 100 && window.__press; i += 1) await wait(50);
    };
    push(fixture);
    for (let i = 0; i < 30; i += 1) {
      if (document.querySelectorAll('.live-row').length === 2) break;
      await wait(100);
    }
    const section = document.querySelector('.live');
    const groups = [...document.querySelectorAll('.live-group')];
    const rows = () => [...document.querySelectorAll('.live-row')];
    const box = (node) => {
      const rect = node.getBoundingClientRect();
      return { left: rect.left, right: rect.right };
    };
    const sectionBox = section ? box(section) : null;
    const pageBox = box(document.querySelector('.page'));
    // A joined row reports through a state pill and a Stop button, so the lane
    // reads both shapes instead of assuming one button per row.
    const actionText = (row) => {
      const button = row.querySelector('.live-action');
      if (button) return button.textContent.trim();
      const state = row.querySelector('.live-state');
      return state ? state.textContent.trim() : '';
    };
    const startRows = rows();
    const buttons = startRows.map((row) => row.querySelector('.live-action'));
    const titles = startRows.map((row) => row.querySelector('.live-tab-title').textContent.trim());
    const plays = startRows.map((row) => {
      const play = row.querySelector('.live-play');
      return play ? play.textContent.trim() : '';
    });
    const labels = startRows.map(actionText);
    const pressed = buttons.map((button) => (button ? button.getAttribute('aria-pressed') : null));
    // A row is a choice. The click reaches the core, and the answer turns that
    // one row into Synced with a Stop beside it.
    const open = startRows[0] ? startRows[0].querySelector('.live-action') : null;
    if (open) await press(open);
    await wait(80);
    for (let i = 0; i < 40; i += 1) {
      if (rows()[0] && actionText(rows()[0]) === 'Synced') break;
      await wait(50);
    }
    const afterJoin = rows().map(actionText);
    const stopButton = rows()[0] ? rows()[0].querySelector('.live-stop') : null;
    const stopHeight = stopButton ? stopButton.getBoundingClientRect().height : 0;
    const stopLabel = stopButton ? stopButton.textContent.trim() : '';
    if (stopButton) await press(stopButton);
    // The row repaints at once, and the message the click queued arrives on a
    // later task. The lane waits for that task, not only for the paint.
    await wait(120);
    for (let i = 0; i < 40; i += 1) {
      if (rows()[0] && actionText(rows()[0]) === 'Join') break;
      await wait(50);
    }
    const afterStop = rows().map(actionText);
    return {
      hidden: !section || section.hidden,
      rows: rows().length,
      owners: groups.map((group) => group.querySelector('.live-owner-name').textContent.trim()),
      roles: groups.map((group) => group.querySelector('.live-role').textContent.trim()),
      titles: titles,
      plays: plays,
      labels: labels,
      pressed: pressed,
      afterJoin: afterJoin,
      afterStop: afterStop,
      stop: stopLabel,
      stopHeight: stopHeight,
      stopped: rows().every((row) => !row.querySelector('.live-stop')),
      sent: sent,
      empty: document.querySelector('.live-empty').getClientRects().length > 0,
      count: document.querySelector('.live-count').textContent.trim(),
      overflow:
        sectionBox === null
          ? null
          : Math.max(0, ...rows().map((row) => box(row).right - sectionBox.right)),
      insidePage:
        sectionBox === null
          ? false
          : sectionBox.left >= pageBox.left - 0.5 && sectionBox.right <= pageBox.right + 0.5,
    };
  })()`;
  let done = false;
  const running = tab.eval(LIVE).finally(() => { done = true; });
  while (!done) {
    const at = await tab.eval('window.__press || null');
    if (at) {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await tab.send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: 'left', clickCount: 1 });
      }
      await tab.eval('window.__press = null');
    }
    await sleep(50);
  }
  const live = await running;
  if (live.hidden) {
    fail('the Live tabs section stays hidden with two offers');
  } else {
    if (live.owners.join(',') !== 'Ana,Bo') {
      fail(`the Live tabs section groups as ${live.owners.join(', ') || 'nothing'} and not the host first`);
    } else {
      pass(`Live tabs puts ${live.owners[0]} (${live.roles[0]}) first and ${live.owners[1]} second`);
    }
    if (live.rows !== 2 || live.titles[0] !== 'A long film' || live.titles[1] !== 'Notes for the room') {
      fail(`Live tabs draws ${live.rows} rows as ${live.titles.join(', ') || 'nothing'}`);
    } else {
      pass('Live tabs draws one row per offer under its owner');
    }
    if (live.labels.join(',') !== 'Join,Join' || live.pressed.join(',') !== 'false,false') {
      fail(`Live tabs starts with ${live.labels.join(', ') || 'no rows'} and pressed ${live.pressed.join(', ')}`);
    } else {
      pass('every Live tab starts at Join and none is pressed');
    }
    if (live.empty || !live.count.startsWith('2 tabs')) {
      fail(`Live tabs shows the empty state ${live.empty ? 'on' : 'off'} beside the count "${live.count}"`);
    } else {
      pass('Live tabs counts 2 tabs and hides the empty state');
    }
    if (live.plays.join(',') !== 'Playing,Paused') {
      fail(`Live tabs shows ${live.plays.join(', ') || 'no playback state'} on two offers`);
    } else {
      pass('Live tabs shows Playing and Paused on the offers that report one');
    }
    if (!live.sent.some((entry) => entry.type === 'join-tab' && entry.key === '1')) {
      fail('a click on a Live tab row sends no join');
    } else if (live.afterJoin.join(',') !== 'Synced,Join') {
      fail(`a joined row reads ${live.afterJoin.join(', ') || 'nothing'} beside ${live.afterJoin[1] || 'nothing'}`);
    } else {
      pass('a click joins one row as Synced and leaves the other at Join');
    }
    if (!live.sent.some((entry) => entry.type === 'leave-tab' && entry.key === '1')) {
      fail('Stop sends no leave to the core');
    } else if (live.stop !== 'Stop' || live.afterStop.join(',') !== 'Join,Join') {
      fail(`Stop reads ${live.stop || 'nothing'} and the rows after it read ${live.afterStop.join(', ')}`);
    } else {
      pass('Stop asks the core to leave and puts the row back to Join');
    }
    if (!live.stopped) {
      fail('a stopped row keeps its Stop control');
    } else if (live.stopHeight < 24) {
      fail(`the Stop control is ${round(live.stopHeight)} px tall`);
    } else {
      pass(`the Stop control is ${round(live.stopHeight)} px tall`);
    }
    if (live.overflow > 0.5) {
      fail(`a Live tab row runs ${live.overflow} px past its section`);
    } else {
      pass('Live tab rows stay inside the section');
    }
    if (!live.insidePage) {
      fail('the Live tabs section reaches outside the page column');
    } else {
      pass('the Live tabs section sits inside the page column');
    }
  }

  if (SHOTS) {
    await tab.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: 'dark' }],
    });
    await visit(1440, 1200);
    await shot('wide', 1440, 1200);
    await shot('narrow', 760, 2400);
    await tab.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: 'light' }],
    });
    await visit(1440, 1200);
    await shot('wide-light', 1440, 1200);
    await shot('narrow-light', 760, 2400);
  }

  if (failures.length) {
    throw new Error(`${failures.length} layout fault${failures.length === 1 ? '' : 's'}`);
  }
  console.log('PASS: the landing cards and Live tabs hold their layout');
} catch (error) {
  const message = String((error && error.message) || error);
  // A fresh Chrome can come up with a renderer that never answers, and the
  // lane then fails before it reads a box. One relaunch gives the lane a new
  // browser without weakening a check.
  if (!process.env.BROSR_LANE_RETRY && message.includes('Page.navigate')) {
    laneRetry = true;
    console.error(`FAIL, relaunching once: ${message}`);
  } else {
    console.error(`FAIL: ${message}`);
    process.exitCode = 1;
  }
} finally {
  if (tab) tab.ws.close();
  if (chrome) {
    chrome.kill('SIGTERM');
    await sleep(600);
    chrome.kill('SIGKILL');
  }
  if (relay) relay.kill('SIGTERM');
  await rm(profile, { recursive: true, force: true });
}

if (laneRetry) {
  console.error('the browser stopped answering, running the lane again in a fresh one');
  const again = spawnSync(process.execPath, process.argv.slice(1), {
    stdio: 'inherit',
    env: { ...process.env, BROSR_LANE_RETRY: '1' },
  });
  process.exit(again.status === null ? 1 : again.status);
}
