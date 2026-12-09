import { z } from 'zod';
import type { BrowserSession } from './browser';

/** Parameters accepted by the workspace browser panel (`addWorkspacePanel`). */
export const workspacePanelParamsSchema = z.object({
  tabId: z.string().min(1).max(100).optional(),
  url: z.string().min(1).max(4096).optional(),
  title: z.string().min(1).max(120).optional(),
});

export type WorkspacePanelParams = z.infer<typeof workspacePanelParamsSchema>;

/**
 * Coalescing identity for Paseo workspace browser tabs:
 * - Default open (`{}`) reuses the workspace's primary `"main"` tab.
 * - Opening with an explicit `tabId` creates/reuses an independent Paseo workspace tab bound to that Chrome tab.
 */
export function workspacePanelIdentity(params?: WorkspacePanelParams | null): string {
  const tabId = params?.tabId?.trim();
  return tabId ? `tab:${tabId}` : 'main';
}

/** Trim and cap a page title so Paseo's workspace tab bar stays compact. */
export function compactTabTitle(raw: string | null | undefined, maxLength = 28): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned === 'about:blank') return null;
  const chars = Array.from(cleaned);
  return chars.length > maxLength ? `${chars.slice(0, maxLength - 1).join('')}…` : cleaned;
}

function hostFromUrl(url: string | null | undefined): string | null {
  if (!url || url === 'about:blank') return null;
  try {
    const parsed = new URL(url);
    return parsed.host || null;
  } catch {
    return null;
  }
}

/**
 * Compute the dynamic Paseo workspace tab label from the current shared browser session.
 * Returns `null` when idle with no pinned tab title so Paseo keeps the static localized panel title.
 */
export function formatWorkspaceTabTitle(
  session: Pick<BrowserSession, 'status' | 'title' | 'url' | 'activeTabId' | 'tabs'> | null | undefined,
  params?: WorkspacePanelParams | null,
): string | null {
  const pinnedId = params?.tabId?.trim();
  if (pinnedId) {
    const matched = session?.tabs?.find((item) => item.id === pinnedId);
    if (matched) {
      return compactTabTitle(matched.title) ?? compactTabTitle(hostFromUrl(matched.url)) ?? compactTabTitle(params?.title);
    }
    return compactTabTitle(params?.title);
  }
  if (!session || session.status !== 'running') return null;
  const active = (session.activeTabId ? session.tabs.find((item) => item.id === session.activeTabId) : null)
    ?? session.tabs.find((item) => item.active);
  return compactTabTitle(active?.title)
    ?? compactTabTitle(session.title)
    ?? compactTabTitle(hostFromUrl(active?.url ?? session.url));
}

/** Parse an optional URL argument passed to `/server-browser [url]`. */
export function normalizeSlashBrowserUrl(args: string | undefined): string | null {
  const trimmed = (args ?? '').trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(?::\d+)?(?:\/.*)?$/.test(trimmed) || /^localhost(?::\d+)?(?:\/.*)?$/i.test(trimmed) || /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:\/.*)?$/.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return null;
}
