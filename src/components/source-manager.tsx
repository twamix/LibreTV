'use client';

import { useEffect, useMemo, useState, useCallback } from 'react';
import { Drawer } from './drawer';
import { Dropdown, type DropdownOption } from './dropdown';
import {
  allLiveSources,
  isSourceDisabled,
  keyBelongsToSubscription,
  resolveSource,
  selectAllAdultSources,
  reselectFastestNonAdult,
  subKeyPrefix,
  useAppStore,
} from '@/lib/store';
import { useToast } from './toast';
import { useSourceProbe } from './use-source-probe';
import { formatRelativeTime, validateSourceUrl, cn } from '@/lib/utils';
import { exportConfig, importConfig } from '@/lib/db';
import { useAuth } from './auth';
import { api } from '@/lib/client-api';
import { syncSourceSubscription } from '@/lib/subscription-sync';
import { describeParseStats } from '@/lib/tvbox-parser';
import { clearVideoCache, getCacheSummary, loadCacheSettings, saveCacheSettings, type CacheSummary } from '@/lib/video-cache';
import { LiveSourceManager } from './live-source-manager';
import type { SourceConfig } from '@/lib/types';
import { FilterTabs, VOD_FILTERS, type VodFilter } from './filter-tabs';
import {
  DOUBAN_NAME_MAX_LENGTH,
  DOUBAN_TAG_MAX_LENGTH,
  MAX_DOUBAN_CATEGORIES,
  type DoubanCategory,
} from '@/lib/douban-categories';

/**
 * 设置抽屉：顶部 Tab 分类（点播源 / 直播源 / 播放设置 / 订阅与配置），
 * 每次只渲染一类内容，避免源很多时长距离滚动。
 */

type TestState =
  | { status: 'loading' }
  | { status: 'done'; ok: boolean; ms?: number; count?: number; error?: string };

type SettingsTab = 'sources' | 'live' | 'playback' | 'config';

const SETTINGS_TABS: { id: SettingsTab; label: string }[] = [
  { id: 'sources', label: '点播源' },
  { id: 'live', label: '直播源' },
  { id: 'playback', label: '播放设置' },
  { id: 'config', label: '订阅与配置' },
];

export function SourceManagerDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const store = useAppStore();
  const { toast } = useToast();
  const { settingsUnlocked } = useAuth();
  const [editing, setEditing] = useState<string | null>(null);
  const [tests, setTests] = useState<Record<string, TestState>>({});
  // Tab 选中态不持久化：每次打开抽屉回到「点播源」
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('sources');

  const runTest = async (key: string, url: string) => {
    setTests((prev) => ({ ...prev, [key]: { status: 'loading' } }));
    try {
      const r = await api.testSource(url);
      setTests((prev) => ({
        ...prev,
        [key]: r.ok
          ? { status: 'done', ok: true, ms: r.ms, count: r.count }
          : { status: 'done', ok: false, error: r.error },
      }));
    } catch (err) {
      setTests((prev) => ({
        ...prev,
        [key]: { status: 'done', ok: false, error: err instanceof Error ? err.message : '测试失败' },
      }));
    }
  };

  /** 成人源当前是否不可勾选：未解锁（需密码）或成人内容过滤开启 */
  const adultSourceDisabled = (isAdult?: boolean) => !!isAdult && (store.yellowFilter || !store.adultUnlocked);
  /** 成人源被锁定时的提示文案 */
  const adultSourceHint = (isAdult?: boolean) => {
    if (!isAdult) return undefined;
    if (!store.adultUnlocked) return '成人内容源已隐藏，解锁后可见';
    if (store.yellowFilter) return '成人内容过滤开启中，需先关闭过滤才能启用此源';
    return undefined;
  };
  // 未解锁成人源时，成人内容源在列表中隐藏（解锁入口就在点播源内，保持隐蔽）
  const visibleEnv = store.envSources.filter((s) => !s.isAdult || store.adultUnlocked);
  const visibleCustom = store.customAPIs.filter((s) => !s.isAdult || store.adultUnlocked);

  // —— 源列表搜索 / 筛选 / 批量操作 ——
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<VodFilter>('all');
  const { progress, probe, cancel, isProbing } = useSourceProbe();

  /** 全部可见源（预置 + 手动/订阅），仅供筛选计数与批量操作使用 */
  const envKeys = useMemo(() => new Set(store.envSources.map((s) => s.key)), [store.envSources]);
  const allSources = useMemo(() => [...visibleEnv, ...visibleCustom], [visibleEnv, visibleCustom]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allSources.filter((s) => {
      if (q && !(s.name.toLowerCase().includes(q) || s.url.toLowerCase().includes(q))) return false;
      if (filter === 'enabled' && !(store.selectedKeys.includes(s.key) && !isSourceDisabled(store, s.key))) return false;
      if (filter === 'disabled' && !isSourceDisabled(store, s.key)) return false;
      const fromSub = s.key.startsWith('sub_');
      if (filter === 'sub' && !fromSub) return false;
      if (filter === 'manual' && (fromSub || envKeys.has(s.key))) return false;
      return true;
    });
  }, [allSources, query, filter, store, envKeys]);

  const enabledCount = allSources.filter(
    (s) => store.selectedKeys.includes(s.key) && !isSourceDisabled(store, s.key)
  ).length;

  /** 当前筛选结果是否已全部勾选（用于「全选/清空」按钮文案） */
  const allVisibleSelected = filtered.length > 0 && filtered.every((s) => store.selectedKeys.includes(s.key));

  /** 全选/清空当前筛选结果；过滤开启时锁定的成人源跳过（与行内勾选框一致） */
  const toggleAllVisible = () => {
    if (filtered.length === 0) return;
    const keys = filtered.map((s) => s.key);
    if (allVisibleSelected) {
      store.setSelectedKeys(store.selectedKeys.filter((k) => !keys.includes(k)));
      return;
    }
    const eligible = filtered.filter((s) => !(s.isAdult && store.yellowFilter)).map((s) => s.key);
    if (eligible.length < filtered.length) {
      toast('成人内容过滤开启中（或未解锁），其下的源暂未批量勾选', 'info');
    }
    store.setSelectedKeys([...new Set([...store.selectedKeys, ...eligible])]);
  };

  /** 批量测活当前筛选结果；进行中再点即取消（已完成结果保留） */
  const runBatchProbe = async () => {
    if (isProbing) {
      cancel();
      return;
    }
    const result = await probe(filtered.map((s) => ({ key: s.key, url: s.url })));
    if (result) {
      toast(`测活完成：${result.ok}/${result.total} 个可用`, result.ok === result.total ? 'success' : 'info');
    }
  };

  /** 「已停用」筛选下的批量恢复入口 */
  const restoreAllDisabled = () => {
    const keys = filtered.filter((s) => isSourceDisabled(store, s.key)).map((s) => s.key);
    keys.forEach((k) => store.clearSourceHealth(k));
    toast(`已恢复 ${keys.length} 个停用源`, 'success');
  };

  /** 搜索健康度徽章：展示最近一次搜索该源的结果；被自动停用的源提供手动恢复入口 */
  const healthBadge = (key: string) => {
    const e = store.sourceHealth[key];
    if (!e) return null;
    if (isSourceDisabled(store, key)) {
      return (
        <span className="flex items-center gap-1 shrink-0">
          {e.permanent ? (
            <span
              className="text-[10px] px-1.5 py-0.5 rounded bg-red-500/15 text-red-500"
              title={`已第 ${e.disableCount ?? 0} 次被自动停用，点「恢复」重新启用`}
            >
              ⏱ 长期停用
            </span>
          ) : (
            <span
              className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-500"
              title={`连续 ${e.failStreak} 次超时/失败，${Math.max(1, Math.ceil(((e.disabledUntil ?? 0) - Date.now()) / 60000))} 分钟后自动恢复`}
            >
              ⏱ 已停用 {Math.max(1, Math.ceil(((e.disabledUntil ?? 0) - Date.now()) / 60000))} 分
            </span>
          )}
          <button
            className="text-[10px] px-1 text-muted hover:text-accent"
            aria-label="恢复此源"
            title="清除健康度记录，立即恢复参与搜索"
            onClick={() => {
              store.clearSourceHealth(key);
              toast('已恢复，下次搜索重新参与', 'success');
            }}
          >
            恢复
          </button>
        </span>
      );
    }
    if (e.ok) {
      return (
        <span
          className="text-[10px] px-1.5 py-0.5 rounded bg-green-500/15 text-green-600 dark:text-green-400 shrink-0"
          title={`上次搜索 ${e.ms}ms`}
        >
          ✓ {e.ms}ms
        </span>
      );
    }
    return (
      <span
        className={cn(
          'text-[10px] px-1.5 py-0.5 rounded shrink-0',
          e.timedOut ? 'bg-amber-500/15 text-amber-500' : 'bg-red-500/15 text-red-500'
        )}
        title={e.error}
      >
        {e.timedOut ? '⏱' : '✗'} 连续 {e.failStreak} 次失败
      </span>
    );
  };

  const testButton = (key: string, url: string) => {
    const t = tests[key];
    return (
      <span className="flex items-center gap-1 shrink-0">
        {t?.status === 'done' && (
          <span
            className={cn(
              'text-[10px] px-1.5 py-0.5 rounded',
              t.ok ? 'bg-green-500/15 text-green-600 dark:text-green-400' : 'bg-red-500/15 text-red-500'
            )}
            title={t.ok ? `响应 ${t.ms}ms，搜索到 ${t.count ?? 0} 条` : t.error}
          >
            {t.ok ? `✓ ${t.ms}ms` : `✗ ${t.error?.slice(0, 12) || '失败'}`}
          </span>
        )}
        <button
          className={cn(
            'rounded-md p-1.5 transition-colors disabled:opacity-40',
            t?.status === 'done' && !t.ok ? 'text-red-400' : 'text-muted hover:text-accent hover:bg-hover'
          )}
          disabled={t?.status === 'loading'}
          onClick={() => runTest(key, url)}
          aria-label="测试此源"
          title="测试可用性（搜索耗时与结果量）"
        >
          {t?.status === 'loading' ? '…' : '⚡'}
        </button>
      </span>
    );
  };

  if (!settingsUnlocked) return null;

  return (
    // 设置抽屉内容多、分组长：手机端用近全屏底部面板，桌面端保持右侧栏
    <Drawer open={open} onClose={onClose} title="设置" mobileFull>
      {/* 分类 Tab 条：-mt-4 抵消内容容器的上内边距使其贴合标题栏；sticky 吸附在标题栏下方（标题栏高 60px + 1px 边框） */}
      <div className="sticky top-[61px] z-10 -mx-4 -mt-4 px-4 pt-3 pb-2.5 bg-surface-raised border-b border-line flex gap-1">
        {SETTINGS_TABS.map((tab) => (
          <button
            key={tab.id}
            className={cn(
              'px-2.5 py-1 rounded-md text-xs transition-colors',
              settingsTab === tab.id
                ? 'bg-accent/10 text-accent font-medium'
                : 'text-muted hover:text-content hover:bg-hover'
            )}
            onClick={() => setSettingsTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {settingsTab === 'sources' && (
      <>
      <section className="mb-6 pt-5">
        <SectionTitle
          title="点播源"
          extra={
            <button className="btn-primary !py-1 !px-2.5 text-xs" onClick={() => setEditing('__new__')}>
              + 添加 API
            </button>
          }
        />
        <SourceForm
          visible={editing === '__new__'}
          onCancel={() => setEditing(null)}
          onSubmit={(data) => {
            store.addCustomApi(data);
            setEditing(null);
          }}
        />
        {store.customAPIs.length === 0 && store.envSources.length === 0 && editing !== '__new__' ? (
          <EmptySourceGuide onAdd={() => setEditing('__new__')} />
        ) : (
          <>
            {/* 搜索 / 筛选 / 批量操作工具条 */}
            <div className="space-y-2 mb-2.5">
              <input
                className="input w-full"
                placeholder="搜索名称或地址"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="搜索点播源"
              />
              <div className="flex flex-wrap items-center gap-1.5">
                <FilterTabs options={VOD_FILTERS} value={filter} onChange={setFilter} />
                <span className="ml-auto text-[11px] text-faint">显示 {filtered.length} 个 · 已启用 {enabledCount}</span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <button className="btn-ghost !py-1 !px-2 text-[11px]" onClick={toggleAllVisible} disabled={filtered.length === 0}>
                  {allVisibleSelected ? '清空勾选' : '全选'}
                </button>
                <button className="btn-ghost !py-1 !px-2 text-[11px]" onClick={runBatchProbe} disabled={filtered.length === 0}>
                  {isProbing && progress ? `测活中 ${progress.done}/${progress.total}` : '批量测活'}
                </button>
                {isProbing && (
                  <button className="btn-ghost !py-1 !px-2 text-[11px]" onClick={cancel}>
                    取消
                  </button>
                )}
                {filter === 'disabled' && (
                  <button className="btn-ghost !py-1 !px-2 text-[11px]" onClick={restoreAllDisabled} disabled={filtered.length === 0}>
                    全部恢复
                  </button>
                )}
              </div>
            </div>

            {/* 源很多时限高内滚，避免 tab 内长滚 */}
            <div className="max-h-[50vh] overflow-y-auto scrollbar-thin pr-1">
              {filtered.length === 0 ? (
                <p className="text-xs text-faint py-4">没有符合当前搜索或筛选条件的源</p>
              ) : (
                <ul className="space-y-2">
                  {filtered.map((api) => {
                    const isEnv = envKeys.has(api.key);
                    const fromSubscription = api.key.startsWith('sub_');
                    return (
                      <li key={api.key} className="bg-card rounded-lg p-3 transition-colors hover:bg-hover/50">
                        {!isEnv && editing === api.key ? (
                          <SourceForm
                            visible
                            initial={api}
                            onCancel={() => setEditing(null)}
                            onSubmit={(data) => {
                              store.updateCustomApi(api.key, data);
                              setEditing(null);
                            }}
                          />
                        ) : (
                          <div className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              className="h-4 w-4 accent-[#2563eb]"
                              checked={store.selectedKeys.includes(api.key)}
                              onChange={() => store.toggleSourceSelected(api.key)}
                              disabled={adultSourceDisabled(api.isAdult)}
                              title={adultSourceHint(api.isAdult)}
                              aria-label={`选择 ${api.name}`}
                            />
                            <div className="flex-1 min-w-0">
                              <div className="text-sm font-medium text-content truncate">
                                {api.name}
                                {api.isAdult && <span className="text-pink-400 text-xs ml-1">(18+)</span>}
                                {api.isAdult && adultSourceDisabled(true) && (
                                  <span className="text-[10px] text-faint ml-1">
                                    {!store.adultUnlocked ? '已锁定，需在订阅与配置中解锁' : '过滤开启中，需关闭后才能启用'}
                                  </span>
                                )}
                                {isEnv ? (
                                  <span className="ml-1.5 text-[10px] px-1.5 py-0.5 rounded bg-chip text-faint align-middle">
                                    部署者预置
                                  </span>
                                ) : fromSubscription ? (
                                  <span
                                    className="ml-1.5 text-[10px] px-1.5 py-0.5 rounded bg-accent/10 text-accent align-middle"
                                    title="来自数据源订阅，重新同步时此源的名称/地址会以订阅内容为准"
                                  >
                                    订阅
                                  </span>
                                ) : null}
                              </div>
                              <div className="text-xs text-faint truncate">{api.url}</div>
                            </div>
                            {healthBadge(api.key)}
                            {testButton(api.key, api.url)}
                            {isEnv ? null : fromSubscription ? (
                              // 订阅源由远端列表管理：编辑会被下次同步覆盖，删除会复活，引导到订阅区操作
                              <>
                                <button
                                  className="rounded-md p-1.5 text-muted/40"
                                  aria-label="订阅源不可单独编辑"
                                  title="该源来自订阅，编辑修改会在下次同步时被覆盖；如需调整请修改远端订阅列表后重新同步"
                                  onClick={() => toast('订阅源以远端列表为准；请修改远端订阅内容后重新同步', 'info')}
                                >
                                  ✎
                                </button>
                                <button
                                  className="rounded-md p-1.5 text-muted transition-colors hover:bg-hover hover:text-red-400"
                                  onClick={() => {
                                    store.removeCustomApi(api.key);
                                    toast('已移除；注意：重新同步订阅时该源会恢复', 'info');
                                  }}
                                  aria-label="删除"
                                  title="移除此源（重新同步订阅时会恢复）"
                                >
                                  ✕
                                </button>
                              </>
                            ) : (
                              <>
                                <button
                                  className="rounded-md p-1.5 text-muted transition-colors hover:bg-hover hover:text-accent"
                                  onClick={() => setEditing(api.key)}
                                  aria-label="编辑"
                                >
                                  ✎
                                </button>
                                <button
                                  className="rounded-md p-1.5 text-muted transition-colors hover:bg-hover hover:text-red-400"
                                  onClick={() => {
                                    const snap = store.removeCustomApi(api.key);
                                    if (snap) toast(`已移除「${api.name}」`, 'info', { action: { label: '撤销', onClick: () => store.restoreCustomApi(snap) } });
                                  }}
                                  aria-label="删除"
                                >
                                  ✕
                                </button>
                              </>
                            )}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </>
        )}
      </section>
      </>
      )}

      {settingsTab === 'live' && <LiveSourceManager />}

      {settingsTab === 'playback' && (
      <>
      <section className="mb-6 pt-5">
        <SectionTitle title="播放与过滤" />
        <div className="space-y-3">
          <ToggleRow
            label="广告过滤"
            description="过滤 m3u8 中的广告分片"
            checked={store.adFilter}
            onChange={(v) => store.updateSettings({ adFilter: v })}
          />
          <ToggleRow
            label="自动连播"
            description="单集播放结束后自动播放下一集"
            checked={store.autoplayNext}
            onChange={(v) => store.updateSettings({ autoplayNext: v })}
          />
          <ToggleRow
            label="底部细进度条"
            description="控制栏收起后，画面底边是否常驻一条细进度线。关闭后收起即完全隐藏，播放中改设置立即生效"
            checked={store.miniProgressBar}
            onChange={(v) => store.updateSettings({ miniProgressBar: v })}
          />
          <ToggleRow
            label="音量增强"
            description="音量拉到 100% 仍偏小时用：经 Web Audio 增益链把输出再放大约 1.8 倍并软限幅防破音。增益与音量滑块相乘，会让所有档位的响度整体抬高，故默认关闭。跨域直连且未开启 CORS 的直播流受浏览器限制不生效（走代理或 hls.js 的源正常）"
            checked={store.volumeBoost}
            onChange={(v) => store.updateSettings({ volumeBoost: v })}
          />
        </div>
      </section>

      <section className="mb-6 border-t border-line pt-5">
        <SectionTitle title="片段本地缓存" />
        <VideoCachePanel />
      </section>

      <section className="mb-6 border-t border-line pt-5">
        <SectionTitle title="封面图加载" />
        <div className="space-y-2">
          <SelectRow
            label="加载方式"
            value={store.imageProxyMode}
            onChange={(v) => store.updateSettings({ imageProxyMode: v as 'direct' | 'proxy' | 'custom' })}
            options={[
              { value: 'direct', label: '直连', hint: '最省服务器流量' },
              { value: 'proxy', label: '内置代理（默认）', hint: '最稳定' },
              { value: 'custom', label: '自定义代理', hint: '自建转发模板' },
            ]}
          />
          {store.imageProxyMode === 'custom' && (
            <input
              className="input w-full"
              placeholder="代理模板，如 https://p.example.com/?url={url}"
              value={store.customImageProxy}
              onChange={(e) => store.updateSettings({ customImageProxy: e.target.value })}
            />
          )}
          <p className="text-xs text-faint">豆瓣封面在某些网络下直连会被拒绝，可切换为内置代理。</p>
        </div>
      </section>
      </>
      )}

      {settingsTab === 'config' && (
      <>
        <SourceSubscriptions />
        <section className="mb-6 pt-5 border-t border-line">
          <SectionTitle title="首页与内容过滤" />
          <div className="space-y-3">
            <ToggleRow
              label="成人内容过滤"
              description="过滤“伦理片”等分类的结果"
              checked={store.yellowFilter}
              onChange={(v) => store.updateSettings({ yellowFilter: v })}
            />
            <ToggleRow
              label="首页推荐"
              description="在首页展示推荐内容"
              checked={store.doubanEnabled}
              onChange={(v) => store.updateSettings({ doubanEnabled: v })}
            />
            <SelectRow
              label="推荐数据源"
              value={store.recommendSource}
              onChange={(v) => store.updateSettings({ recommendSource: v as 'douban' | 'bangumi' | 'hot-list' })}
              options={[
                { value: 'douban', label: '豆瓣（电影/剧集）', hint: '热门电影与剧集' },
                { value: 'bangumi', label: 'Bangumi 新番放送', hint: '每日放送（免 key）' },
                { value: 'hot-list', label: '影视榜单（豆瓣周榜/百度热播）', hint: '60s 聚合榜单' },
              ]}
            />
            {/* 仅豆瓣数据源有这两种排序；Bangumi / 榜单的排序由各自接口决定 */}
            {store.recommendSource === 'douban' && (
              <>
                <SelectRow
                  label="豆瓣排序"
                  value={store.doubanSort}
                  onChange={(v) => store.updateSettings({ doubanSort: v as 'recommend' | 'time' })}
                  options={[
                    { value: 'recommend', label: '按推荐度', hint: '评分完整，适合直接挑片' },
                    { value: 'time', label: '按最近更新', hint: '显示更新集数，评分较少' },
                  ]}
                />
                <ToggleRow
                  label="显示「可看」标记"
                  description="在推荐卡片上标出能否在已选点播源搜到。开启后会对可见卡片逐条搜索已选源，首次打开稍慢"
                  checked={store.availabilityCheck}
                  onChange={(v) => store.updateSettings({ availabilityCheck: v })}
                />
              </>
            )}
            <DoubanCategoryEditor />
          </div>
        </section>
        {store.adultConfigured && (
          <section className="mb-6 pt-5 border-t border-line">
            <SectionTitle title="成人内容解锁" />
            <AdultUnlockPanel />
          </section>
        )}
        <section className="mb-6 pt-5 border-t border-line">
          <SectionTitle title="配置" />
          <ConfigIoButtons onLock={onClose} />
        </section>
      </>
      )}
    </Drawer>
  );
}

const DOUBAN_TYPE_OPTIONS: DropdownOption[] = [
  { value: 'movie', label: '电影' },
  { value: 'tv', label: '剧集' },
];

/** 首页豆瓣推荐栏目编辑器；空名称/标签可暂存，首页只展示填写完整的栏目。 */
function DoubanCategoryEditor() {
  const categories = useAppStore((s) => s.doubanCategories);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const replace = (next: DoubanCategory[]) => updateSettings({ doubanCategories: next });
  const patchAt = (index: number, patch: Partial<DoubanCategory>) =>
    replace(categories.map((category, i) => (i === index ? { ...category, ...patch } : category)));

  const add = () => {
    if (categories.length >= MAX_DOUBAN_CATEGORIES) return;
    replace([
      ...categories,
      {
        id: `category-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: '',
        type: 'movie',
        tag: '',
      },
    ]);
  };

  const move = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= categories.length) return;
    const next = [...categories];
    [next[index], next[target]] = [next[target], next[index]];
    replace(next);
  };

  return (
    <div className="rounded-lg border border-line bg-card/50 p-2.5 space-y-2">
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="text-xs font-medium text-content">自定义豆瓣推荐栏目</p>
          <p className="text-[10px] text-faint mt-0.5">设置后替换首页内置标签；清空后恢复内置分类</p>
        </div>
        <button
          type="button"
          className="btn-ghost btn-sm shrink-0 disabled:opacity-40"
          aria-label="添加豆瓣栏目"
          onClick={add}
          disabled={categories.length >= MAX_DOUBAN_CATEGORIES}
        >
          添加
        </button>
      </div>

      {categories.length === 0 ? (
        <p className="text-[10px] text-faint">当前使用内置分类（热门 / 华语 / 韩国 / 美剧 …）</p>
      ) : (
        <div className="space-y-1.5">
          {categories.map((category, index) => (
            <div key={category.id} className="flex items-center gap-1 rounded-md bg-surface/60 p-1">
              <input
                className="input !py-1 !px-2 !rounded-md text-xs w-20 shrink-0"
                aria-label={`栏目 ${index + 1} 名称`}
                placeholder="栏目名"
                maxLength={DOUBAN_NAME_MAX_LENGTH}
                value={category.name}
                onChange={(event) => patchAt(index, { name: event.target.value })}
              />
              <Dropdown
                value={category.type}
                onChange={(value) => patchAt(index, { type: value === 'tv' ? 'tv' : 'movie' })}
                options={DOUBAN_TYPE_OPTIONS}
                ariaLabel={`栏目 ${index + 1} 类型`}
                className="w-16 shrink-0 [&>button]:!py-1 [&>button]:!px-1.5 [&>button]:!text-xs [&>button]:!rounded-md"
              />
              <input
                className="input !py-1 !px-2 !rounded-md text-xs flex-1 min-w-0"
                aria-label={`栏目 ${index + 1} 豆瓣标签`}
                placeholder="豆瓣标签"
                maxLength={DOUBAN_TAG_MAX_LENGTH}
                value={category.tag}
                onChange={(event) => patchAt(index, { tag: event.target.value })}
              />
              <button
                type="button"
                className="shrink-0 rounded-md px-1.5 py-1 text-xs text-muted transition-colors hover:bg-hover hover:text-content disabled:opacity-30"
                aria-label={`栏目 ${index + 1} 上移`}
                onClick={() => move(index, -1)}
                disabled={index === 0}
              >
                ↑
              </button>
              <button
                type="button"
                className="shrink-0 rounded-md px-1.5 py-1 text-xs text-muted transition-colors hover:bg-hover hover:text-content disabled:opacity-30"
                aria-label={`栏目 ${index + 1} 下移`}
                onClick={() => move(index, 1)}
                disabled={index === categories.length - 1}
              >
                ↓
              </button>
              <button
                type="button"
                className="shrink-0 rounded-md px-1.5 py-1 text-xs text-muted transition-colors hover:bg-danger/10 hover:text-danger"
                aria-label={`删除栏目 ${index + 1}`}
                onClick={() => replace(categories.filter((_, i) => i !== index))}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}

      {categories.length > 0 && (
        <button type="button" className="text-[10px] text-muted hover:text-content" onClick={() => replace([])}>
          清空并恢复内置分类
        </button>
      )}
    </div>
  );
}

/**
 * 成人内容源解锁（位于「订阅与配置 → 成人内容解锁」）。
 * 部署者设置 ADULT_PASSWORD 后展示；未解锁时成人源在点播源列表中隐藏，
 * 在此输入密码解锁后 (18+) 源才可见可用。
 */
function AdultUnlockPanel() {
  const store = useAppStore();
  const { toast } = useToast();
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);

  const unlock = async () => {
    if (loading || !password.trim()) return;
    setLoading(true);
    try {
      await api.adultUnlock(password);
      store.setAdultUnlocked(true);
      // 解锁即视为允许成人内容：若过滤仍开启则一并关闭，让 (18+) 源真正可用
      if (store.yellowFilter) store.updateSettings({ yellowFilter: false });
      // 解锁联动：全选成人源、取消所有非成人源（切到成人浏览模式）
      selectAllAdultSources();
      setPassword('');
      toast('已解锁', 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : '解锁失败', 'error');
    } finally {
      setLoading(false);
    }
  };

  const lock = async () => {
    try {
      await api.adultLock();
    } catch { /* 失败也不阻塞本地锁定 */ }
    store.setAdultUnlocked(false);
    // 锁定联动：清空勾选并重新测速，勾选耗时最低的 6 个非成人源
    void reselectFastestNonAdult();
    toast('已锁定', 'info');
  };

  if (store.adultUnlocked) {
    return (
      <div className="flex items-center justify-between gap-2 py-1.5 mb-2 rounded-lg bg-chip px-2">
        <span className="text-xs text-green-600 dark:text-green-400">成人内容已解锁</span>
        <button className="text-xs text-muted hover:text-accent transition-colors" onClick={lock}>
          锁定
        </button>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2 py-1.5 mb-2 rounded-lg bg-chip px-2">
      <input
        type="password"
        className="input flex-1 !py-1.5 text-xs"
        placeholder="成人内容密码"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') unlock();
        }}
        autoComplete="off"
      />
      <button
        className="btn-primary !py-1.5 !px-2.5 text-xs shrink-0"
        disabled={loading || !password.trim()}
        onClick={unlock}
      >
        {loading ? '...' : '解锁'}
      </button>
    </div>
  );
}

/**
 * 数据源订阅 / 分享：
 * - 订阅：填入远程订阅地址（LibreTV-SourceList JSON、TVBOX 配置 JSON 或接口目录 JSON，
 *   由服务端自动识别），一次拉取点播源与直播源，可随时重新同步；
 * - 分享：把当前点播源 + 直播源导出为同格式 JSON 文件，托管到任意位置即可被他人订阅。
 */
function SourceSubscriptions() {
  const store = useAppStore();
  const { toast } = useToast();
  const [subUrl, setSubUrl] = useState('');
  const [syncing, setSyncing] = useState<string | null>(null);
  // 发布状态：进行中 + 上一次的发布结果（链接、来源标识、格式与条数）
  const [publishing, setPublishing] = useState(false);
  const [published, setPublished] = useState<{
    url: string;
    provider: string;
    format: 'libretv' | 'tvbox' | 'tvbox-proxy';
    sources: number;
    liveSources: number;
  } | null>(null);

  const sync = async (url: string) => {
    setSyncing(url);
    try {
      const { vodCount, liveCount, stats } = await syncSourceSubscription(url);
      const notice = describeParseStats(stats, { includeSamples: false });
      const formatLabel =
        stats?.format === 'tvbox'
          ? '（TVBOX 配置）'
          : stats?.format === 'source-catalog'
            ? '（接口源列表）'
            : '';
      toast(`已同步 ${vodCount} 个点播源、${liveCount} 个直播源${formatLabel}${notice ? `；${notice}` : ''}`, 'success');
      setSubUrl('');
    } catch (err) {
      toast(err instanceof Error ? err.message : '订阅同步失败', 'error');
    } finally {
      setSyncing(null);
    }
  };

  const addAndSync = () => {
    const url = subUrl.trim();
    if (!validateSourceUrl(url)) {
      toast('订阅地址需以 http:// 或 https:// 开头', 'warning');
      return;
    }
    void sync(url);
  };

  /**
   * 发布当前「已勾选启用」的源：只把真正在参与搜索的源发出去
   * （未勾选的、以及被自动停用的都排除）。注意这与「导出数据源」的全量语义不同。
   * format=tvbox 时发布为常规 TVBOX 配置（sites/lives，逐源直连）；
   * format=tvbox-proxy 时发布为家庭过滤版（单 proxy site + 直播直连），
   * 点播搜索走本站聚合代理并强制成人过滤。
   * 成人源处理（三格式一致，与本站成人规则对齐）：
   * - 成人过滤开启（yellowFilter）→ 成人源不出导；
   * - 未解锁（!adultUnlocked）→ 成人源在本站不可见，同样不出导（避免泄露隐藏源地址）；
   *   仅「已解锁且过滤关闭」时才导出成人源——TVBOX 侧无本站的细粒度控制，源一旦给出即明文可用。
   */
  const publish = async (format: 'libretv' | 'tvbox' | 'tvbox-proxy' = 'libretv') => {
    const adultExcluded = store.yellowFilter || !store.adultUnlocked;
    const seen = new Set<string>();
    const sources = store.selectedKeys
      .map((key) => resolveSource(store, key))
      .filter((s): s is SourceConfig => !!s && validateSourceUrl(s.url) && !isSourceDisabled(store, s.key))
      .filter((s) => !(adultExcluded && s.isAdult))
      .filter((s) => {
        const u = s.url.replace(/\/+$/, '');
        if (seen.has(u)) return false;
        seen.add(u);
        return true;
      })
      .map(({ name, url }) => ({ name, url }));

    const liveSeen = new Set<string>();
    const liveSources = allLiveSources(store)
      .filter((s) => store.liveSelectedUrls.includes(s.url))
      .filter((s) => {
        if (liveSeen.has(s.url)) return false;
        liveSeen.add(s.url);
        return true;
      })
      .map(({ name, url, epg }) => ({ name: name || hostnameOf(url), url, epg }));

    if (sources.length === 0 && liveSources.length === 0) {
      toast('没有已勾选启用的源可发布', 'warning');
      return;
    }
    // 家庭过滤版聚的是点播源：没有点播源时配了也搜不出东西，直接拦下
    if (format === 'tvbox-proxy' && sources.length === 0) {
      toast('家庭过滤版需要至少一个点播源', 'warning');
      return;
    }

    setPublishing(true);
    try {
      const result = await api.publishSourceList({ name: 'LibreTV-SourceList', sources, liveSources, format });
      setPublished(result);
      const formatLabel = format === 'tvbox-proxy' ? '家庭过滤版' : format === 'tvbox' ? '常规 TVBOX 配置' : '本站订阅';
      const adultNote = adultExcluded ? '（已按成人规则排除成人源）' : '';
      toast(`已发布${formatLabel} ${result.sources} 个点播源、${result.liveSources} 个直播源到 ${result.provider}${adultNote}`, 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : '发布失败', 'error');
    } finally {
      setPublishing(false);
    }
  };

  const copyPublished = () => {
    if (!published) return;
    navigator.clipboard
      .writeText(published.url)
      .then(() => toast('订阅链接已复制', 'success'))
      .catch(() => toast('复制失败，请手动选中复制', 'warning'));
  };

  const exportSources = () => {
    const all = [...store.envSources, ...store.customAPIs];
    const seen = new Set<string>();
    const sources = all
      .filter((s) => {
        const u = s.url.replace(/\/+$/, '');
        if (seen.has(u)) return false;
        seen.add(u);
        return true;
      })
      .map(({ name, url, detail, isAdult }) => ({ name, url, detail, isAdult }));

    // 直播源：预置 + 手动 + 订阅导入，按 URL 去重
    const liveSeen = new Set<string>();
    const liveSources = [...store.liveEnvSources, ...store.liveSubscriptions]
      .filter((s) => {
        if (liveSeen.has(s.url)) return false;
        liveSeen.add(s.url);
        return true;
      })
      .map(({ name, url, epg }) => ({ name: name || hostnameOf(url), url, epg }));

    const payload = { name: 'LibreTV-SourceList', version: 2, exportedAt: Date.now(), sources, liveSources };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `LibreTV-SourceList_${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
    toast(`已导出 ${sources.length} 个点播源、${liveSources.length} 个直播源，托管后即可被他人订阅`, 'success');
  };

  return (
    <section className="mb-6 pt-5">
      <SectionTitle
        title="数据源订阅 / 分享"
        extra={
          <div className="flex items-center gap-1.5">
            <button
              className="btn-ghost !py-1 !px-2.5 text-xs"
              onClick={() => publish('libretv')}
              disabled={publishing}
              title="把当前已勾选启用的源存为本站直链快照，生成可直接订阅的链接（内容只存自己服务器）"
            >
              {publishing ? '发布中…' : '发布为链接'}
            </button>
            <button
              className="btn-ghost !py-1 !px-2.5 text-xs"
              onClick={() => publish('tvbox')}
              disabled={publishing}
              title="把当前已勾选启用的源导出为常规 TVBOX 配置（sites/lives，逐源直连），存为本站直链后可直接填入 TVBOX 客户端订阅"
            >
              {publishing ? '发布中…' : '常规 TVBOX'}
            </button>
            <button
              className="btn-ghost !py-1 !px-2.5 text-xs"
              onClick={() => publish('tvbox-proxy')}
              disabled={publishing}
              title="家庭过滤版：点播只导一个过滤代理站点（搜索走本站并强制成人过滤），直播仍直连；公用分享请用「常规 TVBOX」"
            >
              {publishing ? '发布中…' : '家庭过滤版'}
            </button>
            <button
              className="btn-ghost !py-1 !px-2.5 text-xs"
              onClick={exportSources}
              disabled={
                store.customAPIs.length + store.envSources.length + store.liveSubscriptions.length + store.liveEnvSources.length ===
                0
              }
            >
              导出数据源
            </button>
          </div>
        }
      />

      {/* 发布结果：只保留链接与操作按钮 */}
      {published && (
        <div className="mb-3 rounded-lg border border-line bg-chip/60 p-2.5">
          <div className="flex items-center gap-1.5">
            <input
              readOnly
              value={published.url}
              className="input flex-1 min-w-0 !py-1.5 text-xs"
              aria-label="已发布的订阅地址"
              onFocus={(e) => e.currentTarget.select()}
            />
            <button className="btn-ghost btn-sm shrink-0" onClick={copyPublished}>
              复制
            </button>
            <button
              className="btn-ghost btn-sm shrink-0"
              onClick={() => {
                setSubUrl(published.url);
                void sync(published.url);
              }}
            >
              直接订阅
            </button>
          </div>
        </div>
      )}
      <div className="flex gap-2 mb-2">
        <input
          className="input w-full"
          placeholder="订阅地址（LibreTV-SourceList / TVBOX 配置的 URL）"
          value={subUrl}
          onChange={(e) => setSubUrl(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') addAndSync();
          }}
        />
        <button className="btn-primary !py-1.5 text-xs shrink-0" disabled={!subUrl.trim() || syncing !== null} onClick={addAndSync}>
          订阅
        </button>
      </div>
      {store.subscriptions.length === 0 ? null : (
        <ul className="space-y-2 max-h-[30vh] overflow-y-auto scrollbar-thin pr-1">
          {store.subscriptions.map((sub) => {
            const vodCount = store.customAPIs.filter((a) => keyBelongsToSubscription(a.key, subKeyPrefix(sub.url))).length;
            const liveCount = store.liveSubscriptions.filter((s) => s.fromSubscription === sub.url).length;
            return (
            <li
              key={sub.url}
              className={cn(
                'bg-card rounded-lg p-3 transition-colors hover:bg-hover/50',
                // 与源列表的「未勾选」用同一套停用观感：淡显 + 徽章说明
                sub.enabled === false && 'opacity-70'
              )}
            >
              <div className="flex items-center gap-2">
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-medium text-content truncate">{sub.name || hostnameOf(sub.url)}</div>
                  <div className="text-xs text-faint truncate">
                    {sub.url}
                    {sub.lastSync && ` · 同步于 ${formatRelativeTime(sub.lastSync)}`}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-1">
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-accent/10 text-accent">点播 {vodCount}</span>
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-accent/10 text-accent">直播 {liveCount}</span>
                    {sub.enabled === false && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-500">已停用</span>
                    )}
                  </div>
                </div>
                <button
                  role="switch"
                  aria-checked={sub.enabled !== false}
                  aria-label={sub.enabled === false ? '启用该订阅' : '停用该订阅'}
                  title={
                    sub.enabled === false
                      ? '当前已停用（其源不参与搜索），点击启用'
                      : '停用后该订阅下的源暂不参与搜索；已导入的数据与各源勾选状态都保留'
                  }
                  className={cn(
                    'relative h-[22px] w-10 shrink-0 rounded-full transition-colors duration-200',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40',
                    sub.enabled !== false ? 'bg-accent' : 'bg-chip ring-1 ring-inset ring-line'
                  )}
                  onClick={() => store.setSubscriptionEnabled(sub.url, sub.enabled === false)}
                >
                  <span
                    className={cn(
                      'absolute left-[2px] top-[2px] h-[18px] w-[18px] rounded-full bg-white shadow-sm transition-transform duration-200 ease-out',
                      sub.enabled !== false ? 'translate-x-[18px]' : 'translate-x-0'
                    )}
                  />
                </button>
                <button
                  className="rounded-md p-1.5 shrink-0 text-muted transition-colors hover:bg-hover hover:text-accent disabled:opacity-40"
                  disabled={syncing === sub.url}
                  onClick={() => sync(sub.url)}
                  aria-label="重新同步"
                  title="重新同步（以远端列表为准，整体替换该订阅名下的点播源与直播源）"
                >
                  {syncing === sub.url ? '…' : '⟳'}
                </button>
                <button
                  className="rounded-md p-1.5 shrink-0 text-muted transition-colors hover:bg-hover hover:text-red-400"
                  onClick={() => store.removeSubscription(sub.url)}
                  aria-label="删除订阅"
                  title="删除订阅及其导入的点播源与直播源（保留收藏的频道）"
                >
                  ✕
                </button>
              </div>
            </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** 取 hostname 作为名称兜底；地址非法时原样返回 */
function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

function SectionTitle({ title, extra }: { title: string; extra?: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between mb-2.5">
      <h3 className="text-sm font-semibold text-content">{title}</h3>
      {extra}
    </div>
  );
}

function EmptySourceGuide({ onAdd }: { onAdd: () => void }) {
  return (
    <div className="border border-dashed border-line rounded-lg p-5 text-center">
      <p className="text-sm text-muted mb-1">还没有添加任何点播源</p>
      <p className="text-xs text-faint mb-3">
        添加一个 Apple CMS 采集站 API 即可开始搜索影片；也可到「订阅与配置」一次导入点播源与直播源
      </p>
      <button className="btn-primary text-xs" onClick={onAdd}>
        添加第一个点播源
      </button>
    </div>
  );
}

function SourceForm({
  visible,
  initial,
  onCancel,
  onSubmit,
}: {
  visible: boolean;
  initial?: { key: string; name: string; url: string; detail?: string; isAdult?: boolean };
  onCancel: () => void;
  onSubmit: (data: { name: string; url: string; detail?: string; isAdult?: boolean }) => void;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [url, setUrl] = useState(initial?.url ?? '');
  const [detail, setDetail] = useState(initial?.detail ?? '');
  const [isAdult, setIsAdult] = useState(initial?.isAdult ?? false);
  const { toast } = useToast();

  useEffect(() => {
    if (visible) {
      setName(initial?.name ?? '');
      setUrl(initial?.url ?? '');
      setDetail(initial?.detail ?? '');
      setIsAdult(initial?.isAdult ?? false);
    }
  }, [visible, initial]);

  if (!visible) return null;

  const submit = () => {
    const n = name.trim();
    const u = url.trim().replace(/\/+$/, '');
    if (!n || !u) {
      toast('请输入 API 名称和链接', 'warning');
      return;
    }
    if (!validateSourceUrl(u)) {
      toast('API 链接需以 http:// 或 https:// 开头', 'warning');
      return;
    }
    onSubmit({ name: n, url: u, detail: detail.trim() || undefined, isAdult });
  };

  return (
    <div className="space-y-2 border border-line rounded-lg p-3 bg-chip">
      <input className="input w-full" placeholder="名称" value={name} onChange={(e) => setName(e.target.value)} />
      <input
        className="input w-full"
        placeholder="API 地址，如 https://example.com/api.php/provide/vod"
        value={url}
        onChange={(e) => setUrl(e.target.value)}
      />
      <input
        className="input w-full"
        placeholder="详情页地址（可选），如 https://example.com"
        value={detail}
        onChange={(e) => setDetail(e.target.value)}
      />
      <label className="flex items-center gap-2 text-xs text-muted">
        <input type="checkbox" className="h-3.5 w-3.5 accent-pink-500" checked={isAdult} onChange={(e) => setIsAdult(e.target.checked)} />
        标记为成人内容源（受成人过滤控制）
      </label>
      <div className="flex gap-2 justify-end">
        <button className="btn-ghost !py-1 text-xs" onClick={onCancel}>
          取消
        </button>
        <button className="btn-primary !py-1 text-xs" onClick={submit}>
          {initial ? '更新' : '添加'}
        </button>
      </div>
    </div>
  );
}

/** 片段缓存：开启/关闭 + 用量展示 + 清理（数据在浏览器本地，独立于配置导出） */
function VideoCachePanel() {
  const [enabled, setEnabled] = useState(() => loadCacheSettings().enabled);
  const [summary, setSummary] = useState<CacheSummary>({ segments: 0, bytes: 0, episodes: 0 });
  const [clearing, setClearing] = useState(false);

  const refresh = useCallback(() => {
    void getCacheSummary().then(setSummary);
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const formatBytes = (bytes: number): string => {
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
    if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
    return `${(bytes / 1024).toFixed(0)} KB`;
  };

  return (
    <div className="space-y-3">
      <ToggleRow
        label="片段本地缓存"
        description="暂停或观看时把后续分片缓存到浏览器本地，二次播放与断网卡顿时直接命中（存储于本机，不计入配置导出）"
        checked={enabled}
        onChange={(v) => {
          const next = saveCacheSettings({ enabled: v });
          setEnabled(next.enabled);
        }}
      />
      <div className="flex items-center justify-between text-xs text-faint">
        <span>
          已缓存 {summary.segments} 个分片 · {formatBytes(summary.bytes)} · {summary.episodes} 集
        </span>
        <button
          type="button"
          className="px-2 py-1 rounded bg-chip text-content hover:bg-hover transition-colors disabled:opacity-50"
          disabled={clearing || summary.segments === 0}
          onClick={async () => {
            setClearing(true);
            await clearVideoCache();
            refresh();
            setClearing(false);
          }}
        >
          清理缓存
        </button>
      </div>
    </div>
  );
}

function ToggleRow({
  label,
  description,
  checked,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-4 py-0.5">
      <div className="min-w-0">
        <div className="text-sm text-content">{label}</div>
        <div className="text-xs text-faint">{description}</div>
      </div>
      <button
        role="switch"
        aria-checked={checked}
        aria-label={label}
        className={cn(
          'relative h-[22px] w-10 shrink-0 rounded-full transition-colors duration-200',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40',
          checked ? 'bg-accent' : 'bg-chip ring-1 ring-inset ring-line'
        )}
        onClick={() => onChange(!checked)}
      >
        <span
          className={cn(
            'absolute left-[2px] top-[2px] h-[18px] w-[18px] rounded-full bg-white shadow-sm transition-transform duration-200 ease-out',
            checked ? 'translate-x-[18px]' : 'translate-x-0'
          )}
        />
      </button>
    </div>
  );
}

function SelectRow({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: { value: string; label: string; hint?: string }[];
}) {
  return (
    <div className="flex items-center justify-between gap-4 py-0.5">
      <span className="min-w-0 text-sm text-content">{label}</span>
      {/* 选项面板为浮层（Dropdown），此处沿用原生 select 的紧凑尺寸 */}
      <Dropdown
        className="shrink-0 [&>button]:!py-1.5 [&>button]:!pl-2.5 [&>button]:!pr-2 [&>button]:text-xs"
        value={value}
        onChange={onChange}
        options={options}
        ariaLabel={label}
      />
    </div>
  );
}

function ConfigIoButtons({ onLock }: { onLock: () => void }) {
  const { toast } = useToast();
  const { settingsUnlocked, logout } = useAuth();

  const doExport = async () => {
    try {
      const json = await exportConfig();
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `LibreTV-Settings_${Date.now()}.json`;
      a.click();
      URL.revokeObjectURL(url);
      toast('配置已导出', 'success');
    } catch {
      toast('导出失败', 'error');
    }
  };

  const doImport = async (file: File) => {
    try {
      const content = await file.text();
      await importConfig(content);
      toast('配置导入成功，即将刷新页面', 'success');
      setTimeout(() => window.location.reload(), 1500);
    } catch (err) {
      toast(err instanceof Error ? err.message : '导入失败', 'error');
    }
  };

  return (
    <div className="flex gap-2">
      <button className="btn-ghost flex-1 text-xs" onClick={doExport}>
        导出配置
      </button>
      <label className="btn-ghost flex-1 text-xs cursor-pointer">
        导入配置
        <input
          type="file"
          accept=".json,application/json"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) doImport(f);
            e.target.value = '';
          }}
        />
      </label>
      {/* 站点浏览免密后，密码只在打开设置时输入；这里提供主动上锁（清会话 cookie），
          共用设备上改完设置即可退出，不必等 cookie 过期 */}
      {settingsUnlocked && (
        <button
          className="btn-ghost flex-1 text-xs"
          onClick={async () => {
            await logout();
            onLock();
          }}
        >
          锁定设置
        </button>
      )}
    </div>
  );
}
