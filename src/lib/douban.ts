import type { DoubanItem, DoubanSort } from './types';
import { fetchUpstream, getCache, setCache } from './fetch-utils';

/**
 * 豆瓣推荐数据获取（服务端直连，带内存缓存与降级链）。
 * 旧版在浏览器里经公共 CORS 代理请求豆瓣（隐私差且不稳定），
 * 重构后由服务端直连，仅在直连被拒时降级到公共代理。
 */

const DOUBAN_API = 'https://movie.douban.com/j/search_subjects';
const CACHE_TTL = 10 * 60 * 1000;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

interface DoubanRawSubject {
  /** 实测为数字（老版本接口是字符串），统一用 String() 收口 */
  id: string | number;
  title: string;
  cover: string;
  rate: string;
  url?: string;
  is_new?: boolean;
  playable?: boolean;
  /** 只有 sort=time 时稳定返回：`更新至10集` / `24集全` / `完结` */
  episodes_info?: string;
}

function fallbackProxies(): string[] {
  const proxies: string[] = [];
  if (process.env.FALLBACK_CORS_PROXY) proxies.push(process.env.FALLBACK_CORS_PROXY);
  return proxies;
}

/** 单条豆瓣 subject → DoubanItem；缺标题时丢弃（封面可能缺失，交给前端降级） */
export function doubanSubjectToItem(s: DoubanRawSubject): DoubanItem | undefined {
  const title = typeof s.title === 'string' ? s.title.trim() : '';
  if (!title) return undefined;
  return {
    id: String(s.id ?? ''),
    title,
    cover: typeof s.cover === 'string' ? s.cover : '',
    rating: s.rate && s.rate !== '0' ? s.rate : undefined,
    isTv: true,
    // 空串与「无该字段」等价：卡片上不渲染空徽章
    episodesInfo: typeof s.episodes_info === 'string' && s.episodes_info.trim() ? s.episodes_info.trim() : undefined,
    isNew: s.is_new === true,
  };
}

export async function fetchDoubanRecommend(
  type: 'movie' | 'tv',
  tag: string,
  pageStart: number,
  pageSize: number,
  sort: DoubanSort = 'recommend'
): Promise<DoubanItem[]> {
  // sort 必须进缓存键：两种排序返回的是完全不同的条目集合，
  // 共用键会让切换排序时看到上一份结果
  const cacheKey = `douban:${type}:${tag}:${pageStart}:${pageSize}:${sort}`;
  const cached = getCache<DoubanItem[]>(cacheKey);
  if (cached) return cached;

  const target = `${DOUBAN_API}?type=${type}&tag=${encodeURIComponent(tag)}&sort=${sort}&page_limit=${pageSize}&page_start=${pageStart}`;

  let raw: DoubanRawSubject[] | undefined;

  // 1) 服务端直连
  try {
    const res = await fetchUpstream(target, {
      timeoutMs: 8000,
      headers: { 'User-Agent': UA, Referer: 'https://movie.douban.com/', Accept: 'application/json' },
    });
    if (res.ok) {
      const data = (await res.json()) as { subjects?: DoubanRawSubject[] };
      raw = data.subjects;
    }
  } catch {
    // 忽略，走降级
  }

  // 2) 降级：经 FALLBACK_CORS_PROXY
  if (!raw) {
    for (const proxy of fallbackProxies()) {
      try {
        const res = await fetchUpstream(proxy + encodeURIComponent(target), {
          timeoutMs: 8000,
          headers: { Accept: 'application/json' },
        });
        if (res.ok) {
          const data = (await res.json()) as { subjects?: DoubanRawSubject[] };
          raw = data.subjects;
          if (raw) break;
        }
      } catch {
        // 继续尝试下一个
      }
    }
  }

  if (!raw) throw new Error('豆瓣推荐获取失败');

  const items: DoubanItem[] = raw
    .map(doubanSubjectToItem)
    .filter((item): item is DoubanItem => item !== undefined);

  setCache(cacheKey, items, CACHE_TTL);
  return items;
}
