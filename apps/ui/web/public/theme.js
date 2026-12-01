// Applied before the first paint: the stored choice, else the system preference.
(function () {
  var stored = null;
  try { stored = localStorage.getItem('jt-sync-theme'); } catch (e) {}
  var dark = stored ? stored === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches;
  document.documentElement.classList.toggle('dark', dark);
})();
