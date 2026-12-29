import type { APIRoute } from 'astro';
import { readEnv } from '@/lib/env';
import { createServerClient } from '@/lib/supabase';
import { StoreNotReadyError, loadStageState, parseStatePatch, saveStageState } from '@/lib/auroradio/state';

export const prerender = false;

const NO_STORE = { 'cache-control': 'no-store' };

function fail(tag: string, err: unknown): Response {
  if (err instanceof StoreNotReadyError) {
    return Response.json({ error: 'not_ready' }, { status: 503, headers: NO_STORE });
  }
  console.error(`[auroradio:state:${tag}]`, err);
  return Response.json({ error: (err as Error)?.message ?? 'failed' }, { status: 500, headers: NO_STORE });
}

/**
 * GET /api/admin/auroradio/state
 * 저장된 무대 상태(명단·당첨 인원·축하 멘트·마지막 추첨 결과). 아직 저장한 적이 없으면 state: null.
 * 테이블이 없으면 503 { error: "not_ready" } — supabase/auroradio_schema.sql 을 실행해야 한다.
 */
export const GET: APIRoute = async (ctx) => {
  try {
    const sb = createServerClient(readEnv(ctx));
    return Response.json({ state: await loadStageState(sb) }, { headers: NO_STORE });
  } catch (err) {
    return fail('get', err);
  }
};

/**
 * PUT /api/admin/auroradio/state
 * body: { rosterText?, tiers?, message?, lastResult? } — 보낸 항목만 덮어쓴다. lastResult: null 은 결과 지우기.
 */
export const PUT: APIRoute = async (ctx) => {
  let body: unknown;
  try {
    body = await ctx.request.json();
  } catch {
    return Response.json({ error: 'invalid json' }, { status: 400, headers: NO_STORE });
  }
  const parsed = parseStatePatch(body);
  if ('error' in parsed) return Response.json({ error: parsed.error }, { status: 400, headers: NO_STORE });

  try {
    const sb = createServerClient(readEnv(ctx));
    const updatedAt = await saveStageState(sb, parsed.patch);
    return Response.json({ ok: true, updatedAt }, { headers: NO_STORE });
  } catch (err) {
    return fail('put', err);
  }
};
