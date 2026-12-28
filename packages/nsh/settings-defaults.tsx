import { platform, Text, View, type ViewRef } from 'nsh';
import { parseModelIdentifier } from '../ui/src/lib/modelIdentifier';
import { t } from './i18n';
import { record, text, type Row } from './model';
import type { SettingsRoute } from './settings';
import { type ModelRef, type PickerModel } from './chat-models-helpers';
import { ModelPicker } from './model-picker';
import { rankSettingsAgentSelectItems, settingsCatalogModels, settingsDefaultModelPatch, settingsSummaryDefaults, settingsSummaryPrompts, settingsVisibleAgents } from './settings-defaults-core';
import { createStore, SettingsActionButton, SettingsCodeEditor, SettingsConfirmButton, SettingsFeedback, SettingsGroup, SettingsRow, SettingsSelect, settingsPageLifetime, settingsPalette, settingsType, settingsWideSurface, type SettingsOperation } from './settings-controls';
import { readSettingsCollection, settingsObject } from './settings-protocol';
import { SettingsTarget } from './settings-target';

const isDesktop = () => platform?.desktop === true;

const PROMPT_FIELDS = [
  { key: 'summaryCommitPrompt', id: 'summary-ai.commit-prompt', label: 'settings.yuri.defaults.summary.commitPrompt' },
  { key: 'summarySessionTitlePrompt', id: 'summary-ai.title-prompt', label: 'settings.yuri.defaults.summary.sessionTitlePrompt' },
] as const;

/** Defaults are Host-wide; summary-ai now surfaces both global defaults and summary AI in one place. */
export function SettingsDefaults(props: SettingsRoute & { directory?: string; onReveal?: (node: ViewRef) => void }) {
  const showSummary = props.page === 'summary-ai';
  const showGlobalDefaults = props.page === 'summary-ai' || props.page === 'sessions';
  const state = settingsPageLifetime(), directory = props.directory;
  const [s, setS] = createStore({ settings: {} as Row, providers: [] as Row[], models: [] as PickerModel[], agents: [] as Row[], catalogBusy: false, catalogReady: false, agentsReady: false, prompts: { ...settingsSummaryDefaults }, savedPrompts: { ...settingsSummaryDefaults } });
  const defaultModelValue = () => text(s.settings().defaultModel);
  const summaryModelRef = (): ModelRef => ({ providerID: text(s.settings().summaryProviderID), modelID: text(s.settings().summaryModelID) });
  const tabBackend = () => text(s.settings().tabCompletionBackend) || 'auto';
  const showTabModel = () => ['auto', 'codex', 'standard'].includes(tabBackend());
  const tabModelRef = (): ModelRef => ({ providerID: text(s.settings().tabCompletionProviderID), modelID: text(s.settings().tabCompletionModelID) });
  const defaultModelRef = (): ModelRef => {
    const parsed = parseModelIdentifier(defaultModelValue());
    const variant = text(s.settings().defaultVariant) || parsed?.variant || '';
    return { providerID: parsed?.providerId || '', modelID: parsed?.modelId || '', ...(variant ? { variant } : {}) };
  };
  const promptsDirty = () => Object.keys(settingsSummaryDefaults).some(k => s.prompts()[k as keyof typeof settingsSummaryDefaults] !== s.savedPrompts()[k as keyof typeof settingsSummaryDefaults]);

  async function loadCatalog(op: SettingsOperation | null = state.operation()) {
    if (!op?.current() || s.catalogBusy()) return;
    setS('catalogBusy', true);
    const [mRes, aRes] = await Promise.allSettled([
      Promise.all([
        op.request('/api/config/settings').then(settingsObject),
        readSettingsCollection(op.request, 'providers', directory),
      ]).then(([prefs, providers]) => ({ providers, models: settingsCatalogModels(providers, prefs) })),
      showGlobalDefaults ? op.request(`/api/agent${directory ? `?location%5Bdirectory%5D=${encodeURIComponent(directory)}` : ''}`).then(settingsVisibleAgents) : Promise.resolve([]),
    ]);
    if (!op.current()) return;
    // A failed catalog keeps its picker disabled; the page does not print a bare "unavailable" line.
    setS({ ...(mRes.status === 'fulfilled' ? { providers: mRes.value.providers, models: mRes.value.models, catalogReady: true } : {}), ...(aRes.status === 'fulfilled' ? { agents: aRes.value, agentsReady: true } : {}), catalogBusy: false });
  }
  async function load(op: SettingsOperation | null = state.operation()) {
    if (!op?.current()) return;
    await state.perform(async lane => {
      const value = settingsObject(await lane.request('/api/config/settings'));
      if (!lane.current()) return;
      const initial = promptsDirty() ? null : settingsSummaryPrompts(value);
      setS({ settings: value, ...(initial ? { prompts: initial, savedPrompts: initial } : {}) });
      state.ready.set(true);
    }, op);
    if (state.ready()) await loadCatalog(op);
  }
  void load();
  state.observeOperation(op => { setS('catalogBusy', false); if (op) void load(op); });

  const savePatch = (patch: Row, op: SettingsOperation | null = state.operation()) => !op?.current() ? Promise.resolve() : state.perform(async lane => {
    const saved = await lane.transaction('/api/config/settings', 'PUT', patch);
    if (Object.keys(patch).some(key => key.startsWith('tabCompletion') && saved[key] !== patch[key])) throw new Error(t('settings.nsh.tabCompletion.unconfirmed'));
    if (lane.current()) { setS('settings', { ...s.settings(), ...patch }); state.notice.set(t('filesView.editor.saved')); }
  }, op);
  const busy = () => state.busy() || !state.ready();
  const withFallback = (items: { value: string; title: string }[], current: string) => current && !items.some(i => i.value === current) ? [...items, { value: current, title: current }] : items;
  const renderModelPicker = (kind: 'default' | 'summary' | 'tab') => {
    const isSummary = kind === 'summary', isTab = kind === 'tab';
    return (
      <ModelPicker
        testID={isTab ? 'settings-tab-model' : isSummary ? 'settings-summary-model' : 'settings-defaults-model'}
        value={isTab ? tabModelRef() : isSummary ? summaryModelRef() : defaultModelRef()}
        directory={kind === 'default' ? directory : undefined}
        providers={s.providers()}
        providersReady={s.catalogReady()}
        loading={s.catalogBusy()}
        reload={() => loadCatalog()}
        current={state.current}
        request={(...args) => { const lane = state.operation(); return lane?.current() ? lane.request(...args) : Promise.reject(new Error('Runtime changed')); }}
        disabled={busy() || !s.catalogReady() || s.catalogBusy()}
        showVariants={kind === 'default'}
        allowClear
        emptyLabel={t(isTab ? 'settings.nsh.tabCompletion.current' : isSummary ? 'settings.yuri.defaults.summary.providerModelDefault' : 'settings.agents.modelSelector.notSelected')}
        accessibilityLabel={t(isTab ? 'settings.nsh.tabCompletion.model' : isSummary ? 'settings.yuri.defaults.summary.providerModel' : 'settings.yuri.defaults.field.defaultModel')}
        onChange={next => {
          if (isTab) {
            void savePatch({ tabCompletionProviderID: next.providerID, tabCompletionModelID: next.modelID });
            return;
          }
          const value = next.providerID && next.modelID ? `${next.providerID}/${next.modelID}` : '';
          void savePatch(settingsDefaultModelPatch(value, s.models(), isSummary, next.variant));
        }}
      />
    );
  };
  const testConnection = () => { void state.perform(async op => { const r = record(await op.request('/api/small-model/test', 'POST', { mode: 'provider', providerID: text(s.settings().summaryProviderID), modelID: text(s.settings().summaryModelID) })); if (r.ok !== true) throw new Error(t('settings.yuri.defaults.summary.testError.provider', { code: text(r.code) || 'generation_failed' })); if (op.current()) state.notice.set(t('settings.yuri.defaults.summary.testConnectionOk')); }); };

  return <View class="gap-5">
    <SettingsFeedback state={state} />
    <If when={state.ready() && showGlobalDefaults}><SettingsGroup label={t('settings.yuri.defaults.title')}>
      <SettingsTarget id="sessions.default-model" target={props.target === 'sessions.default-thinking' ? 'sessions.default-model' : props.target} onReveal={props.onReveal}><SettingsRow label={t('settings.yuri.defaults.field.defaultModel')}>{renderModelPicker('default')}</SettingsRow></SettingsTarget>
      <SettingsTarget id="sessions.default-agent" target={props.target} onReveal={props.onReveal}><SettingsRow separated label={t('settings.yuri.defaults.field.defaultAgent')}>
        <SettingsSelect testID="settings-defaults-agent" label={t('settings.yuri.defaults.field.defaultAgent')} value={text(s.settings().defaultAgent)} items={withFallback([{ value: '', title: t('chat.modelControls.default') }, ...s.agents().map(a => ({ value: text(a.name), title: text(a.name) }))], text(s.settings().defaultAgent))} searchable searchResults={(q, items) => rankSettingsAgentSelectItems(q, items, s.agents())} disabled={busy() || !s.agentsReady() || s.catalogBusy()} onChange={v => { if (!v || s.agents().some(a => a.name === v)) void savePatch({ defaultAgent: v }); }} />
      </SettingsRow></SettingsTarget>
    </SettingsGroup></If>
    <If when={state.ready() && showSummary}>
      <SettingsGroup label={t('settings.page.summaryAI.title')}><SettingsTarget id="summary-ai.configuration" target={props.target} onReveal={props.onReveal}><SettingsRow label={t('settings.yuri.defaults.summary.providerModel')} layout={isDesktop() || settingsWideSurface() ? 'inline' : 'stacked'}><View class="flex-row flex-wrap items-center justify-end gap-2">
        {renderModelPicker('summary')}
        <SettingsTarget id="summary-ai.test-connection" target={props.target} onReveal={props.onReveal}><SettingsActionButton compact disabled={busy()} label={t(state.busy() ? 'settings.yuri.defaults.summary.testingConnection' : 'settings.yuri.defaults.summary.testConnection')} onPress={testConnection} /></SettingsTarget>
      </View></SettingsRow></SettingsTarget></SettingsGroup>
      <SettingsGroup label={t('settings.nsh.tabCompletion.title')} description={t('settings.nsh.tabCompletion.description')}>
        <SettingsTarget id="summary-ai.tab-backend" target={!showTabModel() && props.target === 'summary-ai.tab-model' ? 'summary-ai.tab-backend' : props.target} onReveal={props.onReveal}>
          <SettingsRow label={t('settings.nsh.tabCompletion.backend')}>
            <SettingsSelect testID="settings-tab-backend" label={t('settings.nsh.tabCompletion.backend')} value={tabBackend()} disabled={busy()} items={[
              { value: 'auto', title: t('settings.nsh.tabCompletion.auto') },
              { value: 'codex', title: 'Codex' },
              { value: 'standard', title: t('settings.nsh.tabCompletion.standard') },
              { value: 'session', title: t('settings.nsh.tabCompletion.session') },
              { value: 'off', title: t('settings.nsh.tabCompletion.off') },
            ]} onChange={value => { void savePatch({ tabCompletionBackend: value }); }} />
          </SettingsRow>
        </SettingsTarget>
        <If when={showTabModel()}><SettingsTarget id="summary-ai.tab-model" target={props.target} onReveal={props.onReveal}>
          <SettingsRow separated label={t('settings.nsh.tabCompletion.model')}>{renderModelPicker('tab')}</SettingsRow>
        </SettingsTarget></If>
      </SettingsGroup>
      <SettingsGroup label={t('settings.yuri.defaults.summary.promptTitle')} actions={<SettingsConfirmButton testID="settings-summary-save-prompts" label={t('settings.yuri.defaults.summary.save')} disabled={busy() || !promptsDirty()} onPress={() => { void state.perform(async op => { const patch = { ...s.prompts() }; await op.transaction('/api/config/settings', 'PUT', patch); if (op.current()) { setS('savedPrompts', patch); state.notice.set(t('filesView.editor.saved')); } }); }} />}>
        <Each of={PROMPT_FIELDS}>{(f, i) => <SettingsTarget id={f().id} target={props.target} onReveal={props.onReveal}><SettingsRow separated={i() > 0} layout="stacked">
          <View class="flex-col w-full" style={{ gap: 10, paddingVertical: 4 }}>
            <View class="flex-row items-center justify-between gap-3 w-full">
              <Text class="flex-1 min-w-0" style={{ ...settingsType('label'), color: settingsPalette().label, numberOfLines: 1, textOverflow: 'ellipsis' }}>{t(f().label)}</Text>
              <SettingsActionButton compact disabled={busy()} label={t('settings.common.actions.reset')} onPress={() => setS('prompts', { ...s.prompts(), [f().key]: settingsSummaryDefaults[f().key] })} />
            </View>
            <SettingsCodeEditor testID={`settings-basics-${f().key}`} accessibilityLabel={t(f().label)} language="markdown" variant="inset" minRows={4} maxRows={10} maxHeight={220} disabled={busy()} value={s.prompts()[f().key]} onChange={v => setS('prompts', { ...s.prompts(), [f().key]: v })} />
          </View>
        </SettingsRow></SettingsTarget>}</Each>
      </SettingsGroup>
    </If>
  </View>;
}
