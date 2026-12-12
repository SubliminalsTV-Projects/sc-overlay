(() => {
  const token = new URLSearchParams(location.hash.slice(1)).get('pair');
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return;

  const originalFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) {
      return originalFetch.call(window, input, init);
    }
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set('Authorization', 'Bearer ' + token);
    return originalFetch.call(window, input, { ...init, headers });
  };

  const OriginalEventSource = window.EventSource;
  window.EventSource = class extends OriginalEventSource {
    constructor(input, init) {
      const url = new URL(input, location.href);
      if (url.origin === location.origin && url.pathname === '/chat/events') {
        url.searchParams.set('pair', token);
      }
      super(url.href, init);
    }
  };
})();
