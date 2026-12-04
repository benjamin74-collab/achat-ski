import { isRobotSite, strictRobotGtin } from "./import-policy";
import {
  Prisma,
  ProductIdentifierType,
  type Merchant,
  type PrismaClient,
} from "@prisma/client";

import type {
  AggregatedFeedItem,
  ImportStats,
  NormalizedFeedItem,
} from "./feed-types";

import { matchFeedItem, isCompatibleExistingProduct } from "./matching";
import { buildRobotProductNaming } from "./robot-product-naming";

import {
  buildProductSlug,
  extractProductStyleCode,
  formatBrandDisplayName,
  normalizeBrandKey,
  normalizeGtin,
  normalizeIdentifierValue,
  normalizeProductName,
  slugify,
  toPriceCents,
} from "./normalize";

type ResolvedBrand = {
  id: number;
  name: string;
};

type BrandCache = Map<
  string,
  ResolvedBrand
>;

export async function upsertFeedMerchant(
  prisma: PrismaClient,
  item: NormalizedFeedItem
): Promise<Merchant> {
  return prisma.merchant.upsert({
    where: {
      slug: item.merchantSlug,
    },
    update: {
      active: true,
      status: "active",
      network:
        item.merchantPlatform.toLowerCase(),
      platform: item.merchantPlatform,
    },
    create: {
      name: merchantNameFromSlug(
        item.merchantSlug
      ),
      slug: item.merchantSlug,
      network:
        item.merchantPlatform.toLowerCase(),
      platform: item.merchantPlatform,
      status: "active",
      active: true,
    },
  });
}

export async function importAggregatedFeedItem(
  prisma: PrismaClient,
  aggregated: AggregatedFeedItem,
  merchant: Merchant,
  affiliateProgramId: number,
  feedSourceId: number,
  feedKey: string,
  siteId: string,
  seenAt: Date,
  stats: ImportStats,
  brandCache: BrandCache
) {
  const {
    item,
    primaryCategory,
    categories,
  } = aggregated;

  if (isRobotSite(siteId)) {
    const gtin = strictRobotGtin(item.gtin);
    if (!gtin) { stats.skippedMissingEan++; stats.skippedRows += aggregated.sourceItemCount; return null; }
    const matched = await findExistingProductByGtin(prisma, aggregated, siteId);
    if (matched.reason === "AMBIGUOUS" || matched.reason === "MISSING" || (matched.reason === "UNKNOWN" && !merchant.allowProductCreation)) {
      if (matched.reason === "AMBIGUOUS") stats.skippedAmbiguousEan++;
      else if (matched.reason === "MISSING") stats.skippedMissingEan++;
      else stats.skippedUnknownEan++;
      stats.skippedRows += aggregated.sourceItemCount;
      return null;
    }
    let product;
    if (matched.reason === "FOUND") {
      product = await prisma.product.findUniqueOrThrow({ where: { id: matched.productId } });
    } else {
      const brand = await upsertBrand(prisma, item, brandCache);
      product = await createProduct(prisma, aggregated, brand?.id, brand?.name, stats, siteId);
      await syncProductCategories(prisma, product.id, primaryCategory.id, categories.map(c => c.id), []);
    }
    await syncProductIdentifiers(prisma, product.id, siteId, merchant.slug, item.brand, aggregated);
    const offer = await upsertOffer(prisma, aggregated, merchant.id, product.id, affiliateProgramId, feedSourceId, feedKey, seenAt, stats);
    return { product, offer, match: { productId: product.id, confidence: 100, reason: "GTIN" as const }, primaryCategory, categories };
  }
  if (!merchant.allowProductCreation) {
    const matched = await findExistingProductByGtin(prisma, aggregated, siteId);
    if (matched.reason !== "FOUND") {
      if (matched.reason === "MISSING") stats.skippedMissingEan += 1;
      else if (matched.reason === "AMBIGUOUS") stats.skippedAmbiguousEan += 1;
      else stats.skippedUnknownEan += 1;
      stats.skippedRows += aggregated.sourceItemCount;
      return null;
    }
    const product = await prisma.product.findUniqueOrThrow({ where: { id: matched.productId } });
    const offer = await upsertOffer(prisma, aggregated, merchant.id, product.id, affiliateProgramId, feedSourceId, feedKey, seenAt, stats);
    return { product, offer, match: { productId: product.id, confidence: 1, reason: "GTIN" as const }, primaryCategory, categories };
  }

const resolvedBrand =
  await upsertBrand(
    prisma,
    item,
    brandCache
  );

const brandId =
  resolvedBrand?.id;

const brandName =
  resolvedBrand?.name;

  const match = await matchFeedItem(
    prisma,
    aggregated,
    merchant.id,
    siteId,
    brandId,
    brandName
  );

const preserveExistingClassification =
  match.productId
    ? await shouldPreserveExistingClassification(
        prisma,
        match.productId,
        merchant.id,
        match.reason
      )
    : false;

const product = match.productId
  ? await updateMatchedProduct(
      prisma,
      aggregated,
      match.productId,
      brandId,
      brandName,
      stats,
      preserveExistingClassification
    )
  : await createProduct(
      prisma,
      aggregated,
      brandId,
      brandName,
      stats
    );

if (!preserveExistingClassification) {
  await syncProductCategories(
    prisma,
    product.id,
    primaryCategory.id,
    categories.map((category) => category.id),
    aggregated.categoryCleanupIds ?? []
  );
}

  await syncProductIdentifiers(
    prisma,
    product.id,
    siteId,
    merchant.slug,
    brandName || item.brand,
    aggregated
  );

const offer = await upsertOffer(
  prisma,
  aggregated,
  merchant.id,
  product.id,
  affiliateProgramId,
  feedSourceId,
  feedKey,
  seenAt,
  stats
);

  return {
    product,
    offer,
    match,
    primaryCategory,
    categories,
  };
}

/** Strict GTIN matching: no title, slug or merchant-reference fallback. */
async function findExistingProductByGtin(
  prisma: PrismaClient, aggregated: AggregatedFeedItem, siteId: string
): Promise<{ reason: "FOUND"; productId: number } | { reason: "MISSING" | "UNKNOWN" | "AMBIGUOUS" }> {
  const gtins = Array.from(new Set([
    ...aggregated.variantGtins, aggregated.item.gtin,
  ].map(normalizeGtin).filter((v): v is string => Boolean(v))));
  if (!gtins.length) return { reason: "MISSING" };
  const [products, identifiers, skus] = await Promise.all([
    prisma.product.findMany({ where: { gtin: { in: gtins } }, select: { id: true } }),
    prisma.productIdentifier.findMany({ where: { siteId, type: ProductIdentifierType.GTIN, value: { in: gtins } }, select: { productId: true } }),
    prisma.sku.findMany({ where: { gtin: { in: gtins } }, select: { productId: true } }),
  ]);
  const candidateIds = Array.from(new Set([
    ...products.map(p => p.id), ...identifiers.map(p => p.productId), ...skus.map(p => p.productId),
  ]));
  if (!candidateIds.length) return { reason: "UNKNOWN" };
  // Robot uses a dedicated database; include unpublished and interrupted creations.
  if (isRobotSite(siteId)) return candidateIds.length === 1
    ? { reason: "FOUND", productId: candidateIds[0] } : { reason: "AMBIGUOUS" };
  const visible = await prisma.siteProduct.findMany({
    where: { siteId, productId: { in: candidateIds }, active: true, published: true, archivedAt: null },
    select: { productId: true },
  });
  const visibleIds = new Set(visible.map(p => p.productId));
  const matches = candidateIds.filter(id => visibleIds.has(id));
  if (!matches.length) return { reason: "UNKNOWN" };
  if (candidateIds.length !== 1 || matches.length !== 1) return { reason: "AMBIGUOUS" };
  return { reason: "FOUND", productId: matches[0] };
}

async function upsertBrand(
  prisma: PrismaClient,
  item: NormalizedFeedItem,
  cache: BrandCache
): Promise<ResolvedBrand | undefined> {
  if (!item.brand) {
    return undefined;
  }

  const brandKey =
    normalizeBrandKey(item.brand);

  if (!brandKey) {
    return undefined;
  }

  /*
   * Le cache utilise la clé normalisée et non le slug.
   */
  const cached =
    cache.get(brandKey);

  if (cached) {
    return cached;
  }

  /*
   * Recherche dans le référentiel existant.
   *
   * On préfère parcourir les marques existantes plutôt
   * que de créer une marque sur la seule base du slug.
   *
   * Le nombre de marques est faible par rapport au
   * nombre de produits d'un flux.
   */
  const existingBrands =
    await prisma.brand.findMany({
      select: {
        id: true,
        name: true,
        slug: true,
        active: true,
      },
    });

  const existingBrand =
    existingBrands.find(
      (brand) =>
        normalizeBrandKey(
          brand.name
        ) === brandKey
    );

  if (existingBrand) {
    /*
     * IMPORTANT :
     *
     * On ne modifie JAMAIS le nom officiel d'une
     * marque à partir d'un flux marchand.
     */
    if (!existingBrand.active) {
      await prisma.brand.update({
        where: {
          id: existingBrand.id,
        },
        data: {
          active: true,
        },
      });
    }

    const resolved: ResolvedBrand = {
      id: existingBrand.id,
      name: existingBrand.name,
    };

    cache.set(
      brandKey,
      resolved
    );

    return resolved;
  }

  /*
   * Aucune marque existante trouvée :
   * on peut réellement créer une nouvelle marque.
   */
  const displayName =
    formatBrandDisplayName(
      item.brand
    );

  if (!displayName) {
    return undefined;
  }

  let brandSlug =
    slugify(displayName);

  if (!brandSlug) {
    brandSlug = `brand-${Date.now()}`;
  }

  /*
   * Sécurité en cas de collision de slug avec
   * une marque qui aurait un autre nom normalisé.
   */
  let finalSlug = brandSlug;
  let suffix = 2;

  while (
    await prisma.brand.findUnique({
      where: {
        slug: finalSlug,
      },
      select: {
        id: true,
      },
    })
  ) {
    finalSlug =
      `${brandSlug}-${suffix}`;

    suffix += 1;
  }

  const brand =
    await prisma.brand.create({
      data: {
        name: displayName,
        slug: finalSlug,
        active: true,
      },
      select: {
        id: true,
        name: true,
      },
    });

  const resolved: ResolvedBrand = {
    id: brand.id,
    name: brand.name,
  };

  cache.set(
    brandKey,
    resolved
  );

  return resolved;
}

async function updateMatchedProduct(
  prisma: PrismaClient,
  aggregated: AggregatedFeedItem,
  productId: number,
  brandId: number | undefined,
  brandName: string | undefined,
  stats: ImportStats,
  preserveExistingClassification = false
) {
  const {
    item,
    primaryCategory,
  } = aggregated;

  const currentProduct =
    await prisma.product.findUniqueOrThrow({
      where: {
        id: productId,
      },
    });

  const name =
    item.cleanName || item.title;

  const normalizedName =
    normalizeProductName(name);

  const gtin = normalizeGtin(
    item.gtin
  );

  const writableLegacyGtin =
    await resolveWritableLegacyGtin(
      prisma,
      productId,
      gtin
    );

  const resolvedBrand =
    brandName ||
    formatBrandDisplayName(
      item.brand
    );

  const incomingAttributes =
    buildProductAttributes(
      aggregated
    );

  const nextAttributes =
    preserveExistingClassification
      ? preserveClassificationAttributes(
          currentProduct.attributes,
          incomingAttributes
        )
      : incomingAttributes;

  /*
   * Les valeurs absentes du flux ne doivent pas effacer
   * des données produit déjà enregistrées.
   */
  const nextProduct = {
    name,
    model: name,
    brand:
      resolvedBrand ??
      currentProduct.brand,
    brandId:
      brandId ??
      currentProduct.brandId,
    gtin:
      writableLegacyGtin ??
      currentProduct.gtin,
    categoryId:
      preserveExistingClassification
        ? currentProduct.categoryId
        : primaryCategory.id,
    description:
      item.description ||
      currentProduct.description,
    normalizedName,
    manufacturerReference:
      item.manufacturerReference ||
      currentProduct.manufacturerReference,
    imageUrl:
      item.imageUrl ||
      currentProduct.imageUrl,
    active: true,
    published: true,
    attributes:
      nextAttributes,
  };

  /*
   * Sécurité SEO :
   * ne jamais exécuter prisma.product.update() si les données
   * produit sont strictement identiques. Product.updatedAt est
   * utilisé comme lastmod du sitemap : une simple actualisation
   * d'offre/prix/stock ne doit donc pas le modifier.
   */
  const hasProductChanged =
    currentProduct.name !==
      nextProduct.name ||
    currentProduct.model !==
      nextProduct.model ||
    currentProduct.brand !==
      nextProduct.brand ||
    currentProduct.brandId !==
      nextProduct.brandId ||
    currentProduct.gtin !==
      nextProduct.gtin ||
    currentProduct.categoryId !==
      nextProduct.categoryId ||
    currentProduct.description !==
      nextProduct.description ||
    currentProduct.normalizedName !==
      nextProduct.normalizedName ||
    currentProduct.manufacturerReference !==
      nextProduct.manufacturerReference ||
    currentProduct.imageUrl !==
      nextProduct.imageUrl ||
    currentProduct.active !==
      nextProduct.active ||
    currentProduct.published !==
      nextProduct.published ||
    stableJsonStringify(
      currentProduct.attributes
    ) !==
      stableJsonStringify(
        nextProduct.attributes
      );

  if (!hasProductChanged) {
    return currentProduct;
  }

  const product =
    await prisma.product.update({
      where: {
        id: productId,
      },
      data: nextProduct,
    });

  stats.updatedProducts += 1;

  return product;
}

async function createProduct(
  prisma: PrismaClient,
  aggregated: AggregatedFeedItem,
  brandId: number | undefined,
  brandName: string | undefined,
  stats: ImportStats,
  siteId = "meilleur-ski"
) {
  const {
    item,
    primaryCategory,
  } = aggregated;

const robotNaming = isRobotSite(siteId)
  ? buildRobotProductNaming({
      title: item.title,
      brand:
        brandName ||
        formatBrandDisplayName(item.brand),
      categoryName: primaryCategory.name,
    })
  : undefined;

const name =
  robotNaming?.name ??
  (item.cleanName || item.title);

const model =
  robotNaming?.model ?? name;

const normalizedName =
  normalizeProductName(name);

  const baseSlug = buildProductSlug(item) || "produit";
  let slug = isRobotSite(siteId)
  ? `${slugify(name).slice(0, 155) || "produit"}-${strictRobotGtin(item.gtin)}`
  : baseSlug;

  const gtin =
    normalizeGtin(item.gtin);

  let existingProduct = await prisma.product.findUnique({
    where: { slug },
    select: { id: true },
  });

  if (isRobotSite(siteId) && existingProduct) throw new Error(`Collision de slug robot : ${slug}`);

  // Une collision de slug ne signifie pas que pack et planche sont identiques.
  if (existingProduct && !(await isCompatibleExistingProduct(prisma, existingProduct.id, aggregated))) {
    slug = `${baseSlug}-${primaryCategory.slug}`;
    existingProduct = await prisma.product.findUnique({
      where: { slug },
      select: { id: true },
    });
    if (existingProduct && !(await isCompatibleExistingProduct(prisma, existingProduct.id, aggregated))) {
      // Évite d'écraser un produit d'une autre nature, même en cas de collision rare.
      slug = `${baseSlug}-${primaryCategory.slug}-${slugify(aggregated.groupKey).slice(-45)}`.slice(0, 180);
      existingProduct = await prisma.product.findUnique({
        where: { slug },
        select: { id: true },
      });
    }
  }

  if (existingProduct && !(await isCompatibleExistingProduct(prisma, existingProduct.id, aggregated))) {
    throw new Error(`Collision de slug entre types de produits incompatibles : ${slug}`);
  }

  /*
   * Un slug déjà présent correspond à une fiche existante.
   * On repasse par la mise à jour conditionnelle afin de ne pas
   * toucher updatedAt lorsque les données n'ont pas changé.
   */
  if (existingProduct) {
    return updateMatchedProduct(
      prisma,
      aggregated,
      existingProduct.id,
      brandId,
      brandName,
      stats
    );
  }

  const writableLegacyGtin =
    await resolveWritableLegacyGtin(
      prisma,
      undefined,
      gtin
    );

  const productData = {
    name,
    model,

    brand:
      brandName ||
      formatBrandDisplayName(
        item.brand
      ),

    brandId,
    gtin: writableLegacyGtin,

    categoryId:
      primaryCategory.id,

    description:
      item.description,

    normalizedName,

    manufacturerReference:
      item.manufacturerReference,

    imageUrl:
      item.imageUrl,

    published:
      true,

    active:
      true,

    attributes:
      buildProductAttributes(
        aggregated
      ),
  };

  /*
   * L'upsert protège contre une création concurrente du même slug.
   * Le bloc update reste volontairement vide : une éventuelle ligne
   * créée entre le findUnique() et l'upsert() ne doit pas recevoir
   * une fausse date de mise à jour. Le prochain import pourra
   * l'enrichir via updateMatchedProduct().
   */
const product = isRobotSite(siteId)
  ? await prisma.product.create({ data: { ...productData, slug } })
  : await prisma.product.upsert({
    where: {
      slug,
    },
    update: {},
    create: {
      ...productData,
      slug,
    },
  });

  stats.createdProducts += 1;

  return product;
}

/**
 * Si un nouvel import retrouve une fiche déjà alimentée par un autre marchand
 * grâce à un identifiant produit fiable, la taxonomie existante reste
 * l'autorité. Le nouvel import peut toujours ajouter/actualiser son offre.
 */
async function shouldPreserveExistingClassification(
  prisma: PrismaClient,
  productId: number,
  incomingMerchantId: number,
  matchReason: string
): Promise<boolean> {
  const reliableCrossMerchantReasons = new Set([
    "GTIN",
    "BRAND_STYLE_CODE",
    "BRAND_MANUFACTURER_REFERENCE",
  ]);

  if (!reliableCrossMerchantReasons.has(matchReason)) {
    return false;
  }

  const otherMerchantOffer = await prisma.offer.findFirst({
    where: {
      productId,
      merchantId: {
        not: incomingMerchantId,
      },
    },
    select: {
      id: true,
    },
  });

  return Boolean(otherMerchantOffer);
}

function preserveClassificationAttributes(
  currentAttributes: Prisma.JsonValue | null,
  incomingAttributes: Prisma.InputJsonValue
): Prisma.InputJsonValue {
  const current =
    currentAttributes &&
    typeof currentAttributes === "object" &&
    !Array.isArray(currentAttributes)
      ? (currentAttributes as Record<string, unknown>)
      : {};

  const incoming =
    incomingAttributes &&
    typeof incomingAttributes === "object" &&
    !Array.isArray(incomingAttributes)
      ? (incomingAttributes as Record<string, unknown>)
      : {};

  return {
    ...incoming,
    sourceCategoryPath:
      current.sourceCategoryPath ??
      incoming.sourceCategoryPath ??
      null,
    primaryCategorySlug:
      current.primaryCategorySlug ??
      incoming.primaryCategorySlug ??
      null,
    categorySlugs:
      current.categorySlugs ??
      incoming.categorySlugs ??
      [],
  } as Prisma.InputJsonValue;
}


function stableJsonStringify(
  value: unknown
): string {
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) {
      return input.map(normalize);
    }

    if (input !== null && typeof input === "object") {
      return Object.fromEntries(
        Object.entries(input as Record<string, unknown>)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, nestedValue]) => [key, normalize(nestedValue)])
      );
    }

    return input;
  };

  return JSON.stringify(normalize(value));
}


/**
 * Enregistre la catégorie principale ainsi que les catégories secondaires.
 *
 * Par défaut, les anciennes relations sont conservées pour permettre
 * l'enrichissement multi-marchands.
 *
 * Lorsqu'un category guard fournit une liste de nettoyage, seules les
 * catégories incompatibles de la même famille sont supprimées.
 */
 
async function syncProductCategories(
  prisma: PrismaClient,
  productId: number,
  primaryCategoryId: number,
  categoryIds: number[],
  cleanupCategoryIds: number[] = []
) {
  const uniqueCategoryIds = Array.from(
    new Set([
      primaryCategoryId,
      ...categoryIds,
    ])
  );

	const uniqueCleanupCategoryIds =
	  Array.from(
		new Set(cleanupCategoryIds)
	  );

	if (uniqueCleanupCategoryIds.length > 0) {
	  await prisma.productCategory.deleteMany({
		where: {
		  productId,
		  categoryId: {
			in: uniqueCleanupCategoryIds,
		  },
		},
	  });
	}
  /*
   * Une seule relation doit porter isPrimary=true.
   */
  await prisma.productCategory.updateMany({
    where: {
      productId,
      isPrimary: true,
    },
    data: {
      isPrimary: false,
    },
  });

  for (const categoryId of uniqueCategoryIds) {
    await prisma.productCategory.upsert({
      where: {
        productId_categoryId: {
          productId,
          categoryId,
        },
      },
      update: {
        isPrimary:
          categoryId ===
          primaryCategoryId,
      },
      create: {
        productId,
        categoryId,
        isPrimary:
          categoryId ===
          primaryCategoryId,
      },
    });
  }
}

async function upsertOffer(
  prisma: PrismaClient,
  aggregated: AggregatedFeedItem,
  merchantId: number,
  productId: number,
  affiliateProgramId: number,
  feedSourceId: number,
  feedKey: string,
  seenAt: Date,
  stats: ImportStats
) {
  const {
    item,
    sourceItemCount,
  } = aggregated;

  const priceCents =
    toPriceCents(item.price);

  const oldPriceCents =
    item.oldPrice !== undefined
      ? toPriceCents(item.oldPrice)
      : null;

  const shippingCents =
    item.shippingCost !== undefined
      ? toPriceCents(
          item.shippingCost
        )
      : null;

  const existingOffer =
    await prisma.offer.findUnique({
      where: {
        productId_merchantId: {
          productId,
          merchantId,
        },
      },
    });

  const priceChanged =
    existingOffer
      ? existingOffer.priceCents !==
          priceCents ||
        existingOffer.oldPriceCents !==
          oldPriceCents ||
        existingOffer.shippingCents !==
          shippingCents ||
        existingOffer.inStock !==
          item.inStock
      : true;

  const offerData = {
    affiliateUrl:
      item.affiliateUrl,

    priceCents,
    oldPriceCents,
    shippingCents,

    currency:
      item.currency,

    inStock:
      item.inStock,

    availability:
      item.availability,

    externalId:
      item.externalId ?? null,

    parentExternalId:
      item.parentExternalId ?? null,

    merchantProductUrl:
      item.merchantProductUrl ?? null,

	affiliateProgramId,
	feedSourceId,

    active:
      true,

    feedKey,
    sourceItemCount,
    lastSeen:
      seenAt,
  };

  /*
   * On utilise upsert(productId, merchantId) au lieu
   * de create() + catch P2002.
   */
  const offer =
    await prisma.offer.upsert({
      where: {
        productId_merchantId: {
          productId,
          merchantId,
        },
      },

      update: {
        ...offerData,

        imageUrl:
          item.imageUrl ||
          existingOffer?.imageUrl ||
          null,
      },

      create: {
        productId,
        merchantId,

        ...offerData,

        imageUrl:
          item.imageUrl || null,
      },
    });

  if (
    existingOffer
  ) {
    stats.updatedOffers += 1;
  } else {
    stats.createdOffers += 1;
  }

  if (
    priceChanged
  ) {
    await createPriceHistory(
      prisma,
      offer.id,
      item,
      priceCents,
      oldPriceCents,
      shippingCents
    );
  }

  return offer;
}

async function createPriceHistory(
  prisma: PrismaClient,
  offerId: number,
  item: NormalizedFeedItem,
  priceCents: number,
  oldPriceCents: number | null,
  shippingCents: number | null
) {
  await prisma.priceHistory.create({
    data: {
      offerId,
      priceCents,
      oldPriceCents,
      shippingCents,
      currency: item.currency,
      inStock: item.inStock,
    },
  });
}

function buildProductAttributes(
  aggregated: AggregatedFeedItem
): Prisma.InputJsonValue {
  return {
    sourceCategoryPath:
      aggregated.item.categoryPath ??
      null,

    primaryCategorySlug:
      aggregated.primaryCategory.slug,

    categorySlugs:
      aggregated.categories.map(
        (category) => category.slug
      ),

    availableSizes:
      aggregated.availableSizes,

    availableColors:
      aggregated.availableColors,

    availableGenders:
      aggregated.availableGenders,

    sourceItemCount:
      aggregated.sourceItemCount,

    sourceGroupKey:
      aggregated.groupKey,

    variantGtins:
      aggregated.variantGtins,

    manufacturerReferences:
      aggregated.manufacturerReferences,

    styleCodes:
      aggregated.styleCodes,

    merchantExternalIds:
      aggregated.merchantExternalIds,

    merchantParentExternalIds:
      aggregated.merchantParentExternalIds,
  };
}


type ProductIdentifierInput = {
  type: ProductIdentifierType;
  value: string;
  brandKey: string;
  merchantSlug: string;
};

async function syncProductIdentifiers(
  prisma: PrismaClient,
  productId: number,
  siteId: string,
  merchantSlug: string,
  brandName: string | undefined,
  aggregated: AggregatedFeedItem
): Promise<void> {
  const identifiers =
    buildProductIdentifierInputs(
      siteId,
      merchantSlug,
      brandName,
      aggregated
    );

  for (const identifier of identifiers) {
    await prisma.productIdentifier.upsert({
      where: {
        siteId_type_value_brandKey_merchantSlug: {
          siteId,
          type: identifier.type,
          value: identifier.value,
          brandKey: identifier.brandKey,
          merchantSlug: identifier.merchantSlug,
        },
      },
      update: isRobotSite(siteId) ? {} : { productId },
      create: {
        productId,
        siteId,
        type: identifier.type,
        value: identifier.value,
        brandKey: identifier.brandKey,
        merchantSlug: identifier.merchantSlug,
      },
    });
  }
}

function buildProductIdentifierInputs(
  siteId: string,
  merchantSlug: string,
  brandName: string | undefined,
  aggregated: AggregatedFeedItem
): ProductIdentifierInput[] {
  const item = aggregated.item;
  const brandKey = normalizeBrandKey(
    brandName || item.brand
  );

  const identifiers = new Map<
    string,
    ProductIdentifierInput
  >();

  const addIdentifier = (
    type: ProductIdentifierType,
    rawValue: string | null | undefined,
    options?: {
      brandKey?: string;
      merchantSlug?: string;
    }
  ) => {
    const value =
      type === ProductIdentifierType.GTIN
        ? normalizeGtin(rawValue)
        : normalizeIdentifierValue(rawValue);

    if (!value) {
      return;
    }

    const normalizedBrandKey =
      options?.brandKey ?? "";

    const normalizedMerchantSlug =
      options?.merchantSlug ?? "";

    const key = [
      type,
      value,
      normalizedBrandKey,
      normalizedMerchantSlug,
    ].join("|");

    identifiers.set(key, {
      type,
      value,
      brandKey: normalizedBrandKey,
      merchantSlug: normalizedMerchantSlug,
    });
  };

  for (const gtin of [
    ...aggregated.variantGtins,
    item.gtin,
  ]) {
    addIdentifier(
      ProductIdentifierType.GTIN,
      gtin
    );
  }

  if (isRobotSite(siteId)) return Array.from(identifiers.values());

  if (brandKey) {
    for (const styleCode of [
      ...aggregated.styleCodes,
      extractProductStyleCode(
        item.manufacturerReference
      ),
      extractProductStyleCode(
        item.parentExternalId
      ),
    ]) {
      addIdentifier(
        ProductIdentifierType.STYLE_CODE,
        styleCode,
        { brandKey }
      );
    }

    for (const manufacturerReference of [
      ...aggregated.manufacturerReferences,
      item.manufacturerReference,
    ]) {
      addIdentifier(
        ProductIdentifierType.MANUFACTURER_REFERENCE,
        manufacturerReference,
        { brandKey }
      );
    }
  }

  for (const parentExternalId of [
    ...aggregated.merchantParentExternalIds,
    item.parentExternalId,
  ]) {
    addIdentifier(
      ProductIdentifierType.MERCHANT_PARENT_ID,
      parentExternalId,
      { merchantSlug }
    );
  }

  for (const sourceGroupKey of [
    ...aggregated.sourceGroupKeys,
    aggregated.groupKey,
  ]) {
    addIdentifier(
      ProductIdentifierType.SOURCE_GROUP_KEY,
      sourceGroupKey,
      { merchantSlug }
    );
  }

  return Array.from(
    identifiers.values()
  );
}

async function resolveWritableLegacyGtin(
  prisma: PrismaClient,
  productId: number | undefined,
  gtin: string | undefined
): Promise<string | undefined> {
  if (!gtin) {
    return undefined;
  }

  const existing =
    await prisma.product.findUnique({
      where: {
        gtin,
      },
      select: {
        id: true,
      },
    });

  if (!existing || existing.id === productId) {
    return gtin;
  }

  return undefined;
}

function merchantNameFromSlug(
  slug: string
): string {
  if (slug === "ekosport") {
    return "Ekosport";
  }

  if (slug === "tonton-outdoor") {
    return "Tonton Outdoor";
  }

  return slug
    .split("-")
    .map(
      (part) =>
        part.charAt(0).toUpperCase() +
        part.slice(1)
    )
    .join(" ");
}