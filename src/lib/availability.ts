import { normalizeTitle } from './cms-parser';
import { fetchUpstream } from './fetch-utils';
import type { AvailabilityResult, SourceConfig } from './types';

/**
 * 「可看」判定：豆瓣推荐的标题能否在用户的点播源里搜到。
 *
 * 这是本站相对豆瓣本身的唯一增量——豆瓣知道什么值得看，但不知道你有没有源。
 * 难点全在「搜到」不等于「就是这部」：采集站的搜索是分词/模糊的，
 * 搜「雪中悍刀行」会返回「雪中悍刀行动画」，搜「第二十条」可能返回一堆无关条目。
 * 因此必须逐条做相关性校验，否则「可看」徽章会普遍误报。
 */

/** 单次请求最多校验的标题数：首页一屏最多 50 张卡片，留余量且防止被刷 */
export const MAX_AVAILABILITY_TITLES = 30;

/** 同时在途的请求数：与 /api/quality 同样保守，避免把小内存容器顶到 OOM */
const CONCURRENCY = 4;

/** 单个标题在单个源上的请求超时：只判断「有没有」，不需要等满搜索的 8s */
const PROBE_TIMEOUT_MS = 5000;

/**
 * 一个源连续失败多少次就判定为不可用并跳过其余标题。
 * 源站挂掉时每个标题都要白等一次超时（16 标题 × 5s 起），不设这道闸整批会拖到几十秒。
 */
const DEAD_SOURCE_THRESHOLD = 2;

/** 整批检测的总时长上限：超时后停止探测，未得出结论的标题不出徽章（而不是误标未收录） */
const TOTAL_BUDGET_MS = 20000;

/**
 * 归一化后的标题比较键。
 * 采集站常给条目加后缀（「雪中悍刀行动画」「xxx 2026」），豆瓣标题反而更干净，
 * 因此除精确匹配外还接受「源站标题以豆瓣标题开头」这一种放宽——
 * 但不能反向（避免豆瓣标题是源站标题的前缀时，把一整季的不同剧算作同一部）。
 */
export function titleMatches(sourceName: string, targetTitle: string): boolean {
  if (!sourceName || !targetTitle) return false;
  const a = normalizeTitle(sourceName);
  const b = normalizeTitle(targetTitle);
  if (!a || !b) return false;
  if (a === b) return true;
  // 源站标题更长且以目标标题开头：视为同一部（加后缀的常见写法）
  return a.startsWith(b) && a.length - b.length <= 6;
}

/** 从采集站搜索响应里判断是否存在目标标题 */
export function responseHasTitle(data: unknown, targetTitle: string): boolean {
  const list = (data as { list?: unknown } | null)?.list;
  if (!Array.isArray(list)) return false;
  return list.some((raw) => {
    const name = (raw as { vod_name?: unknown }).vod_name;
    return typeof name === 'string' && titleMatches(name, targetTitle);
  });
}

/**
 * 单次探测结果。
 * 区分 absent 与 error 是「跳过死源」的前提：源站正常回了「没有这部」不该触发熔断，
 * 只有超时/连不上这类失败才算源不可用。
 */
type ProbeOutcome = 'found' | 'absent' | 'error';

/** 单个源上的单次探测；任何异常都归为 error，不向上抛 */
async function probeOnSource(source: SourceConfig, title: string, signal?: AbortSignal): Promise<ProbeOutcome> {
  try {
    const base = source.url.replace(/\/+$/, '');
    const url = `${base}?ac=videolist&wd=${encodeURIComponent(title)}&pg=1`;
    const res = await fetchUpstream(url, {
      timeoutMs: PROBE_TIMEOUT_MS,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        Accept: 'application/json',
      },
      signal,
    });
    if (!res.ok) return 'absent';
    return responseHasTitle(await res.json(), title) ? 'found' : 'absent';
  } catch {
    return 'error';
  }
}

/**
 * 基础校验：只保留 http(s) 源。
 *
 * 刻意**不做** SSRF 预检：probeOnSource 走的是 fetchUpstream，它内部已逐跳做
 * checkUpstreamAllowed（防 DNS rebinding / 重定向绕过）。在这里再预检一次不只是
 * 重复，还会把失效源的 DNS 超时（实测 11s）串行加进总耗时——
 * 一个坏源就能让整批「可看」检测多等十几秒。
 */
function filterUsableSources(sources: SourceConfig[]): SourceConfig[] {
  const seen = new Set<string>();
  const usable: SourceConfig[] = [];
  for (const source of sources) {
    const url = (source.url || '').trim();
    if (!/^https?:\/\//.test(url)) continue;
    const key = url.replace(/\/+$/, '');
    if (seen.has(key)) continue;
    seen.add(key);
    usable.push(source);
  }
  return usable;
}

/**
 * 批量判定：任一选定源搜到即算「可看」（用户可在任一源播放）。
 *
 * 遍历顺序是**按源分组**而不是按标题：同一源内并行探测多个标题，
 * 前一个源已命中的标题不再问后面的源。失效源只会在第一个标题上暴露，
 * 连续失败达到阈值即熔断，不会让每个标题都等一次超时。
 *
 * 返回的结论只包含**已确定**的标题：命中为 true；被至少一个正常源明确答复「没有」
 * 为 false。因源熔断或总时长超限而根本没问到的标题不出现在结果里，
 * 前端据此不渲染徽章——宁可不显示，也不把「没来得及查」说成「未收录」。
 */
export async function checkAvailability(
  titles: string[],
  sources: SourceConfig[],
  signal?: AbortSignal
): Promise<AvailabilityResult[]> {
  const unique = [...new Set(titles.map((t) => t.trim()).filter(Boolean))].slice(0, MAX_AVAILABILITY_TITLES);
  if (unique.length === 0) return [];

  const usable = filterUsableSources(sources);
  // 一个可用源都没有：全部视为未知，不返回 false 让前端误标「未收录」
  if (usable.length === 0) return [];

  const found = new Set<string>();
  /** 收到过正常答复（found/absent）的标题：只有这些才能断定「没有」 */
  const answered = new Set<string>();
  const pending = new Set(unique);
  const deadline = Date.now() + TOTAL_BUDGET_MS;

  for (const source of usable) {
    if (pending.size === 0 || signal?.aborted || Date.now() > deadline) break;

    const queue = [...pending];
    let cursor = 0;
    let errorStreak = 0;
    let dead = false;

    const worker = async () => {
      for (;;) {
        if (dead || signal?.aborted || Date.now() > deadline) return;
        const index = cursor++;
        const title = queue[index];
        if (title === undefined) return;
        // 前面的源已经命中：这个标题不必再问
        if (found.has(title)) continue;

        const outcome = await probeOnSource(source, title, signal);
        if (outcome === 'error') {
          errorStreak++;
          if (errorStreak >= DEAD_SOURCE_THRESHOLD) dead = true;
          continue;
        }
        // 正常答复：重置熔断计数，并记下这个标题确实被问过
        errorStreak = 0;
        answered.add(title);
        if (outcome === 'found') {
          found.add(title);
          pending.delete(title);
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
  }

  const results: AvailabilityResult[] = [];
  for (const title of unique) {
    if (found.has(title)) results.push({ title, available: true });
    else if (answered.has(title)) results.push({ title, available: false });
    // 未答复：不出结论（前端不渲染徽章）
  }
  return results;
}
