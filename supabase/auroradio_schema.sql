-- 오로라디오 럭키드로우 무대 상태 (/admin/auroradio)
-- 명단·당첨 인원·축하 멘트·마지막 추첨 결과를 한 줄(id = 'main')에 둔다.
-- 어느 기기에서 로그인해도 같은 명단과 결과가 보이게 하기 위한 저장소다.
-- Supabase SQL Editor 에서 한 번 실행한다 (여러 번 실행해도 안전).

create table if not exists auroradio_state (
  id          text        primary key,
  roster_text text        not null default '',
  tiers       jsonb       not null default '[]'::jsonb,
  message     text        not null default '',
  last_result jsonb,
  updated_at  timestamptz not null default now()
);

-- RLS: 정책 없이 enable 만 → anon/authenticated 는 접근 불가, service_role 만 통과 (기존 테이블과 동일 정책)
alter table auroradio_state enable row level security;
