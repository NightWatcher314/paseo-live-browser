import type { BridgeText } from '../bridge-source';
import type { bridgeBudgets } from '../budgets';
import type { MCP_ENVIRONMENT } from '../runtime';

export type BridgeConfig = {
  runtimeRoot: string;
  budgets: ReturnType<typeof bridgeBudgets>;
  mcpEnvironment: typeof MCP_ENVIRONMENT;
  text: BridgeText;
};

// bridgeScript() defines this in the line it puts before the bundle.
declare const LIVE_BROWSER_BRIDGE: BridgeConfig;
export const { runtimeRoot, budgets, mcpEnvironment } = LIVE_BROWSER_BRIDGE;

let messages: Record<string, string> = LIVE_BROWSER_BRIDGE.text;
/** The session metadata carries the messages again, in the language the user picked last. */
export function addMessages(text: Record<string, string>) { messages = { ...messages, ...text }; }
export function text(id: keyof BridgeText, params: Record<string, unknown> = {}): string {
  return (messages[id] || id).replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, key: string) => Object.hasOwn(params, key) ? String(params[key] ?? '') : whole);
}
