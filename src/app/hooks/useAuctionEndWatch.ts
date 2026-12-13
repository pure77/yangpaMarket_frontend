import { useEffect, useState } from "react";
import type { Auction } from "../domain/types";
import { repositories } from "../repositories";
import { getAppState, setAppState } from "../state/appStore";
import { isFreshSnapshot, upsertAuction } from "../state/auctionVersion";

const FIRST_CHECK_DELAY_MS = 2000; // 마감 후 첫 조회까지
const RETRY_INTERVAL_MS = 3000; // 이후 조회 간격
const MAX_ATTEMPTS = 5; // 조회 최대 횟수(실패도 1회로 센다)
const MAX_TIMEOUT_MS = 2_147_483_647; // setTimeout 최대 지연(2^31-1)

/**
 * 마감 시각 확인 훅 (spec 5-2).
 * [왜] AUCTION_ENDED 메시지가 유실되면(예: Redis 장애) 상세 화면이 영원히 진행 중으로 남는다.
 *      그래서 endAt이 지났는데 status가 ACTIVE면 화면을 즉시 "마감 · 결과 확인 중"으로 바꾸고,
 *      서버 상세를 조회해 종료 status를 받아 온다. 낙찰/유찰 판정은 항상 서버 status가 한다.
 * [어떻게] 마감 시각에 타이머로 깨어나 2초 뒤 첫 조회, 아직 ACTIVE면 3초 간격으로 최대 5회.
 *      종료 status가 스토어에 들어오면(조회든 WS든) status가 바뀌어 effect가 정리되며 타이머가 멈춘다.
 *      경매 id가 바뀌거나 언마운트되면 타이머를 모두 정리한다. 5회를 다 써도 awaitingResult는 true로 남고,
 *      새로고침이나 WS 재연결 resync가 결과를 채운다.
 */
export function useAuctionEndWatch(auction: Auction | null | undefined): { awaitingResult: boolean } {
  const [, setRenderTick] = useState(0);

  const auctionId = auction?.id;
  const endAt = auction?.endAt;
  const active = auction?.status === "ACTIVE";

  useEffect(() => {
    if (!auctionId || !endAt || !active) {
      return;
    }
    const endMs = new Date(endAt).getTime();
    if (Number.isNaN(endMs)) {
      return;
    }

    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;

    const schedule = (delayMs: number, fn: () => void) => {
      timer = setTimeout(() => {
        timer = null;
        if (!disposed) {
          fn();
        }
      }, delayMs);
    };

    const attempt = async () => {
      attempts += 1;
      try {
        const fresh = await repositories.auction.getAuctionById(auctionId);
        if (disposed) {
          return;
        }
        if (fresh) {
          const current = getAppState().auctions.find((a) => a.id === auctionId);
          if (isFreshSnapshot(current, fresh)) {
            setAppState((prev) => ({ ...prev, auctions: upsertAuction(prev.auctions, fresh) }));
          }
        }
      } catch {
        // 조회 실패도 1회로 센다. 아래에서 다음 시도로 넘어간다.
      }
      if (disposed) {
        return;
      }
      // 종료 status가 반영됐으면 prop이 바뀌어 effect가 정리된다. 여기서는 남은 횟수만 본다.
      if (attempts < MAX_ATTEMPTS) {
        schedule(RETRY_INTERVAL_MS, () => void attempt());
      }
    };

    // [왜] setTimeout 지연이 2^31-1ms(약 24.8일)를 넘으면 브라우저가 거의 0으로 처리해 즉시 실행된다.
    //      지연을 상한으로 자르고, 깨어났을 때 아직 마감 전이면 다시 예약한다(조회를 시작하지 않는다).
    const waitForDeadline = () => {
      schedule(Math.min(Math.max(0, endMs - Date.now()), MAX_TIMEOUT_MS), onDeadline);
    };

    const onDeadline = () => {
      if (Date.now() < endMs) {
        waitForDeadline();
        return;
      }
      setRenderTick((n) => n + 1); // awaitingResult 재계산
      schedule(FIRST_CHECK_DELAY_MS, () => void attempt());
    };

    waitForDeadline();

    return () => {
      disposed = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
  }, [auctionId, endAt, active]);

  const awaitingResult = active && !!endAt && Date.now() >= new Date(endAt).getTime();
  return { awaitingResult };
}
