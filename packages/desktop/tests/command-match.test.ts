import { describe, expect, it } from 'vitest';
import { rankCommandMatches, scoreCommandMatch } from '../src/renderer/command-match.js';

describe('命令面板匹配打分', () => {
  it('分层优先级：全等 < 前缀 < 词首 < 子串 < 子序列', () => {
    const query = 'model';
    expect(scoreCommandMatch({ label: 'model' }, query)).toBe(0);
    expect(scoreCommandMatch({ label: 'model picker' }, query)).toBe(10);
    expect(scoreCommandMatch({ label: 'default model' }, query)).toBe(20);
    expect(scoreCommandMatch({ label: 'remodel' }, query)).toBe(30);
    const scattered = scoreCommandMatch({ label: 'm-o-d-e-l' }, query);
    expect(scattered).not.toBeNull();
    expect(scattered!).toBeGreaterThanOrEqual(40);
    expect(scoreCommandMatch({ label: 'session' }, query)).toBeNull();
  });

  it('label 命中永远优先于仅 keywords 命中', () => {
    const labelHit = scoreCommandMatch({ label: '模型设置' }, '模型');
    const keywordHit = scoreCommandMatch({ label: '打开设置', keywords: '模型' }, '模型');
    expect(labelHit).not.toBeNull();
    expect(keywordHit).not.toBeNull();
    expect(labelHit!).toBeLessThan(keywordHit!);
  });

  it('多词查询允许跨字段乱序命中，任一词落空即淘汰', () => {
    const fields = { label: '新建对话', keywords: 'new chat launchpad 新建对话' };
    expect(scoreCommandMatch(fields, 'chat new')).not.toBeNull();
    expect(scoreCommandMatch(fields, 'chat missing')).toBeNull();
  });

  it('中文按字符比较：前缀命中排在子串命中之前', () => {
    const prefix = scoreCommandMatch({ label: '设置常规' }, '设置');
    const substring = scoreCommandMatch({ label: '打开设置：常规' }, '设置');
    expect(prefix).not.toBeNull();
    expect(substring).not.toBeNull();
    expect(prefix!).toBeLessThan(substring!);
  });
});

describe('命令面板过滤排序', () => {
  const items = [
    { id: 'weak', label: 'Remodel Session' },
    { id: 'strong', label: 'Model Settings' },
    { id: 'keyword', label: '打开设置', keywords: '模型' },
    { id: 'none', label: '会话归档' },
  ];

  it('按分值重排并剔除无命中条目，同分保持原序', () => {
    const ranked = rankCommandMatches(items, 'model').map((item) => item.id);
    expect(ranked).toEqual(['strong', 'weak']);
  });

  it('服务端已筛条目无本地命中时保留并垫底', () => {
    const withRemote = [...items, { id: 'remote', label: '语义命中的会话', prefiltered: true }];
    const ranked = rankCommandMatches(withRemote, 'model').map((item) => item.id);
    expect(ranked).toEqual(['strong', 'weak', 'remote']);
  });

  it('空查询原样返回，不改变分组顺序', () => {
    const ranked = rankCommandMatches(items, '   ');
    expect(ranked.map((item) => item.id)).toEqual(items.map((item) => item.id));
  });
});
