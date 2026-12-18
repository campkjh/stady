import { NextRequest, NextResponse } from "next/server";
import { chargeDueSubscriptions } from "@/lib/subscriptions";
import { reverifyGoogleSubscriptions } from "@/lib/iap/reverifyGoogle";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Daily cron (see vercel.json):
//  1) charges every subscription whose next billing date has arrived
//  2) re-verifies Google Play subscriptions with Google so refunds/revocations
//     are reflected even when a real-time notification (RTDN) was missed.
// Protected by CRON_SECRET — Vercel Cron sends it as `Authorization: Bearer <CRON_SECRET>`.
export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (secret) {
    const auth = request.headers.get("authorization");
    if (auth !== `Bearer ${secret}`) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
  }

  // 한쪽이 실패해도 다른 쪽은 돌도록 각각 따로 감싼다.
  let billing: Record<string, unknown>;
  let billingOk = true;
  try {
    billing = { ...(await chargeDueSubscriptions()) };
  } catch (error) {
    console.error("billing cron error:", error);
    billingOk = false;
    billing = { error: "정기결제 처리 중 오류가 발생했습니다." };
  }

  let googleReverify: unknown;
  try {
    googleReverify = await reverifyGoogleSubscriptions();
  } catch (error) {
    console.error("google reverify cron error:", error);
    googleReverify = { error: "구글 구독 재검증 중 오류가 발생했습니다." };
  }

  return NextResponse.json(
    { ok: billingOk, ...billing, googleReverify },
    { status: billingOk ? 200 : 500 }
  );
}
