import { useEffect, useRef, useState } from "react";
import type { AuctionEndedMessage, Bid, BidUpdateMessage } from "../domain/types";
import { repositories } from "../repositories";
import { subscribeAuction, type ConnectionStatus } from "../repositories/realtimeClient";
import { getAppState, setAppState } from "../state/appStore";
import {
  isFreshSnapshot,
  isNewerMessage,
  mergeBid,
  missingVersions,
  upsertAuction,
  versionOf,
} from "../state/auctionVersion";

const GAP_WAIT_MS = 1000; // 구멍을 발견한 뒤 빠진 메시지를 기다리는 시간
const GAP_MIN_INTERVAL_MS = 2000; // 경매당 조회 최소 간격

/**
 * 경매 상세 화면용 실시간 구독 훅.
 * - 마운트 시 /topic/auction/{id} 구독, 언마운트 시 해제.
 * - BID_UPDATE/AUCTION_ENDED를 전역 스토어에 반영.
 * - (재)연결 시 상세+입찰내역을 1회 재조회해 끊긴 동안의 변화를 메운다(갭 보정).
 */
export function useAuctionRealtime(auctionId: string): { connectionStatus: ConnectionStatus } {
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>("disconnected");
  const lastStatusRef = useRef<ConnectionStatus>("disconnected");

  useEffect(() => {
    if (!auctionId) {
      return;
    }

    // [무엇] 버전 구멍 추적 상태 (spec 5-3). auctionId별 effect 안에 두므로 경매가 바뀌면 새로 시작한다.
    const missing = new Set<number>(); // 아직 도착하지 않은 버전
    let gapTimer: ReturnType<typeof setTimeout> | null = null; // 구멍 대기 타이머
    let lastFetchAt = 0; // 마지막 조회 시작 시각(ms)
    let fetching = false; // 조회 중 플래그
    let disposed = false; // cleanup 이후 재예약 방지

    const currentVersion = () => versionOf(getAppState().auctions.find((a) => a.id === auctionId));

    // 연결 직후 호출: 상세(현재가/상태/낙찰자) + 입찰내역을 최신화
    const resync = async () => {
      fetching = true;
      lastFetchAt = Date.now();
      try {
        const fresh = await repositories.auction.getAuctionById(auctionId);
        if (!fresh) {
          return;
        }
        // 스냅샷 version 이하의 빠진 버전 기록은 스냅샷이 새것이든 옛것이든 버린다.
        // (옛 스냅샷이어도 "그 버전까지는 서버에 반영됐다"는 증거다. 메시지 없는 version 상승이
        // 구멍으로 남으면 인기 경매에서 2초마다 재조회가 반복된다.)
        const base = versionOf(fresh);
        for (const v of [...missing]) {
          if (v <= base) {
            missing.delete(v);
          }
        }
        const current = getAppState().auctions.find((a) => a.id === auctionId);
        if (!isFreshSnapshot(current, fresh)) {
          // 상세가 스토어보다 옛 버전: 현재가·version은 건드리지 않고(spec 5-1),
          // 입찰 내역만 bidId 기준으로 병합한다(becomesHighest=false → 기존 isHighest 유지, 새 항목은 false).
          const olderBids = await repositories.auction.listAuctionBids(auctionId);
          setAppState((prev) => ({
            ...prev,
            bids: olderBids.reduce(
              (acc, b) => mergeBid(acc, auctionId, { ...b, isHighest: false }, false),
              prev.bids,
            ),
          }));
          return;
        }
        setAppState((prev) => ({ ...prev, auctions: upsertAuction(prev.auctions, fresh) }));
        const serverBids = await repositories.auction.listAuctionBids(auctionId);
        setAppState((prev) => ({
          ...prev,
          bids: [...serverBids, ...prev.bids.filter((b) => b.auctionId !== auctionId)],
        }));
      } finally {
        fetching = false;
      }
    };

    // [왜] 서버를 넘는 메시지는 순서가 뒤바뀌므로 구멍을 바로 조회하지 않고 1초 기다린다.
    // 1초 뒤에도 비어 있으면 조회하되, 동시 1건·최소 2초 간격을 지킨다(조건 불충족 시 남은 시간만큼 재예약).
    const scheduleGapCheck = (delayMs: number) => {
      if (disposed || gapTimer !== null || missing.size === 0) {
        return;
      }
      gapTimer = setTimeout(() => {
        gapTimer = null;
        if (disposed || missing.size === 0) {
          return;
        }
        const wait = fetching ? GAP_WAIT_MS : lastFetchAt + GAP_MIN_INTERVAL_MS - Date.now();
        if (wait > 0) {
          scheduleGapCheck(wait);
          return;
        }
        resync()
          .catch(() => {
            // 조회 실패: 구멍이 남아 있으면 아래에서 다시 시도한다(최소 간격 적용).
          })
          .finally(() => scheduleGapCheck(GAP_MIN_INTERVAL_MS));
      }, delayMs);
    };

    // 메시지 반영 전 기준 version으로 구멍을 기록하고, 받은 version은 도착으로 표시한다.
    const noteVersion = (incomingVersion: number) => {
      for (const v of missingVersions(currentVersion(), incomingVersion)) {
        missing.add(v);
      }
      missing.delete(incomingVersion);
      scheduleGapCheck(GAP_WAIT_MS);
    };

    const unsubscribe = subscribeAuction(auctionId, {
      onStatusChange: (next) => {
        setConnectionStatus(next);
        if (next === "connected" && lastStatusRef.current !== "connected") {
          void resync(); // disconnected → connected 전이(최초 연결 포함)에서만 보정
        }
        lastStatusRef.current = next;
      },
      onBidUpdate: (msg: BidUpdateMessage) => {
        noteVersion(msg.version); // 반영 전 기준으로 구멍 계산
        setAppState((prev) => {
          // 서버를 넘는 메시지는 순서가 뒤바뀐다 → version으로 판정(spec 4-1, 5-1).
          // 현재가·입찰수·version은 더 새 버전일 때만 바꾸고, 입찰 내역은 버전과 무관하게
          // bidId 기준으로 항상 병합한다(늦게 온 옛 입찰도 실제 입찰이다).
          const current = prev.auctions.find((a) => a.id === auctionId);
          const newer = isNewerMessage(current, msg.version);
          const newBid: Bid = {
            id: msg.bidId,
            auctionId,
            bidderId: "",
            bidderName: msg.maskedBidder,
            amount: msg.currentPrice,
            createdAt: msg.bidCreatedAt,
            isHighest: newer,
          };
          return {
            ...prev,
            auctions: newer
              ? prev.auctions.map((a) =>
                  a.id === auctionId
                    ? { ...a, currentBid: msg.currentPrice, bidCount: msg.bidCount, version: msg.version }
                    : a,
                )
              : prev.auctions,
            bids: mergeBid(prev.bids, auctionId, newBid, newer),
          };
        });
      },
      onAuctionEnded: (msg: AuctionEndedMessage) => {
        noteVersion(msg.version);
        setAppState((prev) => {
          const current = prev.auctions.find((a) => a.id === auctionId);
          if (!isNewerMessage(current, msg.version)) {
            return prev;
          }
          return {
            ...prev,
            auctions: prev.auctions.map((a) =>
              a.id === auctionId
                ? {
                    ...a,
                    version: msg.version,
                    currentBid: msg.finalPrice,
                    winnerUserId: msg.winnerId,
                    // 메시지엔 status가 없으므로 백엔드 close() 규칙을 winnerId 유무로 추론
                    status: msg.winnerId ? "PAYMENT_PENDING" : "ENDED",
                  }
                : a,
            ),
          };
        });
      },
    });

    return () => {
      disposed = true;
      if (gapTimer !== null) {
        clearTimeout(gapTimer);
        gapTimer = null;
      }
      unsubscribe();
    };
  }, [auctionId]);

  return { connectionStatus };
}
