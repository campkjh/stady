import { NextRequest, NextResponse } from "next/server";
import { verifyAppleNotification } from "@/lib/iap/apple";
import { AppleJwsError } from "@/lib/iap/appleJws";
import { upsertVerifiedSubscription } from "@/lib/iap/entitlements";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// App Store Server Notifications V2 endpoint. Apple POSTs { signedPayload } on
// renewals, cancellations, refunds, etc. We decode and update the matching
// subscription row (found by originalTransactionId — Apple doesn't send our user
// id). Always return 2xx so Apple doesn't retry a message we've handled/ignored.
export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => ({}));
    const signedPayload = body.signedPayload ? String(body.signedPayload) : "";
    if (!signedPayload) return NextResponse.json({ ok: true });

    const { notificationType, subtype, verified } = await verifyAppleNotification(signedPayload);
    if (verified) {
      try {
        await upsertVerifiedSubscription(null, verified);
      } catch (e) {
        // Unknown subscription (never verified by a logged-in user) — log & ack.
        console.warn("apple notification unmatched:", notificationType, subtype, (e as Error).message);
      }
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof AppleJwsError) {
      // 서명 검증 실패 = 위조이거나 우리 검증 쪽 문제. 4xx 로 돌려 Apple 이 재시도하게 두고
      // (진짜 Apple 알림이면 고친 뒤 재전송분으로 복구된다) 상태는 절대 바꾸지 않는다.
      console.warn("apple notification rejected:", error.message);
      return NextResponse.json({ error: "invalid signature" }, { status: 400 });
    }
    console.error("apple notification error:", error);
    // Still 2xx: a malformed message will only be retried uselessly otherwise.
    return NextResponse.json({ ok: true });
  }
}
