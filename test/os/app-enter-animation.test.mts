import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { installHappyDomGlobals, teardownHappyDomAsync } from './dom-helpers.mts';

describe('app enter animation', () => {
  let win: Window;
  beforeEach(() => {
    win = new Window({ url: 'http://localhost/' });
    installHappyDomGlobals(win);
    setReducedMotion(false);
  });

  /** The shared helper reports reduced motion; most tests here need motion. */
  function setReducedMotion(reduce: boolean): void {
    const query = (media: string) => ({
      matches: reduce && media.includes('prefers-reduced-motion'),
      media,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
      onchange: null,
    });
    (win as unknown as { matchMedia: typeof query }).matchMedia = query;
  }
  afterEach(async () => {
    await teardownHappyDomAsync(win);
  });

  async function load() {
    return import('../../src/os/app-enter-animation.ts');
  }

  function countingLayer(): { el: HTMLElement; live: () => number } {
    const el = document.createElement('section');
    document.body.append(el);
    let live = 0;
    const add = el.addEventListener.bind(el);
    const remove = el.removeEventListener.bind(el);
    el.addEventListener = ((type: string, fn: EventListener, opts?: unknown) => {
      if (type === 'animationend') live += 1;
      add(type, fn, opts as AddEventListenerOptions);
    }) as typeof el.addEventListener;
    el.removeEventListener = ((type: string, fn: EventListener, opts?: unknown) => {
      if (type === 'animationend') live -= 1;
      remove(type, fn, opts as EventListenerOptions);
    }) as typeof el.removeEventListener;
    return { el, live: () => live };
  }

  it('replaying an interrupted animation keeps one listener per layer', async () => {
    const mod = await load();
    const { el, live } = countingLayer();
    for (let i = 0; i < 5; i += 1) mod.markAppEnterAnimation(el);
    assert.equal(live(), 1);
    assert.ok(el.classList.contains(mod.APP_ENTER_CLASS));
    mod.clearAppEnterAnimation(el);
    assert.equal(live(), 0);
    assert.equal(mod.hasPendingAppEnterForTests(el), false);
    assert.equal(el.classList.contains(mod.APP_ENTER_CLASS), false);
  });

  it('the end of the animation removes the class and the listener', async () => {
    const mod = await load();
    const { el, live } = countingLayer();
    mod.markAppEnterAnimation(el);
    const end = new win.Event('animationend') as unknown as Event;
    Object.defineProperty(end, 'animationName', { value: 'mn-os-app-in' });
    el.dispatchEvent(end);
    assert.equal(live(), 0);
    assert.equal(el.classList.contains(mod.APP_ENTER_CLASS), false);
  });

  it('a child animation ending leaves the layer animation in place', async () => {
    const mod = await load();
    const { el, live } = countingLayer();
    const child = document.createElement('div');
    el.append(child);
    mod.markAppEnterAnimation(el);
    child.dispatchEvent(new win.Event('animationend', { bubbles: true }) as unknown as Event);
    assert.equal(live(), 1);
    assert.ok(el.classList.contains(mod.APP_ENTER_CLASS));
  });

  it('reduced motion adds no class and no listener', async () => {
    const mod = await load();
    setReducedMotion(true);
    const { el, live } = countingLayer();
    mod.markAppEnterAnimation(el);
    assert.equal(live(), 0);
    assert.equal(el.classList.contains(mod.APP_ENTER_CLASS), false);
  });

  it('the in-app reduce motion setting also skips the animation', async () => {
    const mod = await load();
    document.documentElement.setAttribute('data-reduce-motion', '');
    const { el, live } = countingLayer();
    mod.markAppEnterAnimation(el);
    assert.equal(live(), 0);
    document.documentElement.removeAttribute('data-reduce-motion');
  });
});
