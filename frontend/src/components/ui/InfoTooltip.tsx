import type { ReactNode } from 'react';
import * as Tooltip from '@radix-ui/react-tooltip';

interface InfoTooltipProps {
  content: string;
  children: ReactNode;
  side?: 'top' | 'right' | 'bottom' | 'left';
}

export function InfoTooltip({ content, children, side = 'top' }: InfoTooltipProps) {
  return (
    <Tooltip.Provider delayDuration={300}>
      <Tooltip.Root>
        <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content className="ws-tooltip-content" side={side} sideOffset={6}>
            {content}
            <Tooltip.Arrow className="ws-tooltip-arrow" />
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}
