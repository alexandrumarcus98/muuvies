import * as Tabs from '@radix-ui/react-tabs';

export interface SegmentedTabItem<T extends string> {
  value: T;
  label: string;
  badge?: string | number;
}

interface SegmentedTabsProps<T extends string> {
  value: T;
  onValueChange: (value: T) => void;
  items: SegmentedTabItem<T>[];
  ariaLabel: string;
  listClassName?: string;
  tabClassName?: string;
}

export function SegmentedTabs<T extends string>({
  value,
  onValueChange,
  items,
  ariaLabel,
  listClassName = 'bp-segmented',
  tabClassName = 'bp-tab',
}: SegmentedTabsProps<T>) {
  return (
    <Tabs.Root value={value} onValueChange={(next) => onValueChange(next as T)}>
      <Tabs.List className={listClassName} aria-label={ariaLabel}>
        {items.map((item) => (
          <Tabs.Trigger
            key={item.value}
            value={item.value}
            className={`${tabClassName}${value === item.value ? ' is-active' : ''}`}
          >
            <span>{item.label}</span>
            {item.badge !== undefined ? <span className="ws-tab-count">{item.badge}</span> : null}
          </Tabs.Trigger>
        ))}
      </Tabs.List>
    </Tabs.Root>
  );
}
