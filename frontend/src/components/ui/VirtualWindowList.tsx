import { Fragment, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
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

function VirtualWindowListActive<T>({
  items,
  getItemKey,
  renderItem,
  estimateSize = 84,
  gap = 0,
  overscan = 8,
}: Omit<VirtualWindowListProps<T>, 'threshold'>) {
  const listRef = useRef<HTMLDivElement>(null);
  const [scrollMargin, setScrollMargin] = useState(0);

  useLayoutEffect(() => {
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
  }, []);

  const virtualizer = useWindowVirtualizer({
    count: items.length,
    estimateSize: () => estimateSize,
    overscan,
    gap,
    scrollMargin,
    getItemKey: (index) => getItemKey(items[index], index),
  });

  return (
    <div
      ref={listRef}
      style={{
        height: `${virtualizer.getTotalSize()}px`,
        width: '100%',
        position: 'relative',
      }}
    >
      {virtualizer.getVirtualItems().map((vRow) => {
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
      })}
    </div>
  );
}

/**
 * Renders rows directly when `items.length <= threshold` (default 50), and
 * switches to `@tanstack/react-virtual` `useWindowVirtualizer` with dynamic
 * `measureElement` sizing for larger lists.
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
  if (items.length <= threshold) {
    return (
      <>
        {items.map((item, idx) => (
          <Fragment key={getItemKey(item, idx)}>{renderItem(item, idx)}</Fragment>
        ))}
      </>
    );
  }

  return (
    <VirtualWindowListActive
      items={items}
      getItemKey={getItemKey}
      renderItem={renderItem}
      estimateSize={estimateSize}
      gap={gap}
      overscan={overscan}
    />
  );
}
