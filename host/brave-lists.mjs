// Brave blocks ads by itself and does not read a list written into its settings
// file until it is added on its settings page. So the first prepare of a Brave
// profile opens it headless, adds the lists there, and waits for the download.
// Brave keeps them up to date afterwards.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { LISTS } from '../zen/safe-browsing.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The lists Brave has not downloaded yet, read from the profile itself.
export function missingBraveLists(profile) {
  let subs = {};
  try {
    const state = JSON.parse(fs.readFileSync(path.join(profile, 'Local State'), 'utf8'));
    subs = state.brave?.ad_block?.list_subscriptions || {};
  } catch {
    // A new profile has no settings file yet.
  }
  return LISTS.map((list) => list.url).filter(
    (url) => !Number(subs[url]?.last_successful_update_attempt || 0)
  );
}

async function until(check, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const hit = await check();
    if (hit) return hit;
    await sleep(500);
  }
  throw new Error(`${label} timed out`);
}

export async function addBraveLists(binary, profile) {
  const urls = missingBraveLists(profile);
  if (!urls.length) return { added: 0 };
  // An open Brave owns the profile, and a second launch would only hand it a tab.
  if (fs.lstatSync(path.join(profile, 'SingletonLock'), { throwIfNoEntry: false })) {
    return { added: 0, error: 'the room browser is open' };
  }
  const portFile = path.join(profile, 'DevToolsActivePort');
  fs.mkdirSync(profile, { recursive: true });
  fs.rmSync(portFile, { force: true });
  const child = spawn(
    binary,
    [`--user-data-dir=${profile}`, '--headless=new', '--no-first-run',
      '--no-default-browser-check', '--remote-debugging-port=0', 'about:blank'],
    { stdio: 'ignore', windowsHide: true }
  );
  child.on('error', () => {});
  let socket = null;
  try {
    const page = await until(async () => {
      try {
        const port = fs.readFileSync(portFile, 'utf8').split('\n')[0];
        const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
        return targets.find((target) => target.type === 'page');
      } catch {
        return null;
      }
    }, 30000, 'the Brave debug port');
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = () => reject(new Error('no debug socket'));
    });
    const waiting = new Map();
    let id = 0;
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      waiting.get(message.id)?.(message);
    };
    const send = (method, params = {}) =>
      new Promise((resolve) => {
        waiting.set((id += 1), resolve);
        socket.send(JSON.stringify({ id, method, params }));
      });
    await send('Page.navigate', { url: 'brave://settings/shields/filters' });
    await until(async () => {
      const reply = await send('Runtime.evaluate', {
        expression: "location.href.includes('shields/filters') && typeof chrome.send === 'function' && document.readyState === 'complete'",
        returnByValue: true,
      });
      return reply.result?.result?.value;
    }, 20000, 'the Brave filter page');
    await sleep(2000);
    for (const url of urls) {
      await send('Runtime.evaluate', {
        expression: `chrome.send('brave_adblock.addSubscription', [${JSON.stringify(url)}])`,
      });
    }
    await until(() => missingBraveLists(profile).length === 0, 60000, 'the list download');
    return { added: urls.length };
  } catch (error) {
    return { added: urls.length - missingBraveLists(profile).length, error: error.message };
  } finally {
    // A graceful close writes the settings out.
    if (socket?.readyState === 1) socket.send(JSON.stringify({ id: 0, method: 'Browser.close' }));
    await sleep(2000);
    child.kill('SIGKILL');
  }
}
