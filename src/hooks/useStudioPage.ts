import { useEffect, useState } from 'react';

// Keyed state prevents even a single render of another viewer's previous results.
export function useStudioPage<T>(key: string, load: () => Promise<T>) {
  const [result, set] = useState<{key:string; data?:T; failed?:boolean}>();
  useEffect(() => {
    let current = true;
    set(undefined);
    if (key) void Promise.resolve().then(load).then(
      data => { if (current) set({key,data}); },
      () => { if (current) set({key,failed:true}); }
    );
    return () => { current = false; };
    // key includes every query input and explicit refresh generation.
  }, [key]);
  return result?.key === key ? result : {data:undefined,failed:false};
}

export function useStudioSearch(scope: string) {
  const [activeScope, setScope] = useState(scope);
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);

  // Reset during render so no effect can commit the previous filters under a new owner/story.
  if (scope !== activeScope) {
    setScope(scope);
    setText('');
    setQuery('');
    setPage(0);
  }

  useEffect(() => {
    if (text.trim() === query) return;
    const timer = setTimeout(() => {
      setQuery(text.trim());
      setPage(0);
    }, 320);
    return () => clearTimeout(timer);
  }, [scope, text, query]);
  return {text, setText, query, page, setPage};
}
