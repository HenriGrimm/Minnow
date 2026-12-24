/**
 * A second Minnow in its own process and folder, reachable over the home
 * network listener. Driven over IPC by {@link startOtherComputer} in helpers.
 */

import { createConnectSession } from '../../server/auth/pairing.js';
import { createChatRepository } from '../../server/chats/repository.js';
import { listDevices } from '../../server/auth/device-store.js';
import { getSessionsDb } from '../../server/config/sessions-db.js';
import { listLinks } from '../../server/computers/store.js';
import { configureRemoteIngress, setAnywhereEnabled, setLanEnabled, shutdownRemoteIngress } from '../../server/remote/ingress-manager.js';
import { getSessionToken } from '../../server/runtime/session-token.js';
import { initNetworkAccess } from '../../server/network/access.js';
import { touchRecentWorkspacePath } from '../../server/workspace/root.js';
import { updateConfigJson } from '../../server/config/store.js';
import { useChatRuntime } from './helpers.mjs';
import { createTestApp } from '../remote/helpers.mjs';

initNetworkAccess({});
useChatRuntime();
const app = await createTestApp(process.env.MINNOW_HOME);
configureRemoteIngress({ requestHandler: app });
await setLanEnabled(true);

const commands = {
  session: () => { const { ticket, code } = createConnectSession(); return { ticket, code }; },
  devices: () => listDevices(),
  links: async () => (await listLinks()).map(({ token: _token, ...link }) => link),
  sql: ({ sql, values = [] }) => { getSessionsDb().prepare(sql).run(...values); return true; },
  project: async ({ path }) => { await touchRecentWorkspacePath(path); return true; },
  projectsParent: async ({ path }) => { await updateConfigJson('config.json', config => ({ ...config, workspace: { ...config?.workspace, newProjectParent: path } })); return true; },
  chat: ({ chatId }) => ({ chat: createChatRepository().getChat(chatId),
    messages: getSessionsDb().prepare('SELECT seq,payload_json FROM messages WHERE chat_id=? ORDER BY seq').all(chatId).map(row => ({ seq: row.seq, ...JSON.parse(row.payload_json) })) }),
  lan: async ({ on }) => { await setLanEnabled(on); return true; },
  anywhere: async ({ on }) => { await setAnywhereEnabled(on); return true; },
  hostToken: () => getSessionToken(),
  stop: async () => { await shutdownRemoteIngress(); setTimeout(() => process.exit(0), 10); return true; },
};

process.on('message', async ({ id, command, input }) => {
  try { process.send({ id, result: await commands[command](input ?? {}) }); }
  catch (error) { process.send({ id, error: error.stack }); }
});
process.send({ ready: true });
