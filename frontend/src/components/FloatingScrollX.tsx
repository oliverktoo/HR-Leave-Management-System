// A wide table's horizontal scrollbar that stays usable anywhere on the page:
// while the table is on screen but its own scrollbar (at the bottom) is not,
// a copy is pinned to the bottom of the window and kept in sync.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
}

export function FloatingScrollX({ children, className = 'table-container', style }: Props) {
  const boxRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const syncing = useRef(false);
  const [bar, setBar] = useState<{ show: boolean; left: number; width: number; scrollWidth: number }>(
    { show: false, left: 0, width: 0, scrollWidth: 0 });

  const measure = useCallback(() => {
    const box = boxRef.current;
    if (!box) return;
    const r = box.getBoundingClientRect();
    const vh = window.innerHeight;
    const overflows = box.scrollWidth > box.clientWidth + 1;
    // Table visible, but its bottom edge (and own scrollbar) below the window
    const show = overflows && r.top < vh - 40 && r.bottom > vh;
    setBar(prev => (prev.show === show && prev.left === r.left && prev.width === r.width && prev.scrollWidth === box.scrollWidth)
      ? prev : { show, left: r.left, width: r.width, scrollWidth: box.scrollWidth });
  }, []);

  useLayoutEffect(measure);

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const ro = new ResizeObserver(measure);
    ro.observe(box);
    if (box.firstElementChild) ro.observe(box.firstElementChild);
    window.addEventListener('scroll', measure, true);   // capture: also inner scrolling containers
    window.addEventListener('resize', measure);
    return () => {
      ro.disconnect();
      window.removeEventListener('scroll', measure, true);
      window.removeEventListener('resize', measure);
    };
  }, [measure]);

  // Keep the two scroll positions in step (guarding against echo)
  const follow = (from: HTMLDivElement | null, to: HTMLDivElement | null) => {
    if (!from || !to) return;
    if (syncing.current) { syncing.current = false; return; }
    if (to.scrollLeft !== from.scrollLeft) {
      syncing.current = true;
      to.scrollLeft = from.scrollLeft;
    }
  };

  useEffect(() => {
    if (bar.show && barRef.current && boxRef.current) barRef.current.scrollLeft = boxRef.current.scrollLeft;
  }, [bar.show]);

  return (
    <>
      <div ref={boxRef} className={className} style={style} onScroll={() => follow(boxRef.current, barRef.current)}>
        {children}
      </div>
      {bar.show && (
        <div
          ref={barRef}
          onScroll={() => follow(barRef.current, boxRef.current)}
          aria-hidden="true"
          style={{
            position: 'fixed', bottom: 0, left: bar.left, width: bar.width, height: 18,
            overflowX: 'auto', overflowY: 'hidden', zIndex: 40,
            background: 'var(--surface, rgba(255,255,255,0.92))', borderTop: '1px solid #e5e7eb',
            boxShadow: '0 -2px 6px rgba(15, 23, 42, 0.06)',
          }}
        >
          <div style={{ width: bar.scrollWidth, height: 1 }} />
        </div>
      )}
    </>
  );
}
