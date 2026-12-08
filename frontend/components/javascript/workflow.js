/**
 * SpriteForge - Icon verification workflow
 *
 * - Verification badges on Library icons (unverified / mock requested / mock verified / master requested / master verified),
 *   found by comparing the UI library (Iconassest) with the mock branch and the master branch sprites
 * - Request Icon form (target sprite: utilicon = crmutil_icons, cssicon = svg_cssicons)
 * - Two stages, each with a Visual audit then a UI audit:
 *     unverified    → audits → an admin pushes to the mock branch       → mock verified
 *     mock verified → audits → an admin approves + pushes to the master branch → master verified
 * - Requests page: step progress, admin can assign Visual audit + UI audit approvers, reviewers approve/reject
 * - Members page (admin only): add members with a role and an approver type (None / Visual audit / UI audit)
 */
(function (SF, $) {
  'use strict';

  var TARGETS = { crmutil_icons: 'utilicon (crmutil_icons.svg)', svg_cssicons: 'cssicon (svg_cssicons.svg)' };
  var STATUS_LABEL = {
    unverified: 'Unverified', requested: 'Mock requested', mock_verified: 'Mock verified',
    master_requested: 'Master requested', master_verified: 'Master verified'
  };
  // Request stage → the repository router that holds its branch (mock = REPO_BRANCH, master = MASTER_REPO_BRANCH).
  var STAGE_API = { mock: 'api/master-library', master: 'api/master-branch' };
  var BRANCH_LABEL = { mock: 'Mock branch', master: 'Master branch' };
  function stageOf(r) { return r && r.stage === 'master' ? 'master' : 'mock'; }
  var ROLE_INFO = {
    designer: 'Designer — decides the menus this member can open (preset for design work). Approving requests is set separately under Approver.',
    ui: 'UI — decides the menus this member can open (preset for UI work). Approving requests is set separately under Approver.',
    admin: 'Admin — manages members and roles, assigns approvers, and pushes approved icons to the main library.'
  };
  var APPROVER_INFO = {
    none: 'Not an approver: will not be offered when requests are assigned.',
    designer: 'Visual audit — checks the visual quality of requested icons (shape, grid, style). Gets a mail and a Cliq bot message when a request is waiting for their visual audit.',
    ui: 'UI audit — checks how the icon fits the product UI (size, usage, naming). Gets a mail and a Cliq bot message after the visual audit is approved.'
  };
  // Stage labels shown to people (the stored keys stay designer | ui).
  var AUDIT = { designer: 'Visual audit', ui: 'UI audit' };
  var STAGE = { designer: 'Visual', ui: 'UI' };
  // "Visual approved" / "UI rejected" ...
  function decisionPill(decision, slot) {
    return '<span class="vf-pill vf-pill-' + decision + '">' + STAGE[slot] + ' ' + decision + '</span>';
  }
  // Timeline action labels for stored actions like designer_approved.
  var ACTION_LABEL = { requested: 'requested (mock)', requested_master: 'requested (master)', pushed: 'pushed',
    pushed_mock: 'pushed to mock', pushed_master: 'approved + pushed to master', admin_declined: 'declined by admin', admin_rejected: 'rejected by admin',
    resubmitted: 'fixed and resubmitted', npm_published: 'published to npm', npm_publish_failed: 'npm publish failed', npm_republish_requested: 're-publish requested',
    cliq_sent: 'Cliq message sent', cliq_failed: 'Cliq message failed', notify_failed: 'notification failed' };
  function actionLabel(action) {
    var m = /^(designer|ui)_(approved|rejected)$/.exec(action);
    return m ? STAGE[m[1]] + ' ' + m[2] : ACTION_LABEL[action] || action.replace(/_/g, ' ');
  }
  // Approver type of a member: designer | ui | '' (none). Older rows without the field used their Designer/UI role.
  function approverOf(m) {
    var a = String(m.approverType || '');
    if (a === 'designer' || a === 'ui') return a;
    if (a === 'none') return '';
    return m.memberType === 'designer' || m.memberType === 'ui' ? m.memberType : '';
  }
  function isExpiredMember(m) { return !!m.expiresAt && new Date(m.expiresAt).getTime() <= Date.now(); }
  var TICK = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg>';

  // Mail link: /?request=<id>. Remember it across the sign-in redirect, then open that request.
  (function captureDeepLink() {
    try {
      var m = location.search.match(/[?&]request=([^&#]+)/);
      if (!m) return;
      sessionStorage.setItem('sf_deeplink_request', decodeURIComponent(m[1]));
      var rest = location.search.replace(/([?&])request=[^&#]*&?/, '$1').replace(/[?&]$/, '');
      history.replaceState(null, '', location.pathname + rest + location.hash);
    } catch (e) {}
  })();

  var wf = SF.wf = { role: null, email: null, statuses: {}, requests: [], openId: null, cmp: {}, branches: {}, members: [], roles: [], menuCatalog: [], menus: null };

  // sidebar menu key → button selector, and which menu(s) open each page
  var MENU_SELECTORS = {
    create_sprite: '.sidebar-link[data-mode="new"]', update_sprite: '.sidebar-link[data-mode="existing"]', create_svg: '#createSvgBtn',
    customise: '#helpDocBtn', library: '#iconLibraryBtn, #combineIconsBtn, #animateIconBtn', asset_store: '#assetStoreBtn', figma: '#figmaBtn', webfont: '#webfontBtn', settings: '#settingsBtn',
    saved_sprites: '#savedSpritesBtn', saved_webfonts: '#savedWebfontsBtn', saved_assets: '#savedAssetsBtn', most_used: '#mostUsedBtn',
    request_icon: '#requestIconNavBtn', requests: '#wfRequestsBtn', members: '#wfMembersBtn'
  };
  var PAGE_MENU = {
    generator: ['create_sprite', 'update_sprite'], createsvg: ['create_svg'], helpdoc: ['customise'], iconlibrary: ['library'], combineicons: ['library'], animateicon: ['library'], assetstore: ['asset_store'],
    webfont: ['webfont'], savedsprites: ['saved_sprites'], savedwebfonts: ['saved_webfonts'], savedassets: ['saved_assets'], mostused: ['most_used'],
    requesticon: ['request_icon'], wfrequests: ['requests'], wfmembers: ['members']
  };

  function menuAllowed(key) { return !wf.menus || wf.menus.indexOf(key) !== -1; }
  function pageAllowed(page) {
    var keys = PAGE_MENU[page];
    return !keys || keys.some(menuAllowed);
  }
  function firstAllowedPage() {
    var order = ['generator', 'iconlibrary', 'requesticon', 'wfrequests', 'mostused', 'savedsprites', 'savedwebfonts', 'savedassets', 'assetstore', 'webfont', 'createsvg', 'helpdoc', 'wfmembers'];
    return order.filter(pageAllowed)[0] || null;
  }

  // Hide the sidebar items the signed-in role may not open (and section labels left with nothing under them).
  function applyMenus() {
    Object.keys(MENU_SELECTORS).forEach(function (key) {
      if (key === 'members') return; // handled by role === admin
      $(MENU_SELECTORS[key]).toggleClass('hidden', !menuAllowed(key));
    });
    $('.sidebar-label').each(function () {
      var any = false;
      $(this).nextUntil('.sidebar-label', '.sidebar-link').each(function () { if (!$(this).hasClass('hidden')) any = true; });
      $(this).toggleClass('hidden', !any);
    });
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function api(method, path, body) {
    return new Promise(function (resolve, reject) {
      $.ajax({
        url: SF.masterLibraryUrl('api/' + path),
        type: method,
        dataType: 'json',
        headers: SF.masterLibraryAuthHeaders(),
        contentType: 'application/json',
        data: body ? JSON.stringify(body) : undefined,
        success: resolve,
        error: function (xhr) {
          var m = (xhr.responseJSON && xhr.responseJSON.message) || xhr.statusText || 'Request failed';
          if (xhr.status === 404 && !xhr.responseJSON) m = 'API not found on the server — restart or redeploy the backend (it is running old code)';
          var e = new Error(m); e.status = xhr.status; e.call = method + ' ' + String(path).split('?')[0];
          e.rejected = xhr.responseJSON && xhr.responseJSON.rejected;   // icons the server's SVG sanitizer refused
          reject(e);
        }
      });
    });
  }

  // A server error says which call failed, so "what did I click" is not needed to find it.
  function fail(e) {
    if (typeof SF.showSvgRefusal === 'function' && SF.showSvgRefusal(e)) return;   // the SVG sanitizer said no: its own alert
    var msg = e && e.message ? e.message : 'Something went wrong';
    if (e && e.call && (!e.status || e.status >= 500)) { msg += ' (' + e.call + ')'; if (window.console) console.error('[workflow] ' + e.call + ' failed: ' + (e.message || '')); }
    SF.showToast(msg);
  }
  // Icons of a group answer that the server's SVG sanitizer refused ({ name, message, problems }): shown in its alert.
  function alertUnsafe(refused) {
    var list = (refused || []).filter(function (x) { return x && x.problems && x.problems.length; });
    if (list.length && typeof SF.showSvgRejected === 'function') SF.showSvgRejected(list.map(function (x) { return { name: x.name, problems: x.problems }; }), { logged: true });
  }
  // A refused commit (mock / master push): the error, and the sanitizer's alert when that is why.
  function pushError(xhr) {
    var d = xhr.responseJSON, e = new Error((d && d.message) || 'Push failed');
    e.rejected = d && d.rejected;
    if (typeof SF.showSvgRefusal === 'function') SF.showSvgRefusal(e);
    return e;
  }

  // Something only the page knows, for the admin Activity Log (never blocks, never shows an error).
  SF.wfTrack = function (type, fields) { api('POST', 'activity/track', $.extend({ type: type }, fields || {})).catch(function () {}); };

  // ── identity / status ────────────────────────────────────────────────────
  function loadMe() {
    return api('GET', 'me').then(function (r) {
      wf.role = r.role; wf.email = r.email; wf.menus = r.menus || null;
      $('#wfMembersBtn, #wfActivityLogBtn, #skillAdminBtn').toggleClass('hidden', r.role !== 'admin');
      applyMenus();
      if (typeof SF.refreshMasterLibraryRole === 'function') SF.refreshMasterLibraryRole();
    }).catch(function () {
      wf.role = null; wf.menus = null; $('#wfMembersBtn, #wfActivityLogBtn, #skillAdminBtn').addClass('hidden');
      if (typeof SF.refreshMasterLibraryRole === 'function') SF.refreshMasterLibraryRole();
    });
  }

  function loadStatuses() {
    var mine = api('GET', 'icon-status').then(function (r) {
      wf.statuses = {}; wf.drawings = {};
      (r.statuses || []).forEach(function (s) { wf.statuses[s.sprite + ':' + s.symbolId] = s.status; wf.drawings[s.sprite + ':' + s.symbolId] = s.drawing || ''; });
    }).catch(function () { /* signed out / table missing: icons just show as unverified */ });
    return Promise.all([mine, loadRepoIds()]).then(function () {
      renderStatusFilter();
      if (typeof SF.renderLibraryGrid === 'function' && $('#libGrid').length) SF.renderLibraryGrid();
    });
  }

  // Compare the UI library (Iconassest) with both CRM_UI_LIBRARY branches by NAME and DRAWING (icon-compare.js):
  // the same drawing on master → master verified, on mock → mock verified, whatever the request records say.
  // A name that exists on a branch with a different drawing does not count: the UI library icon changed.
  var C = SF.iconCompare;
  function normId(id) { return C.normId(id); }
  var SPRITE_FILES = ['crmutil_icons', 'svg_cssicons'];
  STAGE_API.ui = 'api/icon-library';
  BRANCH_LABEL.ui = 'UI library';

  function fetchRepoText(stage, name) {
    return new Promise(function (resolve, reject) {
      $.ajax({
        url: SF.masterLibraryUrl(STAGE_API[stage] + '/file?name=' + encodeURIComponent(name)), type: 'GET', dataType: 'text',
        headers: SF.masterLibraryAuthHeaders(), timeout: 60000,
        success: function (t) { resolve(t || ''); },
        error: function (xhr) {
          var j = null; try { j = xhr.responseJSON || JSON.parse(xhr.responseText || ''); } catch (e) {}
          reject(new Error((j && j.message) || 'Could not load ' + name + ' from the ' + BRANCH_LABEL[stage].toLowerCase()));
        }
      });
    });
  }

  // Index of one branch's sprites; null when none could be read (not signed in / repo unreachable: retry next time).
  function loadBranch(stage) {
    if (!SF.masterLibraryUrl) return Promise.resolve(null);
    return Promise.all(SPRITE_FILES.map(function (f) {
      return fetchRepoText(stage, f + '.svg').then(function (text) { return { sprite: f, text: text }; }, function () { return null; });
    })).then(function (texts) { return texts.some(Boolean) ? C.branchIndex(texts) : null; });
  }
  // The UI library sprite(s): normalized symbol id → drawing key.
  function loadUiDrawings() {
    var files = ((SF.repoLib && SF.repoLib.sprites) || []).map(function (s) { return s.file || s.name; }).filter(Boolean);
    if (!files.length) files = ['crmutil_icons.svg'];
    return Promise.all(files.map(function (f) { return fetchRepoText('ui', String(f).split('/').pop()).catch(function () { return null; }); })).then(function (texts) {
      if (!texts.some(Boolean)) return null;
      var keys = {};
      texts.forEach(function (t) { var k = C.spriteIcons(t); Object.keys(k).forEach(function (id) { keys[id] = k[id]; }); });
      return keys;
    });
  }

  function loadRepoIds() {
    var jobs = [];
    if (!wf.cmp.mock) jobs.push(loadBranch('mock').then(function (x) { wf.cmp.mock = x; }));
    if (!wf.cmp.master) jobs.push(loadBranch('master').then(function (x) { wf.cmp.master = x; }));
    if (!wf.cmp.ui) jobs.push(loadUiDrawings().then(function (x) { wf.cmp.ui = x; }));
    if (!wf.branches.mock) {
      ['mock', 'master'].forEach(function (st) {
        jobs.push(Promise.resolve($.getJSON(SF.masterLibraryUrl(STAGE_API[st] + '/config'))).then(function (c) { wf.branches[st] = c.branch || ''; }, function () {}));
      });
    }
    return Promise.all(jobs);
  }
  // After a push (or a UI library sync) the sprites changed: compare again.
  function resetRepoIds() { wf.cmp = {}; }
  SF.wfResetCompare = resetRepoIds;

  // How a UI library icon compares with one branch: 'same' | 'alias' (same drawing, other name) | 'changed' | ''.
  function compareWith(icon, stage) {
    var key = wf.cmp.ui ? wf.cmp.ui[normId(icon.symbolId)] : '';
    return C.match(icon.symbolId, key, wf.cmp[stage]);
  }
  function onBranch(icon, stage) { var m = compareWith(icon, stage); return m === 'same' || m === 'alias'; }
  // The name the matching drawing has on that branch (differs for an alias).
  function nameOn(icon, stage) {
    var b = wf.cmp[stage], m = compareWith(icon, stage), id = normId(icon.symbolId);
    if (!b) return '';
    if (m === 'alias') { var k = wf.cmp.ui && wf.cmp.ui[id]; return b.realId[b.byKey[k]] || b.byKey[k] || ''; }
    return b.realId[id] || '';
  }

  // Fingerprint of the icon's current UI library drawing ('' until the UI library sprite is read).
  function uiFingerprint(icon) { return wf.cmp.ui ? C.fingerprint(wf.cmp.ui[normId(icon.symbolId)]) : ''; }

  SF.wfStatusOf = function (icon) {
    var k = icon.sprite + ':' + icon.symbolId, st = wf.statuses[k] || 'unverified';
    var compared = !!(wf.cmp.mock && wf.cmp.master);
    // A push made by this tool records the drawing it pushed: still valid while the UI library drawing is unchanged
    // (the copy in the branch sprite is re-placed/scaled, so its markup need not match the UI library's).
    var pushed = !!(wf.drawings && wf.drawings[k]) && wf.drawings[k] === uiFingerprint(icon);
    if (onBranch(icon, 'master') || (st === 'master_verified' && pushed)) return 'master_verified';
    if (st === 'requested' || st === 'master_requested') return st;
    if (onBranch(icon, 'mock') || (st === 'mock_verified' && pushed)) return 'mock_verified';
    if (compared) return 'unverified'; // not on either branch with this drawing (new, or changed in the UI library)
    return st === 'master_verified' ? 'mock_verified' : st;
  };
  // Which mock sprite already holds this icon's drawing ('' when unknown).
  function mockSpriteOf(icon) {
    var b = wf.cmp.mock, id = normId(icon.symbolId);
    if (!b || !onBranch(icon, 'mock')) return '';
    if (compareWith(icon, 'mock') === 'alias') { var k = wf.cmp.ui && wf.cmp.ui[id]; return b.sprite[b.byKey[k]] || ''; }
    return b.sprite[id] || '';
  }
  // One line per branch for tooltips: "Master: different drawing under this name · Mock: same drawing as zcicn-x".
  function compareText(icon) {
    if (!wf.cmp.mock && !wf.cmp.master) return '';
    return ['master', 'mock'].map(function (stage) {
      var m = compareWith(icon, stage);
      return BRANCH_LABEL[stage].replace(' branch', '') + ': ' + (m === 'same' ? 'same icon' : m === 'alias' ? 'same drawing as ' + nameOn(icon, stage)
        : m === 'changed' ? 'different drawing under this name' : 'not there');
    }).join(' · ');
  }

  // One glyph per status, drawn on the Library tile (no text): dashed ring = unverified, ring + clock = mock requested,
  // filled disc + tick = mock verified, shield + clock = master requested, filled shield + tick = master verified.
  var MARK_SVG = {
    unverified: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><circle cx="12" cy="12" r="8.5" stroke-dasharray="3.2 3.2"/></svg>',
    requested: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><polyline points="12 7.5 12 12 15.2 14"/></svg>',
    mock_verified: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9.5" fill="currentColor"/><polyline points="7.5 12.3 10.6 15.3 16.5 9" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    master_requested: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.8l7.5 2.8v6c0 4.8-3.2 8.3-7.5 10-4.3-1.7-7.5-5.2-7.5-10v-6L12 2.8z"/><polyline points="12 8.5 12 12.3 14.6 13.8"/></svg>',
    master_verified: '<svg viewBox="0 0 24 24"><path d="M12 2.2l8 3v6.3c0 5-3.4 8.8-8 10.6-4.6-1.8-8-5.6-8-10.6V5.2l8-3z" fill="currentColor"/><polyline points="8 12.2 10.9 15 16.2 9.4" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>'
  };
  var MARK_TIP = {
    unverified: 'Unverified — tick the icon and use "Request verification" to request the mock verification',
    requested: 'Mock requested — waiting for the audits and the admin push to the mock branch',
    mock_verified: 'Mock verified — on the mock branch; tick the icon and use "Request verification" to request the push to master',
    master_requested: 'Master requested — waiting for the audits and the admin approval',
    master_verified: 'Master verified — on the master branch'
  };
  SF.wfBadgeHtml = function (icon) {
    var st = SF.wfStatusOf(icon);
    var tip = (MARK_TIP[st] || STATUS_LABEL[st] || st) + (compareText(icon) ? '\n' + compareText(icon) : '');
    return '<span class="vf-mark vf-mark-' + st + '" data-vf-symbol="' + esc(icon.symbolId) + '" data-vf-sprite="' + esc(icon.sprite) +
      '" title="' + esc(tip) + '" aria-label="' + esc(STATUS_LABEL[st] || st) + '">' + (MARK_SVG[st] || MARK_SVG.unverified) + '</span>';
  };

  function renderStatusFilter() {
    var $bar = $('#libStatusFilter');
    if (!$bar.length) {
      $bar = $('<div class="vf-status-filter" id="libStatusFilter"></div>').insertAfter('#libSourceFilter');
    }
    var cur = SF.libState.statusFilter || 'all';
    var counts = { all: 0 };
    (SF.libState.icons || []).forEach(function (ic) {
      if (ic.source !== 'repo') return;
      counts.all++; var s = SF.wfStatusOf(ic); counts[s] = (counts[s] || 0) + 1;
    });
    var chips = [['all', 'All status']].concat(Object.keys(STATUS_LABEL).map(function (k) { return [k, STATUS_LABEL[k]]; }));
    // Each status chip carries the marker the tiles show, so the chips double as the legend.
    $bar.html(chips.map(function (c) {
      return '<button type="button" class="lib-source-chip' + (c[0] === cur ? ' active' : '') + '" data-vf-filter="' + c[0] + '"' +
        (MARK_TIP[c[0]] ? ' title="' + esc(MARK_TIP[c[0]]) + '"' : '') + '>' +
        (MARK_SVG[c[0]] ? '<span class="vf-mark vf-mark-inline vf-mark-' + c[0] + '" aria-hidden="true">' + MARK_SVG[c[0]] + '</span>' : '') +
        esc(c[1]) + ' <span class="lib-source-count">' + (counts[c[0]] || 0) + '</span></button>';
    }).join('') +
      // Separate filter: one chip per icon category (library-icon-categories.js); combines with the status chips.
      (SF.iconCategories ? SF.iconCategories.chipsHtml() : ''));
  }

  // Keep the status counts in step with the grid: the repo icons usually arrive after the statuses,
  // so every grid render (initial load, sync, search, source filter) also refreshes the counts.
  if (typeof SF.renderLibraryGrid === 'function' && !SF.renderLibraryGrid._vfCounts) {
    var renderGrid = SF.renderLibraryGrid;
    SF.renderLibraryGrid = function () {
      var r = renderGrid.apply(this, arguments);
      if ($('#libSourceFilter').length) renderStatusFilter();
      updateBulkRequest();
      return r;
    };
    SF.renderLibraryGrid._vfCounts = true;
  }

  // Sync from repo (force) re-reads the UI library and both branches, so compare them again.
  if (typeof SF.loadRepoLibraryIcons === 'function' && !SF.loadRepoLibraryIcons._vfCompare) {
    var loadRepoIcons = SF.loadRepoLibraryIcons;
    SF.loadRepoLibraryIcons = function (force) {
      var job = loadRepoIcons.apply(this, arguments);
      if (force) Promise.resolve(job).then(function () { resetRepoIds(); return loadStatuses(); }).catch(function () {});
      return job;
    };
    SF.loadRepoLibraryIcons._vfCompare = true;
  }

  $(document).on('click', '[data-vf-filter]', function () {
    SF.libState.statusFilter = $(this).data('vf-filter');
    SF.renderLibraryGrid();
  });

  // ── "Request verification" for the ticked Library icons (selection bar, next to "Add Selected to Sprite") ──
  // Unverified icons get a mock request, mock verified icons a master request; the rest cannot be requested.
  var REQ_ICON = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.2l8 3v6.3c0 5-3.4 8.8-8 10.6-4.6-1.8-8-5.6-8-10.6V5.2l8-3z"/><polyline points="8.5 12 11 14.5 15.5 9.5"/></svg>';
  function selectedRepoIconsForRequest() {
    var sel = (SF.libState && SF.libState.selected) || {};
    return ((SF.libState && SF.libState.icons) || []).filter(function (i) { return i && i.source === 'repo' && sel[i.id]; });
  }
  function requestableSelection() {
    return selectedRepoIconsForRequest().map(function (ic) { return { ic: ic, stage: requestStageOf(ic) }; })
      .filter(function (x) { return !!x.stage; });
  }
  function updateBulkRequest() {
    var $bar = $('#libBulkActions');
    if (!$bar.length) return;
    if (!$('#libReqSelectedBtn').length) {
      $('<button class="btn btn-primary btn-sm" id="libReqSelectedBtn" type="button" disabled>' + REQ_ICON + ' <span>Request verification</span></button>')
        .insertAfter($('#libGenerateWebfontBtn').length ? '#libGenerateWebfontBtn' : '#libAddSelectedBtn');
    }
    var sel = selectedRepoIconsForRequest(), req = requestableSelection();
    var mocks = req.filter(function (x) { return x.stage === 'mock'; }).length, masters = req.length - mocks;
    $('#libReqSelectedBtn').prop('disabled', !req.length)
      .attr('title', !sel.length ? 'Tick repository icons to request their verification'
        : !req.length ? 'The ticked icons are already requested or on the master branch'
        : (mocks ? mocks + ' mock verification' : '') + (mocks && masters ? ' · ' : '') + (masters ? masters + ' push to master' : ''))
      .find('span').text('Request verification' + (req.length ? ' (' + req.length + ')' : ''));
  }
  SF.wfUpdateBulkRequest = updateBulkRequest;
  // Ticking icons does not re-render the grid: refresh the button after each change.
  $(document).on('change', '.library-select-checkbox, #libSelectAllVisible', function () { setTimeout(updateBulkRequest, 0); });
  $(document).on('click', '#libGrid .lib-card', function () { setTimeout(updateBulkRequest, 0); });

  function ensureRequestDialog() {
    if ($('#libReqDialog').length) return;
    $('body').append(
      '<div class="lps-overlay lreq-overlay hidden" id="libReqDialog" role="dialog" aria-modal="true" aria-labelledby="lreqTitle">' +
        '<div class="lcat lreq">' +
          '<div class="lcat-head"><b id="lreqTitle">Request verification</b>' +
            '<button class="lpp-close" id="lreqClose" type="button" aria-label="Close">' +
              '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button></div>' +
          '<div class="lcat-hint" id="lreqHint"></div>' +
          '<div class="lreq-list" id="lreqList"></div>' +
          '<div class="vf-form lreq-form">' +
            '<label id="lreqTargetWrap">Sprite for the mock verification<select id="lreqTarget">' +
              Object.keys(TARGETS).map(function (k) { return '<option value="' + k + '">' + esc(TARGETS[k]) + '</option>'; }).join('') +
            '</select></label>' +
            '<label id="lreqNameWrap">Group name <input id="lreqName" type="text" maxlength="80" placeholder="Optional, for example: Kiosk icons" autocomplete="off"></label>' +
            '<label>Note<textarea id="lreqNote" rows="3" maxlength="1000" placeholder="Where will they be used?"></textarea></label>' +
          '</div>' +
          '<div class="lreq-foot">' +
            '<button class="btn btn-ghost btn-sm" id="lreqCancel" type="button">Cancel</button>' +
            '<button class="btn btn-primary btn-sm" id="lreqSubmit" type="button">Submit</button>' +
          '</div>' +
        '</div>' +
      '</div>');
  }
  function closeRequestDialog() { $('#libReqDialog').addClass('hidden'); }
  function openRequestDialog() {
    var req = requestableSelection();
    if (!req.length) { SF.showToast('Tick unverified or mock verified repository icons first'); return; }
    ensureRequestDialog();
    var mocks = req.filter(function (x) { return x.stage === 'mock'; }).length, masters = req.length - mocks;
    $('#lreqHint').text(
      (mocks ? mocks + ' icon' + (mocks === 1 ? '' : 's') + ' → mock verification (Visual audit → UI audit → admin pushes to ' + branchName('mock') + ')' : '') +
      (mocks && masters ? '  ·  ' : '') +
      (masters ? masters + ' icon' + (masters === 1 ? '' : 's') + ' → push to master (Visual audit → UI audit → admin approves, ' + branchName('master') + ')' : ''));
    $('#lreqList').html(req.map(function (x) {
      var ic = x.ic, src = ic.svgContent ? 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(ic.svgContent) : '';
      return '<div class="lreq-row">' + (src ? '<img src="' + src + '" alt="">' : '<span class="lreq-noimg"></span>') +
        '<span class="lreq-name">' + esc(ic.name) + ' <small>' + esc(ic.sprite) + '.svg</small></span>' +
        '<span class="vf-pill-tag vf-stage-' + x.stage + '">' + (x.stage === 'master' ? 'push to master' : 'mock verification') + '</span></div>';
    }).join(''));
    $('#lreqTargetWrap').toggleClass('hidden', !mocks);
    $('#lreqNote').val(''); $('#lreqName').val('');
    $('#lreqNameWrap').toggleClass('hidden', req.length < 2);
    $('#lreqSubmit').prop('disabled', false).text(req.length === 1 ? 'Submit request' : 'Submit ' + req.length + ' icons as ' + (mocks && masters ? 'two groups' : 'one group'));
    $('#libReqDialog').removeClass('hidden');
  }
  $(document).on('click', '#libReqSelectedBtn', openRequestDialog);
  $(document).on('click', '#lreqClose, #lreqCancel', closeRequestDialog);
  $(document).on('click', '#libReqDialog', function (e) { if (e.target === this) closeRequestDialog(); });
  $(document).on('keydown', function (e) { if (e.key === 'Escape' && $('#libReqDialog').length && !$('#libReqDialog').hasClass('hidden')) closeRequestDialog(); });

  // A new request starts in the Visual audit step: open that tab (not whichever tab was viewed last), and for a
  // single request open it too, so the new entry is in view.
  function showNewRequests(id) {
    wf.reqTab = 'visual';
    if (id) wf.openId = id;
    SF.switchPage('wfrequests');
  }

  // Who was told about a new group: the Visual audit approvers (never the person who made the request).
  function notifiedText(res) {
    var n = res.notified || {};
    if (res.selfOnly) return 'nobody was notified: you are the only Visual audit approver, and an approver cannot review their own request';
    if (!n.approvers) return 'nobody was notified: there is no Visual audit approver in Members yet';
    return 'Visual audit approvers (' + n.approvers + '): mail ' + n.designer + ' sent' + (n.failed ? ', ' + n.failed + ' failed' + (n.error ? ' (' + n.error + ')' : '') : '') +
      ', Cliq ' + n.cliq + ' sent' + (n.cliqFailed ? ', ' + n.cliqFailed + ' failed' + (n.cliqError ? ' (' + n.cliqError + ')' : '') : '') +
      (n.local ? ' (local run: logged, not delivered)' : '') + '. You do not get a message for your own request.';
  }

  // The ticked icons are requested together as ONE group (one per branch): one call, and one message to the approvers.
  $(document).on('click', '#lreqSubmit', function () {
    var req = requestableSelection();
    if (!req.length) { closeRequestDialog(); return; }
    var $btn = $(this).prop('disabled', true), label = $btn.text(), target = $('#lreqTarget').val(), total = req.length, created = 0, firstId = null;
    var icons = req.map(function (x) {
      var ic = x.ic, onMock = mockSpriteOf(ic);
      return { symbolId: ic.symbolId, sprite: ic.sprite, iconName: ic.name, svg: ic.svgContent, stage: x.stage,
        inMock: onBranch(ic, 'mock'), inMaster: onBranch(ic, 'master'), drawing: uiFingerprint(ic), targetSprite: x.stage === 'master' && onMock ? onMock : target };
    });
    $btn.text('Submitting ' + total + ' icon' + (total === 1 ? '' : 's') + '…');
    api('POST', 'request-groups', { name: $('#lreqName').val(), note: $('#lreqNote').val(), targetSprite: target, icons: icons }).then(function (res) {
      created = res.created || 0;
      var groups = res.groups || [], refused = res.refused || [];
      alertUnsafe(refused);
      firstId = groups[0] && groups[0].firstRequest;
      closeRequestDialog();
      SF.showToast(created + ' of ' + total + ' icon' + (total === 1 ? '' : 's') + ' requested' +
        (groups.length > 1 ? ' in ' + groups.length + ' groups' : created > 1 ? ' as one group' : '') +
        (refused.length ? ' · not requested: ' + refused.slice(0, 3).map(function (x) { return x.name + ': ' + x.message; }).join('; ') + (refused.length > 3 ? ' …' : '') : '') +
        (created ? ' · ' + notifiedText(res) : ''));
      return loadStatuses().catch(function () {});
    }).then(function () {
      if (typeof SF.renderLibraryGrid === 'function') SF.renderLibraryGrid();
      updateBulkRequest();
      if (created) showNewRequests(created === 1 ? firstId : null);
    }).catch(function (e) { fail(e); $btn.prop('disabled', false).text(label); });
  });

  // ── Request Icon page ────────────────────────────────────────────────────
  function repoIcons() { return (SF.repoLib && SF.repoLib.icons) || []; }

  function renderRequestForm() {
    var $body = $('#requestIconPage .panel-body');
    if (!$body.length) return;
    var icons = repoIcons();
    var pre = wf.prefill || {};
    wf.prefill = null;
    var opts = icons.map(function (ic) {
      var sel = ic.symbolId === pre.symbolId && ic.sprite === pre.sprite ? ' selected' : '';
      return '<option value="' + esc(ic.id) + '"' + sel + '>' + esc(ic.name) + ' — ' + esc(ic.sprite) + '</option>';
    }).join('');
    $body.html(
      '<div class="vf-form">' +
        '<label>Icon (from the UI library)<select id="wfReqIcon">' + (opts || '<option value="">Loading icons…</option>') + '</select></label>' +
        '<img class="vf-form-preview hidden" id="wfReqPreview" alt="">' +
        '<div class="vf-flow" id="wfReqFlow"></div>' +
        '<label>Sprite<select id="wfReqTarget">' +
          Object.keys(TARGETS).map(function (k) { return '<option value="' + k + '">' + esc(TARGETS[k]) + '</option>'; }).join('') +
        '</select></label>' +
        '<label>Note<textarea id="wfReqNote" rows="3" maxlength="1000" placeholder="Where will it be used?"></textarea></label>' +
        '<div><button class="btn btn-primary btn-sm" id="wfReqSubmit" type="button">Request verification</button></div>' +
        '<div class="vf-msg" id="wfReqHelp"></div>' +
      '</div>');
    updateRequestPreview();
    if (!wf.cmp.mock || !wf.cmp.master || !wf.cmp.ui) loadRepoIds().then(updateRequestPreview);
    if (!icons.length && typeof SF.loadRepoLibraryIcons === 'function') {
      Promise.resolve(SF.loadRepoLibraryIcons(false)).then(function () { if (repoIcons().length) renderRequestForm(); });
    }
  }

  function selectedRepoIcon() {
    var id = $('#wfReqIcon').val();
    return repoIcons().filter(function (ic) { return ic.id === id; })[0] || null;
  }

  // Which request the selected icon can get: 'mock' (unverified), 'master' (mock verified) or '' (already in a stage / done).
  function requestStageOf(ic) {
    var st = ic ? SF.wfStatusOf(ic) : '';
    return st === 'unverified' ? 'mock' : st === 'mock_verified' ? 'master' : '';
  }
  function branchName(stage) { return BRANCH_LABEL[stage] + (wf.branches[stage] ? ' (' + wf.branches[stage] + ')' : ''); }

  function updateRequestPreview() {
    var ic = selectedRepoIcon();
    var $p = $('#wfReqPreview');
    if (ic && ic.svgContent) {
      $p.attr('src', 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(ic.svgContent)).removeClass('hidden');
    } else { $p.addClass('hidden'); }
    var st = ic ? SF.wfStatusOf(ic) : '', stage = requestStageOf(ic), onMock = ic && mockSpriteOf(ic);
    var steps = stage === 'master'
      ? ['Mock verified', 'Visual audit', 'UI audit', 'Admin approves', branchName('master')]
      : ['Unverified', 'Visual audit', 'UI audit', 'Admin push', branchName('mock')];
    $('#wfReqFlow').html(ic ? '<span class="vf-pill-tag vf-stage-' + (stage || 'done') + '">' + esc(STATUS_LABEL[st] || st) + '</span> ' +
      (stage ? steps.map(esc).join(' <span class="vf-arrow">→</span> ') : '<span class="vf-msg">' + esc(
        st === 'master_verified' ? 'Already on the master branch — nothing to request.'
        : 'This icon already has an open request — follow it on the Icon Requests page.') + '</span>') : '');
    // A master request goes into the sprite the icon already has on the mock branch.
    if (stage === 'master' && onMock) $('#wfReqTarget').val(onMock);
    $('#wfReqTarget').prop('disabled', stage === 'master' && !!onMock);
    $('#wfReqSubmit').prop('disabled', !stage).text(stage === 'master' ? 'Request push to master' : 'Request mock verification');
    $('#wfReqHelp').text(stage === 'master'
      ? 'The Visual audit and the UI audit check it again; then only an admin can approve and push it to the master branch.'
      : 'The Visual audit and then the UI audit have to approve; then an admin pushes it to the mock branch.');
  }

  $(document).on('change', '#wfReqIcon', updateRequestPreview);

  $(document).on('click', '#wfReqSubmit', function () {
    var ic = selectedRepoIcon();
    if (!ic) { SF.showToast('Pick an icon first'); return; }
    var stage = requestStageOf(ic);
    if (!stage) { SF.showToast('This icon cannot be requested now'); return; }
    var $btn = $(this).prop('disabled', true);
    api('POST', 'requests', {
      symbolId: ic.symbolId, sprite: ic.sprite, iconName: ic.name, svg: ic.svgContent, stage: stage,
      inMock: onBranch(ic, 'mock'), inMaster: onBranch(ic, 'master'), drawing: uiFingerprint(ic),
      targetSprite: $('#wfReqTarget').val(), note: $('#wfReqNote').val()
    }).then(function (res) {
      var n = res.notified || {};
      SF.showToast(n.designer
        ? 'Request submitted — mailed ' + n.designer + ' Visual audit approver' + (n.designer === 1 ? '' : 's') + '. UI audit approvers are mailed after the visual audit is approved. The Cliq bot sends the same.' + (n.cliqFailed ? ' · Cliq: ' + n.cliqFailed + ' message(s) failed' + (n.cliqError ? ': ' + n.cliqError : '') : '') + (n.local ? ' (NOT delivered — no Catalyst credentials; see the server log)' : '') + (n.failed ? ' · ' + n.failed + ' mail(s) failed' + (n.error ? ': ' + n.error : '') : '')
        : n.selfOnly ? 'Request submitted — nobody was mailed: you are the only Visual audit approver and cannot approve your own request. Add another Visual audit approver (or an admin can enable ALLOW_SELF_APPROVAL).'
        : n.failed ? 'Request submitted — mail failed: ' + (n.error || 'see the request timeline')
        : 'Request submitted — no Visual audit approvers yet, ask an admin to add them');
      wf.newId = res.request && res.request.ROWID;
      return loadStatuses();
    }).then(function () { showNewRequests(wf.newId); })
      .catch(fail).then(function () { $btn.prop('disabled', false); updateRequestPreview(); });
  });

  // ── Requests page ────────────────────────────────────────────────────────
  function requestsPageHtml() {
    return '<div class="content hidden" id="wfRequestsPage">' +
      '<div class="panel vf-waiting-panel hidden" id="wfWaitingPanel"><div class="panel-header"><h3 class="panel-title" id="wfWaitingTitle">Waiting for approval</h3></div>' +
        '<div class="panel-body-flush"><div id="wfWaiting"></div></div></div>' +
      '<div class="panel">' +
      '<div class="panel-header"><h3 class="panel-title">Icon Requests</h3>' +
        '<div class="panel-actions"><button class="btn btn-ghost btn-sm vf-pill hidden" id="wfMailTest" type="button" title="Send one test mail to yourself to check that approval mails can be delivered">Send test mail to me</button>' +
        '<button class="btn btn-ghost btn-sm vf-pill hidden" id="wfCliqTest" type="button" title="Send one test Cliq bot message to yourself to check that approval cards can be delivered">Send test Cliq message to me</button></div></div>' +
      '<div class="vf-mailtest hidden" id="wfMailTestResult"></div>' +
      '<div class="panel-body-flush"><div id="wfRequestsList"></div><div id="wfRequestDetail"></div></div>' +
      '</div></div>';
  }

  function pill(status) { return '<span class="vf-pill vf-pill-' + status + '">' + esc(status) + '</span>'; }
  // Request status in words: an audited request still waits for an admin to push it.
  function statusPill(r) {
    if (r.status === 'approved') return '<span class="vf-pill vf-pill-pending">' + 'waiting for push approval' + '</span>';
    if (r.status === 'pushed') {
      var on = stageOf(r) === 'master' ? 'on master' : 'on mock', rel = releaseState(r);
      return '<span class="vf-pill vf-pill-pushed">' + on + (rel === 'published' ? ' · v' + esc(r.releaseVersion) : '') + '</span>' +
        (rel === 'failed' ? ' <span class="vf-pill vf-pill-rejected" title="' + esc(r.releaseError || '') + '">npm publish failed</span>'
          : rel === 'requested' ? ' <span class="vf-pill vf-pill-pending" title="An admin asked for the npm publish again; it is published when an admin logs in to npm and presses Re-publish">re-publish requested…</span>'
          : rel === 'pending' ? ' <span class="vf-pill vf-pill-pending" title="Not published to npm yet: an admin logs in to npm on the request and presses Re-publish">not published yet…</span>' : '');
    }
    return pill(r.status);
  }
  // npm release of a pushed request: 'published' | 'failed' | 'requested' (an admin asked to publish again) |
  // 'pending' (pushed in the last day, no result yet) | ''.
  function releaseState(r) {
    if (r.releaseStatus === 'published' || r.releaseStatus === 'failed' || r.releaseStatus === 'requested') return r.releaseStatus;
    return r.status === 'pushed' && r.pushedAt && Date.now() - new Date(r.pushedAt).getTime() < 864e5 ? 'pending' : '';
  }
  function stageTag(r) { var st = stageOf(r); return '<span class="vf-pill-tag vf-stage-' + st + '">' + (st === 'master' ? 'Master' : 'Mock') + '</span>'; }
  function dataUri(svg) { return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg || ''); }

  // The request detail opens directly under the row that was clicked (its own table row), not under the whole list.
  // It is ONE element that moves: back to its home under the list before the list is redrawn, then under the open
  // request's row again. A request whose row is not in the tab on screen keeps the home place.
  function detailHome() {
    var $d = $('#wfRequestDetail');
    if ($d.closest('#wfRequestsList').length) $d.appendTo($('#wfRequestsList').parent());
    $('#wfRequestsList .vf-detail-row').remove();
  }
  function placeDetail() {
    detailHome();
    var $rows = $('#wfRequestsList .vf-row').removeClass('vf-row-open');
    if (!wf.openId) return;
    var $row = $rows.filter(function () { return String($(this).data('vf-req')) === String(wf.openId); }).first();
    if (!$row.length) return;
    $row.addClass('vf-row-open');
    if ($row.is('tr')) $('<tr class="vf-detail-row"><td colspan="' + $row.children('td').length + '"></td></tr>').insertAfter($row).children('td').append($('#wfRequestDetail'));
    else $('<div class="vf-detail-row"></div>').insertAfter($row).append($('#wfRequestDetail'));
  }
  function closeRequest() { wf.openId = null; clearTimeout(wf.relTimer); $('#wfRequestDetail').empty(); placeDetail(); }

  function loadRequests() {
    detailHome();
    $('#wfRequestsList').html('<div class="vf-empty">Loading…</div>');
    return api('GET', 'requests').then(function (r) {
      wf.requests = r.requests || [];
      wf.groupsById = {};
      (r.groups || []).forEach(function (g) { wf.groupsById[String(g.id)] = g; });
      if (r.me && !wf.email) wf.email = r.me;
      // After an approval or a push the request is in the next step: open that step's tab and mark the row(s).
      if (wf.follow) {
        var ids = wf.follow.map(String); wf.follow = null;
        var hit = wf.requests.filter(function (x) { return ids.indexOf(String(x.ROWID)) >= 0; })[0];
        var next = hit && GROUPS.filter(function (g) { return g.test(hit); })[0];
        if (next) {
          wf.reqTab = next.key; wf.flash = ids;
          if (next.key === 'done') wf.doneFilter = $.extend({}, DONE_DEFAULT); // latest first, nothing hidden: the row is at the top
        }
      }
      if (r.role) wf.role = r.role;
      if (typeof SF.refreshMasterLibraryRole === 'function') SF.refreshMasterLibraryRole();
      $('#wfMailTest, #wfCliqTest').toggleClass('hidden', wf.role !== 'admin');
      renderRequestsList();
      if (wf.openId) openRequest(wf.openId);
      if (wf.role === 'admin') {
        return api('GET', 'members').then(function (m) { wf.members = m.members || []; }).catch(function () {}).then(renderWaiting);
      }
      renderWaiting();
    }).catch(function (e) {
      $('#wfRequestsList').html('<div class="vf-empty">' + esc(e.message) + '</div>');
    });
  }

  // One review slot (Designer or UI): who may act, and the state. Every approver of the type was mailed on submit,
  // unless an admin assigned the slot to one person.
  function reviewerCell(assigned, decision, by, notifiedCsv, status, slot, notYet) {
    var label = AUDIT[slot];
    if (notYet && !decision && status === 'pending') return '<span class="vf-msg">starts after the Visual audit is approved</span>';
    var pool = String(notifiedCsv || '').split(',').filter(Boolean);
    var who = assigned ? esc(assigned)
      : pool.length ? '<span title="' + esc(pool.join(', ')) + '">' + pool.length + ' ' + label + ' approver' + (pool.length === 1 ? '' : 's') + '</span>'
      : '<span class="vf-msg">no ' + label + ' approvers</span>';
    var state = decision ? decisionPill(decision, slot) + (by ? ' <span class="vf-msg">by ' + esc(by) + '</span>' : '')
      : (status === 'pending' && (assigned || pool.length) ? '<span class="vf-pill vf-pill-pending">waiting for approval</span>' : '');
    return who + '<div>' + state + '</div>';
  }

  var MAIL_TAG = {
    failed: ['mail not delivered', 'The approval mail could not be sent — see the request timeline, fix it, then use "Resend mail".'],
    partial: ['some mails failed', 'Some approvers could not be mailed — see the request timeline, then use "Resend mail".'],
    logged: ['mail not sent (local run)', 'No Catalyst credentials on this server, so the mail was only logged.']
  };
  function mailTag(r) {
    var t = MAIL_TAG[r.mailStatus];
    return t ? '<div><span class="vf-pill vf-pill-rejected" title="' + esc(t[1]) + '">' + t[0] + '</span></div>' : '';
  }
  function canDelete(r) {
    return wf.role === 'admin' || (String(r.requestedBy).toLowerCase() === String(wf.email || '').toLowerCase() && (r.status === 'pending' || r.status === 'rejected'));
  }

  // Who still has to approve: each open Designer/UI slot -> its assigned person, else everyone who was mailed.
  function waitingByApprover() {
    var map = {};
    (wf.requests || []).filter(function (r) { return r.status === 'pending'; }).forEach(function (r) {
      [['designer', r.assignedDesigner, r.designerDecision, r.notifiedDesigners], ['ui', r.assignedUI, r.uiDecision, r.notifiedUI]].forEach(function (slot) {
        if (slot[2]) return; // this slot is already decided
        if (slot[0] === 'ui' && r.designerDecision !== 'approved') return; // the UI review starts after the Designer approved
        var emails = slot[1] ? [slot[1]] : String(slot[3] || '').split(',').filter(Boolean);
        emails.forEach(function (e) {
          var k = e.toLowerCase();
          (map[k] = map[k] || { email: e, types: {}, requests: [] });
          map[k].types[slot[0]] = true;
          map[k].requests.push({ id: r.ROWID, name: r.iconName, slot: slot[0] });
        });
      });
    });
    return map;
  }

  function renderWaiting() {
    var map = waitingByApprover(), me = String(wf.email || '').toLowerCase(), admin = wf.role === 'admin';
    var rows = Object.keys(map).map(function (k) { return map[k]; }).filter(function (a) { return admin || a.email.toLowerCase() === me; });
    $('#wfWaitingTitle').text(admin ? 'Waiting for approval — approver list' : 'Waiting for your approval');
    $('#wfWaitingPanel').toggleClass('hidden', !rows.length);
    if (!rows.length) return;
    rows.sort(function (a, b) { return b.requests.length - a.requests.length; });
    $('#wfWaiting').html('<table class="vf-table"><thead><tr><th>Approver</th><th>Type</th><th>Waiting</th><th>Requests</th></tr></thead><tbody>' + rows.map(function (a) {
      var m = (wf.members || []).filter(function (x) { return String(x.userEmail).toLowerCase() === a.email.toLowerCase(); })[0];
      var name = m ? (m.userName || m.userEmail) : a.email;
      return '<tr><td><div class="vf-person">' + avatarHtml(m && m.userAvatar, name) + '<div><b>' + esc(name) + '</b>' +
        (a.email.toLowerCase() === me ? ' <span class="vf-you">You</span>' : '') + '<div class="vf-msg">' + esc(a.email) + '</div></div></div></td>' +
        '<td>' + Object.keys(a.types).map(function (t) { return '<span class="vf-pill-tag vf-approver-' + t + '">' + AUDIT[t] + '</span>'; }).join(' ') + '</td>' +
        '<td><span class="vf-pill vf-pill-pending">' + a.requests.length + ' waiting</span></td>' +
        '<td>' + a.requests.map(function (q) { return '<button type="button" class="vf-chip" data-vf-open-req="' + esc(q.id) + '">' + esc(q.name) + '</button>'; }).join('') + '</td></tr>';
    }).join('') + '</tbody></table>');
  }
  $(document).on('click', '[data-vf-open-req]', function () { openRequest(String($(this).data('vf-open-req'))); $('html, body, .main').animate({ scrollTop: $('#wfRequestDetail').offset().top - 80 }, 200); });

  // The Requests page is one table per step, so each person sees where every icon is and what is waiting for them.
  var GROUPS = [
    { key: 'visual', title: 'Visual audit', hint: 'Waiting for a Visual audit approver.', test: function (r) { return r.status === 'pending' && r.designerDecision !== 'approved'; } },
    { key: 'ui', title: 'UI audit', hint: 'Visual audit approved — waiting for a UI audit approver.', test: function (r) { return r.status === 'pending' && r.designerDecision === 'approved'; } },
    { key: 'ready', title: 'Ready to push', hint: 'Both audits passed — waiting for an admin to approve and push it.', test: function (r) { return r.status === 'approved'; } },
    { key: 'done', title: 'Pushed', hint: 'On the branch; the npm version appears once it is published.', test: function (r) { return r.status === 'pushed'; } },
    { key: 'rejected', title: 'Rejected', hint: 'Rejected in an audit or declined by an admin.', test: function (r) { return r.status === 'rejected'; } }
  ];
  function targetText(r) { return r.targetSprite === 'svg_cssicons' ? 'cssicon' : 'utilicon'; }
  function whoCell(r) { return esc(r.requestedByName || r.requestedBy); }
  // The action a row offers this person: Review (approver), Push (admin), else what it waits for.
  function decidedBy(decision, by, slot) { return decision ? decisionPill(decision, slot) + (by ? ' <span class="vf-msg">' + esc(by) + '</span>' : '') : '<span class="vf-msg">—</span>'; }

  // Who a pending row waits for: one name, or "N approvers".
  function waitingFor(r) {
    var slot = r.designerDecision === 'approved' ? 'ui' : 'designer';
    var who = slot === 'ui' ? (r.assignedUI || r.notifiedUI) : (r.assignedDesigner || r.notifiedDesigners);
    var n = String(who || '').split(',').filter(Boolean);
    return n.length === 1 ? esc(n[0]) : n.length ? n.length + ' ' + AUDIT[slot] + ' approvers' : '<span class="vf-msg">no ' + AUDIT[slot] + ' approver yet</span>';
  }
  function branchCell(r) { return stageTag(r) + '<div class="vf-sub">' + targetText(r) + '</div>'; }

  // ── request groups: the icons a person requested together are listed, reviewed and resubmitted together ──────
  // wf.groupsById: id → { name, note, stage, requestedBy, requestedByName, at } from GET requests. A request made
  // before groups (no groupId) is shown as its own one-icon block without the group buttons.
  // wf.pick: ids ticked in the Visual audit / UI audit / Rejected tabs (the Ready tab has its own push selection).
  function groupOfReq(r) { return r && r.groupId ? (wf.groupsById || {})[String(r.groupId)] || null : null; }
  function blocksOf(rows) {
    var order = [], byId = {};
    rows.forEach(function (r) {
      var key = r.groupId ? 'g' + r.groupId : 'r' + r.ROWID;
      if (!byId[key]) { byId[key] = { key: key, gid: r.groupId ? String(r.groupId) : '', group: groupOfReq(r), rows: [] }; order.push(byId[key]); }
      byId[key].rows.push(r);
    });
    return order;
  }
  function isMine(r) { return !!wf.email && String(r.requestedBy || '').toLowerCase() === String(wf.email).toLowerCase(); }
  function groupTotal(gid) { return (wf.requests || []).filter(function (r) { return String(r.groupId || '') === String(gid); }).length; }
  function groupDate(g) {
    var d = g && g.at ? new Date(g.at) : null;
    return d && !isNaN(d.getTime()) ? d.toLocaleDateString(undefined, { day: '2-digit', month: 'short' }) + ', ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '';
  }
  // Which group of a tab is open: the one the person opened, else the one holding the open / just moved request,
  // else the first one. wf.groupOpen[tab] is '' when the person closed every group.
  function openGroupKey(tab, blocks) {
    wf.groupOpen = wf.groupOpen || {};
    var has = function (key) { return blocks.some(function (b) { return b.key === key; }); };
    var holding = function (ids) { return blocks.filter(function (b) { return b.rows.some(function (r) { return ids.indexOf(String(r.ROWID)) >= 0; }); })[0]; };
    var moved = wf.flash && holding(wf.flash);
    if (moved) wf.groupOpen[tab] = moved.key; // approved / pushed / resubmitted icons just arrived in this group
    var cur = wf.groupOpen[tab];
    if (cur === '' || (cur && has(cur))) return cur;
    var withOpen = wf.openId ? holding([String(wf.openId)]) : null;
    return (wf.groupOpen[tab] = (withOpen || blocks[0] || { key: '' }).key);
  }
  $(document).on('click', '.vg-head', function (e) {
    if ($(e.target).closest('button, label, input, a').length) return; // a control inside the heading
    wf.groupOpen = wf.groupOpen || {};
    var key = String($(this).closest('.vg-card').data('vf-group'));
    wf.groupOpen[wf.reqTab] = wf.groupOpen[wf.reqTab] === key ? '' : key;
    renderRequestsList();
  });
  $(document).on('keydown', '.vg-head', function (e) { if ((e.key === 'Enter' || e.key === ' ') && e.target === this) { e.preventDefault(); $(this).trigger('click'); } });

  // ── the tabs as cards: one card per group, its icons listed inside with a preview each ──────────────────────
  // A card's bar shows only what can be done right now: with nothing ticked the action for the whole group, with
  // icons ticked the same action for those icons. Everything else is in the "more" menu.
  var ICO = {
    chev: '<svg class="vg-chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true"><polyline points="9 6 15 12 9 18"/></svg>',
    check: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>',
    cross: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
    dots: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>'
  };
  function auditName(tab) { return tab === 'ui' ? 'UI audit' : 'Visual audit'; }
  function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }
  // What the person can do with a row of this tab: review it, withdraw it, resubmit it, push it.
  function rowCan(tab, r) {
    var mine = isMine(r) || wf.role === 'admin';
    return { review: (tab === 'visual' || tab === 'ui') && !!r.canReview, withdraw: (tab === 'visual' || tab === 'ui') && mine && r.status === 'pending',
      resubmit: tab === 'rejected' && mine, push: tab === 'ready' && !!r.canPush };
  }
  function cardPicked(b) { return b.rows.filter(function (r) { return wf.pick && wf.pick[String(r.ROWID)]; }); }
  // The small line under an icon's name: what happened to it so far, per tab.
  function rowNote(tab, r) {
    if (tab === 'ui') return 'Visual audit approved' + (r.designerBy ? ' by ' + esc(r.designerBy) : '');
    if (tab === 'ready') return 'Both audits approved';
    if (tab === 'rejected') {
      return r.designerDecision === 'rejected' ? 'Rejected in the Visual audit' + (r.designerBy ? ' by ' + esc(r.designerBy) : '')
        : r.uiDecision === 'rejected' ? 'Rejected in the UI audit' + (r.uiBy ? ' by ' + esc(r.uiBy) : '') : 'Declined by an admin';
    }
    return '';
  }
  function cardRowHtml(tab, r) {
    var can = rowCan(tab, r), id = esc(r.ROWID), note = rowNote(tab, r);
    var tick = tab === 'ready' ? (can.push ? '<label class="vf-check" title="Select for one push with other icons"><input type="checkbox" data-vf-batch="' + id + '" data-stage="' + stageOf(r) + '" aria-label="Select ' + esc(r.iconName) + '"></label>' : '<span class="vf-check"></span>')
      : (r.groupId && (can.review || can.withdraw || can.resubmit) ? '<label class="vf-check" title="Select this icon"><input type="checkbox" data-vf-pick="' + id + '" data-gid="' + esc(r.groupId) + '" aria-label="Select ' + esc(r.iconName) + '"></label>' : '<span class="vf-check"></span>');
    var quick = can.review
      ? '<button type="button" class="vg-quick vg-quick-yes" data-vf-quick="approve" data-vf-id="' + id + '" title="Approve ' + esc(r.iconName) + ' in the ' + auditName(tab) + '" aria-label="Approve ' + esc(r.iconName) + '">' + ICO.check + '</button>' +
        '<button type="button" class="vg-quick vg-quick-no" data-vf-quick="reject" data-vf-id="' + id + '" title="Reject ' + esc(r.iconName) + ' with a reason" aria-label="Reject ' + esc(r.iconName) + '">' + ICO.cross + '</button>'
      : can.push ? '<button class="btn btn-primary btn-sm" type="button" data-vf-open-push="' + id + '">' + (r.canPush === 'master' ? 'Approve &amp; push' : 'Push') + '</button>' : '';
    return '<div class="vg-row vf-row' + (r.canReview || r.canPush ? ' vf-row-mine' : '') + (String(r.ROWID) === String(wf.openId) ? ' vf-row-open' : '') + '" data-vf-req="' + id + '" title="Show or hide the details of this icon">' +
      tick + '<span class="vg-pv" data-vf-pv="' + id + '"></span>' +
      '<div class="vg-name"><b class="vf-icon-name">' + esc(r.iconName) + '</b>' +
        (Number(r.round) > 0 ? ' <span class="vf-pill-tag" title="Fixed and resubmitted">resubmitted</span>' : '') +
        (note ? '<div class="vf-sub">' + note + '</div>' : '') + '</div>' +
      '<span class="vg-meta">' + stageTag(r) + ' <span class="vf-sub">' + targetText(r) + '</span></span>' +
      '<span class="vg-quicks">' + quick + '</span>' + ICO.chev + '</div>';
  }
  // The bar of an open card. picked: the ticked rows of this card.
  function cardBarHtml(tab, b) {
    var gid = esc(b.gid), picked = cardPicked(b), n = picked.length;
    var can = b.rows.map(function (r) { return rowCan(tab, r); });
    var any = function (k) { return can.some(function (c) { return c[k]; }); };
    var btn = function (act, label, cls, tip) { return '<button type="button" class="btn btn-sm ' + cls + '" data-vf-gact="' + act + '" data-gid="' + gid + '" title="' + esc(tip) + '">' + label + '</button>'; };
    var left = '', right = '', more = [];
    if (tab === 'ready') return ''; // pushing has its own bar at the top of the tab (npm login + Push selected)
    if (!b.gid) return '<div class="vg-bar"><span class="vg-bar-text">Requested before groups. Use the buttons on the icon, or open it for all actions.</span></div>';
    if (n) {
      left = '<b>' + plural(n, 'icon') + ' selected</b>';
      if (any('review')) right += btn('approve-sel', ICO.check + ' Approve', 'vg-btn-yes', 'Approve the ticked icons in the ' + auditName(tab)) + btn('reject-sel', 'Reject…', 'vg-btn-no', 'Reject the ticked icons, with a reason for each');
      if (any('resubmit')) right += btn('resubmit-sel', 'Fix and resubmit', 'btn-primary', 'Send the ticked icons back into the audit with their current Library drawing');
      if (any('withdraw')) { if (any('review')) more.push(['withdraw-sel', 'Withdraw the selected icons']); else right += btn('withdraw-sel', 'Withdraw', 'btn-ghost vf-pill', 'Take the ticked icons back out of the audit'); }
      right += '<button type="button" class="btn btn-sm btn-ghost vf-pill" data-vf-pick-clear="' + gid + '">Clear</button>';
    } else if (tab === 'visual' || tab === 'ui') {
      var mineN = b.rows.filter(function (r) { return r.canReview; }).length;
      // Not yours to review: say who it waits for (and whether their mail went out), as the old Approver column did.
      left = mineN ? plural(mineN, 'icon') + ' waiting for your ' + auditName(tab) : 'Waiting for the ' + auditName(tab) + ': ' + waitingFor(b.rows[0]) + ' ' + mailTag(b.rows[0]);
      if (mineN) right += btn('approve-all', ICO.check + ' Approve all', 'vg-btn-yes', 'Approve every icon of this group that waits for your ' + auditName(tab)) + btn('reject-all', 'Reject…', 'vg-btn-no', 'Reject icons of this group, with a reason for each');
      if (any('withdraw')) { if (mineN) more.push(['withdraw-all', 'Withdraw the group']); else right += btn('withdraw-all', 'Withdraw group', 'btn-ghost vf-pill', 'Take every icon of this group that is still in audit back'); }
      if (wf.role === 'admin') more.push(['remind', 'Remind the approvers']);
    } else if (tab === 'rejected') {
      left = any('resubmit') ? 'Fix the icons in the Library, then send them back into the audit' : 'Rejected';
      if (any('resubmit')) right += btn('resubmit-all', 'Resubmit all', 'btn-primary', 'Send every rejected icon of this group back into the audit');
    }
    if (more.length) {
      right += '<span class="vg-more"><button type="button" class="vg-quick" data-vf-more aria-haspopup="true" aria-expanded="false" title="More actions" aria-label="More actions">' + ICO.dots + '</button>' +
        '<span class="vg-menu hidden" role="menu">' + more.map(function (m) { return '<button type="button" role="menuitem" data-vf-gact="' + m[0] + '" data-gid="' + gid + '">' + esc(m[1]) + '</button>'; }).join('') + '</span></span>';
    }
    return '<div class="vg-bar' + (n ? ' is-picking' : '') + '"><span class="vg-bar-text">' + left + '</span><span class="vg-bar-acts">' + right + '</span></div>';
  }
  function cardHtml(tab, b, open) {
    var g = b.group, first = b.rows[0], n = b.rows.length, total = b.gid ? groupTotal(b.gid) : 1;
    var who = (g && (g.requestedByName || g.requestedBy)) || first.requestedByName || first.requestedBy || '';
    var title = g && g.name ? esc(g.name) : plural(n, 'icon');
    var meta = [g && g.name ? plural(n, 'icon') : '', total > n ? total + ' in the group' : '', esc(who), esc(groupDate(g))].filter(Boolean).join(' · ');
    var forMe = b.rows.filter(function (r) { return r.canReview || r.canPush; }).length;
    var pushable = tab === 'ready' && b.rows.some(function (r) { return r.canPush; });
    return '<div class="vg-card' + (open ? ' is-open' : '') + '" data-vf-group="' + esc(b.key) + '">' +
      '<div class="vg-head" tabindex="0" role="button" aria-expanded="' + !!open + '" title="' + (open ? 'Hide' : 'Show') + ' the icons of this group">' + ICO.chev +
        (pushable ? '<label class="vf-check" title="Select all icons of this group for one push"><input type="checkbox" data-vf-gbatch="' + esc(b.gid) + '" aria-label="Select the group"></label>' : '') +
        '<div class="vg-title"><b>' + title + '</b><span class="vf-msg">' + meta + '</span>' + (g && g.note ? '<div class="vg-note" title="' + esc(g.note) + '">' + esc(g.note) + '</div>' : '') + '</div>' +
        (forMe ? '<span class="vg-chip vg-chip-you">' + forMe + ' waiting for you</span>' : '') +
      '</div>' +
      (open ? '<div class="vg-barwrap">' + cardBarHtml(tab, b) + '</div><div class="vg-rows">' + b.rows.map(function (r) { return cardRowHtml(tab, r); }).join('') + '</div>' : '') +
      '</div>';
  }
  function groupCards(g, rows) {
    var blocks = blocksOf(rows);
    return '<div class="vf-card">' +
      '<div class="vf-card-head"><h4>' + esc(g.title) + '</h4><span class="vf-msg">' + esc(g.hint) + '</span></div>' +
      (g.key === 'ready' && rows.length ? batchBarHtml() : '') +
      (rows.length ? '<div class="vg-list">' + blocks.map(function (b) { return cardHtml(g.key, b, b.key === openGroupKey(g.key, blocks)); }).join('') + '</div>'
        : '<div class="vf-empty">Nothing in ' + esc(g.title) + ' right now.</div>') +
      '</div>';
  }

  // The previews of an open group: its drawings are fetched once (the list does not carry them) and kept.
  function loadPreviews() {
    wf.svgs = wf.svgs || {};
    var paint = function () {
      $('#wfRequestsList [data-vf-pv]').each(function () {
        var svg = wf.svgs[String($(this).data('vf-pv'))];
        if (svg && !$(this).children().length) $(this).html('<img alt="" src="' + dataUri(svg) + '">');
      });
    };
    paint();
    var need = {}, singles = [];
    $('#wfRequestsList .vg-card.is-open .vg-row').each(function () {
      var id = String($(this).data('vf-req'));
      if (wf.svgs[id]) return;
      var r = (wf.requests || []).filter(function (x) { return String(x.ROWID) === id; })[0];
      if (r && r.groupId) need[String(r.groupId)] = true; else singles.push(id);
    });
    wf.svgLoading = wf.svgLoading || {};
    Object.keys(need).forEach(function (gid) {
      if (wf.svgLoading[gid]) return;
      wf.svgLoading[gid] = true;
      api('GET', 'request-groups/' + encodeURIComponent(gid) + '/icons').then(function (res) {
        (res.icons || []).forEach(function (ic) { wf.svgs[String(ic.id)] = ic.svg; });
        paint();
      }).catch(function () { /* no preview: the name is still there */ }).then(function () { delete wf.svgLoading[gid]; });
    });
    singles.forEach(function (id) {
      if (wf.svgLoading['r' + id]) return;
      wf.svgLoading['r' + id] = true;
      api('GET', 'requests/' + encodeURIComponent(id)).then(function (res) { if (res.request && res.request.svg) { wf.svgs[id] = res.request.svg; paint(); } })
        .catch(function () {}).then(function () { delete wf.svgLoading['r' + id]; });
    });
  }

  // After every tick and every redraw: forget ticks that left this tab, sync the boxes, rebuild each open card's bar.
  function updatePicks() {
    wf.pick = wf.pick || {};
    var onPage = {};
    $('#wfRequestsList [data-vf-pick]').each(function () { onPage[String($(this).data('vf-pick'))] = true; });
    Object.keys(wf.pick).forEach(function (id) { if (!onPage[id]) delete wf.pick[id]; });
    $('#wfRequestsList [data-vf-pick]').each(function () { $(this).prop('checked', !!wf.pick[String($(this).data('vf-pick'))]); });
    var tab = wf.reqTab, g = GROUPS.filter(function (x) { return x.key === tab; })[0];
    if (!g || tab === 'done') return;
    var blocks = blocksOf((wf.requests || []).filter(g.test));
    $('#wfRequestsList .vg-card.is-open').each(function () {
      var key = String($(this).data('vf-group')), b = blocks.filter(function (x) { return x.key === key; })[0];
      if (b) $(this).children('.vg-barwrap').html(cardBarHtml(tab, b));
    });
  }
  $(document).on('change', '[data-vf-pick]', function () {
    wf.pick = wf.pick || {};
    var id = String($(this).data('vf-pick'));
    if (this.checked) wf.pick[id] = true; else delete wf.pick[id];
    updatePicks();
  });
  $(document).on('click', '[data-vf-pick-clear]', function (e) {
    e.stopPropagation();
    var gid = String($(this).data('vf-pick-clear'));
    (wf.requests || []).forEach(function (r) { if (String(r.groupId || '') === gid && wf.pick) delete wf.pick[String(r.ROWID)]; });
    updatePicks();
  });
  // "More" menu of a card bar.
  $(document).on('click', '[data-vf-more]', function (e) {
    e.stopPropagation();
    var $m = $(this).siblings('.vg-menu'), open = $m.hasClass('hidden');
    $('.vg-menu').addClass('hidden'); $('[data-vf-more]').attr('aria-expanded', 'false');
    if (open) { $m.removeClass('hidden'); $(this).attr('aria-expanded', 'true'); }
  });
  $(document).on('click', function (e) { if (!$(e.target).closest('.vg-more').length) { $('.vg-menu').addClass('hidden'); $('[data-vf-more]').attr('aria-expanded', 'false'); } });
  // One icon, one click: approve it, or reject it with a reason.
  $(document).on('click', '[data-vf-quick]', function (e) {
    e.stopPropagation();
    var $b = $(this), id = String($b.data('vf-id')), act = String($b.data('vf-quick'));
    var r = (wf.requests || []).filter(function (x) { return String(x.ROWID) === id; })[0];
    if (!r) return;
    if (act === 'reject') { if (r.groupId) openGroupReject(String(r.groupId), [r]); else openReview(id); return; }
    $b.prop('disabled', true);
    if (r.groupId) { sendGroupReview(String(r.groupId), [{ id: id, decision: 'approve', note: '' }], $b); return; }
    api('POST', 'requests/' + encodeURIComponent(id) + '/review', { decision: 'approve', note: '' }).then(function () {
      SF.showToast('Approved ' + r.iconName);
      wf.follow = [id];
      return Promise.all([loadRequests(), loadStatuses()]);
    }).catch(fail).then(function () { $b.prop('disabled', false); });
  });
  // Ready to push: the group's checkbox ticks its icons for "Push selected" (one branch per push, as for single ticks).
  $(document).on('change', '[data-vf-gbatch]', function () {
    wf.batch = wf.batch || {};
    var gid = String($(this).data('vf-gbatch')), on = this.checked, rows = batchable().filter(function (r) { return String(r.groupId || '') === gid; });
    var picked = batchRows(), stage = picked.length ? stageOf(picked[0]) : (rows[0] ? stageOf(rows[0]) : '');
    rows.forEach(function (r) { if (on && stageOf(r) === stage) wf.batch[String(r.ROWID)] = true; else if (!on) delete wf.batch[String(r.ROWID)]; });
    updateBatchBar();
  });

  // The rows a group button acts on: the ticked ones ("…-sel") or every row of the group in this tab that qualifies.
  function groupTargets(gid, all, test) {
    var tab = wf.reqTab, g = GROUPS.filter(function (x) { return x.key === tab; })[0];
    return (wf.requests || []).filter(function (r) {
      return String(r.groupId || '') === String(gid) && g && g.test(r) && test(r) && (all || (wf.pick && wf.pick[String(r.ROWID)]));
    });
  }
  function groupTitle(gid, n) { var g = (wf.groupsById || {})[String(gid)]; return g && g.name ? '"' + g.name + '"' : 'this group of ' + n + ' icon' + (n === 1 ? '' : 's'); }
  function refusedText(list) { return list && list.length ? ' · not done: ' + list.slice(0, 3).map(function (x) { return x.name + ' (' + x.message + ')'; }).join('; ') + (list.length > 3 ? ' …' : '') : ''; }
  function sendGroupReview(gid, decisions, $btn) {
    $btn.prop('disabled', true);
    return api('POST', 'request-groups/' + encodeURIComponent(gid) + '/review', { decisions: decisions }).then(function (res) {
      var done = res.done || [], ok = done.filter(function (d) { return d.value === 'approved'; }), no = done.filter(function (d) { return d.value === 'rejected'; });
      SF.showToast((ok.length ? ok.length + ' approved' : '') + (ok.length && no.length ? ', ' : '') + (no.length ? no.length + ' rejected' : '') + (!done.length ? 'Nothing was changed' : '') +
        refusedText(res.refused) + (done.length ? '. One message was sent for the group.' : ''));
      wf.pick = {};
      if (ok.length) wf.follow = ok.map(function (d) { return d.id; }); // the approved icons moved on: show them in their next tab
      return Promise.all([loadRequests(), loadStatuses()]);
    }).catch(fail).then(function () { $btn.prop('disabled', false); });
  }

  // Reject several icons: a reason per icon (one field fills them all).
  function ensureGroupRejectModal() {
    if ($('#wfGrpReject').length) return;
    $('body').append('<div class="vf-modal-overlay hidden" id="wfGrpReject"><div class="vf-modal vf-modal-wide" role="dialog" aria-label="Reject icons">' +
      '<div class="vf-modal-head"><h3 id="wfGrpRejectTitle">Reject icons</h3><button type="button" class="vf-modal-x" id="wfGrpRejectClose" aria-label="Close">×</button></div>' +
      '<div class="vf-modal-label">Say what has to change. The requester gets one message with every reason and can fix and resubmit the icons into the same group.</div>' +
      '<div class="vf-grp-same"><input id="wfGrpSame" class="vf-input" type="text" maxlength="500" placeholder="Same reason for all icons (optional)">' +
        '<button type="button" class="btn btn-ghost btn-sm vf-pill" id="wfGrpSameBtn">Use for all</button></div>' +
      '<div class="vf-grp-list" id="wfGrpRejectList"></div>' +
      '<div class="vf-modal-error hidden" id="wfGrpRejectError"></div>' +
      '<div class="vf-modal-foot"><button class="btn btn-primary btn-sm vf-pill vf-btn-reject" id="wfGrpRejectSubmit" type="button">Reject</button>' +
        '<button class="btn btn-ghost btn-sm vf-pill" id="wfGrpRejectCancel" type="button">Cancel</button></div></div></div>');
  }
  function openGroupReject(gid, rows) {
    ensureGroupRejectModal();
    wf.grpReject = { gid: gid, ids: rows.map(function (r) { return String(r.ROWID); }) };
    $('#wfGrpRejectTitle').text('Reject ' + rows.length + ' icon' + (rows.length === 1 ? '' : 's') + ' of ' + groupTitle(gid, groupTotal(gid)));
    $('#wfGrpSame').val(''); $('#wfGrpRejectError').addClass('hidden');
    $('#wfGrpRejectList').html(rows.map(function (r) {
      return '<label class="vf-grp-item"><span class="vf-icon-name">' + esc(r.iconName) + '</span>' +
        '<input class="vf-input" type="text" maxlength="500" data-vf-reason="' + esc(r.ROWID) + '" placeholder="Reason for ' + esc(r.iconName) + '"></label>';
    }).join(''));
    $('#wfGrpRejectSubmit').prop('disabled', false).text('Reject ' + rows.length + ' icon' + (rows.length === 1 ? '' : 's'));
    $('#wfGrpReject').removeClass('hidden');
    setTimeout(function () { $('#wfGrpSame').trigger('focus'); }, 30);
  }
  $(document).on('click', '#wfGrpRejectClose, #wfGrpRejectCancel', function () { $('#wfGrpReject').addClass('hidden'); });
  $(document).on('click', '#wfGrpSameBtn', function () {
    var v = $('#wfGrpSame').val().trim();
    if (v) $('#wfGrpRejectList [data-vf-reason]').each(function () { if (!$(this).val().trim()) $(this).val(v); });
  });
  $(document).on('click', '#wfGrpRejectSubmit', function () {
    var st = wf.grpReject; if (!st) return;
    var same = $('#wfGrpSame').val().trim(), missing = 0;
    var decisions = st.ids.map(function (id) {
      var note = ($('#wfGrpRejectList [data-vf-reason="' + id + '"]').val() || '').trim() || same;
      if (!note) missing++;
      return { id: id, decision: 'reject', note: note };
    });
    if (missing) { $('#wfGrpRejectError').text(missing + ' icon' + (missing === 1 ? ' has' : 's have') + ' no reason yet. Type one for each, or use the field at the top for all.').removeClass('hidden'); return; }
    var $b = $(this);
    sendGroupReview(st.gid, decisions, $b).then(function () { $('#wfGrpReject').addClass('hidden'); });
  });

  $(document).on('click', '[data-vf-gact]', function (e) {
    e.stopPropagation();
    var $btn = $(this), act = String($btn.data('vf-gact')), gid = String($btn.data('gid')), all = /-all$/.test(act), kind = act.replace(/-(sel|all)$/, '');
    var tab = wf.reqTab, audit = tab === 'ui' ? 'UI audit' : 'Visual audit', rows, name;
    if (kind === 'approve' || kind === 'reject') {
      rows = groupTargets(gid, all, function (r) { return !!r.canReview; });
      if (!rows.length) { SF.showToast(all ? 'No icon of this group is waiting for your ' + audit : 'Tick the icons that wait for your ' + audit + ' first'); return; }
      name = groupTitle(gid, groupTotal(gid));
      if (kind === 'reject') { openGroupReject(gid, rows); return; }
      if (!window.confirm('Approve ' + rows.length + ' icon' + (rows.length === 1 ? '' : 's') + ' of ' + name + ' in the ' + audit + '?\n\n' + rows.map(function (r) { return r.iconName; }).join(', '))) return;
      sendGroupReview(gid, rows.map(function (r) { return { id: r.ROWID, decision: 'approve', note: '' }; }), $btn);
    } else if (kind === 'withdraw') {
      rows = groupTargets(gid, all, function (r) { return r.status === 'pending' && (isMine(r) || wf.role === 'admin'); });
      if (!rows.length) { SF.showToast(all ? 'No icon of this group can be withdrawn' : 'Tick the icons to withdraw first'); return; }
      if (!window.confirm('Withdraw ' + rows.length + ' icon' + (rows.length === 1 ? '' : 's') + ' of ' + groupTitle(gid, groupTotal(gid)) + ' from the audit? Their requests are removed.\n\n' + rows.map(function (r) { return r.iconName; }).join(', '))) return;
      $btn.prop('disabled', true);
      api('POST', 'request-groups/' + encodeURIComponent(gid) + '/withdraw', { ids: rows.map(function (r) { return r.ROWID; }) }).then(function (res) {
        SF.showToast((res.done || []).length + ' icon' + ((res.done || []).length === 1 ? '' : 's') + ' withdrawn' + refusedText(res.refused));
        wf.pick = {};
        if (wf.openId && (res.done || []).some(function (d) { return String(d.id) === String(wf.openId); })) closeRequest();
        return Promise.all([loadRequests(), loadStatuses()]);
      }).catch(fail).then(function () { $btn.prop('disabled', false); });
    } else if (kind === 'remind') {
      $btn.prop('disabled', true);
      api('POST', 'request-groups/' + encodeURIComponent(gid) + '/remind').then(function (res) {
        SF.showToast(res.failed ? 'Reminder: ' + res.sent + ' sent, ' + res.failed + ' failed' + (res.error ? ' — ' + res.error : '')
          : res.sent ? 'Reminder sent to ' + res.sent + ' approver' + (res.sent === 1 ? '' : 's') + ' (' + res.waiting + ' icon' + (res.waiting === 1 ? '' : 's') + ' waiting)' : 'Nobody to remind yet');
      }).catch(fail).then(function () { $btn.prop('disabled', false); });
    } else if (kind === 'resubmit') {
      rows = groupTargets(gid, all, function (r) { return r.status === 'rejected' && (isMine(r) || wf.role === 'admin'); });
      if (!rows.length) { SF.showToast(all ? 'No rejected icon in this group' : 'Tick the rejected icons you fixed first'); return; }
      $btn.prop('disabled', true);
      // The fixed drawing is the icon's current one in the Library.
      var libReady = (SF.repoLib && SF.repoLib.icons && SF.repoLib.icons.length) || typeof SF.loadRepoLibraryIcons !== 'function' ? Promise.resolve() : Promise.resolve(SF.loadRepoLibraryIcons());
      libReady.then(loadRepoIds).then(function () {
        var lib = (SF.repoLib && SF.repoLib.icons) || [], icons = [], gone = [];
        rows.forEach(function (r) {
          var ic = lib.filter(function (i) { return i.symbolId === r.symbolId && i.sprite === r.sprite; })[0];
          if (ic && ic.svgContent) icons.push({ id: r.ROWID, svg: ic.svgContent, drawing: uiFingerprint(ic) }); else gone.push(r.iconName);
        });
        if (!icons.length) throw new Error('These icons are not in the Library any more: ' + gone.join(', ') + '. Upload them again and request them as new icons.');
        var note = window.prompt('What did you fix? The approvers see this note. (optional)', '');
        if (note === null) return null; // cancelled
        return api('POST', 'request-groups/' + encodeURIComponent(gid) + '/resubmit', { icons: icons, note: note }).then(function (res) {
          alertUnsafe(res.refused);
          SF.showToast((res.done || []).length + ' icon' + ((res.done || []).length === 1 ? '' : 's') + ' resubmitted to the Visual audit' + refusedText(res.refused) +
            (gone.length ? ' · not in the Library any more: ' + gone.join(', ') : ''));
          wf.pick = {};
          if ((res.done || []).length) wf.follow = res.done.map(function (d) { return d.id; });
          return Promise.all([loadRequests(), loadStatuses()]);
        });
      }).catch(fail).then(function () { $btn.prop('disabled', false); });
    }
  });

  // ── Pushed list: order + filters (kept while the page is open) ──────────────────────────────────────────────
  var DONE_DEFAULT = { sort: 'new', branch: '', rel: '', version: '', by: '', q: '' };
  function doneFilter() { return (wf.doneFilter = wf.doneFilter || $.extend({}, DONE_DEFAULT)); }
  function doneFiltered() { var f = doneFilter(); return !!(f.branch || f.rel || f.version || f.by || f.q); }
  function pushedTime(r) { var t = new Date(r.pushedAt || r.CREATEDTIME || 0).getTime(); return isNaN(t) ? 0 : t; }
  // 0.0.6-mock-10 is newer than 0.0.6-mock-9: compare the numbers, not the text.
  function cmpVersion(a, b) {
    var x = String(a || '').split(/[.\-+]/), y = String(b || '').split(/[.\-+]/);
    for (var i = 0; i < Math.max(x.length, y.length); i++) {
      var p = x[i] === undefined ? '' : x[i], q = y[i] === undefined ? '' : y[i], n = /^\d+$/.test(p) && /^\d+$/.test(q);
      if (p === q) continue;
      return n ? Number(p) - Number(q) : (p < q ? -1 : 1);
    }
    return 0;
  }
  function relOf(r) { return r.releaseStatus === 'published' ? 'published' : r.releaseStatus === 'failed' ? 'failed' : 'none'; }
  function doneView(rows) {
    var f = doneFilter(), q = f.q.trim().toLowerCase();
    var out = rows.filter(function (r) {
      if (f.branch && stageOf(r) !== f.branch) return false;
      if (f.rel && relOf(r) !== f.rel) return false;
      if (f.version && String(r.releaseVersion || '') !== f.version) return false;
      if (f.by && String(r.pushedBy || '') !== f.by) return false;
      if (q && [r.iconName, r.symbolId, r.releaseVersion, r.requestedByName, r.requestedBy, r.pushedBy].join(' ').toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
    out.sort(function (a, b) {
      if (f.sort === 'old') return pushedTime(a) - pushedTime(b);
      if (f.sort === 'name') return String(a.iconName || '').localeCompare(String(b.iconName || ''));
      if (f.sort === 'version') return cmpVersion(b.releaseVersion, a.releaseVersion) || pushedTime(b) - pushedTime(a); // unpublished last
      return pushedTime(b) - pushedTime(a);
    });
    return out;
  }
  function pushedWhen(r) {
    var t = pushedTime(r);
    if (!t) return '<span class="vf-msg">—</span>';
    var d = new Date(t);
    return '<span title="' + esc(d.toLocaleString()) + '">' + esc(d.toLocaleDateString(undefined, { day: '2-digit', month: 'short' })) +
      '<div class="vf-sub">' + esc(d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })) + '</div></span>';
  }
  function doneBarHtml(all, shown) {
    var f = doneFilter();
    var uniq = function (list) { return list.filter(function (x, i) { return x && list.indexOf(x) === i; }); };
    var versions = uniq(all.map(function (r) { return String(r.releaseVersion || ''); })).sort(function (a, b) { return cmpVersion(b, a); });
    var pushers = uniq(all.map(function (r) { return String(r.pushedBy || ''); })).sort();
    var sel = function (key, label, opts) {
      return '<select class="vf-filter" data-vf-done="' + key + '" aria-label="' + esc(label) + '">' + opts.map(function (o) {
        return '<option value="' + esc(o[0]) + '"' + (f[key] === o[0] ? ' selected' : '') + '>' + esc(o[1]) + '</option>';
      }).join('') + '</select>';
    };
    return '<div class="vf-filterbar" id="wfDoneBar">' +
      sel('sort', 'Order', [['new', 'Latest first'], ['old', 'Oldest first'], ['version', 'Version, newest first'], ['name', 'Icon name A–Z']]) +
      sel('branch', 'Branch', [['', 'All branches'], ['mock', 'Mock branch'], ['master', 'Master branch']]) +
      sel('rel', 'npm state', [['', 'Any npm state'], ['published', 'Published'], ['none', 'Not published yet'], ['failed', 'Publish failed']]) +
      sel('version', 'Version', [['', 'All versions']].concat(versions.map(function (v) { return [v, 'v' + v]; }))) +
      sel('by', 'Pushed by', [['', 'Pushed by anyone']].concat(pushers.map(function (p) { return [p, p]; }))) +
      '<input class="vf-filter vf-filter-search" type="search" data-vf-done="q" value="' + esc(f.q) + '" placeholder="Search icon, version, user…" aria-label="Search pushed icons">' +
      '<span class="vf-msg">' + shown + (shown !== all.length ? ' of ' + all.length : '') + ' icon' + (all.length === 1 ? '' : 's') + '</span>' +
      (doneFiltered() ? '<button class="btn btn-ghost btn-sm vf-pill" id="wfDoneClear" type="button">Clear filters</button>' : '') +
      '</div>';
  }
  $(document).on('change', 'select[data-vf-done]', function () { doneFilter()[$(this).data('vf-done')] = $(this).val() || ''; renderRequestsList(); });
  $(document).on('input', 'input[data-vf-done]', function () {
    doneFilter().q = $(this).val() || '';
    renderRequestsList();
    var el = $('#wfDoneBar input[data-vf-done]')[0]; // the list was redrawn: keep typing in the search box
    if (el) { el.focus(); try { el.setSelectionRange(el.value.length, el.value.length); } catch (_) { /* search inputs in some browsers */ } }
  });
  $(document).on('click', '#wfDoneClear', function () { var s = doneFilter().sort; wf.doneFilter = $.extend({}, DONE_DEFAULT, { sort: s }); renderRequestsList(); });

  function groupTable(g, rows) {
    if (g.key !== 'done') return groupCards(g, rows);
    // Pushed: one flat list, sorted and filtered across groups.
    var all = rows;
    rows = doneView(all);
    var cols = [['Icon', iconOnly], ['Branch', branchCell], ['Requested by', whoCell], ['Pushed by', function (r) { return esc(r.pushedBy || '—'); }], ['Pushed', pushedWhen], ['Version', statusPill]];
    return '<div class="vf-card">' +
      '<div class="vf-card-head"><h4>' + esc(g.title) + '</h4><span class="vf-msg">' + esc(g.hint) + '</span></div>' +
      (all.length ? doneBarHtml(all, rows.length) : '') +
      (rows.length
        ? '<table class="vf-table vf-table-simple"><thead><tr>' + cols.map(function (c) { return '<th>' + c[0] + '</th>'; }).join('') + '</tr></thead><tbody>' +
          rows.map(function (r) {
            return '<tr class="vf-row' + (String(r.ROWID) === String(wf.openId) ? ' vf-row-open' : '') + '" data-vf-req="' + esc(r.ROWID) + '" title="Show or hide the details of this request">' +
              cols.map(function (c) { return '<td>' + c[1](r) + '</td>'; }).join('') + '</tr>';
          }).join('') + '</tbody></table>'
        : '<div class="vf-empty">' + (all.length ? 'No pushed icon matches these filters.' : 'Nothing in ' + esc(g.title) + ' right now.') + '</div>') +
      '</div>';
  }
  function iconOnly(r) {
    var g = wf.reqTab === 'done' ? groupOfReq(r) : null; // the flat Pushed list says which group an icon came from
    return '<b class="vf-icon-name">' + esc(r.iconName) + '</b>' + (g && g.name ? '<div class="vf-sub" title="Requested in this group">' + esc(g.name) + '</div>' : '') +
      (Number(r.round) > 0 ? ' <span class="vf-pill-tag" title="Fixed and resubmitted ' + Number(r.round) + ' time' + (Number(r.round) === 1 ? '' : 's') + '">resubmitted</span>' : '');
  }

  function renderRequestsList() {
    detailHome(); // the list below is redrawn: keep the detail element
    if (!wf.requests.length) { $('#wfRequestsList').html('<div class="vf-card"><div class="vf-empty">No requests yet. Request an icon from the Library or the Request Icon page.</div></div>'); return; }
    var groups = GROUPS.map(function (g) {
      var rows = wf.requests.filter(g.test);
      return { g: g, rows: rows, mine: rows.filter(function (r) { return r.canReview || r.canPush; }).length };
    });
    // First visit: the tab with work for this person, else the first open step that has requests.
    if (!wf.reqTab || !groups.some(function (x) { return x.g.key === wf.reqTab; })) {
      var pick = groups.filter(function (x) { return x.mine; })[0] || groups.filter(function (x) { return x.rows.length && x.g.key !== 'done' && x.g.key !== 'rejected'; })[0] || groups.filter(function (x) { return x.rows.length; })[0];
      wf.reqTab = (pick || groups[0]).g.key;
    }
    var cur = groups.filter(function (x) { return x.g.key === wf.reqTab; })[0];
    $('#wfRequestsList').html(
      '<div class="vf-tabs" role="tablist" aria-label="Request steps">' + groups.map(function (x) {
        var on = x.g.key === wf.reqTab;
        return '<button type="button" role="tab" class="vf-tab' + (on ? ' is-active' : '') + '" aria-selected="' + on + '" data-vf-tab="' + x.g.key + '">' +
          esc(x.g.title) + ' <span class="vf-tab-count">' + x.rows.length + '</span>' + (x.mine ? '<span class="vf-tab-dot" title="' + x.mine + ' waiting for you"></span>' : '') + '</button>';
      }).join('') + '</div>' +
      groupTable(cur.g, cur.rows));
    placeDetail();
    if ($('#wfBatchBar').length) { updateBatchBar(); checkNpmLogin(); } // the bar's Push button needs the npm login state
    updatePicks();
    loadPreviews();
    if (wf.flash) { // the request(s) that just moved here
      var flash = wf.flash; wf.flash = null;
      var $hit = $('#wfRequestsList .vf-row').filter(function () { return flash.indexOf(String($(this).data('vf-req'))) >= 0; }).addClass('vf-row-flash');
      if ($hit.length) { try { $hit[0].scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_) { /* old browser */ } }
      setTimeout(function () { $hit.removeClass('vf-row-flash'); }, 2600);
    }
  }
  $(document).on('click', '[data-vf-tab]', function () { wf.reqTab = $(this).data('vf-tab'); renderRequestsList(); });

  // Row buttons: Review opens the approve / reject dialog; Push opens the request with its push buttons.
  $(document).on('click', '[data-vf-review-open]', function (e) { e.stopPropagation(); openReview(String($(this).data('vf-review-open'))); });
  $(document).on('click', '[data-vf-open-push]', function (e) {
    e.stopPropagation();
    openRequest(String($(this).data('vf-open-push')));
    setTimeout(function () { var d = $('#wfRequestDetail')[0]; if (d) d.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 300);
  });

  // ── Review dialog: icon, request, earlier decisions, a note, Approve / Reject ──
  function ensureReviewModal() {
    if ($('#wfReviewModal').length) return;
    $('body').append(
      '<div class="vf-rvm-overlay hidden" id="wfReviewModal" role="dialog" aria-modal="true" aria-labelledby="wfRvTitle">' +
        '<div class="vf-rvm">' +
          '<div class="vf-rvm-head"><b id="wfRvTitle">Review</b><button class="lpp-close" type="button" id="wfRvClose" aria-label="Close">' +
            '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button></div>' +
          '<div class="vf-rvm-body" id="wfRvBody"></div>' +
          '<label class="vf-rvm-label" for="wfRvNote">Note <span class="vf-msg" id="wfRvNoteHint">optional for Approve, required for Reject</span></label>' +
          '<textarea id="wfRvNote" rows="3" maxlength="500" placeholder="What did you check? Why reject?"></textarea>' +
          '<div class="vf-rvm-error hidden" id="wfRvError"></div>' +
          '<div class="vf-rvm-actions">' +
            '<button class="btn btn-ghost btn-sm" type="button" id="wfRvCancel">Cancel</button>' +
            '<button class="btn btn-ghost btn-sm vf-btn-reject" type="button" data-vf-rv="reject">Reject</button>' +
            '<button class="btn btn-primary btn-sm vf-btn-approve" type="button" data-vf-rv="approve">Approve</button>' +
          '</div>' +
        '</div>' +
      '</div>');
  }
  function closeReview() { $('#wfReviewModal').addClass('hidden'); wf.review = null; }
  function openReview(id) {
    ensureReviewModal();
    api('GET', 'requests/' + encodeURIComponent(id)).then(function (res) {
      var r = res.request, slot = res.canReview;
      if (!slot) { SF.showToast('This request is not waiting for your review any more'); return loadRequests(); }
      wf.review = { id: r.ROWID, slot: slot, name: r.iconName };
      var noteOf = function (action) { var ev = (res.events || []).filter(function (e) { return e.action === action; }).pop(); return ev && ev.note ? ev.note : ''; };
      var visualNote = noteOf('designer_approved');
      $('#wfRvTitle').text(AUDIT[slot] + ' · ' + r.iconName);
      $('#wfRvBody').html(
        '<div class="vf-rv-icon"><img src="' + dataUri(r.svg) + '" alt=""></div>' +
        '<div class="vf-rv-info">' +
          '<div><b>' + esc(r.iconName) + '</b> ' + stageTag(r) + '</div>' +
          '<div class="vf-msg">to ' + esc(branchName(stageOf(r))) + ' · ' + esc(TARGETS[r.targetSprite] || r.targetSprite) + '</div>' +
          '<div class="vf-msg">requested by ' + esc(r.requestedByName || r.requestedBy) + '</div>' +
          (r.note ? '<div class="vf-rv-quote"><span class="vf-msg">Requester\'s note</span>' + esc(r.note) + '</div>' : '') +
          (slot === 'ui' ? '<div class="vf-rv-quote">' + decisionPill('approved', 'designer') + ' <span class="vf-msg">by ' + esc(r.designerBy || '—') + '</span>' + (visualNote ? '<br>' + esc(visualNote) : '') + '</div>' : '') +
          '<div class="vf-rv-checks vf-msg">' + (slot === 'designer' ? 'Visual audit: shape, grid, stroke, alignment and style match the icon set.'
            : 'UI audit: size, usage in the product UI and the icon name.') + '</div>' +
        '</div>');
      $('#wfRvNote').val(''); $('#wfRvError').addClass('hidden');
      $('#wfReviewModal').removeClass('hidden');
      $('#wfRvNote').trigger('focus');
    }).catch(fail);
  }
  $(document).on('click', '#wfRvClose, #wfRvCancel', closeReview);
  $(document).on('click', '#wfReviewModal', function (e) { if (e.target === this) closeReview(); });
  $(document).on('keydown', function (e) { if (e.key === 'Escape' && $('#wfReviewModal:not(.hidden)').length) closeReview(); });
  $(document).on('click', '[data-vf-rv]', function () {
    var rv = wf.review, decision = $(this).data('vf-rv'), note = $('#wfRvNote').val().trim();
    if (!rv) return;
    if (decision === 'reject' && !note) { $('#wfRvError').removeClass('hidden').text('Add a note so the requester knows what to change.'); $('#wfRvNote').trigger('focus'); return; }
    var $b = $('#wfReviewModal [data-vf-rv]').prop('disabled', true);
    api('POST', 'requests/' + encodeURIComponent(rv.id) + '/review', { decision: decision, note: note }).then(function (res) {
      closeReview();
      var u = res.uiMail;
      SF.showToast((decision === 'reject' ? 'Rejected ' : 'Approved ') + rv.name + (u ? (u.failed ? ' — UI audit approvers: ' + u.failed + ' mail(s) failed' + (u.error ? ': ' + u.error : '')
        : u.local ? ' — UI audit approvers listed (mail NOT delivered: no Catalyst credentials)'
        : u.sent ? ' — mailed ' + u.sent + ' UI audit approver' + (u.sent === 1 ? '' : 's') + ' for the next audit'
        : ' — no UI audit approvers yet to mail') : ''));
      if (String(wf.openId) === String(rv.id)) wf.openId = rv.id;
      if (decision !== 'reject') wf.follow = [rv.id]; // approved: go to the tab of its next step
      return Promise.all([loadRequests(), loadStatuses()]);
    }).catch(function (e) { $('#wfRvError').removeClass('hidden').text(e.message); }).then(function () { $b.prop('disabled', false); });
  });

  // A row opens its request under itself; the open row closes it again.
  $(document).on('click', '.vf-row', function () {
    var id = String($(this).data('vf-req'));
    if (String(wf.openId) === id && $(this).next('.vf-detail-row').length) closeRequest(); else openRequest(id);
  });

  function stepsHtml(r) {
    var rej = function (d) { return d === 'rejected'; };
    // Rejected by an admin (not in an audit): the stage the request was waiting in shows as rejected.
    var master = stageOf(r) === 'master', byAdmin = r.status === 'rejected' && !rej(r.designerDecision) && !rej(r.uiDecision);
    var visualOk = r.designerDecision === 'approved', uiOk = r.uiDecision === 'approved', declined = byAdmin && visualOk && uiOk;
    var steps = [
      { label: master ? 'Mock verified · master requested' : 'Unverified · requested', cls: 'done' },
      { label: 'Visual audit', cls: visualOk ? 'done' : rej(r.designerDecision) || byAdmin ? 'rejected' : 'current' },
      { label: 'UI audit', cls: uiOk ? 'done' : rej(r.uiDecision) || (byAdmin && visualOk) ? 'rejected' : (visualOk && !byAdmin ? 'current' : '') }
    ];
    if (master) steps.push({ label: 'Admin approval', cls: r.status === 'pushed' ? 'done' : declined ? 'rejected' : (r.status === 'approved' ? 'current' : '') });
    steps.push({ label: master ? 'Pushed to master' : 'Pushed to mock', cls: r.status === 'pushed' ? 'done' : !master && declined ? 'rejected' : (!master && r.status === 'approved' ? 'current' : '') });
    var rel = releaseState(r);
    if (rel || r.status !== 'pushed') {
      steps.push({ label: rel === 'published' ? 'Published v' + r.releaseVersion : rel === 'failed' ? 'npm publish failed' : 'Published to npm',
        cls: rel === 'published' ? 'done' : rel === 'failed' ? 'rejected' : rel === 'pending' || rel === 'requested' ? 'current' : '' });
    }
    return '<div class="vf-steps">' + steps.map(function (s) { return '<div class="vf-step ' + s.cls + '">' + s.label + '</div>'; }).join('') + '</div>';
  }

  function openRequest(id) {
    if (String(wf.openId) !== String(id)) $('#wfRequestDetail').html('<div class="vf-detail"><span class="vf-msg">Loading…</span></div>');
    wf.openId = id;
    placeDetail();
    api('GET', 'requests/' + encodeURIComponent(id)).then(function (res) {
      var r = res.request;
      var actions = '';
      if (wf.role === 'admin' && r.status === 'pending') {
        actions += '<span class="vf-msg">The Visual audit approvers got a mail and a Cliq bot message; the UI audit approvers get theirs after the visual audit is approved. Optionally assign one person instead:</span>' +
          '<select id="wfAssignDesigner"><option value="">Any Visual audit approver</option></select>' +
          '<select id="wfAssignUI"><option value="">Any UI audit approver</option></select>' +
          '<button class="btn btn-primary btn-sm" id="wfAssignBtn" type="button">Assign</button>';
      }
      if (res.canReview) { // this person is in the approver pool for a slot that is still open
        actions += '<button class="btn btn-primary btn-sm" data-vf-review-open="' + esc(r.ROWID) + '" type="button">Review · ' + esc(AUDIT[res.canReview]) + '</button>';
      }
      if (wf.role === 'admin' && r.status === 'pending') {
        actions += '<button class="btn btn-ghost btn-sm vf-pill" id="wfResendBtn" type="button" title="Send the mail and the Cliq bot message to the approvers of every open review again">Resend mail + Cliq</button>';
      }
      if (wf.role === 'admin' && (r.status === 'pending' || r.status === 'approved')) { // any stage that is still open
        actions += '<button class="btn btn-ghost btn-sm vf-pill" id="wfAdminRejectBtn" type="button" style="color:var(--danger);margin-left:auto" title="Reject this request now, whatever stage it is in. A reason is required and is sent to the requester.">Reject request</button>';
      }
      if (canDelete(r)) {
        actions += '<button class="btn btn-ghost btn-sm vf-pill" data-vf-req-del="' + esc(r.ROWID) + '" type="button" style="color:var(--danger)' + (wf.role === 'admin' && (r.status === 'pending' || r.status === 'approved') ? '' : ';margin-left:auto') + '">Delete request</button>';
      }
      var target = esc(TARGETS[r.targetSprite] || r.targetSprite);
      // The push also publishes to npm from this admin's machine, so Push stays disabled until this machine is logged in to npm.
      var npmGate = '<button class="btn btn-ghost btn-sm vf-pill wf-npm-login-btn" id="wfNpmLoginBtn" type="button" title="Log in to the npm registry on this machine. The push publishes the new package version under this npm user.">npm login</button>' +
        '<span class="vf-msg wf-npm-state" id="wfNpmState">Checking the npm login of this machine…</span>';
      var pushOff = ' disabled title="Log in to npm first"', needNpm = !!res.canPush;
      if (res.canPush === 'mock') {
        actions += '<button class="btn btn-primary btn-sm" id="wfPushBtn" type="button"' + pushOff + '>Push to mock · ' + target + '</button>' + npmGate;
      } else if (res.canPush === 'master') {
        actions += '<input id="wfReviewNote" type="text" placeholder="Note (optional)">' +
          '<button class="btn btn-primary btn-sm" id="wfPushBtn" type="button"' + pushOff + '>Approve &amp; push to master · ' + target + '</button>' + npmGate +
          '<button class="btn btn-ghost btn-sm" id="wfDeclineBtn" type="button" style="color:var(--danger)">Decline</button>';
      } else if (r.status === 'approved') {
        actions += '<span class="vf-msg">Both audits passed — waiting for push approval. An admin will push it to the ' + (stageOf(r) === 'master' ? 'master' : 'mock') + ' branch.</span>';
      }
      // npm release of a pushed request: the result, and for an admin the way to ask for the publish again.
      var rel = releaseState(r), askedAgo = r.republishAt ? Date.now() - new Date(r.republishAt).getTime() : Infinity;
      if (r.status === 'pushed' && rel !== 'published' && (rel || wf.role === 'admin')) {
        actions += '<span class="vf-msg">' + (rel === 'failed' ? '<b style="color:var(--danger)">npm publish failed</b>' + (r.releaseError ? ': ' + esc(r.releaseError) : '') +
            '<br>The icon is on the branch; the package version is pushed only after a successful publish.'
          : rel === 'requested' ? 'Re-publish requested' + (r.republishBy ? ' by ' + esc(r.republishBy) : '') + ', but no result came back. Log in to npm and press Re-publish.'
          : rel === 'pending' ? 'Not published to npm yet (pushed without an npm login, for example from Cliq). Log in to npm and press Re-publish.'
          : 'No npm publish result was recorded for this request.') + '</span>';
        if (wf.role === 'admin' && r.pushCommitSha) { // published from this admin's machine, under the admin's own npm login
          actions += '<button class="btn btn-primary btn-sm" id="wfRepublishBtn" type="button" disabled title="Log in to npm first">Re-publish to npm</button>' + npmGate;
          needNpm = true;
        }
      }
      clearTimeout(wf.relTimer);
      if (rel === 'requested' || rel === 'pending') { // the result arrives from the publisher: look again shortly
        wf.relTimer = setTimeout(function () {
          if (String(wf.openId) !== String(id) || !$('#wfRequestsPage:not(.hidden)').length) return;
          loadRequests().catch(function () {});
        }, 20000);
      }
      $('#wfRequestDetail').html('<div class="vf-detail">' +
        '<div class="vf-detail-head"><img src="' + dataUri(r.svg) + '" alt=""><div><b>' + esc(r.iconName) + '</b> ' + stageTag(r) + ' ' + statusPill(r) +
          '<div class="vf-msg">' + 'to: ' + esc(branchName(stageOf(r))) + ' · ' + esc(TARGETS[r.targetSprite] || r.targetSprite) +
          ' · by ' + esc(r.requestedBy) + (r.note ? '<br>' + esc(r.note) : '') + '</div></div></div>' +
        stepsHtml(r) +
        (actions ? '<div class="vf-actions" data-vf-id="' + esc(r.ROWID) + '">' + actions + '</div>' : '') +
        '<ul class="vf-timeline">' + (res.events || []).map(function (ev) {
          return '<li><b>' + esc(actionLabel(ev.action)) + '</b> — ' + esc(ev.actor) + (ev.note ? ': ' + esc(ev.note) : '') + '</li>';
        }).join('') + '</ul></div>');
      wf.open = r;
      if (wf.role === 'admin' && r.status === 'pending') fillAssignDropdowns(r);
      if (needNpm) checkNpmLogin();
    }).catch(fail);
  }

  // ── npm login on this machine (the push publishes from here) ─────────────────────────────────────────────────
  // The Catalyst cloud and the browser cannot reach the npm registry (office network only). A small helper on the
  // admin's own machine (scripts/npm-publisher.js --serve, on localhost) checks the login and does the publish.
  var NPM_HELPER_START = 'npm run publisher -- --serve';
  function npmHelper(method, path, body) {
    var base = String(window.SF_NPM_HELPER_URL || ('http' + ':' + '//127.0.0.1:47615')).replace(/\/+$/, '');
    return fetch(base + path, { method: method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined })
      .catch(function () { var e = new Error('The npm helper is not running on this machine. Start it in the tool folder with: ' + NPM_HELPER_START); e.helperOff = true; throw e; })
      .then(function (res) { return res.json().catch(function () { return { ok: false, error: 'The npm helper answered HTTP ' + res.status }; }); });
  }
  // state: in (a login for the next push is ready) | out (helper runs, no login yet) | off (no helper on this machine)
  // The npm login is asked for EVERY push and stored nowhere: not in the browser, not on the machine. A successful
  // login gives a one-time ticket (kept in this page's memory only) that the helper accepts for one publish within
  // 10 minutes; after the push, or a reload, the admin logs in again.
  try { sessionStorage.removeItem('sf_npm_login_user'); } catch (_) { /* the key an earlier version kept */ }
  function npmLogin() { return wf.npmLogin && wf.npmLogin.exp > Date.now() ? wf.npmLogin : null; }
  function takeNpmLogin() { var l = npmLogin(); wf.npmLogin = null; return l; } // one login, one push
  function showNpmState(state) {
    var l = state === 'in' ? npmLogin() : null, user = l ? l.user : '';
    wf.npm = { state: state, user: user };
    var title = state === 'in' ? 'Publishes the npm version as ' + user + ' (this login is used once)'
      : state === 'out' ? 'Log in to npm first' : 'Set up npm login on this machine first';
    $('#wfPushBtn, #wfRepublishBtn').prop('disabled', state !== 'in').attr('title', title);
    $('.wf-npm-login-btn').text(state === 'in' ? 'Change npm login' : 'npm login');
    $('.wf-npm-state').text(state === 'in' ? 'npm login OK as ' + user + ' — valid for one push in the next ' + Math.max(1, Math.round((l.exp - Date.now()) / 60000)) + ' min. Nothing is stored.'
      : state === 'out' ? 'Log in with your npm username and password to enable this button. The login is asked for every push and is not stored.'
      : 'npm login is not set up on this machine. Click "npm login", run the one-time setup, then log in to enable this button.');
      updateBatchBar();
  }
  function checkNpmLogin() {
    return npmHelper('GET', '/status').then(function (st) {
      // A helper installed before the one-time login keeps a saved login: it has to be set up again.
      if (!st || !st.ok || !st.oneTimeLogin) { wf.npmOldHelper = !!(st && st.ok); showNpmState('off'); return; }
      wf.npmOldHelper = false;
      showNpmState(npmLogin() ? 'in' : 'out');
    }).catch(function () { wf.npmOldHelper = false; showNpmState('off'); });
  }
  function npmLoginModalHtml() {
    return '<div class="vf-modal-overlay hidden" id="wfNpmModal"><div class="vf-modal" role="dialog" aria-label="npm login">' +
      '<div class="vf-modal-head"><h3>npm login</h3><button type="button" class="vf-modal-x" id="wfNpmClose" aria-label="Close">×</button></div>' +
      '<div class="vf-modal-label">The login is checked by the npm helper on this machine. The password is sent only to the office npm registry and is not stored.</div>' +
      '<input id="wfNpmUser" class="vf-input" type="text" maxlength="80" autocomplete="username" placeholder="npm username">' +
      '<input id="wfNpmPass" class="vf-input" type="password" maxlength="200" autocomplete="current-password" placeholder="npm password" style="margin-top:8px">' +
      '<div class="vf-modal-error hidden" id="wfNpmError"></div>' +
      '<div class="vf-modal-foot"><button class="btn btn-primary btn-sm vf-pill" id="wfNpmSubmit" type="button">Login</button>' +
        '<button class="btn btn-ghost btn-sm vf-pill" id="wfNpmCancel" type="button">Cancel</button></div></div></div>';
  }
  // No helper on this machine: the page cannot install one, so it shows ONE command to paste into Terminal once.
  // The command downloads the helper from this server (a 15 minute code) and installs it; after that it starts at login.
  function npmSetupModalHtml() {
    return '<div class="vf-modal-overlay hidden" id="wfNpmSetup"><div class="vf-modal vf-modal-wide" role="dialog" aria-label="Set up npm login on this machine">' +
      '<div class="vf-modal-head"><h3>Set up npm login on this machine</h3><button type="button" class="vf-modal-x" id="wfNpmSetupClose" aria-label="Close">×</button></div>' +
      '<div class="vf-modal-label">The npm registry is reachable only inside the office network, so a small helper on your own machine does the npm login and the publish. ' +
        'A web page cannot install it for you: paste this command <b>once</b> into Terminal (macOS, office network or VPN on, node and git installed). ' +
        'After that the helper starts by itself every time you log in to this machine.</div>' +
      '<textarea id="wfNpmSetupCmd" class="vf-input" readonly rows="3" style="width:100%;font-family:monospace;font-size:12px" placeholder="Preparing the command…"></textarea>' +
      '<div class="vf-msg" id="wfNpmSetupNote"></div>' +
      '<div class="vf-modal-error hidden" id="wfNpmSetupError"></div>' +
      '<pre class="hidden" id="wfNpmSetupReport" style="max-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-word;font-size:11px;margin:8px 0 0;padding:8px;border:1px solid var(--border, #d0d7e2);border-radius:6px"></pre>' +
      '<div class="vf-modal-foot"><button class="btn btn-primary btn-sm vf-pill" id="wfNpmSetupCopy" type="button" disabled>Copy command</button>' +
        '<button class="btn btn-ghost btn-sm vf-pill" id="wfNpmSetupCheck" type="button">Check again</button>' +
        '<button class="btn btn-ghost btn-sm vf-pill" id="wfNpmSetupCancel" type="button">Close</button></div></div></div>';
  }
  function openNpmSetup() {
    if (!$('#wfNpmSetup').length) $('body').append(npmSetupModalHtml());
    $('#wfNpmSetupCmd').val(''); $('#wfNpmSetupCopy').prop('disabled', true); $('#wfNpmSetupError').addClass('hidden');
    $('#wfNpmSetupReport').addClass('hidden').text(''); wf.npmSetupCode = '';
    $('#wfNpmSetupNote').text((wf.npmOldHelper ? 'The npm helper on this machine is an older version that keeps a saved login. Run this command once more to replace it. ' : '') +
      'Push stays disabled until this setup is done and you have logged in with your own npm username and password.');
    $('#wfNpmSetup').removeClass('hidden');
    var apiBase = new URL(SF.masterLibraryUrl('api/release'), window.location.href).href;
    api('POST', 'release/helper-code', { api: apiBase, origin: window.location.origin }).then(function (res) {
      wf.npmSetupCode = res.code;
      $('#wfNpmSetupCmd').val("curl -fsSL '" + apiBase + '/helper-setup?code=' + res.code + "' | bash");
      $('#wfNpmSetupCopy').prop('disabled', false);
      $('#wfNpmSetupNote').text((wf.npmOldHelper ? 'The npm helper on this machine is an older version that keeps a saved login: run this command once more to replace it. ' : '') + 'The command works for ' + res.minutes + ' minutes and only sets up this tool\'s helper. When it prints "Done", click "Check again" and log in with your own npm username and password. Push stays disabled until then.');
    }).catch(function (e) { $('#wfNpmSetupError').text(e.message).removeClass('hidden'); });
  }
  // The helper does not answer: show what the setup command printed on the machine it ran on (the script sends it).
  function showNpmSetupReport() {
    var $e = $('#wfNpmSetupError').removeClass('hidden'), $r = $('#wfNpmSetupReport').addClass('hidden');
    var blocked = 'The setup finished and the helper answered there, but this page cannot reach it: the browser is blocking it. Use Chrome or Edge, allow "local network access" for this site (icon left of the address bar) and reload. Also make sure the command ran on THIS machine.';
    if (!wf.npmSetupCode) { $e.text('The helper is not answering on this machine yet. Run the command in Terminal and wait for "Done".'); return; }
    api('GET', 'release/helper-report?code=' + encodeURIComponent(wf.npmSetupCode)).then(function (res) {
      if (!res.found) { $e.text('The helper is not answering, and this command has not been run yet (no result received). Copy it, paste it into Terminal on this machine, press Enter and wait for "Done".'); return; }
      var ok = /helper is running and answers/.test(res.text) && !/^\s*✗/m.test(res.text);
      $e.text(ok ? blocked : 'The setup command ran but did not finish correctly. This is what it printed (send a screenshot of this to the tool\'s admin):');
      $r.text(res.text + '\n— received ' + new Date(res.at).toLocaleTimeString()).removeClass('hidden');
    }).catch(function (e) { $e.text('The helper is not answering on this machine yet (' + e.message + ').'); });
  }
  $(document).on('click', '#wfNpmSetupClose, #wfNpmSetupCancel', function () { $('#wfNpmSetup').addClass('hidden'); });
  $(document).on('click', '#wfNpmSetupCopy', function () {
    var el = $('#wfNpmSetupCmd')[0], $b = $(this);
    var done = function () { $b.text('Copied'); setTimeout(function () { $b.text('Copy command'); }, 1500); };
    el.focus(); el.select();
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(el.value).then(done, function () { document.execCommand('copy'); done(); });
    else { document.execCommand('copy'); done(); }
  });
  $(document).on('click', '#wfNpmSetupCheck', function () {
    var $b = $(this).prop('disabled', true).text('Checking…');
    checkNpmLogin().then(function () {
      $b.prop('disabled', false).text('Check again');
      if (wf.npm.state === 'off' && wf.npmOldHelper) { $('#wfNpmSetupError').text('The helper on this machine is still the older version. Run the command above in Terminal, wait for "Done", then check again.').removeClass('hidden'); return; }
      if (wf.npm.state === 'off') { showNpmSetupReport(); return; }
      $('#wfNpmSetup').addClass('hidden');
      if (wf.npm.state === 'out') $('.wf-npm-login-btn').first().trigger('click'); // helper is there: now the username + password
    });
  });

  $(document).on('click', '.wf-npm-login-btn', function () {
    if (wf.npm && wf.npm.state === 'off') { openNpmSetup(); return; } // no helper here yet: the one-time setup command
    if (!$('#wfNpmModal').length) $('body').append(npmLoginModalHtml());
    $('#wfNpmUser').val(''); $('#wfNpmPass').val(''); $('#wfNpmError').addClass('hidden');
    $('#wfNpmModal').removeClass('hidden');
    setTimeout(function () { $($('#wfNpmUser').val() ? '#wfNpmPass' : '#wfNpmUser').trigger('focus'); }, 30);
  });
  $(document).on('click', '#wfNpmClose, #wfNpmCancel', function () { $('#wfNpmPass').val(''); $('#wfNpmModal').addClass('hidden'); });
  $(document).on('keydown', '#wfNpmUser, #wfNpmPass', function (e) { if (e.key === 'Enter') $('#wfNpmSubmit').trigger('click'); });
  $(document).on('click', '#wfNpmSubmit', function () {
    var user = $('#wfNpmUser').val().trim(), pass = $('#wfNpmPass').val();
    if (!user || !pass) { $('#wfNpmError').text('Enter your npm username and password').removeClass('hidden'); return; }
    var $b = $(this).prop('disabled', true).text('Checking…');
    // For the admin Activity Log: who logged in to npm as which user, and failed attempts. Never the password.
    var trackLogin = function (ok, o, error) { api('POST', 'activity/track', { type: 'npm_login', ok: ok, npmUser: (o && o.user) || user, machine: (o && o.machine) || '', error: error || '' }).catch(function () {}); };
    npmHelper('POST', '/login', { username: user, password: pass }).then(function (out) {
      if (!out || !out.ok) { if (out) trackLogin(false, out, out.error); throw new Error((out && out.error) || 'npm login failed'); }
      trackLogin(true, out);
      $('#wfNpmModal').addClass('hidden');
      if (!out.ticket) throw new Error('the npm helper on this machine is an older version — click "npm login" and run the setup command again');
      wf.npmLogin = { user: out.user, ticket: out.ticket, exp: Date.now() + (out.minutes || 10) * 60000 - 15000 };
      showNpmState('in');
      window.alert('npm login successful as ' + out.user + '. The button is now enabled for one push. Nothing is stored: the next push asks for the login again.');
    }).catch(function (e) {
      if (e.helperOff) { showNpmState('off'); $('#wfNpmModal').addClass('hidden'); openNpmSetup(); return; } // the helper stopped meanwhile
      if (!wf.npm || wf.npm.state !== 'in') showNpmState('out');
      window.alert('npm login failed: ' + e.message);
    }).then(function () { $('#wfNpmPass').val(''); $b.prop('disabled', false).text('Login'); });
  });

  // Dropdowns come from the user list, filtered by role.
  function fillAssignDropdowns(r) {
    ['designer', 'ui'].forEach(function (type) {
      api('GET', 'users?approver=' + type).then(function (res) {
        var $sel = $(type === 'designer' ? '#wfAssignDesigner' : '#wfAssignUI');
        res.users.forEach(function (u) {
          $sel.append('<option value="' + esc(u.email) + '">' + esc(u.name) + ' (' + esc(u.email) + ')</option>');
        });
        $sel.val(type === 'designer' ? r.assignedDesigner : r.assignedUI);
      }).catch(fail);
    });
  }

  $(document).on('click', '[data-vf-req-del]', function (e) {
    e.stopPropagation();
    var id = String($(this).data('vf-req-del'));
    var r = (wf.requests || []).filter(function (x) { return String(x.ROWID) === id; })[0];
    var own = r && String(r.requestedBy).toLowerCase() === String(wf.email || '').toLowerCase(), note = '';
    if (wf.role === 'admin' && !own) { // an admin deleting someone's request gives the reason (sent to the requester)
      note = askReason('Delete the request' + (r ? ' for "' + r.iconName + '"' : '') + '? Its history is removed too.\n\nReason (required, sent to the requester):');
      if (note === null) return;
    } else if (!window.confirm('Delete the request' + (r ? ' for "' + r.iconName + '"' : '') + '? Its history is removed too.')) return;
    api('DELETE', 'requests/' + encodeURIComponent(id) + (note ? '?note=' + encodeURIComponent(note) : '')).then(function () {
      SF.showToast('Request deleted');
      if (wf.openId === id) closeRequest();
      return Promise.all([loadRequests(), loadStatuses()]);
    }).catch(fail);
  });

  $(document).on('click', '#wfCliqTest', function () {
    var $b = $(this).prop('disabled', true).text('Sending…'), $r = $('#wfMailTestResult').removeClass('hidden vf-mailtest-ok vf-mailtest-bad').text('Sending a test Cliq message…');
    api('POST', 'cliq/test').then(function (res) {
      var head = 'Bot: ' + (res.bot || '(CLIQ_BOT_NAME not set)') + ' · To: ' + res.to;
      if (res.ok) $r.addClass('vf-mailtest-ok').html('<b>✓ Test Cliq message sent' + (res.via === 'cliq-direct' ? ' as a direct message</b> (you are not subscribed to the bot, so it came as a direct chat message).' : '.</b> Open the bot chat in Cliq.') + '<div class="vf-msg">' + esc(head) + '</div>');
      else if (res.dev) $r.addClass('vf-mailtest-bad').html('<b>Not sent:</b> the Cliq bot is not configured on this server (CLIQ_BOT_NAME / CLIQ_BOT_TOKEN).<div class="vf-msg">' + esc(head) + '</div>');
      else $r.addClass('vf-mailtest-bad').html('<b>✗ Cliq message failed.</b> ' + esc(res.error) + '<div class="vf-msg">' + esc(head) + '</div>');
    }).catch(function (e) { $r.addClass('vf-mailtest-bad').text(e.message); })
      .then(function () { $b.prop('disabled', false).text('Send test Cliq message to me'); });
  });

  $(document).on('click', '#wfMailTest', function () {
    var $b = $(this).prop('disabled', true).text('Sending…'), $r = $('#wfMailTestResult').removeClass('hidden vf-mailtest-ok vf-mailtest-bad').text('Sending a test mail…');
    api('POST', 'mail/test').then(function (res) {
      var where = res.runtime ? 'deployed on Catalyst' : 'your LOCAL server';
      var head = 'Server: ' + where + ' · Sender (MAIL_FROM): ' + (res.from || 'not set') + ' · To: ' + res.to;
      if (res.ok) $r.addClass('vf-mailtest-ok').html('<b>✓ Test mail sent.</b> Check the inbox of ' + esc(res.to) + '.<div class="vf-msg">' + esc(head) + '</div>');
      else if (res.dev) $r.addClass('vf-mailtest-bad').html('<b>Not sent:</b> this server has no Catalyst credentials.<div class="vf-msg">' + esc(head) + '</div>');
      else $r.addClass('vf-mailtest-bad').html('<b>✗ Mail failed.</b> ' + esc(res.error) + '<div class="vf-msg">' + esc(head) + '</div>');
    }).catch(function (e) { $r.addClass('vf-mailtest-bad').text(e.message); })
      .then(function () { $b.prop('disabled', false).text('Send test mail to me'); });
  });

  $(document).on('click', '#wfResendBtn', function () {
    var $b = $(this).prop('disabled', true);
    api('POST', 'requests/' + wf.open.ROWID + '/resend').then(function (res) {
      SF.showToast(res.failed ? 'Resend: ' + res.sent + ' sent, ' + res.failed + ' failed' + (res.error ? ' — ' + res.error : '')
        : res.sent ? 'Approval mail sent again to ' + res.sent + ' approver' + (res.sent === 1 ? '' : 's') : 'Nobody to mail yet');
      return loadRequests();
    }).catch(fail).then(function () { $b.prop('disabled', false); });
  });

  $(document).on('click', '#wfAssignBtn', function () {
    var d = $('#wfAssignDesigner').val(), u = $('#wfAssignUI').val();
    if (!d && !u) { SF.showToast('Pick a Visual audit and/or UI audit approver to assign'); return; }
    api('POST', 'requests/' + wf.open.ROWID + '/assign', { designer: d, ui: u })
      .then(function (res) {
        var mail = res.mail || [], bad = mail.filter(function (m) { return !m.ok; });
        SF.showToast(bad.length ? 'Assigned — mail failed: ' + bad[0].error
          : mail.some(function (m) { return m.dev; }) ? 'Assigned (mail NOT delivered — no Catalyst credentials; see the server log)'
          : 'Assigned — approval mail sent to ' + mail.map(function (m) { return m.to; }).join(', '));
        return loadRequests();
      }).catch(fail);
  });

  // ── Ready to push: tick several requests, push them in ONE commit and publish ONE npm version ───────────────
  // All ticked requests go to the same branch (a commit and a version belong to one branch), so the first tick locks
  // the list to that branch. The npm login is asked as for a single push: one login, one push, one publish.
  function batchable() { return (wf.requests || []).filter(function (r) { return r.status === 'approved' && r.canPush; }); }
  function batchRows() {
    wf.batch = wf.batch || {};
    var rows = batchable().filter(function (r) { return wf.batch[String(r.ROWID)]; }), keep = {};
    rows.forEach(function (r) { keep[String(r.ROWID)] = true; });
    wf.batch = keep; // forget requests that are gone or no longer pushable
    return rows;
  }
  function batchCheckCell(r) {
    return r.canPush ? '<label class="vf-check" title="Select for one push with other icons"><input type="checkbox" data-vf-batch="' + esc(r.ROWID) + '" data-stage="' + stageOf(r) + '" aria-label="Select ' + esc(r.iconName) + '"></label>' : '';
  }
  function batchBarHtml() {
    if (!batchable().length) return '';
    return '<div class="vf-batch" id="wfBatchBar">' +
      '<span class="vf-batch-count" id="wfBatchCount"></span>' +
      '<button class="btn btn-primary btn-sm" id="wfBatchPushBtn" type="button" disabled>Push selected</button>' +
      '<button class="btn btn-ghost btn-sm vf-pill wf-npm-login-btn" type="button" title="Log in to the npm registry on this machine. The push publishes the new package version under this npm user.">npm login</button>' +
      '<span class="vf-msg wf-npm-state">Checking the npm login of this machine…</span></div>';
  }
  function updateBatchBar() {
    if (!$('#wfBatchBar').length) return;
    var rows = batchRows(), n = rows.length, stage = n ? stageOf(rows[0]) : '', ready = !!(wf.npm && wf.npm.state === 'in');
    $('#wfRequestsList [data-vf-batch]').each(function () {
      var other = stage && $(this).data('stage') !== stage;
      $(this).prop('checked', !!wf.batch[String($(this).data('vf-batch'))]).prop('disabled', !!other)
        .closest('.vf-check').attr('title', other ? 'One push goes to one branch: the selected icons are for the ' + BRANCH_LABEL[stage].toLowerCase() : 'Select for one push with other icons');
    });
    var all = batchable().filter(function (r) { return !stage || stageOf(r) === stage; });
    $('#wfBatchAll').prop('checked', n > 0 && n === all.length).prop('indeterminate', n > 0 && n < all.length);
    $('#wfRequestsList [data-vf-gbatch]').each(function () { // the group checkbox in a card heading
      var gid = String($(this).data('vf-gbatch')), mine = batchable().filter(function (r) { return String(r.groupId || '') === gid; });
      var on = mine.filter(function (r) { return wf.batch[String(r.ROWID)]; }).length;
      $(this).prop('checked', on > 0 && on === mine.length).prop('indeterminate', on > 0 && on < mine.length).prop('disabled', !!stage && mine.length > 0 && stageOf(mine[0]) !== stage);
    });
    $('#wfBatchCount').text(n ? n + ' selected · ' + BRANCH_LABEL[stage].toLowerCase() : 'Tick the icons to push together');
    $('#wfBatchPushBtn').prop('disabled', !n || !ready)
      .text(n ? 'Push ' + n + ' selected · one commit, one npm version' : 'Push selected')
      .attr('title', !n ? 'Tick one or more icons first' : ready ? 'Adds the selected icons in one commit and publishes one npm version' : 'Log in to npm first');
  }
  $(document).on('click', '.vf-check, .vg-barwrap', function (e) { e.stopPropagation(); }); // ticking a row does not open it
  $(document).on('change', '[data-vf-batch]', function () {
    wf.batch = wf.batch || {};
    var id = String($(this).data('vf-batch')), rows = batchRows();
    // One push goes to one branch: an icon of the other branch cannot join the selection.
    if (this.checked && rows.length && stageOf(rows[0]) !== $(this).data('stage')) { this.checked = false; updateBatchBar(); return; }
    if (this.checked) wf.batch[id] = true; else delete wf.batch[id];
    updateBatchBar();
  });
  $(document).on('change', '#wfBatchAll', function () {
    var rows = batchRows(), list = batchable(), stage = rows.length ? stageOf(rows[0]) : (list[0] ? stageOf(list[0]) : '');
    wf.batch = {};
    if (this.checked) list.forEach(function (r) { if (stageOf(r) === stage) wf.batch[String(r.ROWID)] = true; });
    updateBatchBar();
  });

  $(document).on('click', '#wfBatchPushBtn', function () {
    var rows = batchRows();
    if (!rows.length) return;
    var login = takeNpmLogin(); // used for this push only
    if (!login) { showNpmState(wf.npm && wf.npm.state === 'off' ? 'off' : 'out'); window.alert('Log in to npm first: every push asks for your npm username and password.'); return; }
    var stage = stageOf(rows[0]), names = rows.map(function (r) { return r.iconName; });
    if (!window.confirm((stage === 'master' ? 'Approve and push to master. ' : '') + 'Push these ' + rows.length + ' icon' + (rows.length === 1 ? '' : 's') + ' to the ' + branchName(stage) +
        ' in ONE commit and publish ONE npm version?\n\n' + names.join(', '))) { wf.npmLogin = login; showNpmState('in'); return; }
    var $btn = $(this).prop('disabled', true).text('Pushing ' + rows.length + '…');
    var files = {}, plan = [], saved = false, saveOut = null, npmOut = null, recordErrors = [];
    var uniq = function (list) { return list.filter(function (x, i) { return list.indexOf(x) === i; }); };
    SF.showToast('Preparing ' + rows.length + ' icon' + (rows.length === 1 ? '' : 's') + ' for one push to the ' + BRANCH_LABEL[stage].toLowerCase() + '…');
    loadRepoIds().then(function () {
      // The list has no drawings: read each selected request (its svg), then decide per icon: already there / replace / add.
      return Promise.all(rows.map(function (r) { return api('GET', 'requests/' + encodeURIComponent(r.ROWID)); }));
    }).then(function (details) {
      details.forEach(function (res) {
        var r = res.request, icon = { symbolId: r.symbolId, sprite: r.sprite }, b = wf.cmp[stage], m = compareWith(icon, stage);
        var p = { r: r, drawing: uiFingerprint(icon), changed: false, replaceId: '', file: r.targetSprite + '.svg' };
        if (m === 'same' || m === 'alias') p.there = true;
        else if (m === 'changed') { p.replaceId = b.realId[normId(r.symbolId)]; p.file = (b.sprite[normId(r.symbolId)] || r.targetSprite) + '.svg'; }
        plan.push(p);
      });
      var need = uniq(plan.filter(function (p) { return !p.there; }).map(function (p) { return p.file; }));
      return Promise.all(need.map(function (f) { return fetchRepoText(stage, f).then(function (t) { files[f] = t; }); }));
    }).then(function () {
      var errors = [];
      plan.forEach(function (p) {
        if (p.there) return;
        var res;
        if (p.replaceId) {
          res = SF.replaceIconInSpriteText(files[p.file], p.replaceId, { name: p.r.iconName, text: p.r.svg });
          if (res.error) { errors.push(p.r.iconName + ' (' + res.error + ')'); return; }
        } else {
          res = SF.addIconsToSpriteText(files[p.file], [{ name: p.r.iconName, text: p.r.svg }]);
          if (!res.added.length) {
            var why = res.skipped.length ? res.skipped[0].reason : 'nothing to add';
            if (why === 'already in the sprite') p.there = true; else errors.push(p.r.iconName + ' (' + why + ')');
            return;
          }
        }
        files[p.file] = res.svg; p.changed = true; // the next icon of the same sprite builds on this text
      });
      if (errors.length) throw new Error('Nothing was pushed. Untick or fix: ' + errors.join('; '));
      var changed = plan.filter(function (p) { return p.changed; });
      if (!changed.length) return null; // every icon is already on the branch: only recorded
      var changedFiles = uniq(changed.map(function (p) { return p.file; })), list = changed.map(function (p) { return p.r.iconName; });
      return new Promise(function (resolve, reject) {
        $.ajax({
          url: SF.masterLibraryUrl(STAGE_API[stage] + '/save'), type: 'POST', dataType: 'json',
          headers: SF.masterLibraryAuthHeaders(), contentType: 'application/json',
          data: JSON.stringify({ files: changedFiles.map(function (f) { return { name: f, content: files[f] }; }),
            message: 'Add ' + list.length + ' icon' + (list.length === 1 ? '' : 's') + ' (' + list.slice(0, 8).join(', ') + (list.length > 8 ? ', +' + (list.length - 8) + ' more' : '') + ') to ' +
              changedFiles.join(', ') + ' (' + stage + ' verified) via SpriteForge' }),
          success: function (out) {
            if (!out || out.success === false || out.pushError) reject(new Error((out && (out.pushError || out.message)) || 'Push failed'));
            else resolve(out);
          },
          error: function (xhr) { reject(pushError(xhr)); }
        });
      });
    }).then(function (out) {
      saved = true; saveOut = out;
      if (out && typeof SF.setLibraryVersion === 'function') SF.setLibraryVersion(out, stage);
      // Every request is recorded with the SAME commit: the one npm version is then written to each of them.
      var seq = Promise.resolve();
      plan.forEach(function (p) {
        seq = seq.then(function () {
          return api('POST', 'requests/' + p.r.ROWID + '/push', { commitSha: (p.changed && out && out.commit) || '', version: (out && out.release && out.release.version) || '', alreadyThere: !p.changed, drawing: p.drawing })
            .catch(function (e) { recordErrors.push(p.r.iconName + ': ' + e.message); });
        });
      });
      return seq;
    }).then(function () {
      if (!saveOut || !(saveOut.release && saveOut.release.external) || !wf.branches[stage]) return;
      SF.showToast('Pushed in one commit — publishing one npm version from this machine…');
      return npmHelper('POST', '/publish', { branch: wf.branches[stage], ticket: login.ticket })
        .then(function (res) { npmOut = res || { ok: false, error: 'no answer' }; }, function (e) { npmOut = { ok: false, error: e.message }; });
    }).then(function () {
      var done = plan.filter(function (p) { return p.changed; }).length, there = plan.length - done;
      SF.showToast((done ? 'Pushed ' + done + ' icon' + (done === 1 ? '' : 's') + ' to the ' + BRANCH_LABEL[stage].toLowerCase() + ' in one commit' : 'Nothing new to push') +
        (there ? ' · ' + there + ' already on the branch — recorded' : '') +
        (npmOut && npmOut.ok && npmOut.state === 'published' ? ' · published ' + npmOut.version + ' to npm as ' + (npmOut.user || login.user)
          : npmOut && npmOut.ok && npmOut.state === 'dryrun' ? ' · npm helper is in dry-run mode: ' + npmOut.version + ' was NOT published'
          : npmOut && !npmOut.ok ? ' · the npm publish failed: ' + npmOut.error + ' — open one of the requests and press Re-publish to npm'
          : npmOut && npmOut.ok ? ' · the version was already published from another machine'
          : saveOut && saveOut.release && saveOut.release.version ? ' · published ' + saveOut.release.version : '') +
        (recordErrors.length ? ' · NOT recorded: ' + recordErrors.join('; ') : ''));
      wf.batch = {};
      wf.follow = plan.map(function (p) { return p.r.ROWID; }); // show them in the Pushed tab
      resetRepoIds();
      return Promise.all([loadRequests(), loadStatuses()]);
    }).catch(function (e) {
      if (!saved) wf.npmLogin = login; // nothing was pushed: the login is still unused
      fail(e);
    }).then(function () { $btn.text('Push selected'); checkNpmLogin(); });
  });

  // Push: add the single icon to the chosen sprite of the request's branch (mock or master), then record it.
  $(document).on('click', '#wfPushBtn', function () {
    var login = takeNpmLogin(); // used for this push only
    if (!login) { showNpmState(wf.npm && wf.npm.state === 'off' ? 'off' : 'out'); window.alert('Log in to npm first: every push asks for your npm username and password.'); return; }
    var r = wf.open, stage = stageOf(r), $btn = $(this).prop('disabled', true);
    var file = r.targetSprite + '.svg', pushedVersion = null, alreadyThere = false, releaseOff = false, releasePending = false, releaseExternal = false, npmOut = null;
    var done = function () { checkNpmLogin(); }; // the login is used up: the button stays disabled until the next login
    var icon = { symbolId: r.symbolId, sprite: r.sprite }, drawing = '', replaceId = '';
    // Compare first: same drawing already there → just record it; same name with another drawing → replace that icon.
    loadRepoIds().then(function () {
      var b = wf.cmp[stage], m = compareWith(icon, stage);
      drawing = uiFingerprint(icon);
      if (m === 'same' || m === 'alias') return { alreadyThere: true, as: nameOn(icon, stage) };
      if (m === 'changed') { replaceId = b.realId[normId(r.symbolId)]; file = (b.sprite[normId(r.symbolId)] || r.targetSprite) + '.svg'; }
      var what = (replaceId ? 'Replace the old drawing of ' + replaceId + ' in ' : 'Add "' + r.iconName + '" to ') + file + ' on ' + branchName(stage) + '?';
      if ((stage === 'master' || replaceId) && !window.confirm((stage === 'master' ? 'Approve and push to master. ' : '') + what +
        ' This also publishes a new npm version.')) throw Object.assign(new Error('cancelled'), { cancelled: true });
      SF.showToast((replaceId ? 'Replacing ' + replaceId + ' in ' : 'Adding ' + r.iconName + ' to ') + file + ' on the ' + BRANCH_LABEL[stage].toLowerCase() + '…');
      return fetchRepoText(stage, file);
    }).then(function (text) {
      if (text && text.alreadyThere) return text;
      var res;
      if (replaceId) {
        res = SF.replaceIconInSpriteText(text, replaceId, { name: r.iconName, text: r.svg });
        if (res.error) throw new Error('Could not replace icon: ' + res.error);
      } else {
        res = SF.addIconsToSpriteText(text, [{ name: r.iconName, text: r.svg }]);
        if (!res.added.length) {
          var why = res.skipped.length ? res.skipped[0].reason : 'nothing to add';
          if (why !== 'already in the sprite') throw new Error('Could not add icon: ' + why);
          return { alreadyThere: true };
        }
      }
      return new Promise(function (resolve, reject) {
        $.ajax({
          url: SF.masterLibraryUrl(STAGE_API[stage] + '/save'), type: 'POST', dataType: 'json',
          headers: SF.masterLibraryAuthHeaders(), contentType: 'application/json',
          data: JSON.stringify({ files: [{ name: file, content: res.svg }], message: (replaceId ? 'Update ' + replaceId + ' in ' : 'Add ' + r.iconName + ' to ') + file + ' (' + stage + ' verified) via SpriteForge' }),
          success: function (out) {
            if (!out || out.success === false || out.pushError) reject(new Error((out && (out.pushError || out.message)) || 'Push failed'));
            else resolve(out);
          },
          error: function (xhr) { reject(pushError(xhr)); }
        });
      });
    }).then(function (out) {
      // The Library version bar shows both branches: update the one just published.
      if (out && !out.alreadyThere && typeof SF.setLibraryVersion === 'function') SF.setLibraryVersion(out, stage);
      pushedVersion = out && out.release ? out.release.version : null;
      alreadyThere = !!(out && out.alreadyThere);
      releaseOff = !!(out && out.releaseOff);
      releasePending = !!(out && out.release && out.release.pending);
      releaseExternal = !!(out && out.release && out.release.external);
      return api('POST', 'requests/' + r.ROWID + '/push', { commitSha: (out && out.commit) || '', version: pushedVersion || '', alreadyThere: alreadyThere, drawing: drawing })
        .then(function () { return out; });
    }).then(function (out) {
      // The server only committed the icon (it cannot reach the registry): this machine publishes the version now.
      if (!releaseExternal || alreadyThere || !wf.branches[stage]) return out;
      SF.showToast('Pushed — publishing the npm version from this machine…');
      return npmHelper('POST', '/publish', { branch: wf.branches[stage], ticket: login.ticket })
        .then(function (res) { npmOut = res || { ok: false, error: 'no answer' }; }, function (e) { npmOut = { ok: false, error: e.message }; })
        .then(function () { return out; });
    }).then(function (out) {
      var on = ' on the ' + BRANCH_LABEL[stage].toLowerCase();
      SF.showToast((alreadyThere ? 'The same icon is already' + on + (out && out.as && normId(out.as) !== normId(r.symbolId) ? ' as ' + out.as : '') + ' — recorded'
        : (replaceId ? 'Replaced ' + replaceId + ' in ' : 'Pushed to ') + file + on) +
        (npmOut && npmOut.ok && npmOut.state === 'published' ? ' · published ' + npmOut.version + ' to npm as ' + (npmOut.user || 'this machine')
          : npmOut && npmOut.ok && npmOut.state === 'dryrun' ? ' · npm helper is in dry-run mode: ' + npmOut.version + ' was NOT published'
          : npmOut && !npmOut.ok ? ' · the icon is pushed, but the npm publish failed: ' + npmOut.error + ' — open the request and press Re-publish to npm'
          : npmOut && npmOut.ok ? ' · the version was already published from another machine'
          : releaseExternal ? ' · not published to npm yet — open the request and press Re-publish to npm'
          : pushedVersion ? (releasePending ? ' · version ' + pushedVersion + ' committed — the office npm publisher publishes it within a minute' : ' · published ' + pushedVersion) : '') +
        (releaseOff ? ' · no version bump / npm publish: the release is switched off on this server (REPO_NPM_PUBLISH)' : ''));
      wf.follow = [r.ROWID]; // show it in the Pushed tab
      resetRepoIds();
      return Promise.all([loadRequests(), loadStatuses()]);
    }).catch(function (e) { if (e && e.cancelled) wf.npmLogin = login; else fail(e); }).then(done); // cancelled before anything was pushed: the login is still unused
  });

  // Admin publishes a pushed request again (failed, or pushed without an npm login): from this machine, under the
  // admin's own npm login. The backend marks the request, the helper publishes and reports the result to the request.
  $(document).on('click', '#wfRepublishBtn', function () {
    var login = takeNpmLogin(); // used for this publish only
    if (!login) { showNpmState(wf.npm && wf.npm.state === 'off' ? 'off' : 'out'); window.alert('Log in to npm first: every publish asks for your npm username and password.'); return; }
    var r = wf.open, $b = $(this).prop('disabled', true), branch = wf.branches[stageOf(r)];
    api('POST', 'requests/' + r.ROWID + '/republish').then(function () {
      SF.showToast('Publishing ' + r.iconName + ' to npm from this machine…');
      return npmHelper('POST', '/publish', { branch: branch, ticket: login.ticket });
    }).then(function (res) {
      if (!res || !res.ok) throw new Error('npm publish failed: ' + ((res && res.error) || 'no answer from the npm helper'));
      SF.showToast(res.state === 'published' ? 'Published ' + res.version + ' to npm as ' + (res.user || login.user)
        : res.state === 'dryrun' ? 'npm helper is in dry-run mode: ' + res.version + ' was NOT published'
        : r.iconName + ' is already in a published version — the request is updated');
      return loadRequests();
    }).catch(function (e) { fail(e); loadRequests().catch(function () {}); checkNpmLogin(); });
  });

  // A required reason: asks again while it is empty; null when cancelled.
  function askReason(question) {
    for (;;) {
      var v = window.prompt(question, '');
      if (v === null) return null;
      v = v.trim().slice(0, 500);
      if (v) return v;
      window.alert('A reason is required.');
    }
  }

  // Admin rejects an open request at any stage (Visual audit, UI audit or waiting for the push), with a reason.
  $(document).on('click', '#wfAdminRejectBtn', function () {
    var r = wf.open;
    var note = askReason('Reject the request for "' + r.iconName + '"? It is closed and the icon goes back to ' + (stageOf(r) === 'master' ? 'mock verified' : 'unverified') +
      '.\n\nReason (required, sent to the requester):');
    if (note === null) return;
    var $b = $(this).prop('disabled', true);
    api('POST', 'requests/' + r.ROWID + '/reject', { note: note }).then(function () {
      SF.showToast('Rejected the request for ' + r.iconName);
      return Promise.all([loadRequests(), loadStatuses()]);
    }).catch(function (e) { fail(e); $b.prop('disabled', false); });
  });

  // Admin turns down an audited master request: the icon stays mock verified.
  $(document).on('click', '#wfDeclineBtn', function () {
    var r = wf.open;
    if (!window.confirm('Decline the master push of "' + r.iconName + '"? It stays mock verified.')) return;
    api('POST', 'requests/' + r.ROWID + '/decline', { note: $('#wfReviewNote').val() }).then(function () {
      SF.showToast('Declined — ' + r.iconName + ' stays mock verified');
      return Promise.all([loadRequests(), loadStatuses()]);
    }).catch(fail);
  });

  // ── Members page (admin): Member / Role / Added On / Access Expires + "Add Member" dialog ──
  function initials(name) {
    var p = String(name || '?').trim().split(/\s+/);
    return ((p[0] || '?')[0] + (p.length > 1 ? p[p.length - 1][0] : '')).toUpperCase();
  }
  function photoSrc(url) {
    url = String(url || '');
    if (url.indexOf('proxy:') === 0) { // People photos need the org token: load through the server (img tags can't send headers)
      var sid = (SF.masterLibraryAuthHeaders() || {})['x-session-id'] || '';
      return SF.masterLibraryUrl('api/org-users/photo?u=' + encodeURIComponent(url.slice(6)) + '&session_id=' + encodeURIComponent(sid));
    }
    return /^https?:\/\//i.test(url) ? url : '';
  }
  // Photo when we have one; initials underneath as the fallback if it is missing or fails to load.
  function avatarHtml(url, name) {
    var src = photoSrc(url);
    return '<span class="vf-avatar">' + esc(initials(name)) +
      (src ? '<img src="' + esc(src) + '" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">' : '') + '</span>';
  }

  function fmtAdded(v) {
    var d = new Date(v);
    if (!v || isNaN(d.getTime())) return '—';
    var o = { month: 'short', day: '2-digit' };
    if (d.getFullYear() !== new Date().getFullYear()) o.year = 'numeric';
    return d.toLocaleDateString(undefined, o);
  }
  function fmtExpiry(v) {
    var d = new Date(v);
    if (!v || isNaN(d.getTime())) return '<span class="vf-msg">No expiration set</span>';
    var txt = d.toLocaleString(undefined, { month: 'short', day: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    return d.getTime() <= Date.now() ? '<span class="vf-expired">Expired · ' + esc(txt) + '</span>' : esc(txt);
  }
  function assignableRoles() {
    var list = (wf.roles || []).filter(function (r) { return r.key !== 'user'; });
    return list.length ? list : [{ key: 'designer', name: 'Designer' }, { key: 'ui', name: 'UI' }, { key: 'admin', name: 'Admin' }];
  }
  function roleOptions(sel) {
    return assignableRoles().map(function (r) {
      return '<option value="' + esc(r.key) + '"' + (r.key === sel ? ' selected' : '') + '>' + esc(r.name) + '</option>';
    }).join('');
  }
  function menuLabel(key) {
    var m = (wf.menuCatalog || []).filter(function (x) { return x.key === key; })[0];
    return m ? m.label : key;
  }
  function roleHint(key) {
    if (ROLE_INFO[key]) return ROLE_INFO[key];
    var r = (wf.roles || []).filter(function (x) { return x.key === key; })[0];
    return r ? r.name + ' — can open: ' + (r.menus.map(menuLabel).join(', ') || 'no menus') : '';
  }

  function membersPageHtml() {
    return '<div class="content hidden" id="wfMembersPage">' +
      '<div class="panel"><div class="panel-header"><h3 class="panel-title">Members</h3>' +
        '<div class="panel-actions vf-head-actions"><input id="wfMemberFilter" class="vf-input" type="search" placeholder="Search members" autocomplete="off">' +
        '<button class="btn btn-primary btn-sm vf-pill" id="wfOpenAdd" type="button">Add Member</button></div></div>' +
        '<div class="vf-tabs" id="wfMemberTabs"></div>' +
        '<div class="panel-body-flush"><div id="wfMembersList"></div></div></div>' +
      '<div class="panel" style="margin-top:16px"><div class="panel-header"><h3 class="panel-title">Roles &amp; menu access</h3>' +
        '<div class="panel-actions"><button class="btn btn-primary btn-sm vf-pill" id="wfOpenRole" type="button">Add Role</button></div></div>' +
        '<div class="vf-roles-layout"><div class="vf-role-list" id="wfRoleList"></div><div class="vf-role-editor" id="wfRoleEditor"></div></div></div>' +
      '</div>';
  }

  function memberModalHtml() {
    return '<div class="vf-modal-overlay hidden" id="wfMemberModal"><div class="vf-modal" role="dialog" aria-label="Add Member">' +
      '<div class="vf-modal-head"><h3 id="wfMemberModalTitle">Add Member</h3><button type="button" class="vf-modal-x" id="wfModalClose" aria-label="Close">×</button></div>' +
      '<div class="vf-modal-row" id="wfSearchRow">' +
        '<div class="vf-search vf-grow"><input id="wfUserSearch" class="vf-input" type="search" autocomplete="off" placeholder="Enter name or email address">' +
          '<div id="wfUserResults" class="vf-results hidden"></div></div>' +
      '</div>' +
      '<div class="vf-picked" id="wfUserPicked"></div>' +
      '<div class="vf-modal-grid">' +
        '<label class="vf-field"><span>Role <em>(menu access)</em></span><select id="wfMemberType" class="vf-input">' + roleOptions('designer') + '</select></label>' +
        '<label class="vf-field"><span>Approver</span><select id="wfMemberApprover" class="vf-input">' +
          '<option value="none" selected>None</option><option value="designer">Visual audit</option><option value="ui">UI audit</option></select></label>' +
      '</div>' +
      '<div class="vf-role-hint" id="wfTypeHint"></div>' +
      '<div class="vf-role-hint" id="wfApproverHint">' + esc(APPROVER_INFO.none) + '</div>' +
      '<div class="vf-modal-label">Access Expiration Date <span class="vf-msg">(Optional):</span></div>' +
      '<input id="wfMemberExpiry" class="vf-input" type="datetime-local">' +
      '<div class="vf-modal-error hidden" id="wfModalError"></div>' +
      '<div class="vf-modal-foot"><button class="btn btn-primary btn-sm vf-pill" id="wfMemberAdd" type="button">Add</button>' +
        '<button class="btn btn-ghost btn-sm vf-pill" id="wfModalCancel" type="button">Cancel</button></div>' +
      '</div></div>';
  }

  var MEMBER_TABS = [['all', 'All members'], ['designer', 'Visual audit'], ['ui', 'UI audit']];

  // Pending / approved counts per approver, from the requests list (admins receive every request).
  function approverStats(email) {
    var e = String(email || '').toLowerCase(), st = { pending: 0, approved: 0 };
    (wf.requests || []).forEach(function (r) {
      [['assignedDesigner', 'designerDecision'], ['assignedUI', 'uiDecision']].forEach(function (p) {
        if (String(r[p[0]] || '').toLowerCase() !== e) return;
        if (r[p[1]] === 'approved') st.approved++;
        else if (!r[p[1]] && r.status === 'pending') st.pending++;
      });
    });
    return st;
  }

  function roleName(key) {
    var r = (wf.roles || []).filter(function (x) { return x.key === key; })[0];
    return r ? r.name : (key || '—');
  }
  function approverPill(m) {
    var a = isExpiredMember(m) ? '' : approverOf(m);
    return a ? '<span class="vf-pill-tag vf-approver-' + a + '">' + AUDIT[a] + '</span>' : '<span class="vf-msg">None</span>';
  }

  function renderMembers() {
    var q = ($('#wfMemberFilter').val() || '').trim().toLowerCase(), tab = wf.memberTab || 'all';
    var inTab = function (m) { return tab === 'all' || (!isExpiredMember(m) && approverOf(m) === tab); };
    $('#wfMemberTabs').html(MEMBER_TABS.map(function (t) {
      var n = (wf.members || []).filter(function (m) { return t[0] === 'all' || (!isExpiredMember(m) && approverOf(m) === t[0]); }).length;
      return '<button type="button" class="vf-tab' + (t[0] === tab ? ' active' : '') + '" data-vf-tab="' + t[0] + '">' + esc(t[1]) + ' <span class="vf-count">' + n + '</span></button>';
    }).join(''));
    var list = (wf.members || []).filter(function (m) { return inTab(m) && (!q || (m.userName + ' ' + m.userEmail).toLowerCase().indexOf(q) !== -1); });
    var approvers = tab !== 'all';
    $('#wfMembersList').html(list.length ? '<table class="vf-table"><thead><tr><th>Members</th><th>Role</th><th>Approver</th>' +
      (approvers ? '<th>Waiting for approval</th><th>Approved</th>' : '<th>Added On</th><th>Access Expires</th>') + '<th></th></tr></thead><tbody>' +
      list.map(function (m) {
        var you = String(m.userEmail).toLowerCase() === String(wf.email || '').toLowerCase();
        var st = approvers ? approverStats(m.userEmail) : null;
        return '<tr><td><div class="vf-person">' + avatarHtml(m.userAvatar, m.userName || m.userEmail) +
          '<div><b>' + esc(m.userName || m.userEmail) + '</b>' + (you ? ' <span class="vf-you">You</span>' : '') +
          '<div class="vf-msg">' + esc(m.userEmail) + '</div></div></div></td>' +
          '<td title="' + esc(roleHint(m.memberType)) + '">' + esc(roleName(m.memberType)) + '</td><td>' + approverPill(m) + '</td>' +
          (approvers
            ? '<td>' + (st.pending ? '<span class="vf-pill vf-pill-pending">' + st.pending + ' waiting</span>' : '<span class="vf-msg">none</span>') + '</td><td>' + st.approved + '</td>'
            : '<td>' + esc(fmtAdded(m.CREATEDTIME)) + '</td><td>' + fmtExpiry(m.expiresAt) + '</td>') +
          '<td class="vf-row-actions"><button class="btn btn-ghost btn-sm vf-pill" data-vf-member-edit="' + esc(m.ROWID) + '">Edit</button>' +
          '<button class="btn btn-ghost btn-sm vf-pill" data-vf-member-del="' + esc(m.ROWID) + '" style="color:var(--danger)">Remove</button></td></tr>';
      }).join('') + '</tbody></table>'
      : '<div class="vf-empty">' + (q ? 'No members match your search.' : approvers ? 'No ' + AUDIT[tab] + ' approvers yet. Add or edit a member and set Approver.' : 'No members yet. Click Add Member to start.') + '</div>');
  }

  $(document).on('click', '[data-vf-tab]', function () { wf.memberTab = $(this).data('vf-tab'); renderMembers(); });

  // ── Roles & menu access: role list on the left, grouped switches for the selected role on the right ──
  function menuGroups() {
    var groups = [];
    (wf.menuCatalog || []).forEach(function (m) {
      var g = groups.filter(function (x) { return x.name === m.group; })[0];
      if (!g) { g = { name: m.group, items: [] }; groups.push(g); }
      g.items.push(m);
    });
    return groups;
  }

  function menuSwitches(selected, attr, disabled) {
    return menuGroups().map(function (g) {
      return '<div class="vf-menu-group"><div class="vf-menu-group-title">' + esc(g.name) + '</div>' + g.items.map(function (m) {
        return '<label class="vf-switch-row"><span>' + esc(m.label) + '</span>' +
          '<input type="checkbox" class="vf-switch" ' + attr + ' value="' + esc(m.key) + '"' +
          (selected.indexOf(m.key) !== -1 ? ' checked' : '') + (disabled ? ' disabled' : '') + '></label>';
      }).join('') + '</div>';
    }).join('');
  }

  /** Values of the switched-on menu toggles inside a container. */
  function checkedVals($box) {
    return $box.find('input:checked').map(function () { return this.value; }).get();
  }

  function selectedRole() { return (wf.roles || []).filter(function (x) { return x.key === wf.roleSel; })[0]; }

  function renderRoles() {
    var roles = wf.roles || [];
    if (!roles.some(function (r) { return r.key === wf.roleSel; })) wf.roleSel = roles.length ? roles[0].key : null;
    $('#wfRoleList').html(roles.map(function (r) {
      var used = (wf.members || []).filter(function (m) { return m.memberType === r.key; }).length;
      return '<button type="button" class="vf-role-item' + (r.key === wf.roleSel ? ' active' : '') + '" data-vf-role-pick="' + esc(r.key) + '">' +
        '<span class="vf-role-name">' + esc(r.name) + '</span>' +
        '<span class="vf-msg">' + (r.key === 'user' ? 'No role assigned' : used + ' member' + (used === 1 ? '' : 's')) + (r.builtin ? '' : ' · Custom') + '</span></button>';
    }).join(''));
    var r = selectedRole();
    var warn = wf.rolesWarning ? '<div class="vf-modal-error">' + esc(wf.rolesWarning) + '</div>' : '';
    if (!r) { $('#wfRoleEditor').html(warn); return; }
    var menus = r.fixed ? (wf.menuCatalog || []).map(function (m) { return m.key; }) : r.menus;
    $('#wfRoleEditor').html(warn +
      '<div class="vf-editor-head"><div><h4>' + esc(r.name) + (r.builtin ? ' <span class="vf-pill-tag">Built-in</span>' : ' <span class="vf-pill-tag">Custom</span>') + '</h4>' +
        '<div class="vf-msg">' + esc(r.fixed ? 'Admin always has every menu, plus Members.' : r.key === 'user' ? 'Applies to signed-in users who have no member role.' : 'Choose the menus this role can open, then click Save changes.') + '</div></div>' +
        (r.builtin ? '' : '<div><button class="btn btn-ghost btn-sm vf-pill" data-vf-role-rename="' + esc(r.key) + '">Rename</button> ' +
          '<button class="btn btn-ghost btn-sm vf-pill" data-vf-role-del="' + esc(r.key) + '" style="color:var(--danger)">Delete role</button></div>') + '</div>' +
      (r.fixed ? '' : '<div class="vf-bulk"><button type="button" class="vf-link" data-vf-bulk="all">Select all</button><button type="button" class="vf-link" data-vf-bulk="none">Clear all</button></div>') +
      '<div class="vf-menu-grid" data-vf-role-menus="' + esc(r.key) + '">' + menuSwitches(menus, '', r.fixed) + '</div>' +
      (r.fixed ? '' : '<div class="vf-role-savebar"><span class="vf-msg" id="wfRoleDirty"></span>' +
        '<button type="button" class="btn btn-ghost btn-sm vf-pill" id="wfRoleDiscard" disabled>Discard</button>' +
        '<button type="button" class="btn btn-primary btn-sm vf-pill" id="wfRoleSave" disabled>Save changes</button></div>'));
  }

  function roleDirty() {
    var r = selectedRole(), $box = $('[data-vf-role-menus]');
    if (!r || r.fixed || !$box.length) return false;
    return checkedVals($box).slice().sort().join(',') !== (r.menus || []).slice().sort().join(',');
  }
  function refreshSaveBar() {
    var dirty = roleDirty();
    $('#wfRoleSave, #wfRoleDiscard').prop('disabled', !dirty);
    $('#wfRoleDirty').text(dirty ? 'Unsaved changes' : '');
  }
  $(document).on('click', '[data-vf-role-pick]', function () {
    if (roleDirty() && !window.confirm('Discard unsaved menu changes?')) return;
    wf.roleSel = $(this).data('vf-role-pick'); renderRoles();
  });

  // Toggles only mark the role as changed; Save changes writes every menu's true/false to the role's row.
  $(document).on('change', '[data-vf-role-menus] input', refreshSaveBar);
  $(document).on('click', '[data-vf-bulk]', function () {
    $('[data-vf-role-menus]').find('input:not(:disabled)').prop('checked', $(this).data('vf-bulk') === 'all');
    refreshSaveBar();
  });
  $(document).on('click', '#wfRoleDiscard', renderRoles);
  $(document).on('click', '#wfRoleSave', function () {
    var $box = $('[data-vf-role-menus]'), roleKey = $box.data('vf-role-menus'), menus = checkedVals($box);
    $('#wfRoleSave').prop('disabled', true).text('Saving…');
    api('PATCH', 'roles/' + encodeURIComponent(roleKey), { menus: menus })
      .then(function () {
        var r = selectedRole();
        if (r) r.menus = menus;
        SF.showToast('Menu access saved');
        loadMe(); // re-apply the sidebar if the signed-in user holds this role
      })
      .catch(fail)
      .then(function () { $('#wfRoleSave').text('Save changes'); refreshSaveBar(); });
  });
  $(document).on('click', '[data-vf-role-rename]', function () {
    var key = $(this).data('vf-role-rename'), r = (wf.roles || []).filter(function (x) { return x.key === key; })[0];
    var name = r && window.prompt('Role name', r.name);
    if (!name || !name.trim() || name.trim() === r.name) return;
    api('PATCH', 'roles/' + encodeURIComponent(key), { name: name.trim() }).then(function () { SF.showToast('Role renamed'); loadMembers(); }).catch(fail);
  });

  function loadMembers() {
    Promise.all([api('GET', 'members'), api('GET', 'roles'), api('GET', 'requests').catch(function () { return { requests: [] }; })]).then(function (res) {
      wf.members = res[0].members || [];
      wf.roles = res[1].roles || [];
      wf.menuCatalog = res[1].menus || [];
      wf.rolesWarning = res[1].warning || res[0].warning || '';
      wf.requests = res[2].requests || [];
      renderMembers();
      renderRoles();
    }).catch(function (e) { $('#wfMembersList').html('<div class="vf-empty">' + esc(e.message) + '</div>'); });
  }
  $(document).on('input', '#wfMemberFilter', renderMembers);

  // ── Add Member dialog ──
  function toLocalInput(iso) {
    var d = new Date(iso);
    if (!iso || isNaN(d.getTime())) return '';
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function updateHints() {
    $('#wfTypeHint').text(roleHint($('#wfMemberType').val()));
    $('#wfApproverHint').text(APPROVER_INFO[$('#wfMemberApprover').val()] || '');
  }
  function showPicked(avatar, name, email) {
    $('#wfUserPicked').html('<div class="vf-person">' + avatarHtml(avatar, name) +
      '<div><b>' + esc(name) + '</b><div class="vf-msg">' + esc(email) + '</div></div></div>');
  }

  // One dialog for both "Add Member" and "Edit Member" (wf.editing = the member being edited).
  function openMemberModal(member) {
    wf.editing = member || null; wf.picked = null;
    $('#wfMemberModalTitle').text(member ? 'Edit Member' : 'Add Member');
    $('#wfMemberAdd').text(member ? 'Save' : 'Add');
    $('#wfMemberType').html(roleOptions(member ? member.memberType : 'designer'));
    $('#wfMemberApprover').val(member ? (approverOf(member) || 'none') : 'none');
    $('#wfUserSearch').val('');
    wf.expiryOrig = member ? toLocalInput(member.expiresAt) : '';
    $('#wfMemberExpiry').val(wf.expiryOrig);
    $('#wfSearchRow').toggleClass('hidden', !!member);
    $('#wfUserPicked').empty(); $('#wfModalError').addClass('hidden');
    if (member) showPicked(member.userAvatar, member.userName || member.userEmail, member.userEmail);
    updateHints();
    $('#wfMemberModal').removeClass('hidden');
    if (member) return;
    showSearchHint(); // nothing is loaded until the admin types
    setTimeout(function () { $('#wfUserSearch').trigger('focus'); }, 30);
  }
  function openAddModal() { openMemberModal(null); }
  function closeAddModal() { $('#wfMemberModal').addClass('hidden'); }
  function modalError(msg) { $('#wfModalError').text(msg).toggleClass('hidden', !msg); }

  $(document).on('change', '#wfMemberType, #wfMemberApprover', updateHints);
  $(document).on('click', '[data-vf-member-edit]', function () {
    var id = String($(this).data('vf-member-edit'));
    openMemberModal((wf.members || []).filter(function (m) { return String(m.ROWID) === id; })[0] || null);
  });
  $(document).on('click', '#wfOpenAdd', openAddModal);
  $(document).on('click', '#wfModalClose, #wfModalCancel', closeAddModal);
  $(document).on('click', '#wfMemberModal', function (e) { if (e.target === this) closeAddModal(); });
  $(document).on('keydown', function (e) { if (e.key === 'Escape') closeAddModal(); });

  // User search over the Zoho org (People + Cliq directory); runs only once the admin types.
  var searchTimer = null;
  function showSearchHint() {
    $('#wfUserResults').removeClass('hidden').html('<div class="vf-result-note">Type at least 2 letters of a name or email to search Zoho employees</div>');
  }
  function searchUsers() {
    var q = $('#wfUserSearch').val().trim();
    if (q.length < 2) { showSearchHint(); return; }
    $('#wfUserResults').removeClass('hidden').html('<div class="vf-result-note">Searching Zoho users…</div>');
    api('GET', 'org-users?q=' + encodeURIComponent(q)).then(function (r) {
      var $box = $('#wfUserResults').removeClass('hidden');
      $box.html((r.warning ? '<div class="vf-result-note">' + esc(r.warning) + '</div>' : '') +
        (r.users.length ? r.users.map(function (u) {
          return '<div class="vf-result" data-email="' + esc(u.email) + '" data-name="' + esc(u.name) + '" data-avatar="' + esc(u.avatar || '') + '">' +
            avatarHtml(u.avatar, u.name) + '<div><b>' + esc(u.name) + '</b><div class="vf-msg">' + esc(u.email) +
            (u.department || u.designation ? ' · ' + esc([u.designation, u.department].filter(Boolean).join(', ')) : '') + '</div></div></div>';
        }).join('') : '<div class="vf-result-note vf-notfound">User not found for "' + esc(q) + '"</div>') +
        (/^\S+@\S+\.\S+$/.test(q) && !r.users.some(function (u) { return u.email.toLowerCase() === q.toLowerCase(); })
          ? '<div class="vf-result" data-email="' + esc(q) + '" data-name="' + esc(q.split('@')[0]) + '" data-avatar="">' + avatarHtml('', q) +
            '<div><b>Add "' + esc(q) + '"</b><div class="vf-msg">Use this email even if it is not in the list</div></div></div>' : '') +
        '<div class="vf-result-note">' + r.users.length + ' shown (' + esc(r.source) + ')</div>');
    }).catch(function (e) { $('#wfUserResults').removeClass('hidden').html('<div class="vf-result-note vf-notfound">' + esc(e.message) + '</div>'); });
  }
  $(document).on('input focus', '#wfUserSearch', function () {
    clearTimeout(searchTimer); searchTimer = setTimeout(searchUsers, 450);
  });
  $(document).on('click', '.vf-result', function () {
    wf.picked = { email: $(this).data('email'), name: $(this).data('name'), avatar: $(this).data('avatar') };
    showPicked(wf.picked.avatar, wf.picked.name, wf.picked.email);
    $('#wfUserSearch').val('');
    $('#wfUserResults').addClass('hidden'); modalError('');
  });
  $(document).on('click', function (e) { if (!$(e.target).closest('.vf-search').length) $('#wfUserResults').addClass('hidden'); });

  $(document).on('click', '#wfMemberAdd', function () {
    var exp = $('#wfMemberExpiry').val();
    var body = { memberType: $('#wfMemberType').val(), approverType: $('#wfMemberApprover').val() };
    if (wf.editing) {
      if (exp !== wf.expiryOrig) body.expiresAt = exp ? new Date(exp).toISOString() : ''; // untouched expiry is not re-validated
      api('PATCH', 'members/' + encodeURIComponent(wf.editing.ROWID), body)
        .then(function () { SF.showToast('Member updated'); closeAddModal(); loadMembers(); }).catch(function (e) { modalError(e.message); });
      return;
    }
    if (!wf.picked) { modalError('Search and select a user first'); return; }
    body.userEmail = wf.picked.email; body.userName = wf.picked.name; body.userAvatar = wf.picked.avatar || '';
    body.expiresAt = exp ? new Date(exp).toISOString() : '';
    api('POST', 'members', body)
      .then(function () { SF.showToast('Member added'); closeAddModal(); loadMembers(); }).catch(function (e) { modalError(e.message); });
  });

  // ── Add Role dialog + delete ──
  function roleModalHtml() {
    return '<div class="vf-modal-overlay hidden" id="wfRoleModal"><div class="vf-modal vf-modal-wide" role="dialog" aria-label="Add Role">' +
      '<div class="vf-modal-head"><h3>Add Role</h3><button type="button" class="vf-modal-x" id="wfRoleClose" aria-label="Close">×</button></div>' +
      '<input id="wfRoleName" class="vf-input" type="text" maxlength="40" placeholder="Role name, e.g. Icon Reviewer">' +
      '<div class="vf-modal-label">Menus this role can open</div>' +
      '<div class="vf-menu-grid vf-menu-grid-modal" id="wfNewRoleMenus"></div>' +
      '<div class="vf-modal-error hidden" id="wfRoleError"></div>' +
      '<div class="vf-modal-foot"><button class="btn btn-primary btn-sm vf-pill" id="wfRoleAdd" type="button">Add</button>' +
        '<button class="btn btn-ghost btn-sm vf-pill" id="wfRoleCancel" type="button">Cancel</button></div></div></div>';
  }
  $(document).on('click', '#wfOpenRole', function () {
    $('#wfRoleName').val(''); $('#wfRoleError').addClass('hidden');
    $('#wfNewRoleMenus').html(menuSwitches([], 'data-new-role'));
    $('#wfRoleModal').removeClass('hidden');
    setTimeout(function () { $('#wfRoleName').trigger('focus'); }, 30);
  });
  $(document).on('click', '#wfRoleClose, #wfRoleCancel', function () { $('#wfRoleModal').addClass('hidden'); });
  $(document).on('click', '#wfRoleModal', function (e) { if (e.target === this) $(this).addClass('hidden'); });
  $(document).on('click', '#wfRoleAdd', function () {
    var name = $('#wfRoleName').val().trim();
    if (!name) { $('#wfRoleError').text('Enter a role name').removeClass('hidden'); return; }
    api('POST', 'roles', { name: name, menus: checkedVals($('#wfNewRoleMenus')) })
      .then(function (r) { wf.roleSel = r.role.key; $('#wfRoleModal').addClass('hidden'); SF.showToast('Role added'); loadMembers(); })
      .catch(function (e) { $('#wfRoleError').text(e.message).removeClass('hidden'); });
  });
  $(document).on('click', '[data-vf-role-del]', function () {
    if (!window.confirm('Delete this role?')) return;
    api('DELETE', 'roles/' + encodeURIComponent($(this).data('vf-role-del'))).then(function () { wf.roleSel = null; loadMembers(); }).catch(fail);
  });

  $(document).on('click', '[data-vf-member-del]', function () {
    api('DELETE', 'members/' + $(this).data('vf-member-del')).then(loadMembers).catch(fail);
  });

  // ── page switching / init ────────────────────────────────────────────────
  var origSwitch = SF.switchPage;
  SF.switchPage = function (page) {
    if (!pageAllowed(page)) { // role-based menu restriction
      var fallback = firstAllowedPage();
      SF.showToast('Your role cannot open this menu');
      if (!fallback || fallback === page) return;
      page = fallback;
    }
    $('#wfRequestsPage, #wfMembersPage').addClass('hidden');
    $('#wfRequestsBtn, #wfMembersBtn').removeClass('active');
    if (page !== 'wfrequests' && page !== 'wfmembers') {
      origSwitch(page);
      if (page === 'requesticon') { loadMe(); renderRequestForm(); }
      if (page === 'iconlibrary') loadStatuses();
      return;
    }
    origSwitch('mostused'); // reuse its page reset, then swap in ours
    $('#mostUsedPage').addClass('hidden');
    $('#mostUsedBtn').removeClass('active');
    SF.state.page = page;
    try { localStorage.setItem('sf_active_page', page); } catch (e) {}
    var members = page === 'wfmembers';
    $(members ? '#wfMembersPage' : '#wfRequestsPage').removeClass('hidden');
    $(members ? '#wfMembersBtn' : '#wfRequestsBtn').addClass('active');
    $('#pageTitle').text(members ? 'Members' : 'Icon Requests');
    $('#pageBreadcrumb').text(members ? 'Admin' : 'Verification');
    loadMe().then(function () { if (members) loadMembers(); else loadRequests(); });
  };

  function navBtn(id, page, label, path) {
    return '<button class="sidebar-link" data-page="' + page + '" id="' + id + '">' +
      '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' + path + '</svg><span>' + label + '</span></button>';
  }

  $(function () {
    Promise.all(window._componentPromises || []).then(function () {
      $('.main').append(requestsPageHtml() + membersPageHtml());
      $('body').append(memberModalHtml() + roleModalHtml());
      $('#requestIconNavBtn').after(
        navBtn('wfRequestsBtn', 'wfrequests', 'Icon Requests', '<polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>') +
        navBtn('wfMembersBtn', 'wfmembers', 'Members', '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>'));
      $('#wfMembersBtn').addClass('hidden');
      $('#wfRequestsBtn, #wfMembersBtn').on('click', function () { SF.switchPage($(this).data('page')); });
      loadStatuses();
      loadMe().then(function () {
        // app.js restored the last page before our pages and the role's menus were known.
        var last = null;
        try { last = localStorage.getItem('sf_active_page'); } catch (e) {}
        var page = last === 'wfrequests' || last === 'wfmembers' ? last : SF.state.page;
        var link = null;
        try { link = sessionStorage.getItem('sf_deeplink_request'); } catch (e) {}
        if (link && wf.role) { // signed in: open the request from the mail
          try { sessionStorage.removeItem('sf_deeplink_request'); } catch (e) {}
          wf.openId = link;
          SF.switchPage('wfrequests');
          return;
        }
        if (!pageAllowed(page) || page === 'wfrequests' || page === 'wfmembers') SF.switchPage(page);
      });
    });
  });

})(window.SpriteForge, jQuery);
