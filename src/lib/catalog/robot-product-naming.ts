type RobotNamingInput = {
  title: string;
  brand?: string | null;
  categoryName: string;
};

type RobotNamingResult = {
  name: string;
  model: string;
};

function normalizeKey(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function cleanText(value: string): string {
  return value
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s:;,–—-]+|[\s:;,–—-]+$/g, "")
    .trim();
}

const CATEGORY_PREFIXES: Record<string, string> = {
  "robots aspirateurs": "Robot aspirateur",
  "robots lave vitres": "Robot lave-vitres",
  "robots cuiseurs": "Robot cuiseur",
  "robots multifonctions": "Robot multifonction",
  "robots patissiers": "Robot pâtissier",
  "robots de piscine": "Robot de piscine",
  "robots tondeuses": "Robot tondeuse",
  "robots educatifs": "Robot éducatif",
};

const TYPE_PREFIXES: Record<string, RegExp> = {
  "robots aspirateurs":
    /^(?:aspirateur\s+robot|robot\s+aspirateur)(?:\s+laveur)?\b/i,

  "robots lave vitres":
    /^(?:robot\s+(?:lave|nettoyeur)[\s-]+vitres?|nettoyeur\s+de\s+vitres?)\b/i,

  "robots cuiseurs":
    /^robot\s+(?:multifonction\s+)?cuiseur\b/i,

  "robots multifonctions":
    /^robot\s+multifonctions?\b/i,

  "robots patissiers":
    /^robot\s+p[aâ]tissiers?\b/i,

  "robots de piscine":
    /^robot\s+(?:nettoyeur\s+)?(?:de\s+)?piscine\b/i,

  "robots tondeuses":
    /^(?:robot\s+tondeuse|tondeuse\s+robot)\b/i,

  "robots educatifs":
    /^robot\s+[eé]ducatif\b/i,
};

function removeLeadingBrand(
  value: string,
  brand: string
): string {
  if (!brand) return value;

  const pattern = new RegExp(
    `^${escapeRegExp(brand)}(?=$|[\\s:;,–—-])`,
    "i"
  );

  return cleanText(value.replace(pattern, ""));
}

export function buildRobotProductNaming(
  input: RobotNamingInput
): RobotNamingResult {
  const title = cleanText(input.title);
  const brand = cleanText(input.brand ?? "");
  const categoryKey = normalizeKey(input.categoryName);

  let prefix = CATEGORY_PREFIXES[categoryKey];

  // Catégorie inconnue : conserver le titre marchand.
  if (!prefix) {
    return {
      name: title,
      model: title,
    };
  }

  // Ne pas inventer la fonction de lavage.
  if (
    categoryKey === "robots aspirateurs" &&
    /\blaveur\b/i.test(title)
  ) {
    prefix = "Robot aspirateur laveur";
  }

  let model = title;

  const typePattern = TYPE_PREFIXES[categoryKey];

  // Gère les titres commençant par la marque
  // ou par le type de produit.
  for (let i = 0; i < 3; i++) {
    const previous = model;

    model = removeLeadingBrand(model, brand);

    if (typePattern) {
      model = cleanText(model.replace(typePattern, ""));
    }

    if (model === previous) break;
  }

  model = cleanText(model);

  // Si aucune information exploitable ne reste,
  // conserver le titre original.
  if (!model) {
    return {
      name: title,
      model: title,
    };
  }

  const name = cleanText(
    [prefix, brand, model].filter(Boolean).join(" ")
  );

  return {
    name,
    model,
  };
}