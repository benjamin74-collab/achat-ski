-- CreateEnum
CREATE TYPE "CategoryEnrichmentMatchMode" AS ENUM ('ANY', 'ALL');

-- CreateTable
CREATE TABLE "CategoryEnrichmentRule" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "feedSourceId" INTEGER,
    "sourceCategoryId" INTEGER,
    "targetCategoryId" INTEGER NOT NULL,
    "includeTerms" TEXT[],
    "excludeTerms" TEXT[],
    "matchMode" "CategoryEnrichmentMatchMode" NOT NULL DEFAULT 'ANY',
    "searchTitle" BOOLEAN NOT NULL DEFAULT true,
    "searchDescription" BOOLEAN NOT NULL DEFAULT true,
    "searchCategoryPath" BOOLEAN NOT NULL DEFAULT true,
    "searchBrand" BOOLEAN NOT NULL DEFAULT false,
    "makePrimary" BOOLEAN NOT NULL DEFAULT true,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CategoryEnrichmentRule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CategoryEnrichmentRule_siteId_idx" ON "CategoryEnrichmentRule"("siteId");

-- CreateIndex
CREATE INDEX "CategoryEnrichmentRule_feedSourceId_idx" ON "CategoryEnrichmentRule"("feedSourceId");

-- CreateIndex
CREATE INDEX "CategoryEnrichmentRule_sourceCategoryId_idx" ON "CategoryEnrichmentRule"("sourceCategoryId");

-- CreateIndex
CREATE INDEX "CategoryEnrichmentRule_targetCategoryId_idx" ON "CategoryEnrichmentRule"("targetCategoryId");

-- CreateIndex
CREATE INDEX "CategoryEnrichmentRule_active_priority_idx" ON "CategoryEnrichmentRule"("active", "priority");

-- AddForeignKey
ALTER TABLE "CategoryEnrichmentRule" ADD CONSTRAINT "CategoryEnrichmentRule_feedSourceId_fkey" FOREIGN KEY ("feedSourceId") REFERENCES "FeedSource"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CategoryEnrichmentRule" ADD CONSTRAINT "CategoryEnrichmentRule_sourceCategoryId_fkey" FOREIGN KEY ("sourceCategoryId") REFERENCES "Category"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CategoryEnrichmentRule" ADD CONSTRAINT "CategoryEnrichmentRule_targetCategoryId_fkey" FOREIGN KEY ("targetCategoryId") REFERENCES "Category"("id") ON DELETE CASCADE ON UPDATE CASCADE;

