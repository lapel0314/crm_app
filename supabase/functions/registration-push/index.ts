// 고객 등록이 완료될 때마다 안드로이드 앱 푸시(FCM)로 알리는 함수.
//
// - customers / wired_members / pre_reservations 테이블에 행이 들어가는 순간
//   DB 트리거(notify_registration_push)가 이 함수를 호출한다.
//   등록 경로(단축어 자동 등록, 수동 등록 등)와 무관하게 건마다 발송된다.
// - 본문에는 고객 정보와 등록 데이터를 전부 넣는다 (2026-12-15 사장 지시).
//   접힌 상태에서는 첫 줄 요약이 보이고, 펼치면 전체가 보인다.
// - 호출 인증은 autoreg/mutate와 같은 비밀 헤더(x-kakao-crm-autoreg-secret)를 쓴다.
//   트리거는 Vault의 kakao_crm_autoreg_secret 값을 헤더로 보낸다.
//
// 필요한 비밀(Supabase Edge Functions > Secrets):
// - KAKAO_CRM_AUTOREG_SECRET: 트리거/단축어와 같은 값
// - FCM_SERVICE_ACCOUNT_JSON: Firebase 서비스 계정 키 JSON 전체

import { createClient } from "jsr:@supabase/supabase-js@2";

type ServiceAccount = {
  project_id: string;
  client_email: string;
  private_key: string;
};

type Record_ = Record<string, unknown>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function text(value: unknown): string {
  return value === null || value === undefined ? "" : String(value).trim();
}

function money(value: unknown): string {
  if (value === null || value === undefined || value === "") return "";
  const num = Number(value);
  if (!Number.isFinite(num) || num === 0) return "";
  return `${Math.round(num).toLocaleString("ko-KR")}원`;
}

function displayDate(value: unknown): string {
  const raw = text(value);
  const match = raw.match(/^20(\d{2})-(\d{2})-(\d{2})/);
  return match ? `${match[1]}.${match[2]}.${match[3]}` : raw;
}

// "라벨: 값" 줄을 값이 있을 때만 추가한다. 여러 항목은 " / "로 잇는다.
function line(lines: string[], label: string, parts: string[]) {
  const kept = parts.filter((part) => part);
  if (kept.length) lines.push(`${label}: ${kept.join(" / ")}`);
}

function pair(label: string, value: string): string {
  return value ? `${label} ${value}` : "";
}

function buildPushText(
  table: string,
  r: Record_,
): { title: string; body: string } {
  const lines: string[] = [];

  if (table === "customers") {
    const summary = [text(r.name), text(r.carrier), text(r.model)]
      .filter(Boolean)
      .join(" · ");
    lines.push(summary || "신규 무선 등록");
    line(lines, "전화번호", [text(r.phone)]);
    line(lines, "생년월일", [text(r.birth_date)]);
    line(lines, "가입", [
      pair("가입일", displayDate(r.join_date)),
      pair("가입유형", text(r.join_type)),
      pair("기존통신사", text(r.previous_carrier)),
    ]);
    const installment = text(r.installment);
    line(lines, "요금제", [
      text(r.plan),
      pair("계약", text(r.contract_type)),
      installment
        ? `할부 ${/^\d+$/.test(installment) ? `${installment}개월` : installment}`
        : "",
    ]);
    line(lines, "부가서비스", [text(r.add_service)]);
    line(lines, "담당", [
      pair("담당자", text(r.staff)),
      pair("매장", text(r.store)),
    ]);
    line(lines, "금액", [
      pair("리베이트", money(r.rebate)),
      pair("유통망지원금", money(r.support_money)),
      pair("결제", money(r.payment)),
      pair("입금", money(r.deposit)),
      pair("마진", money(r.margin)),
    ]);
    line(lines, "요변/부가삭제", [text(r.plan_change_add_service_delete)]);
    line(lines, "특이사항", [text(r.memo)]);
    return { title: "신규 고객 등록 · 무선", body: lines.join("\n") };
  }

  if (table === "wired_members") {
    const name = text(r.customer_name) || text(r.subscriber);
    const summary = [name, text(r.carrier), text(r.internet_type)]
      .filter(Boolean)
      .join(" · ");
    lines.push(summary || "신규 인터넷 등록");
    line(lines, "전화번호", [text(r.phone)]);
    line(lines, "생년월일", [text(r.birth_date)]);
    line(lines, "가입", [
      pair("가입일", displayDate(r.subscription_date)),
      pair("개통처", text(r.activation_center)),
      pair("판매자", text(r.seller)),
    ]);
    line(lines, "금액", [
      pair("리베이트", money(r.rebate)),
      pair("선입금", money(r.prepaid_amount)),
      pair("후입금", money(r.postpaid_amount)),
      pair("마진", money(r.margin)),
    ]);
    line(lines, "특이사항", [text(r.memo)]);
    return { title: "신규 고객 등록 · 인터넷", body: lines.join("\n") };
  }

  // pre_reservations
  const summary = [
    text(r.customer_name),
    text(r.carrier),
    [text(r.reserved_model), text(r.reserved_color)].filter(Boolean).join(" "),
  ].filter(Boolean).join(" · ");
  lines.push(summary || "신규 사전예약");
  line(lines, "전화번호", [text(r.phone)]);
  line(lines, "공시/선약", [text(r.subsidy_type)]);
  line(lines, "예약번호", [text(r.reservation_number)]);
  return { title: "신규 사전예약", body: lines.join("\n") };
}

// FCM 메시지 전체 한도가 4KB라 본문이 너무 길면 줄 단위로 잘라낸다.
const MAX_BODY_BYTES = 3400;

function truncateBody(body: string): string {
  const encoder = new TextEncoder();
  if (encoder.encode(body).length <= MAX_BODY_BYTES) return body;
  const suffix = "\n…길어서 이하 생략";
  const budget = MAX_BODY_BYTES - encoder.encode(suffix).length;
  let cut = body;
  while (encoder.encode(cut).length > budget) {
    const idx = cut.lastIndexOf("\n");
    if (idx <= 0) break;
    cut = cut.slice(0, idx);
  }
  return cut + suffix;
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

  let table = "";
  let record: Record_ = {};
  let dryRun = false;
  try {
    const body = await req.json();
    table = text(body?.table);
    record = (body?.record ?? {}) as Record_;
    dryRun = body?.dry_run === true;
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }
  if (!["customers", "wired_members", "pre_reservations"].includes(table)) {
    return json({ ok: false, error: "unknown_table", table }, 400);
  }

  const { title, body: rawBody } = buildPushText(table, record);
  const pushBody = truncateBody(rawBody);

  // 등록된 안드로이드 기기 토큰을 읽는다.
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
    return json({ ok: true, dry_run: true, table, title, body: pushBody, tokens: tokens.length });
  }
  if (tokens.length === 0) {
    return json({ ok: true, table, tokens: 0, sent: 0, failed: 0, removed: 0 });
  }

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
            data: { type: "customer_registration", table },
            android: {
              priority: "high",
              // 앱에 등록 알림 전용 채널이 생기기 전까지 아침 보고 채널을 쓴다.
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

  return json({ ok: true, table, tokens: tokens.length, sent, failed, removed });
});
