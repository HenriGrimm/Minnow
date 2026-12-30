// Run with Electron against a scratch dev server, never a real Minnow home.
import { app, BrowserWindow, desktopCapturer, webContents } from 'electron';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const home = process.env.MINNOW_HOME;
if (!home || !path.basename(home).startsWith('minnow-deck-qa-') || !process.env.MINNOW_DEV_USER_DATA ||
    process.env.MINNOW_ELECTRON_DEV !== '1') throw new Error('Use a disposable dev profile');
const folders = ['Alpha', 'Beta'].map(name => path.join(home, name));
for(const folder of folders) fs.mkdirSync(folder,{recursive:true});
await import('../../electron/dist/main.js');
app.whenReady().then(run);
async function waitFor(predicate) {
  for (let i=0;i<200;i++) {
    const value=await predicate();
    if(value) return value;
    await delay(150);
  }
  throw new Error('Desktop view did not become ready: '+predicate.toString().slice(0,100));
}
async function shell(folder) {
  return waitFor(async()=>{
    for (const wc of webContents.getAllWebContents()) {
      if (!wc.getURL().startsWith(process.env.MINNOW_DEV_URL)) continue;
      const info=await wc.executeJavaScript('window.minnow?.viewContext?.workspacePath').catch(()=>undefined);
      if (folder === undefined ? typeof info==='string' : folder===info) return wc;
    }
  });
}
const command=(wc,action)=>wc.executeJavaScript('window.minnow.window.workspaceDeck('+JSON.stringify(action)+')');
async function run() {
try {
  const gate=await shell();
  if (!await gate.executeJavaScript('window.minnow.viewContext.workspacePath')) {
    void gate.executeJavaScript('window.minnow.window.switchWorkspace('+JSON.stringify(folders[0])+')').catch(()=>{});
  }
  const a=await shell(folders[0]);
  if (process.env.DECK_FILES === '1') {
    const { checkFileDrops } = await import('./workspace-deck-files.mjs');
    await checkFileDrops({ a, home, folders, shell, waitFor, command });
    console.log('Project file drops passed');
    app.exit(0);
    return;
  }
  if (process.env.DECK_EDGES === '1') {
    const { checkWorkspaceEdges } = await import('./workspace-deck-edges.mjs');
    await checkWorkspaceEdges({ a, home, shell, waitFor, command });
    console.log('Workspace edge regressions passed');
    app.exit(0);
    return;
  }
  if (process.env.DECK_RESTORE === 'verify') {
    await shell(folders[1]);
    await waitFor(()=>a.executeJavaScript('document.querySelectorAll(".ws-heading").length===2'));
    const snapshot = await command(a, {kind:'list'});
    assert.deepEqual(snapshot.paths, [folders[1],folders[0]]);
    assert.equal(snapshot.active, folders[0]);
    assert.equal(BrowserWindow.getAllWindows().length,1);
    console.log('Restart restored the window, workspace order and selection');
    app.exit(0);
    return;
  }
  await waitFor(()=>a.executeJavaScript('!!document.querySelector(".ws-heading")'));
  await command(a,{kind:'open',path:folders[1],app:'issues'});
  const b=await shell(folders[1]);
  if (process.env.DECK_CHATS === '1') {
    await waitFor(()=>b.executeJavaScript('location.hash.startsWith("#/app/issues")'));
    await checkChatSelection(a,b);
    console.log('Integrated chat switches passed');
    app.exit(0);
    return;
  }
  assert.ok(await b.executeJavaScript('document.documentElement.classList.contains("app-ready")'),
    'cold switch waits for the incoming workspace to paint');
  assert.ok(await b.executeJavaScript('!document.querySelector("#app-loader") || getComputedStyle(document.querySelector("#app-loader")).opacity === "0"'),
    'startup loader is invisible at handoff');
  await waitFor(()=>b.executeJavaScript('location.hash.startsWith("#/app/issues")'));
  assert.equal(BrowserWindow.getAllWindows().length,1);
  assert.equal(await a.executeJavaScript('window.minnow.viewContext.workspacePath'),folders[0]);
  assert.deepEqual((await command(b,{kind:'move',path:folders[1],before:folders[0]})).paths,[folders[1],folders[0]]);
  await command(b,{kind:'activate',path:folders[0],app:'issues'});
  await waitFor(()=>a.executeJavaScript('location.hash.startsWith("#/app/issues")'));
  if (process.env.DECK_TIMING === '1') {
    const samples = [];
    const windowId = BrowserWindow.getAllWindows()[0].getMediaSourceId();
    // capturePage misses gaps between native child views. Sample only the
    // composed test window, including the sidebar that should never disappear.
    let frames = 0;
    let sampling = true;
    const capture = async () => {
      while (sampling) {
        const sources = await desktopCapturer.getSources({types:['window'], thumbnailSize:{width:320,height:240}});
        const image = sources.find(source => source.id === windowId)?.thumbnail;
        if (!image || image.isEmpty()) continue;
        const {width,height} = image.getSize();
        const pixels = image.crop({x:10,y:12,width:Math.floor(width/6),height:height-24}).toBitmap();
        let min = 255, max = 0;
        for (let i=0; i<pixels.length; i+=4) {
          min = Math.min(min,pixels[i+1]);
          max = Math.max(max,pixels[i+1]);
        }
        assert.ok(max-min > 10, 'blank workspace sidebar in native frame ' + frames);
        frames++;
      }
    };
    for (const wc of [a,b]) {
      await wc.executeJavaScript(`
        window.dims = 0;
        document.addEventListener('animationstart', event => {
          if (event.target.id === 'mainColumn') window.dims++;
        });
      `);
    }
    const switches = async () => {
      try {
        // Windows capture can take longer than a switch. Collect at least
        // ten samples and finish on Alpha for the paused-frame check below.
        for (let i=0; i<30 && (i<10 || frames<10 || i%2); i++) {
          const start = performance.now();
          await command(i%2 ? b : a, {kind:'activate',path:folders[1-i%2],app:'code'});
          samples.push(Math.round(performance.now()-start));
          await delay(160);
        }
      } finally { sampling = false; }
    };
    await Promise.all([capture(), switches()]);
    console.log('Composed window samples:', frames);
    assert.ok(frames >= 10, 'insufficient native samples');
    const dims = await a.executeJavaScript('window.dims') + await b.executeJavaScript('window.dims');
    console.log('Switch ms:', samples.join(', '), 'column animations:', dims);
    // A background renderer can go without animation frames. Selection
    // must not wait for it to run a callback or a fallback timer.
    await b.executeJavaScript('window.originalFrame = window.requestAnimationFrame; window.requestAnimationFrame = () => 0; true');
    const start = performance.now();
    await command(a,{kind:'activate',path:folders[1],app:'code'});
    const elapsed = performance.now()-start;
    await b.executeJavaScript('window.requestAnimationFrame = window.originalFrame; true');
    console.log('Switch with paused frames:', Math.round(elapsed), 'ms');
    assert.ok(elapsed < 250, 'selection waited for the destination renderer');
    assert.equal(dims,0,'workspace switches must not dim the main column');
    app.exit(0);
    return;
  }
  await Promise.all([command(a,{kind:'activate',path:folders[1],app:'issues'}),
    command(a,{kind:'activate',path:folders[0],app:'issues'})]);
  assert.equal((await command(a,{kind:'list'})).active, folders[0], 'rapid switch keeps latest selection');
  if (process.env.DECK_RESTORE === 'save') {
    const file = path.join(app.getPath('userData'), 'minnow-window-state.json');
    await waitFor(() => {
      try {
        const entry = JSON.parse(fs.readFileSync(file,'utf8')).windows[0];
        return entry.workspacePath === folders[0] && entry.workspacePaths[0] === folders[1];
      } catch { return false; }
    });
    console.log('Workspace set saved');
    app.quit();
    return;
  }
  await command(a,{kind:'activate',path:folders[1],app:'code',task:'lead'});
  const leadId = await waitFor(()=>b.executeJavaScript('document.querySelector(".sidebar-lead__row.active")?.dataset.chatId'));
  await command(b,{kind:'activate',path:folders[0],app:'code'});
  await waitFor(async ()=>await a.executeJavaScript('document.querySelector(".sidebar-lead__row")?.dataset.chatId') === leadId);
  await a.executeJavaScript('window.minnow.window.sendCodeCommand('+JSON.stringify({kind:'chat',workspacePath:folders[1],chatId:leadId})+')');
  await waitFor(async ()=>(await command(b,{kind:'list'})).active===folders[1]);
  await command(a,{kind:'close',path:folders[1]});
  assert.deepEqual((await command(a,{kind:'list'})).paths,[folders[0]]);
  await command(a,{kind:'open',path:folders[1]});
  const reopened=await shell(folders[1]);
  await waitFor(()=>reopened.executeJavaScript('document.querySelectorAll(".ws-heading").length===2'));
  await waitFor(async ()=>await reopened.executeJavaScript('document.querySelector(".sidebar-lead__row")?.dataset.chatId') === leadId);
  console.log('Lead synchronized across projects, routed to Code and survived reopen');
  await command(a,{kind:'detach',path:folders[1]});
  assert.equal(BrowserWindow.getAllWindows().length,2);
  console.log('Workspace deck smoke passed');
  app.exit(0);
} catch(error) {
  console.error(error.stack);
  app.exit(1);
}
}

async function checkChatSelection(a,b) {
  const activeLead = 'document.querySelector(".sidebar-lead__row.active")?.dataset.chatId';
  await command(b,{kind:'activate',path:folders[1],app:'code',task:'lead'});
  const leadId = await waitFor(()=>b.executeJavaScript(activeLead));
  // Leave Beta on another chat. Hold the Lead's access check so the first
  // visible selection is observable even on a fast development machine.
  const other = await b.executeJavaScript(`import('/src/ui/sidebar.ts').then(m => m.createChatWithMode({
    modeId:'build', forceNewChat:true, fork: { sourceChatId: '${leadId}', name:'Other chat',
      history:[{role:'user',content:'Previous Beta transcript'}] }
  }))`);
  assert.ok(other.ok);
  await waitFor(async ()=>!await b.executeJavaScript(activeLead));
  await waitFor(async ()=>await b.executeJavaScript('document.querySelector(".chat-item-row.active")?.dataset.chatId') === other.chatId);
  assert.ok(await b.executeJavaScript('document.getElementById("chatArea").textContent.includes("Previous Beta transcript")'));
  await b.executeJavaScript('window.__minnowCloseWorkspace(true)');
  const constrainList = 'document.getElementById("chatList").style.maxHeight = "100px"';
  await b.executeJavaScript(constrainList);
  await b.executeJavaScript(`
    window.originalFetch = window.fetch;
    window.fetch = async (input, init) => {
      if (String(input).includes('/api/chats/${leadId}?view=navigation')) {
        await new Promise(resolve => { window.allowChat = resolve; });
      }
      return window.originalFetch(input, init);
    };
    true
  `);
  await command(b,{kind:'activate',path:folders[0],app:'code'});
  await waitFor(async ()=>await a.executeJavaScript('document.querySelector(".sidebar-lead__row")?.dataset.chatId') === leadId);
  await b.executeJavaScript(`
    const stopWatching = window.minnow.window.onWorkspaceDeck(state => {
      if (state.active !== window.minnow.viewContext.workspacePath) return;
      window.firstVisibleChat = {
        id: ${activeLead},
        previous: document.getElementById('chatArea').textContent.includes('Previous Beta transcript')
      };
      stopWatching();
    });
    true
  `);
  await a.executeJavaScript(constrainList);
  await a.executeJavaScript('document.getElementById("chatList").scrollTop = 14');
  await a.executeJavaScript('document.querySelector(".sidebar-lead__row").click()');
  await waitFor(()=>b.executeJavaScript('!!window.allowChat'));
  assert.equal((await command(a,{kind:'list'})).active, folders[0], 'Beta must not show its previous chat');
  await b.executeJavaScript('window.fetch = window.originalFetch; window.allowChat()');
  await waitFor(async ()=>(await command(b,{kind:'list'})).active===folders[1]);
  assert.deepEqual(await waitFor(()=>b.executeJavaScript('window.firstVisibleChat')), {id:leadId, previous:false});
  assert.equal(await b.executeJavaScript(activeLead), leadId);
  assert.ok(await b.executeJavaScript('!document.getElementById("chatArea").textContent.includes("Previous Beta transcript")'));
  assert.equal(await b.executeJavaScript('document.getElementById("chatList").scrollTop'), 14);

  // Returning from another app must open the requested chat, too.
  await command(b,{kind:'activate',path:folders[1],app:'issues'});
  await waitFor(()=>b.executeJavaScript('location.hash.startsWith("#/app/issues")'));
  await command(b,{kind:'activate',path:folders[0],app:'code'});
  const start = performance.now();
  const result = await a.executeJavaScript('window.minnow.window.sendCodeCommand('+JSON.stringify({kind:'chat',workspacePath:folders[1],chatId:other.chatId})+')');
  assert.ok(result.ok, result.error);
  console.log('Chat from Issues:', Math.round(performance.now()-start), 'ms');
  assert.equal((await command(a,{kind:'list'})).active, folders[1]);
  assert.ok(await b.executeJavaScript('document.querySelector("#osAppLayer-code").classList.contains("is-active")'));
  assert.equal(await b.executeJavaScript('document.querySelector(".chat-item-row.active")?.dataset.chatId'),other.chatId);
  assert.ok(await b.executeJavaScript('document.getElementById("chatArea").textContent.includes("Previous Beta transcript")'));
}
