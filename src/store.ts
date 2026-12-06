import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';

export async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
}

export async function atomicWrite(path: string, content: string): Promise<void> {
  await ensureDir(dirname(path));
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(temp, 'w');
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await rename(temp, path);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') {
        await rm(temp, { force: true });
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
    }
  }
  await rm(temp, { force: true });
  throw new Error(`could not atomically replace ${path}`);
}

export async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    const content = await readFile(path, 'utf8');
    return JSON.parse(content) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function createJsonExclusive(path: string, value: unknown): Promise<boolean> {
  await ensureDir(dirname(path));
  const content = JSON.stringify(value);
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(temp, 'w');
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    // link() publishes the fully written inode and fails with EEXIST if another
    // writer won, so readers never observe a zero-byte record.
    await link(temp, path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return false;
    if (code !== 'EPERM' && code !== 'EACCES' && code !== 'ENOTSUP' && code !== 'EXDEV') {
      throw error;
    }
    // Filesystems without hard links fall back to an exclusive create. The file
    // exists before its content is written; readJsonSettled tolerates the gap.
    let fallback;
    try {
      fallback = await open(path, 'wx');
    } catch (fallbackError) {
      if ((fallbackError as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw fallbackError;
    }
    try {
      await fallback.writeFile(content, 'utf8');
      await fallback.sync();
      return true;
    } finally {
      await fallback.close();
    }
  } finally {
    await rm(temp, { force: true });
  }
}

export async function readJsonSettled<T>(
  path: string,
  attempts = 50
): Promise<T | undefined> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await readJson<T>(path);
    } catch (error) {
      if (!(error instanceof SyntaxError) || attempt === attempts - 1) throw error;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  return undefined;
}

export async function removeIfExists(path: string): Promise<void> {
  await rm(path, { force: true });
}