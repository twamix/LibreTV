import { NextResponse } from 'next/server';
import { MAX_AVAILABILITY_TITLES, checkAvailability } from '@/lib/availability';
import type { SourceConfig } from '@/lib/types';

export const runtime = 'nodejs';

interface AvailabilityBody {
  titles?: unknown;
  sources?: unknown;
}

/** 与 /api/search 一致的源配置校验：只要 key 与可解析的 url */
function parseSources(raw: unknown): SourceConfig[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((s): s is SourceConfig => {
      if (!s || typeof s !== 'object') return false;
      const o = s as Record<string, unknown>;
      return typeof o.key === 'string' && typeof o.url === 'string' && /^https?:\/\//.test(o.url);
    })
    .slice(0, 50);
}

/**
 * 批量「可看」检测：豆瓣推荐的标题能否在用户已选点播源里搜到。
 *
 * 属**浏览**功能（与搜索/详情同侧），不加设置密码守卫——否则未登录访客
 * 的推荐区会永远显示不出「可看」标记。
 * 服务端并发受限（见 availability.ts），单批标题数也封顶，避免被刷成探测放大器。
 */
export async function POST(req: Request) {
  let body: AvailabilityBody;
  try {
    body = (await req.json()) as AvailabilityBody;
  } catch {
    return NextResponse.json({ error: '请求格式错误' }, { status: 400 });
  }

  const titles = Array.isArray(body.titles)
    ? body.titles
        .filter((t): t is string => typeof t === 'string')
        .map((t) => t.trim().slice(0, 100))
        .filter(Boolean)
    : [];
  if (titles.length === 0) {
    return NextResponse.json({ error: '请提供待检测的标题' }, { status: 400 });
  }
  if (titles.length > MAX_AVAILABILITY_TITLES) {
    return NextResponse.json(
      { error: `单次最多检测 ${MAX_AVAILABILITY_TITLES} 个标题` },
      { status: 400 }
    );
  }

  const sources = parseSources(body.sources);
  if (sources.length === 0) {
    return NextResponse.json({ error: '请至少选择一个点播源' }, { status: 400 });
  }

  try {
    const results = await checkAvailability(titles, sources, req.signal);
    return NextResponse.json({ results });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : '可看性检测失败' },
      { status: 502 }
    );
  }
}
