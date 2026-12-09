import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TestBrowserManager } from './manual-action';
import type { BrowserFrameResult } from '../shared/browser';

test('auto-takeover click/scroll/tab, quiet fitStage, and real CDP Page.startScreencast streaming', { timeout: 90_000 }, async () => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'browser-screencast-ux-'));
  const manager = new TestBrowserManager({ dataRoot });
  const site = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
      <title>Screencast UX</title>
      <style>
        body { margin: 0; height: 2400px; font-family: sans-serif; }
        #btn { position: absolute; left: 60px; top: 80px; width: 140px; height: 48px; }
        #ticker { position: fixed; right: 16px; top: 16px; width: 80px; height: 40px; background: #2563eb; color: #fff; }
      </style>
      <button id="btn" onclick="window.__clicks=(window.__clicks||0)+1; this.textContent='clicked:'+window.__clicks">Click me</button>
      <div id="ticker">0</div>
      <script>
        let n = 0;
        setInterval(() => {
          n += 1;
          const el = document.getElementById('ticker');
          if (el) { el.textContent = String(n); el.style.background = n % 2 ? '#dc2626' : '#2563eb'; }
        }, 80);
      </script>`);
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  const address = site.address();
  assert(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/`;

  try {
    await manager.start('ux');
    await manager.action('ux', { kind: 'navigate', url });

    // 1. fitStage quietly resizes custom desktop viewport even in Agent mode without flipping mode.
    await manager.action('ux', { kind: 'mode', mode: 'agent' });
    const fitted = await manager.action('ux', { kind: 'fitStage', width: 1360, height: 840 });
    assert.equal(fitted.mode, 'agent', 'fitStage preserves Agent mode');
    assert.equal(fitted.width, 1360);
    assert.equal(fitted.height, 840);

    // 2. Auto-takeover on click switches Agent -> Manual atomically and clicks the target button.
    const beforeClick = (await manager.frame('ux', null, 'sharp')).frame!;
    assert(beforeClick, 'frame captured before auto-takeover click');
    const afterClick = await manager.action(
      'ux',
      { kind: 'takeover', then: { kind: 'click', x: 100, y: 100 } },
      { tabId: beforeClick.tabId, viewRevision: beforeClick.viewRevision, inputScope: beforeClick.inputScope, documentScope: beforeClick.documentScope },
    );
    assert.equal(afterClick.mode, 'manual', 'auto-takeover click switches to manual');
    const readClicked = await manager.read('ux', { mode: 'visible', maxChars: 2000 });
    assert.match(readClicked.content, /clicked:1/, 'click actually fired on the button');

    // 3. Auto-takeover on scroll from Agent mode switches to Manual and scrolls cleanly.
    await manager.action('ux', { kind: 'mode', mode: 'agent' });
    const beforeScroll = (await manager.frame('ux', null, 'sharp')).frame!;
    const afterScroll = await manager.action(
      'ux',
      { kind: 'takeover', then: { kind: 'scroll', deltaX: 0, deltaY: 320 } },
      { tabId: beforeScroll.tabId, viewRevision: beforeScroll.viewRevision, inputScope: beforeScroll.inputScope, documentScope: beforeScroll.documentScope },
    );
    assert.equal(afterScroll.mode, 'manual', 'auto-takeover scroll switches to manual');

    // 4. Auto-takeover newTab & tab switch from Agent mode.
    await manager.action('ux', { kind: 'mode', mode: 'agent' });
    const beforeNewTab = (await manager.frame('ux', null, 'sharp')).frame!;
    const afterNewTab = await manager.action(
      'ux',
      { kind: 'takeover', then: { kind: 'newTab' } },
      { tabId: beforeNewTab.tabId, viewRevision: beforeNewTab.viewRevision, inputScope: beforeNewTab.inputScope, documentScope: beforeNewTab.documentScope },
    );
    assert.equal(afterNewTab.mode, 'manual');
    assert.equal(afterNewTab.tabs.length, 2);
    // Switch back to the animated test tab.
    await manager.action('ux', { kind: 'tab', tabId: beforeNewTab.tabId });

    // 5. Real CDP Page.startScreencast streams live frames and cleans up on abort.
    const streamed: BrowserFrameResult[] = [];
    const controller = new AbortController();
    manager.streamFrames(
      'ux',
      { quality: 'balanced', maxWidth: 1600, maxHeight: 1000, viewerId: 'test-viewer' },
      async (event) => {
        streamed.push(event);
      },
      controller.signal,
    );

    const deadline = Date.now() + 8000;
    while (streamed.filter((item) => item.frame).length < 3 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    controller.abort();
    const withFrames = streamed.filter((item) => item.frame);
    assert(withFrames.length >= 3, `expected at least 3 live screencast frames, got ${withFrames.length}`);
    assert(withFrames.every((item) => item.frame!.dataUrl.startsWith('data:image/jpeg;base64,')), 'screencast delivers valid JPEG data URLs');
    assert.equal(withFrames[0].frame!.width, 1360, 'frame CSS width stays aligned with viewport');
  } finally {
    await manager.close();
    site.closeAllConnections();
    await new Promise<void>((resolve) => site.close(() => resolve()));
    await rm(dataRoot, { recursive: true, force: true });
  }
});
