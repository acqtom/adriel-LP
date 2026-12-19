/* Outside portal, via our own /api/apply (which holds the key).
   - Remembers the first page of the session, with its full ?query string.
   - Sends one page visit per browser session (not on pages marked data-portal="landing-only").
   - phPortal.send() / .answered() are used by the application form. Those calls go out one at a time so they
     arrive in order; if the page is closing, whatever is still waiting goes out at once.
   Nothing here waits for an answer or can stop the page. */
(function () {
  var mem = {};
  function get(k) { try { return sessionStorage.getItem(k) || mem[k]; } catch (e) { return mem[k]; } }
  function set(k, v) { mem[k] = v; try { sessionStorage.setItem(k, v); } catch (e) {} }
  function rid() {
    var s = '';
    try { var a = crypto.getRandomValues(new Uint8Array(16)); for (var i = 0; i < a.length; i++) s += ('0' + a[i].toString(16)).slice(-2); }
    catch (e) { while (s.length < 24) s += Math.random().toString(36).slice(2); s = s.slice(0, 32); }
    return s;
  }
  function id(key) { var v = get(key); if (!v) { v = rid(); set(key, v); } return v; }
  function post(body) {
    try {
      return fetch('/api/apply', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
        .catch(function () {});
    } catch (e) { return Promise.resolve(); }
  }
  var queue = [], busy = false;
  function pump() {
    if (busy || !queue.length) return;
    busy = true;
    post(queue.shift()).then(function () { busy = false; pump(); });
  }
  function inOrder(body) { queue.push(body); pump(); }
  addEventListener('pagehide', function () { while (queue.length) post(queue.shift()); });

  var tag = document.currentScript;
  if (!get('ph_landing')) set('ph_landing', location.href);

  window.phPortal = {
    send: function (event, d) {
      inOrder({ id: id('ph_portal_app'), event: event, email: d.email || '', name: d.name || '', phone: d.phone || '',
        answers: d.answers || {}, page: get('ph_landing') });
    },
    /* d.answers: [{ q, a }, ...], every question answered so far */
    answered: function (d) {
      inOrder({ id: id('ph_portal_app'), event: 'answered', answers: d.answers, email: d.email, name: d.name, phone: d.phone });
    }
  };

  var own = false;
  try { own = localStorage.getItem('ph_no_track') === '1'; } catch (e) {}
  if (own || navigator.webdriver || get('ph_portal_visited') || (tag && tag.getAttribute('data-portal') === 'landing-only')) return;
  set('ph_portal_visited', '1');
  var params = {};
  try { new URLSearchParams(location.search).forEach(function (v, k) { params[k] = v; }); } catch (e) {}
  post({ id: id('ph_portal_visit'), event: 'visit', page: location.href, params: params });
})();
