import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { sameResolvedFile } from '../src/cli.js';

// Guards the npm-bin symlink case: `node_modules/.bin/pi-rovewire` points at
// `dist/cli.js`, so a lexical path comparison keeps the symlink path and the
// CLI silently no-ops on Linux/macOS. Real-path comparison must match them.
test('sameResolvedFile matches a file through an npm bin symlink', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-cli-main-'));
  try {
    const real = join(dir, 'cli.js');
    const other = join(dir, 'other.js');
    const link = join(dir, 'pi-rovewire');
    writeFileSync(real, '#!/usr/bin/env node\n');
    writeFileSync(other, '\n');
    if (process.platform === 'win32') {
      t.skip('symlink creation needs extra privileges on Windows');
      return;
    }
    symlinkSync(real, link);
    assert.equal(sameResolvedFile(link, real), true, 'symlink resolves to the real entry');
    assert.equal(sameResolvedFile(real, real), true, 'identical path matches');
    assert.equal(sameResolvedFile(link, other), false, 'a different file does not match');
    assert.equal(sameResolvedFile('', real), false, 'empty entry is never the main module');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
