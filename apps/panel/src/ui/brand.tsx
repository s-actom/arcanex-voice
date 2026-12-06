export const BRAND_NAME = "Arcanex Voice";

export function BrandMark({ size }: { size: number }) {
  return (
    <svg aria-hidden="true" focusable="false" viewBox="0 0 28 28" width={size} height={size} className="shrink-0 text-accent" fill="currentColor">
      <path d="M3 16h5v9H3zM11 10h5v15h-5zM19 3h5v22h-5z" />
    </svg>
  );
}
