import React from "react";
import { createRoot } from "react-dom/client";
import { Platform, Text, View } from "react-native";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { LiveBrowserSurface, LiveBrowserWorkspacePanel } from "../client/browser";
import { WorkspaceBrowserTabHost } from "../client/workspace-tabs";
import { createNavigationGuard } from "../client/workspace-tabs-model";
import { Icon, ToastHost } from "./adapter.jsx";
import { paseoDark, paseoLight } from "./themes.js";

import { bindTranslator, createTranslator } from '../shared/i18n';
import en from '../shared/locales/en.json';
import kitEn from '../shared/locales/kit/en.json';
import zh from '../shared/locales/zh-CN.json';
import kitZh from '../shared/locales/kit/zh-CN.json';
import { lang, fixtureFrame } from "./fixtures.js";

// English by default; `?lang=zh-CN` renders the Chinese catalog and fixture data.
bindTranslator(lang === "zh-CN" ? createTranslator("zh-CN", [zh, kitZh]) : createTranslator("en", [en, kitEn]));
document.documentElement.lang = lang;

const params = new URLSearchParams(location.search);
// `?os=android` takes the Android branches decided while rendering (the swipe shield around the picture) in this browser.
// Module-level values were already computed for the web, so styles and fonts stay those of the web preview.
if (params.get("os") === "android") Platform.OS = "android";
const theme = params.get("theme") === "light" ? paseoLight : paseoDark;
globalThis.__previewTheme = theme;
const compact = innerWidth < 700;
const panel = params.get("panel");
document.documentElement.style.colorScheme = theme === paseoLight ? "light" : "dark";
document.body.style.background = theme.colors.surface0;
globalThis.__navigation = [];
const navigation = { openAgent: input => globalThis.__navigation.push({ kind: "agent", ...input }), openWorkspace: input => globalThis.__navigation.push({ kind: "workspace", ...input }), ...(compact || params.get("electron") === "0" ? {} : { openBrowser: input => globalThis.__navigation.push({ kind: "browser", ...input }) }) };
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
const props = { theme, host: { id: "fixture-host", label: lang === "zh-CN" ? "测试主机" : "Test host" }, layout: { compact, platform: "web" }, navigation };

// A connected, idle screencast with no new image. Metadata polling should only request missing pictures.
if (params.get("scenario") === "stream") props.subscribeFrameStream = (_input, onEvent) => {
  onEvent({ frame: null });
  return () => {};
};

// An on-demand stream with a synthetic round trip and deliberately unrelated server clock.
if (params.get("scenario") === "adaptive") props.subscribeFrameStream = (input, onEvent) => {
  const id = crypto.randomUUID();
  globalThis.__browserCalls.push({ name: "stream.open", input: { ...input, id } });
  let seq = 0;
  globalThis.__paint = () => {
    const event = fixtureFrame(input);
    if (!event.frame) return;
    event.frame.id = id + "-" + (++seq);
    event.frame.capturedAt = 1;
    if (input.quality === "auto") event.frame.stream = { id, seq, fps: 18, quality: 60, scale: 0.85, settled: false, latencyMs: 145 };
    onEvent(event);
  };
  globalThis.__paint();
  return () => { globalThis.__browserCalls.push({ name: "stream.close", input: { id } }); };
};

/** Host chrome stand-in: the surface title bar the real app draws above every plugin surface. */
function HostTitle() {
  if (params.get("host") === "0") return null;
  return <View style={{ flexDirection: "row", alignItems: "center", gap: 10, height: compact ? 44 : 36, paddingHorizontal: 14, borderBottomWidth: 1, borderBottomColor: theme.colors.border, backgroundColor: theme.colors.surface0 }}>
    {compact ? <Icon name="ChevronLeft" size={18} color={theme.colors.foregroundMuted} /> : <Icon name="MonitorSmartphone" size={16} color={theme.colors.foregroundMuted} />}
    <Text style={{ flex: 1, color: theme.colors.foreground, fontSize: 14 }}>Live Browser</Text>
    {compact ? null : <Icon name="X" size={16} color={theme.colors.foregroundMuted} />}
  </View>;
}

const claimNavigation = createNavigationGuard();
const tab = { id: "preview-tab", setTitle: title => { globalThis.__panelTitle = title; } };
function PreviewSurface() {
  const [screen, setScreen] = React.useState(null);
  if (!panel || screen) return <LiveBrowserSurface {...props} params={screen} />;
  const openOverview = () => {
    globalThis.__navigation.push({ kind: "screen", screenId: "live-browser", overview: panel });
    setScreen({ overview: panel });
  };
  return <WorkspaceBrowserTabHost {...props} context="workspace" workspaceId={panel} tab={tab} revision={0}
    params={{ url: params.get("savedUrl") }} claimNavigation={claimNavigation}
    WorkspaceComponent={LiveBrowserWorkspacePanel} onOpenOverview={openOverview} />;
}

createRoot(document.getElementById("root")).render(<QueryClientProvider client={queryClient}>
  <HostTitle />
  <View testID="preview-surface" style={{ flex: 1, minHeight: 0 }}>
    <PreviewSurface />
  </View>
  <ToastHost />
</QueryClientProvider>);
