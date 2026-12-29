/**
 * 오로라디오 럭키드로우 — 브라우저에서 서버 저장소(/api/admin/auroradio/state)를 부르는 얇은 래퍼.
 * 실패를 예외 대신 종류로 돌려준다: 무대는 서버가 안 되어도 브라우저 저장만으로 계속 돌아가야 한다.
 */
import type { StageState, StatePatch } from './state';

export type RemoteFailure = 'not_ready' | 'auth' | 'error';
export type PullResult = { kind: 'ok'; state: StageState | null } | { kind: RemoteFailure };
export type PushResult = 'ok' | RemoteFailure;

const TIMEOUT_MS = 8000;

async function classify(res: Response): Promise<RemoteFailure> {
  if (res.status === 401 || res.status === 403) return 'auth';
  if (res.status === 503) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    if (body?.error === 'not_ready') return 'not_ready';
  }
  return 'error';
}

export async function pullState(endpoint: string): Promise<PullResult> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(endpoint, { cache: 'no-store', credentials: 'same-origin', signal: ctrl.signal });
    if (!res.ok) return { kind: await classify(res) };
    const body = (await res.json()) as { state?: StageState | null };
    return { kind: 'ok', state: body.state ?? null };
  } catch {
    return { kind: 'error' };
  } finally {
    window.clearTimeout(timer);
  }
}

/** keepalive: 페이지를 떠나는 순간에도 요청이 끝까지 가도록 한다 (본문 64KB 이하일 때만 브라우저가 받아 준다). */
export async function pushState(endpoint: string, patch: StatePatch, opts: { keepalive?: boolean } = {}): Promise<PushResult> {
  const ctrl = new AbortController();
  const timer = opts.keepalive ? 0 : window.setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(endpoint, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
      credentials: 'same-origin',
      keepalive: opts.keepalive,
      signal: opts.keepalive ? undefined : ctrl.signal,
    });
    return res.ok ? 'ok' : await classify(res);
  } catch {
    return 'error';
  } finally {
    if (timer) window.clearTimeout(timer);
  }
}
