/** Read-only lookup of retired board journals for project relocation safety. */
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { getMinnowHome } from '../config/home.js';
import { journalFile } from '../sub-agents/journal-store.js';

const BOARDS_NAMESPACE = 'boards';

export async function listBoards() {
  try {
    const entries = await fs.readdir(path.join(getMinnowHome(), BOARDS_NAMESPACE), { withFileTypes: true });
    const ids = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        await fs.access(journalFile(BOARDS_NAMESPACE, entry.name, 'board'));
        ids.push(entry.name);
      } catch {
        // Ignore directories without a usable journal, as the old board listing did.
      }
    }
    return ids.sort();
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

/** Read ownership without replaying later events or trusting a broken snapshot. */
export async function readBoardIdentity(boardId) {
  const stream = createReadStream(journalFile(BOARDS_NAMESPACE, boardId, 'board'), { encoding: 'utf8' });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const event = JSON.parse(line);
      if (event.type !== 'board.created' || event.boardId !== boardId) {
        throw new Error('board ownership could not be read from its creation event');
      }
      return {
        workspacePath: typeof event.workspacePath === 'string' ? event.workspacePath : null,
      };
    }
    throw new Error('board has no creation event');
  } finally {
    lines.close();
    stream.destroy();
  }
}
