import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useWindowVirtualizer } from '@tanstack/react-virtual';

export const VIRTUAL_LIST_THRESHOLD = 50;

interface VirtualWindowListProps<T> {
  items: T[];
  getItemKey: (item: T, index: number) => string | number;
  renderItem: (item: T, index: number) => ReactNode;
  estimateSize?: number;
  gap?: number;
  overscan?: number;
  threshold?: number;
}

/**
 * Renders rows directly when `items.length <= threshold` (default 50), and
 * switches to `@tanstack/react-virtual` `useWindowVirtualizer` with dynamic
 * `measureElement` sizing for larger lists while preserving row DOM/focus
 * identity across the threshold.
 */
export function VirtualWindowList<T>({
  items,
  getItemKey,
  renderItem,
  estimateSize = 84,
  gap = 0,
  overscan = 8,
  threshold = VIRTUAL_LIST_THRESHOLD,
}: VirtualWindowListProps<T>) {
  const isVirtualized = items.length > threshold;
  const listRef = useRef<HTMLDivElement>(null);
  const [scrollMargin, setScrollMargin] = useState(0);

  const getItemKeyRef = useRef(getItemKey);
  getItemKeyRef.current = getItemKey;
  const stableGetItemKey = useCallback(
    (index: number) => getItemKeyRef.current(items[index], index),
    [items],
  );

  useLayoutEffect(() => {
    if (!isVirtualized) return;
    const updateMargin = () => {
      if (!listRef.current) return;
      const rect = listRef.current.getBoundingClientRect();
      setScrollMargin(rect.top + window.scrollY);
    };
    updateMargin();
    window.addEventListener('resize', updateMargin);
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateMargin) : null;
    if (observer && document.body) {
      observer.observe(document.body);
    }
    return () => {
      window.removeEventListener('resize', updateMargin);
      observer?.disconnect();
    };
  }, [isVirtualized]);

  const virtualizer = useWindowVirtualizer({
    count: items.length,
    enabled: isVirtualized,
    estimateSize: () => estimateSize,
    overscan,
    gap,
    scrollMargin,
    getItemKey: stableGetItemKey,
  });

  return (
    <div
      ref={listRef}
      style={
        isVirtualized
          ? {
              height: `${virtualizer.getTotalSize()}px`,
              width: '100%',
              position: 'relative',
            }
          : { display: 'contents' }
      }
    >
      {isVirtualized
        ? virtualizer.getVirtualItems().map((vRow) => {
            const item = items[vRow.index];
            if (item === undefined) return null;
            return (
              <div
                key={vRow.key}
                data-index={vRow.index}
                ref={virtualizer.measureElement}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  transform: `translateY(${vRow.start - virtualizer.options.scrollMargin}px)`,
                }}
              >
                {renderItem(item, vRow.index)}
              </div>
            );
          })
        : items.map((item, idx) => (
            <div key={getItemKey(item, idx)} style={{ display: 'contents' }}>
              {renderItem(item, idx)}
            </div>
          ))}
    </div>
  );
}
