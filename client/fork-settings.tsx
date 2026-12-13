import { useEffect, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { useRpc, useSettings, type PluginSurfaceProps } from '@getpaseo/plugin/client';
import { SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch } from '@getpaseo/plugin/client/ui';
import { applySharedStateRpc, DEFAULT_RUNTIME_SETTINGS, runtimeSettings, saveSharedStateRpc, storageStateStatusRpc, type AutoOpenTabMode, type BrowserEngine, type ProfileMode, type RuntimeSettingsValues } from '../shared/fork-settings';
import { t } from '../shared/text';
import { useI18n, type ClientI18n } from './i18n-client';

type StatusData = {
  exists: boolean;
  path: string;
  updatedAt: number | null;
  cookieCount: number;
  originCount: number;
  engine: BrowserEngine;
  profileMode: ProfileMode;
  systemChromePath: string | null;
  fontsConfPath: string;
  hasFontsConf: boolean;
  runningWorkspaces: Array<{ id: string; label: string }>;
};

export function RuntimeSettingsScreen({ theme, layout, i18n }: PluginSurfaceProps & { i18n: ClientI18n }) {
  useI18n();
  const settings = useSettings(runtimeSettings);
  const fetchStatus = useRpc(storageStateStatusRpc);
  const saveState = useRpc(saveSharedStateRpc);
  const applyState = useRpc(applySharedStateRpc);
  const [status, setStatus] = useState<StatusData | null>(null);
  const [selectedWorkspace, setSelectedWorkspace] = useState<string>('');
  const [homeUrlDraft, setHomeUrlDraft] = useState<string>(DEFAULT_RUNTIME_SETTINGS.homeUrl);
  const [homeFeedback, setHomeFeedback] = useState<string | null>(null);
  const [importPath, setImportPath] = useState<string>('');
  const [feedback, setFeedback] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reloadStatus = () => {
    void fetchStatus({}).then((data) => {
      setStatus(data);
      if (!selectedWorkspace && data.runningWorkspaces.length > 0) setSelectedWorkspace(data.runningWorkspaces[0].id);
    }, () => {});
  };

  useEffect(() => {
    void i18n.ready();
    reloadStatus();
  }, [i18n]);

  const values: RuntimeSettingsValues = settings.status === 'ready' ? { ...DEFAULT_RUNTIME_SETTINGS, ...settings.values } : DEFAULT_RUNTIME_SETTINGS;

  useEffect(() => {
    if (settings.status === 'ready') setHomeUrlDraft(values.homeUrl);
  }, [settings.status, values.homeUrl]);

  const update = async (patch: Partial<RuntimeSettingsValues>) => {
    if (settings.status !== 'ready') return false;
    setFeedback(null);
    const ok = await settings.save({ ...values, ...patch }, settings.revision);
    if (!ok) setFeedback(settings.saveError ?? t('runtimeSettings.saveFailed'));
    else reloadStatus();
    return ok;
  };

  const handleSaveHomeUrl = async () => {
    setHomeFeedback(null);
    const next = homeUrlDraft.trim();
    const ok = await update({ homeUrl: next });
    if (ok) setHomeFeedback(next ? t('runtimeSettings.homeUrlSaved', { url: next }) : t('runtimeSettings.homeUrlDemoSaved'));
  };

  const handleSave = async () => {
    if (!selectedWorkspace) return;
    setBusy(true);
    setFeedback(null);
    try {
      const result = await saveState({ workspaceId: selectedWorkspace });
      setFeedback(t('runtimeSettings.savedSummary', { cookies: result.cookieCount, origins: result.originCount }));
      reloadStatus();
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const handleApply = async () => {
    if (!selectedWorkspace) return;
    setBusy(true);
    setFeedback(null);
    try {
      const result = await applyState({ workspaceId: selectedWorkspace, ...(importPath.trim() ? { sourcePath: importPath.trim() } : {}) });
      setFeedback(t('runtimeSettings.appliedSummary', { cookies: result.importedCookies }));
      reloadStatus();
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const autoOpenOptions: Array<{ value: AutoOpenTabMode; label: string }> = [
    { value: 'background', label: t('runtimeSettings.autoOpenBackground') },
    { value: 'explorer', label: t('runtimeSettings.autoOpenExplorer') },
    { value: 'off', label: t('runtimeSettings.autoOpenOff') },
  ];
  const engineOptions: Array<{ value: BrowserEngine; label: string }> = [
    { value: 'system-chrome', label: t('runtimeSettings.engineSystemChrome') },
    { value: 'full-chromium', label: t('runtimeSettings.engineFullChromium') },
    { value: 'headless-shell', label: t('runtimeSettings.engineHeadlessShell') },
  ];
  const profileOptions: Array<{ value: ProfileMode; label: string }> = [
    { value: 'isolated', label: t('runtimeSettings.profileIsolated') },
    { value: 'shared', label: t('runtimeSettings.profileShared') },
  ];
  const idleTimeoutOptions: Array<{ value: string; label: string }> = [
    { value: '0', label: t('runtimeSettings.idleTimeoutOff') },
    { value: '10', label: t('runtimeSettings.idleTimeoutMinutes', { minutes: 10 }) },
    { value: '25', label: t('runtimeSettings.idleTimeoutMinutes', { minutes: 25 }) },
    { value: '60', label: t('runtimeSettings.idleTimeoutMinutes', { minutes: 60 }) },
    { value: '120', label: t('runtimeSettings.idleTimeoutMinutes', { minutes: 120 }) },
  ];
  const maxConcurrentOptions: Array<{ value: string; label: string }> = [
    { value: '0', label: t('runtimeSettings.maxConcurrentUnlimited') },
    { value: '2', label: t('runtimeSettings.maxConcurrentCount', { count: 2 }) },
    { value: '3', label: t('runtimeSettings.maxConcurrentCount', { count: 3 }) },
    { value: '5', label: t('runtimeSettings.maxConcurrentCount', { count: 5 }) },
    { value: '8', label: t('runtimeSettings.maxConcurrentCount', { count: 8 }) },
  ];
  const workspaceOptions = (status?.runningWorkspaces ?? []).map((ws) => ({ value: ws.id, label: ws.label }));

  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={{ padding: layout.compact ? 16 : 24 }}>
      <View style={{ gap: 16, maxWidth: 760, width: '100%', alignSelf: 'center' }}>
        <View style={{ gap: 4 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 24, fontWeight: '600' }}>{t('boot.runtimeSettingsTitle')}</Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>{t('runtimeSettings.description')}</Text>
        </View>

        <SettingsSection title={t('runtimeSettings.agentSection')}>
          <SettingsCard>
            <SettingsSwitch
              label={t('runtimeSettings.attachMainAgent')}
              hint={t('runtimeSettings.attachMainAgentHint')}
              value={values.attachToWorkspaceAgents}
              disabled={settings.status !== 'ready'}
              onValueChange={(attachToWorkspaceAgents) => { void update({ attachToWorkspaceAgents }); }}
            />
            <SettingsSwitch
              label={t('runtimeSettings.attachSubagents')}
              hint={t('runtimeSettings.attachSubagentsHint')}
              value={values.attachSubagents}
              disabled={settings.status !== 'ready' || !values.attachToWorkspaceAgents}
              onValueChange={(attachSubagents) => { void update({ attachSubagents }); }}
            />
            <SettingsSelect
              label={t('runtimeSettings.autoOpenTab')}
              hint={t('runtimeSettings.autoOpenTabHint')}
              value={values.autoOpenTab}
              options={autoOpenOptions}
              disabled={settings.status !== 'ready'}
              onValueChange={(autoOpenTab) => { void update({ autoOpenTab }); }}
            />
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title={t('runtimeSettings.engineSection')}>
          <SettingsCard>
            <SettingsSelect
              label={t('runtimeSettings.browserEngine')}
              hint={status?.systemChromePath ? t('runtimeSettings.systemChromeFound', { path: status.systemChromePath }) : t('runtimeSettings.browserEngineHint')}
              value={values.browserEngine}
              options={engineOptions}
              disabled={settings.status !== 'ready'}
              onValueChange={(browserEngine) => { void update({ browserEngine }); }}
            />
            <SettingsInput
              key={values.homeUrl}
              label={t('runtimeSettings.homeUrl')}
              hint={t('runtimeSettings.homeUrlHint')}
              placeholder="https://www.google.com"
              initialValue={values.homeUrl}
              onChangeText={setHomeUrlDraft}
            />
            <SettingsAction
              label={t('runtimeSettings.saveHomeUrl')}
              hint={homeFeedback ?? t('runtimeSettings.saveHomeUrlHint')}
              actionLabel={t('runtimeSettings.saveAction')}
              disabled={settings.status !== 'ready'}
              onPress={() => { void handleSaveHomeUrl(); }}
            />
            <SettingsRow
              label={t('runtimeSettings.fontsStatus')}
              hint={status?.hasFontsConf ? t('runtimeSettings.fontsConfActive', { path: status.fontsConfPath }) : t('runtimeSettings.fontsConfMissing')}
            />
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title={t('runtimeSettings.lifecycleSection')}>
          <SettingsCard>
            <SettingsSelect
              label={t('runtimeSettings.idleTimeout')}
              hint={t('runtimeSettings.idleTimeoutHint')}
              value={String(values.idleTimeoutMinutes)}
              options={idleTimeoutOptions}
              disabled={settings.status !== 'ready'}
              onValueChange={(raw) => {
                const parsed = Number.parseInt(raw, 10);
                if (Number.isInteger(parsed) && parsed >= 0) void update({ idleTimeoutMinutes: parsed });
              }}
            />
            <SettingsSelect
              label={t('runtimeSettings.maxConcurrent')}
              hint={t('runtimeSettings.maxConcurrentHint')}
              value={String(values.maxConcurrentBrowsers)}
              options={maxConcurrentOptions}
              disabled={settings.status !== 'ready'}
              onValueChange={(raw) => {
                const parsed = Number.parseInt(raw, 10);
                if (Number.isInteger(parsed) && parsed >= 0) void update({ maxConcurrentBrowsers: parsed });
              }}
            />
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title={t('runtimeSettings.profileSection')}>
          <SettingsCard>
            <SettingsSelect
              label={t('runtimeSettings.profileMode')}
              hint={t('runtimeSettings.profileModeHint')}
              value={values.profileMode}
              options={profileOptions}
              disabled={settings.status !== 'ready'}
              onValueChange={(profileMode) => { void update({ profileMode }); }}
            />
            <SettingsRow
              label={t('runtimeSettings.sharedStateFile')}
              hint={status?.exists ? t('runtimeSettings.sharedStateInfo', { cookies: status.cookieCount, origins: status.originCount, path: status.path }) : t('runtimeSettings.sharedStateEmpty')}
            />
            {workspaceOptions.length > 0 ? (
              <SettingsSelect
                label={t('runtimeSettings.targetWorkspace')}
                hint={t('runtimeSettings.targetWorkspaceHint')}
                value={selectedWorkspace || workspaceOptions[0].value}
                options={workspaceOptions}
                onValueChange={setSelectedWorkspace}
              />
            ) : (
              <SettingsRow label={t('runtimeSettings.targetWorkspace')} hint={t('runtimeSettings.noRunningWorkspace')} />
            )}
            <SettingsInput
              label={t('runtimeSettings.importFilePath')}
              hint={t('runtimeSettings.importFilePathHint')}
              placeholder="/path/to/storageState.json"
              initialValue={importPath}
              onChangeText={setImportPath}
            />
            <SettingsAction
              label={t('runtimeSettings.saveSharedState')}
              hint={t('runtimeSettings.saveSharedStateHint')}
              actionLabel={t('runtimeSettings.saveAction')}
              disabled={busy || !selectedWorkspace}
              onPress={() => { void handleSave(); }}
            />
            <SettingsAction
              label={t('runtimeSettings.applySharedState')}
              hint={t('runtimeSettings.applySharedStateHint')}
              actionLabel={t('runtimeSettings.applyAction')}
              disabled={busy || !selectedWorkspace}
              onPress={() => { void handleApply(); }}
            />
            {feedback ? <SettingsRow label={t('runtimeSettings.result')} hint={feedback} /> : null}
          </SettingsCard>
        </SettingsSection>
      </View>
    </ScrollView>
  );
}
