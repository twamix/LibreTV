'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/client-api';
import { useAppStore, isSourceDisabled, isInDisabledSubscription, resolveSource } from '@/lib/store';
import { cn, validateSourceUrl } from '@/lib/utils';
import type { DoubanItem, SourceConfig } from '@/lib/types';
import { MOVIE_TAGS, TV_TAGS, normalizeDoubanCategories, type DoubanCategory } from '@/lib/douban-categories';
import { DoubanCard } from './video-card';
const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

/** 「可看」检测单批上限，与服务端 MAX_AVAILABILITY_TITLES 保持一致 */
const AVAILABILITY_BATCH = 30;

/** 与下方响应式 grid 断点一致：<640 → 3 列 / ≥640 → 4 列 / ≥768 → 6 列 / ≥1024 → 8 列 */
function useGridCols() {
  const [cols, setCols] = useState(8);
  useEffect(() => {
    const update = () => {
      const w = window.innerWidth;
      setCols(w >= 1024 ? 8 : w >= 768 ? 6 : w >= 640 ? 4 : 3);
    };
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  return cols;
}

/**
 * 「可看」批量检测（用户主动开启时才跑）。
 * 豆瓣条目名与点播源搜索结果做相关性校验后，命中的标题记入集合。
 * 分批请求：一屏最多 50 张卡片，单批 30 条，避免单次请求过长。
 */
function useAvailability(titles: string[], enabled: boolean) {
  // 只订阅判定需要的字段：订阅整个 store 会让测活写回、健康度更新等无关变更
  // 都重跑一遍检测
  const selectedKeys = useAppStore((s) => s.selectedKeys);
  const customAPIs = useAppStore((s) => s.customAPIs);
  const envSources = useAppStore((s) => s.envSources);
  const subscriptions = useAppStore((s) => s.subscriptions);
  const sourceHealth = useAppStore((s) => s.sourceHealth);
  const [available, setAvailable] = useState<Record<string, boolean>>({});
  const [checking, setChecking] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  // titles 每次渲染都是新数组，不能直接进依赖数组（会无限重跑）：
  // 用内容签名做稳定依赖，内容没变就不重启一轮检测
  const titlesKey = titles.join('\u0000');

  // 参与检测的源：与首页搜索同样的过滤规则（跳过非法地址、自动停用、整订阅停用）
  const sources = useMemo<SourceConfig[]>(() => {
    const state = { selectedKeys, customAPIs, envSources, subscriptions, sourceHealth };
    const seen = new Set<string>();
    return selectedKeys
      .map((key) => resolveSource(state, key))
      .filter((s): s is SourceConfig => {
        if (!s || !validateSourceUrl(s.url) || seen.has(s.key)) return false;
        seen.add(s.key);
        return !isSourceDisabled(state, s.key) && !isInDisabledSubscription(state, s.key);
      });
  }, [selectedKeys, customAPIs, envSources, subscriptions, sourceHealth]);

  useEffect(() => {
    abortRef.current?.abort();
    const list = [...new Set(titlesKey.split('\u0000').filter(Boolean))];
    if (!enabled || sources.length === 0 || list.length === 0) {
      setAvailable({});
      setChecking(false);
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    let cancelled = false;
    setChecking(true);

    (async () => {
      // 逐批请求：服务端单批封顶 30 条，这里按同样粒度切开，
      // 边到边更新，用户先看到靠前卡片的结论
      for (let i = 0; i < list.length; i += AVAILABILITY_BATCH) {
        const slice = list.slice(i, i + AVAILABILITY_BATCH);
        try {
          const r = await api.availability(slice, sources, controller.signal);
          if (cancelled) return;
          const next: Record<string, boolean> = {};
          for (const item of r.results) next[item.title] = item.available;
          setAvailable((prev) => ({ ...prev, ...next }));
        } catch {
          // 单批失败不改结论：未命中的标题保持「未检测」，不显示为「未收录」
          if (cancelled) return;
        }
      }
      if (!cancelled) setChecking(false);
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
    // sources 变化同样要重跑：换源后「可看」结论不再成立
  }, [enabled, titlesKey, sources]);

  return { available, checking };
}

/** 首页推荐区：数据源由设置决定（豆瓣热门 / Bangumi 新番放送 / 影视热榜），二选一展示 */
export function RecommendSection({ onPick }: { onPick: (title: string) => void }) {
  const doubanEnabled = useAppStore((s) => s.doubanEnabled);
  const recommendSource = useAppStore((s) => s.recommendSource);

  if (!doubanEnabled) return null;
  if (recommendSource === 'bangumi') return <BangumiView onPick={onPick} />;
  if (recommendSource === 'hot-list') return <HotListView onPick={onPick} />;
  return <DoubanView onPick={onPick} />;
}

/** 豆瓣推荐：内置分类或用户自定义栏目，保留本地逐步展开体验 */
function DoubanView({ onPick }: { onPick: (title: string) => void }) {
  const rawCategories = useAppStore((s) => s.doubanCategories);
  const sort = useAppStore((s) => s.doubanSort);
  const checkAvailability = useAppStore((s) => s.availabilityCheck);
  const categories = useMemo(() => normalizeDoubanCategories(rawCategories), [rawCategories]);
  const custom = categories.length > 0;
  const first = categories[0];
  const [activeId, setActiveId] = useState<string | null>(first?.id ?? null);
  const [type, setType] = useState<'movie' | 'tv'>('movie');
  const [tag, setTag] = useState('热门');
  const cols = useGridCols();
  // 默认展示两行（列数 × 2），点「加载更多」后不再随视口收拢
  const [expanded, setExpanded] = useState(false);
  const [visibleCount, setVisibleCount] = useState(cols * 2);

  const selectedCategory = categories.find((category) => category.id === activeId) ?? first;
  const queryType = custom ? (selectedCategory?.type ?? 'movie') : type;
  const queryTag = custom ? (selectedCategory?.tag ?? '热门') : tag;
  const queryKeyCategory = custom ? (selectedCategory?.id ?? 'custom') : 'preset';

  // 栏目被删时立即以新列表首项为当前项；清空时恢复内置默认分类。
  useEffect(() => {
    if (!custom) {
      if (activeId !== null) {
        setActiveId(null);
        setType('movie');
        setTag('热门');
        setExpanded(false);
        setVisibleCount(cols * 2);
      }
      return;
    }
    if (!categories.some((category) => category.id === activeId)) {
      setActiveId(first.id);
      setExpanded(false);
      setVisibleCount(cols * 2);
    }
  }, [custom, categories, activeId, first, cols]);

  const query = useQuery({
    queryKey: ['douban', queryKeyCategory, queryType, queryTag, sort],
    queryFn: ({ signal }) => api.douban(queryType, queryTag, 0, 50, sort, signal),
  });

  const tags = type === 'movie' ? MOVIE_TAGS : TV_TAGS;
  const items = query.data?.items ?? [];
  const shown = items.slice(0, visibleCount);

  // 「可看」只测当前可见的卡片：展开更多后再补测，避免一次给几十部片打源站
  const shownTitles = useMemo(() => shown.map((item) => item.title), [shown]);
  const { available, checking } = useAvailability(shownTitles, checkAvailability);

  // 编辑当前栏目的类型或标签也属于切换查询，重新从两行开始展示。
  useEffect(() => {
    setExpanded(false);
  }, [queryKeyCategory, queryType, queryTag]);

  // 列数随视口变化（旋转/缩放）时，未展开状态下保持“两行”
  useEffect(() => {
    if (!expanded) setVisibleCount(cols * 2);
  }, [cols, expanded]);

  const switchType = (next: 'movie' | 'tv') => {
    if (next === type) return;
    setType(next);
    setTag('热门');
    setExpanded(false);
    setVisibleCount(cols * 2);
  };

  const selectCategory = (category: DoubanCategory) => {
    if (category.id === activeId) return;
    setActiveId(category.id);
    setExpanded(false);
    setVisibleCount(cols * 2);
  };

  return (
    <section aria-label="影视推荐">
      {!custom && (
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <div className="flex bg-chip rounded-lg p-0.5">
              <TypeButton active={type === 'movie'} onClick={() => switchType('movie')}>
                电影
              </TypeButton>
              <TypeButton active={type === 'tv'} onClick={() => switchType('tv')}>
                剧集
              </TypeButton>
            </div>
          </div>
        </div>
      )}

      {custom ? (
        <div className="flex flex-wrap gap-1.5 mb-4">
          {categories.map((category) => (
            <button
              key={category.id}
              className={cn(
                'px-2.5 py-1 rounded-full text-xs transition-colors',
                category.id === selectedCategory?.id
                  ? 'bg-accent text-white'
                  : 'bg-chip text-muted hover:text-content hover:bg-hover'
              )}
              onClick={() => selectCategory(category)}
            >
              {category.name}
            </button>
          ))}
        </div>
      ) : (
        <div className="flex flex-wrap gap-1.5 mb-4">
          {tags.map((t) => (
            <button
              key={t}
              className={cn(
                'px-2.5 py-1 rounded-full text-xs transition-colors',
                t === tag ? 'bg-accent text-white' : 'bg-chip text-muted hover:text-content hover:bg-hover'
              )}
              onClick={() => {
                setTag(t);
                setExpanded(false);
                setVisibleCount(cols * 2);
              }}
            >
              {t}
            </button>
          ))}
        </div>
      )}

      {query.isError ? (
        <p className="text-center text-sm text-faint py-8">推荐内容加载失败，可稍后重试或在设置中关闭</p>
      ) : query.isLoading ? (
        <GridSkeleton />
      ) : (
        <>
          <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8 gap-2.5">
            {shown.map((item) => (
              <DoubanCard
                key={item.id}
                item={item}
                onClick={() => onPick(item.title)}
                // undefined = 未检测（不出徽章），false = 检测过且搜不到
                available={checkAvailability ? available[item.title] : undefined}
                checking={checking && checkAvailability && available[item.title] === undefined}
              />
            ))}
          </div>
          {visibleCount < items.length && (
            <div className="text-center mt-4">
              <button
                className="btn-ghost"
                onClick={() => {
                  setExpanded(true);
                  setVisibleCount((value) => value + 16);
                }}
              >
                加载更多
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

/** Bangumi 每日放送：星期筛选，一次拉全量无分页 */function BangumiView({ onPick }: { onPick: (title: string) => void }) {
  const [weekday, setWeekday] = useState<number | 'all'>('all');

  const query = useQuery({
    queryKey: ['bangumi-calendar'],
    queryFn: ({ signal }) => api.bangumiCalendar(signal),
  });

  let items: DoubanItem[] = [];
  if (query.data) {
    items = weekday === 'all'
      ? query.data.days.flatMap((d) => d.items)
      : (query.data.days.find((d) => d.weekday === weekday)?.items ?? []);
  }

  return (
    <section aria-label="新番放送推荐">
      <div className="flex flex-wrap gap-1.5 mb-4">
        <ChipButton active={weekday === 'all'} onClick={() => setWeekday('all')}>
          全部
        </ChipButton>
        {WEEKDAYS.map((name, i) => (
          <ChipButton key={name} active={weekday === i + 1} onClick={() => setWeekday(i + 1)}>
            {name}
          </ChipButton>
        ))}
      </div>

      {query.isError ? (
        <p className="text-center text-sm text-faint py-8">推荐内容加载失败，可稍后重试或在设置中关闭</p>
      ) : query.isLoading ? (
        <GridSkeleton />
      ) : (
        <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8 gap-2.5">
          {items.map((item) => (
            <DoubanCard key={item.id} item={item} onClick={() => onPick(item.title)} />
          ))}
        </div>
      )}
    </section>
  );
}

const HOT_LISTS = [
  { id: 'douban_movie_weekly', label: '电影周榜' },
  { id: 'douban_tv_chinese', label: '国产剧周榜' },
  { id: 'douban_tv_global', label: '海外剧周榜' },
  { id: 'douban_show_chinese', label: '国内综艺' },
  { id: 'douban_show_global', label: '海外综艺' },
  { id: 'baidu_teleplay', label: '百度热播剧' },
];

/** 影视热榜（60s API）：豆瓣五个周榜 + 百度热播剧，chips 切换 */
function HotListView({ onPick }: { onPick: (title: string) => void }) {
  const [listId, setListId] = useState(HOT_LISTS[0].id);

  const query = useQuery({
    queryKey: ['hot-list', listId],
    queryFn: ({ signal }) => api.hotList(listId, signal),
  });

  const items = query.data?.items ?? [];

  return (
    <section aria-label="影视榜单推荐">
      <div className="flex flex-wrap gap-1.5 mb-4">
        {HOT_LISTS.map((l) => (
          <ChipButton key={l.id} active={listId === l.id} onClick={() => setListId(l.id)}>
            {l.label}
          </ChipButton>
        ))}
      </div>

      {query.isError ? (
        <p className="text-center text-sm text-faint py-8">推荐内容加载失败，可稍后重试或在设置中关闭</p>
      ) : query.isLoading ? (
        <GridSkeleton />
      ) : (
        <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8 gap-2.5">
          {items.map((item) => (
            <DoubanCard key={item.id} item={item} onClick={() => onPick(item.title)} />
          ))}
        </div>
      )}
    </section>
  );
}

function GridSkeleton() {
  return (
    <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8 gap-2.5">
      {Array.from({ length: 16 }).map((_, i) => (
        <div key={i}>
          <div className="aspect-[2/3] rounded-lg bg-chip animate-pulse" />
          <div className="h-3 mt-2 rounded bg-chip animate-pulse" />
        </div>
      ))}
    </div>
  );
}

function ChipButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      className={cn(
        'px-2.5 py-1 rounded-full text-xs transition-colors',
        active ? 'bg-accent text-white' : 'bg-chip text-muted hover:text-content hover:bg-hover'
      )}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function TypeButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      className={cn('px-3.5 py-1.5 rounded-md text-sm transition-colors', active ? 'bg-accent text-white' : 'text-muted hover:text-content')}
      onClick={onClick}
      aria-pressed={active}
    >
      {children}
    </button>
  );
}
