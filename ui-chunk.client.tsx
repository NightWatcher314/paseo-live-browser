import type { PluginClientContext, PluginScreenProps, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { ServerBrowserSurface, ServerBrowserWorkspacePanel, type FrameStreamSubscriber } from "./client/browser";
import { clearFrameCache } from "./client/frame-cache";
import type { ChunkLifetime } from "./client/chunk-lifetime";
import type { ChunkExtras } from "./client/lazy-chunk";
import { followText } from "./shared/i18n";
import { frameStreamSubscription, type FrameStreamEvent, type FrameStreamInput } from "./shared/screencast";
import { BrowserLanguageSettings } from "./client/settings";

type ClientWithSubscribe = PluginClientContext & {
  subscribe?: (
    contract: typeof frameStreamSubscription,
    input: FrameStreamInput,
    onEvent: (event: FrameStreamEvent) => void,
    options?: { onClosed?: (info: { error?: Error }) => void },
  ) => (() => void) & { ready?: Promise<void> };
};

// Paseo freezes exports before the module body runs; keep this declaration hoisted.
export default function chunk() { return { api: 1, createSurfaces }; }
function createSurfaces(client: PluginClientContext, extras?: ChunkExtras) {
  followText(extras?.text);
  const openLanguage = () => client.openSettings('language');
  const openOverview = () => {
    if (typeof client.openScreen === "function") client.openScreen({ screenId: "server-browser" });
    else client.openSurface("server-browser");
  };
  const extended = client as ClientWithSubscribe;
  const subscribeFrameStream: FrameStreamSubscriber | undefined = typeof extended.subscribe === "function"
    ? (input, onEvent, onError) => {
      const handle = extended.subscribe!(frameStreamSubscription, input, onEvent, { onClosed: () => { onError?.(); } });
      handle.ready?.catch(() => { onError?.(); });
      return () => { handle(); };
    }
    : undefined;
  // Register the cache from this evaluated chunk, never a second copy imported by the stub.
  // A surface rendered after entry teardown stays empty and releases that cache immediately.
  function Browser({ chunkLifetime, ...props }: PluginScreenProps & { chunkLifetime: ChunkLifetime }) {
    return chunkLifetime.attach(clearFrameCache) ? <ServerBrowserSurface {...props} onOpenLanguage={openLanguage} subscribeFrameStream={subscribeFrameStream} /> : null;
  }
  function Workspace({ chunkLifetime, ...props }: PluginWorkspacePanelProps & { chunkLifetime: ChunkLifetime }) {
    return chunkLifetime.attach(clearFrameCache) ? <ServerBrowserWorkspacePanel {...props} onOpenOverview={openOverview} onOpenLanguage={openLanguage} subscribeFrameStream={subscribeFrameStream} /> : null;
  }
  return { "server-browser": Browser, "workspace-browser": Workspace, language: BrowserLanguageSettings };
}
