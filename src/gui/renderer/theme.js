(function () {
  var preference = 'system'
  try {
    preference = (window.blasto && window.blasto.themePreference) || localStorage.getItem('blasto.theme_preference') || 'system'
  } catch (error) {}
  if (preference !== 'light' && preference !== 'dark') preference = 'system'
  document.documentElement.setAttribute('data-theme', preference)
})()
