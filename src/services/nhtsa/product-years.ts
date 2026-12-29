/**
 * @fileoverview Group NHTSA bulletin and recall products without merging distinct manufacturers.
 * @module services/nhtsa/product-years
 */

interface Product {
  make?: string | undefined;
  manufacturer?: string | undefined;
  model?: string | undefined;
  type?: string | undefined;
}

/** Retain even products with no reported years. Bulletin years may be nonnumeric. */
export function groupProductYears<T extends Product, Y extends string | number>(
  rows: { product: T; year: Y | undefined }[],
) {
  const groups = new Map<string, { product: T; years: Set<Y> }>();
  for (const { product, year } of rows) {
    const key = JSON.stringify([product.make, product.model, product.type, product.manufacturer]);
    let group = groups.get(key);
    if (!group) {
      group = { product, years: new Set<Y>() };
      groups.set(key, group);
    }
    if (year !== undefined) group.years.add(year);
  }
  return [...groups.values()]
    .sort(
      ({ product: a }, { product: b }) =>
        (a.make ?? '').localeCompare(b.make ?? '') || (a.model ?? '').localeCompare(b.model ?? ''),
    )
    .map(({ product, years }) => ({
      ...product,
      years: [...years].sort((a, b) => String(a).localeCompare(String(b), 'en', { numeric: true })),
    }));
}
