/* OpenStream: if the browser cannot read an addon directly (the addon's server does not allow it, or it only speaks http),
   ask our own server to fetch that addon file instead. Load this BEFORE script.js.
   It only touches GET requests for cross-site .json files, and only for logged-in users. */
(function () {
  var nativeFetch = window.fetch.bind(window);
  var SKIP = { 'v3.sg.media-imdb.com': 1, 'catalog.nuvio.tv': 1, 'raw.githubusercontent.com': 1 }; // these have their own handling
  var viaProxy = {}; // hosts we could not reach directly: go straight to the proxy for them

  function token() {
    try { var a = JSON.parse(localStorage.getItem('openstream_account')); return (a && a.token) || ''; } catch (e) { return ''; }
  }
  function toProxy(href, init) {
    return nativeFetch('/api/addon-proxy?url=' + encodeURIComponent(href), {
      method: 'GET', cache: 'no-store', headers: { Authorization: 'Bearer ' + token() }, signal: init && init.signal,
    });
  }
  window.fetch = function (input, init) {
    var raw = typeof input === 'string' ? input : (input instanceof URL ? input.href : null);
    if (!raw) return nativeFetch(input, init);
    var u; try { u = new URL(raw, location.href); } catch (e) { return nativeFetch(input, init); }
    var method = String((init && init.method) || 'GET').toUpperCase();
    var eligible = method === 'GET' && /^https?:$/.test(u.protocol) && u.origin !== location.origin
      && !SKIP[u.hostname] && /\.json$/i.test(u.pathname) && !!token();
    if (!eligible) return nativeFetch(input, init);

    if (viaProxy[u.host]) {
      return toProxy(u.href, init).catch(function () { return nativeFetch(input, init); }); // proxy itself unreachable: try directly once more
    }
    return nativeFetch(input, init).catch(function (err) {
      if (!(err instanceof TypeError)) throw err; // timeouts / aborts are not a CORS problem
      return toProxy(u.href, init).then(function (r) {
        if (r.status === 401 || r.status === 429 || r.status === 503) throw err;   // proxy not usable right now: show the normal error
        if (r.ok) viaProxy[u.host] = true;
        return r;
      }, function () { throw err; });
    });
  };
})();
