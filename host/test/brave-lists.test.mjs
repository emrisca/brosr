import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { missingBraveLists } from '../brave-lists.mjs';
import { LISTS } from '../../zen/safe-browsing.mjs';

test('a Brave list counts only after Brave downloaded it', () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'brosr-brave-'));
  assert.equal(missingBraveLists(profile).length, LISTS.length);
  const subs = {
    [LISTS[0].url]: { last_successful_update_attempt: '13442533400704218' },
    [LISTS[1].url]: { last_successful_update_attempt: 0 },
  };
  fs.writeFileSync(
    path.join(profile, 'Local State'),
    JSON.stringify({ brave: { ad_block: { list_subscriptions: subs } } })
  );
  assert.deepEqual(missingBraveLists(profile), LISTS.slice(1).map((list) => list.url));
  fs.rmSync(profile, { recursive: true, force: true });
});
