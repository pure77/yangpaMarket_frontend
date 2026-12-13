import type { Auction, Bid } from "../domain/types";

/**
 * 경매 version 비교 규칙과 입찰 내역 병합 (spec 5-1).
 * - WS 메시지는 `>`(엄격히 새것만), REST 스냅샷은 `>=`(같은 버전이면 최신 필드로 교체).
 * - version이 없는 경매(홈 목록 등)는 -1로 본다.
 * - 입찰 내역은 현재가 버전과 별개로 bidId 기준으로 병합한다(늦게 온 옛 입찰도 실제 입찰이다).
 *   스냅샷(REST 목록)도 기존 내역을 대체하지 않고 합친다. 행을 지우는 경로는 없다.
 * - isHighest는 병합 뒤 markHighest로 "금액 == 그 경매의 현재가"를 다시 계산해 정한다
 *   (현재가는 오르기만 하므로 정확하다). 메시지·응답이 가져온 isHighest 값에 의존하지 않는다.
 * 비교·반영 규칙은 호출부마다 어긋나지 않도록 이 파일에만 둔다.
 */

/** 경매의 버전. 경매가 없거나 version이 없으면 -1. */
export function versionOf(a: Auction | undefined): number {
  return a?.version ?? -1;
}

/** WS 메시지용: 현재 버전보다 엄격히 커야 반영한다. */
export function isNewerMessage(current: Auction | undefined, incomingVersion: number): boolean {
  return incomingVersion > versionOf(current);
}

/** REST 스냅샷용: 현재 버전 이상이면 반영한다. */
export function isFreshSnapshot(current: Auction | undefined, incoming: Auction): boolean {
  return versionOf(incoming) >= versionOf(current);
}

/**
 * 받은 메시지 version 앞에 빠진 버전 목록 (spec 5-3).
 * - knownVersion < 0이면 기준이 없으므로 구멍을 판단하지 않는다(빈 배열).
 * - 아니면 knownVersion+1 … incomingVersion-1. 순서가 뒤바뀐 옛 메시지(incoming <= known)는 빈 배열.
 */
export function missingVersions(knownVersion: number, incomingVersion: number): number[] {
  if (knownVersion < 0) {
    return [];
  }
  const missing: number[] = [];
  for (let v = knownVersion + 1; v < incomingVersion; v++) {
    missing.push(v);
  }
  return missing;
}

/** id가 같으면 교체, 없으면 맨 앞에 추가한다. */
export function upsertAuction(auctions: Auction[], incoming: Auction): Auction[] {
  return auctions.some((a) => a.id === incoming.id)
    ? auctions.map((a) => (a.id === incoming.id ? incoming : a))
    : [incoming, ...auctions];
}

/**
 * 그 경매 입찰 중 금액이 현재가와 같은 것만 isHighest=true로 다시 계산한다.
 * [왜] 현재가는 오르기만 하므로 최고가 입찰은 항상 "금액 == 현재가"인 한 건이다.
 * 병합 순서·메시지 도착 순서와 무관하게 정확하고, 이미 있던 bidId가 최고가가 되는 경우도 처리한다.
 * 다른 경매의 항목은 그대로 둔다.
 */
export function markHighest(bids: Bid[], auctionId: string, price: number): Bid[] {
  return bids.map((b) =>
    b.auctionId === auctionId && b.isHighest !== (b.amount === price)
      ? { ...b, isHighest: b.amount === price }
      : b,
  );
}

/**
 * 서버가 준 입찰 목록을 기존 내역에 bidId 기준으로 합친다(기존 행은 유지, 없는 행만 추가).
 * [왜] 서버가 목록을 만든 뒤 WS로 먼저 들어온 더 새 입찰을 스냅샷이 지우면 안 된다.
 * isHighest는 호출부가 markHighest로 다시 계산한다.
 */
export function mergeBids(bids: Bid[], auctionId: string, incoming: Bid[]): Bid[] {
  return incoming.reduce((acc, b) => mergeBid(acc, auctionId, b, false), bids);
}

/**
 * 입찰 1건을 내역에 병합한다.
 * - 같은 id가 이미 있으면 그대로 반환(낙관적 반영과 WS 에코 중복 방지).
 * - becomesHighest면 그 경매의 기존 항목을 isHighest=false로 바꾼다.
 * - 그 경매 항목은 createdAt 내림차순으로 정렬한다(늦게 온 항목이 제자리에 들어간다).
 */
export function mergeBid(bids: Bid[], auctionId: string, incoming: Bid, becomesHighest: boolean): Bid[] {
  if (bids.some((b) => b.id === incoming.id)) {
    return bids;
  }
  const others = bids.filter((b) => b.auctionId !== auctionId);
  const mine = bids
    .filter((b) => b.auctionId === auctionId)
    .map((b) => (becomesHighest ? { ...b, isHighest: false } : b));
  const merged = [incoming, ...mine].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
  );
  return [...merged, ...others];
}
