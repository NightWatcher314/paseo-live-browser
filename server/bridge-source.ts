import { t } from '../shared/text';
import { bridgeBudgets, BUDGETS } from './budgets';
import { MCP_ENVIRONMENT } from './runtime';
import type { BridgeConfig } from './bridge/config';
import bundle from './generated/bridge.txt';

/**
 * The MCP bridge an Agent runs, written into the plugin's data directory so plugin bundling need not retain source files.
 * server/bridge/ is its source and scripts/build-bridge.mjs bundles it; the line before the bundle is its configuration.
 * runtimeRoot is baked in: the bridge starts Playwright MCP only from that runtime directory.
 */
export function bridgeScript(runtimeRoot:string,budgets=BUDGETS):string{
 const config:BridgeConfig={runtimeRoot,budgets:bridgeBudgets(budgets),mcpEnvironment:MCP_ENVIRONMENT,text:bridgeMessages()};
 return `const LIVE_BROWSER_BRIDGE=${JSON.stringify(config)};\n${bundle}`;
}

/** Resolved when the bridge starts and on every language change in its session metadata. */
export const bridgeMessages=()=>({
 metadataRequired:t('bridge.metadataRequired'),
 invalidSessionFile:t('bridge.invalidSessionFile'),
 sessionTooLarge:t('bridge.sessionTooLarge'),
 notRunning:t('bridge.notRunning'),
 loopbackRequired:t('bridge.loopbackRequired'),
 mcpMissing:t('bridge.mcpMissing'),
 mcpScriptRejected:t('bridge.mcpScriptRejected'),
 callFailed:t('bridge.callFailed'),
 mcpExited:t('bridge.mcpExited'),
 mcpUnavailable:t('bridge.mcpUnavailable'),
 toolTimeout:t('bridge.toolTimeout'),
 controlFailed:t('bridge.controlFailed'),
 gateUnavailable:t('bridge.gateUnavailable'),
 pathsArray:t('bridge.pathsArray'),
 workspaceMissing:t('bridge.workspaceMissing'),
 invalidUploadPath:t('bridge.invalidUploadPath'),
 dialogFailed:t('bridge.dialogFailed'),
 inspectionFailed:t('bridge.inspectionFailed'),
 panelManaged:t('bridge.panelManaged'),
 unsafeTool:t('bridge.unsafeTool'),
 requestDetailsBlocked:t('bridge.requestDetailsBlocked'),
 unconfirmedTabIndex:t('bridge.unconfirmedTabIndex'),
 unconfirmedNavigation:t('bridge.unconfirmedNavigation'),
 targetClosed:t('bridge.targetClosed'),
 tabsUnreadable:t('bridge.tabsUnreadable'),
 tabsChanged:t('bridge.tabsChanged'),
 ambiguousTab:t('bridge.ambiguousTab'),
 tabNotListed:t('bridge.tabNotListed'),
 uploadMissing:t('bridge.uploadMissing'),
 uploadSymlink:t('bridge.uploadSymlink'),
 uploadNotRegular:t('bridge.uploadNotRegular'),
 uploadOutside:t('bridge.uploadOutside'),
 unsupportedTool:t('bridge.unsupportedTool'),
 selectionFailed:t('bridge.selectionFailed'),
 batchInvalid:t('bridge.batchInvalid'),
 batchUnsupportedTool:t('bridge.batchUnsupportedTool'),
 profileFailed:t('bridge.profileFailed'),
 downloadsFailed:t('bridge.downloadsFailed'),
});
export type BridgeText = ReturnType<typeof bridgeMessages>;
