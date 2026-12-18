import { describe, expect, it } from 'vitest';
import { doubanSubjectToItem } from './douban';

describe('doubanSubjectToItem', () => {
  it('保留集数进度与「最近更新」标记（sort=time 才有的字段）', () => {
    const item = doubanSubjectToItem({
      id: 36678425,
      title: '新聊斋',
      cover: 'https://img3.doubanio.com/x.jpg',
      rate: '7.1',
      episodes_info: '更新至10集',
      is_new: true,
    });
    expect(item).toEqual({
      id: '36678425',
      title: '新聊斋',
      cover: 'https://img3.doubanio.com/x.jpg',
      rating: '7.1',
      isTv: true,
      episodesInfo: '更新至10集',
      isNew: true,
    });
  });

  it('sort=recommend 缺失这些字段时不出空徽章', () => {
    const item = doubanSubjectToItem({
      id: 1,
      title: '云初令',
      cover: 'c',
      rate: '8.4',
      episodes_info: '',
      is_new: false,
    });
    expect(item?.episodesInfo).toBeUndefined();
    expect(item?.isNew).toBe(false);
  });

  it('rating 为 0 或空串时不输出（豆瓣未评分）', () => {
    expect(doubanSubjectToItem({ id: 1, title: 'a', cover: 'c', rate: '0' })?.rating).toBeUndefined();
    expect(doubanSubjectToItem({ id: 1, title: 'a', cover: 'c', rate: '' })?.rating).toBeUndefined();
  });

  it('标题为空的脏数据丢弃', () => {
    expect(doubanSubjectToItem({ id: 1, title: '  ', cover: 'c', rate: '' })).toBeUndefined();
  });

  it('封面缺失时仍保留条目（交给前端占位图降级）', () => {
    expect(doubanSubjectToItem({ id: 2, title: 'b', cover: '', rate: '' })?.cover).toBe('');
  });
});
