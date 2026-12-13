import { defineRpc, defineSettings } from '@getpaseo/plugin';
import { z } from 'zod';
import { workspaceIdSchema } from './browser';

export const browserEngineSchema = z.enum(['system-chrome', 'full-chromium', 'headless-shell']);
export type BrowserEngine = z.infer<typeof browserEngineSchema>;

export const profileModeSchema = z.enum(['isolated', 'shared']);
export type ProfileMode = z.infer<typeof profileModeSchema>;

export const autoOpenTabSchema = z.enum(['background', 'explorer', 'off']);
export type AutoOpenTabMode = z.infer<typeof autoOpenTabSchema>;

export const DEFAULT_HOME_URL = 'https://www.google.com';

/** Normalize user-configured homepage / new-tab URL. Returns null to open a blank page. */
export function resolveHomeUrl(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || /^(?:demo|about:blank)$/i.test(trimmed)) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^https?:/i.test(trimmed)) return null;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export const runtimeSettingsSchema = z.object({
  attachToWorkspaceAgents: z.boolean().default(true),
  attachSubagents: z.boolean().default(false),
  autoOpenTab: autoOpenTabSchema.default('background'),
  browserEngine: browserEngineSchema.default('system-chrome'),
  homeUrl: z.string().max(2048).default(DEFAULT_HOME_URL),
  profileMode: profileModeSchema.default('shared'),
  idleTimeoutMinutes: z.number().int().min(0).max(1440).default(25),
  maxConcurrentBrowsers: z.number().int().min(0).max(20).default(6),
});
export type RuntimeSettingsValues = z.infer<typeof runtimeSettingsSchema>;

export const DEFAULT_RUNTIME_SETTINGS: RuntimeSettingsValues = {
  attachToWorkspaceAgents: true,
  attachSubagents: false,
  autoOpenTab: 'background',
  browserEngine: 'system-chrome',
  homeUrl: DEFAULT_HOME_URL,
  profileMode: 'shared',
  idleTimeoutMinutes: 25,
  maxConcurrentBrowsers: 6,
};

export const runtimeSettings = defineSettings({
  id: 'live-browser-runtime',
  scope: 'host',
  version: 1,
  schema: runtimeSettingsSchema,
});

export const storageStateStatusRpc = defineRpc({
  name: 'browser.storage_state.status',
  input: z.object({}),
  output: z.object({
    exists: z.boolean(),
    path: z.string(),
    updatedAt: z.number().nullable(),
    cookieCount: z.number().int().min(0),
    originCount: z.number().int().min(0),
    engine: browserEngineSchema,
    profileMode: profileModeSchema,
    systemChromePath: z.string().nullable(),
    fontsConfPath: z.string(),
    hasFontsConf: z.boolean(),
    runningWorkspaces: z.array(z.object({ id: workspaceIdSchema, label: z.string() })),
  }),
});

export const saveSharedStateRpc = defineRpc({
  name: 'browser.storage_state.save',
  input: z.object({ workspaceId: workspaceIdSchema }),
  output: z.object({
    path: z.string(),
    cookieCount: z.number().int().min(0),
    originCount: z.number().int().min(0),
  }),
});

export const applySharedStateRpc = defineRpc({
  name: 'browser.storage_state.apply',
  input: z.object({
    workspaceId: workspaceIdSchema,
    sourcePath: z.string().max(1024).optional(),
  }),
  output: z.object({
    importedCookies: z.number().int().min(0),
    importedOrigins: z.number().int().min(0),
  }),
});

export const browserProfileInfoSchema = z.object({
  name: z.string(),
  cookieCount: z.number().int().min(0),
  originCount: z.number().int().min(0),
  updatedAt: z.number().nullable(),
  encrypted: z.boolean().optional(),
  activeInWorkspaces: z.array(z.string()),
});

export const profileManageRpc = defineRpc({
  name: 'browser.profile.manage',
  input: z.object({
    workspaceId: workspaceIdSchema,
    action: z.enum(['list', 'current', 'switch', 'fork', 'clear', 'delete']).default('list'),
    name: z.string().max(64).optional(),
    reload: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean().optional(),
    activeProfile: z.string().nullable().optional(),
    previousProfile: z.string().nullable().optional(),
    forkedFrom: z.string().nullable().optional(),
    profileMode: profileModeSchema.optional(),
    encrypted: z.boolean().optional(),
    importedCookies: z.number().int().min(0).optional(),
    importedOrigins: z.number().int().min(0).optional(),
    reloaded: z.boolean().optional(),
    clearedProfile: z.string().optional(),
    deletedProfile: z.string().optional(),
    profiles: z.array(browserProfileInfoSchema).optional(),
  }),
});

export const downloadItemSchema = z.object({
  filename: z.string(),
  path: z.string(),
  size: z.number().int().min(0),
  modifiedAt: z.number(),
  inProgress: z.boolean(),
});

export const downloadsManageRpc = defineRpc({
  name: 'browser.downloads.manage',
  input: z.object({
    workspaceId: workspaceIdSchema,
    action: z.enum(['list', 'copy_to_workspace', 'clear']).default('list'),
    filename: z.string().max(255).optional(),
    destRelativePath: z.string().max(512).optional(),
  }),
  output: z.object({
    ok: z.boolean().optional(),
    downloadsDir: z.string().optional(),
    items: z.array(downloadItemSchema).optional(),
    copiedTo: z.string().optional(),
    size: z.number().int().min(0).optional(),
    removed: z.number().int().min(0).optional(),
  }),
});
