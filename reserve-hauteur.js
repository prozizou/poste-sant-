// Réserve la place des blocs remplis par les données (même hauteur qu'à la
// dernière visite sur cet écran) : la page ne « saute » plus quand Firebase répond.
// Utilisation : const place = psReserve('rapports', '#a, .b'); … puis, une fois
// les données affichées : place.liberer();
(function () {
  'use strict';
  window.psReserve = function (cle, selecteurs) {
    var nom = 'psH:' + cle, larg = window.innerWidth, memo = null;
    try { memo = JSON.parse(localStorage.getItem(nom)); } catch (e) {}
    var els = Array.prototype.slice.call(document.querySelectorAll(selecteurs));
    if (memo && memo.l === larg && memo.n === els.length)
      els.forEach(function (e, i) { if (memo.h[i] > 0) e.style.minHeight = memo.h[i] + 'px'; });
    var fait = false;
    return {
      liberer: function () {
        if (fait) return; fait = true;
        els.forEach(function (e) { e.style.minHeight = ''; });
        var h = els.map(function (e) { return Math.round(e.getBoundingClientRect().height * 100) / 100; });
        try { localStorage.setItem(nom, JSON.stringify({ l: larg, n: els.length, h: h })); } catch (e) {}
      }
    };
  };
})();
