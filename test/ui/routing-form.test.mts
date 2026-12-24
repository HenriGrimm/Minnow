import '../tools/install-dom-before-imports.mts';
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

let config: any = { types: { explore: { label: 'Explore', providerId: '', modelId: '' } } };
const patches: any[] = [];
mock.module('../../src/models/utility-default.ts', { namedExports: { defaultUtilityModel: () => null } });
mock.module('../../src/models/model-choices.ts', { namedExports: { loadModelChoices: async () => [{ value: 'cloud\u001fflash', label: 'Flash', group: 'Cloud' }] } });
mock.module('../../src/ui/model-select-picker.ts', { namedExports: { mountAuxiliaryModelSelectCombobox() {}, syncAuxiliaryModelSelectCombobox() {}, unmountAuxiliaryModelSelectCombobox() {} } });
mock.module('../../src/agents/sub-agent-config.ts', { namedExports: { loadSubAgentConfig: async () => config, setRuntimeSubAgentOverrides: (fresh: any) => { config = { types: { explore: { label: 'Explore', providerId: '', modelId: '' } }, ...fresh }; }, patchSubAgentUserOverrides: async (patch: any) => { patches.push(patch); config = { ...config, ...patch }; return true; } } });
const { mountRoutingForm } = await import('../../src/ui/routing-form.ts');

test('routing setup needs no chat and commits only dirty roles; skipping keeps settings', async () => {
  const original = globalThis.fetch; const writes: any[] = [];
  globalThis.fetch = (async (_url: any, init: any) => {
    if (init?.method === 'PUT') writes.push(JSON.parse(init.body));
    return Response.json({ utilityModel: { providerId: 'existing', modelId: 'utility' }, editorAiCompletion: { useChatModel: true } });
  }) as typeof fetch;
  const host = document.createElement('div'); document.body.append(host);
  const form = mountRoutingForm(host);
  try {
    await form.ready;
    assert.equal(host.querySelectorAll('select').length, 5);
    assert.equal(writes.length, 0); assert.equal(patches.length, 0);
    const sub = host.querySelector<HTMLSelectElement>('[aria-label="Sub-agents model"]')!;
    sub.value = 'cloud\u001fflash'; sub.dispatchEvent(new window.Event('change'));
    assert.equal(patches.length, 0);
    await form.commit();
    assert.deepEqual(patches, [{ defaultModel: { providerId: 'cloud', modelId: 'flash' } }]);
    assert.equal(writes.length, 0);
    await form.commit(); assert.equal(patches.length, 1);
  } finally { form.dispose(); host.remove(); globalThis.fetch = original; }
});

test('failed routing reads offer a reload without inventing empty values', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response('', { status: 503 })) as typeof fetch;
  const host = document.createElement('div'); document.body.append(host);
  const form = mountRoutingForm(host);
  try {
    await assert.rejects(form.ready, /load model routing/);
    assert.equal(host.querySelectorAll('select:disabled').length, 4);
    assert.equal(host.getAttribute('aria-busy'), 'false');
    assert.equal(host.querySelector('button')?.textContent, 'Reload routing');
  } finally { form.dispose(); host.remove(); globalThis.fetch = original; }
});

test('routing rows reserve their layout immediately and hydrate in place after delayed reads', async () => {
  const original = globalThis.fetch;
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  globalThis.fetch = (async () => {
    await gate;
    return Response.json({ utilityModel: { providerId: 'cloud', modelId: 'flash' } });
  }) as typeof fetch;
  const host = document.createElement('div'); document.body.append(host);
  const form = mountRoutingForm(host, { autosave: true });
  try {
    const initialRows = [...host.querySelectorAll('.model-routing-form__row')];
    const selects = [...host.querySelectorAll('select')];
    const advanced = host.querySelector<HTMLDetailsElement>('details')!;
    assert.equal(initialRows.length, 4);
    assert.equal(host.getAttribute('aria-busy'), 'true');
    assert.ok(selects.every(select => select.disabled && select.selectedOptions[0].textContent === 'Loading…'));
    assert.equal(advanced.inert, true);
    finish(); await form.ready;
    assert.deepEqual([...host.querySelectorAll('.model-routing-form__row')].slice(0, 4), initialRows);
    assert.ok(selects.every(select => !select.disabled));
    assert.equal(selects[1].value, 'cloud\u001fflash');
    assert.equal(advanced.inert, false);
    assert.equal(advanced.open, false);
    assert.equal(host.getAttribute('aria-busy'), 'false');
  } finally { finish(); form.dispose(); host.remove(); globalThis.fetch = original; }
});

test('disposing during routing load prevents late hydration', async () => {
  const original = globalThis.fetch;
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  globalThis.fetch = (async () => { await gate; return Response.json({}); }) as typeof fetch;
  const host = document.createElement('div'); document.body.append(host);
  let readyCalls = 0;
  const form = mountRoutingForm(host, { onReady: () => { readyCalls++; } });
  try {
    form.dispose();
    finish(); await form.ready;
    assert.equal(readyCalls, 0);
    assert.equal(host.querySelectorAll('select:disabled').length, 4);
    assert.equal(host.querySelectorAll('details select').length, 0);
  } finally { finish(); form.dispose(); host.remove(); globalThis.fetch = original; }
});

test('the Routing page turns chat titles and follow-ups off, and reloads what was saved', async () => {
  const original = globalThis.fetch; const writes: any[] = [];
  let meta: any = { utilityModel: { providerId: '', modelId: '' }, titles: { enabled: true } };
  globalThis.fetch = (async (_url: any, init: any) => {
    if (init?.method === 'PUT') writes.push(JSON.parse(init.body));
    return Response.json(meta);
  }) as typeof fetch;
  const host = document.createElement('div'); document.body.append(host);
  const titles = () => host.querySelector<HTMLInputElement>('[aria-label="Automatic chat titles"]')!;
  const followups = () => host.querySelector<HTMLSelectElement>('[aria-label="Suggested follow-ups"]')!;
  let form = mountRoutingForm(host, { autosave: true, layout: 'page' });
  try {
    await form.ready;
    assert.equal(titles().checked, true); assert.equal(followups().value, 'chat');
    titles().checked = false; titles().dispatchEvent(new window.Event('change'));
    followups().value = 'off'; followups().dispatchEvent(new window.Event('change'));
    await form.commit();
    assert.deepEqual(writes, [{ titles: { enabled: false } }, { utilityModel: { followups: 'off' } }]);
    form.dispose(); host.replaceChildren();
    meta = { utilityModel: { followups: 'off' }, titles: { enabled: false } };
    form = mountRoutingForm(host, { autosave: true, layout: 'page' });
    await form.ready;
    assert.equal(titles().checked, false); assert.equal(followups().value, 'off');
  } finally { form.dispose(); host.remove(); globalThis.fetch = original; }
});
