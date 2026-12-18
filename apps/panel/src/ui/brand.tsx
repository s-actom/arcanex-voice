import type { CSSProperties } from "react";

export const BRAND_NAME = "ARCANEX Voice";

// The ARCANEX monogram supplies the silhouette in both themes; the current
// accent colour supplies the fill so contrast follows the panel tokens.
const MARK_WIDTH_RATIO = 512 / 291;

export function BrandMark({ size }: { size: number }) {
  const style: CSSProperties = {
    display: "inline-block",
    width: size * MARK_WIDTH_RATIO,
    height: size,
    backgroundColor: "currentColor",
    WebkitMaskImage: "url(/brand/arcanex-monogram-gold-512.png)",
    WebkitMaskRepeat: "no-repeat",
    WebkitMaskPosition: "center",
    WebkitMaskSize: "contain",
    maskImage: "url(/brand/arcanex-monogram-gold-512.png)",
    maskRepeat: "no-repeat",
    maskPosition: "center",
    maskSize: "contain",
  };

  return <span aria-hidden="true" className="shrink-0 text-accent" style={style} />;
}
