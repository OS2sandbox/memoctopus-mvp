// Limits on POST /api/audio/concat, shared by the route and the upload screen. The
// route holds every file in memory while it joins them, so the total bounds its
// memory; the upload screen checks both before it sends anything.
export const MAX_CONCAT_PART_BYTES = 500 * 1024 * 1024;
export const MAX_CONCAT_TOTAL_BYTES = 1024 * 1024 * 1024;

export const CONCAT_TOO_LARGE_MESSAGE =
  'Filerne er for store til at blive samlet. Hver fil må højst fylde 500 MB, og filerne må tilsammen højst fylde 1 GB.';

export function exceedsConcatLimits(sizes: number[]): boolean {
  return sizes.some((s) => s > MAX_CONCAT_PART_BYTES)
    || sizes.reduce((sum, s) => sum + s, 0) > MAX_CONCAT_TOTAL_BYTES;
}
