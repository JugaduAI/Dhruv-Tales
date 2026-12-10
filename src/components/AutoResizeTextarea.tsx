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

  const syncHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextHeight = el.scrollHeight;
    if (nextHeight > 0) {
      el.style.height = `${nextHeight}px`;
    }
  }, []);

  useLayoutEffect(() => {
    syncHeight();
  }, [value, defaultValue, syncHeight]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const handleResize = () => syncHeight();
    window.addEventListener('resize', handleResize);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => syncHeight());
      observer.observe(el);
    }
    return () => {
      window.removeEventListener('resize', handleResize);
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
