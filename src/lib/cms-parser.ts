import type { SearchResultItem, VideoDetail } from './types';

/**
 * Apple CMS（苹果CMS）资源站响应解析
 * 与旧版 js/api.js 逻辑对齐，迁移为纯函数以便单元测试。
 */

// 查询串/片段只接受 RFC 3986 合法字符：避免把后续 HTML 标签（</p>）、中文标点（，。）
// 或下一条 $https:// 链接吞进同一个地址。$ 在查询串里合法（签名 token 可能用到），
// 仅当它紧跟 http(s):// 时才视为下一条链接的起始。' 与外层一致地排除。
const M3U8_QUERY_CHAR = String.raw`(?:[A-Za-z0-9\-._~!&*+,;=:@/?%#\[\]()]|\$(?!https?:\/\/))`;
const M3U8_QUERY = String.raw`(?:[?#]${M3U8_QUERY_CHAR}+)?`;
const M3U8_PATTERN = new RegExp(String.raw`\$https?:\/\/[^"'\s]+?\.m3u8${M3U8_QUERY}`, 'g');

const UA_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  Accept: 'application/json',
};

export function cmsRequestHeaders(): Record<string, string> {
  return { ...UA_HEADERS };
}

/** 搜索响应 → 统一结果列表 */
export function parseSearchList(
  data: unknown,
  source: { key: string; name: string; url: string; isAdult?: boolean }
): SearchResultItem[] {
  if (!data || typeof data !== 'object') throw new Error('API返回的数据格式无效');
  const list = (data as { list?: unknown }).list;
  // 部分源站无结果时返回 list: null（而非 []），视为空结果而非格式错误
  if (list !== null && list !== undefined && !Array.isArray(list)) {
    throw new Error('API返回的数据格式无效');
  }
  return (Array.isArray(list) ? list : []).map((item) => {
    const vod = item as Record<string, unknown>;
    return {
      sourceKey: source.key,
      sourceName: source.name,
      vodId: String(vod.vod_id ?? ''),
      name: String(vod.vod_name ?? ''),
      pic: typeof vod.vod_pic === 'string' ? vod.vod_pic : undefined,
      typeName: typeof vod.type_name === 'string' ? vod.type_name : undefined,
      year: typeof vod.vod_year === 'string' ? vod.vod_year : undefined,
      area: typeof vod.vod_area === 'string' ? vod.vod_area : undefined,
      remarks: typeof vod.vod_remarks === 'string' ? vod.vod_remarks : undefined,
      sourceUrl: source.url,
      isAdult: source.isAdult,
    };
  });
}

/**
 * 从 vod_play_url 中提取分集地址：格式 源1$$$源2，集1$URL1#集2$URL2。
 *
 * 逐线路取地址后**优先返回含 .m3u8 的线路**：部分源站（量子/非凡类）第一条
 * 线路是中转页/落地页，只有后续线路才是可直接播放的 m3u8，取首组会出现
 * 「搜索有结果、播放无线路数据」；两条线路都没有 m3u8 时回退第一条。
 */
export function extractEpisodesFromPlayUrl(playUrl: string): string[] {
  if (!playUrl) return [];
  const groups = playUrl
    .split('$$$')
    .map((group) =>
      group
        .split('#')
        .map((ep) => {
          const parts = ep.split('$');
          return parts.length > 1 ? parts[1] : '';
        })
        .filter((url) => url.startsWith('http://') || url.startsWith('https://'))
    )
    .filter((eps) => eps.length > 0);
  if (groups.length === 0) return [];
  return groups.find((eps) => eps.some((url) => url.includes('.m3u8'))) ?? groups[0];
}

/** 从简介文本中兜底提取 m3u8 链接 */
export function extractM3u8FromText(text: string): string[] {
  if (!text) return [];
  const matches = text.match(M3U8_PATTERN) || [];
  // 去掉前缀 $ 和「#第2集」这类分隔符留下的空 # / ?
  return matches.map((link) => link.replace(/^\$/, '').replace(/[?#]+$/, ''));
}

/** 详情 JSON 响应 → 统一详情 */
export function parseDetail(
  data: unknown,
  source: { key: string; name: string; url: string }
): VideoDetail {
  const d = data as { list?: Record<string, unknown>[] };
  if (!d || !Array.isArray(d.list) || d.list.length === 0) {
    throw new Error('获取到的详情内容无效');
  }
  const vod = d.list[0];
  let episodes = extractEpisodesFromPlayUrl(String(vod.vod_play_url ?? ''));
  if (episodes.length === 0) {
    episodes = extractM3u8FromText(String(vod.vod_content ?? ''));
  }
  return {
    episodes,
    videoInfo: {
      title: str(vod.vod_name),
      cover: str(vod.vod_pic),
      desc: cleanDescription(vod.vod_content),
      typeName: str(vod.type_name),
      year: str(vod.vod_year),
      area: str(vod.vod_area),
      director: str(vod.vod_director),
      actor: str(vod.vod_actor),
      remarks: str(vod.vod_remarks),
      sourceKey: source.key,
      sourceName: source.name,
      sourceUrl: source.url,
    },
  };
}

function str(v: unknown): string | undefined {
  const s = typeof v === 'string' ? v.trim() : '';
  return s || undefined;
}

/**
 * 清洗采集站简介里的 HTML/实体，并合并多余空白。
 *
 * `vod_content` 由各站自由填写，实测大量条目直接塞了富文本：
 * `<p>…</p><br/>　　下一段`（cj.lziapi.com 20 条里 19 条如此）。
 * 原样显示会在界面上露出标签，因此先做最小可用的转换：
 * - `<br>` / `</p>` 视为换行（否则整段会挤成一行，丢掉分段）
 * - 其余标签直接剥掉
 * - 还原常见 HTML 实体（`&nbsp;` `&amp;` 等）
 * - 全角空格与连续空白合并，去掉段首段尾空白与空行
 */
export function cleanDescription(raw: unknown): string | undefined {
  const text = typeof raw === 'string' ? raw : '';
  if (!text.trim()) return undefined;
  const converted = text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h[1-6]|tr)\s*>/gi, '\n')
    // 行内标签留一个空格：`简介<b>内容</b>` 直接剥掉会粘成「简介内容」，
    // 而源站本意是两个词。块级标签上面已转成换行，这里只剩行内标签。
    .replace(/<[^>]+>/g, ' ')
    // 常见实体：数字实体与命名实体各处理一批，避免把「&#39;」这类残留原样显示
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
  const lines = converted
    // 全角空格与制表符归为普通空格，段首缩进在网页排版里没有意义
    .replace(/[\u3000\t]+/g, ' ')
    .split('\n')
    .map((line) => line.replace(/[ ]{2,}/g, ' ').trim())
    .filter(Boolean);
  const result = lines.join('\n').trim();
  return result || undefined;
}

/**
 * 部分源的列表接口不返回播放地址，需要爬详情页 HTML 提取 m3u8。
 * 与旧版 handleSpecialSourceDetail 对齐。
 */
export function parseDetailPageHtml(
  html: string,
  source: { key: string; name: string; url: string }
): VideoDetail {
  // 先尝试通用模式，再尝试非凡影视的日期哈希特征路径
  let matches = html.match(new RegExp(String.raw`\$(https?:\/\/[^"'\s]+?\.m3u8${M3U8_QUERY})`, 'g')) || [];
  if (matches.length === 0) {
    matches = html.match(/\$(https?:\/\/[^"'\s]+?\/\d{8}\/\d+_[a-f0-9]+\/index\.m3u8)/g) || [];
  }
  // 去重并清理尾缀
  const episodes = [...new Set(matches)].map((link) => {
    let u = link.substring(1);
    const parenIndex = u.indexOf('(');
    if (parenIndex > 0) u = u.substring(0, parenIndex);
    // 「#第2集」这类分隔符可能只留下一个空 # / ?
    return u.replace(/[?#]+$/, '');
  });

  const titleMatch = html.match(/<h1[^>]*>([^<]+)<\/h1>/);
  const descMatch = html.match(/<div[^>]*class=["']sketch["'][^>]*>([\s\S]*?)<\/div>/);

  return {
    episodes,
    videoInfo: {
      title: titleMatch ? titleMatch[1].trim() : undefined,
      desc: descMatch ? cleanDescription(descMatch[1]) : undefined,
      sourceKey: source.key,
      sourceName: source.name,
      sourceUrl: source.url,
    },
  };
}

/** 敏感分类过滤（成人内容过滤，关键词与旧版保持一致） */
const ADULT_KEYWORDS = [
  '伦理片', '福利', '倫理片', '福利片', '日本伦理', '日本福利', '日本福利片', '日本伦理片', '擦边短剧', '擦边', '韩国伦理','里番动漫', '门事件', '萝莉少女', '制服诱惑', '国产传媒',
  'cosplay', '黑丝诱惑', '无码', '日本无码', '有码', '日本有码', 'SWAG',
  '网红主播', '色情片', '同性片', '福利视频', '无码高清', '有码高清', '91视频', '自拍偷拍', 'mini传媒', '福利片',
];

export function isAdultContent(typeName: string | undefined): boolean {
  if (!typeName) return false;
  return ADULT_KEYWORDS.some((k) => typeName.includes(k));
}

export function filterAdultResults<T extends { typeName?: string }>(items: T[], enabled: boolean): T[] {
  if (!enabled) return items;
  return items.filter((item) => !isAdultContent(item.typeName));
}

/**
 * 归一化标题/关键词：去空白、标点与符号，转小写。
 * 用于跨标点差异匹配（源站存「摔跤吧!爸爸」而用户搜「摔跤吧！爸爸」）。
 */
export function normalizeTitle(s: string): string {
  return s.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

/**
 * 仅将独立数字或明确的「第 N 季」后缀作为季数别名。
 *
 * `bareNeedsSpace` 区分两侧：
 * - 查询侧传 false：用户习惯直接输入「庆余年2」，数字前没有空格也得认成季数
 * - 标题侧保持 true：必须有空格，避免把片名自带的数字（「电影2」）误判成第二季
 */
function parseSeasonSuffix(
  title: string,
  allowAnnotations = false,
  bareNeedsSpace = true
): { base: string; season: number; explicit: boolean } | undefined {
  // 标题侧允许「第二季」后跟任意附注：粤语、预告片、【影视解说】、无分隔符的「第二季粤语」都算
  const explicitPattern = allowAnnotations
    ? /^(.*?)\s*第\s*([1-9]\d?|[一二两三四五六七八九十]{1,3})\s*季.*$/u
    : /^(.*?)\s*第\s*([1-9]\d?|[一二两三四五六七八九十]{1,3})\s*季$/u;
  const explicit = title.trim().match(explicitPattern);
  const bare = title.trim().match(bareNeedsSpace ? /^(.*?)\s+([1-9]\d?)$/u : /^(.*?)\s*([1-9]\d?)$/u);
  const match = explicit ?? bare;
  if (!match || !normalizeTitle(match[1])) return undefined;
  const value = match[2];
  const digits = '零一二三四五六七八九';
  let season = Number(value);
  if (!Number.isFinite(season)) {
    const chinese = value.replace('两', '二');
    if (/^[一二三四五六七八九]$/u.test(chinese)) {
      season = digits.indexOf(chinese);
    } else if (/^[一二三四五六七八九]?十[一二三四五六七八九]?$/u.test(chinese)) {
      const [tens, units] = chinese.split('十');
      season = (tens ? digits.indexOf(tens) : 1) * 10 + (units ? digits.indexOf(units) : 0);
    }
  }
  if (!Number.isFinite(season)) return undefined;
  return { base: match[1], season, explicit: Boolean(explicit) };
}

/** 是否为 CJK 统一表意文字（决定关键词边界按「词」还是按「字」看） */
function isCjk(ch: string): boolean {
  return /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u.test(ch);
}

/**
 * 关键词之后允许**直接**跟随的 CJK 片段：品类/续作/版本类通用后缀。
 *
 * 中文没有词边界。同一个「关键词紧贴汉字」的形态，既可能是合理的结果
 * （「可疑」→「可疑片」是用户只记得半个片名），也可能是噪音
 * （「金哲」→「…（金哲豪）」，命中球赛里另一个人的名字）。
 * 二者在字符串上无法区分，因此不按「长度」判断，改看**跟随的是不是通用后缀**：
 * 是品类词（片/剧/电影/动漫…）、续作标记（之…/第二季）、衍生形态（…版）就放行，
 * 否则视为更长的人名或无关词，不算命中。
 *
 * 归一化会先剥掉标点，所以 `【影视解说】`、`[电影解说]` 到这里已是 `影视解说`
 * `电影解说`，按无边界前缀匹配即可。
 */
const CJK_CONTINUATION =
  /^(?:[之片剧版篇传记]|第\s*[0-9一二三四五六七八九十百]+\s*[季集期]|电影|动漫|动画|电视剧|综艺|纪录|记录|解说|影视|花絮|预告|特辑|彩蛋|幕后|国语|粤语|英语|日语|韩语|粤配|国配|高清|超清|蓝光|完整|未删减|中字|字幕|合集|全集|篇|季)/u;

/**
 * 关键词是否在标题中构成独立命中。
 *
 * 两条边界规则：
 * - 数字：必须完整命中，避免「第 2 季」误匹配 12 或 20（既有行为）；
 * - 中文：关键词首/尾是汉字时，紧邻的汉字意味着这是一个更长的词
 *   （「金哲」≠「金哲豪」、「金刚」≠「金刚狼」），除非跟的是通用后缀。
 */
function includesKeyword(title: string, keyword: string): boolean {
  if (!title || !keyword) return false;
  const headCjk = isCjk(keyword[0] ?? '');
  const tailCjk = isCjk(keyword[keyword.length - 1] ?? '');
  let index = title.indexOf(keyword);
  while (index >= 0) {
    const before = title[index - 1] ?? '';
    const after = title[index + keyword.length] ?? '';
    const digitOk =
      (!/^\d/u.test(keyword) || !/\d/u.test(before)) &&
      (!/\d$/u.test(keyword) || !/\d/u.test(after));
    const leftOk = !(headCjk && isCjk(before));
    const rightOk =
      !(tailCjk && isCjk(after)) ||
      CJK_CONTINUATION.test(title.slice(index + keyword.length));
    if (digitOk && leftOk && rightOk) return true;
    index = title.indexOf(keyword, index + 1);
  }
  return false;
}

/**
 * 关键词只解析一次。
 * filterRelevantResults 会对同一个查询过滤几百上千条结果，
 * 关键词的归一化、季数解析、分词结果对每条都相同，没必要重复算。
 */
interface PreparedQuery {
  normalized: string;
  season?: { base: string; season: number; explicit: boolean };
  tokens: string[];
}

function prepareQuery(wd: string): PreparedQuery | undefined {
  const normalized = normalizeTitle(wd);
  if (!normalized) return undefined;
  return {
    normalized,
    // 查询侧允许「庆余年2」这种无空格写法
    season: parseSeasonSuffix(wd, false, false),
    tokens: wd.trim().split(/\s+/).map(normalizeTitle).filter(Boolean),
  };
}

function matchesPrepared(nName: string, query: PreparedQuery): boolean {
  if (includesKeyword(nName, query.normalized)) return true;
  return query.tokens.length > 1 && query.tokens.every((token) => includesKeyword(nName, token));
}

function isRelevantPrepared(name: string, query: PreparedQuery): boolean {
  const nName = normalizeTitle(name);
  if (!nName) return false;
  const titleSeason = parseSeasonSuffix(name, true);
  if (query.season && titleSeason) {
    if (query.season.season !== titleSeason.season) return false;
    if (query.season.explicit || titleSeason.explicit) {
      const baseQuery = prepareQuery(query.season.base);
      if (baseQuery) return matchesPrepared(normalizeTitle(titleSeason.base), baseQuery);
    }
  }
  return matchesPrepared(nName, query);
}

/**
 * 相关性判断：结果标题是否真的命中了搜索词。
 * 部分采集站会做分词/OR 模糊搜索（搜「摔跤吧！爸爸」返回一堆「爸爸XXX」），
 * 逐条校验后只保留真正相关的结果。
 *
 * 规则：忽略标点和大小写，多词查询要求每个词都命中；
 * 独立的末尾数字也可匹配明确的中文季数后缀（「庆余年2」≈「庆余年 第二季」），
 * 标题内部的数字与四位年份不作为季数别名。
 */
export function isRelevant(name: string, wd: string): boolean {
  const query = prepareQuery(wd);
  if (!query) return true;
  return isRelevantPrepared(name, query);
}

/**
 * 结果相关性过滤：丢弃与关键词无关的条目。
 *
 * 不做「过滤后为空就回退原列表」：部分采集站查不到时会返回默认全量目录
 * （体育、新闻等），回退会让搜索结果被完全无关的条目淹没。
 * 宁可这一源暂时没有结果，也不把目录页当成搜索结果展示。
 */
export function filterRelevantResults<T extends { name?: string }>(items: T[], wd: string): T[] {
  const query = prepareQuery(wd);
  if (!query) return items;
  return items.filter((item) => isRelevantPrepared(item.name || '', query));
}
