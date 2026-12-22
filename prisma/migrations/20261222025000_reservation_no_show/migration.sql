-- 자동 개방과 일반 취소를 구분한다. 과거 취소 사유 문구로 상태를 추정하지 않는다.
ALTER TABLE "SpaceReservation" ADD COLUMN "noShowAt" TIMESTAMP(3);
