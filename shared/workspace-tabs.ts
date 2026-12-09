import { z } from 'zod';
import { workspaceIdSchema, type BrowserSession } from './browser';
import { autoOpenTabSchema } from './fork-settings';

/** Optional URL retargeting parameter accepted by the workspace browser panel (e.g. `/server-browser https://...`). */
export const workspacePanelParamsSchema = z.object({
  url: z.string().min(1).max(4096).optional(),
});

export type WorkspacePanelParams = z.infer<typeof workspacePanelParamsSchema>;

/**
 * Subscription contract pushed from daemon to client whenever an Agent starts or operates a workspace browser,
 * matching Paseo's `defineSubscription` contract shape across Paseo 0.13–0.20+.
 */
export const browserActivitySubscription = {
  name: 'browser.agent_activity',
  input: z.object({}),
  event: z.object({
    workspaceId: workspaceIdSchema,
    generation: z.number().int().nonnegative(),
    autoOpenTab: autoOpenTabSchema,
  }),
} as const;

export type BrowserActivityEvent = z.infer<typeof browserActivitySubscription.event>;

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
 * Compute the live Paseo workspace tab label from the workspace's shared browser session.
 * Returns `null` when idle so Paseo falls back to the static localized panel title.
 */
export function formatWorkspaceTabTitle(
  session: Pick<BrowserSession, 'status' | 'title' | 'url' | 'activeTabId' | 'tabs'> | null | undefined,
): string | null {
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
