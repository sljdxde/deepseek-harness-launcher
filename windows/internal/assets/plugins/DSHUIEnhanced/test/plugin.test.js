import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { name } from '../lib/index.js';

test('bundled package and client export resolve through the DSH package contract', async () => {
  const manifest = JSON.parse(await readFile(new URL(import.meta.resolve('dsh-ui-enhanced/package.json')), 'utf8'));
  assert.equal(manifest.name, name);
  assert.equal(manifest.dsh.client.platform, 'web');
  const client = await readFile(new URL(import.meta.resolve('dsh-ui-enhanced/client')), 'utf8');
  const patch = await readFile(new URL(import.meta.resolve('dsh-ui-enhanced/cordis.patch.yml')), 'utf8');
  assert.ok(client.length > 0);
  assert.match(patch, /^    - id: dsh-ui-enhanced$/m);
});
