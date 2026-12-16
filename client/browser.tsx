import { translator } from '../shared/i18n';
import { t } from '../shared/text';
import { openExternalUrl, useRpc, type PluginSurfaceProps, type PluginWorkspacePanelProps } from '@getpaseo/plugin/client';
import { Icon, useToast } from '@getpaseo/plugin/client/react-native';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Image, KeyboardAvoidingView, PanResponder, PixelRatio, Platform, Pressable, ScrollView, Text, View, type GestureResponderEvent } from 'react-native';
import {
  actionRpc, agentRpc, deleteOrphanRpc, diagnosticsRpc, frameRpc, inputRpc, optionsRpc, orphanRpc, portsRpc, servicesRpc, stopOrphanRpc, readPageRpc, startRpc, stateRpc,
  type BrowserAction, type BrowserAgentPort, type BrowserInputEvent, type BrowserService, type BrowserTarget, type BrowserFrameResult, type BrowserOverviewItem, type BrowserProfile, type BrowserReading, type BrowserSession, type BrowserWorkspace,
} from '../shared/browser';
import { profileManageRpc } from '../shared/fork-settings';
import { frameFeedbackRpc, type FrameStreamEvent, type FrameStreamInput, type StreamQuality } from '../shared/screencast';
import { watchStream } from './stream-feedback';
import { bindInput, contextHolds, editDraft, emptyDraft, followBatch, frameInScope, frameMatchesSession, sameTarget, type InputRequest } from './input-target';
import { dropAll, droppedMessage, enqueueInput, nextInputSeq, settleBatch, splitText, takeBatch, type QueuedInput } from './input-queue';
import { frameCache, retainFrameHost } from './frame-cache';
import { FrameCanvas } from './frame-canvas';
import { bindFrameKeyboard, bindFramePointer, bindFrameWheel, cancelFrameComposition, focusFrame, observePanel } from './web';
import { AddressField, BusyPill, InputDock, ModeSwitch, StageMessage, TabCountButton, useSheetPresence } from './chrome';
import { computeViewportLayout, mapViewportPoint } from './viewport-geometry';
import { BrowserOverview, recallFrame, rememberFrame, useBrowserOverview } from './overview';
import { agentStatus, currentAgentActivity, linkedAgent, OVERVIEW_POLL_MS, pageHost, resolveBrowserWorkspace } from './overview-model';
import { BrowserAgentTabs } from './agent-tabs';
import { buildAgentTabGroups, controlLooks, projectColorIdentity, tabGlyph } from './agent-tabs-model';
import { effectiveQuality, frameDelay, frameLimits, frameTargetMs, initialPacing, recordFrame, type FramePacing } from './frame-pacing';
import { deviceOpenableUrl } from './local-open';
import { ActionMenu, Badge, Banner, BottomBar, Button, IconButton, MetaLine, ProjectMark, StatusDot, fontSize, hairline, hue, radius, space, toneColor, useCompactLayout, withAlpha, type MenuAction, type Tone } from './kit';
import { StateGlyph } from './looks';
import { SwipeShield } from './swipe-shield';
import { Ping } from './motion';
import { PORTS_POLL_MS, mergePorts, portsRequest, type PortsData } from './agent-ports-model';
import type { AgentPortsView } from './agent-ports';
import { ActivitySheet, AgentSheet, DialogSheet, OrphansSheet, DiagnosticsSheet, PageTabsSheet, ProfileSheet, ReadingSheet, ResourcesSheet, ServicesSheet, StopSheet, TakeoverSheet, ViewSheet, WorkspacePickerSheet, qualityLabel, type FrameMetrics, type ProfileItemView, type TakeoverAction } from './tools';

type Theme = PluginSurfaceProps['theme'];
type Frame = NonNullable<BrowserFrameResult['frame']>;
type PageCheck = { name: string; status: 'ok' | 'warning' | 'error'; detail: string };
type SheetName = 'menu' | 'tabs' | 'view' | 'reading' | 'diagnostics' | 'profile' | 'activity' | 'resources' | 'agent' | 'stop' | 'dialog' | 'orphans' | 'services' | 'takeover';
export type FrameStreamSubscriber = (
  input: FrameStreamInput,
  onEvent: (event: FrameStreamEvent) => void,
  onError?: () => void,
) => () => void;

type AutoTakeoverAction =
  | { kind: 'click'; x: number; y: number }
  | { kind: 'scroll'; deltaX: number; deltaY: number }
  | { kind: 'tab'; tabId: string }
  | { kind: 'closeTab'; tabId: string }
  | { kind: 'newTab'; url?: string };

type ScreenProps = PluginSurfaceProps & {
  onOpenLanguage?: () => void;
  subscribeFrameStream?: FrameStreamSubscriber;
  workspaceId: string;
  workspaceTitle: string;
  visible: boolean;
  workspace: BrowserWorkspace;
  overviewItem?: BrowserOverviewItem;
  overviewItems: BrowserOverviewItem[];
  onSelectWorkspace: (id: string) => void;
  onOpenOverview: () => void;
  onPickWorkspace: () => void;
  profiles: BrowserProfile[];
  /** Phone-style chrome: one top row, navigation in a bottom bar while in manual control. */
  compactChrome: boolean;
  /** Embedded inside a single workspace tab: hide the cross-workspace switcher row to reclaim vertical space. */
  singleWorkspace?: boolean;
};
const noItems: BrowserOverviewItem[] = [];

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? t("browserUi.connectionTemporarilyUnavailable"));
  const raw = message.replace(/^Request failed:\s*/i, '').replace(/\s+requestType=\S+\s+code=\S+[\s\S]*$/, '').trim();
  // i18n-ignore: match legacy server errors, not display text.
  if (/agent.*busy|正在.*操作|takeover/i.test(raw)) return t("browserUi.theCurrentActionIsFinishingTryTaking");
  if (/timeout|timed out/i.test(raw)) return t("browserUi.theServerIsRespondingSlowlyTryAgain");
  if (/disconnect|offline|closed.*connection|not connected/i.test(raw)) return t("browserUi.disconnectedFromTheServerReconnectToContinue");
  return raw.length > 240 ? `${raw.slice(0, 240)}…` : raw;
}
/** React Native types know only `auto` and `pointer`; the web also shows `progress` while a click waits for the next picture. */
const webCursor = (cursor: string) => (Platform.OS === 'web' ? { cursor } : {}) as object;
/** The end of a long text, which is where typing happens. */
const lastChars = (text: string, count: number) => { const chars = Array.from(text); return chars.length > count ? `…${chars.slice(-count).join('')}` : text; };
const compositionDropped = () => t("browserUi.thePageOrControllerChangedUnconfirmedInput");
/** The pill of a request in flight takes the colour of what it waits for: handing to the Agent violet, taking over amber, page work blue. */
const busyTone = (kind: string | null): Tone => kind === 'agent' ? controlLooks.agent.hue : kind === 'manual' || kind === 'takeover' ? controlLooks.manual.hue : 'info';

/** Placeholder chrome while the first workspace list loads: the browser's shape, no fake content. */
function BrowserSkeleton({ theme, compact, children }: { theme: Theme; compact: boolean; children?: ReactNode }) {
  const { colors } = theme;
  const block = (width: number | `${number}%`, height = 20, key?: string) => <View key={key} style={{ width, height, borderRadius: radius.sm, backgroundColor: colors.surface2 }} />;
  return <View accessibilityRole="progressbar" accessibilityLabel={t("browserUi.loading")} style={{ flex: 1, minHeight: 0 }}>
    {!compact && <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.sm, height: 40, paddingHorizontal: space.md, borderBottomWidth: hairline, borderBottomColor: colors.border }}>{block(20)}{block(140)}{block(110)}</View>}
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.sm, height: compact ? 48 : 40, paddingHorizontal: space.md, borderBottomWidth: hairline, borderBottomColor: colors.border }}>
      {compact ? <>{block(28, 28)}{block('55%', 16)}</> : <>{['a', 'b', 'c'].map((key) => block(20, 20, key))}{block('60%', 28)}</>}
    </View>
    {children ? <View style={{ padding: space.md }}>{children}</View> : null}
    <View style={{ flex: 1, backgroundColor: colors.surface1 }} />
  </View>;
}

function BrowserShell(props: PluginSurfaceProps & { fixedWorkspaceId?: string; initialOverview?: string; onOpenOverview?: () => void; onOpenLanguage?: () => void; subscribeFrameStream?: FrameStreamSubscriber }) {
  const getOptions = useRpc(optionsRpc);
  useEffect(() => retainFrameHost(props.host.id), [props.host.id]);
  // A host keeps recent tabs mounted with display:none; their zero-size layout pauses polling.
  const [visible, setVisible] = useState(false);
  const [shell, setShell] = useState<unknown>(null);
  const [inView, setInView] = useState(true);
  useEffect(() => observePanel(shell, setInView), [shell]);
  const [shortWindow, setShortWindow] = useState(false);
  const layout = useCompactLayout(props.layout.compact);
  const overview = useBrowserOverview(props.host.id, visible && inView);
  const { fixedWorkspaceId } = props;
  const options = useQuery({
    queryKey: ['live-browser', props.host.id, 'options', translator().language, translator().hash],
    queryFn: () => getOptions({}), enabled: overview.active, staleTime: 15_000, retry: 1, refetchOnWindowFocus: false,
    // A restored workspace without saved browser data may only appear in options.
    refetchInterval: (query) => fixedWorkspaceId && overview.active && !query.state.data?.workspaces.some((item) => item.id === fixedWorkspaceId) ? OVERVIEW_POLL_MS : false,
  });
  const [selectedId, setSelectedId] = useState(props.initialOverview ?? '');
  const [view, setView] = useState<'browser' | 'overview'>(props.initialOverview ? 'overview' : 'browser');
  const [picking, setPicking] = useState(false);
  const [orphanOpen, setOrphanOpen] = useState(false);
  const workspaces = useMemo(() => {
    const items = new Map((options.data?.workspaces ?? []).map((workspace) => [workspace.id, workspace]));
    for (const item of overview.data?.items ?? []) items.set(item.workspace.id, item.workspace);
    return [...items.values()];
  }, [options.data?.workspaces, overview.data?.items]);
  const items = overview.data?.items ?? noItems;
  const workspace = resolveBrowserWorkspace(workspaces, view === 'browser' ? overview.data?.items : undefined, selectedId, fixedWorkspaceId);
  const workspaceId = fixedWorkspaceId ?? workspace?.id ?? '';
  useEffect(() => {
    if (fixedWorkspaceId === undefined && workspaceId && workspaceId !== selectedId) setSelectedId(workspaceId);
  }, [fixedWorkspaceId, workspaceId, selectedId]);
  const overviewItem = items.find((item) => item.workspace.id === workspaceId);
  const select = useCallback((id: string) => { setSelectedId(id); setView('browser'); setPicking(false); }, []);
  const openOverview = useCallback(() => {
    if (fixedWorkspaceId !== undefined) props.onOpenOverview?.();
    else setView('overview');
  }, [fixedWorkspaceId, props.onOpenOverview]);
  const pickWorkspace = useCallback(() => setPicking(true), []);
  const refetchOverview = overview.refetch, refetchOptions = options.refetch;
  const refresh = useCallback(() => { void refetchOptions(); void refetchOverview({ cancelRefetch: false }); }, [refetchOptions, refetchOverview]);
  const started = useMemo(() => new Set(items.filter((item) => item.session.status !== 'idle').map((item) => item.workspace.id)), [items]);
  const failure = overview.error || options.error;
  const loading = !overview.data && !failure;
  const pickerPresent = useSheetPresence(picking ? 'picker' : null);
  const { theme } = props, compact = layout.compact;
  let content: ReactNode;
  if (view === 'overview') content = <BrowserOverview theme={theme} compact={compact} hostId={props.host.id} items={items} loading={loading} error={failure ? errorMessage(failure) : null}
    selectedId={workspaceId} onSelect={select} onBack={workspaceId ? () => setView('browser') : undefined} onAddWorkspace={pickWorkspace}
    stale={overview.stale} active={overview.active} pending={overview.isFetching} checkedAt={overview.data?.checkedAt} onRefresh={refresh} onOpenOrphans={() => setOrphanOpen(true)} />;
  else if (workspace) content = <BrowserScreen key={`${props.host.id}:${workspaceId}`} {...props} workspaceId={workspaceId} workspaceTitle={workspace.title} workspace={workspace}
    overviewItem={overviewItem} overviewItems={items} onSelectWorkspace={select} onOpenOverview={openOverview} onPickWorkspace={pickWorkspace}
    visible={overview.active} profiles={options.data?.profiles ?? []} compactChrome={compact || shortWindow} singleWorkspace={!!props.fixedWorkspaceId} />;
  else if (failure) content = <BrowserSkeleton theme={theme} compact={compact}><Banner theme={theme} tone="danger" message={errorMessage(failure)} action={{ label: t("browserUi.retry"), onPress: refresh }} /></BrowserSkeleton>;
  else if (fixedWorkspaceId !== undefined && !loading && options.data) content = <StageMessage theme={theme} icon="FolderOpen" tone="info" title={t("browserUi.workspaceNotListed")}
    action={{ label: t("browserUi.retry"), icon: 'RefreshCw', testID: 'live-browser-workspace-retry', onPress: refresh }} />;
  else if (fixedWorkspaceId === undefined && !loading && options.data && !workspaces.length) content = <StageMessage theme={theme} icon="FolderOpen" tone="info" title={t("browserUi.noWorkspacesYet")} message={t("browserUi.openAProjectInPaseoToStart")} />;
  else content = <BrowserSkeleton theme={theme} compact={compact} />;
  return <View ref={setShell} testID="live-browser-shell" onLayout={(event) => { const { width, height } = event.nativeEvent.layout; setVisible(width > 0 && height > 0); setShortWindow(height > 0 && height < 500); layout.onLayout(event); }} style={{ flex: 1, minHeight: 0, overflow: 'hidden', backgroundColor: theme.colors.surface0 }}>
    {content}
    {!workspaceId && view !== 'overview' ? <View style={{ position: 'absolute', right: space.md, top: space.md }}><Button theme={theme} label={t("browserUi.orphanedBrowsers")} icon="MonitorOff" onPress={() => setOrphanOpen(true)} /></View> : null}
    {orphanOpen ? <StandaloneOrphans theme={theme} hostId={props.host.id} onClose={() => setOrphanOpen(false)} /> : null}
    {pickerPresent('picker') ? <WorkspacePickerSheet theme={theme} open={picking} onClose={() => setPicking(false)} workspaces={workspaces} running={started} selectedId={workspaceId} onSelect={select} /> : null}
  </View>;
}

function StandaloneOrphans({ theme, hostId, onClose }: { theme: Theme; hostId: string; onClose: () => void }) {
  const list = useRpc(orphanRpc), stop = useRpc(stopOrphanRpc), remove = useRpc(deleteOrphanRpc);
  const [stopping, setStopping] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const query = useQuery({ queryKey: ['live-browser', hostId, 'orphans', translator().language, translator().hash], queryFn: () => list({}), staleTime: 0, gcTime: 0, retry: false, refetchOnWindowFocus: false });
  return <OrphansSheet theme={theme} open onClose={onClose} items={query.data?.items ?? []} loading={query.isFetching} error={error || (query.error ? errorMessage(query.error) : null)} stopping={stopping} deleting={deleting} onRefresh={() => { setError(null); void query.refetch(); }}
    onStop={(id) => { setStopping(id); setError(null); void stop({ workspaceId: id }).then(() => { frameCache.delete(hostId, id); void query.refetch(); }).catch((failure) => setError(errorMessage(failure))).finally(() => setStopping(null)); }}
    onDelete={(id) => { setDeleting(id); setError(null); void remove({ workspaceId: id }).then(() => { frameCache.delete(hostId, id); void query.refetch(); }).catch((failure) => setError(errorMessage(failure))).finally(() => setDeleting(null)); }} />;
}

export function LiveBrowserSurface(props: PluginSurfaceProps & { params?: Record<string, string>; onOpenLanguage?: () => void; subscribeFrameStream?: FrameStreamSubscriber }) { return <BrowserShell key={JSON.stringify([props.host.id, props.params?.overview])} {...props} initialOverview={props.params?.overview} />; }
export function LiveBrowserWorkspacePanel(props: PluginWorkspacePanelProps & { onOpenOverview: () => void; onOpenLanguage?: () => void; subscribeFrameStream?: FrameStreamSubscriber }) { return <BrowserShell key={`${props.host.id}:${props.workspaceId}`} {...props} fixedWorkspaceId={props.workspaceId} />; }

function BrowserScreen({ theme, host, layout, navigation, workspaceId, workspaceTitle, workspace, overviewItem, overviewItems, onSelectWorkspace, onOpenOverview, onPickWorkspace, onOpenLanguage, subscribeFrameStream, profiles, compactChrome, singleWorkspace, visible }: ScreenProps) {
  const readState = useRpc(stateRpc);
  const start = useRpc(startRpc);
  const capture = useRpc(frameRpc);
  const sendFeedback = useRpc(frameFeedbackRpc);
  const act = useRpc(actionRpc);
  const connectAgent = useRpc(agentRpc);
  const diagnose = useRpc(diagnosticsRpc);
  const readPage = useRpc(readPageRpc);
  const listOrphans = useRpc(orphanRpc);
  const stopOrphan = useRpc(stopOrphanRpc);
  const deleteOrphan = useRpc(deleteOrphanRpc);
  const sendInput = useRpc(inputRpc);
  const listServices = useRpc(servicesRpc);
  const listPorts = useRpc(portsRpc);
  const manageBrowserProfile = useRpc(profileManageRpc);
  const [profileItems, setProfileItems] = useState<ProfileItemView[]>([]);
  const [profileEncrypted, setProfileEncrypted] = useState(true);
  const [profileBusy, setProfileBusy] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const toast = useToast();
  const [session, setSession] = useState<BrowserSession | null>(null);
  const [displayedId, setDisplayedId] = useState<string | null>(null);
  const [frame, setFrame] = useState<Frame | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [frameError, setFrameError] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [stageHidden, setStageHidden] = useState(false);
  const appActive = visible && !stageHidden;
  const [busy, setBusy] = useState<string | null>(null);
  const [busyKind, setBusyKind] = useState<'agent' | 'manual' | 'takeover' | 'reading' | 'diagnostics' | 'other' | null>(null);
  const [address, setAddress] = useState('');
  const [text, setText] = useState('');
  const [profileId, setProfileId] = useState('');
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [sheet, setSheet] = useState<SheetName | null>(null);
  const present = useSheetPresence(sheet);
  const [inputOpen, setInputOpen] = useState(false);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [quality, setQuality] = useState<StreamQuality>('auto');
  const pollQuality = quality === 'auto' ? 'sharp' : quality;
  const [autoFit, setAutoFit] = useState(!compactChrome);
  const [frameMetrics, setFrameMetrics] = useState<FrameMetrics | null>(null);
  const [pageChecks, setPageChecks] = useState<PageCheck[] | null>(null);
  const [readingMode, setReadingMode] = useState<'article' | 'visible'>('article');
  const [readingQuery, setReadingQuery] = useState('');
  const [reading, setReading] = useState<BrowserReading | null>(null);
  const [readingError, setReadingError] = useState<string | null>(null);
  const [openingAgent, setOpeningAgent] = useState(false);
  const [dialogBusy, setDialogBusy] = useState(false);
  const [stoppingOrphan, setStoppingOrphan] = useState<string | null>(null);
  const [deletingOrphan, setDeletingOrphan] = useState<string | null>(null);
  // An input method composing on the frame, and a short note when a click came before the new picture.
  const [composing, setComposing] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [takeover, setTakeover] = useState<{ then: TakeoverAction; target: BrowserTarget | null; editable: boolean } | null>(null);
  const orphans = useQuery({ queryKey: ['live-browser', host.id, 'orphans', translator().language, translator().hash], queryFn: () => listOrphans({}), enabled: sheet === 'orphans' && appActive, staleTime: 0, gcTime: 0, retry: false, refetchOnWindowFocus: false });
  const services = useQuery({ queryKey: ['live-browser', host.id, 'services', workspaceId, translator().language, translator().hash], queryFn: () => listServices({ workspaceId }), enabled: (sheet === 'services' || sheet === 'tabs') && appActive, staleTime: 5000, gcTime: 30_000, retry: false, refetchOnWindowFocus: false });
  // Ports Agents opened: polled only while a sheet that shows them is open and the app is in front; an unchanged list
  // costs a revision check. A host that cannot list ports (not Linux) is asked once per opening.
  const portsKey = useMemo(() => ['live-browser', host.id, 'ports', workspaceId], [host.id, workspaceId]);
  const ports = useQuery({ queryKey: portsKey, queryFn: async () => { const previous = queryClient.getQueryData<PortsData>(portsKey); return mergePorts(previous, await listPorts(portsRequest(workspaceId, previous))); },
    enabled: (sheet === 'services' || sheet === 'tabs') && appActive, refetchInterval: (query) => query.state.data?.supported === false ? false : PORTS_POLL_MS, refetchIntervalInBackground: false,
    staleTime: 2000, gcTime: 30_000, retry: false, refetchOnWindowFocus: false });
  const [frameNode, setFrameNode] = useState<unknown>(null);
  // The last picture whose image finished loading: stays under the next one until it loads, so typing never flashes blank.
  const [loadedFrame, setLoadedFrame] = useState<Frame | null>(null);
  const loadedFrameRef = useRef<Frame | null>(null);
  loadedFrameRef.current = loadedFrame;
  // The picture a page change took away: drawn under the stage, never clickable, until the next picture has loaded, so a
  // navigation, click or tab switch never blanks the stage while the new picture is on its way.
  const [staleFrame, setStaleFrame] = useState<Frame | null>(null);
  // The last frame this app saw of this browser: shown dimmed until the live frame arrives, so switching feels instant.
  const [placeholder, setPlaceholder] = useState(() => recallFrame(host.id, workspaceId));
  const alive = useRef(true);
  const sessionRef = useRef<BrowserSession | null>(null);
  const frameIdRef = useRef<string | null>(null);
  const displayedRef = useRef<BrowserTarget | null>(null);
  const frameRef = useRef<Frame | null>(null);
  const viewerId = useRef(`viewer-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
  const pressTarget = useRef<BrowserTarget | null>(null);
  const scrollTarget = useRef<BrowserTarget | null>(null);
  const actionBusyRef = useRef(false);
  const frameBusyRef = useRef(false);
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());
  const addressFocused = useRef(false);
  const addressDraft = useRef(emptyDraft());
  const inputDraft = useRef(emptyDraft());
  const panTarget = useRef<BrowserTarget | null>(null);
  const pressLocation = useRef<{ x: number; y: number } | null>(null);
  const qualityRef = useRef(pollQuality);
  qualityRef.current = pollQuality;
  const pacingRef = useRef<FramePacing>(initialPacing);
  // Revision of the session last delivered by a frame poll; any other session update clears it.
  const sessionRevisionRef = useRef<string | null>(null);
  // Unchanged sessions are no longer re-sent, so the uptime counter is extended locally from this moment.
  const sessionReceivedAtRef = useRef(0);
  const limitsRef = useRef(frameLimits(stageSize, PixelRatio.get()));
  limitsRef.current = frameLimits(stageSize, PixelRatio.get());
  const metricsVisibleRef = useRef(false);
  metricsVisibleRef.current = sheet === 'view';
  const suppressFrameClick = useRef(false);
  // Live input (keys, text, wheel, clicks): queued against the page context it was made on, one batch in flight at a time.
  const liveQueue = useRef<QueuedInput[]>([]);
  const liveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const liveInFlight = useRef(false);
  const liveSeq = useRef(0);
  const liveBusySince = useRef(0);
  const hintTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The batch on its way, and the page context an open input method composition was started on (it is sent only there).
  const liveInFlightTarget = useRef<BrowserTarget | null>(null);
  const compositionTarget = useRef<BrowserTarget | null>(null);
  const composingRef = useRef(false);
  const frameNodeRef = useRef<unknown>(null);
  frameNodeRef.current = frameNode;
  const controllerRef = useRef<{ canControl: boolean; canType: boolean; canAutoTakeover: boolean; scale: number }>({ canControl: false, canType: false, canAutoTakeover: false, scale: 1 });
  const streamActiveRef = useRef(false);
  const streamRevision = useRef(0);
  const monitor = useRef<ReturnType<typeof watchStream> | null>(null);
  const pendingScroll = useRef<{ documentScope: string; deltaX: number; deltaY: number } | null>(null);
  const autoWakeAttemptedRef = useRef(false);
  const manualStoppedRef = useRef(false);
  const appActiveRef = useRef(appActive);
  appActiveRef.current = appActive;
  const colors = theme.colors;

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; if (liveTimer.current) clearTimeout(liveTimer.current); if (hintTimer.current) clearTimeout(hintTimer.current); dropAll(liveQueue.current); };
  }, []);
  useEffect(() => {
    if (!profileId && profiles.length) setProfileId(profiles[0].id);
  }, [profileId, profiles]);
  useEffect(() => { if (frame) rememberFrame(host.id, workspaceId, frame); }, [frame, host.id, workspaceId]);

  const serialize = useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const promise = queueRef.current.catch(() => {}).then(() => {
      if (!alive.current) throw new Error(t("browserUi.theCurrentPageHasClosed"));
      return task();
    });
    queueRef.current = promise.catch(() => {});
    return promise;
  }, []);
  const clearFrame = useCallback(() => {
    setPlaceholder(undefined);
    const lastLoaded = loadedFrameRef.current;
    if (lastLoaded) setStaleFrame(lastLoaded);
    displayedRef.current = null; frameRef.current = null; frameIdRef.current = null;
    setDisplayedId(null); setFrame(null); setLoadedFrame(null);
  }, []);
  // Input that did not reach the page is always reported. Losses that come together (queued keys and an open composition
  // when the page changes) are shown together rather than one replacing the other.
  const lossRef = useRef<{ text: string; at: number } | null>(null);
  const reportLoss = useCallback((message: string) => {
    const previous = lossRef.current, now = Date.now();
    const text = previous && now - previous.at < 1500 && !previous.text.includes(message) ? `${previous.text}${message}` : message;
    lossRef.current = { text, at: now };
    setError(text);
  }, []);
  /** The page context an input method composition was started on has ended: drop it unsent and free the slot. */
  const dropComposition = useCallback(() => {
    compositionTarget.current = null; composingRef.current = false;
    cancelFrameComposition(frameNodeRef.current);
    setComposing(null);
    reportLoss(compositionDropped());
  }, [reportLoss]);
  const updateSession = useCallback((value: BrowserSession, revision: string | null = null) => {
    if (!alive.current) return;
    setPlaceholder(undefined);
    // An open composition stays with the context it started on and is never moved to another document or tab. A batch on
    // its way for that context settles it when its answer comes (it may carry the context on), so this waits for it.
    const riding = !!liveInFlightTarget.current && sameTarget(liveInFlightTarget.current, compositionTarget.current);
    if (composingRef.current && !riding && !contextHolds(compositionTarget.current, value)) dropComposition();
    sessionRevisionRef.current = revision;
    sessionReceivedAtRef.current = Date.now();
    const previousUrl = sessionRef.current?.url;
    // Own input only spends the picture for clicks; a different tab, document, viewport or controller clears it.
    if (!frameInScope(frameRef.current, value)) clearFrame();
    const previousTab = sessionRef.current?.tabs.find((tab) => tab.active)?.id;
    sessionRef.current = value;
    if (value.mode === 'agent') setInputOpen(false);
    setSession(value);
    if (value.url !== previousUrl || value.tabs.find((tab) => tab.active)?.id !== previousTab || value.status === 'recovering') {
      setReading(null);
      setPageChecks(null);
    }
    // An idle address bar always shows the page; an unsubmitted edit left behind on blur lasts until the page moves on.
    if (!addressFocused.current && (!addressDraft.current.dirty || value.url !== previousUrl)) { addressDraft.current = emptyDraft(); setAddress(value.url); }
    if (value.status !== 'running') { frameCache.delete(host.id, workspaceId); setStaleFrame(null); }
    if (value.error) {
      setFrameError(value.error);
      if (value.status === 'error') setError(value.error);
    }
  }, [clearFrame, dropComposition, host.id, workspaceId]);

  const stateMutation = useMutation({ gcTime: 0, mutationFn: () => readState({ workspaceId }) });
  // A live frame stream must not retain several minutes of JPEGs in the query cache.
  const captureMutation = useMutation({ gcTime: 0, mutationFn: () => serialize(() => capture({
    workspaceId, viewerId: viewerId.current, after: frameIdRef.current, quality: effectiveQuality(qualityRef.current, pacingRef.current), ...limitsRef.current,
    ...(sessionRevisionRef.current ? { sessionRevision: sessionRevisionRef.current } : {}),
  })) });
  const startMutation = useMutation({ gcTime: 0, mutationFn: () => serialize(() => start({ workspaceId })) });
  const actionMutation = useMutation({ gcTime: 0, mutationFn: (input: InputRequest) => serialize(() => act({ workspaceId, ...input })) });
  const agentMutation = useMutation({ gcTime: 0, mutationFn: (selectedProfile: string) => serialize(() => connectAgent({ workspaceId, ...(selectedProfile ? { profileId: selectedProfile } : {}) })) });
  const diagnosticsMutation = useMutation({ gcTime: 0, mutationFn: () => serialize(() => diagnose({ workspaceId })) });
  const readingMutation = useMutation({ gcTime: 0, mutationFn: (input: { mode: 'article' | 'visible'; query?: string }) => serialize(() => readPage({ workspaceId, ...input, maxChars: 16000 })) });

  const refreshFrame = useCallback(async (force = false) => {
    if (!alive.current || !appActiveRef.current || frameBusyRef.current || (!force && actionBusyRef.current)) return;
    frameBusyRef.current = true;
    const requestedAt = Date.now();
    // A late poll must not replace a newer stream frame, even while its bitmap is decoding.
    const revision = streamRevision.current;
    const stale = () => !alive.current || !appActiveRef.current || revision !== streamRevision.current;
    try {
      const result = await captureMutation.mutateAsync();
      if (stale()) return;
      // An omitted session is unchanged since the revision this viewer holds.
      if (result.session) updateSession(result.session, result.sessionRevision ?? null);
      const current = sessionRef.current;
      // The previous picture keeps keyboard input bound to this page until the new one has loaded.
      if (result.frame && frameInScope(result.frame, current)) { frameIdRef.current = result.frame.id; frameRef.current = result.frame; setFrame(result.frame); }
      const previous = pacingRef.current;
      const latency = Date.now() - requestedAt;
      pacingRef.current = recordFrame(previous, { requestedAt, latency, changed: !!result.frame });
      if (metricsVisibleRef.current) setFrameMetrics({ latency, interval: previous.previousRequestAt ? requestedAt - previous.previousRequestAt : null, kilobytes: result.frame ? Math.round(result.frame.dataUrl.length / 1024) : null, scale: result.frame?.scale ?? null, degraded: pacingRef.current.degrade > 0 });
      setFrameError(current?.error ?? null);
    } catch (failure) {
      if (stale()) return;
      setFrameError(errorMessage(failure));
      clearFrame();
      pacingRef.current = recordFrame(pacingRef.current, { requestedAt, latency: Date.now() - requestedAt, changed: false, failed: true });
    } finally { frameBusyRef.current = false; }
  }, [captureMutation.mutateAsync, updateSession, clearFrame]);
  const refreshRef = useRef(refreshFrame);
  refreshRef.current = refreshFrame;

  useEffect(() => {
    autoWakeAttemptedRef.current = false;
    manualStoppedRef.current = false;
  }, [workspaceId]);

  // Metadata polling also observes dialogs while a page action is waiting for a response.
  // Keep idle/starting/error views in sync with another device and refresh immediately on foreground return.
  useEffect(() => {
    if (!appActive) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const sync = async () => {
      try {
        const value = await stateMutation.mutateAsync();
        if (cancelled || !alive.current) return;
        updateSession(value);
        if (value.status === 'running') {
          autoWakeAttemptedRef.current = false;
          manualStoppedRef.current = false;
        } else if (value.status === 'idle' && value.hibernated && !manualStoppedRef.current && !autoWakeAttemptedRef.current && !actionBusyRef.current) {
          autoWakeAttemptedRef.current = true;
          void startBrowserRef.current();
        }
        // A matching live stream already supplied this picture. Still recover a missing frame after a control change.
        if (!paused && (value.status === 'running' || value.status === 'recovering') && (!streamActiveRef.current || !frameMatchesSession(frameRef.current, value))) void refreshRef.current();
      } catch (failure) { if (!cancelled && alive.current) { clearFrame(); frameCache.clearHost(host.id); setError(errorMessage(failure)); } }
      if (!cancelled) timer = setTimeout(sync, sessionRef.current?.status === 'starting' || sessionRef.current?.dialog ? 1000 : 3000);
    };
    void sync();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [workspaceId, appActive, paused, stateMutation.mutateAsync, updateSession, clearFrame, host.id]);

  const autoReturnAt = session?.mode === 'manual' && session.status === 'running' ? session.autoReturnAt : null;
  // An idle page may not push a new frame when its controller changes. Read back once without changing control locally.
  const confirmReturn = useCallback(() => { if (!paused) void refreshRef.current(true); }, [paused]);

  // Real-time CDP Page.startScreencast push stream; falls back automatically to polling when unavailable.
  const streamLimits = frameLimits(stageSize, PixelRatio.get());
  const streamMaxW = streamLimits?.maxWidth;
  const streamMaxH = streamLimits?.maxHeight;
  useEffect(() => {
    streamActiveRef.current = false;
    if (!subscribeFrameStream || paused || !appActive || session?.status !== 'running') return;
    const stream = watchStream(sample => sendFeedback({ workspaceId, viewerId: viewerId.current, ...sample }));
    monitor.current = stream;
    const stop = () => {
      stream.stop();
      monitor.current = null;
      streamActiveRef.current = false;
    };
    const unsubscribe = subscribeFrameStream(
      { workspaceId, quality, ...(streamMaxW ? { maxWidth: streamMaxW } : {}), ...(streamMaxH ? { maxHeight: streamMaxH } : {}), viewerId: viewerId.current },
      (event) => {
        if (monitor.current !== stream || !alive.current) return;
        streamActiveRef.current = true;
        const controlChanged = event.session && event.session.mode !== sessionRef.current?.mode;
        if (event.session) updateSession(event.session, event.sessionRevision ?? null);
        // A static page may not repaint after a handoff. Obtain a picture bound to the new controller.
        if (controlChanged && !event.frame && !frameRef.current) void refreshRef.current();
        const current = sessionRef.current;
        if (event.frame && frameInScope(event.frame, current)) {
          streamRevision.current++;
          frameIdRef.current = event.frame.id;
          frameRef.current = event.frame;
          setFrame(event.frame);
          stream.received(event.frame);
        }
        setFrameError(current?.error ?? null);
      },
      () => { if (monitor.current === stream) stop(); },
    );
    return () => { stop(); unsubscribe(); };
  }, [subscribeFrameStream, paused, appActive, session?.status, workspaceId, quality, streamMaxW, streamMaxH, updateSession, sendFeedback]);

  // A quiet stream should show zero throughput. Update only while its details are visible.
  useEffect(() => {
    if (sheet !== 'view' || paused || !appActive || !monitor.current) return;
    const measure = () => {
      const sample = monitor.current?.metrics();
      if (sample) setFrameMetrics(sample);
    };
    measure();
    const timer = setInterval(measure, 500);
    return () => clearInterval(timer);
  }, [appActive, sheet, paused, quality, session?.status]);

  useEffect(() => {
    if (paused || !appActive || (session?.status !== 'running' && session?.status !== 'recovering')) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const next = async () => {
      const cycleStarted = Date.now();
      if (!streamActiveRef.current) await refreshRef.current();
      const targetInterval = streamActiveRef.current ? 1000 : frameDelay(pacingRef.current, qualityRef.current, sessionRef.current?.status === 'recovering');
      if (!cancelled) timer = setTimeout(next, Math.max(60, targetInterval - (Date.now() - cycleStarted)));
    };
    timer = setTimeout(next, frameTargetMs[pollQuality]);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [paused, appActive, session?.status, pollQuality]);

  // Smart desktop auto-fit: fills wide panels 1:1; in narrow split panes (<960px), keeps a 960px minimum desktop width
  // with aspect-ratio-matched height so pages never collapse into cramped layouts and still fill the pane without gray bars.
  useEffect(() => {
    if (!autoFit || compactChrome || !appActive || session?.status !== 'running' || session.devicePreset !== 'custom') return;
    if (stageSize.width < 420 || stageSize.height < 320) return;
    const rawW = Math.floor(stageSize.width / 8) * 8;
    const targetW = Math.max(960, Math.min(2560, rawW));
    const proportionalH = stageSize.width < targetW ? (targetW * stageSize.height) / stageSize.width : stageSize.height;
    const targetH = Math.max(540, Math.min(1600, Math.floor(proportionalH / 8) * 8));
    if (Math.abs(targetW - session.width) < 16 && Math.abs(targetH - session.height) < 16) return;
    const timer = setTimeout(() => {
      const cur = sessionRef.current;
      if (!alive.current || !cur || cur.status !== 'running' || cur.devicePreset !== 'custom' || cur.agentBusy || actionBusyRef.current) return;
      if (Math.abs(targetW - cur.width) < 16 && Math.abs(targetH - cur.height) < 16) return;
      void serialize(() => act({ workspaceId, action: { kind: 'fitStage', width: targetW, height: targetH } })).then((next) => {
        if (alive.current) { updateSession(next); if (!streamActiveRef.current) void refreshRef.current(true); }
      }, () => {});
    }, 500);
    return () => clearTimeout(timer);
  }, [autoFit, compactChrome, appActive, session?.status, session?.devicePreset, session?.width, session?.height, stageSize.width, stageSize.height, serialize, act, workspaceId, updateSession]);

  async function perform(action: BrowserAction, label = t("browserUi.working"), capturedTarget?: BrowserTarget | null) {
    if (actionBusyRef.current || !alive.current) return false;
    if (action.kind === 'stop') manualStoppedRef.current = true;
    const request = bindInput(action, capturedTarget === undefined ? displayedRef.current : capturedTarget);
    if (!request) { setError(t("browserUi.theViewIsUpdatingTryAgainShortly")); void refreshFrame(true); return false; }
    // Typing that is still waiting goes first: it was made before this command.
    pumpRef.current();
    actionBusyRef.current = true;
    pacingRef.current = { ...pacingRef.current, unchanged: 0 };
    setBusy(label); setBusyKind(action.kind === 'takeover' ? 'takeover' : action.kind === 'mode' ? action.mode : 'other'); setError(null);
    const lightTakeover = action.kind === 'takeover' && (action.then.kind === 'click' || action.then.kind === 'scroll');
    const invalidates = !lightTakeover && ['navigate', 'back', 'forward', 'reload', 'home', 'stop', 'newTab', 'openPort', 'tab', 'closeTab', 'viewport', 'devicePreset', 'restart', 'fitWidth', 'takeover'].includes(action.kind);
    const addressed = action.kind === 'navigate' || (action.kind === 'takeover' && action.then.kind === 'navigate');
    if (invalidates) { clearFrame(); setReading(null); setPageChecks(null); }
    try {
      const value = await actionMutation.mutateAsync(request);
      if (!alive.current) return false;
      updateSession(value);
      if (addressed) { addressDraft.current = emptyDraft(); setAddress(value.url); }
      else if (invalidates && !addressDraft.current.dirty) setAddress(value.url);
      if (value.status === 'running' && !streamActiveRef.current) await refreshFrame(true);
      return true;
    } catch (failure) {
      if (alive.current) { clearFrame(); setError(errorMessage(failure)); await refreshFrame(true); }
      return false;
    } finally {
      actionBusyRef.current = false;
      if (alive.current) setBusy(null);
    }
  }

  async function startBrowser() {
    if (actionBusyRef.current) return;
    manualStoppedRef.current = false;
    actionBusyRef.current = true; setBusy(t("browserUi.startingTheBrowser")); setBusyKind('other'); setError(null); setFrameError(null);
    try {
      const value = await startMutation.mutateAsync();
      if (!alive.current) return;
      updateSession(value); setPaused(false); await refreshFrame(true);
    } catch (failure) { if (alive.current) setError(errorMessage(failure)); }
    finally { actionBusyRef.current = false; if (alive.current) setBusy(null); }
  }
  const startBrowserRef = useRef(startBrowser);
  startBrowserRef.current = startBrowser;

  async function openAgent() {
    if (actionBusyRef.current) return;
    actionBusyRef.current = true; setBusy(session?.agentId ? t("browserUi.connectingToTheAgent") : t("browserUi.preparingTheAgent")); setBusyKind('agent'); setError(null);
    try {
      const result = await agentMutation.mutateAsync(profileId);
      if (!alive.current) return;
      updateSession(result.session);
      setSheet(null);
      if (result.created) toast.show(t("browserUi.browserAgentConnected"), { variant: 'success' });
      navigation?.openAgent({ agentId: result.agentId, serverId: host.id });
    } catch (failure) { if (alive.current) setError(errorMessage(failure)); }
    finally { actionBusyRef.current = false; if (alive.current) setBusy(null); }
  }

  async function openConnectedAgent() {
    if (openingAgent) return;
    setOpeningAgent(true); setError(null);
    try {
      const current = await stateMutation.mutateAsync();
      if (!alive.current) return;
      updateSession(current);
      if (current.agentAvailability === 'unknown') { setError(t("browserUi.theAgentStatusIsUnavailableRefreshShortly")); return; }
      if (!current.agentId || current.agentAvailability === 'unavailable') { setSheet('agent'); return; }
      navigation?.openAgent({ agentId: current.agentId, serverId: host.id });
    } catch (failure) { if (alive.current) setError(errorMessage(failure)); }
    finally { if (alive.current) setOpeningAgent(false); }
  }

  const refreshProfiles = useCallback(async () => {
    setProfileError(null);
    try {
      const res = await manageBrowserProfile({ workspaceId, action: 'list' });
      if (!alive.current) return;
      setProfileItems(res.profiles ?? []);
      setProfileEncrypted(res.encrypted !== false);
    } catch (failure) { if (alive.current) setProfileError(errorMessage(failure)); }
  }, [manageBrowserProfile, workspaceId]);

  useEffect(() => {
    if (sheet === 'profile') void refreshProfiles();
  }, [sheet, refreshProfiles]);

  async function runProfileOp(input: { action: 'switch' | 'fork' | 'clear' | 'delete'; name?: string; reload?: boolean }) {
    setProfileBusy(true); setProfileError(null);
    try {
      await manageBrowserProfile({ workspaceId, ...input });
      const next = await readState({ workspaceId });
      if (!alive.current) return;
      updateSession(next);
      void refreshFrame(true);
      await refreshProfiles();
    } catch (failure) { if (alive.current) setProfileError(errorMessage(failure)); }
    finally { if (alive.current) setProfileBusy(false); }
  }

  async function inspectPage() {
    if (actionBusyRef.current) return;
    actionBusyRef.current = true; setBusy(t("browserUi.checkingTheCurrentPage")); setBusyKind('diagnostics'); setError(null);
    try {
      const result = await diagnosticsMutation.mutateAsync();
      if (!alive.current) return;
      updateSession({ ...result.session, health: result.health }); setPageChecks(result.checks);
    } catch (failure) { if (alive.current) setError(errorMessage(failure)); }
    finally { actionBusyRef.current = false; if (alive.current) setBusy(null); }
  }

  async function extractPage() {
    if (actionBusyRef.current) return;
    actionBusyRef.current = true; setBusy(t("browserUi.readingTheCurrentPage")); setBusyKind('reading'); setReadingError(null); setReading(null);
    try {
      const result = await readingMutation.mutateAsync({ mode: readingMode, ...(readingQuery.trim() ? { query: readingQuery.trim() } : {}) });
      if (alive.current) setReading(result);
    } catch (failure) { if (alive.current) setReadingError(errorMessage(failure)); }
    finally { actionBusyRef.current = false; if (alive.current) setBusy(null); }
  }

  function selectQuality(value: StreamQuality) {
    qualityRef.current = value === 'auto' ? 'sharp' : value;
    setQuality(value); setFrameMetrics(null);
    // An explicit choice is honoured again until the link proves slow.
    pacingRef.current = { ...pacingRef.current, unchanged: 0, degrade: 0, fast: 0 }; frameIdRef.current = null;
    if (!paused && appActive && !streamActiveRef.current) void refreshFrame();
  }
  const pageUrl = deviceOpenableUrl(session?.url);
  async function openOnDevice(url: string) {
    try { await openExternalUrl(url); } catch (failure) { if (alive.current) setError(errorMessage(failure)); }
  }

  const flashHint = useCallback((message: string) => {
    setHint(message);
    if (hintTimer.current) clearTimeout(hintTimer.current);
    hintTimer.current = setTimeout(() => { hintTimer.current = null; if (alive.current) setHint(null); }, 1800);
  }, []);
  /**
   * Send the next batch of live input. Keys and text keep going on the page context they were typed on without waiting
   * for a new picture; when that context ends (another tab or document, the Agent, a dialog, another device's input) the
   * rest is dropped and you are told, never replayed on the new page. An Agent read that is finishing only delays it.
   */
  const pumpInput = useCallback(() => {
    if (liveInFlight.current || !alive.current) return;
    if (liveTimer.current) { clearTimeout(liveTimer.current); liveTimer.current = null; }
    const batch = takeBatch(liveQueue.current);
    if (!batch.length) return;
    liveInFlight.current = true;
    pacingRef.current = { ...pacingRef.current, unchanged: 0 };
    const seq = nextInputSeq(liveSeq.current, sessionRef.current), sent = batch[0].target;
    liveSeq.current = seq;
    liveInFlightTarget.current = sent;
    void serialize(() => sendInput({ workspaceId, viewerId: viewerId.current, seq, target: sent, events: batch.map((entry) => entry.event) })).then((result) => {
      if (!alive.current) return;
      liveInFlightTarget.current = null;
      // A composition open on this context follows it on, or ends with it, before the new session is looked at.
      if (composingRef.current && compositionTarget.current) {
        const next = followBatch(compositionTarget.current, sent, result);
        if (next) compositionTarget.current = next; else dropComposition();
      }
      updateSession(result.session);
      const { retry, dropped } = settleBatch(liveQueue.current, batch, result);
      if (retry) {
        liveBusySince.current ||= Date.now();
        if (Date.now() - liveBusySince.current < 8000) { liveTimer.current = setTimeout(() => { liveTimer.current = null; pumpRef.current(); }, 200); return; }
        const lost = [...dropAll(liveQueue.current)];
        reportLoss(droppedMessage(lost) ?? t("browserUi.theAgentIsStillUsingTheBrowser"));
        return;
      }
      liveBusySince.current = 0;
      // Every key that did not reach the page is reported, a page dialog included; nothing is replayed later.
      const message = droppedMessage(dropped, result.status === 'blocked' ? 'dialog' : 'page');
      if (message) reportLoss(message);
      // Show what the input did, or the page it no longer fits (skip blocking screenshot when screencast is live).
      if (!streamActiveRef.current) void refreshRef.current(true);
    }).catch((failure) => {
      liveInFlightTarget.current = null;
      if (!alive.current) return;
      // The outcome is unknown: nothing that was waiting is sent on its own.
      for (const entry of batch) entry.done?.(false);
      dropAll(liveQueue.current);
      setError(errorMessage(failure));
      void refreshRef.current(true);
    }).finally(() => {
      liveInFlight.current = false;
      if (alive.current && liveQueue.current.length && !liveTimer.current) liveTimer.current = setTimeout(() => { liveTimer.current = null; pumpRef.current(); }, 0);
    });
  }, [serialize, sendInput, workspaceId, updateSession, dropComposition, reportLoss]);
  const pumpRef = useRef(pumpInput);
  pumpRef.current = pumpInput;
  /** Queue live input made on `target`. A short pause lets a burst of keys travel together; nothing waits while a batch is on its way. */
  const queueLive = useCallback((event: BrowserInputEvent, target: BrowserTarget, done?: (delivered: boolean) => void) => {
    enqueueInput(liveQueue.current, { event, target: { ...target }, done });
    if (!liveTimer.current && !liveInFlight.current) liveTimer.current = setTimeout(() => { liveTimer.current = null; pumpRef.current(); }, 30);
  }, []);
  /** Queue one piece of live input against the picture it was made on (`eventTarget`, or the one on screen now). */
  const enqueueLive = useCallback((event: BrowserInputEvent, done?: (delivered: boolean) => void, eventTarget?: BrowserTarget | null) => {
    const target = eventTarget === undefined ? displayedRef.current : eventTarget;
    if (!target || !controllerRef.current.canType) {
      if (event.kind !== 'scroll') reportLoss(t("browserUi.theViewIsUpdatingYourInputWas"));
      void refreshRef.current(true); done?.(false); return;
    }
    queueLive(event, target, done);
  }, [queueLive, reportLoss]);
  // A hold leaves the page and input scope intact. Do not run it through perform(), which blurs fields while busy.
  const holdManual = useCallback((deadline: number) => {
    void serialize(() => act({ workspaceId, action: { kind: 'hold', autoReturnAt: deadline } })).then(updateSession, (failure) => {
      if (alive.current) { setError(errorMessage(failure)); void refreshRef.current(true); }
    });
  }, [serialize, act, workspaceId, updateSession]);
  // These interactions can precede the first input batch by several seconds. Renew if a pending scroll changed the deadline.
  const editing = inputOpen || composing !== null;
  useEffect(() => {
    if (autoReturnAt && (editing || addressFocused.current)) holdManual(autoReturnAt);
  }, [autoReturnAt, editing, holdManual]);

  // A composition starts on the picture on screen and its text may only ever go to that page context.
  const onComposing = useCallback((value: string | null) => {
    if (value !== null && !composingRef.current) compositionTarget.current = displayedRef.current ? { ...displayedRef.current } : null;
    if (value === null) compositionTarget.current = null;
    composingRef.current = value !== null;
    setComposing(value);
  }, []);
  const onComposed = useCallback((value: string) => {
    const target = compositionTarget.current;
    compositionTarget.current = null;
    // Sent with the context it started on: the server refuses it if that has changed since; a batch on its way decides first.
    const riding = !!target && !!liveInFlightTarget.current && sameTarget(liveInFlightTarget.current, target);
    if (!target || (!riding && !contextHolds(target, sessionRef.current))) { reportLoss(compositionDropped()); return; }
    for (const part of splitText(value)) queueLive({ kind: 'text', text: part }, target);
  }, [queueLive, reportLoss]);
  const autoTakeoverRef = useRef<(then: AutoTakeoverAction, target: BrowserTarget | null) => void>(() => {});
  const queueScroll = useCallback((displayX: number, displayY: number, eventTarget?: BrowserTarget | null) => {
    const scale = controllerRef.current.scale, clamp = (value: number) => Math.round(Math.max(-3000, Math.min(3000, value * scale)));
    const deltaX = clamp(displayX), deltaY = clamp(displayY);
    if (Math.abs(deltaX) + Math.abs(deltaY) < 1) return;
    const pending = pendingScroll.current;
    if (pending && pending.documentScope === (eventTarget ?? displayedRef.current)?.documentScope) {
      pending.deltaX = Math.max(-3000, Math.min(3000, pending.deltaX + deltaX));
      pending.deltaY = Math.max(-3000, Math.min(3000, pending.deltaY + deltaY));
      return;
    }
    if (controllerRef.current.canControl) {
      enqueueLive({ kind: 'scroll', deltaX, deltaY }, undefined, eventTarget ?? displayedRef.current);
      return;
    }
    if (controllerRef.current.canAutoTakeover) {
      autoTakeoverRef.current({ kind: 'scroll', deltaX, deltaY }, eventTarget ?? displayedRef.current);
    }
  }, [enqueueLive]);
  // On Android the SwipeShield's scroll views own drags while you control the page, so the drawer cannot take them.
  const shieldRef = useRef(false);
  /** A finished drag (finger travel dx, dy) scrolls the page the touch started on, never the one on screen at release. */
  const finishDrag = useCallback((dx: number, dy: number) => {
    suppressFrameClick.current = true;
    const target = panTarget.current;
    panTarget.current = null;
    if (target) queueScroll(-dx, -dy, target);
  }, [queueScroll]);
  const panResponder = useMemo(() => PanResponder.create({
    // The capture runs for every touch on the stage, the SwipeShield's included, so both drag paths know where it started.
    onStartShouldSetPanResponderCapture: (_event, gesture) => {
      if (gesture.numberActiveTouches <= 1) panTarget.current = displayedRef.current ? { ...displayedRef.current } : null;
      return false;
    },
    onMoveShouldSetPanResponderCapture: (_event, gesture) => (controllerRef.current.canControl || controllerRef.current.canAutoTakeover) && !shieldRef.current && Math.abs(gesture.dx) + Math.abs(gesture.dy) > 10,
    onPanResponderGrant: () => { suppressFrameClick.current = true; pressLocation.current = null; },
    onPanResponderTerminationRequest: () => false,
    onPanResponderRelease: (_event, gesture) => finishDrag(gesture.dx, gesture.dy),
    onPanResponderTerminate: () => { suppressFrameClick.current = true; },
  }), [finishDrag]);

  const running = session?.status === 'running';
  const recovering = session?.status === 'recovering';
  const hasBrowser = !!session && (running || recovering);
  const manualMode = running && session.mode === 'manual';
  const manual = manualMode && !session.agentBusy && !busy;
  const agentControlled = running && session.mode === 'agent';
  // frameLive: a loaded picture of the current page context; typing, scrolling and page commands use it. frameReady: it is
  // also the latest picture (no input since), which a click needs.
  const frameLive = !!frame && !!displayedId && frameInScope(frame, session) && !frameError;
  const frameReady = frameLive && displayedId === frame?.id && frameMatchesSession(frame, session);
  const canType = !!manualMode && frameLive && !session?.dialog;
  const canControl = canType;
  const canClick = canType && frameReady;
  const canAutoTakeover = !!agentControlled && frameLive && !session?.dialog;
  const geometry = computeViewportLayout({ containerWidth: stageSize.width, containerHeight: stageSize.height, frameWidth: frame?.width || session?.width || 0, frameHeight: frame?.height || session?.height || 0 });
  const allowHover = useRef(false);
  allowHover.current = !paused && !sheet && manual && frameLive;
  const pointerGeometryRef = useRef({ geometry, width: frame?.width || session?.width || 0, height: frame?.height || session?.height || 0 });
  pointerGeometryRef.current = { geometry, width: frame?.width || session?.width || 0, height: frame?.height || session?.height || 0 };
  controllerRef.current = { canControl, canType, canAutoTakeover, scale: geometry.scale > 0 ? 1 / geometry.scale : 1 };
  // The keyboard stays bound while you control the page, through picture refreshes; keys typed between pictures still count.
  const keyboardOn = !!manualMode && !session?.dialog;
  const wheelOn = !!running && !session?.dialog;
  shieldRef.current = Platform.OS === 'android' && keyboardOn && stageSize.width > 0 && stageSize.height > 0;
  useEffect(() => {
    if (!wheelOn || !frameNode) return;
    return bindFrameWheel(frameNode, queueScroll);
  }, [wheelOn, frameNode, queueScroll]);
  useEffect(() => {
    if (!keyboardOn || !frameNode) return;
    return bindFrameKeyboard(frameNode, (action) => enqueueLive(action), { onComposing, onComposed, onCompositionDropped: () => { compositionTarget.current = null; composingRef.current = false; if (alive.current) reportLoss(compositionDropped()); } });
  }, [keyboardOn, frameNode, enqueueLive, onComposing, onComposed, reportLoss]);
  useEffect(() => {
    if (!keyboardOn || !frameNode) return;
    const toCss = (point: { x: number; y: number }) => {
      const { geometry: g, width, height } = pointerGeometryRef.current;
      return mapViewportPoint(point, g, { frameWidth: width, frameHeight: height });
    };
    return bindFramePointer(frameNode, {
      onMove(point) {
        if (!allowHover.current) return;
        const mapped = toCss(point);
        if (mapped) enqueueLive({ kind: 'move', x: mapped.x, y: mapped.y });
      },
      onDragStart(point) {
        if (!controllerRef.current.canControl) return;
        suppressFrameClick.current = true;
        const mapped = toCss(point);
        if (mapped) enqueueLive({ kind: 'down', x: mapped.x, y: mapped.y, button: 'left' });
      },
      onDragMove(point) {
        if (!controllerRef.current.canControl) return;
        const mapped = toCss(point);
        if (mapped) enqueueLive({ kind: 'move', x: mapped.x, y: mapped.y });
      },
      onDragEnd(point) {
        if (!controllerRef.current.canControl) return;
        suppressFrameClick.current = true;
        const mapped = toCss(point);
        if (mapped) enqueueLive({ kind: 'up', x: mapped.x, y: mapped.y, button: 'left' });
      },
    });
  }, [keyboardOn, frameNode, enqueueLive]);

  function autoTakeover(then: AutoTakeoverAction, target: BrowserTarget | null) {
    if (actionBusyRef.current || !alive.current) return;
    const effectiveTarget = target ?? displayedRef.current;
    if (!effectiveTarget) return;
    // Preserve the rest of a wheel gesture while its first event takes control, only on the same document.
    if (then.kind === 'scroll' && effectiveTarget.documentScope) {
      pendingScroll.current = { documentScope: effectiveTarget.documentScope, deltaX: 0, deltaY: 0 };
    }
    void perform({ kind: 'takeover', then }, t("browserUi.takingManualControl"), effectiveTarget).then((done) => {
      const pending = pendingScroll.current, current = sessionRef.current;
      pendingScroll.current = null;
      if (!done || !alive.current || current?.mode !== 'manual') return;
      if (!current.autoReturnAt) toast.show(t("browserUi.switchedToManual"));
      if (pending && (pending.deltaX || pending.deltaY) && pending.documentScope === current.documentScope &&
          current.activeTabId === effectiveTarget.tabId && current.inputScope && !current.dialog) {
        queueLive({ kind: 'scroll', deltaX: pending.deltaX, deltaY: pending.deltaY }, { ...effectiveTarget, inputScope: current.inputScope });
      }
    });
  }
  autoTakeoverRef.current = autoTakeover;

  function pressFrame(event: GestureResponderEvent) {
    if (suppressFrameClick.current) { suppressFrameClick.current = false; return; }
    if (!frame || geometry.scale <= 0 || !session || session.dialog) return;
    // Native onPress has local coordinates. React Native Web dispatches its final
    // click as a MouseEvent, so keep the normalized responder position from press-in.
    const position = Number.isFinite(event.nativeEvent.locationX) && Number.isFinite(event.nativeEvent.locationY)
      ? { x: event.nativeEvent.locationX, y: event.nativeEvent.locationY }
      : pressLocation.current;
    pressLocation.current = null;
    if (!position) return;
    focusFrame(frameNode, position);
    if (agentControlled) {
      const point = mapViewportPoint(position, geometry, { frameWidth: frame.width, frameHeight: frame.height });
      if (point) autoTakeover({ kind: 'click', x: point.x, y: point.y }, pressTarget.current);
      pressTarget.current = null;
      return;
    }
    if (!canControl) return;
    // The picture on screen predates your last input: the page may have changed under that spot, so this click waits for you.
    if (!canClick || !pressTarget.current || pressTarget.current.viewRevision !== frame.viewRevision) { pressTarget.current = null; flashHint(t("browserUi.theViewIsUpdatingClickAgainOn")); return; }
    const point = mapViewportPoint(position, geometry, { frameWidth: frame.width, frameHeight: frame.height });
    if (point) enqueueLive({ kind: 'click', x: point.x, y: point.y }, undefined, pressTarget.current);
    pressTarget.current = null;
  }
  /** Back, forward, reload or an address: right away under manual control; from Agent mode after the takeover sheet confirms it. */
  function navigateOrTakeOver(then: TakeoverAction, label: string, target?: BrowserTarget | null, editable = false) {
    if (session?.mode === 'manual') { void perform(then, label, target); return; }
    setTakeover({ then, target: target === undefined ? displayedRef.current : target, editable }); setSheet('takeover');
  }
  function navigate() {
    const url = address.trim();
    if (!url || url === 'about:blank' || !running || busy) return;
    addressFocused.current = false;
    navigateOrTakeOver({ kind: 'navigate', url }, t("browserUi.openingThePage"), addressDraft.current.dirty ? addressDraft.current.target : undefined);
  }
  // The confirmation is for the page shown when the sheet opened; another document or tab there voids it.
  const takeoverStale = !!takeover && (!takeover.target || !session || session.activeTabId !== takeover.target.tabId || (!!takeover.target.documentScope && !!session.documentScope && takeover.target.documentScope !== session.documentScope));
  function confirmTakeover(then: TakeoverAction) {
    const request = takeover;
    if (takeoverStale) return;
    setSheet(null);
    if (!request) return;
    void perform({ kind: 'takeover', then }, t("browserUi.takingManualControl"), request.target);
  }
  function openService(service: BrowserService) {
    if (!service.url) return;
    setSheet(null);
    void perform({ kind: 'newTab', url: service.url }, t("browserUi.opening", { value1: service.name })).then((done) => { if (done) toast.show(t("browserUi.openedInANewTab", { value1: service.name }), { variant: 'success' }); });
  }
  /** Only the port goes to the server, which opens the address it found for it (and nothing that is not in its list). */
  function openPort(port: BrowserAgentPort) {
    if (!port.openable) return;
    setSheet(null);
    void perform({ kind: 'openPort', port: port.port }, t('agentPorts.opening', { port: port.port })).then((done) => { if (done) toast.show(t('agentPorts.opened', { port: port.port }), { variant: 'success' }); });
  }
  const portsView = (disabled: boolean): AgentPortsView => ({ data: ports.data, error: ports.error ? errorMessage(ports.error) : null, disabled, onOpen: openPort });
  async function sendText() {
    const value = text;
    if (!value || !canType) return;
    // Long text goes in whole-character pieces; what did not reach the page stays in the tray.
    const parts = splitText(value), target = inputDraft.current.target;
    const delivered = await Promise.all(parts.map((part) => new Promise<boolean>((resolve) => enqueueLive({ kind: 'text', text: part }, resolve, target))));
    const rest = parts.filter((_part, index) => !delivered[index]).join('');
    if (rest === value) return;
    setText((current) => current === value ? rest : current);
    if (!rest) inputDraft.current = emptyDraft();
  }

  const linked = linkedAgent(overviewItem, session);
  const tabGroups = useMemo(() => {
    const items = session ? overviewItems.map((item) => item.workspace.id === workspaceId ? { ...item, session } : item) : overviewItems;
    return buildAgentTabGroups(items, workspace);
  }, [overviewItems, session, workspaceId, workspace]);
  const projectIdentity = projectColorIdentity(workspace);
  const selectedAgentTab = tabGroups.flatMap((group) => group.tabs).find((tab) => tab.workspaceId === workspaceId);
  const matchWindow = async () => {
    if (!manual || stageSize.width <= 0 || stageSize.height <= 0) return;
    setSheet(null);
    const matched = await perform({ kind: 'viewport', width: Math.max(320, Math.min(2560, Math.floor(stageSize.width))), height: Math.max(320, Math.min(1600, Math.floor(stageSize.height))) }, t("browserUi.matchingTheWindow"));

  };
  const setMode = (mode: 'agent' | 'manual') => {
    if (mode === 'manual' && autoReturnAt) { holdManual(autoReturnAt); return; }
    if (mode === 'agent') setInputOpen(false);
    void perform({ kind: 'mode', mode }, mode === 'manual' ? t("browserUi.switchingToManualControl") : t("browserUi.handingOverToTheAgent"));
  };
  const activeTab = session?.tabs.find((tab) => tab.active);
  const agentTabId = currentAgentActivity(session)?.tabId;
  const glyph = selectedAgentTab ? tabGlyph(selectedAgentTab.state, selectedAgentTab.mode) : null;
  const viewHint = [qualityLabel(quality), paused ? t("browserUi.paused") : null, session && hasBrowser ? t("browserUi.formatted", { value1: session.width, value2: session.height }) : null, geometry.scale > 0 ? t("browserUi.display", { value1: Math.round(geometry.scale * 100) }) : null].filter(Boolean).join(t("browserUi.detailSeparator"));
  const uptimeSeconds = (session?.runtime?.uptimeSeconds || 0) + (session?.status === 'running' ? Math.max(0, (Date.now() - sessionReceivedAtRef.current) / 1000) : 0);

  // Manual-only actions appear once the viewer has taken over; while the Agent is in control they would all be disabled.
  const takenOver = hasBrowser && session.mode === 'manual';
  const menu: MenuAction[] = [];
  if (session?.dialog) menu.push({ key: 'dialog', label: t("browserUi.pageDialog"), icon: 'MessageSquareWarning', tone: 'warning', onPress: () => setSheet('dialog') });
  if (compactChrome && takenOver) menu.push({ key: 'forward', label: t("browserUi.forward"), icon: 'ArrowRight', disabled: !manual, onPress: () => { void perform({ kind: 'forward' }, t("browserUi.goingForward")); } });
  if (compactChrome && hasBrowser && !takenOver) menu.push({ key: 'tabs', label: t("browserUi.tabs", { value1: session.tabs.length }), icon: 'Layers', onPress: () => setSheet('tabs') });
  // Phones show no navigation bar while the Agent drives; these ask to take over first.
  if (compactChrome && running && agentControlled) {
    menu.push({ key: 'takeover-back', label: t("browserUi.takeManualControlAndGoBack"), icon: 'ArrowLeft', tone: controlLooks.manual.hue, disabled: !!busy, onPress: () => navigateOrTakeOver({ kind: 'back' }, t("browserUi.goingBack")) });
    menu.push({ key: 'takeover-reload', label: t("browserUi.takeManualControlAndReload"), icon: 'RotateCw', tone: controlLooks.manual.hue, disabled: !!busy, onPress: () => navigateOrTakeOver({ kind: 'reload' }, t("browserUi.reloading")) });
    menu.push({ key: 'takeover-open', label: t("browserUi.takeManualControlAndOpenAUrl"), icon: 'Globe', tone: controlLooks.manual.hue, disabled: !!busy, onPress: () => navigateOrTakeOver({ kind: 'navigate', url: '' }, t("browserUi.openingThePage"), undefined, true) });
  }
  if (hasBrowser) menu.push({ key: 'services', label: t('agentPorts.menuLabel'), icon: 'Server', tone: 'green', hint: t('agentPorts.menuHint'), onPress: () => setSheet('services') });
  if (takenOver) {
    menu.push({ key: 'match', label: t("browserUi.matchWindow"), icon: 'Scan', tone: 'teal', disabled: !manual, onPress: () => { void matchWindow(); } });
    menu.push({ key: 'fit', label: t("browserUi.fullWidth"), icon: 'Columns2', tone: 'teal', disabled: !manual, onPress: () => { void perform({ kind: 'fitWidth' }, t("browserUi.fittingThePageWidth")); } });
  }
  if (hasBrowser) menu.push({ key: 'view', label: t("browserUi.view"), icon: 'SlidersHorizontal', tone: 'cyan', hint: viewHint, onPress: () => setSheet('view') });
  if (pageUrl) {
    menu.push({ key: 'device', label: t("browserUi.openInThisDeviceSBrowser"), icon: 'ArrowUpRight', tone: 'blue', hint: t("browserUi.theSameUrlWithoutTheLiveBrowser"), onPress: () => { void openOnDevice(pageUrl); } });
    if (navigation?.openBrowser) menu.push({ key: 'paseo', label: t("browserUi.openInPaseoSLocalBrowser"), icon: 'AppWindow', tone: 'blue', onPress: () => { try { navigation.openBrowser!({ url: pageUrl, workspaceId, serverId: host.id }); } catch (failure) { setError(errorMessage(failure)); } } });
  }
  if (session?.agentId && session.agentAvailability !== 'unavailable') { if (compactChrome && navigation) menu.push({ key: 'agent', label: t("browserUi.openLinkedAgent"), icon: 'Bot', tone: controlLooks.agent.hue, hint: t("browserUi.formatted2", { value1: linked?.title || t("browserUi.linkedAgent"), value2: agentStatus(linked) }), disabled: openingAgent, onPress: () => { void openConnectedAgent(); } }); }
  else if (hasBrowser) menu.push({ key: 'agent', label: session?.agentId && session.agentAvailability === 'unavailable' ? t("browserUi.reconnectBrowserAgent") : t("browserUi.connectBrowserAgent"), icon: 'BotMessageSquare', tone: controlLooks.agent.hue, disabled: !running, onPress: () => setSheet('agent') });
  if (hasBrowser) {
    menu.push({ key: 'reading', label: t("browserUi.readPage"), icon: 'BookOpenText', tone: 'indigo', disabled: !running, onPress: () => setSheet('reading') });
    menu.push({ key: 'diagnostics', label: t("browserUi.pageDiagnostics"), icon: 'Stethoscope', tone: 'green', onPress: () => setSheet('diagnostics') });
  }
  const activeProfileLabel = session?.forkedFrom ? `${session.forkedFrom}*` : (session?.profileName || 'default');
  menu.push({ key: 'profile', label: t("browserUi.browserProfile"), icon: 'User', tone: 'blue', hint: activeProfileLabel, onPress: () => setSheet('profile') });
  menu.push({ key: 'activity', label: t("browserUi.activity"), icon: 'History', tone: 'pink', onPress: () => setSheet('activity') });
  menu.push({ key: 'orphans', label: t("browserUi.orphanedBrowsers"), icon: 'MonitorOff', tone: 'amber', onPress: () => setSheet('orphans') });
  menu.push({ key: 'resources', label: t("browserUi.resourcesAndRecovery"), icon: 'HardDrive', tone: 'gray', onPress: () => setSheet('resources') });
  if (onOpenLanguage) menu.push({ key: 'language', label: t("browserUi.language"), icon: 'Languages', onPress: () => { setSheet(null); onOpenLanguage(); } });
  if (takenOver) {
    menu.push({ key: 'home', label: t("browserUi.openHomePage"), icon: 'House', disabled: !manual, onPress: () => { void perform({ kind: 'home' }, t("browserUi.openingTheHomePage")); } });
    if (activeTab) menu.push({ key: 'close-tab', label: t("browserUi.closeCurrentTab"), icon: 'X', disabled: !manual || activeTab.pinned, hint: activeTab.pinned ? t("browserUi.pinnedUnpinItInTabsFirst") : undefined, onPress: () => { void perform({ kind: 'closeTab', tabId: activeTab.id }, t("browserUi.closingTheTab")); } });
    menu.push({ key: 'stop', label: t("browserUi.closeBrowser"), icon: 'Power', tone: 'danger', disabled: !manual, onPress: () => setSheet('stop') });
  }

  const modeSwitch = hasBrowser ? <ModeSwitch theme={theme} compact={compactChrome} mode={session.mode} autoReturnAt={autoReturnAt} onExpire={confirmReturn} disabled={!running || !!busy} onChange={setMode} /> : null;
  const size = compactChrome ? 'md' : 'sm';
  // From Agent mode these stay usable: they open the takeover sheet first.
  // Navigation needs the displayed page as its target, including after a preceding navigation finishes.
  const navigable = !!running && frameLive && !busy && (session?.mode === 'agent' || !session?.agentBusy);
  const back = <IconButton theme={theme} icon="ArrowLeft" label={t("browserUi.back")} size={size} disabled={!navigable} testID="live-browser-back" onPress={() => navigateOrTakeOver({ kind: 'back' }, t("browserUi.goingBack"))} />;
  const reload = <IconButton theme={theme} icon="RotateCw" label={t("browserUi.reloadPage")} size={size} disabled={!navigable} testID="live-browser-reload" onPress={() => navigateOrTakeOver({ kind: 'reload' }, t("browserUi.reloading"))} />;
  const addressField = <AddressField theme={theme} value={address} onChangeText={(value) => { addressDraft.current = editDraft(addressDraft.current, value, displayedRef.current); setAddress(value); }} onSubmit={navigate} editable={navigable} busy={!!busy} compact={compactChrome} onFocusChange={(focused) => { addressFocused.current = focused; if (focused && autoReturnAt) holdManual(autoReturnAt); if (!focused && !addressDraft.current.dirty && sessionRef.current) setAddress(sessionRef.current.url); }} />;
  const tabsButton = hasBrowser ? <TabCountButton theme={theme} size={size} count={session.tabs.length} onPress={() => setSheet('tabs')} /> : null;
  const keyboardButton = hasBrowser && session.mode === 'manual' ? <IconButton theme={theme} icon="Keyboard" label={t("browserUi.pageKeyboardInput")} size={size} active={inputOpen} disabled={!canControl} testID="live-browser-keyboard" onPress={() => setInputOpen((open) => !open)} /> : null;
  const moreButton = <IconButton theme={theme} icon="Ellipsis" label={t("browserUi.moreActions")} size={size} testID="live-browser-menu" onPress={() => setSheet('menu')} />;

  const permission = linked?.needsPermission ? `permission:${linked.id}` : null;
  const login = session?.health?.state === 'login_required' && agentControlled ? `login:${session.url}` : null;
  const banner = error ? <Banner theme={theme} tone="danger" message={error} {...(session?.dialog ? { action: { label: t("browserUi.viewDialog"), onPress: () => setSheet('dialog') } } : {})} onDismiss={() => { lossRef.current = null; setError(null); }} />
    : session?.dialog ? <Banner theme={theme} tone="warning" icon="MessageSquareWarning" message={t("browserUi.thePageIsWaitingForAResponse")} action={{ label: t("browserUi.viewDialog"), onPress: () => setSheet('dialog') }} />
    : permission && dismissed !== permission ? <Banner theme={theme} tone="warning" icon="Hand" message={t("browserUi.isWaitingForApproval", { value1: linked?.title || t("browserUi.agent") })} action={navigation ? { label: t("browserUi.openAgent"), onPress: () => { void openConnectedAgent(); } } : undefined} onDismiss={() => setDismissed(permission)} />
    : login && dismissed !== login ? <Banner theme={theme} tone="orange" icon="LogIn" message={t("browserUi.thePageMayRequireLogin")} action={{ label: t("browserUi.takeManualControl"), onPress: () => setMode('manual') }} onDismiss={() => setDismissed(login)} />
    : null;

  const shown = frame && !recovering && !frameError ? frame : null;
  const ghost = !shown && placeholder && !recovering && !frameError && !session ? placeholder : null;
  const stale = staleFrame && running && !recovering && !frameError ? staleFrame : null;
  const staleGeometry = stale ? computeViewportLayout({ containerWidth: stageSize.width, containerHeight: stageSize.height, frameWidth: stale.width, frameHeight: stale.height }) : null;
  const ghostGeometry = ghost ? computeViewportLayout({ containerWidth: stageSize.width, containerHeight: stageSize.height, frameWidth: ghost.width, frameHeight: ghost.height }) : null;
  let stageState: ReactNode = null;
  if (!shown && !ghost) {
    if (recovering) stageState = <StageMessage theme={theme} busy tone="warning" icon="RefreshCw" title={t("browserUi.recoveringTheBrowser")} />;
    else if (frameError && running) stageState = <StageMessage theme={theme} tone="danger" icon="WifiOff" title={t("browserUi.viewDisconnected")} message={frameError} action={{ label: t("browserUi.reconnect"), icon: 'RefreshCw', tone: 'info', testID: 'live-browser-frame-retry', onPress: () => { void refreshFrame(); } }} />;
    else if (!session) stageState = <StageMessage theme={theme} busy tone="info" icon="Globe" title={t("browserUi.connectingToTheBrowser")} />;
    // A running browser either keeps its last picture on the stage (the pill below tells what happens next) or says it is
    // fetching one. The message below is only for a browser that is not running.
    else if (running) stageState = stale ? null : <StageMessage theme={theme} busy tone="info" icon="Globe" title={t("browserUi.fetchingTheView")} />;
    else stageState = <StageMessage theme={theme} tone={session.status === 'starting' ? 'info' : 'gray'} icon="Globe" title={session.status === 'starting' ? t("browserUi.browserIsStarting") : t("browserUi.browserHasNotStarted")} message={workspace.projectTitle ? t("browserUi.workspaceIdentity", { project: workspace.projectTitle, workspace: workspaceTitle }) : workspaceTitle}
      action={{ label: busy || t("browserUi.startBrowser"), icon: busy ? undefined : 'Play', primary: true, busy: !!busy, disabled: !!busy || stateMutation.isPending, testID: 'live-browser-start', onPress: () => { void startBrowser(); } }} />;
  }

  const markOnly = !!autoReturnAt && stageSize.width < 370;
  const identity = <Pressable testID="live-browser-workspace-picker" accessibilityRole="button" accessibilityLabel={t("browserUi.allBrowsersCurrently", { value1: selectedAgentTab?.accessibilityLabel || workspaceTitle })} onPress={onOpenOverview} hitSlop={{ top: 4, bottom: 4 }}
    style={(state) => ({ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 40, paddingRight: space.xs, borderRadius: radius.md, opacity: state.pressed ? 0.7 : 1 })}>
    <Icon name="ChevronLeft" size={18} color={colors.foregroundMuted} />
    <ProjectMark theme={theme} name={projectIdentity} size={22} />
    {!markOnly ? <View style={{ flex: 1, minWidth: 0 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.xs + 2 }}>
        <Text testID="live-browser-identity-workspace" numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: fontSize.body, fontWeight: '500' }}>{selectedAgentTab?.title || t("browserUi.manualBrowsing")}</Text>
        {glyph ? <StateGlyph theme={theme} look={glyph} size={14} /> : null}
      </View>
      <MetaLine theme={theme} parts={[workspace.projectTitle || workspaceTitle, session && hasBrowser ? pageHost(session.url) : workspaceTitle]} />
    </View> : null}
  </Pressable>;

  return <KeyboardAvoidingView testID="live-browser-screen" behavior={layout.platform === 'ios' ? 'padding' : undefined} style={{ flex: 1, minHeight: 0, overflow: 'hidden', backgroundColor: colors.surface0 }}>
    <View testID="live-browser-toolbar" style={{ backgroundColor: colors.surface0, borderBottomWidth: hairline, borderBottomColor: colors.border }}>
      {compactChrome ? <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 48, paddingLeft: space.xs + 2, paddingRight: space.sm }}>
        {identity}
        {modeSwitch}
        {moreButton}
      </View> : <>
        {!singleWorkspace ? <View testID="live-browser-agent-toolbar" style={{ flexDirection: 'row', alignItems: 'center', gap: space.xs, height: 40, paddingHorizontal: space.sm }}>
          <IconButton theme={theme} icon="LayoutGrid" label={t("browserUi.allBrowsers")} size="sm" testID="live-browser-workspace-picker" onPress={onOpenOverview} />
          <BrowserAgentTabs theme={theme} groups={tabGroups} selectedWorkspaceId={workspaceId} onSelect={onSelectWorkspace} />
          <IconButton theme={theme} icon="Plus" label={t("browserUi.openAnotherWorkspaceSBrowser")} size="sm" testID="live-browser-workspace-add" onPress={onPickWorkspace} />
          {!!session?.agentId && !!navigation && <Button theme={theme} label={session.agentAvailability === 'unavailable' ? t("browserUi.reconnectAgent") : t("browserUi.openAgent")} icon="Bot" size="sm" variant="ghost" tone={controlLooks.agent.hue} busy={openingAgent} accessibilityLabel={t("browserUi.openLinkedAgent2", { value1: linked?.title || t("browserUi.linkedAgent"), value2: agentStatus(linked) })} testID="live-browser-identity-open-agent" onPress={() => { void openConnectedAgent(); }} />}
        </View> : null}
        {running && session.tabs.length > 1 ? <View testID="live-browser-web-tabs" style={{ flexDirection: 'row', alignItems: 'center', height: 34, paddingHorizontal: space.sm, gap: space.xs, backgroundColor: colors.surface1, ...(singleWorkspace ? null : { borderTopWidth: hairline, borderTopColor: colors.border }) }}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flex: 1, minWidth: 0 }} contentContainerStyle={{ alignItems: 'center', gap: space.xs }}>
            {session.tabs.map((tab) => {
              const canClose = !tab.pinned && session.tabs.length > 1;
              const tabLabel = tab.title || pageHost(tab.url);
              return <View key={tab.id} style={{ flexDirection: 'row', alignItems: 'center', height: 26, maxWidth: 200, minWidth: 72, borderRadius: radius.sm, backgroundColor: tab.active ? colors.surface0 : 'transparent', borderWidth: tab.active ? hairline : 0, borderColor: colors.border, paddingLeft: space.sm, paddingRight: canClose ? space.xs : space.sm, gap: space.xs }}>
                <Pressable accessibilityRole="tab" accessibilityState={{ selected: tab.active }} disabled={!!busy} onPress={() => {
                  if (tab.active) return;
                  if (session.mode === 'manual') void perform({ kind: 'tab', tabId: tab.id }, t("browserUi.switchingTabs"));
                  else autoTakeover({ kind: 'tab', tabId: tab.id }, displayedRef.current);
                }} style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: space.xs }}>
                  {tab.pinned ? <Icon name="Pin" size={11} color={colors.foregroundMuted} /> : null}
                  <Text numberOfLines={1} style={{ fontSize: fontSize.meta, color: tab.active ? colors.foreground : colors.foregroundMuted, fontWeight: tab.active ? '500' : '400' }}>{tabLabel}</Text>
                </Pressable>
                {canClose ? <Pressable accessibilityRole="button" accessibilityLabel={t("browserUi.closeWebTab")} disabled={!!busy} hitSlop={4} onPress={() => {
                  if (session.mode === 'manual') void perform({ kind: 'closeTab', tabId: tab.id }, t("browserUi.closingTheTab"));
                  else autoTakeover({ kind: 'closeTab', tabId: tab.id }, displayedRef.current);
                }} style={{ width: 16, height: 16, alignItems: 'center', justifyContent: 'center', borderRadius: radius.sm }}>
                  <Icon name="X" size={11} color={colors.foregroundMuted} />
                </Pressable> : null}
              </View>;
            })}
            {session.tabs.length < (session.settings?.maxTabs || 20) ? <IconButton theme={theme} icon="Plus" label={t("browserUi.newWebTab")} size="sm" disabled={!!busy} testID="live-browser-web-tab-new" onPress={() => {
              if (session.mode === 'manual') void perform({ kind: 'newTab' }, t("browserUi.creatingATab"));
              else autoTakeover({ kind: 'newTab' }, displayedRef.current);
            }} /> : null}
          </ScrollView>
        </View> : null}
        <View testID="live-browser-nav" style={{ flexDirection: 'row', alignItems: 'center', gap: space.xs, height: 40, paddingHorizontal: space.sm, borderTopWidth: hairline, borderTopColor: colors.border }}>
          {singleWorkspace ? <IconButton theme={theme} icon="LayoutGrid" label={t("browserUi.allBrowsers")} size="sm" testID="live-browser-workspace-picker" onPress={onOpenOverview} /> : null}
          {back}
          <IconButton theme={theme} icon="ArrowRight" label={t("browserUi.forward")} size="sm" disabled={!navigable} testID="live-browser-forward" onPress={() => navigateOrTakeOver({ kind: 'forward' }, t("browserUi.goingForward"))} />
          {reload}
          <View style={{ width: space.xs }} />
          {addressField}
          <Button theme={theme} label={activeProfileLabel} icon={session?.forkedFrom ? 'GitFork' : 'User'} size="sm" variant="ghost" testID="live-browser-profile-button" onPress={() => setSheet('profile')} />
          {tabsButton}
          {keyboardButton}
          {modeSwitch}
          {moreButton}
        </View>
      </>}
    </View>

    <View testID="live-browser-stage" onLayout={(event) => { const { width, height } = event.nativeEvent.layout; setStageHidden(width <= 0 || height <= 0); setStageSize((current) => current.width === width && current.height === height ? current : { width, height }); }}
      {...panResponder.panHandlers} style={{ flex: 1, minHeight: 0, overflow: 'hidden', position: 'relative', backgroundColor: colors.surface1 }}>
      <SwipeShield enabled={keyboardOn} width={stageSize.width} height={stageSize.height} onSwipe={finishDrag}>
      {/* The page edge shows who drives it: violet while the Agent is in control, amber while you are. */}
      {shown ? <View pointerEvents="none" style={{ position: 'absolute', left: geometry.offsetX - 2, top: geometry.offsetY - 2, width: geometry.imageWidth + 4, height: geometry.imageHeight + 4, borderWidth: 2, borderColor: withAlpha(hue(theme, controlLooks[session?.mode === 'manual' ? 'manual' : 'agent'].hue), 0.6) }} /> : null}
      {stale && staleGeometry ? <View pointerEvents="none" style={{ position: 'absolute', left: staleGeometry.offsetX, top: staleGeometry.offsetY, width: staleGeometry.imageWidth, height: staleGeometry.imageHeight }}>
        <Image fadeDuration={0} testID="live-browser-stale-image" accessibilityLabel={t("browserUi.lastPageView")} source={{ uri: stale.dataUrl }} resizeMode="contain" style={{ width: '100%', height: '100%' }} />
      </View> : null}
      {/* Every picture is a new Image; fadeDuration 0 stops Android fading each one in from the stage background. */}
      {/* The frame node stays mounted while the browser runs, so keyboard focus survives every picture change; without a picture it shrinks to 1 px. */}
      {hasBrowser ? <Pressable ref={setFrameNode} testID="live-browser-frame" aria-busy={!frameLive} accessibilityRole="imagebutton" accessibilityLabel={agentControlled ? t("browserUi.pageViewControlledByTheAgent") : t("browserUi.pageViewClickToTypeOrSwipe")} disabled={!shown}
        onPressIn={(event) => { suppressFrameClick.current = false; pressTarget.current = displayedRef.current ? { ...displayedRef.current } : null; const { locationX, locationY } = event.nativeEvent; pressLocation.current = Number.isFinite(locationX) && Number.isFinite(locationY) ? { x: locationX, y: locationY } : null; }} onPress={pressFrame}
        style={shown ? { position: 'absolute', inset: 0, ...(agentControlled ? { cursor: 'auto' } : manualMode && !canClick ? webCursor('progress') : null) } : { position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0 }}>
        {shown ? <View pointerEvents="none" style={{ position: 'absolute', left: geometry.offsetX, top: geometry.offsetY, width: geometry.imageWidth, height: geometry.imageHeight }}>
          {Platform.OS !== 'web' && loadedFrame && loadedFrame.id !== shown.id ? <Image key={loadedFrame.id} fadeDuration={0} accessibilityLabel={t("browserUi.previousPageView")} source={{ uri: loadedFrame.dataUrl }} resizeMode="contain" style={{ position: 'absolute', left: 0, top: 0, width: '100%', height: '100%' }} /> : null}
          <FrameCanvas frameId={shown.id} dataUrl={shown.dataUrl} testID="live-browser-image" accessibilityLabel={t("browserUi.serverPage")}
            onLoad={() => { if (frameRef.current?.id === shown.id && frameInScope(shown, sessionRef.current)) { monitor.current?.loaded(shown); displayedRef.current = { tabId: shown.tabId, viewRevision: shown.viewRevision, ...(shown.inputScope ? { inputScope: shown.inputScope } : {}), ...(shown.documentScope ? { documentScope: shown.documentScope } : {}) }; setDisplayedId(shown.id); setLoadedFrame(shown); setStaleFrame(null); } }}
            onError={() => { setFrameError(t("browserUi.viewFailedToLoad")); clearFrame(); }} />
        </View> : null}
      </Pressable> : null}
      </SwipeShield>
      {/* The slot that composes is invisible, so what the input method holds is shown here until it is committed. */}
      {composing !== null && shown ? <View pointerEvents="none" testID="live-browser-composing" style={{ position: 'absolute', top: space.sm, right: space.sm, zIndex: 6, maxWidth: '70%', flexDirection: 'row', alignItems: 'center', gap: space.xs, padding: 3, paddingLeft: space.sm, borderRadius: radius.md, backgroundColor: colors.surface0, borderWidth: hairline, borderColor: withAlpha(toneColor(theme, 'warning', 'mark'), 0.5) }}>
        <View style={{ width: 10, height: 10, alignItems: 'center', justifyContent: 'center' }}><Ping size={8} color={toneColor(theme, 'warning', 'mark')} /><StatusDot theme={theme} tone="warning" size={8} /></View>
        <Badge theme={theme} solid tone="warning" icon="Languages" label={composing ? t("browserUi.composingInput", { value1: lastChars(composing, 16) }) : t("browserUi.composingInput2")} />
      </View> : null}
      {ghost && ghostGeometry ? <View pointerEvents="none" style={{ position: 'absolute', left: ghostGeometry.offsetX, top: ghostGeometry.offsetY, width: ghostGeometry.imageWidth, height: ghostGeometry.imageHeight, opacity: 0.45 }}>
        <Image fadeDuration={0} accessibilityLabel={t("browserUi.lastPageView")} source={{ uri: ghost.dataUrl }} resizeMode="contain" style={{ width: '100%', height: '100%' }} />
      </View> : null}
      {stageState}
      {running && !session.dialog ? <View pointerEvents="none" style={{ position: 'absolute', bottom: space.sm, right: space.sm, paddingHorizontal: space.sm, paddingVertical: space.xs, borderRadius: radius.md, backgroundColor: colors.surface0 }}><MetaLine theme={theme} parts={[t("browserUi.viewers", { count: session.viewerCount ?? 0 })]} /></View> : null}
      {banner ? <View style={{ position: 'absolute', top: space.sm, left: space.sm, right: space.sm, zIndex: 10, borderRadius: radius.md, backgroundColor: colors.surface0 }}>{banner}</View> : null}
      {/* Paused, nothing is fetched: the last picture stays and the paused pill, the only resume control on the stage, shows. */}
      {busy && hasBrowser ? <BusyPill theme={theme} label={busy} tone={busyTone(busyKind)} /> : hint && hasBrowser ? <BusyPill theme={theme} icon="MousePointerClick" label={hint} tone="info" /> : ghost || (stale && !loadedFrame && !paused) ? <BusyPill theme={theme} label={t("browserUi.fetchingTheView")} tone="info" /> : running && session.mode === 'manual' && session.agentBusy ? <BusyPill theme={theme} label={t("browserUi.waitingForTheAgentToFinishThe")} tone="info" />
        : paused && running ? <BusyPill theme={theme} icon="Pause" label={t("browserUi.viewPausedTapToResume")} tone="warning" onPress={() => { setPaused(false); void refreshFrame(); }} /> : null}
    </View>

    {inputOpen && hasBrowser && session.mode === 'manual' ? <InputDock theme={theme} text={text} onChangeText={(value) => { inputDraft.current = editDraft(inputDraft.current, value, displayedRef.current); setText(value); }} enabled={canType} onSend={() => { void sendText(); }} onClose={() => setInputOpen(false)}
      onKey={(key) => enqueueLive({ kind: 'key', key })} onScroll={(direction) => enqueueLive({ kind: 'scroll', deltaX: 0, deltaY: direction * 520 })} /> : null}
    {compactChrome && hasBrowser && session.mode === 'manual' ? <BottomBar theme={theme}>{back}{reload}{addressField}{tabsButton}{keyboardButton}</BottomBar> : null}

    {present('menu') ? <ActionMenu theme={theme} title={t("browserUi.moreActions")} open={sheet === 'menu'} onClose={() => setSheet((current) => current === 'menu' ? null : current)} actions={menu} /> : null}
    {session && present('tabs') ? <PageTabsSheet theme={theme} open={sheet === 'tabs'} onClose={() => setSheet((current) => current === 'tabs' ? null : current)} tabs={session.tabs} manual={!!manual && frameLive} agentMode={session.mode !== 'manual'} maxTabs={session.settings?.maxTabs || 20} agentTabId={agentTabId}
      onSelect={(tabId) => { setSheet(null); if (!session.tabs.find((tab) => tab.id === tabId)?.active) void perform({ kind: 'tab', tabId }, t("browserUi.switchingTabs")); }}
      onCloseTab={(tabId) => { void perform({ kind: 'closeTab', tabId }, t("browserUi.closingTheTab")); }} onPin={(tabId, pinned) => { void perform({ kind: 'pin', tabId, pinned }); }}
      onNewTab={() => { setSheet(null); void perform({ kind: 'newTab' }, t("browserUi.creatingATab")); }}
      services={{ items: services.data?.items ?? [], loading: services.isFetching, error: services.error ? errorMessage(services.error) : null, onOpen: openService }}
      ports={portsView(!manual || !frameLive || session.tabs.length >= (session.settings?.maxTabs || 20))} /> : null}
    {present('services') ? <ServicesSheet theme={theme} open={sheet === 'services'} onClose={() => setSheet((current) => current === 'services' ? null : current)} items={services.data?.items ?? []} loading={services.isFetching} error={services.error ? errorMessage(services.error) : null}
      manual={!!manual && frameLive && (session?.tabs.length ?? 0) < (session?.settings?.maxTabs || 20)} agentMode={session?.mode !== 'manual'} onOpen={openService} onRefresh={() => { void services.refetch(); void ports.refetch(); }}
      ports={portsView(!(manual && frameLive && (session?.tabs.length ?? 0) < (session?.settings?.maxTabs || 20)))} /> : null}
    {takeover && present('takeover') ? <TakeoverSheet theme={theme} open={sheet === 'takeover'} onClose={() => setSheet((current) => current === 'takeover' ? null : current)} request={takeover.then} editable={takeover.editable} stale={takeoverStale} busy={!!busy && busyKind === 'takeover'} onConfirm={confirmTakeover} /> : null}
    {present('view') ? <ViewSheet theme={theme} open={sheet === 'view'} onClose={() => setSheet((current) => current === 'view' ? null : current)} quality={quality} onQuality={selectQuality} manual={!!manual && frameLive} agentMode={session?.mode !== 'manual'}
      onMatch={() => { void matchWindow(); }} onFitWidth={() => { setSheet(null); void perform({ kind: 'fitWidth' }, t("browserUi.fittingThePageWidth")); }}
      autoFit={autoFit} onToggleAutoFit={!compactChrome ? () => { setAutoFit((value) => !value); } : undefined}
      onPreset={(preset) => { setAutoFit(false); setSheet(null); void perform({ kind: 'devicePreset', preset }, t("browserUi.switchingDeviceEmulation")); }}
      paused={paused} onTogglePause={() => { setPaused((value) => !value); if (paused) void refreshFrame(); }} onRefresh={() => { void refreshFrame(); }}
      devicePreset={session?.devicePreset} viewerCount={session?.viewerCount} metrics={frameMetrics} viewport={session && hasBrowser ? { width: session.width, height: session.height } : null} scale={geometry.scale} /> : null}
    {present('reading') ? <ReadingSheet theme={theme} open={sheet === 'reading'} onClose={() => setSheet((current) => current === 'reading' ? null : current)} mode={readingMode} onMode={(mode) => { setReadingMode(mode); setReading(null); }} query={readingQuery} onQuery={setReadingQuery}
      onRun={() => { void extractPage(); }} canRun={running && !busy} busy={!!busy && busyKind === 'reading'} reading={reading} error={readingError} /> : null}
    {present('diagnostics') ? <DiagnosticsSheet theme={theme} open={sheet === 'diagnostics'} onClose={() => setSheet((current) => current === 'diagnostics' ? null : current)} health={session?.health ?? null} checks={pageChecks} onRun={() => { void inspectPage(); }} canRun={running && !busy}
      busy={!!busy && busyKind === 'diagnostics'} manual={session?.mode === 'manual'} onTakeOver={() => { setSheet(null); setMode('manual'); }} /> : null}
    {present('profile') ? <ProfileSheet theme={theme} open={sheet === 'profile'} onClose={() => setSheet((current) => current === 'profile' ? null : current)}
      activeProfile={session?.profileName || 'default'} forkedFrom={session?.forkedFrom ?? null} encrypted={profileEncrypted} items={profileItems} busy={profileBusy} error={profileError}
      onSwitch={(name) => { void runProfileOp({ action: 'switch', name, reload: true }); }}
      onFork={(sourceName) => { void runProfileOp({ action: 'fork', name: sourceName, reload: true }); }}
      onClear={() => { void runProfileOp({ action: 'clear', reload: true }); }}
      onDelete={(name) => { void runProfileOp({ action: 'delete', name }); }} /> : null}
    {present('activity') ? <ActivitySheet theme={theme} open={sheet === 'activity'} onClose={() => setSheet((current) => current === 'activity' ? null : current)} session={session} /> : null}
    {present('resources') ? <ResourcesSheet theme={theme} open={sheet === 'resources'} onClose={() => setSheet((current) => current === 'resources' ? null : current)} session={session} uptimeSeconds={uptimeSeconds} manual={!!manual && frameLive} agentMode={session?.mode !== 'manual'} failure={session?.runtime?.lastFailure ? errorMessage(session.runtime.lastFailure) : null}
      onAutoRecover={(value) => { void perform({ kind: 'settings', settings: { autoRecover: value } }).then((done) => { if (done) toast.show(value ? t("browserUi.automaticRecoveryEnabled") : t("browserUi.automaticRecoveryDisabled")); }); }}
      onCleanup={() => { void perform({ kind: 'cleanup' }, t("browserUi.cleaningUpExpiredFiles")).then((done) => { if (done) toast.show(t("browserUi.expiredFilesCleanedUp"), { variant: 'success' }); }); }} /> : null}
    {present('agent') ? <AgentSheet theme={theme} open={sheet === 'agent'} onClose={() => setSheet((current) => current === 'agent' ? null : current)} profiles={profiles} profileId={profileId} onProfile={setProfileId} onConnect={() => { void openAgent(); }} canConnect={running && !busy && session?.agentAvailability !== 'unknown'} busy={!!busy && busyKind === 'agent'} /> : null}
    {session?.dialog && present('dialog') ? <DialogSheet key={session.dialog.id} theme={theme} open={sheet === 'dialog'} onClose={() => setSheet((current) => current === 'dialog' ? null : current)} dialog={session.dialog} manual={session.mode === 'manual'} busy={dialogBusy} onTakeOver={() => setMode('manual')}
      onRespond={(accept, promptText) => { const dialogId = session.dialog!.id; setDialogBusy(true); void act({ workspaceId, action: { kind: 'handleDialog', dialogId, accept, ...(promptText !== undefined ? { promptText } : {}) } }).then((value) => { if (alive.current) { updateSession(value); setSheet(null); void refreshFrame(true); } }).catch((failure) => { if (alive.current) { setError(errorMessage(failure)); setSheet(null); } }).finally(() => { if (alive.current) setDialogBusy(false); }); }} /> : null}
    {present('orphans') ? <OrphansSheet theme={theme} open={sheet === 'orphans'} onClose={() => setSheet((current) => current === 'orphans' ? null : current)} items={orphans.data?.items ?? []} loading={orphans.isFetching} error={orphans.error ? errorMessage(orphans.error) : null} stopping={stoppingOrphan} deleting={deletingOrphan} onRefresh={() => { void orphans.refetch(); }}
      onStop={(id) => { setStoppingOrphan(id); void stopOrphan({ workspaceId: id }).then(() => { frameCache.delete(host.id, id); void orphans.refetch(); }).catch((failure) => { if (alive.current) setError(errorMessage(failure)); }).finally(() => { if (alive.current) setStoppingOrphan(null); }); }}
      onDelete={(id) => { setDeletingOrphan(id); void deleteOrphan({ workspaceId: id }).then(() => { frameCache.delete(host.id, id); toast.show(t("browserUi.browserDataDeleted"), { variant: 'success' }); void orphans.refetch(); }).catch((failure) => { if (alive.current) setError(errorMessage(failure)); }).finally(() => { if (alive.current) setDeletingOrphan(null); }); }} /> : null}
    {present('stop') ? <StopSheet theme={theme} open={sheet === 'stop'} onClose={() => setSheet((current) => current === 'stop' ? null : current)} onConfirm={() => { setSheet(null); void perform({ kind: 'stop' }, t("browserUi.closingTheBrowser")).then((done) => { if (done) toast.show(t("browserUi.browserClosed")); }); }} /> : null}
  </KeyboardAvoidingView>;
}
