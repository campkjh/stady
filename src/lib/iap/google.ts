import { createPrivateKey, createSign } from "crypto";
import { planForProductId } from "./plans";
import type { SubStatus, VerifiedSubscription } from "./types";

// Server-side Google Play receipt verification via the Play Developer API
// (purchases.subscriptionsv2.get). We authenticate a service account with an
// RS256-signed JWT (Node's built-in crypto — no external dependency), exchange
// it for an OAuth access token, then fetch the AUTHORITATIVE subscription state.
// The client-sent purchaseToken is only an identifier; truth comes from Google.
//
// Required env (set once the Play Console service account exists):
//   GOOGLE_PLAY_PACKAGE_NAME          — app package (e.g. kr.co.stady)
//   GOOGLE_SERVICE_ACCOUNT_EMAIL      — service account client_email
//   GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY — service account private_key (PEM; \n allowed)

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const ANDROIDPUBLISHER = "https://androidpublisher.googleapis.com/androidpublisher/v3";
const SCOPE = "https://www.googleapis.com/auth/androidpublisher";

export function googleConfigured(): boolean {
  return !!(
    process.env.GOOGLE_PLAY_PACKAGE_NAME &&
    process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL &&
    process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY
  );
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

let cachedToken: { token: string; exp: number } | null = null;

// 서비스 계정 private_key 를 어떤 형태로 넣어도 파싱되게 정규화한다.
// Vercel 등에 붙여넣을 때 흔히 깨지는 케이스를 모두 흡수:
//  · 앞뒤 따옴표  · 이스케이프 개행(\n, \r\n)  · 이중 이스케이프(\\n 잔재)
//  · \r  · PEM 헤더가 없으면 base64 통째로 넣은 것으로 보고 디코드
// (에러 error:1E08010C:DECODER routines::unsupported = 대부분 개행/이스케이프 문제)
export function normalizePrivateKey(raw: string): string {
  let k = (raw ?? "").trim();
  // 1) 앞뒤 따옴표 제거
  if (k.length >= 2 && (k[0] === '"' || k[0] === "'") && k[k.length - 1] === k[0]) {
    k = k.slice(1, -1);
  }
  // 2) 이스케이프/실제 개행 정규화
  k = k
    .replace(/\\r\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\\\n/g, "\n") // 이중 이스케이프로 남은 "역슬래시+개행" 정리
    .trim();
  // 이미 PEM 이면 그대로
  if (k.includes("BEGIN")) return k;
  // 3) PEM 전체를 base64 로 넣은 경우 → 디코드하면 BEGIN 이 나온다
  try {
    const decoded = Buffer.from(k, "base64").toString("utf8");
    if (decoded.includes("BEGIN")) return decoded.replace(/\\n/g, "\n");
  } catch {
    /* base64 아님 */
  }
  // 4) 붙여넣다 헤더/푸터(-----BEGIN/END-----)만 유실되고 base64 본문만 남은 경우
  //    → PKCS8("PRIVATE KEY")로 재래핑한다. Google 서비스계정 키는 항상 PKCS8.
  const body = k.replace(/[^A-Za-z0-9+/=]/g, "");
  if (body.length > 100) {
    const wrapped = body.match(/.{1,64}/g)?.join("\n") ?? body;
    return `-----BEGIN PRIVATE KEY-----\n${wrapped}\n-----END PRIVATE KEY-----\n`;
  }
  return k;
}

async function getGoogleAccessToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.exp - 60 > now) return cachedToken.token;

  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL!;
  const privateKeyPem = normalizePrivateKey(process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY!);

  const header = { alg: "RS256", typ: "JWT" };
  const claims = {
    iss: email,
    scope: SCOPE,
    aud: TOKEN_URL,
    iat: now,
    exp: now + 3600,
  };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(createPrivateKey(privateKeyPem));
  const assertion = `${signingInput}.${b64url(signature)}`;

  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
  if (!res.ok || !data.access_token) {
    throw new Error("Google 액세스 토큰 발급에 실패했습니다.");
  }
  cachedToken = { token: data.access_token, exp: now + (data.expires_in ?? 3600) };
  return data.access_token;
}

interface GoogleLineItem {
  productId?: string;
  expiryTime?: string; // RFC3339
  autoRenewingPlan?: { autoRenewEnabled?: boolean };
  latestSuccessfulOrderId?: string;
}
interface GoogleSubscriptionV2 {
  subscriptionState?: string;
  latestOrderId?: string;
  startTime?: string;
  testPurchase?: unknown;
  lineItems?: GoogleLineItem[];
}

function mapGoogleState(state: string | undefined, autoRenew: boolean): SubStatus {
  switch (state) {
    case "SUBSCRIPTION_STATE_ACTIVE":
      return "ACTIVE";
    case "SUBSCRIPTION_STATE_IN_GRACE_PERIOD":
    case "SUBSCRIPTION_STATE_ON_HOLD":
      return "GRACE";
    case "SUBSCRIPTION_STATE_PAUSED":
      return "PAUSED";
    case "SUBSCRIPTION_STATE_CANCELED":
      return "CANCELED";
    case "SUBSCRIPTION_STATE_EXPIRED":
      return "EXPIRED";
    default:
      return autoRenew ? "ACTIVE" : "EXPIRED";
  }
}

/** Fetch and normalize the authoritative subscription state for a purchase token. */
export async function verifyGooglePurchase(input: {
  productId?: string;
  purchaseToken: string;
}): Promise<VerifiedSubscription> {
  if (!googleConfigured()) throw new GoogleNotConfiguredError();

  const token = await getGoogleAccessToken();
  const pkg = process.env.GOOGLE_PLAY_PACKAGE_NAME!;
  const res = await fetch(
    `${ANDROIDPUBLISHER}/applications/${pkg}/purchases/subscriptionsv2/tokens/${encodeURIComponent(
      input.purchaseToken
    )}`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!res.ok) {
    throw new Error(`Google API ${res.status}: ${await res.text().catch(() => "")}`);
  }
  const sub = (await res.json()) as GoogleSubscriptionV2;

  const lineItems = sub.lineItems ?? [];
  const autoRenew = lineItems.some((li) => li.autoRenewingPlan?.autoRenewEnabled);
  // Furthest expiry across line items = the period end.
  const expiryMs = lineItems.reduce((max, li) => {
    const t = li.expiryTime ? new Date(li.expiryTime).getTime() : 0;
    return t > max ? t : max;
  }, 0);
  const productId = input.productId ?? lineItems[0]?.productId ?? "";

  const plan = planForProductId(productId);
  if (!plan) throw new Error(`알 수 없는 상품입니다: ${productId}`);

  return {
    platform: "google",
    planId: plan.id,
    productId,
    originalId: input.purchaseToken,
    latestTransactionId: sub.latestOrderId ?? null,
    // 환불된 주문은 구글이 구독을 '해지됨(기간 끝까지 이용)'으로만 두는 경우가 있다
    // (Play Console 에서 환불하면서 '자격 철회'를 안 한 경우). 그래도 돈을 돌려준 결제로는
    // 이용을 막아야 하므로 주문 상태를 따로 확인해 REFUNDED 로 덮는다.
    status: (await isGoogleOrderRefunded(sub.latestOrderId ?? lineItems[0]?.latestSuccessfulOrderId, token, pkg))
      ? "REFUNDED"
      : mapGoogleState(sub.subscriptionState, autoRenew),
    autoRenew,
    environment: sub.testPurchase ? "Sandbox" : "Production",
    expiresAt: new Date(expiryMs || Date.now()),
    purchasedAt: sub.startTime ? new Date(sub.startTime) : null,
    raw: sub,
  };
}

/**
 * 주문이 (전액) 환불됐는지 Orders API 로 확인한다. 조회 실패(권한·일시 오류)는
 * false 로 두고 기존 구독 상태를 따른다 — 결제한 사람을 오류 때문에 막지 않기 위해서.
 */
async function isGoogleOrderRefunded(
  orderId: string | undefined,
  token: string,
  pkg: string
): Promise<boolean> {
  if (!orderId) return false;
  try {
    const res = await fetch(`${ANDROIDPUBLISHER}/applications/${pkg}/orders/${encodeURIComponent(orderId)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      console.warn("google order lookup failed:", orderId, res.status, (await res.text().catch(() => "")).slice(0, 200));
      return false;
    }
    const order = (await res.json()) as { state?: string };
    return order.state === "REFUNDED";
  } catch (e) {
    console.warn("google order lookup error:", orderId, (e as Error).message);
    return false;
  }
}

export interface GoogleRtdn {
  purchaseToken?: string;
  productId?: string;
  notificationType?: number;
  voided?: boolean;
}

/**
 * Decode a Real-time Developer Notification (RTDN) delivered via Pub/Sub push.
 * Body shape: { message: { data: base64(JSON) }, subscription }. We only extract
 * the purchaseToken/productId; the webhook handler then re-fetches the
 * authoritative state via verifyGooglePurchase.
 */
export function decodeGoogleNotification(body: unknown): GoogleRtdn | null {
  const message = (body as { message?: { data?: string } })?.message;
  if (!message?.data) return null;
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(Buffer.from(message.data, "base64").toString("utf8"));
  } catch {
    return null;
  }
  const subNotif = json.subscriptionNotification as
    | { notificationType?: number; purchaseToken?: string; subscriptionId?: string }
    | undefined;
  if (subNotif?.purchaseToken) {
    return {
      purchaseToken: subNotif.purchaseToken,
      productId: subNotif.subscriptionId,
      notificationType: subNotif.notificationType,
      voided: subNotif.notificationType === 12, // SUBSCRIPTION_REVOKED
    };
  }
  const voided = json.voidedPurchaseNotification as { purchaseToken?: string } | undefined;
  if (voided?.purchaseToken) {
    return { purchaseToken: voided.purchaseToken, voided: true };
  }
  return null; // testNotification or unknown — nothing to act on
}

export class GoogleNotConfiguredError extends Error {
  constructor() {
    super("Google 인앱결제가 아직 구성되지 않았습니다.");
    this.name = "GoogleNotConfiguredError";
  }
}

/**
 * 최근 환불·취소(void)된 구독 구매의 purchaseToken 목록 (Voided Purchases API, type=1 = 구독 포함).
 * RTDN 을 놓쳐도 환불을 잡아내기 위한 보조 경로. 최근 `days`일(최대 30일)만 조회한다.
 */
export async function listVoidedGoogleSubscriptionTokens(days = 30): Promise<Set<string>> {
  if (!googleConfigured()) throw new GoogleNotConfiguredError();
  const token = await getGoogleAccessToken();
  const pkg = process.env.GOOGLE_PLAY_PACKAGE_NAME!;
  const startTime = Date.now() - Math.min(days, 30) * 24 * 60 * 60 * 1000;
  const tokens = new Set<string>();
  let pageToken: string | undefined;
  for (let page = 0; page < 10; page++) {
    const params = new URLSearchParams({ type: "1", startTime: String(startTime), maxResults: "1000" });
    if (pageToken) params.set("token", pageToken);
    const res = await fetch(`${ANDROIDPUBLISHER}/applications/${pkg}/purchases/voidedpurchases?${params}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new Error(`Google API ${res.status}: ${await res.text().catch(() => "")}`);
    }
    const data = (await res.json()) as {
      voidedPurchases?: { purchaseToken?: string }[];
      tokenPagination?: { nextPageToken?: string };
    };
    for (const v of data.voidedPurchases ?? []) if (v.purchaseToken) tokens.add(v.purchaseToken);
    pageToken = data.tokenPagination?.nextPageToken;
    if (!pageToken) break;
  }
  return tokens;
}
