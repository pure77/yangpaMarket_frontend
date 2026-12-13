import type { Auction, CreateAuctionInput, UpdateAuctionInput } from "../domain/types";
import { repositories } from "../repositories";
import { getAppState, setAppState, useAppSelector } from "../state/appStore";
import { isFreshSnapshot, isNewerMessage, markHighest, mergeBid, upsertAuction } from "../state/auctionVersion";

const guestUser = {
  id: "guest-user",
  nickname: "게스트",
  email: "",
  phone: "",
};

export function getRemainingMinutes(endAt: string): number {
  // 홈/상세에서 공통으로 사용하는 남은 시간 계산 유틸입니다.
  const diff = new Date(endAt).getTime() - Date.now();
  return Math.max(0, Math.ceil(diff / 60_000));
}

export function getMinutesUntilStart(startAt: string): number {
  // 공개 예정 시각까지 남은 분(올림). 이미 공개됐으면 0.
  const diff = new Date(startAt).getTime() - Date.now();
  return Math.max(0, Math.ceil(diff / 60_000));
}

export function useAuctions() {
  // 경매/입찰 데이터는 스토어 구독으로 가져와 화면과 즉시 동기화합니다.
  const auctions = useAppSelector((state) => state.auctions);
  const bids = useAppSelector((state) => state.bids);
  const sessionUser = useAppSelector((state) => state.session.user);
  // 비로그인 상태에서도 목록/상세를 보게 하기 위해 게스트 정보를 기본값으로 둡니다.
  const currentUser = sessionUser ?? guestUser;

  const getAuctionById = (auctionId: string) => {
    return auctions.find((item) => item.id === auctionId) ?? null;
  };

  const getAuctionBids = (auctionId: string) => {
    return bids
      .filter((item) => item.auctionId === auctionId)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  };

  const refreshAuctions = async () => {
    const serverAuctions = await repositories.auction.listAuctions();
    setAppState((prev) => ({ ...prev, auctions: serverAuctions }));
    return serverAuctions;
  };

  const ensureAuctionLoaded = async (auctionId: string) => {
    // 스토어에 이미 있으면 서버 요청 없이 재사용 (상세 화면 진입 최적화)
    const existing = getAppState().auctions.find((item) => item.id === auctionId);
    if (existing) return existing;
    const fetched = await repositories.auction.getAuctionById(auctionId);
    if (fetched) {
      // 같은 id가 있으면 교체, 없으면 앞에 추가. 현재보다 옛 버전 스냅샷은 반영하지 않는다.
      setAppState((prev) => {
        const current = prev.auctions.find((item) => item.id === fetched.id);
        return isFreshSnapshot(current, fetched)
          ? { ...prev, auctions: upsertAuction(prev.auctions, fetched) }
          : prev;
      });
    }
    return fetched;
  };

  const createAuction = async (input: CreateAuctionInput) => {
    const created = await repositories.auction.createAuction(input, currentUser);
    setAppState((prev) => ({
      ...prev,
      auctions: [created, ...prev.auctions.filter((item) => item.id !== created.id)],
    }));
    return created;
  };

  const updateAuction = async (auctionId: string, input: UpdateAuctionInput) => {
    const updated = await repositories.auction.updateAuction(auctionId, input);
    setAppState((prev) => ({
      ...prev,
      auctions: prev.auctions.map((item) => (item.id === auctionId ? updated : item)),
    }));
    return updated;
  };

  const deleteAuction = async (auctionId: string) => {
    await repositories.auction.deleteAuction(auctionId);
    setAppState((prev) => ({
      ...prev,
      auctions: prev.auctions.filter((item) => item.id !== auctionId),
    }));
  };

  // ACTIVE 상태이고 공개 시각(startAt)이 지난 경매만 라이브로 판단
  const isAuctionLive = (auction: Auction) => {
    return auction.status === "ACTIVE" && new Date(auction.startAt).getTime() <= Date.now();
  };

  // 본인 경매이면서 입찰 0건 + ACTIVE일 때만 수정/삭제 버튼 노출
  const canManageAuction = (auction: Auction) => {
    return (
      !!sessionUser &&
      auction.sellerId === sessionUser.id &&
      auction.bidCount === 0 &&
      auction.status === "ACTIVE"
    );
  };

  const placeBid = async (auctionId: string, amount: number) => {
    const result = await repositories.auction.placeBid({
      auctionId,
      amount,
      bidderId: currentUser.id,
      bidderName: currentUser.nickname,
    });
    // 낙관적 반영: WS BID_UPDATE 에코가 늦거나 순간 끊겨도 입찰자 본인 화면이
    // 즉시 갱신되도록 반환된 경매/입찰을 스토어에 반영한다.
    // (이후 WS 에코/재연결 resync가 서버 최신값으로 덮어써 정합성을 회복한다)
    // version이 현재보다 새 것일 때만 경매를 바꾼다(WS 에코가 먼저 도착했을 수 있다, spec 5-1).
    // 내역은 bidId 기준 병합이라 WS 에코와 겹쳐도 한 줄만 생긴다.
    setAppState((prev) => {
      const current = prev.auctions.find((item) => item.id === auctionId);
      const newer = isNewerMessage(current, result.auction.version ?? -1);
      const auctions = newer
        ? prev.auctions.map((item) => (item.id === auctionId ? result.auction : item))
        : prev.auctions;
      const price = auctions.find((item) => item.id === auctionId)?.currentBid ?? result.auction.currentBid;
      return {
        ...prev,
        auctions,
        // isHighest는 병합 뒤 현재가 기준으로 다시 계산한다(repository가 준 true 값은 쓰지 않는다).
        bids: markHighest(mergeBid(prev.bids, auctionId, { ...result.bid, isHighest: false }, false), auctionId, price),
      };
    });
    return result;
  };

  const getSuggestedNextBid = (auctionId: string) => {
    const auction = getAuctionById(auctionId);
    if (!auction) {
      return 0;
    }
    // 현재 정책은 1만원 단위 자동 증가 제안입니다.
    return auction.currentBid + 10000;
  };

  const listMySellingAuctions = async () => {
    if (!sessionUser) {
      return [];
    }
    return repositories.auction.listAuctionsBySeller(sessionUser.id);
  };

  const listMyBiddingAuctions = async () => {
    if (!sessionUser) {
      return [];
    }
    return repositories.auction.listBiddingAuctions(sessionUser.id);
  };

  const listMyWinningAuctions = async () => {
    if (!sessionUser) {
      return [];
    }
    return repositories.auction.listWinningAuctions(sessionUser.id);
  };

  return {
    auctions,
    bids,
    getAuctionById,
    getAuctionBids,
    createAuction,
    updateAuction,
    deleteAuction,
    refreshAuctions,
    ensureAuctionLoaded,
    isAuctionLive,
    canManageAuction,
    placeBid,
    getSuggestedNextBid,
    listMySellingAuctions,
    listMyBiddingAuctions,
    listMyWinningAuctions,
  };
}
