import fsp from 'node:fs/promises';
import path from 'node:path';

/** Build and verify beside the live runtime. Keep the old directory until the swap succeeds. */
export async function stageRuntime(destination, prepare) {
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  const temp = await fsp.mkdtemp(destination + '.install-');
  const next = path.join(temp, 'next');
  const previous = path.join(temp, 'previous');
  let saved = false;
  try {
    await fsp.mkdir(next);
    const result = await prepare(next);
    try {
      await fsp.rename(destination, previous);
      saved = true;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    try {
      await fsp.rename(next, destination);
    } catch (err) {
      if (saved) await fsp.rename(previous, destination);
      saved = false;
      throw err;
    }
    saved = false;
    return result;
  } finally {
    // Preserve the backup even if the filesystem also refused the rollback.
    if (!saved) await fsp.rm(temp, { recursive: true, force: true }).catch(() => {});
  }
}
