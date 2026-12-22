BEGIN;
-- AlterTable
ALTER TABLE "User" ADD COLUMN     "guardianApprovedAt" TIMESTAMP(3),
ADD COLUMN     "guardianApprovedBy" TEXT,
ADD COLUMN     "guardianConsentAt" TIMESTAMP(3),
ADD COLUMN     "guardianName" TEXT,
ADD COLUMN     "guardianRelation" TEXT,
ADD COLUMN     "kioskOnly" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "memberNo" VARCHAR(8),
ADD COLUMN     "residence" TEXT,
ADD COLUMN     "sex" TEXT;

-- AlterTable
ALTER TABLE "Program" ADD COLUMN     "branch" TEXT NOT NULL DEFAULT '중구청소년센터';

-- AlterTable
ALTER TABLE "Space" ADD COLUMN     "branch" TEXT NOT NULL DEFAULT '중구청소년센터',
ADD COLUMN     "category" TEXT NOT NULL DEFAULT '활동공간',
ADD COLUMN     "maxHours" INTEGER NOT NULL DEFAULT 3,
ADD COLUMN     "reportProgram" TEXT NOT NULL DEFAULT '시설 이용',
ADD COLUMN     "retiredAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "SpaceReservation" ADD COLUMN     "revision" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "usedBranch" TEXT,
ADD COLUMN     "usedCategory" TEXT,
ADD COLUMN     "usedReportProgram" TEXT,
ADD COLUMN     "usedSpaceName" TEXT,
ADD COLUMN     "voidedAt" TIMESTAMP(3),
ALTER COLUMN "status" SET DEFAULT 'approved';

-- CreateTable
CREATE TABLE "MemberNumberCounter" (
    "year" INTEGER NOT NULL,
    "last" INTEGER NOT NULL,

    CONSTRAINT "MemberNumberCounter_pkey" PRIMARY KEY ("year")
);

-- CreateTable
CREATE TABLE "SpaceBlock" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "startTime" TEXT NOT NULL,
    "endTime" TEXT NOT NULL,
    "reason" TEXT NOT NULL,

    CONSTRAINT "SpaceBlock_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SpaceCompanion" (
    "reservationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,

    CONSTRAINT "SpaceCompanion_pkey" PRIMARY KEY ("reservationId","userId")
);

-- CreateTable
CREATE TABLE "SpaceAttendee" (
    "reservationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "ageGroup" TEXT NOT NULL,
    "sex" TEXT NOT NULL,
    "residence" TEXT NOT NULL,

    CONSTRAINT "SpaceAttendee_pkey" PRIMARY KEY ("reservationId","userId")
);

-- CreateIndex
CREATE INDEX "SpaceBlock_spaceId_date_idx" ON "SpaceBlock"("spaceId", "date");

-- CreateIndex
CREATE INDEX "SpaceCompanion_userId_idx" ON "SpaceCompanion"("userId");

-- CreateIndex
CREATE INDEX "SpaceAttendee_userId_idx" ON "SpaceAttendee"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "User_memberNo_key" ON "User"("memberNo");

-- AddForeignKey
ALTER TABLE "SpaceBlock" ADD CONSTRAINT "SpaceBlock_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "Space"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SpaceCompanion" ADD CONSTRAINT "SpaceCompanion_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "SpaceReservation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SpaceCompanion" ADD CONSTRAINT "SpaceCompanion_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SpaceAttendee" ADD CONSTRAINT "SpaceAttendee_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "SpaceReservation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SpaceAttendee" ADD CONSTRAINT "SpaceAttendee_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;



-- 발급 당시의 가입 연도(KST)로 일련번호를 분리한다. 미완료·탈퇴 계정은 자동 발급하지 않는다.
WITH eligible AS (
  SELECT id, "createdAt", EXTRACT(YEAR FROM "createdAt" + INTERVAL '9 hours')::integer AS y
  FROM "User" WHERE status = 'active' AND "birthDate" IS NOT NULL
  AND "birthDate" <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Seoul')::date - INTERVAL '14 years'
  AND ("emailVerified" OR "signupPhoneVerifiedAt" IS NOT NULL OR "temporarySignupAt" IS NOT NULL)
), numbered AS (
  SELECT id, y, row_number() OVER (PARTITION BY y ORDER BY "createdAt", id) AS seq FROM eligible
)
UPDATE "User" u SET "memberNo" = lpad(n.seq::text,5,'0') || right(n.y::text,3)
FROM numbered n WHERE n.id = u.id;
INSERT INTO "MemberNumberCounter" ("year", "last")
SELECT EXTRACT(YEAR FROM "createdAt" + INTERVAL '9 hours')::integer, count(*)::integer
FROM "User" WHERE "memberNo" IS NOT NULL GROUP BY 1;
-- 아직 시작 전인 일반 대기 예약은 종전부터 확보한 시간대를 유지하여 확정한다.
-- 지난 일정과 반려·취소 이력은 그대로 남긴다.
UPDATE "SpaceReservation" SET "status"='approved', "updatedAt"=now() AT TIME ZONE 'UTC'
WHERE "status"='pending' AND ("date" || ' ' || "startTime") >=
      to_char(now() AT TIME ZONE 'Asia/Seoul','YYYY-MM-DD HH24:MI');

ALTER TABLE "User" ADD CONSTRAINT "memberNo_format" CHECK ("memberNo" ~ '^[0-9]{8}$');
ALTER TABLE "Space" ADD CONSTRAINT "max_hours_range" CHECK ("maxHours" BETWEEN 1 AND 12);
CREATE INDEX "SpaceReservation_date_checkedInAt_idx" ON "SpaceReservation" ("date","checkedInAt");
COMMIT;
