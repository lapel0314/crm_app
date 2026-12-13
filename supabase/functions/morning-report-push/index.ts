// 아침 유지기간 보고를 안드로이드 앱 푸시(FCM)로 보내는 함수.
//
// - 보고 계산은 기존 kakao-crm-mutate 함수의 morning_report를 그대로 재사용한다.
//   (계산 로직을 두 곳에 두지 않기 위함. mutate의 morning_report는 읽기 전용이다.)
// - 푸시 본문에는 카톡 운영방 보고와 똑같이 고객 이름·전화번호·가입일까지
//   전체 목록을 넣는다 (2026-12-14 사장 지시). 접힌 상태에서는 첫 줄의
//   건수 요약이 보이고, 펼치면 전체 목록이 보인다.
// - 호출 인증은 autoreg/mutate와 같은 비밀 헤더(x-kakao-crm-autoreg-secret)를 쓴다.
//   pg_cron이 매일 10:00 KST에 호출한다. 설정은 docs/android-push-notifications.md 참고.
//
// 필요한 비밀(Supabase Edge Functions > Secrets):
// - KAKAO_CRM_AUTOREG_SECRET: 기존 값 그대로 사용
// - FCM_SERVICE_ACCOUNT_JSON: Firebase 서비스 계정 키 JSON 전체

import { createClient } from "jsr:@supabase/supabase-js@2";

type MorningCounts = {
  total: number;
  plan: number;
  addon: number;
  addon_check: number;
  by_carrier: Record<string, number>;
};

type ServiceAccount = {
  project_id: string;
  client_email: string;
  private_key: string;
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function kstDateString(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

// FCM 메시지 전체 한도가 4KB라 본문이 너무 길면 줄 단위로 잘라낸다.
const MAX_BODY_BYTES = 3400;

function truncateBody(body: string): string {
  const encoder = new TextEncoder();
  if (encoder.encode(body).length <= MAX_BODY_BYTES) return body;
  const suffix = "\n…길어서 이하 생략. 전체는 운영방 보고 확인";
  const budget = MAX_BODY_BYTES - encoder.encode(suffix).length;
  let cut = body;
  while (encoder.encode(cut).length > budget) {
    const idx = cut.lastIndexOf("\n");
    if (idx <= 0) break;
    cut = cut.slice(0, idx);
  }
  return cut + suffix;
}

function buildPushText(
  counts: MorningCounts,
  reportText: string,
): { title: string; body: string } {
  const title = "아침 유지기간 보고";
  if (counts.total === 0) {
    return { title, body: "오늘 알림 대상 없음" };
  }
  const parts = [
    `오늘 대상 ${counts.total}건`,
    `요금제변경 ${counts.plan}`,
    `부가삭제 ${counts.addon}`,
  ];
  if (counts.addon_check > 0) {
    parts.push(`부가 미기재 ${counts.addon_check}`);
  }
  const summary = parts.join(" · ");
  // report_text 첫 줄([아침 유지기간 보고] 날짜 시간)은 제목과 겹쳐서 뺀다.
  const detail = reportText.split("\n").slice(1).join("\n").trim();
  const body = detail ? `${summary}\n${detail}` : summary;
  return { title, body: truncateBody(body) };
}

function base64UrlEncode(data: Uint8Array | string): string {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToDer(pem: string): Uint8Array {
  const base64 = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, "")
    .replace(/-----END PRIVATE KEY-----/, "")
    .replace(/\s+/g, "");
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/// Firebase 서비스 계정으로 FCM 발송용 OAuth 액세스 토큰을 받는다.
async function getFcmAccessToken(account: ServiceAccount): Promise<string> {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64UrlEncode(
    JSON.stringify({
      iss: account.client_email,
      scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: "https://oauth2.googleapis.com/token",
      iat: nowSeconds,
      exp: nowSeconds + 3600,
    }),
  );
  const signingInput = `${header}.${claims}`;

  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToDer(account.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput),
  );
  const jwt = `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;

  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.access_token) {
    throw new Error(`FCM 토큰 발급 실패: ${JSON.stringify(body).slice(0, 300)}`);
  }
  return body.access_token as string;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") {
    return json({ ok: false, error: "method_not_allowed" }, 405);
  }

  const secret = Deno.env.get("KAKAO_CRM_AUTOREG_SECRET") ?? "";
  if (!secret) {
    return json({ ok: false, error: "secret_not_configured" }, 500);
  }
  if (req.headers.get("x-kakao-crm-autoreg-secret") !== secret) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!supabaseUrl || !serviceRoleKey) {
    return json({ ok: false, error: "supabase_env_not_configured" }, 500);
  }

  let dryRun = false;
  let reportDate = kstDateString();
  try {
    const body = await req.json();
    dryRun = body?.dry_run === true;
    if (typeof body?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.date)) {
      reportDate = body.date;
    }
  } catch {
    // 본문이 비어 있어도 기본값으로 진행한다 (pg_cron 호출).
  }

  // 1) 기존 mutate 함수에서 오늘 아침 보고 전체를 가져온다.
  const reportResponse = await fetch(
    `${supabaseUrl}/functions/v1/kakao-crm-mutate`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-kakao-crm-autoreg-secret": secret,
      },
      body: JSON.stringify({
        morning_report: true,
        date: reportDate,
        report_time: "10:00",
      }),
    },
  );
  const report = await reportResponse.json().catch(() => null);
  if (!reportResponse.ok || !report?.ok || !report?.counts) {
    return json(
      {
        ok: false,
        error: "morning_report_failed",
        status: reportResponse.status,
        detail: report?.error ?? null,
      },
      502,
    );
  }
  const counts = report.counts as MorningCounts;
  const { title, body: pushBody } = buildPushText(
    counts,
    String(report.report_text ?? ""),
  );

  // 2) 등록된 안드로이드 기기 토큰을 읽는다.
  const supabase = createClient(supabaseUrl, serviceRoleKey);
  const { data: tokenRows, error: tokenError } = await supabase
    .from("push_device_tokens")
    .select("token")
    .eq("platform", "android");
  if (tokenError) {
    return json(
      { ok: false, error: "token_query_failed", detail: tokenError.message },
      500,
    );
  }
  const tokens = (tokenRows ?? [])
    .map((row) => String(row.token ?? "").trim())
    .filter((token) => token.length > 0);

  if (dryRun) {
    return json({
      ok: true,
      dry_run: true,
      date: reportDate,
      counts,
      title,
      body: pushBody,
      tokens: tokens.length,
    });
  }
  if (tokens.length === 0) {
    return json({
      ok: true,
      date: reportDate,
      counts,
      tokens: 0,
      sent: 0,
      failed: 0,
      removed: 0,
      note: "등록된 안드로이드 기기가 없습니다.",
    });
  }

  // 3) FCM으로 발송한다.
  const serviceAccountRaw = Deno.env.get("FCM_SERVICE_ACCOUNT_JSON") ?? "";
  if (!serviceAccountRaw) {
    return json({ ok: false, error: "fcm_service_account_not_configured" }, 500);
  }
  let account: ServiceAccount;
  try {
    account = JSON.parse(serviceAccountRaw) as ServiceAccount;
  } catch {
    return json({ ok: false, error: "fcm_service_account_invalid_json" }, 500);
  }

  let accessToken: string;
  try {
    accessToken = await getFcmAccessToken(account);
  } catch (error) {
    return json(
      { ok: false, error: "fcm_auth_failed", detail: String(error) },
      502,
    );
  }

  const sendUrl =
    `https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`;
  let sent = 0;
  let failed = 0;
  const invalidTokens: string[] = [];

  for (const token of tokens) {
    try {
      const response = await fetch(sendUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          message: {
            token,
            notification: { title, body: pushBody },
            data: { type: "morning_report", date: reportDate },
            android: {
              priority: "high",
              notification: { channel_id: "morning_report" },
            },
          },
        }),
      });
      if (response.ok) {
        sent++;
        continue;
      }
      failed++;
      const errorBody = await response.json().catch(() => null);
      const status = errorBody?.error?.status ?? "";
      const message = String(errorBody?.error?.message ?? "");
      // 앱 삭제/토큰 만료 등으로 더 이상 쓸 수 없는 토큰은 정리한다.
      if (
        status === "UNREGISTERED" ||
        (status === "INVALID_ARGUMENT" && message.includes("registration token"))
      ) {
        invalidTokens.push(token);
      }
    } catch {
      failed++;
    }
  }

  let removed = 0;
  if (invalidTokens.length > 0) {
    const { error: deleteError } = await supabase
      .from("push_device_tokens")
      .delete()
      .in("token", invalidTokens);
    if (!deleteError) removed = invalidTokens.length;
  }

  return json({
    ok: true,
    date: reportDate,
    counts,
    tokens: tokens.length,
    sent,
    failed,
    removed,
  });
});
