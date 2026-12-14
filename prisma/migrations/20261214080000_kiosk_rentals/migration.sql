-- CreateEnum
CREATE TYPE "RentalStatus" AS ENUM ('pending', 'active', 'returned', 'cancelled', 'expired');

-- AlterTable
ALTER TABLE "Program" ADD COLUMN     "onsiteEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "waitlistEnabled" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "SpaceReservation" ADD COLUMN     "checkedInAt" TIMESTAMP(3),
ADD COLUMN     "checkedOutAt" TIMESTAMP(3),
ADD COLUMN     "companions" JSONB;

-- CreateTable
CREATE TABLE "CenterVisit" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "userId" TEXT,
    "day" TEXT NOT NULL,
    "containsYouth" BOOLEAN,
    "party" JSONB,
    "enteredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "exitedAt" TIMESTAMP(3),

    CONSTRAINT "CenterVisit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProgramWait" (
    "id" TEXT NOT NULL,
    "programId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProgramWait_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OnsiteGroup" (
    "id" TEXT NOT NULL,
    "programId" TEXT NOT NULL,
    "count" INTEGER NOT NULL,
    "party" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OnsiteGroup_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RentalItem" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "stock" INTEGER NOT NULL,
    "maxQuantity" INTEGER NOT NULL,
    "durationMinutes" INTEGER NOT NULL,
    "pickupMinutes" INTEGER NOT NULL,
    "pickup" TEXT NOT NULL,
    "returnPlace" TEXT NOT NULL,
    "linkedIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "membersOnly" BOOLEAN NOT NULL DEFAULT false,
    "selfService" BOOLEAN NOT NULL DEFAULT false,
    "published" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "RentalItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Rental" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "userId" TEXT,
    "guestKey" TEXT,
    "party" JSONB NOT NULL,
    "status" "RentalStatus" NOT NULL,
    "expiresAt" TIMESTAMP(3),
    "dueAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "durationMinutes" INTEGER NOT NULL,
    "pickup" TEXT NOT NULL,
    "returnPlace" TEXT NOT NULL,

    CONSTRAINT "Rental_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RentalLine" (
    "rentalId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "primary" BOOLEAN NOT NULL,

    CONSTRAINT "RentalLine_pkey" PRIMARY KEY ("rentalId","itemId")
);

-- CreateIndex
CREATE UNIQUE INDEX "CenterVisit_requestId_key" ON "CenterVisit"("requestId");

-- CreateIndex
CREATE INDEX "CenterVisit_userId_day_idx" ON "CenterVisit"("userId", "day");

-- CreateIndex
CREATE UNIQUE INDEX "ProgramWait_programId_userId_key" ON "ProgramWait"("programId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "Rental_requestId_key" ON "Rental"("requestId");

-- CreateIndex
CREATE INDEX "Rental_userId_createdAt_idx" ON "Rental"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "Rental_guestKey_createdAt_idx" ON "Rental"("guestKey", "createdAt");

-- CreateIndex
CREATE INDEX "Rental_status_expiresAt_idx" ON "Rental"("status", "expiresAt");

-- AddForeignKey
ALTER TABLE "CenterVisit" ADD CONSTRAINT "CenterVisit_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProgramWait" ADD CONSTRAINT "ProgramWait_programId_fkey" FOREIGN KEY ("programId") REFERENCES "Program"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProgramWait" ADD CONSTRAINT "ProgramWait_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OnsiteGroup" ADD CONSTRAINT "OnsiteGroup_programId_fkey" FOREIGN KEY ("programId") REFERENCES "Program"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Rental" ADD CONSTRAINT "Rental_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RentalLine" ADD CONSTRAINT "RentalLine_rentalId_fkey" FOREIGN KEY ("rentalId") REFERENCES "Rental"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RentalLine" ADD CONSTRAINT "RentalLine_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "RentalItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
