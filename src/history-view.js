import { getPieceSvg } from './pieces.js';

let thumbnailId = 0;
const SVG_NS = 'http://www.w3.org/2000/svg';
const icon = path => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;

export function createBoardThumbnail(document, session) {
  const board = session.finalBoard();
  const last = session.moves.at(-1);
  const prefix = `history-piece-${++thumbnailId}-`;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 800 800');
  svg.setAttribute('class', 'history-board');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `الوضعية الأخيرة لمباراة ${session.title}`);
  svg.setAttribute('data-fen', board.fen());
  board.board().forEach((row, rank) => row.forEach((piece, file) => {
    const square = `${'abcdefgh'[file]}${8 - rank}`;
    const group = document.createElementNS(SVG_NS, 'g');
    group.setAttribute('data-square', square);
    const rect = document.createElementNS(SVG_NS, 'rect');
    rect.setAttribute('x', String(file * 100)); rect.setAttribute('y', String(rank * 100));
    rect.setAttribute('width', '100'); rect.setAttribute('height', '100');
    rect.setAttribute('fill', last && [last.from, last.to].includes(square)
      ? ((rank + file) % 2 ? '#b5ac87' : '#d9d0aa') : ((rank + file) % 2 ? '#929b96' : '#d7dcd8'));
    group.appendChild(rect);
    if (piece) {
      const drawing = document.createElementNS(SVG_NS, 'svg');
      drawing.setAttribute('x', String(file * 100 + 3)); drawing.setAttribute('y', String(rank * 100 + 3));
      drawing.setAttribute('width', '94'); drawing.setAttribute('height', '94');
      drawing.setAttribute('viewBox', '0 0 100 100'); drawing.setAttribute('data-piece', piece.color + piece.type);
      drawing.innerHTML = getPieceSvg(piece.color, piece.type).replaceAll('piece-shade-', prefix);
      group.appendChild(drawing);
    }
    svg.appendChild(group);
  }));
  return svg;
}

export function createHistoryCard(document, { session, analysis = null, selected = false,
  busy = false, renameDisabled = false, onOpen, onDownload, onRename, onDelete }) {
  const make = (tag, className, text) => {
    const element = document.createElement(tag);
    element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const card = make('article', 'recording-history-card' + (selected ? ' is-current' : ''));
  card.dataset.recordingId = session.id;
  card.appendChild(createBoardThumbnail(document, session));
  const content = make('div', 'history-content');
  const title = make('h4', 'history-game-title', session.title);
  const form = make('form', 'history-name-form'); form.hidden = true;
  const input = make('input', 'history-name-input');
  input.value = session.title; input.maxLength = 120;
  input.setAttribute('aria-label', 'اسم المباراة الجديد');
  const save = make('button', 'history-icon-button', ''); save.type = 'submit';
  save.setAttribute('aria-label', 'حفظ اسم المباراة'); save.title = 'حفظ';
  save.innerHTML = icon('m5 12 4 4L19 6');
  const cancel = make('button', 'history-icon-button', ''); cancel.type = 'button';
  cancel.setAttribute('aria-label', 'إلغاء تعديل الاسم'); cancel.title = 'إلغاء';
  cancel.innerHTML = icon('m6 6 12 12M18 6 6 18');
  form.append(input, save, cancel);
  const error = make('p', 'manual-error history-name-error'); error.setAttribute('role', 'alert');
  const edit = make('button', 'history-icon-button history-edit'); edit.type = 'button';
  edit.disabled = renameDisabled;
  edit.setAttribute('aria-label', `تعديل اسم ${session.title}`); edit.title = 'تعديل اسم المباراة';
  edit.innerHTML = icon('m16 3 5 5M4 20l4-1L21 6l-4-4L4 15z');
  const closeEditor = () => { form.hidden = true; title.hidden = false; edit.hidden = false; error.textContent = ''; edit.focus?.(); };
  edit.addEventListener('click', () => {
    input.value = session.title; form.hidden = false; title.hidden = true; edit.hidden = true;
    input.focus?.(); input.select?.();
  });
  cancel.addEventListener('click', closeEditor);
  input.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeEditor(); }
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    try {
      const name = onRename(input.value);
      title.textContent = name || session.title;
      edit.setAttribute('aria-label', `تعديل اسم ${title.textContent}`);
      card.querySelector('.history-board').setAttribute('aria-label', `الوضعية الأخيرة لمباراة ${title.textContent}`);
      closeEditor();
    } catch { error.textContent = 'تعذر حفظ الاسم. حاول مرة أخرى.'; }
  });
  const players = make('div', 'history-players');
  for (const [color, name] of [['white', session.white], ['black', session.black]]) {
    const player = make('span', `history-player history-player-${color}`);
    player.title = `${color === 'white' ? 'الأبيض' : 'الأسود'}: ${name}`;
    player.appendChild(make('bdi', '', name)); players.appendChild(player);
  }
  const facts = make('div', 'history-facts');
  const date = make('time', '', session.date.replaceAll('.', '/'));
  date.setAttribute('datetime', session.date.replaceAll('.', '-'));
  const result = make('span', `history-result${session.finished ? ' is-finished' : ''}`,
    session.finished ? session.result === '1/2-1/2' ? '½–½' : session.result === '*' ? 'دون نتيجة' : session.result : 'قيد التسجيل');
  result.dir = session.finished && session.result !== '*' ? 'ltr' : 'rtl';
  facts.append(date, make('span', '', `${session.moves.length} نقلة`), result);
  const accuracy = make('div', 'history-accuracy');
  if (analysis) {
    const format = score => Number.isFinite(score) ? `${score.toFixed(1)}%` : '—';
    accuracy.textContent = `الدقة: الأبيض ${format(analysis.white)} · الأسود ${format(analysis.black)}`;
  } else accuracy.textContent = session.finished ? 'جاهزة للتحليل' : 'تُحفظ النقلات تلقائيًا';
  const actions = make('div', 'history-card-actions');
  const open = make('button', 'btn btn-secondary', session.finished ? 'فتح التحليل' : 'متابعة');
  open.type = 'button'; open.disabled = busy; open.addEventListener('click', onOpen);
  const download = make('button', 'btn btn-secondary', 'PGN ↓');
  download.type = 'button'; download.disabled = !session.moves.length;
  download.setAttribute('aria-label', `تنزيل PGN لمباراة ${session.title}`);
  download.addEventListener('click', onDownload);
  actions.append(open, download);
  content.append(title, form, error, players, facts, accuracy, actions);
  const cornerTools = make('div', 'history-card-tools');
  cornerTools.appendChild(edit);
  if (typeof onDelete === 'function') {
    const del = make('button', 'history-icon-button history-delete');
    del.type = 'button';
    del.disabled = busy;
    del.setAttribute('aria-label', `حذف مباراة ${session.title}`);
    del.title = 'حذف المباراة';
    del.innerHTML = icon('M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7');
    del.addEventListener('click', () => onDelete(session.id));
    cornerTools.appendChild(del);
  }
  card.append(content, cornerTools);
  return card;
}
