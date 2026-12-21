/* OpenStream detail page, new look.  Load this AFTER script.js (see the two lines for index.html).
   - description: 4 lines + More
   - cast panel gets a heading
   - series: season tabs + sideways 16:9 episode cards (replaces the episode list)
   - details panel (Status / Release date / Runtime / Certification / Origin country / Original language)
   - mouse wheel + mouse drag on every sideways strip (computer)
   It does not edit script.js: it wraps renderTitle() and replaces renderEpisodes(). */
(function () {
  'use strict';
  if (typeof renderTitle !== 'function' || typeof renderEpisodes !== 'function') { console.warn('detail-ui: script.js not found, nothing changed'); return; }

  var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function fmtDate(v) { // "11 Nov 2026"
    var d = new Date(v); if (isNaN(d)) return '';
    return d.getUTCDate() + ' ' + MON[d.getUTCMonth()] + ' ' + d.getUTCFullYear();
  }
  function listOf(v) { return Array.isArray(v) ? v.filter(Boolean).map(String) : (v ? String(v).split(',').map(function (x) { return x.trim(); }).filter(Boolean) : []); }
  function urlSafe(u) { return /^https?:\/\//i.test(u || '') ? String(u).replace(/[\\'"()\s]/g, function (c) { return '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'); }) : ''; }

  /* ---------------- the six facts ---------------- */
  var STATUS = { 'returning series': 'Ongoing', 'in production': 'In production', 'canceled': 'Canceled', 'cancelled': 'Canceled', 'ended': 'Ended', 'released': 'Released', 'planned': 'Planned', 'pilot': 'Pilot', 'post production': 'Post production', 'rumored': 'Rumored' };
  function statusLabel(v) { var t = String(v || '').trim(); return STATUS[t.toLowerCase()] || t; }
  function minutesOf(v) { // "1h" -> 60, "52min" -> 52, "1h 5m" -> 65
    var t = String(v == null ? '' : v).trim(), hm = t.match(/^(\d+)\s*h\w*\s*(?:(\d+)\s*m\w*)?$/i), mm = t.match(/^(\d+)\s*(?:min\w*|m)?$/i);
    return hm ? (+hm[1]) * 60 + (+hm[2] || 0) : mm ? +mm[1] : 0;
  }
  function showRuntime(meta) { // a series has no runtime of its own: the usual length of its episodes (the median)
    if (meta.runtime) return fmtRuntime(meta.runtime);
    var mins = (Array.isArray(meta.videos) ? meta.videos : []).map(function (v) { return minutesOf(v.runtime); }).filter(function (n) { return n > 0; }).sort(function (a, b) { return a - b; });
    if (!mins.length) return '';
    var mid = Math.floor(mins.length / 2);
    return fmtRuntime(String(mins.length % 2 ? mins[mid] : Math.round((mins[mid - 1] + mins[mid]) / 2)));
  }
  function detailRows(meta, type) {
    var ex = meta.app_extras || {};
    var release = type === 'series' ? String(meta.releaseInfo || '').replace(/(\d)\s*-\s*(\d|$)/, '$1\u2013$2') : (fmtDate(meta.released) || meta.releaseInfo || '');
    var runtime = showRuntime(meta);
    return [
      ['Status', statusLabel(meta.status)],
      ['Release date', release],
      ['Runtime', runtime],
      ['Certification', meta.ageRating || ex.certification || ex.certificationLocal || ''],
      ['Origin country', listOf(meta.country).join(', ')],
      ['Original language', listOf(meta.language).join(', ').toUpperCase()],
    ].filter(function (r) { return r[1]; });  // a fact the addon does not give is left out
  }
  function detailsHtml(meta, type) {
    var rows = detailRows(meta, type);
    if (!rows.length) return '';
    return '<div class="dx-h"><h2>' + (type === 'series' ? 'Show' : 'Movie') + ' Details</h2></div><dl class="dx-rows">' +
      rows.map(function (r) { return '<div class="dx-row"><dt>' + esc(r[0]) + '</dt><dd>' + esc(r[1]) + '</dd></div>'; }).join('') + '</dl>';
  }

  /* ---------------- episodes: season tabs + 16:9 cards ---------------- */
  var DX = { by: {}, meta: null, ref: '' };
  function cardHtml(ep, n) {
    var img = urlSafe(ep.thumbnail), date = fmtDate(ep.released || ep.firstAired), soon = date ? isUpcoming(ep.released || ep.firstAired) : ep.available === false;
    var rt = fmtRuntime(ep.runtime), title = ep.title || ep.name || ('Episode ' + ep.episode), desc = ep.overview || ep.description || '';
    return '<button type="button" class="dx-ep' + (img ? '' : ' dx-noimg') + '"' + (img ? ' style="background-image:url(\'' + img + '\')"' : '') +
      ' data-season="' + n + '" data-episode="' + esc(ep.episode == null ? '' : ep.episode) + '" aria-label="' + esc('S' + n + ' E' + ep.episode + ' ' + title) + '">' +
      '<span class="dx-ep-in"><span class="dx-chip">S' + n + ' E' + esc(ep.episode) + '</span>' +
      '<span class="dx-ep-t">' + esc(title) + '</span>' +
      '<span class="dx-ep-d">' + esc(desc) + '</span>' +
      '<span class="dx-ep-m"><span>' + esc(rt) + '</span><span>' + esc(date) + (soon ? (date ? ' ' : '') + '<span class="dx-soon">' + (date ? '(Upcoming)' : 'Upcoming') + '</span>' : '') + '</span></span></span></button>';
  }
  function cardsFor(n) { return (DX.by[n] || []).map(function (ep) { return cardHtml(ep, n); }).join(''); }

  renderEpisodes = function (meta) { // same name and same place as before, new look
    if (currentType !== 'series' || !Array.isArray(meta.videos) || !meta.videos.length) return '';
    var by = {};
    meta.videos.forEach(function (v) {
      if (v.episode == null && v.number != null) v.episode = v.number;
      var s = v.season == null ? 0 : v.season;
      if (s <= 0) return; // specials are skipped, as before
      (by[s] = by[s] || []).push(v);
    });
    var seasons = Object.keys(by).map(Number).sort(function (a, b) { return a - b; });
    if (!seasons.length) return '';
    seasons.forEach(function (s) { by[s].sort(function (a, b) { return (a.episode || 0) - (b.episode || 0); }); });
    var want = recallSeason(currentId), sel = seasons.indexOf(want) >= 0 ? want : seasons[0];
    DX = { by: by, meta: meta, ref: meta.imdb_id || meta.id || currentId };
    var multi = seasons.length > 1;
    return '<div class="dx-h"><h2>' + (multi ? 'Seasons' : 'Season ' + sel) + '</h2></div>' +
      (multi ? '<div class="dx-stabs dx-scroll" id="dxTabs" role="tablist" aria-label="Seasons">' + seasons.map(function (s) {
        return '<button type="button" class="dx-stab' + (s === sel ? ' on' : '') + '" role="tab" data-s="' + s + '" aria-selected="' + (s === sel) + '">Season ' + s + '</button>';
      }).join('') + '</div>' : '') +
      '<div class="dx-eps dx-scroll" id="dxEps">' + cardsFor(sel) + '</div>';
  };
  function selectSeason(n) { // only the cards and the highlighted tab change; the page and the tab strip stay where they are
    var tabs = document.querySelectorAll('.dx-stab');
    for (var i = 0; i < tabs.length; i++) { var on = +tabs[i].dataset.s === n; tabs[i].classList.toggle('on', on); tabs[i].setAttribute('aria-selected', on); }
    var eps = document.getElementById('dxEps'); if (!eps) return;
    eps.innerHTML = cardsFor(n); eps.scrollLeft = 0;
    rememberSeason(currentId, n);
  }
  content.addEventListener('click', function (e) {
    var t = e.target.closest ? e.target.closest('.dx-stab') : null;
    if (t) return selectSeason(+t.dataset.s);
    var c = e.target.closest ? e.target.closest('.dx-ep') : null;
    if (c && DX.meta && c.dataset.season && c.dataset.episode) goStreams('series', DX.ref + ':' + c.dataset.season + ':' + c.dataset.episode, DX.meta.name);
  });
  function centerTab() { var t = document.getElementById('dxTabs'), on = t && t.querySelector('.on'); if (on) t.scrollLeft = on.offsetLeft - (t.clientWidth - on.offsetWidth) / 2; }

  /* ---------------- description: 4 lines + More ---------------- */
  function setupDescription() {
    var d = content.querySelector('.description'); if (!d) return;
    d.classList.add('dx-clamp');
    var b = document.createElement('button');
    b.type = 'button'; b.className = 'dx-more'; b.textContent = 'More';
    d.insertAdjacentElement('afterend', b);
    b.addEventListener('click', function () {
      var open = d.classList.toggle('dx-open'); d.classList.toggle('dx-clamp', !open); b.textContent = open ? 'Less' : 'More';
    });
    var fit = function () { // only when the text really is longer than 4 lines
      if (!d.isConnected) return;
      if (d.classList.contains('dx-clamp')) b.classList.toggle('show', d.scrollHeight - d.clientHeight > 2); else b.classList.add('show');
    };
    fit(); requestAnimationFrame(fit);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(fit);
    window.addEventListener('resize', fit);
  }

  /* ---------------- people row: a series creator is a "Creator", not a "Director" ---------------- */
  if (typeof castPeople === 'function') {
    var originalCastPeople = castPeople;
    castPeople = function (meta) {
      var people = originalCastPeople(meta), roles = {};
      ((meta.app_extras && meta.app_extras.directors) || []).forEach(function (d) { if (d && d.name && d.character) roles[String(d.name).toLowerCase()] = d.character; });
      people.forEach(function (p) { var r = roles[String(p.name).toLowerCase()]; if (r && p.role === 'Director') p.role = r; });
      return people;
    };
  }

  /* ---------------- wrap renderTitle ---------------- */
  var originalRenderTitle = renderTitle;
  renderTitle = function (meta) {
    originalRenderTitle(meta);
    if (!meta) return;
    try {
      setupDescription();
      var cast = content.querySelector('.cast-row');
      if (cast) cast.insertAdjacentHTML('beforebegin', '<div class="dx-h"><h2>Cast</h2></div>');
      var body = content.querySelector('.detail-body');
      if (body) body.insertAdjacentHTML('beforeend', detailsHtml(meta, currentType));
      centerTab(); scan();
    } catch (err) { console.warn('detail-ui:', err); }
  };

  /* ---------------- sideways strips on a computer: wheel + drag ---------------- */
  // wheel -> sideways while the strip can still move that way (at its ends the page scrolls on); the mouse can also drag it.
  function enableDragWheel(el) {
    if (el._dw) return; el._dw = true;
    el.addEventListener('wheel', function (e) {
      if (e.ctrlKey || el.scrollWidth <= el.clientWidth + 1) return;
      if (Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return; // a sideways trackpad swipe already works
      var right = e.deltaY > 0, max = el.scrollWidth - el.clientWidth;
      if ((right && el.scrollLeft >= max - 1) || (!right && el.scrollLeft <= 0)) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY * (e.deltaMode === 1 ? 32 : 1);
    }, { passive: false });
    var down = false, moved = false, sx = 0, sl = 0;
    el.addEventListener('pointerdown', function (e) { if (e.pointerType !== 'mouse' || e.button !== 0) return; down = true; moved = false; sx = e.clientX; sl = el.scrollLeft; });
    el.addEventListener('pointermove', function (e) {
      if (!down) return;
      var dx = e.clientX - sx;
      if (!moved && Math.abs(dx) > 5) { moved = true; el.classList.add('dx-dragging'); }
      if (moved) el.scrollLeft = sl - dx;
    });
    var end = function () { down = false; setTimeout(function () { el.classList.remove('dx-dragging'); }, 0); };
    ['pointerup', 'pointerleave', 'pointercancel'].forEach(function (t) { el.addEventListener(t, end); });
    el.addEventListener('click', function (e) { if (moved) { e.preventDefault(); e.stopPropagation(); moved = false; } }, true); // a drag is not a tap
    el.addEventListener('dragstart', function (e) { e.preventDefault(); });
  }
  var STRIPS = '.dx-scroll, .rail, .cast-row, .tabs, .qtabs, .dd-row, .chip-row, .season-picker';
  function scan() { var l = document.querySelectorAll(STRIPS); for (var i = 0; i < l.length; i++) enableDragWheel(l[i]); }
  var scanT;
  new MutationObserver(function () { clearTimeout(scanT); scanT = setTimeout(scan, 60); }).observe(document.body, { childList: true, subtree: true });
  scan();

  window.__dx = { detailRows: detailRows, enableDragWheel: enableDragWheel, showRuntime: showRuntime }; // for testing
})();
