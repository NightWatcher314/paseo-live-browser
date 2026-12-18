import { EventEmitter } from 'node:events';
import { clickTarget } from './mcp-steps';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BrowserContext, BrowserPage } from './browser-types';

export type McpToolDefinition = {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
};

export type McpToolResult = {
  content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  isError?: boolean;
};

export const READONLY_TOOLS = new Set([
  'browser_snapshot',
  'browser_find',
  'browser_wait_for',
  'browser_take_screenshot',
  'browser_console_messages',
  'browser_network_requests',
  'browser_network_request',
]);

export const WRITE_TOOLS = new Set([
  'browser_navigate',
  'browser_navigate_back',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_press_key',
  'browser_select_option',
  'browser_hover',
  'browser_drag',
  'browser_drop',
  'browser_file_upload',
  'browser_handle_dialog',
  'browser_evaluate',
  'browser_resize',
  'browser_emulate_media',
  'browser_tabs',
]);

export const FILE_TOOLS = new Set(['browser_file_upload', 'browser_drop']);
export const RESPONSE_PARTS = new Set(['response-headers', 'response-body']);
export const UNSAFE_TOOLS = new Set(['browser_run_code_unsafe', 'browser_run_code']);
export const BATCH_ALLOWED_TOOLS = new Set([
  'browser_navigate',
  'browser_navigate_back',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_press_key',
  'browser_select_option',
  'browser_hover',
  'browser_find',
  'browser_wait_for',
  'browser_evaluate',
  'browser_snapshot',
  'browser_take_screenshot',
  'browser_resize',
  'browser_emulate_media',
  'browser_read_page',
]);

export const CLICK_TARGET = {
  description: 'Snapshot ref, unique selector or exact accessible {role, name}. Multiple matches fail.',
  anyOf: [
    { type: 'string' },
    {
      type: 'object',
      properties: { role: { type: 'string', pattern: '^[a-z]+$' }, name: { type: 'string', minLength: 1 } },
      required: ['role', 'name'],
      additionalProperties: false,
    },
  ],
};

export const OUTPUT_MODE = { type: 'string', enum: ['compact', 'full'], default: 'compact' };
export const TABS_DESCRIPTION = 'List, create, select or close workspace tabs. Prefer stable tabId from list. Returns tabs and basic session state. Set output to full for activity, settings and diagnostics.';

export const SNAPSHOT_FILTER_PROPERTIES = {
  interactiveOnly: {
    type: 'boolean',
    description: 'Keep only interactive controls (button, link, textbox, checkbox, radio, combobox, tab, menuitem, etc.) and drop wrapper noise.',
  },
  filter: {
    type: 'string',
    maxLength: 200,
    description: 'Case-insensitive substring filter over snapshot lines (keeps matching lines with their refs).',
  },
  maxLines: {
    type: 'integer',
    minimum: 10,
    maximum: 2000,
    description: 'Optional maximum number of YAML snapshot lines to return.',
  },
};

export const EXTRA_TOOLS: McpToolDefinition[] = [
  {
    name: 'browser_read_page',
    description: 'Read the current or explicit shared tab as clean article Markdown or visible text, optionally filtered by literal text. No navigation or modification. Reports truncation and extraction method.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string' },
        mode: { type: 'string', enum: ['article', 'visible'], default: 'article' },
        selector: { type: 'string', maxLength: 500 },
        query: { type: 'string', maxLength: 200 },
        maxChars: { type: 'integer', minimum: 500, maximum: 60000, default: 16000 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: 'browser_diagnostics',
    description: 'Inspect shared browser/runtime and visible network/login signals. Does not navigate, refresh or expose cookies. Accessible pages do not prove successful authentication.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: 'browser_profile',
    description: 'Inspect, switch, or fork the host-level browser profile bound to this workspace. Workspaces share the native "default" Chromium profile automatically unless switched to another named profile (e.g. "work", "clean") or "isolated" (incognito context). Actions: list/current (read-only), switch (attaches workspace to target profile and optionally reloads active page), fork (copies cookies from name/default into an isolated incognito context that never writes back), clear (clears active profile storage), delete (removes an unused named profile).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'current', 'switch', 'fork', 'clear', 'delete'], default: 'list' },
        name: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$', description: 'Target profile name for switch/delete, or source profile name for fork (defaults to "default").' },
        reload: { type: 'boolean', default: true, description: 'For switch/fork: reload the active HTTP(S) tab after applying the profile (default true).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'browser_downloads',
    description: 'List files downloaded by the shared browser in this workspace, copy a completed download into the workspace directory, or clear old downloads.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'copy_to_workspace', 'clear'], default: 'list' },
        filename: { type: 'string', maxLength: 255, description: 'Filename from list to copy into the workspace.' },
        destRelativePath: { type: 'string', maxLength: 512, description: 'Optional destination path relative to the workspace root (defaults to downloads/<filename>).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'browser_batch',
    description: 'Run 1–30 ordered steps on the current tab. Use browser_click with target {role, name} for an exact unique match, then browser_wait_for with text or textGone. Manual takeover always stops execution. Compact output keeps observations, errors and the last result. Set output to full for intermediate action text. finalSnapshot accepts true or {interactiveOnly, filter, maxLines}.',
    inputSchema: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 30,
          items: {
            type: 'object',
            properties: {
              tool: { type: 'string', enum: [...BATCH_ALLOWED_TOOLS] },
              arguments: { type: 'object' },
              delayMs: { type: 'integer', minimum: 0, maximum: 10000 },
            },
            required: ['tool'],
            additionalProperties: false,
          },
        },
        stopOnError: { type: 'boolean', default: true },
        output: OUTPUT_MODE,
        returnLastScreenshot: {
          type: 'boolean',
          default: false,
          description: 'Attach the last browser_take_screenshot image, even if followed by other steps. Omit filename on that step.',
        },
        finalSnapshot: {
          anyOf: [
            { type: 'boolean' },
            { type: 'object', properties: SNAPSHOT_FILTER_PROPERTIES, additionalProperties: false },
          ],
          default: false,
        },
      },
      required: ['steps'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
];

export type SnapshotFilterOptions = {
  interactiveOnly?: boolean;
  filter?: string;
  maxLines?: number;
};

const TARGET_REF_TOOLS = new Set([
  'browser_click',
  'browser_type',
  'browser_hover',
  'browser_select_option',
  'browser_drop',
  'browser_evaluate',
  'browser_take_screenshot',
  'browser_snapshot',
]);

export function extractSnapshotFilter(rawArgs: Record<string, unknown> | undefined): {
  forwarded: Record<string, unknown>;
  snapshotOpts: SnapshotFilterOptions | null;
} {
  if (!rawArgs || typeof rawArgs !== 'object') return { forwarded: {}, snapshotOpts: null };
  if (rawArgs.interactiveOnly === undefined && rawArgs.filter === undefined && rawArgs.maxLines === undefined) {
    return { forwarded: rawArgs, snapshotOpts: null };
  }
  const snapshotOpts: SnapshotFilterOptions = {
    interactiveOnly: rawArgs.interactiveOnly === true,
    filter: typeof rawArgs.filter === 'string' ? rawArgs.filter : undefined,
    maxLines: typeof rawArgs.maxLines === 'number' ? rawArgs.maxLines : undefined,
  };
  const rest = { ...rawArgs };
  delete rest.interactiveOnly;
  delete rest.filter;
  delete rest.maxLines;
  return { forwarded: rest, snapshotOpts };
}

export function normalizeMcpToolArgs(name: string, rawArgs: Record<string, unknown> | undefined): Record<string, unknown> {
  const input: Record<string, unknown> = rawArgs && typeof rawArgs === 'object' ? { ...rawArgs } : {};
  if (TARGET_REF_TOOLS.has(name) && typeof input.ref === 'string' && input.target === undefined) {
    input.target = input.ref;
    delete input.ref;
  }
  if (name === 'browser_click') input.target = clickTarget(input.target);
  if (name === 'browser_drag') {
    if (typeof input.startRef === 'string' && input.startTarget === undefined) {
      input.startTarget = input.startRef;
      delete input.startRef;
    }
    if (typeof input.endRef === 'string' && input.endTarget === undefined) {
      input.endTarget = input.endRef;
      delete input.endRef;
    }
  }
  if (name === 'browser_fill_form' && Array.isArray(input.fields)) {
    input.fields = input.fields.map((field) => {
      if (!field || typeof field !== 'object') return field;
      const obj = field as Record<string, unknown>;
      if (typeof obj.ref === 'string' && obj.target === undefined) {
        const copy: Record<string, unknown> = { ...obj, target: obj.ref };
        delete copy.ref;
        return copy;
      }
      return field;
    });
  }
  if (name === 'browser_find' && typeof input.query === 'string' && input.text === undefined && input.regex === undefined) {
    input.text = input.query;
    delete input.query;
  }
  if (name === 'browser_console_messages') {
    if (input.onlyErrors !== undefined) {
      if (input.level === undefined) input.level = input.onlyErrors ? 'error' : 'info';
      delete input.onlyErrors;
    }
    if (input.level === undefined) input.level = 'info';
  }
  if (name === 'browser_network_requests' && input.static === undefined) {
    input.static = false;
  }
  if (name === 'browser_take_screenshot') {
    if ('raw' in input) delete input.raw;
    if (input.scale === undefined) input.scale = 'css';
  }
  return input;
}

const INTERACTIVE_ROLE_RE = /^\s*-\s+(?:button|link|textbox|searchbox|combobox|checkbox|radio|switch|tab|menuitem|option|slider|spinbutton|listbox|treeitem|dialog|alert|heading)\b/i;
const FENCE = '```';
const YAML_FENCE_RE = /```yaml\n([\s\S]*?)```/g;

export function filterSnapshotYaml(yamlText: string, opts: SnapshotFilterOptions): string {
  const lines = yamlText.split('\n');
  const interactiveOnly = opts.interactiveOnly === true;
  const filterText = typeof opts.filter === 'string' ? opts.filter.trim().toLowerCase() : '';
  const maxLines = typeof opts.maxLines === 'number' && Number.isFinite(opts.maxLines)
    ? Math.max(10, Math.min(2000, Math.floor(opts.maxLines)))
    : 0;
  if (!interactiveOnly && !filterText && !maxLines) return yamlText;
  const kept: string[] = [];
  for (const line of lines) {
    const hasRef = /\[ref=[^\]]+\]/.test(line);
    const isInteractive = INTERACTIVE_ROLE_RE.test(line) || /\[cursor=pointer\]/.test(line);
    if (interactiveOnly && !(isInteractive && hasRef) && !(isInteractive && /:\s*\S/.test(line))) continue;
    if (filterText && !line.toLowerCase().includes(filterText)) continue;
    kept.push(interactiveOnly ? line.replace(/^\s+/, '  ') : line);
  }
  const total = kept.length;
  const sliced = maxLines && total > maxLines ? kept.slice(0, maxLines) : kept;
  const header = '# filtered snapshot: ' + sliced.length + '/' + lines.length + ' lines'
    + (interactiveOnly ? ' (interactiveOnly)' : '')
    + (filterText ? ' (filter=' + JSON.stringify(filterText) + ')' : '')
    + (maxLines && total > maxLines ? ' (' + (total - maxLines) + ' more matched lines omitted)' : '');
  return sliced.length ? [header, ...sliced].join('\n') : header + '\n# (no matching elements)';
}

export function applySnapshotFilter(result: McpToolResult, opts: SnapshotFilterOptions | null): McpToolResult {
  if (!result || !Array.isArray(result.content)) return result;
  if (!opts || (!opts.interactiveOnly && !opts.filter && !opts.maxLines)) return result;
  return {
    ...result,
    content: result.content.map((part) => {
      if (!part || part.type !== 'text' || typeof part.text !== 'string') return part;
      const replaced = part.text.replace(YAML_FENCE_RE, (_whole, body: string) => `${FENCE}yaml\n${filterSnapshotYaml(body, opts)}\n${FENCE}`);
      return { ...part, text: replaced === part.text && part.text.includes('[ref=') ? filterSnapshotYaml(part.text, opts) : replaced };
    }),
  };
}

export function extractResultText(result: McpToolResult | undefined): string {
  return (result && Array.isArray(result.content) ? result.content : [])
    .filter((item) => item && item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text!)
    .join('\n');
}

export function decorateToolCatalog(rawTools: McpToolDefinition[]): McpToolDefinition[] {
  const decorated = rawTools
    .filter((tool) => READONLY_TOOLS.has(tool.name) || WRITE_TOOLS.has(tool.name))
    .map((tool) => {
      if (tool.name === 'browser_handle_dialog') {
        return {
          ...tool,
          description: 'Respond to the pending shared-page dialog. It stays open until explicitly accepted or dismissed; manual takeover blocks Agent responses.',
          inputSchema: {
            type: 'object',
            properties: {
              accept: { type: 'boolean' },
              promptText: { type: 'string' },
              dialogId: { type: 'string' },
            },
            required: ['accept'],
            additionalProperties: false,
          },
        };
      }
      if (tool.name === 'browser_click') {
        const props = (tool.inputSchema?.properties as Record<string, unknown>) ?? {};
        return { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...props, target: CLICK_TARGET } } };
      }
      if (tool.name === 'browser_tabs') {
        const props = ((tool.inputSchema?.properties as Record<string, unknown>) ?? {});
        return {
          ...tool,
          description: TABS_DESCRIPTION,
          inputSchema: {
            ...tool.inputSchema,
            properties: {
              ...props,
              tabId: { type: 'string', description: 'Stable tab ID from browser_tabs list; preferred over index' },
              output: OUTPUT_MODE,
            },
          },
        };
      }
      if (tool.name === 'browser_snapshot') {
        const props = ((tool.inputSchema?.properties as Record<string, unknown>) ?? {});
        return {
          ...tool,
          description: 'Capture accessibility snapshot of the current page. Pass interactiveOnly: true or filter: "<keyword>" on large pages for compact, targeted refs.',
          inputSchema: {
            ...tool.inputSchema,
            properties: { ...props, ...SNAPSHOT_FILTER_PROPERTIES },
          },
        };
      }
      if (tool.name === 'browser_take_screenshot') {
        return {
          ...tool,
          description: 'Take a screenshot of the current page. Omit filename or use a relative path inside the workspace (do not pass /tmp paths).',
        };
      }
      return tool;
    });
  return [...decorated, ...EXTRA_TOOLS];
}

/**
 * Wraps a shared BrowserContext so an in-process @playwright/mcp BrowserBackend sees ONLY the pages
 * belonging to a single workspace, preventing cross-workspace tab visibility and URL/title collisions.
 */
export function createWorkspaceScopedContext(
  rawContext: BrowserContext,
  getPages: () => BrowserPage[],
  pageEmitter: EventEmitter,
  createOwnedPage: () => Promise<BrowserPage>,
): BrowserContext {
  return new Proxy(rawContext as unknown as Record<string, unknown>, {
    get(target, prop, receiver) {
      if (prop === 'pages') return () => getPages().filter((p) => !p.isClosed());
      if (prop === 'on' || prop === 'addListener') {
        return (event: string, listener: (...args: unknown[]) => void) => {
          if (event === 'page') {
            pageEmitter.on('page', listener);
            return receiver;
          }
          const fn = target[prop];
          return typeof fn === 'function' ? (fn as Function).call(target, event, listener) : receiver;
        };
      }
      if (prop === 'off' || prop === 'removeListener') {
        return (event: string, listener: (...args: unknown[]) => void) => {
          if (event === 'page') {
            pageEmitter.off('page', listener);
            return receiver;
          }
          const fn = target[prop];
          return typeof fn === 'function' ? (fn as Function).call(target, event, listener) : receiver;
        };
      }
      if (prop === 'newPage') return () => createOwnedPage();
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? (value as Function).bind(target) : value;
    },
  }) as unknown as BrowserContext;
}

type PlaywrightMcpServer = {
  connect(transport: InMemoryTransport): Promise<void>;
  close(): Promise<void>;
};

type PlaywrightMcpModule = {
  createConnection(
    config?: Record<string, unknown>,
    contextGetter?: () => Promise<BrowserContext>,
  ): Promise<PlaywrightMcpServer>;
};

type JsonRpcMessage = {
  jsonrpc: '2.0';
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string };
};

interface InMemoryTransport {
  start(): Promise<void>;
  close(): Promise<void>;
  send(message: JsonRpcMessage): Promise<void>;
  onmessage?: (message: JsonRpcMessage) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
}

function loadPlaywrightMcp(runtimeRoot: string): PlaywrightMcpModule {
  const req = createRequire(path.join(runtimeRoot, 'package.json'));
  return req('@playwright/mcp') as PlaywrightMcpModule;
}

const cachedCatalogs = new Map<string, Promise<McpToolDefinition[]>>();

/** Queries the exact live tool schemas from @playwright/mcp without starting Chromium. */
export async function getLiveToolCatalog(runtimeRoot: string): Promise<McpToolDefinition[]> {
  let promise = cachedCatalogs.get(runtimeRoot);
  if (!promise) {
    promise = (async () => {
      const mcp = loadPlaywrightMcp(runtimeRoot);
      const server = await mcp.createConnection({
        browser: { launchOptions: { headless: true } },
        capabilities: [],
      });
      const responses = new Map<number, (msg: JsonRpcMessage) => void>();
      let onmessage: ((msg: JsonRpcMessage) => void) | undefined;
      const transport: InMemoryTransport = {
        start: async () => {},
        close: async () => {},
        send: async (msg) => {
          if (typeof msg.id === 'number') {
            const cb = responses.get(msg.id);
            if (cb) {
              responses.delete(msg.id);
              cb(msg);
            }
          }
        },
        set onmessage(fn) { onmessage = fn; },
        get onmessage() { return onmessage; },
      };
      await server.connect(transport);
      try {
        const call = (id: number, method: string, params: Record<string, unknown>) =>
          new Promise<JsonRpcMessage>((resolve) => {
            responses.set(id, resolve);
            onmessage?.({ jsonrpc: '2.0', id, method, params });
          });
        await call(1, 'initialize', {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'live-browser-catalog', version: '1.2.0' },
        });
        onmessage?.({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
        const listed = await call(2, 'tools/list', {});
        const tools = ((listed.result as { tools?: McpToolDefinition[] } | undefined)?.tools) ?? [];
        return decorateToolCatalog(tools);
      } finally {
        await server.close().catch(() => {});
      }
    })();
    cachedCatalogs.set(runtimeRoot, promise);
    promise.catch(() => {
      if (cachedCatalogs.get(runtimeRoot) === promise) cachedCatalogs.delete(runtimeRoot);
    });
  }
  return promise;
}

/**
 * In-process @playwright/mcp host bound directly to one workspace's scoped BrowserContext.
 * Eliminates per-workspace @playwright/mcp OS processes and duplicate CDP connections.
 */
export class InProcessMcpHost {
  private server?: PlaywrightMcpServer;
  private onmessage?: (message: JsonRpcMessage) => void;
  private responses = new Map<number, { resolve: (msg: JsonRpcMessage) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private seq = 0;
  private initTask?: Promise<void>;
  private closed = false;
  private workspaceDir: string | null;

  constructor(
    private readonly runtimeRoot: string,
    private readonly outputDir: string,
    workspaceDirectory: string | null,
    private readonly getScopedContext: () => BrowserContext,
  ) {
    this.workspaceDir = workspaceDirectory;
  }

  setWorkspaceDirectory(dir: string | null): void {
    this.workspaceDir = dir;
  }

  private async ensureReady(): Promise<void> {
    if (this.closed) throw new Error('In-process MCP host is closed.');
    if (this.server) return;
    if (this.initTask) return this.initTask;
    this.initTask = (async () => {
      const mcp = loadPlaywrightMcp(this.runtimeRoot);
      const server = await mcp.createConnection(
        {
          outputDir: this.outputDir,
          timeouts: { action: 15000, navigation: 45000 },
          browser: { launchOptions: { headless: true } },
        },
        async () => this.getScopedContext(),
      );
      const transport: InMemoryTransport = {
        start: async () => {},
        close: async () => {},
        send: async (msg) => {
          // Answer server-initiated roots/list so BrowserBackend confines relative paths to this workspace.
          if (msg.method === 'roots/list' && msg.id !== undefined) {
            const roots = this.workspaceDir
              ? [{ uri: pathToFileURL(this.workspaceDir).href, name: 'workspace' }]
              : [];
            this.onmessage?.({ jsonrpc: '2.0', id: msg.id, result: { roots } });
            return;
          }
          if (typeof msg.id === 'number') {
            const pending = this.responses.get(msg.id);
            if (pending) {
              clearTimeout(pending.timer);
              this.responses.delete(msg.id);
              pending.resolve(msg);
            }
          }
        },
        set onmessage(fn) { selfOnMessage(fn); },
        get onmessage() { return getOnMessage(); },
      };
      const selfOnMessage = (fn: ((message: JsonRpcMessage) => void) | undefined) => { this.onmessage = fn; };
      const getOnMessage = () => this.onmessage;
      await server.connect(transport);
      this.server = server;
      await this.request(
        'initialize',
        {
          protocolVersion: '2025-03-26',
          capabilities: { roots: { listChanged: false } },
          clientInfo: { name: 'live-browser', version: '1.2.0' },
        },
        15000,
      );
      this.onmessage?.({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    })();
    try {
      await this.initTask;
    } finally {
      this.initTask = undefined;
    }
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<JsonRpcMessage> {
    if (this.closed || !this.onmessage) return Promise.reject(new Error('In-process MCP transport unavailable.'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.responses.delete(id);
        reject(new Error('Browser tool timed out.'));
      }, timeoutMs);
      timer.unref?.();
      this.responses.set(id, { resolve, reject, timer });
      this.onmessage!({ jsonrpc: '2.0', id, method, params });
    });
  }

  async selectTabIndex(index: number, timeoutMs = 15000): Promise<void> {
    await this.ensureReady();
    // Ensure backend initialized its tabs list, then select exact workspace-local index.
    await this.request('tools/call', { name: 'browser_tabs', arguments: { action: 'list' } }, timeoutMs);
    const res = await this.request('tools/call', { name: 'browser_tabs', arguments: { action: 'select', index } }, timeoutMs);
    if (res.error) throw new Error(res.error.message || 'Tab selection failed');
    const result = res.result as McpToolResult | undefined;
    if (result?.isError) throw new Error(extractResultText(result) || 'Tab selection failed');
  }

  async callTool(name: string, args: Record<string, unknown>, timeoutMs = 60000): Promise<McpToolResult> {
    await this.ensureReady();
    const res = await this.request('tools/call', { name, arguments: args }, timeoutMs);
    if (res.error) {
      return { isError: true, content: [{ type: 'text', text: res.error.message || 'Tool call failed.' }] };
    }
    return (res.result as McpToolResult) ?? { content: [] };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.responses.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('In-process MCP host closed.'));
    }
    this.responses.clear();
    const srv = this.server;
    this.server = undefined;
    this.onmessage = undefined;
    if (srv) await srv.close().catch(() => {});
  }
}
