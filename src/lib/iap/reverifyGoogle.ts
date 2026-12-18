import { prisma } from "@/lib/prisma";
import { ensureIapTables, upsertVerifiedSubscription, type IapSubscriptionRow } from "./entitlements";
import { googleConfigured, listVoidedGoogleSubscriptionTokens, verifyGooglePurchase } from "./google";

// 매일 크론에서 구글 구독 상태를 Google 에서 다시 받아와 DB 를 맞춘다.
// RTDN(실시간 알림)을 놓쳐도 환불·자격 철회·해지·만료가 하루 안에 반영되도록 하는 안전망.
//  - 자격 철회/환불된 구독은 subscriptionsv2 가 EXPIRED + 철회 시각을 돌려주므로 그대로 비활성화된다.
//  - Voided Purchases API 에 잡힌 토큰은 REFUNDED 로 확실히 막는다.

const MAX_ROWS = 200;

export interface GoogleReverifyResult {
  skipped?: "not_configured";
  checked: number;
  updated: number;
  refunded: number;
  failed: number;
  voidedLookupError?: string;
}

export async function reverifyGoogleSubscriptions(): Promise<GoogleReverifyResult> {
  const result: GoogleReverifyResult = { checked: 0, updated: 0, refunded: 0, failed: 0 };
  if (!googleConfigured()) return { ...result, skipped: "not_configured" };

  await ensureIapTables();
  const rows = await prisma.$queryRawUnsafe<IapSubscriptionRow[]>(
    `SELECT * FROM "IapSubscription"
     WHERE "platform" = 'google'
       AND "status" NOT IN ('REFUNDED','EXPIRED')
       AND "current_period_end" > NOW() - INTERVAL '3 days'
     ORDER BY "updated_at" ASC
     LIMIT ${MAX_ROWS}`
  );
  if (rows.length === 0) return result;

  let voided = new Set<string>();
  try {
    voided = await listVoidedGoogleSubscriptionTokens(30);
  } catch (e) {
    // 환불 목록 조회가 실패해도 개별 재검증은 계속한다(철회 건은 재검증만으로도 꺼진다).
    result.voidedLookupError = (e as Error).message.slice(0, 300);
  }

  for (const row of rows) {
    result.checked++;
    try {
      const verified = await verifyGooglePurchase({
        purchaseToken: row.original_id,
        productId: row.product_id,
      });
      if (voided.has(row.original_id)) {
        verified.status = "REFUNDED";
        result.refunded++;
      }
      await upsertVerifiedSubscription(row.user_id, verified);
      result.updated++;
    } catch (e) {
      result.failed++;
      console.warn("google reverify failed:", row.id, (e as Error).message);
    }
  }
  return result;
}
