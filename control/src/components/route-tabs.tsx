'use client';

import { usePathname, useSearchParams } from 'next/navigation';
import { replaceSearchParams } from '@/lib/url-state';
import { Tabs } from '@/components/ui/tabs';

/**
 * Tabs whose active value lives in the URL (`?<param>=<value>`), so a tab can be linked to
 * and survives a reload. Falls back to `defaultValue` when the param is absent or unknown.
 */
export function RouteTabs({
  param = 'tab',
  defaultValue,
  values,
  children,
  className,
}: {
  param?: string;
  defaultValue: string;
  values: string[];
  children: React.ReactNode;
  className?: string;
}) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const requested = searchParams.get(param);
  const value = requested && values.includes(requested) ? requested : defaultValue;

  const onValueChange = (next: string) => {
    const params = new URLSearchParams(searchParams.toString());
    if (next === defaultValue) params.delete(param);
    else params.set(param, next);
    // Every tab is already rendered: switching needs no server round trip.
    replaceSearchParams(pathname, params);
  };

  return (
    <Tabs value={value} onValueChange={onValueChange} className={className}>
      {children}
    </Tabs>
  );
}
