/**
 * SpriteForge - "Add from Icon Library" in Upload Icons (Create Sprite and Update Sprite).
 * A dialog lists the Icon Library; the ticked icons are added to the icon list in the order they were ticked,
 * and the sprite keeps that order (SF.calculateLayout does not regroup picked icons by size).
 */
(function (SF) {
  'use strict';

  var STAGE = { mock_verified: 'Mock verified', master_verified: 'Master verified' };
  var pick = { order: [], q: '', stage: 'all' };

  function esc(v) { return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }
  function svgSrc(svg) { return 'data:image/svg+xml,' + encodeURIComponent(svg || ''); }
  function cleanName(n) { return String(n || '').replace(/\.svg$/i, ''); }

  function libraryIcons() {
    var all = ((SF.libState && SF.libState.icons) || []).filter(Boolean);
    var status = typeof SF.wfStatusOf === 'function' ? SF.wfStatusOf : function () { return ''; };
    var seen = {};
    return all.map(function (ic) {
      return { id: String(ic.id), name: cleanName(ic.name), svgText: ic.svgContent || '', stage: status(ic) };
    }).filter(function (ic) {
      if (!ic.svgText || !ic.name || seen[ic.name.toLowerCase()]) return false; // each name once
      seen[ic.name.toLowerCase()] = true;
      return true;
    });
  }

  function render() {
    var list = libraryIcons(), q = pick.q.toLowerCase();
    var byId = {};
    list.forEach(function (ic) { byId[ic.id] = ic; });
    pick.order = pick.order.filter(function (id) { return byId[id]; });
    var shown = list.filter(function (ic) {
      return (pick.stage === 'all' || ic.stage === pick.stage) && (!q || ic.name.toLowerCase().indexOf(q) >= 0);
    });
    var free = 0;
    var html = shown.map(function (ic) {
      var why = typeof SF.iconNameConflict === 'function' && SF.iconNameConflict(ic.name) ? 'already in the list' : '';
      var at = pick.order.indexOf(ic.id);
      if (why && at !== -1) { pick.order.splice(at, 1); at = -1; }
      if (!why) free++;
      var on = at !== -1;
      return '<button type="button" class="wf-pick-card' + (on ? ' is-on' : '') + (why ? ' is-off' : '') + '" data-sfpick="' + esc(ic.id) + '"' +
        (why ? ' disabled title="' + esc(why) + '"' : ' aria-pressed="' + on + '"') + '>' +
        '<span class="wf-pick-tick sf-pick-num" aria-hidden="true">' + (on ? (pick.order.indexOf(ic.id) + 1) : '') + '</span>' +
        (STAGE[ic.stage] ? '<span class="wf-pick-stage wf-pick-' + (ic.stage === 'master_verified' ? 'master' : 'mock') + '" title="' + STAGE[ic.stage] + '"></span>' : '') +
        '<img src="' + svgSrc(ic.svgText) + '" width="32" height="32" alt="" loading="lazy">' +
        '<span class="wf-pick-name">' + esc(ic.name) + '</span>' +
        (why ? '<span class="wf-pick-why">' + esc(why) + '</span>' : '') +
      '</button>';
    }).join('');
    var loading = SF.repoLib && SF.repoLib.loading;
    $('#sfPickGrid').html(html || '<div class="wf-pick-empty">' +
      (loading ? 'Loading the Icon Library…' : list.length ? 'No icon matches.' : 'The Icon Library is not loaded yet (sign in to load it).') + '</div>');
    var n = pick.order.length;
    $('#sfPickCount').text(plural(shown.length, 'icon') + (n ? ' · ' + n + ' selected' : ''));
    $('#sfPickAdd').prop('disabled', !n).text(n ? 'Add ' + plural(n, 'icon') : 'Add icons');
    $('#sfPickAll').prop('disabled', !free);
    $('.sf-pick-chip').removeClass('active').filter('[data-sfstage="' + pick.stage + '"]').addClass('active');
  }

  function open() {
    $('#sfPick').remove();
    pick = { order: [], q: '', stage: 'all' };
    $('body').append(
      '<div class="wf-dlg-overlay" id="sfPick"><div class="wf-dlg wf-pick" role="dialog" aria-modal="true" aria-labelledby="sfPickTitle">' +
        '<div class="wf-pick-head"><h3 id="sfPickTitle">Add from Icon Library</h3>' +
          '<button type="button" class="wf-pick-x" id="sfPickClose" aria-label="Close">&times;</button></div>' +
        '<p class="wf-dlg-sub">Tick the icons to add. They are added to the icon list, and placed in the sprite, in the order you tick them (the number on each tick).</p>' +
        '<div class="wf-pick-bar">' +
          '<input type="search" id="sfPickSearch" placeholder="Search icons by name" autocomplete="off" spellcheck="false">' +
          '<div class="wf-pick-chips" role="group" aria-label="Verification">' +
            '<button type="button" class="wf-pick-chip sf-pick-chip active" data-sfstage="all">All</button>' +
            '<button type="button" class="wf-pick-chip sf-pick-chip" data-sfstage="mock_verified">Mock verified</button>' +
            '<button type="button" class="wf-pick-chip sf-pick-chip" data-sfstage="master_verified">Master verified</button>' +
          '</div>' +
          '<button type="button" class="btn btn-ghost btn-sm" id="sfPickAll">Select all shown</button>' +
          '<button type="button" class="btn btn-ghost btn-sm" id="sfPickNone">Clear</button>' +
        '</div>' +
        '<div class="wf-pick-grid" id="sfPickGrid"></div>' +
        '<div class="wf-dlg-actions"><span class="wf-pick-count" id="sfPickCount"></span>' +
          '<button type="button" class="btn btn-ghost" id="sfPickCancel">Cancel</button>' +
          '<button type="button" class="btn btn-primary" id="sfPickAdd" disabled>Add icons</button></div>' +
      '</div></div>');
    render();
    if (!libraryIcons().length && typeof SF.loadRepoLibraryIcons === 'function') {
      $('#sfPickGrid').html('<div class="wf-pick-empty">Loading the Icon Library…</div>');
      $.when(SF.loadRepoLibraryIcons()).always(function () { if ($('#sfPick').length) render(); });
    }
    setTimeout(function () { $('#sfPickSearch').trigger('focus'); }, 30);
  }
  function close() { $('#sfPick').remove(); }

  $(document).on('click', '#sfPickLibrary', open);
  $(document).on('click', '#sfPickClose, #sfPickCancel', close);
  $(document).on('mousedown', '#sfPick', function (e) { if (e.target === this) close(); });
  $(document).on('keydown', function (e) { if (e.key === 'Escape' && $('#sfPick').length) close(); });
  $(document).on('input', '#sfPickSearch', function () { pick.q = $.trim(this.value); render(); });
  $(document).on('click', '.sf-pick-chip', function () { pick.stage = String($(this).data('sfstage')); render(); });
  $(document).on('click', '#sfPickGrid .wf-pick-card', function () {
    var id = String($(this).data('sfpick')), at = pick.order.indexOf(id);
    if (at !== -1) pick.order.splice(at, 1); else pick.order.push(id);
    var keep = document.getElementById('sfPickGrid').scrollTop;
    render();
    document.getElementById('sfPickGrid').scrollTop = keep;
  });
  $(document).on('click', '#sfPickAll', function () {
    $('#sfPickGrid .wf-pick-card').not('.is-off').each(function () {
      var id = String($(this).data('sfpick'));
      if (pick.order.indexOf(id) === -1) pick.order.push(id);
    });
    render();
  });
  $(document).on('click', '#sfPickNone', function () { pick.order = []; render(); });
  $(document).on('click', '#sfPickAdd', function () {
    var byId = {};
    libraryIcons().forEach(function (ic) { byId[ic.id] = ic; });
    var chosen = pick.order.map(function (id) { return byId[id]; }).filter(Boolean);
    close();
    if (!chosen.length) return;
    var added = SF.addSvgTexts(chosen.map(function (ic) { return { name: ic.name + '.svg', text: ic.svgText }; }), { keepOrder: true });
    SF.showToast(plural(added.length, 'icon') + ' added from the Icon Library');
  });

  SF.openSpriteLibraryPicker = open;
})(window.SpriteForge);
