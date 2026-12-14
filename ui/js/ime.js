// 変換候補の選択・確定・取消を、画面のショートカットや入力欄の送信と区別する。
// document のキャプチャ処理より先に判定し、IME の既定動作は妨げない。
window.addEventListener('keydown', event => {
  if (event.isComposing && event.target.matches?.('input, textarea')) {
    event.stopPropagation();
  }
}, true);
