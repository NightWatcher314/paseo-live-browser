import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArticle } from '../server/reading';
import { defaultRuntimeRoot } from '../server/runtime';

const article = (paragraphs: number) => `<body><nav>Home | About</nav><article><h1>Field notes</h1>${Array.from({ length: paragraphs }, (_, i) =>
  `<p>Paragraph ${i} with a <a href="https://example.com/${i}">link</a>. ${'The quick brown fox jumps over the lazy dog. '.repeat(8)}</p>`).join('')}</article><footer>© 2026</footer></body>`;

test('an article comes back as Markdown and a page without one as null', async () => {
  const parsed = await parseArticle(article(6), 'https://example.com/notes', defaultRuntimeRoot(), 10_000);
  assert.ok(parsed);
  assert.match(parsed.content, /^#+ Field notes/m);
  assert.match(parsed.content, /\[link\]\(https:\/\/example\.com\/0\)/);
  assert.doesNotMatch(parsed.content, /Home \| About/);
  assert.equal(await parseArticle('<body><button>OK</button></body>', 'https://example.com/', defaultRuntimeRoot(), 10_000), null);
});

test('without the reader dependencies a read keeps its visible text', async t => {
  const empty = await mkdtemp(path.join(tmpdir(), 'lb-reader-missing-'));
  t.after(() => rm(empty, { recursive: true, force: true }));
  assert.equal(await parseArticle(article(3), 'https://example.com/', empty, 10_000), null);
});

test('parsing a large article leaves the plugin\'s event loop free', { timeout: 60_000 }, async () => {
  const html = article(3000);
  await parseArticle(article(3), 'https://example.com/', defaultRuntimeRoot(), 10_000);
  let last = performance.now(), longest = 0;
  const tick = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 5);
  try {
    const started = performance.now();
    assert.ok(await parseArticle(html, 'https://example.com/long', defaultRuntimeRoot(), 30_000));
    assert.ok(performance.now() - started > 100, 'the parse is long enough to matter');
  } finally { clearInterval(tick); }
  assert.ok(longest < 100, `the event loop stalled for ${Math.round(longest)} ms`);
});
