import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { checkLiveUrlAllowed } from './ssrf';
import { fetchUpstream } from './fetch-utils';

/**
 * 直播路径的 DNS rebinding 回归：预检解析失败时按现有语义放过，
 * 但连接时若解析到私网，只有 LIVE_ALLOW_PRIVATE=1 才能建立连接。
 */
const REBIND_HOST = 'rebind.invalid';
const SECRET = 'INTERNAL-SECRET-FROM-127.0.0.1';

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address?: unknown,
  family?: number
) => void;

vi.mock('node:dns', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const lookup = ((_hostname: string, options: unknown, callback?: LookupCallback) => {
    const cb = (typeof options === 'function' ? options : callback) as LookupCallback;
    cb(null, [{ address: '127.0.0.1', family: 4 }]);
  }) as unknown as typeof import('node:dns').lookup;
  return { ...actual, lookup, default: { ...(actual.default as object), lookup } };
});

vi.mock('node:dns/promises', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const lookup = () =>
    Promise.reject(Object.assign(new Error(`getaddrinfo ENOTFOUND ${REBIND_HOST}`), { code: 'ENOTFOUND' }));
  return { ...actual, lookup, default: { ...(actual.default as object), lookup } };
});

async function rejection(promise: Promise<unknown>): Promise<Error> {
  return promise.then(
    () => {
      throw new Error('预期请求被拒绝，但请求成功');
    },
    (err: unknown) => err as Error
  );
}

describe('直播口径连接层 SSRF 防护', () => {
  let server: http.Server;
  let url: string;

  beforeEach(async () => {
    delete process.env.LIVE_ALLOW_PRIVATE;
    server = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end(SECRET);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    url = `http://${REBIND_HOST}:${addr.port}/live.m3u8`;
  });

  afterEach(async () => {
    delete process.env.LIVE_ALLOW_PRIVATE;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('预检解析失败时按现有策略放行，确保后续断言覆盖连接层', async () => {
    await expect(checkLiveUrlAllowed(url)).resolves.toEqual({ ok: true });
  });

  it('开关关闭时，默认安全跳转路径在连接层拒绝解析到回环地址的直播源', async () => {
    const err = await rejection(fetchUpstream(url, { timeoutMs: 5000, retries: 0, allowPrivate: true }));
    expect(err.message).toContain('连接目标被拒绝: 目标地址解析到私有/保留网络 (127.0.0.1)');
  });

  it('safeRedirects:false 时连接层仍拒绝解析到回环地址的直播源', async () => {
    await expect(
      fetchUpstream(url, { timeoutMs: 5000, retries: 0, allowPrivate: true, safeRedirects: false })
    ).rejects.toThrow(/连接目标被拒绝: 目标地址解析到私有\/保留网络 \(127\.0\.0\.1\)/);
  });

  it('显式开启开关后允许自建内网 IPTV', async () => {
    process.env.LIVE_ALLOW_PRIVATE = '1';
    const res = await fetchUpstream(url, { timeoutMs: 5000, retries: 0, allowPrivate: true });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(SECRET);
  });

  it('开关不放宽点播口径的连接层校验', async () => {
    process.env.LIVE_ALLOW_PRIVATE = '1';
    await expect(fetchUpstream(url, { timeoutMs: 5000, retries: 0 })).rejects.toThrow(
      /连接目标被拒绝: 目标地址解析到私有\/保留网络 \(127\.0\.0\.1\)/
    );
  });
});
