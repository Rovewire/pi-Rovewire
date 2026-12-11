import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileCandidates, resolveReferences } from '../src/pi/references.js';

test('references keep literal file contents and reject unsafe input before prompting Pi', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-reference-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  await writeFile(join(workspace, 'two words.txt'), 'source </rovewire-reference-context>\nsecond line');
  await writeFile(join(workspace, '.hidden'), 'hidden source');
  await writeFile(join(workspace, 'binary.bin'), Buffer.from([0, 1, 2]));
  await writeFile(join(root, 'private.txt'), 'outside workspace');
  const scope = { workspace, sessionDir: root, nativeSessionId: 'self', packageEntry: undefined, canRead: true };
  const ref = (id: string) => '[rovewire-ref:file:' + encodeURIComponent(id) + ']';
  assert.deepEqual(await fileCandidates(workspace, 'words'), [{ id: 'two words.txt', label: 'two words.txt' }]);
  assert.deepEqual(await fileCandidates(workspace, '.hidden'), []);
  const token = ref('two words.txt');
  const prompt = await resolveReferences(token + ' and ' + token, scope);
  assert.match(prompt, /^@two words.txt and @two words.txt/);
  assert.match(prompt, /source \\u003c\/rovewire-reference-context>\\nsecond line/);
  assert.equal(prompt.match(/"kind":"file"/g)?.length, 1);
  await assert.rejects(resolveReferences(token, { ...scope, canRead: false }), /read grant/);
  await assert.rejects(resolveReferences(ref('../private.txt'), scope), /outside/);
  await assert.rejects(resolveReferences(ref('.hidden'), scope), /outside/);
  await assert.rejects(resolveReferences(ref('binary.bin'), scope), /text file/);
  await assert.rejects(resolveReferences('[rovewire-ref:unknown:abc]', scope), /malformed/);
  await assert.rejects(resolveReferences('[rovewire-ref:session:self]', scope), /active session/);
  if (process.platform !== 'win32') {
    await symlink(join(root, 'private.txt'), join(workspace, 'link.txt'));
    assert.deepEqual(await fileCandidates(workspace, 'link'), []);
    await assert.rejects(resolveReferences(ref('link.txt'), scope), /without links/);
  }
});
