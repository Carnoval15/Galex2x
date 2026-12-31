// Runs before the stylesheet so the saved theme and language are applied on
// first paint. Kept in its own file because MV3 extension pages do not allow
// inline code.
(function () {
  var theme = null;
  var lang = 'fa';
  try {
    theme = localStorage.getItem('galex-theme');
    var savedLang = localStorage.getItem('galex-lang');
    if (savedLang === 'fa' || savedLang === 'en') lang = savedLang;
  } catch (e) {
    /* storage can be unavailable */
  }
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
  document.documentElement.lang = lang;
  document.documentElement.dir = lang === 'en' ? 'ltr' : 'rtl';
  document.documentElement.dataset.lang = lang;
  var prefix = lang === 'en' ? 'Error: ' : 'خطا: ';
  window.addEventListener('error', function (e) {
    var d = document.createElement('div');
    d.className = 'fatal';
    d.textContent = prefix + (e.message || e.type);
    if (document.body) document.body.appendChild(d);
  });
})();
