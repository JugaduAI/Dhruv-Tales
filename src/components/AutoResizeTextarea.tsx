import React, { useCallback, useEffect, useLayoutEffect, useRef } from 'react';

export interface AutoResizeTextareaProps
  extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  minRows?: number;
}

/**
 * Textarea that grows and shrinks automatically line-by-line as content changes
 * (including programmatic updates such as bilingual auto-translation) with zero internal scrollbars.
 */
export const AutoResizeTextarea: React.FC<AutoResizeTextareaProps> = ({
  value,
  defaultValue,
  minRows = 3,
  className = '',
  onChange,
  rows,
  ...rest
}) => {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const lastWidthRef = useRef<number>(0);

  const syncHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    const prevHeight = el.style.height;
    el.style.height = 'auto';
    const nextHeight = el.scrollHeight;
    if (nextHeight > 0) {
      const target = `${nextHeight}px`;
      if (target !== prevHeight || el.style.height !== target) {
        el.style.height = target;
      }
    } else if (prevHeight) {
      el.style.height = prevHeight;
    }
  }, []);

  useLayoutEffect(() => {
    syncHeight();
  }, [value, defaultValue, syncHeight]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    lastWidthRef.current = el.clientWidth;
    let rafId: number | null = null;
    const scheduleSync = () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        syncHeight();
      });
    };
    window.addEventListener('resize', scheduleSync);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver((entries) => {
        const entry = entries[0];
        const nextWidth = entry
          ? Math.round(entry.contentRect.width)
          : Math.round(el.clientWidth);
        // Only recalculate height when width changes so height mutations never cause ResizeObserver loops
        if (nextWidth !== lastWidthRef.current) {
          lastWidthRef.current = nextWidth;
          scheduleSync();
        }
      });
      observer.observe(el);
    }
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', scheduleSync);
      observer?.disconnect();
    };
  }, [syncHeight]);

  return (
    <textarea
      {...rest}
      ref={textareaRef}
      rows={rows ?? minRows}
      value={value}
      defaultValue={defaultValue}
      onChange={(e) => {
        onChange?.(e);
        syncHeight();
      }}
      className={`overflow-hidden resize-none leading-relaxed ${className}`.trim()}
    />
  );
};
