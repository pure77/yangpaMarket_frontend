import { useEffect, useRef, useState } from "react";
import type { AuctionEndedMessage, Bid, BidUpdateMessage } from "../domain/types";
import { repositories } from "../repositories";
import { subscribeAuction, type ConnectionStatus } from "../repositories/realtimeClient";
import { getAppState, setAppState } from "../state/appStore";
import { isFreshSnapshot, isNewerMessage, mergeBid, upsertAuction } from "../state/auctionVersion";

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

    // 연결 직후 호출: 상세(현재가/상태/낙찰자) + 입찰내역을 최신화
    const resync = async () => {
      const fresh = await repositories.auction.getAuctionById(auctionId);
      if (!fresh) {
        return;
      }
      // 상세가 현재 스토어보다 옛 버전이면 반영하지 않고, 입찰 내역도 교체하지 않는다(spec 5-1).
      const current = getAppState().auctions.find((a) => a.id === auctionId);
      if (!isFreshSnapshot(current, fresh)) {
        return;
      }
      setAppState((prev) => ({ ...prev, auctions: upsertAuction(prev.auctions, fresh) }));
      const serverBids = await repositories.auction.listAuctionBids(auctionId);
      setAppState((prev) => ({
        ...prev,
        bids: [...serverBids, ...prev.bids.filter((b) => b.auctionId !== auctionId)],
      }));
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

    return unsubscribe;
  }, [auctionId]);

  return { connectionStatus };
}
