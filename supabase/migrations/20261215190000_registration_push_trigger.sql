-- 고객 등록 완료 시 안드로이드 푸시 발송 트리거.
--
-- customers / wired_members / pre_reservations에 행이 들어가는 순간
-- registration-push Edge Function을 호출해 등록 건마다 푸시를 보낸다.
-- 등록 경로(단축어 자동 등록, 수동 등록 등)와 무관하게 동작한다.
--
-- 전제: Vault에 이름 'kakao_crm_autoreg_secret'으로
-- KAKAO_CRM_AUTOREG_SECRET과 같은 값이 저장돼 있어야 한다.
-- 값이 없으면 푸시만 건너뛰고 등록 자체는 정상 진행된다.
-- 푸시 발송 실패가 등록을 막지 않도록 모든 예외를 삼킨다.

create extension if not exists pg_net;

create or replace function public.notify_registration_push()
returns trigger
language plpgsql
security definer
set search_path = public, vault, net
as $$
declare
  v_secret text;
  v_record jsonb := to_jsonb(NEW);
begin
  if coalesce(v_record ->> 'is_deleted', 'false') = 'true' then
    return NEW;
  end if;

  select decrypted_secret into v_secret
  from vault.decrypted_secrets
  where name = 'kakao_crm_autoreg_secret';

  if v_secret is null or v_secret = '' then
    return NEW;
  end if;

  perform net.http_post(
    url := 'https://ysafjyubntkeorriywmu.supabase.co/functions/v1/registration-push',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-kakao-crm-autoreg-secret', v_secret
    ),
    body := jsonb_build_object('table', TG_TABLE_NAME, 'record', v_record)
  );

  return NEW;
exception when others then
  return NEW;
end;
$$;

drop trigger if exists registration_push_customers on public.customers;
create trigger registration_push_customers
  after insert on public.customers
  for each row execute function public.notify_registration_push();

drop trigger if exists registration_push_wired_members on public.wired_members;
create trigger registration_push_wired_members
  after insert on public.wired_members
  for each row execute function public.notify_registration_push();

drop trigger if exists registration_push_pre_reservations on public.pre_reservations;
create trigger registration_push_pre_reservations
  after insert on public.pre_reservations
  for each row execute function public.notify_registration_push();
