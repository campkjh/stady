import { X509Certificate, verify as cryptoVerify } from "crypto";

// App Store 가 보내는 서명된 데이터(JWS: 서버 알림 signedPayload 등)의 진위 검증.
//
// 서버 알림 주소는 누구나 POST 할 수 있으므로, 내용만 디코딩해 믿으면 위조된 알림으로
// 구독 상태(만료→활성 등)를 바꿀 수 있다. Apple 은 JWS 헤더의 x5c 에 인증서 체인
// [leaf, 중간(WWDR), 루트(Apple Root CA - G3)] 을 실어 보내므로:
//  1) 체인의 루트가 우리가 고정해 둔 Apple Root CA - G3 와 같은지(SHA-256 지문)
//  2) 각 인증서가 바로 위 인증서로 서명됐는지(+ 발급자 관계, 중간은 CA)
//  3) leaf/중간 인증서에 Apple 전용 확장(OID)이 있는지
//  4) JWS 서명(ES256)이 leaf 공개키로 맞는지
//  5) 서명 시각(signedDate) 기준으로 인증서들이 유효기간 안인지
// 를 모두 확인한 뒤에만 payload 를 돌려준다. Apple 공식 라이브러리(app-store-server-library)
// 의 SignedDataVerifier 와 같은 절차를 Node 내장 crypto 로 구현한 것(외부 의존성 없음).

/** Apple Root CA - G3 의 SHA-256 지문(https://www.apple.com/certificateauthority/ , macOS 시스템 루트와 대조 확인). */
export const APPLE_ROOT_CA_G3_SHA256 =
  "63343ABFB89A6A03EBB57E9B3F5FA7BE7C4F5C756F3017B3A8C488C3653E9179";

// DER 로 인코딩된 OID (태그 06 + 길이 0a + 값).
const OID_APPLE_LEAF = Buffer.from("060a2a864886f76364060b01", "hex"); // 1.2.840.113635.100.6.11.1
const OID_APPLE_WWDR = Buffer.from("060a2a864886f76364060201", "hex"); // 1.2.840.113635.100.6.2.1

export class AppleJwsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AppleJwsError";
  }
}

export interface VerifyAppleJwsOptions {
  /** 신뢰할 루트 지문(테스트용). 기본값은 Apple Root CA - G3. */
  rootSha256?: string;
  /** Apple 전용 OID 확인(테스트용으로 끌 수 있음). 기본 true. */
  requireAppleOids?: boolean;
}

function fingerprintHex(cert: X509Certificate): string {
  return cert.fingerprint256.replace(/:/g, "").toUpperCase();
}

/** 서명·체인을 검증한 뒤 JWS payload 를 돌려준다. 하나라도 어긋나면 AppleJwsError. */
export function verifyAppleJws<T = Record<string, unknown>>(
  jws: string,
  options: VerifyAppleJwsOptions = {}
): T {
  const rootSha256 = (options.rootSha256 ?? APPLE_ROOT_CA_G3_SHA256).replace(/:/g, "").toUpperCase();
  const requireAppleOids = options.requireAppleOids ?? true;

  const parts = jws.split(".");
  if (parts.length !== 3) throw new AppleJwsError("JWS 형식이 아닙니다.");
  const [headerB64, payloadB64, sigB64] = parts;

  let header: { alg?: string; x5c?: string[] };
  let payload: T & { signedDate?: number };
  try {
    header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"));
    payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    throw new AppleJwsError("JWS 를 해석할 수 없습니다.");
  }
  if (header.alg !== "ES256") throw new AppleJwsError(`지원하지 않는 서명 알고리즘: ${header.alg}`);
  if (!Array.isArray(header.x5c) || header.x5c.length < 3) {
    throw new AppleJwsError("인증서 체인(x5c)이 없습니다.");
  }

  let chain: X509Certificate[];
  try {
    chain = header.x5c.map((der) => new X509Certificate(Buffer.from(der, "base64")));
  } catch {
    throw new AppleJwsError("인증서를 읽을 수 없습니다.");
  }
  const leaf = chain[0];
  const root = chain[chain.length - 1];

  // 1) 루트 고정
  if (fingerprintHex(root) !== rootSha256) throw new AppleJwsError("신뢰할 수 없는 루트 인증서입니다.");
  if (!root.verify(root.publicKey)) throw new AppleJwsError("루트 인증서 서명이 올바르지 않습니다.");

  // 2) 체인 서명·발급 관계
  for (let i = 0; i < chain.length - 1; i++) {
    const cert = chain[i];
    const issuer = chain[i + 1];
    if (!issuer.ca) throw new AppleJwsError("발급자 인증서가 CA 가 아닙니다.");
    if (!cert.checkIssued(issuer) || !cert.verify(issuer.publicKey)) {
      throw new AppleJwsError("인증서 체인 서명이 올바르지 않습니다.");
    }
  }

  // 3) Apple 전용 확장
  if (requireAppleOids) {
    if (!leaf.raw.includes(OID_APPLE_LEAF)) throw new AppleJwsError("Apple 서명 인증서가 아닙니다.");
    if (!chain[1].raw.includes(OID_APPLE_WWDR)) throw new AppleJwsError("Apple 중간 인증서가 아닙니다.");
  }

  // 4) JWS 서명 (ES256 = P-256 + SHA-256, 서명은 r||s 64바이트)
  const ok = cryptoVerify(
    "sha256",
    Buffer.from(`${headerB64}.${payloadB64}`),
    { key: leaf.publicKey, dsaEncoding: "ieee-p1363" },
    Buffer.from(sigB64, "base64url")
  );
  if (!ok) throw new AppleJwsError("JWS 서명이 올바르지 않습니다.");

  // 5) 유효기간 — 재전송된 알림도 받도록 '서명 시각' 기준(없으면 지금).
  const at = typeof payload.signedDate === "number" ? payload.signedDate : Date.now();
  for (const cert of chain) {
    if (at < Date.parse(cert.validFrom) || at > Date.parse(cert.validTo)) {
      throw new AppleJwsError("인증서 유효기간이 아닙니다.");
    }
  }

  return payload;
}
