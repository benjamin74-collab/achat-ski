import { isRobotSite, strictRobotGtin, suspendMissingOffers } from "./import-policy";
import { decompressFeed } from "./feed-decompression";
import {
  PrismaClient,
} from "@prisma/client";

import {
  aggregateFeedItems,
  type CategorizedFeedItem,
} from "./aggregate";

import {
  loadFeedCategoryMappings,
  resolveFeedCategories,
} from "./category-mapping";

import {
  enrichFeedCategories,
  loadCategoryEnrichmentRules,
} from "./category-enrichment";

import {
  parseCsv,
} from "./csv";

import {
  loadFeedRuntime,
  type FeedRuntime,
} from "./feed-runtime";

import {
  normalizeGenericFeed,
  validateRuntimeColumnMappings,
} from "./generic-normalizer";

import {
  createEmptyImportStats,
  type AggregatedFeedItem,
  type FeedImportResult,
  type ImportStats,
} from "./feed-types";

import {
  importAggregatedFeedItem,
} from "./import-service";
import { syncDeltaOffers } from "./delta-offers";

import {
  validateFeedItem,
} from "./validate";

import {
  buildProductSlug,
  normalizeBrandKey,
} from "./normalize";

import {
  createHash,
} from "node:crypto";

import {
  applyCategoryGuardToAggregatedItems,
} from "./category-guard";

const IMPORT_CONCURRENCY = 6;
const BULK_CHUNK_SIZE = 500;

export type SyncFeedTrigger =
  | "MANUAL"
  | "CRON"
  | "API"
  | "RETRY";

export type SyncFeedMode =
  | "FULL"
  | "DELTA";

type SyncFeedSourceOptions = {
  prisma: PrismaClient;
  feedSourceId: number;
  trigger?: SyncFeedTrigger;
  mode?: SyncFeedMode;
};

type SyncFeedContentOptions = {
  prisma: PrismaClient;
  runtime: FeedRuntime;
  content: string;

  trigger?: SyncFeedTrigger;
  mode?: SyncFeedMode;

  sourceUrl?: string;
  filename?: string;
};


function assertFeedModeAllowed(
  runtime: FeedRuntime,
  mode: SyncFeedMode
): void {
  if (mode !== "FULL") {
    return;
  }

  if (!runtime.merchant.allowProductCreation) {
    throw new Error(
      `[SECURITE IMPORT] FULL interdit pour ` +
      `"${runtime.merchant.name}" ` +
      `sur le site "${runtime.siteId}". ` +
      `Ce marchand n'est pas autorisé à créer des produits.`
    );
  }
}



export async function syncFeedSourceById({
  prisma,
  feedSourceId,
  trigger = "CRON",
  mode = "DELTA",
}: SyncFeedSourceOptions): Promise<FeedImportResult> {
  const runtime =
    await loadFeedRuntime(
      prisma,
      feedSourceId
    );

  assertFeedModeAllowed(runtime, mode);

  await prisma.feedSource.update({
    where: {
      id: feedSourceId,
    },
    data: {
      lastRunAt: new Date(),
      lastStatus: "RUNNING",
      lastErrorMessage: null,
    },
  });

  try {
    const response = await fetch(
      runtime.sourceUrl,
      {
        cache: "no-store",

        headers: {
          "user-agent":
            "Meilleur-Ski Universal Feed Importer/1.0",

          accept:
			"text/csv,text/tab-separated-values,application/zip,application/gzip,application/octet-stream,application/json,application/xml,text/xml,*/*",
        },
      }
    );

    if (!response.ok) {
      throw new Error(
        `TÃ©lÃ©chargement impossible : ${response.status} ${response.statusText}`
      );
    }

const buffer =
  await response.arrayBuffer();

const decompressed =
  await decompressFeed(
    buffer,
    runtime.format
  );

const content =
  decodeFeedContent(
    decompressed.buffer,
    runtime.encoding
  );

const downloadedFilename =
  extractFilename(
    response.headers.get(
      "content-disposition"
    )
  );

const filename =
  decompressed.filename ??
  (
    decompressed.compression === "GZIP"
      ? downloadedFilename?.replace(
          /\.(gz|gzip)$/i,
          ""
        )
      : downloadedFilename
  ) ??
  `${runtime.slug}.${extensionForFormat(
    runtime.format
  )}`;

console.info(
  `[FEED] site=${runtime.siteId} ` +
  `feed=${runtime.slug} ` +
  `compression=${decompressed.compression} ` +
  `downloadedBytes=${buffer.byteLength} ` +
  `decodedBytes=${decompressed.buffer.byteLength} ` +
  `filename=${filename}`
);

    return await syncFeedContent({
      prisma,
      runtime,
      content,
      trigger,
	  mode,
      sourceUrl:
        runtime.sourceUrl,
      filename,
    });
  } catch (error) {
    await prisma.feedSource.update({
      where: {
        id: feedSourceId,
      },
      data: {
        lastStatus:
          "FAILED",

        lastFailureAt:
          new Date(),

        lastErrorMessage:
          error instanceof Error
            ? error.message
            : String(error),

        nextRunAt:
          calculateNextRunAt(
            runtime.frequency,
            new Date()
          ),
      },
    });

    throw error;
  }
}

export async function syncFeedContent({
  prisma,
  runtime,
  content,
  trigger = "MANUAL",
  mode = "DELTA",
  sourceUrl,
  filename,
}: SyncFeedContentOptions): Promise<FeedImportResult> {

  /*
   * Recharge toujours le runtime depuis la base
   * afin d'utiliser la configuration la plus rÃ©cente.
   */
  runtime =
    await loadFeedRuntime(
      prisma,
      runtime.feedSourceId
    );
	assertFeedModeAllowed(runtime, mode);

  const contentHash =
    hashFeedContent(isRobotSite(runtime.siteId) ? "robot-policy-v1\n" + content : content);

  /*
   * Mode DELTA niveau 1 :
   * si le fichier complet est strictement identique
   * au dernier import réussi, on ne fait aucun import.
   */
  if (
    mode === "DELTA" &&
    runtime.lastContentHash ===
      contentHash
  ) {
    const now =
      new Date();

    const feedKey = [
      runtime.siteId,
      runtime.slug,
    ].join(":");

    const feedImport =
      await prisma.feedImport.create({
        data: {
          merchantId:
            runtime.merchant.id,

          feedSourceId:
            runtime.feedSourceId,

          siteId:
            runtime.siteId,

          trigger,
          mode,
          contentHash,

          platform:
            runtime.affiliateNetwork.slug,

          filename:
            filename ??
            `${runtime.slug}.${extensionForFormat(
              runtime.format
            )}`,

          feedKey,

          sourceUrl:
            sourceUrl ??
            runtime.sourceUrl,

          status:
            "SUCCESS",

          notes:
            "Flux identique au dernier import réussi : delta ignoré.",

          totalRows:
            0,

          importedRows:
            0,

          finishedAt:
            now,
        },
      });

    await prisma.feedSource.update({
      where: {
        id:
          runtime.feedSourceId,
      },

      data: {
        lastRunAt:
          now,

        lastSuccessAt:
          now,

        lastStatus:
          "SUCCESS",

        lastErrorMessage:
          null,

        lastContentHash:
          contentHash,

        lastContentHashAt:
          now,

        nextRunAt:
          calculateNextRunAt(
            runtime.frequency,
            now
          ),
      },
    });

    return {
      feedImportId:
        feedImport.id,

      feedKey,

      status:
        "SUCCESS",

      ...createEmptyImportStats(0),
    };
  }

  if (
    runtime.format !== "CSV" &&
    runtime.format !== "TSV"
  ) {
    throw new Error(
      `Le format ${runtime.format} n'est pas encore pris en charge par le moteur V1.`
    );
  }

  const mappingErrors =
    validateRuntimeColumnMappings(
      runtime.normalizerConfig
        .mappings
    );

  if (
    mappingErrors.length > 0
  ) {
    throw new Error(
      [
        "Configuration de colonnes invalide :",
        ...mappingErrors,
      ].join("\n")
    );
  }

  const startedAt =
    new Date();

  const feedKey = [
    runtime.siteId,
    runtime.slug,
  ].join(":");

  const rows =
    parseCsv(
      content,
      {
        delimiter:
          runtime.delimiter,
      }
    );

  const stats =
    createEmptyImportStats(
      rows.length
    );

  const normalizedItems =
    normalizeGenericFeed(
      rows,
      runtime.normalizerConfig
    );

  stats.normalizedRows =
    normalizedItems.length;

  const feedImport =
    await prisma.feedImport.create({
      data: {
        merchantId:
          runtime.merchant.id,

        feedSourceId:
          runtime.feedSourceId,

		siteId:
          runtime.siteId,

        trigger,
		mode,
        contentHash,

        platform:
          runtime
            .affiliateNetwork
            .slug,

        filename:
          filename ??
          `${runtime.slug}.${extensionForFormat(
            runtime.format
          )}`,

        feedKey,

        sourceUrl:
          sourceUrl ??
          runtime.sourceUrl,

        status:
          "RUNNING",

        totalRows:
          rows.length,
      },
    });

  try {
    const [
      categorySource,
      categoryEnrichmentRules,
    ] =
      await Promise.all([
        loadFeedCategoryMappings(
          prisma,
          runtime.feedSourceId
        ),

        loadCategoryEnrichmentRules(
          prisma,
          runtime.siteId,
          runtime.feedSourceId
        ),
      ]);

    if (
      categorySource
        .mappings
        .length === 0
    ) {
      throw new Error(
        `Aucun CategoryExternalMapping actif n'est configurÃ© pour le flux "${runtime.name}".`
      );
    }

    const accepted:
      CategorizedFeedItem[] =
      [];

    /*
     * Validation et rÃ©solution des catÃ©gories.
     *
     * Les lignes invalides ou non mappÃ©es sont
     * simplement ignorÃ©es sans gÃ©nÃ©rer un log
     * individuel pour chaque produit.
     */
    for (
      const item of
      normalizedItems
    ) {
      if (isRobotSite(runtime.siteId)) {
        const gtin = strictRobotGtin(item.gtin);
        if (!gtin) { stats.skippedMissingEan++; stats.skippedRows++; continue; }
        item.gtin = gtin;
      }
      const validation =
        validateFeedItem(
          item
        );

if (!validation.valid) {
  if (stats.errors === 0) {
    console.error(
      "[FEED VALIDATION] Premier produit rejeté",
      {
        errors: validation.errors,
        item: {
          merchantSlug: item.merchantSlug,
          externalId: item.externalId,
          gtin: item.gtin,
          manufacturerReference: item.manufacturerReference,
          title: item.title,
          price: item.price,
          affiliateUrl: item.affiliateUrl,
          categoryPath: item.categoryPath,
        },
      }
    );
  }

  stats.skippedRows += 1;
  stats.errors += 1;

  continue;
}

      const mappedCategoryResolution =
        resolveFeedCategories(
          item.categoryPath,
          categorySource
        );

      if (
        !mappedCategoryResolution
      ) {
        stats.skippedRows += 1;

        continue;
      }

      const categoryResolution =
        enrichFeedCategories(
          item,
          mappedCategoryResolution,
          categorySource,
          categoryEnrichmentRules
        );

      accepted.push({
        item,
        categoryResolution,
      });
    }

    stats.acceptedRows =
      accepted.length;

	let grouped =
	  aggregateFeedItems(
		accepted, runtime.siteId
	  );

	if (!isRobotSite(runtime.siteId)) grouped =
	  applyCategoryGuardToAggregatedItems(
		grouped,
		categorySource
	  );

    stats.groupedProducts =
      grouped.length;

    if (
      grouped.length === 0
    ) {
      throw new Error(
        "Aucun produit n'a Ã©tÃ© retenu. La rÃ©conciliation est annulÃ©e afin d'Ã©viter une dÃ©sactivation massive."
      );
    }

    if (mode === "DELTA" && !isRobotSite(runtime.siteId)) {
      const delta = await syncDeltaOffers({
        prisma, grouped, siteId: runtime.siteId,
        merchantId: runtime.merchant.id,
        feedKey, feedSourceId: runtime.feedSourceId,
        affiliateProgramId: runtime.affiliateProgramId, stats,
      });
      const status = delta.safeToReconcile ? "SUCCESS" : "PARTIAL";
      const finishedAt = new Date();
      await Promise.all([
        prisma.feedImport.update({
          where: { id: feedImport.id },
          data: {
            status, importedRows: stats.acceptedRows,
            skippedRows: stats.skippedRows,
            createdProducts: 0, updatedProducts: 0,
            createdOffers: stats.createdOffers, updatedOffers: stats.updatedOffers,
            unchangedOffers: delta.unchangedOffers,
            deactivatedOffers: stats.deactivatedOffers,
            errorsCount: stats.errors, finishedAt,
            notes: delta.safeToReconcile ? "DELTA offres uniquement" : "DELTA partiel : réconciliation suspendue",
          },
        }),
        prisma.feedSource.update({
          where: { id: runtime.feedSourceId },
          data: {
            lastRunAt: startedAt, lastSuccessAt: delta.safeToReconcile ? finishedAt : undefined,
            lastStatus: status, lastErrorMessage: delta.safeToReconcile ? null : "Références non rapprochées ou lignes ignorées",
            lastContentHash: delta.safeToReconcile ? contentHash : runtime.lastContentHash,
            lastContentHashAt: delta.safeToReconcile ? finishedAt : runtime.lastContentHashAt,
            nextRunAt: calculateNextRunAt(runtime.frequency, finishedAt),
          },
        }),
      ]);
      return { feedImportId: feedImport.id, feedKey, status, ...stats };
    }

    /*
     * PrÃ©charge toutes les marques actives en une seule requÃªte.
     * Cela Ã©vite que upsertBrand() recharge toute la table Brand
     * pour chaque nouvelle clÃ© rencontrÃ©e pendant l'import.
     */
    const brandCache = runtime.merchant.allowProductCreation
      ? await buildBrandCache(prisma)
      : new Map<string, { id: number; name: string }>();

    const merchant = {
      id:
        runtime.merchant.id,

      name:
        runtime.merchant.name,

      slug:
        runtime.merchant.slug,

      platform:
        runtime.merchant.platform,

      network:
        runtime.merchant.platform
          .toLowerCase(),

      programId:
        null,

      status:
        "active",

      websiteUrl:
        null,

      active:
        true,
      allowProductCreation: runtime.merchant.allowProductCreation,

      createdAt:
        startedAt,

      updatedAt:
        startedAt,
    };

    /*
     * Pour les marques rÃ©ellement nouvelles, le premier produit
     * de chaque marque est traitÃ© sÃ©quentiellement. Cela Ã©vite
     * que plusieurs promesses concurrentes tentent de crÃ©er
     * simultanÃ©ment la mÃªme marque.
     */
    const brandKeysSeen =
      new Set(
        brandCache.keys()
      );

    const warmupItems:
      AggregatedFeedItem[] =
      [];

    const parallelItems:
      AggregatedFeedItem[] =
      [];

    for (
      const aggregated of
      grouped
    ) {
      const brandKey =
        normalizeBrandKey(
          aggregated.item.brand
        );

      if (
        brandKey &&
        runtime.merchant.allowProductCreation &&
        !brandKeysSeen.has(
          brandKey
        )
      ) {
        brandKeysSeen.add(
          brandKey
        );

        warmupItems.push(
          aggregated
        );

        continue;
      }

      parallelItems.push(
        aggregated
      );
    }





const importStartedAt = Date.now();
let processedProducts = 0;

const totalProducts =
  warmupItems.length +
  parallelItems.length;

const logProgress = () => {
  processedProducts += 1;

  if (
    processedProducts % 100 === 0 ||
    processedProducts === totalProducts
  ) {
    const elapsedSeconds =
      Math.round(
        (Date.now() - importStartedAt) / 1000
      );

    const productsPerSecond =
      elapsedSeconds > 0
        ? (
            processedProducts /
            elapsedSeconds
          ).toFixed(2)
        : "0";

    console.log(
      `[IMPORT PROGRESS] ${processedProducts}/${totalProducts} produits - ${elapsedSeconds}s - ${productsPerSecond} produits/s`
    );
  }
};




const importOne =
  async (
    aggregated:
      AggregatedFeedItem
  ): Promise<number | null> => {
    const started =
      Date.now();

    try {
      const imported =
        await importAggregatedFeedItem(
          prisma,
          aggregated,
          merchant,
          runtime.affiliateProgramId,
          runtime.feedSourceId,
          feedKey,
          runtime.siteId,
          startedAt,
          stats,
          brandCache
        );

      const duration =
        Date.now() - started;

      if (duration > 5000) {
        console.warn(
          "[SLOW PRODUCT]",
          {
            durationMs: duration,
            title:
              aggregated.item.title,
            gtin:
              aggregated.item.gtin,
            externalId:
              aggregated.item.externalId,
            brand:
              aggregated.item.brand,
          }
        );
      }

      return imported?.product.id ?? null;
    } catch (error) {
      stats.errors += 1;

      console.error(
        "[IMPORT PRODUCT ERROR]",
        {
          title:
            aggregated.item.title,
          gtin:
            aggregated.item.gtin,
          externalId:
            aggregated.item.externalId,
          brand:
            aggregated.item.brand,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        }
      );

      return null;
    } finally {
      logProgress();
    }
  };






    /*
     * AmorÃ§age des nouvelles marques.
     */
const warmupProductIds:
      number[] = [];

    for (
      const aggregated of
      warmupItems
    ) {
      const productId =
        await importOne(
          aggregated
        );

      if (productId) {
        warmupProductIds.push(
          productId
        );
      }
    }

    await syncSiteProductsBulk(
      prisma,
      runtime.siteId,
      warmupProductIds,
      startedAt
    );
/*
     * Si l'amorÃ§age d'une nouvelle marque a Ã©chouÃ© avant
     * la mise en cache de celle-ci, les autres produits de
     * cette marque restent traitÃ©s sÃ©quentiellement.
     */
    const safeParallelItems:
      AggregatedFeedItem[] =
      [];

    const fallbackSequentialItems:
      AggregatedFeedItem[] =
      [];

    for (
      const aggregated of
      parallelItems
    ) {
      const brandKey =
        normalizeBrandKey(
          aggregated.item.brand
        );

      if (
        brandKey &&
        runtime.merchant.allowProductCreation &&
        !brandCache.has(
          brandKey
        )
      ) {
        fallbackSequentialItems.push(
          aggregated
        );
      } else {
        safeParallelItems.push(
          aggregated
        );
      }
    }
const fallbackProductIds:
      number[] = [];
for (
      const aggregated of
      fallbackSequentialItems
    ) {
      const productId =
        await importOne(
          aggregated
        );

      if (productId) {
        fallbackProductIds.push(
          productId
        );
      }
    }

    await syncSiteProductsBulk(
      prisma,
      runtime.siteId,
      fallbackProductIds,
      startedAt
    );
/*
     * Les produits dont la marque est dÃ©sormais connue sont
     * traitÃ©s avec une concurrence limitÃ©e.
     *
     * Cela rÃ©duit fortement le temps mur sans saturer le pool
     * PostgreSQL/Neon.
     */
/*
     * Des variantes d'un même produit peuvent partager le même slug.
     * On conserve la concurrence entre produits différents, mais les
     * éléments partageant un slug sont importés séquentiellement afin
     * d'éviter une course Prisma sur Product.slug.
     * Les règles de matching/EAN restent inchangées.
     */
    const parallelGroups =
      new Map<string, AggregatedFeedItem[]>();

    for (const aggregated of safeParallelItems) {
      const productSlug =
        buildProductSlug(aggregated.item) ||
        `__feed_group_${parallelGroups.size}`;

      const existingGroup =
        parallelGroups.get(productSlug);

      if (existingGroup) {
        existingGroup.push(aggregated);
      } else {
        parallelGroups.set(productSlug, [aggregated]);
      }
    }

    const groupedParallelItems =
      Array.from(parallelGroups.values());

    for (
      let index = 0;
      index < groupedParallelItems.length;
      index += (isRobotSite(runtime.siteId) ? 1 : IMPORT_CONCURRENCY)
    ) {
      const batch =
        groupedParallelItems.slice(
          index,
          index + (isRobotSite(runtime.siteId) ? 1 : IMPORT_CONCURRENCY)
        );

      const productIds =
        (
          await Promise.all(
            batch.map(async (productGroup) => {
              const ids: number[] = [];

              for (const aggregated of productGroup) {
                const productId =
                  await importOne(aggregated);

                if (productId) {
                  ids.push(productId);
                }
              }

              return ids;
            })
          )
        ).flat();

      await syncSiteProductsBulk(
        prisma,
        runtime.siteId,
        productIds,
        startedAt
      );
    }

    const robotIncomplete = isRobotSite(runtime.siteId) && (stats.errors > 0 || stats.skippedMissingEan > 0 || stats.skippedAmbiguousEan > 0 || stats.skippedUnknownEan > 0 || normalizedItems.length !== rows.length || stats.skippedRows > 0);
    if (!robotIncomplete) await reconcileMissingOffers({
      prisma,
      runtime,
      feedKey,
      startedAt,
      stats,
    });
const status =
      (stats.errors > 0 || robotIncomplete)
        ? "PARTIAL"
        : "SUCCESS";

    const finishedAt =
      new Date();
await Promise.all([
      prisma.feedImport.update({
        where: {
          id:
            feedImport.id,
        },

        data: {
          status,

          importedRows:
            stats.acceptedRows,

          skippedRows:
            stats.skippedRows,

          createdProducts:
            stats.createdProducts,

          updatedProducts:
            stats.updatedProducts,

          createdSkus:
            0,

          updatedSkus:
            0,

          createdOffers:
            stats.createdOffers,

          updatedOffers:
            stats.updatedOffers,

          deactivatedOffers:
            stats.deactivatedOffers,

          deactivatedProducts:
            stats.deactivatedProducts,

          deletedProducts:
            stats.deletedProducts,

          errorsCount:
            stats.errors,

          finishedAt,
          notes: `EAN inconnus: ${stats.skippedUnknownEan}; absents: ${stats.skippedMissingEan}; ambigus: ${stats.skippedAmbiguousEan}`,
        },
      }),

      prisma.feedSource.update({
        where: {
          id:
            runtime.feedSourceId,
        },

        data: {
          lastRunAt:
            startedAt,

          lastSuccessAt:
            finishedAt,

          lastStatus:
            status,

          lastErrorMessage:
            null,

          lastContentHash:
            status === "SUCCESS"
              ? contentHash
              : runtime.lastContentHash,

          lastContentHashAt:
            status === "SUCCESS"
              ? finishedAt
              : runtime.lastContentHashAt,

          nextRunAt:
            calculateNextRunAt(
              runtime.frequency,
              finishedAt
            ),
        },
      }),
    ]);
return {
      feedImportId:
        feedImport.id,

      feedKey,

      status,

      ...stats,
    };
  } catch (error) {
    const finishedAt =
      new Date();

    const errorMessage =
      error instanceof Error
        ? error.message
        : String(error);
await Promise.all([
      prisma.feedImport.update({
        where: {
          id:
            feedImport.id,
        },

        data: {
          status:
            "FAILED",

          notes:
            errorMessage,

          importedRows:
            stats.acceptedRows,

          skippedRows:
            stats.skippedRows,

          errorsCount:
            stats.errors + 1,

          finishedAt,
        },
      }),

      prisma.feedSource.update({
        where: {
          id:
            runtime.feedSourceId,
        },

        data: {
          lastRunAt:
            startedAt,

          lastFailureAt:
            finishedAt,

          lastStatus:
            "FAILED",

          lastErrorMessage:
            errorMessage,

          nextRunAt:
            calculateNextRunAt(
              runtime.frequency,
              finishedAt
            ),
        },
      }),
    ]);

    throw error;
  }
}

type ReconcileOptions = {
  prisma: PrismaClient;
  runtime: FeedRuntime;
  feedKey: string;
  startedAt: Date;
  stats: ImportStats;
};

async function reconcileMissingOffers({
  prisma,
  runtime,
  feedKey,
  startedAt,
  stats,
}: ReconcileOptions): Promise<void> {
  // Protection temporaire :
  // Tonton Outdoor a changé sa structure de catégories.
  // On conserve ses anciennes offres pendant la transition.
  if (suspendMissingOffers(runtime.siteId, runtime.feedSourceId)) {
    console.log(
      "[FEED RECONCILIATION] Tonton Outdoor : " +
      "désactivation des offres absentes suspendue."
    );
    return;
  }
  /*
   * Sécurité SEO :
   *
   * Un flux marchand peut indiquer qu'une offre n'est plus présente.
   * Dans ce cas, on désactive uniquement l'offre concernée.
   *
   * En revanche, un import automatique ne doit jamais :
   * - supprimer un Product ;
   * - désactiver un Product ;
   * - dépublier un Product ;
   * - archiver un SiteProduct.
   *
   * Une fiche produit doit rester accessible durablement,
   * même si aucune offre active n'est disponible pendant plusieurs semaines
   * ou plusieurs mois.
   */
  const missingOffers =
    await prisma.offer.findMany({
      where: {
        merchantId:
          runtime.merchant.id,

        feedKey,

        active:
          true,

        OR: [
          {
            lastSeen:
              null,
          },
          {
            lastSeen: {
              lt:
                startedAt,
            },
          },
        ],
      },

      select: {
        id:
          true,
      },
    });

  if (
    missingOffers.length === 0
  ) {
    return;
  }

  /*
   * On désactive seulement les offres absentes du flux.
   *
   * Les produits restent publiés et actifs.
   * Les associations SiteProduct restent également actives.
   */
  await prisma.offer.updateMany({
    where: {
      id: {
        in:
          missingOffers.map(
            (offer) =>
              offer.id
          ),
      },
    },

    data: {
      active:
        false,

      inStock:
        false,
    },
  });

  stats.deactivatedOffers +=
    missingOffers.length;

  /*
   * Important :
   * volontairement aucune modification de Product ou SiteProduct ici.
   */
}
async function buildBrandCache(
  prisma:
    PrismaClient
): Promise<
  Map<
    string,
    {
      id: number;
      name: string;
    }
  >
> {
  /*
   * On prÃ©charge uniquement les marques actives.
   *
   * Une marque inactive n'est volontairement pas mise
   * en cache : upsertBrand() pourra alors la retrouver
   * et la rÃ©activer selon sa logique existante.
   */
  const brands =
    await prisma.brand.findMany({
      where: {
        active:
          true,
      },

      select: {
        id:
          true,

        name:
          true,
      },
    });

  const cache =
    new Map<
      string,
      {
        id: number;
        name: string;
      }
    >();

  for (
    const brand of
    brands
  ) {
    const key =
      normalizeBrandKey(
        brand.name
      );

    if (
      key
    ) {
      cache.set(
        key,
        {
          id:
            brand.id,

          name:
            brand.name,
        }
      );
    }
  }

  return cache;
}

async function syncSiteProductsBulk(
  prisma:
    PrismaClient,
  siteId:
    string,
  productIds:
    number[],
  seenAt:
    Date
): Promise<void> {
  const uniqueProductIds =
    Array.from(
      new Set(
        productIds
      )
    );

  if (
    uniqueProductIds.length === 0
  ) {
    return;
  }

  for (
    const chunk of
    chunkArray(
      uniqueProductIds,
      BULK_CHUNK_SIZE
    )
  ) {
    /*
     * updateMany rÃ©active les lignes existantes.
     * createMany crÃ©e uniquement les associations absentes.
     */
	await Promise.all([
	  prisma.siteProduct.updateMany({
		where: {
		  siteId,

		  productId: {
			in: chunk,
		  },
		},

		data: {
		  ...(isRobotSite(siteId) ? {} : { published: true, active: true }),

		  lastSeenAt:
			seenAt,

		  ...(isRobotSite(siteId) ? {} : { archivedAt: null }),
		},
	  }),

	  prisma.siteProduct.createMany({
		data:
		  chunk.map(
			(productId) => ({
			  siteId,
			  productId,

			  published: true,
			  active: true,

			  firstSeenAt:
				seenAt,

			  lastSeenAt:
				seenAt,
			})
		  ),

		skipDuplicates:
		  true,
	  }),
	]);
  }
}

function chunkArray<T>(
  values:
    T[],
  size:
    number
): T[][] {
  const chunks:
    T[][] = [];

  for (
    let index = 0;
    index <
    values.length;
    index += size
  ) {
    chunks.push(
      values.slice(
        index,
        index + size
      )
    );
  }

  return chunks;
}

export function calculateNextRunAt(
  frequency:
    FeedRuntime["frequency"],
  from:
    Date
): Date | null {
  const next =
    new Date(from);

  switch (frequency) {
    case "EVERY_6_HOURS":
      next.setHours(
        next.getHours() + 6
      );

      return next;

    case "EVERY_12_HOURS":
      next.setHours(
        next.getHours() + 12
      );

      return next;

    case "DAILY":
      next.setDate(
        next.getDate() + 1
      );

      return next;

    case "WEEKLY":
      next.setDate(
        next.getDate() + 7
      );

      return next;

    case "MANUAL_ONLY":
    default:
      return null;
  }
}

function hashFeedContent(
  content: string
): string {
  return createHash("sha256")
    .update(content, "utf8")
    .digest("hex");
}

function decodeFeedContent(
  buffer: ArrayBuffer | Uint8Array,
  encoding: string
): string {
  try {
    return new TextDecoder(
      encoding ||
        "utf-8"
    ).decode(
      buffer
    );
  } catch {
    return new TextDecoder(
      "utf-8"
    ).decode(
      buffer
    );
  }
}

function extractFilename(
  contentDisposition:
    string | null
): string | undefined {
  if (
    !contentDisposition
  ) {
    return undefined;
  }

  const utf8Match =
    contentDisposition.match(
      /filename\*=UTF-8''([^;]+)/i
    );

  if (
    utf8Match?.[1]
  ) {
    return decodeURIComponent(
      utf8Match[1].replace(
        /^["']|["']$/g,
        ""
      )
    );
  }

  const normalMatch =
    contentDisposition.match(
      /filename=["']?([^;"']+)["']?/i
    );

  return normalMatch?.[1]
    ?.trim();
}

function extensionForFormat(
  format:
    FeedRuntime["format"]
): string {
  switch (format) {
    case "TSV":
      return "tsv";

    case "JSON":
      return "json";

    case "XML":
      return "xml";

    case "CSV":
    default:
      return "csv";
  }
}
