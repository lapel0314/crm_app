# 안드로이드 푸시(아침 보고) 설정 안내

매일 아침 10시에 "아침 유지기간 보고"를 안드로이드 앱 푸시로 받는 기능이다.
보고 계산은 기존 `kakao-crm-mutate` 함수의 morning_report를 그대로 재사용하고,
이 문서는 Firebase 준비부터 자동 발송 등록까지의 순서를 정리한다.

구성 요소:

- 앱: `lib/services/push_notification_service*.dart` (안드로이드 전용, 로그인 계정에 기기 토큰 등록)
- DB: `push_device_tokens` 테이블 (마이그레이션 `20261212190000_create_push_device_tokens.sql`)
- 서버: `supabase/functions/morning-report-push` (보고 조회 → FCM 발송)
- 스케줄: pg_cron 매일 10:00 KST 호출

푸시 본문에는 카톡 운영방 보고와 똑같이 고객 이름·전화번호·가입일까지 전체 목록이
들어간다. 접힌 상태에서는 첫 줄의 건수 요약이 보이고, 펼치면 전체 목록이 보인다.
대상이 없는 날도 "오늘 알림 대상 없음"으로 발송된다 (기존 카톡 아침보고와 같은 방식).
대상이 아주 많은 날은 FCM 한도(4KB) 때문에 본문이 잘리고 생략 표시가 붙는다.

## 1. Firebase 프로젝트 만들기 (5분)

1. https://console.firebase.google.com 접속, 구글 계정으로 로그인
2. "프로젝트 추가" → 이름은 예를 들어 `pinkphone-crm` → Google Analytics는 꺼도 된다
3. 프로젝트 화면에서 안드로이드 아이콘(앱 추가) 클릭
4. Android 패키지 이름에 `com.lapel.crmapp` 입력 → 앱 등록
5. `google-services.json` 다운로드 → 프로젝트의 `android/app/` 폴더에 넣는다

주의:

- `google-services.json`은 비밀이 아니라서 커밋해도 된다.
- 이 파일이 없으면 푸시만 꺼진 상태로 앱이 정상 동작하고, 안드로이드 빌드도 깨지지 않는다.
  (`android/app/build.gradle.kts`에서 파일이 있을 때만 Firebase 플러그인을 적용한다.)
- 파일을 넣은 뒤에는 안드로이드 앱을 다시 빌드해야 푸시가 동작한다.

## 2. 서비스 계정 키 발급 (서버 발송용, 비밀)

1. Firebase 콘솔 → 프로젝트 설정(톱니바퀴) → "서비스 계정" 탭
2. "새 비공개 키 생성" → JSON 파일 다운로드
3. 이 파일은 **비밀**이다. 깃에 올리거나 채팅으로 보내지 않는다.

## 3. Supabase 비밀 등록

Supabase 대시보드 → Edge Functions → Secrets에서 추가한다.

- 이름: `FCM_SERVICE_ACCOUNT_JSON`
- 값: 2번에서 받은 JSON 파일 내용 전체

`KAKAO_CRM_AUTOREG_SECRET`은 기존 값을 그대로 쓴다 (이미 등록돼 있다).

## 4. DB 마이그레이션 적용

둘 중 하나로 `push_device_tokens` 테이블을 만든다.

- Supabase CLI: `supabase db push`
- 또는 대시보드 SQL Editor에 `supabase/migrations/20261212190000_create_push_device_tokens.sql` 내용을 붙여넣고 실행

## 5. 발송 함수 배포

```sh
supabase functions deploy morning-report-push
```

대시보드에서 배포해도 된다. `verify_jwt = false` 설정이 `supabase/config.toml`에 들어 있다
(pg_cron이 비밀 헤더로 호출하는 방식이라 JWT 검증을 끈다).

## 6. 매일 10시 자동 실행 등록 (pg_cron)

대시보드 SQL Editor에서 아래를 순서대로 실행한다.
`<비밀 값>` 자리에는 기존 `KAKAO_CRM_AUTOREG_SECRET` 값을 넣는다.

```sql
create extension if not exists pg_cron;
create extension if not exists pg_net;

-- 비밀 값을 Vault에 저장한다 (크론 SQL에 평문으로 남기지 않기 위함)
select vault.create_secret('<비밀 값>', 'kakao_crm_autoreg_secret');

-- UTC 01:00 = KST 10:00
select cron.schedule(
  'morning-report-push-10am-kst',
  '0 1 * * *',
  $$
  select net.http_post(
    url := 'https://ysafjyubntkeorriywmu.supabase.co/functions/v1/morning-report-push',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-kakao-crm-autoreg-secret',
      (select decrypted_secret from vault.decrypted_secrets where name = 'kakao_crm_autoreg_secret')
    ),
    body := '{}'::jsonb
  );
  $$
);
```

비밀 값을 바꾸면 Vault의 값도 같이 바꿔야 한다.
(`select vault.update_secret(id, '<새 값>') from vault.secrets where name = 'kakao_crm_autoreg_secret';`)

## 7. 앱 빌드와 테스트

1. `flutter pub get` 후 안드로이드 앱 빌드·설치
   - 패키지 버전 충돌이 나면 `flutter pub upgrade --major-versions`로
     firebase_core / firebase_messaging / flutter_local_notifications만 올려본다.
2. 앱 실행 → 알림 권한 허용 → 로그인
3. Supabase 대시보드 Table Editor에서 `push_device_tokens`에 내 기기 행이 생겼는지 확인
4. 수동 테스트 (먼저 dry_run으로 건수와 등록 기기 수만 확인):

```sh
# 건수/기기 수만 확인 (발송 안 함)
curl -X POST https://ysafjyubntkeorriywmu.supabase.co/functions/v1/morning-report-push \
  -H 'content-type: application/json' \
  -H 'x-kakao-crm-autoreg-secret: <비밀 값>' \
  -d '{"dry_run":true}'

# 실제 발송
curl -X POST https://ysafjyubntkeorriywmu.supabase.co/functions/v1/morning-report-push \
  -H 'content-type: application/json' \
  -H 'x-kakao-crm-autoreg-secret: <비밀 값>' \
  -d '{}'
```

응답의 `sent`가 1 이상이고 폰에 알림이 뜨면 성공이다.

## 문제 해결

- **토큰 행이 안 생긴다**: `google-services.json`이 `android/app/`에 있는지, 그 뒤에 다시 빌드했는지,
  알림 권한을 허용했는지, 로그인 상태인지 확인한다.
- **dry_run은 되는데 발송이 실패한다**: `FCM_SERVICE_ACCOUNT_JSON` 비밀에 JSON 전체가 들어갔는지,
  서비스 계정 키를 만든 프로젝트와 `google-services.json`의 프로젝트가 같은지 확인한다.
- **앱을 지운 기기로 계속 보낸다**: 발송 함수가 만료 토큰(UNREGISTERED)을 자동으로 지운다.
  퇴사자 기기는 Table Editor에서 해당 행을 직접 지우면 즉시 중단된다.
- **같은 폰에서 계정을 바꿨는데 새 계정으로 등록이 안 된다**: 토큰 행이 이전 계정에 묶여 있어서다.
  Table Editor에서 그 토큰 행을 지우고 앱을 다시 실행하면 새 계정으로 등록된다.
- **시간을 바꾸고 싶다**: 크론 스케줄의 `'0 1 * * *'`(UTC 기준)를 바꾼다.
  예를 들어 KST 09:00은 UTC 00:00이라 `'0 0 * * *'`이다.
