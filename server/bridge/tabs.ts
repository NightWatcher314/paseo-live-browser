import type { McpToolResult } from '../inprocess-mcp';

export type TabEntry = { index: number; current: boolean; title: string; url: string };
export type TabMatch = { kind: 'unparsed' | 'missing' | 'ambiguous' } | { kind: 'match'; index: number; title?: string };

// Playwright MCP numbers tabs in its own page-discovery order, which need not match the plugin's page order. Its
// browser_tabs list renders "- <index>: (current)? [title](url)" and may append " [crashed]" and
// " [isolatedContext: ...]" (renderTabsMarkdown). Titles and URLs are not escaped.
export function parseTabLine(line: string): TabEntry | undefined {
  const head = /^- (\d+):( \(current\))? \[/.exec(line.replace(/\r$/, ''));
  if (!head) return undefined;
  let body = line.replace(/\r$/, '').slice(head[0].length);
  const isolated = / \[isolatedContext: [^\]]*\]$/.exec(body);
  if (isolated) body = body.slice(0, isolated.index);
  if (body.endsWith(' [crashed]')) body = body.slice(0, -' [crashed]'.length);
  // The closing ")" is the last one, so a URL may contain ")". The title/URL split is the last "](", so a title may contain "](".
  if (!body.endsWith(')')) return undefined;
  const inner = body.slice(0, -1), split = inner.lastIndexOf('](');
  if (split < 0) return undefined;
  return { index: Number(head[1]), current: Boolean(head[2]), title: inner.slice(0, split), url: inner.slice(split + 2) };
}

export function tabEntries(result: McpToolResult): TabEntry[] {
  const text = (result.content || []).filter(item => item && item.type === 'text').map(item => item.text).join('\n'), tabs: TabEntry[] = [];
  for (const line of text.split('\n')) { const tab = parseTabLine(line); if (tab) tabs.push(tab); }
  return tabs;
}

const withoutTrailingSlash = (value: string) => value.endsWith('/') ? value.slice(0, -1) : value;
export const sameUrl = (left: string, right: string) => left === right || withoutTrailingSlash(left) === withoutTrailingSlash(right);

// Exact URL first, then one trailing slash. Several matches are not guessed: the first can still be the wrong
// same-URL tab, and the later (current) check would pass. A title that belongs to exactly one of them tells them
// apart. No parsed list at all (the bridge-policy stand-in answers with JSON) stays unparsed so the raw index remains.
export function matchTab(tabs: TabEntry[], target: { url?: unknown; title?: unknown } | undefined): TabMatch {
  if (!tabs.length) return { kind: 'unparsed' };
  if (!target || typeof target.url !== 'string') return { kind: 'missing' };
  const url = target.url;
  const exact = tabs.filter(tab => tab.url === url);
  const chosen = exact.length ? exact : tabs.filter(tab => withoutTrailingSlash(tab.url) === withoutTrailingSlash(url));
  if (chosen.length === 1) return { kind: 'match', index: chosen[0].index };
  if (!chosen.length) return { kind: 'missing' };
  const title = typeof target.title === 'string' ? target.title : undefined;
  const titled = title === undefined ? [] : chosen.filter(tab => tab.title === title);
  if (titled.length === 1) return { kind: 'match', index: titled[0].index, title };
  return { kind: 'ambiguous' };
}
