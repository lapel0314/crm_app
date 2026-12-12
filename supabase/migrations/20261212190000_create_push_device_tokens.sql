-- 안드로이드 푸시(FCM) 기기 토큰 저장소.
-- 앱이 로그인 계정에 묶어 토큰을 등록하고, morning-report-push 함수가
-- service role로 전체 토큰을 읽어 아침 보고 푸시를 보낸다.
-- 설정 순서는 docs/android-push-notifications.md 참고.

create table if not exists public.push_device_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  token text not null unique,
  platform text not null default 'android',
  role text,
  store text,
  app_version text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists push_device_tokens_user_id_idx
  on public.push_device_tokens (user_id);

alter table public.push_device_tokens enable row level security;

-- 2026-10-30부터 public 스키마 신규 테이블은 명시적 GRANT가 필요하다.
grant select, insert, update, delete on public.push_device_tokens to authenticated;
grant select, insert, update, delete on public.push_device_tokens to service_role;

-- 본인 토큰 행만 읽고 쓸 수 있다. 발송 함수는 service role이라 RLS를 우회한다.
drop policy if exists push_device_tokens_own_select on public.push_device_tokens;
create policy push_device_tokens_own_select on public.push_device_tokens
  for select
  to authenticated
  using (user_id = auth.uid());

drop policy if exists push_device_tokens_own_insert on public.push_device_tokens;
create policy push_device_tokens_own_insert on public.push_device_tokens
  for insert
  to authenticated
  with check (user_id = auth.uid());

drop policy if exists push_device_tokens_own_update on public.push_device_tokens;
create policy push_device_tokens_own_update on public.push_device_tokens
  for update
  to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

drop policy if exists push_device_tokens_own_delete on public.push_device_tokens;
create policy push_device_tokens_own_delete on public.push_device_tokens
  for delete
  to authenticated
  using (user_id = auth.uid());
