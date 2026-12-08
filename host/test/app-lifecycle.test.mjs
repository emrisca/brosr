// Boundary tests for main desktop app lifecycle, guest status isolation,
// polling hygiene, and dialog state guards.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(here, '..', '..');
const cli = path.join(repo, 'host', 'cli.mjs');

test('host/cli.mjs status --guest reads join.json even when room.json also exists', async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'brosr-guest-status-'));
  try {
    fs.writeFileSync(
      path.join(scratch, 'room.json'),
      JSON.stringify({
        ok: true,
        room: 'host-room',
        roomName: 'Host Room',
        host: '127.0.0.1',
        port: 1,
        invite: 'http://127.0.0.1:1/?room=host-room',
        relayPid: 999999,
        browserPid: 999999,
        profile: path.join(scratch, 'host-profile'),
        browser: { id: 'firefox', name: 'Firefox', path: '/bin/false' },
        extensions: 1,
      })
    );
    fs.writeFileSync(
      path.join(scratch, 'join.json'),
      JSON.stringify({
        ok: true,
        joined: true,
        room: 'guest-room',
        roomName: 'Guest Room',
        host: '127.0.0.1',
        port: 1,
        url: 'http://127.0.0.1:1/?room=guest-room',
        name: 'Alice',
        peer: 'peer-1',
        browserPid: 999999,
        profile: path.join(scratch, 'guest-profile'),
        browser: { id: 'firefox', name: 'Firefox', path: '/bin/false' },
      })
    );

    const env = { ...process.env, BROSR_STATE: scratch };

    const hostRes = spawnSync(process.execPath, [cli, 'status'], { cwd: repo, env, encoding: 'utf8' });
    assert.equal(hostRes.status, 0, hostRes.stderr || hostRes.stdout);
    const hostJson = JSON.parse(hostRes.stdout.trim().split('\n').at(-1));
    assert.equal(hostJson.room, 'host-room');

    const guestRes = spawnSync(process.execPath, [cli, 'status', '--guest'], {
      cwd: repo,
      env,
      encoding: 'utf8',
    });
    assert.equal(guestRes.status, 0, guestRes.stderr || guestRes.stdout);
    const guestJson = JSON.parse(guestRes.stdout.trim().split('\n').at(-1));
    assert.equal(guestJson.joined, true);
    assert.equal(guestJson.room, 'guest-room');
    assert.equal(guestJson.running, false);
    assert.equal(guestJson.browserAlive, false);
    assert.equal(guestJson.relayReady, false);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test('main app guards stale guest adoption, mid-flight invite dismiss, and overlapping host polls', () => {
  const read = (rel) => fs.readFileSync(path.join(repo, rel), 'utf8');

  const appTsx = read('app/src/App.tsx');
  assert.match(
    appTsx,
    /'joined' in state && \(state\.running \|\| state\.browserAlive \|\| state\.relayReady\)/,
    'App.tsx must not adopt a dead join.json on boot'
  );

  const peerRoomTsx = read('app/src/screens/peer-room.tsx');
  assert.match(peerRoomTsx, /status\(true\)/, 'PeerRoom must poll guest status explicitly');
  assert.match(peerRoomTsx, /reopen\(true\)/, 'PeerRoom must reopen guest browser explicitly');

  const inviteBannerTsx = read('app/src/components/invite-banner.tsx');
  assert.match(
    inviteBannerTsx,
    /if \(busy !== '' \|\| error !== ''\) return;/,
    'InviteBanner must pause auto-dismiss while accepting/declining or showing an error'
  );

  const controlsTsx = read('app/src/screens/controls.tsx');
  assert.match(controlsTsx, /genRef/, 'RoomControls must guard against stale background polls');
  assert.match(controlsTsx, /busyRef/, 'RoomControls must skip background polls while a mutation is in flight');

  const prepareTsx = read('app/src/screens/prepare.tsx');
  assert.match(prepareTsx, /builds\.delete\(browser\)/, 'Prepare must expire its builds dedupe cache');
  assert.match(prepareTsx, /Try again/, 'Prepare must offer a retry action when setup fails');

  // None of the host-polling screens should use overlapping setInterval calls.
  for (const rel of [
    'app/src/screens/room.tsx',
    'app/src/screens/peer-room.tsx',
    'app/src/screens/controls.tsx',
    'app/src/screens/friends.tsx',
  ]) {
    assert.doesNotMatch(
      read(rel),
      /\bsetInterval\s*\(/,
      `${rel} must chain setTimeout instead of using overlapping setInterval host polls`
    );
  }
});
