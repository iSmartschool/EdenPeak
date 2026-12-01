/* iSmartSchool – hand-over to a new address
   ------------------------------------------------------------------------
   Does nothing unless config.js has movedTo set (the build sets it from the
   MOVED_TO_URL variable on the OLD copy only).

   Saved screens and unsent changes live in this browser under the OLD
   address and cannot be carried to a new one. So this copy:
     1. shows a banner naming the new address;
     2. while anything on this device is still waiting to be sent (any user,
        including failed items that need someone to look at them), keeps the
        app working here so it can be sent or sorted out in Sync;
     3. once nothing is waiting and the device is online, opens the new
        address automatically.
   ------------------------------------------------------------------------ */
(function () {
  'use strict';
  var cfg = window.ISS_CONFIG || {};
  var target = String(cfg.movedTo || '').trim();
  if (!target || window.ISS_FRAMED) return;
  var dest;
  try { dest = new URL(target); } catch (e) { return; }
  if (dest.protocol !== 'https:' || dest.origin === location.origin) return;

  var bar = document.createElement('div');
  bar.setAttribute('role', 'status');
  bar.style.cssText = 'position:fixed;left:0;right:0;top:0;z-index:100000;padding:10px 16px;font:600 14px/1.4 system-ui,sans-serif;' +
    'background:#ffc107;color:#1a1a1a;text-align:center;box-shadow:0 2px 8px rgba(0,0,0,.3);';
  var text = document.createElement('span');
  var link = document.createElement('a');
  link.href = dest.href; link.textContent = dest.host; link.rel = 'noopener';
  link.style.cssText = 'color:#1a1a1a;text-decoration:underline;font-weight:800;';
  bar.appendChild(text);

  function say(msg, withLink) {
    text.textContent = msg + ' ';
    if (withLink) text.appendChild(link);
  }
  function show() {
    if (!bar.parentNode && document.body) { document.body.appendChild(bar); document.body.style.paddingTop = bar.offsetHeight + 'px'; }
  }

  var moving = false;
  function check() {
    if (moving) return;
    var api = window.ISSApi;
    var count = api && api.deviceOutboxCount ? api.deviceOutboxCount() : Promise.resolve(0);
    count.then(function (n) {
      show();
      if (n > 0) {
        say('iSmartSchool has moved. This device still has ' + n + ' change' + (n === 1 ? '' : 's') +
            ' not yet sent to the school server. Stay online and signed in here (the person who made ' + (n === 1 ? 'it' : 'them') + ' may need to sign in), ' +
            'or open “Sync & offline data” to fix any that failed. You will be moved automatically when nothing is left. New address:', true);
        return;
      }
      if (!navigator.onLine) { say('iSmartSchool has moved. Connect to the internet to open the new address:', true); return; }
      moving = true;
      say('iSmartSchool has moved. Opening the new address…', true);
      setTimeout(function () { location.replace(dest.href); }, 2500);
    }).catch(function () { show(); say('iSmartSchool has moved to', true); });
  }

  function start() {
    check();
    setInterval(check, 15000);
    window.addEventListener('online', check);
    if (window.ISSApi && window.ISSApi.on) window.ISSApi.on('status', function () { setTimeout(check, 500); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
