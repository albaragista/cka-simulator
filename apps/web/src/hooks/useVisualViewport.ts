import { useEffect, useRef, useState } from 'react';
import {
  computeVisualViewportMetrics,
  type VisualViewportMetrics,
} from '../lib/mobileMode.ts';

export interface UseVisualViewportOptions {
  /** When true, resets iOS Safari / WebView window scroll shifts so TopBar and terminal stay pinned. */
  pinScrollTop?: boolean;
  /** Optional callback fired whenever visualViewport dimensions change. */
  onResize?: (metrics: VisualViewportMetrics) => void;
}

const SSR_METRICS: VisualViewportMetrics = {
  heightPx: 0,
  offsetTop: 0,
  keyboardLikelyOpen: false,
  shouldResetWindowScroll: false,
};

/**
 * Tracks `window.visualViewport` resize & scroll events (rAF-throttled), keeps
 * `--app-vvh` synced on `document.documentElement`, detects when the OS soft
 * keyboard is likely open, and optionally pins `window.scrollTo(0, 0)` on iOS.
 */
export function useVisualViewport(
  options: UseVisualViewportOptions = {},
): VisualViewportMetrics {
  const { pinScrollTop = false, onResize } = options;
  const pinRef = useRef(pinScrollTop);
  pinRef.current = pinScrollTop;
  const onResizeRef = useRef(onResize);
  onResizeRef.current = onResize;

  const [metrics, setMetrics] = useState<VisualViewportMetrics>(() => {
    if (typeof window === 'undefined') return SSR_METRICS;
    const vv = window.visualViewport;
    return computeVisualViewportMetrics({
      innerHeight: window.innerHeight,
      viewportHeight: vv?.height,
      viewportOffsetTop: vv?.offsetTop,
    });
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;

    let rafId: number | null = null;

    const sync = () => {
      rafId = null;
      const vv = window.visualViewport;
      const next = computeVisualViewportMetrics({
        innerHeight: window.innerHeight,
        viewportHeight: vv?.height,
        viewportOffsetTop: vv?.offsetTop,
      });

      if (typeof document !== 'undefined' && next.heightPx > 0) {
        document.documentElement.style.setProperty('--app-vvh', `${next.heightPx}px`);
      }

      if (pinRef.current && next.shouldResetWindowScroll) {
        window.scrollTo(0, 0);
      }

      setMetrics((prev) =>
        prev.heightPx === next.heightPx &&
        prev.offsetTop === next.offsetTop &&
        prev.keyboardLikelyOpen === next.keyboardLikelyOpen
          ? prev
          : next,
      );
      onResizeRef.current?.(next);
    };

    const scheduleSync = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(sync);
    };

    sync();

    const vv = window.visualViewport;
    vv?.addEventListener('resize', scheduleSync);
    vv?.addEventListener('scroll', scheduleSync);
    window.addEventListener('resize', scheduleSync);

    return () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      vv?.removeEventListener('resize', scheduleSync);
      vv?.removeEventListener('scroll', scheduleSync);
      window.removeEventListener('resize', scheduleSync);
    };
  }, []);

  return metrics;
}
