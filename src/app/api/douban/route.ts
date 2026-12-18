import { NextResponse } from 'next/server';
import { fetchDoubanRecommend } from '@/lib/douban';
import type { DoubanSort } from '@/lib/types';

export const runtime = 'nodejs';

/**
 * 豆瓣推荐：服务端直连 + 缓存，替代旧版浏览器经公共 CORS 代理的方案。
 *
 * sort=recommend（默认）评分覆盖高；sort=time 近期更新覆盖高
 * （带 episodes_info / is_new），由用户「首页推荐排序」设置决定。
 * 豆瓣实测只有这两种排序可用：sort=top 返回空数组。
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const type = url.searchParams.get('type') === 'tv' ? 'tv' : 'movie';
  const tag = (url.searchParams.get('tag') || '热门').slice(0, 20);
  const pageStart = Math.max(0, parseInt(url.searchParams.get('pageStart') || '0', 10) || 0);
  const pageSize = Math.min(50, Math.max(1, parseInt(url.searchParams.get('pageSize') || '25', 10) || 25));
  const sort: DoubanSort = url.searchParams.get('sort') === 'time' ? 'time' : 'recommend';

  try {
    const items = await fetchDoubanRecommend(type, tag, pageStart, pageSize, sort);
    return NextResponse.json({ items });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : '豆瓣推荐获取失败' },
      { status: 502 }
    );
  }
}
