import { describe, expect, it } from 'vitest';
import { responseHasTitle, titleMatches } from './availability';
describe('titleMatches', () => {
  it('忽略标点与大小写差异后相等即命中', () => {
    expect(titleMatches('摔跤吧！爸爸', '摔跤吧!爸爸')).toBe(true);
    expect(titleMatches('Run Together', 'run together')).toBe(true);
    expect(titleMatches('新聊斋', '新聊斋')).toBe(true);
  });

  it('源站标题以目标标题开头且只是加短后缀，视为同一部', () => {
    // 实测：搜「雪中悍刀行」采集站返回「雪中悍刀行动画」
    expect(titleMatches('雪中悍刀行动画', '雪中悍刀行')).toBe(true);
    expect(titleMatches('新聊斋2026', '新聊斋')).toBe(true);
  });

  it('后缀过长时不认：避免把「同名 + 一大串」的衍生作算作同一部', () => {
    expect(titleMatches('雪中悍刀行特别版幕后全纪录', '雪中悍刀行')).toBe(false);
  });

  it('目标标题比源站标题更长时不反向放行', () => {
    // 豆瓣是「某某 第二季」而源站只有「某某」：不能算同一部，否则整季都标可看
    expect(titleMatches('新聊斋', '新聊斋 第二季')).toBe(false);
  });

  it('完全不相关或空值一律不命中', () => {
    expect(titleMatches('第二十条', '周处除三害')).toBe(false);
    expect(titleMatches('', '新聊斋')).toBe(false);
    expect(titleMatches('新聊斋', '')).toBe(false);
    expect(titleMatches('，。！', '新聊斋')).toBe(false);
  });
});

describe('responseHasTitle', () => {
  it('列表中任一条命中即返回 true', () => {
    expect(
      responseHasTitle(
        { list: [{ vod_name: '无关片' }, { vod_name: '隐瞒之事' }] },
        '隐瞒之事'
      )
    ).toBe(true);
  });

  it('采集站忽略关键词返回整页目录时不会被误判', () => {
    expect(
      responseHasTitle(
        { list: [{ vod_name: '体育赛事集锦' }, { vod_name: '新闻联播' }] },
        '第二十条'
      )
    ).toBe(false);
  });

  it('list 缺失 / null / 非数组时返回 false 而不抛错', () => {
    expect(responseHasTitle({ list: null }, 'x')).toBe(false);
    expect(responseHasTitle({}, 'x')).toBe(false);
    expect(responseHasTitle(null, 'x')).toBe(false);
    expect(responseHasTitle({ list: 'nope' }, 'x')).toBe(false);
  });

  it('vod_name 非字符串的条目被跳过', () => {
    expect(responseHasTitle({ list: [{ vod_name: 123 }, { vod_name: null }] }, '123')).toBe(false);
  });
});

// —— checkAvailability：熔断与「未知 vs 未收录」 ——

import { beforeEach, vi } from 'vitest';

const fetchUpstreamMock = vi.fn();

vi.mock('./fetch-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./fetch-utils')>();
  return { ...actual, fetchUpstream: (...args: unknown[]) => fetchUpstreamMock(...args) };
});

const { checkAvailability } = await import('./availability');

const source = (key: string, url: string) => ({ key, name: key, url });

/** 造一个采集站响应：命中 title 时返回它，否则返回无关条目 */
function respondWith(list: string[]) {
  return { ok: true, json: async () => ({ list: list.map((n) => ({ vod_name: n })) }) };
}

beforeEach(() => {
  fetchUpstreamMock.mockReset();
});

describe('checkAvailability 结论三态', () => {
  it('搜到即为可看；明确搜不到才标未收录', async () => {
    fetchUpstreamMock.mockImplementation(async (url: string) =>
      url.includes(encodeURIComponent('有的片')) ? respondWith(['有的片']) : respondWith(['无关片'])
    );
    const results = await checkAvailability(['有的片', '没有的片'], [source('a', 'https://a.com/api')]);
    expect(results).toEqual([
      { title: '有的片', available: true },
      { title: '没有的片', available: false },
    ]);
  });

  it('源连续失败（超时/连不上）时熔断，未问到的标题不给结论而不是误标未收录', async () => {
    fetchUpstreamMock.mockRejectedValue(new Error('timeout'));
    const many = Array.from({ length: 20 }, (_, i) => `剧${i}`);
    const results = await checkAvailability(many, [source('dead', 'https://dead.example/api')]);
    // 熔断后不再逐条白等超时：结论应为空，让前端不渲染徽章
    expect(results).toEqual([]);
    // 熔断生效：20 个标题不会全部各打一次（并发 4 时最多几个在途请求就已触发熔断）
    expect(fetchUpstreamMock.mock.calls.length).toBeLessThan(many.length);
  });

  it('源正常答复「没有」不触发熔断，其余标题仍继续检查', async () => {
    fetchUpstreamMock.mockResolvedValue(respondWith(['无关片']));
    const results = await checkAvailability(['甲', '乙', '丙'], [source('ok', 'https://ok.example/api')]);
    expect(results).toHaveLength(3);
    expect(results.every((r) => !r.available)).toBe(true);
  });

  it('任一源命中即算可看，后续源不再重复问这个标题', async () => {
    let calls = 0;
    fetchUpstreamMock.mockImplementation(async (url: string) => {
      calls++;
      return url.includes('a.example') ? respondWith(['某剧']) : respondWith(['无关片']);
    });
    const results = await checkAvailability(
      ['某剧'],
      [source('a', 'https://a.example/api'), source('b', 'https://b.example/api')]
    );
    expect(results).toEqual([{ title: '某剧', available: true }]);
    expect(calls).toBe(1);
  });

  it('所有源都非法时返回空结论，不误标未收录', async () => {
    fetchUpstreamMock.mockResolvedValue(respondWith([]));
    const results = await checkAvailability(['某剧'], [source('x', 'ftp://bad')]);
    expect(results).toEqual([]);
    expect(fetchUpstreamMock).not.toHaveBeenCalled();
  });

  it('重复标题与空标题先去重', async () => {
    fetchUpstreamMock.mockResolvedValue(respondWith(['某剧']));
    const results = await checkAvailability(['某剧', '某剧', '  '], [source('a', 'https://a.example/api')]);
    expect(results).toEqual([{ title: '某剧', available: true }]);
    expect(fetchUpstreamMock).toHaveBeenCalledTimes(1);
  });
});
