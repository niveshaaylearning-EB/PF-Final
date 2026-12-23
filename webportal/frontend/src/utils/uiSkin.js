// [v2] When the main app's "New look" opens this dashboard it adds
// ?ui=v2 to the URL; remember it for this tab (in-page navigation drops the
// query) and put class "v2" on <html> so v2skin.css applies. Without it,
// nothing changes.

// Side-effect free check, safe at module-evaluation time (before initUiSkin runs).
export function uiSkinOn() {
  try {
    const q = new URLSearchParams(window.location.search).get('ui');
    if (q === 'v2') return true;
    if (q === 'classic') return false;
    return sessionStorage.getItem('nia_wp_ui') === 'v2';
  } catch { return false; }
}

export function initUiSkin() {
  const on = uiSkinOn();
  try {
    if (on) sessionStorage.setItem('nia_wp_ui', 'v2');
    else sessionStorage.removeItem('nia_wp_ui');
  } catch { /* ignore */ }
  document.documentElement.classList.toggle('v2', on);
}

// Competitor Analysis / Multi-Compare palette in the new look (same keys as
// CompetitorAnalysisPage's PALETTES). Only colours change.
export const V2_COMP_PALETTES = {
  light: {
    pageBg: '#F5F5F7', cardBg: '#FFFFFF', border: '#E5E5EA', borderSoft: '#E5E5EA',
    heading: '#1D1D1F', text: '#1D1D1F', muted: '#515154', mutedLight: '#86868B',
    gold: '#B5650D', rowA: '#FFFFFF', rowB: '#FAFAFC', headerRow: '#F5F5F7',
    rowDivider: '#F0F0F3', inputBg: '#FFFFFF', inputText: '#1D1D1F',
  },
  dark: {
    pageBg: '#0E0F12', cardBg: '#17181C', border: '#2A2B31', borderSoft: '#2A2B31',
    heading: '#F2F2F5', text: '#F2F2F5', muted: '#C1C1C8', mutedLight: '#8A8A93',
    gold: '#F0A94A', rowA: '#17181C', rowB: '#1B1C21', headerRow: '#1B1C21',
    rowDivider: '#212227', inputBg: '#17181C', inputText: '#F2F2F5',
  },
};
export const V2_OURS = '#3157D5';
export const V2_THEIRS = '#D08A1E';
