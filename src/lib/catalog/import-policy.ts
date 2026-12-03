export const isRobotSite = (siteId: string) => siteId === "meilleur-robot";
export const suspendMissingOffers = (siteId: string, feedSourceId: number) =>
  siteId === "meilleur-ski" && feedSourceId === 2;

// Validate the GS1 check digit without changing the historical ski normalizer.
export function strictRobotGtin(value: string | null | undefined): string | undefined {
  const code = (value ?? "").trim();
  if (!/^(?:\d{8}|\d{12}|\d{13}|\d{14})$/.test(code) || /^0+$/.test(code)) return undefined;
  const sum = [...code.slice(0, -1)].reverse().reduce((n, d, i) => n + Number(d) * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - sum % 10) % 10 === Number(code.slice(-1)) ? code : undefined;
}
