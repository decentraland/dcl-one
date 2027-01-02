import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { ShopCard, Skeleton, type ShopCardProps } from "@dcl/one-ui";
import { itemUrn } from "@shop/detail/lib/urn";
import type { CardPreviewItem } from "../../detail/components/ItemPreview";
import { initialPreviewDecision } from "../../detail/lib/previewDevice";
import styles from "./AssetCard.module.css";

const CardPreview = lazy(() =>
  import("../../detail/components/ItemPreview").then(({ CardPreview }) => ({ default: CardPreview }), () => ({ default: () => null })),
);
const HOVER_DELAY_MS = 180;
const pendingPreview = <span hidden data-card-preview="loading" />;

type Props = Omit<ShopCardProps, "onPointerEnter" | "onPointerLeave" | "onPointerCancel"> & { item: CardPreviewItem };

export default function PreviewCard({ item, mediaBadges, ...props }: Props) {
  const [hover, setHover] = useState<{ id: string; started: boolean } | null>(null);
  const hoverTimer = useRef<number | undefined>(undefined);
  const leave = () => {
    window.clearTimeout(hoverTimer.current);
    setHover(null);
  };
  useEffect(() => () => window.clearTimeout(hoverTimer.current), [item.id]);
  useEffect(() => {
    if (!hover) return;
    const hide = () => {
      if (document.hidden) setHover(null);
    };
    document.addEventListener("visibilitychange", hide);
    return () => document.removeEventListener("visibilitychange", hide);
  }, [hover]);

  return (
    <ShopCard
      {...props}
      onPointerEnter={(event) => {
        if (event.pointerType !== "mouse" || (item.category !== "wearable" && item.category !== "emote")) return;
        if (!(item.urn ?? itemUrn(item))) return;
        if (window.dclAvatarPreview || window.dclAvatarPreviewExpected || !window.matchMedia?.("(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)").matches) return;
        if (initialPreviewDecision().renderer !== "full") return;
        const card = event.currentTarget;
        setHover({ id: item.id, started: false });
        window.clearTimeout(hoverTimer.current);
        hoverTimer.current = window.setTimeout(() => {
          setHover(!document.hidden && card.matches(":hover") ? { id: item.id, started: true } : null);
        }, HOVER_DELAY_MS);
      }}
      onPointerLeave={leave}
      onPointerCancel={leave}
      mediaBadges={
        <>
          {hover?.id === item.id && (
            <>
              <Suspense fallback={pendingPreview}>
                {hover.started ? <CardPreview key={item.id} item={item} pending={pendingPreview} /> : pendingPreview}
              </Suspense>
              <Skeleton tone="band" className={styles.previewLoader} data-testid="card-skeleton" />
            </>
          )}
          {mediaBadges}
        </>
      }
    />
  );
}
