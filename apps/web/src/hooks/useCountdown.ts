import { useEffect, useRef, useState } from 'react';

import { deadlineReached, remainingUntil } from '../lib/timer.ts';

/**
 * Ticks a countdown against a fixed wall-clock deadline (ms since the epoch).
 *
 * `onExpire` fires once per deadline, exactly when remaining time first reaches
 * zero — that is what drives the exam's auto-submit. Re-sync the deadline from
 * the server periodically to stay aligned with server time.
 */
export function useCountdown(deadlineAt: number | null, onExpire?: () => void): number {
  const remaining = useRemaining(deadlineAt);

  const expireRef = useRef(onExpire);
  expireRef.current = onExpire;
  const firedRef = useRef(false);

  useEffect(() => {
    firedRef.current = false;
  }, [deadlineAt]);

  useEffect(() => {
    if (!deadlineReached(deadlineAt, remaining)) return;
    firedRef.current = true;
    expireRef.current?.();
  }, [deadlineAt, remaining]);

  return remaining;
}

function useRemaining(deadlineAt: number | null): number {
  // Seed from the clock rather than from a placeholder. A zero seed is not a
  // neutral value — the expiry effect below would read it as "time is up" and
  // fire an auto-submit on the first render, which is the bug this guards.
  const [remaining, setRemaining] = useState(() => (deadlineAt === null ? 0 : remainingUntil(deadlineAt, Date.now())));

  useEffect(() => {
    if (deadlineAt === null) {
      setRemaining(0);
      return;
    }
    const tick = () => setRemaining(remainingUntil(deadlineAt, Date.now()));
    tick();
    const timer = window.setInterval(tick, 250);
    return () => window.clearInterval(timer);
  }, [deadlineAt]);

  return remaining;
}
