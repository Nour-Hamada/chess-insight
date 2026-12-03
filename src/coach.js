import { Chess } from 'chess.js';

const PIECE_DEF = { p: 'البيدق', n: 'الحصان', b: 'الفيل', r: 'الرخ', q: 'الوزير', k: 'الملك' };
const PIECE_ACC = { p: 'بيدقاً', n: 'حصاناً', b: 'فيلاً', r: 'رخاً', q: 'وزيراً', k: 'الملك' };
const PIECE_VAL = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

const WEAK_CATEGORIES = new Set(['inaccuracy', 'mistake', 'miss', 'blunder']);

const CATEGORY_AR = {
  brilliant: { label: 'عبقرية', icon: '!!', color: '#21bcc7' },
  great: { label: 'رائعة', icon: '!', color: '#5b8bb0' },
  book: { label: 'افتتاحية', icon: '📖', color: '#d5a47e' },
  best: { label: 'الأفضل', icon: '★', color: '#81b64c' },
  excellent: { label: 'ممتازة', icon: '👍', color: '#96bc76' },
  good: { label: 'جيدة', icon: '✓', color: '#86b59b' },
  inaccuracy: { label: 'عدم دقة', icon: '?!', color: '#f7c631' },
  mistake: { label: 'خطأ', icon: '?', color: '#ffa459' },
  miss: { label: 'إضاعة فرصة', icon: '✖', color: '#fa7069' },
  blunder: { label: 'هفوة فادحة', icon: '??', color: '#fa412d' },
};

export function isWeakCategory(category) {
  return WEAK_CATEGORIES.has(category);
}

export function formatEvalScore(evaluation) {
  if (!evaluation || !Number.isFinite(evaluation.cpWhite)) return null;
  const cp = evaluation.cpWhite;
  if (Math.abs(cp) >= 9000) {
    const dist = Math.round((10000 - Math.abs(cp)) / 50);
    if (dist <= 0) return cp > 0 ? '1-0' : '0-1';
    return `${cp > 0 ? '+' : '-'}M${dist}`;
  }
  const val = (Math.abs(cp) / 100).toFixed(1);
  return cp > 0 ? `+${val}` : (cp < 0 ? `-${val}` : '0.0');
}

function mateDistanceFor(evaluation, sideColor) {
  if (!evaluation || !Number.isFinite(evaluation.cpWhite)) return null;
  const moverSign = sideColor === 'w' ? 1 : -1;
  const signed = evaluation.cpWhite * moverSign;
  if (signed < 9000) return null;
  return Math.max(1, Math.round((10000 - signed) / 50));
}

function formatArabicMatePlies(n) {
  if (n <= 1) return 'نقلة واحدة';
  if (n === 2) return 'نقلتين';
  if (n <= 10) return `${n} نقلات`;
  return `${n} نقلة`;
}

function materialScore(board, color) {
  let score = 0;
  for (const row of board.board()) {
    for (const cell of row) {
      if (!cell) continue;
      const v = PIECE_VAL[cell.type] || 0;
      score += cell.color === color ? v : -v;
    }
  }
  return score;
}

/**
 * Convert a Stockfish UCI PV array starting at `startFen` into playable board steps.
 */
export function pvToLineSteps(startFen, uciMoves, maxPlies = 6) {
  if (!startFen || !Array.isArray(uciMoves) || !uciMoves.length) return null;
  let board;
  try {
    board = new Chess(startFen);
  } catch {
    return null;
  }
  const steps = [];
  for (const rawUci of uciMoves.slice(0, maxPlies)) {
    if (typeof rawUci !== 'string' || !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(rawUci)) break;
    const fenBefore = board.fen();
    const moveNumber = Number(fenBefore.split(' ')[5]) || 1;
    let played;
    try {
      played = board.move({
        from: rawUci.slice(0, 2),
        to: rawUci.slice(2, 4),
        promotion: rawUci[4] || undefined,
      });
    } catch {
      break;
    }
    if (!played) break;
    steps.push({
      uci: rawUci,
      san: played.san,
      from: played.from,
      to: played.to,
      color: played.color,
      piece: played.piece,
      captured: played.captured || null,
      promotion: played.promotion || null,
      fenBefore,
      fenAfter: board.fen(),
      moveNumber,
      isCheck: board.inCheck(),
      isCheckmate: board.isCheckmate(),
    });
    if (board.isGameOver()) break;
  }
  if (!steps.length) return null;

  const tokens = steps.map((s, idx) => {
    if (s.color === 'w') return `${s.moveNumber}. ${s.san}`;
    if (idx === 0) return `${s.moveNumber}... ${s.san}`;
    return s.san;
  });
  return {
    startFen,
    steps,
    text: tokens.join(' '),
  };
}

function detectDoubleAttack(fenAfterMove, movedSquare, attackerColor) {
  let board;
  try {
    board = new Chess(fenAfterMove);
  } catch {
    return 0;
  }
  const defenderColor = attackerColor === 'w' ? 'b' : 'w';
  // Force attacker's turn to inspect squares attacked from movedSquare via pseudo-captures or chess.js attackers
  let valuableTargets = 0;
  for (const row of board.board()) {
    for (const cell of row) {
      if (!cell || cell.color !== defenderColor) continue;
      if (cell.type !== 'k' && (PIECE_VAL[cell.type] || 0) < 3) continue;
      try {
        if (typeof board.attackers === 'function') {
          const att = board.attackers(cell.square, attackerColor);
          if (att.includes(movedSquare)) valuableTargets++;
        }
      } catch {}
    }
  }
  return valuableTargets;
}

function analyzeLineTactics(line, moverColor, movedToSquare = null) {
  if (!line?.steps?.length) return null;
  let startBoard;
  try {
    startBoard = new Chess(line.startFen);
  } catch {
    return null;
  }
  const baseMat = materialScore(startBoard, moverColor);
  let worstDelta = 0;
  let bestDelta = 0;
  let endDelta = 0;
  let biggestLost = null;
  let biggestWon = null;
  let opponentPromotes = false;
  let moverPromotes = false;
  let mateByOpponent = false;
  let mateByMover = false;

  const first = line.steps[0];
  const directCaptureMovedPiece = Boolean(
    movedToSquare && first.color !== moverColor && first.to === movedToSquare && first.captured
  );
  const opponentForks = first.color !== moverColor
    ? detectDoubleAttack(first.fenAfter, first.to, first.color) >= 2
    : false;

  for (const step of line.steps) {
    if (step.color !== moverColor) {
      if (step.captured && (!biggestLost || PIECE_VAL[step.captured] > PIECE_VAL[biggestLost])) {
        biggestLost = step.captured;
      }
      if (step.promotion) opponentPromotes = true;
      if (step.isCheckmate) mateByOpponent = true;
    } else {
      if (step.captured && (!biggestWon || PIECE_VAL[step.captured] > PIECE_VAL[biggestWon])) {
        biggestWon = step.captured;
      }
      if (step.promotion) moverPromotes = true;
      if (step.isCheckmate) mateByMover = true;
    }
    try {
      const b = new Chess(step.fenAfter);
      const delta = materialScore(b, moverColor) - baseMat;
      if (delta < worstDelta) worstDelta = delta;
      if (delta > bestDelta) bestDelta = delta;
      endDelta = delta;
    } catch {}
  }

  return {
    first,
    directCaptureMovedPiece,
    opponentForks,
    worstDelta,
    bestDelta,
    endDelta,
    biggestLost,
    biggestWon,
    opponentPromotes,
    moverPromotes,
    mateByOpponent,
    mateByMover,
  };
}

/**
 * Generate a detailed Arabic coach explanation + clickable proof lines for a played move.
 */
export function explainPlayedMove({ move, category, accuracy = null, bestEval = null, afterEval = null }) {
  if (!move) return null;
  const cat = CATEGORY_AR[category] || CATEGORY_AR.good;
  const weak = isWeakCategory(category);
  const moverColor = move.color;
  const oppColor = moverColor === 'w' ? 'b' : 'w';
  const pieceName = PIECE_DEF[move.piece] || 'القطعة';

  const afterUcis = afterEval?.pv?.length ? afterEval.pv : (afterEval?.best && afterEval.best !== '(none)' ? [afterEval.best] : []);
  const bestUcis = bestEval?.pv?.length ? bestEval.pv : (bestEval?.best && bestEval.best !== '(none)' ? [bestEval.best] : []);
  const playedUci = move.from + move.to + (move.promotion || '');

  const refutationLine = pvToLineSteps(move.after, afterUcis, 6);
  const hasDistinctBest = Boolean(bestUcis.length && bestUcis[0] !== playedUci);
  const bestLine = hasDistinctBest ? pvToLineSteps(move.before, bestUcis, 6) : null;

  const refTactics = analyzeLineTactics(refutationLine, moverColor, move.to);
  const bestTactics = analyzeLineTactics(bestLine, moverColor, null);

  const beforeText = formatEvalScore(bestEval);
  const afterText = formatEvalScore(afterEval);
  const evalShift = beforeText && afterText && beforeText !== afterText
    ? `تغيّر التقييم من ${beforeText} إلى ${afterText}`
    : null;

  const oppMate = mateDistanceFor(afterEval, oppColor);
  const missedMate = mateDistanceFor(bestEval, moverColor);
  const afterMoverMate = mateDistanceFor(afterEval, moverColor);
  const bestSan = bestLine?.steps[0]?.san || bestEval?.bestSan || null;
  const replySan = refutationLine?.steps[0]?.san || afterEval?.bestSan || null;

  let reason = '';

  if (weak) {
    const prefix = category === 'blunder'
      ? 'هذه النقلة هفوة فادحة لأنها'
      : category === 'mistake'
        ? 'هذه النقلة خاطئة لأنها'
        : category === 'miss'
          ? 'أضعت فرصة حاسمة في هذه النقلة؛'
          : 'هذه النقلة غير دقيقة لأنها';

    if (oppMate) {
      reason = `${prefix} تسمح للخصم بكش مات إجباري خلال ${formatArabicMatePlies(oppMate)}${replySan ? ` بدءاً بالنقلة ${replySan}` : ''}!`;
    } else if (missedMate && !afterMoverMate) {
      reason = `${category === 'miss' ? prefix : `${prefix} أهدرَت`} فرصة كش مات إجباري خلال ${formatArabicMatePlies(missedMate)}${bestSan ? ` كانت تبدأ بالنقلة ${bestSan}` : ''}.`;
    } else if (refTactics?.directCaptureMovedPiece && refTactics.endDelta <= -1) {
      const lossWord = Math.abs(refTactics.endDelta) >= 3
        ? `مما يكلّفك خسارة ${PIECE_DEF[move.piece]} (${Math.abs(refTactics.endDelta)} نقاط)`
        : 'مما يكلّفك خسارة مادية مباشرة';
      reason = `${prefix} تضع ${pieceName} في مربع مهدد (${move.to}) وتسمح للخصم بأخذه عبر ${replySan}، ${lossWord}.`;
    } else if (refTactics?.opponentPromotes) {
      reason = `${prefix} تسمح للخصم بالتقدم وترقية بيدقه${replySan ? ` بدءاً بالنقلة ${replySan}` : ''}.`;
    } else if (refTactics?.opponentForks && refTactics.endDelta <= -2) {
      reason = `${prefix} تفتح المجال للخصم لتنفيذ هجوم مزدوج (شوكة) عبر ${replySan}${refTactics.biggestLost ? ` يربح به ${PIECE_ACC[refTactics.biggestLost]}` : ''}.`;
    } else if (refTactics && refTactics.endDelta <= -2 && refTactics.biggestLost) {
      reason = `${prefix} تترك ${PIECE_DEF[refTactics.biggestLost]} عرضة للخسارة أمام رد الخصم القوي ${replySan || ''} (خسارة مادية قدرها ${Math.abs(refTactics.endDelta)} نقاط).`;
    } else if (refTactics && refTactics.endDelta === -1 && replySan) {
      reason = `${prefix} تسمح للخصم بكسب بيدق مجاني وإضعاف بنيتك عبر ${replySan}.`;
    } else if (category === 'miss' && bestSan && bestTactics?.bestDelta >= 2 && bestTactics.biggestWon) {
      reason = `أضعت ضربة تكتيكية قوية؛ النقلة ${bestSan} كانت تمنحك كسب ${PIECE_ACC[bestTactics.biggestWon]} وتفوّقاً واضحاً.`;
    } else if (bestSan && bestTactics?.moverPromotes) {
      reason = `${prefix} تتجاهل فرصة ترقية بيدقك التي كانت تبدأ بالنقلة ${bestSan}.`;
    } else {
      const replyPart = replySan ? ` تمنح الخصم رداً قوياً عبر ${replySan} وتفقِدك المبادرة في الموقف` : ' تضعف موقفك وتفقدك أفضلية مهمة';
      reason = `${prefix}${replyPart}.`;
    }

    if (bestSan && !reason.includes(bestSan)) {
      reason += ` الأفضل كان لعب ${bestSan}.`;
    }
  } else {
    if (category === 'book') {
      reason = `نقلة افتتاحية نظرية معتمدة (${move.san}) تحافظ على انتشار سليم للقطع.`;
    } else if (category === 'brilliant') {
      reason = `نقلة عبقرية! تضحية محسوبة بدقة تفتح هجوماً حاسماً وتصعّب الدفاع على الخصم.`;
    } else if (category === 'great') {
      reason = `نقلة رائعة وحاسمة! كانت الخيار الوحيد تقريباً للحفاظ على تفوّقك، بينما البدائل الأخرى أضعف بكثير.`;
    } else if (category === 'best') {
      reason = afterMoverMate
        ? `أفضل نقلة! تقود إلى كش مات إجباري خلال ${formatArabicMatePlies(afterMoverMate)}.`
        : `أفضل نقلة في هذه الوضعية بحسب Stockfish وتحافظ على أقصى ضغط ممكن.`;
    } else if (category === 'excellent') {
      reason = `نقلة ممتازة وقريبة جداً من اختيار المحرك الأول${bestSan ? ` (${bestSan})` : ''}.`;
    } else {
      reason = `نقلة جيدة ومنطقية تحافظ على تماسك الموقف${bestSan ? `، وإن كان المحرك يفضّل قليلاً ${bestSan}` : ''}.`;
    }
  }

  return {
    isWeak: weak,
    moveSan: move.san,
    category,
    badge: cat,
    accuracy,
    headline: `النقلة ${move.san} — ${cat.label}`,
    reason,
    evalShift,
    refutationLine: refutationLine ? {
      ...refutationLine,
      kind: 'refutation',
      buttonLabel: weak ? 'إثبات الخطأ (اللاين المتوقع)' : 'عرض استكمال اللاين المتوقع',
    } : null,
    bestLine: (weak && bestLine) ? {
      ...bestLine,
      kind: 'best',
      buttonLabel: `عرض البديل الأفضل (${bestLine.steps[0].san})`,
    } : null,
    returnTarget: weak ? 'before' : 'current',
  };
}

/**
 * Explain the current position before any move has been played (e.g. right after uploading a screenshot).
 */
export function explainCurrentPosition({ fen, evaluation }) {
  if (!fen || !evaluation) return null;
  const turn = fen.split(' ')[1] === 'b' ? 'b' : 'w';
  const turnAr = turn === 'w' ? 'الأبيض' : 'الأسود';
  const ucis = evaluation.pv?.length
    ? evaluation.pv
    : (evaluation.best && evaluation.best !== '(none)' ? [evaluation.best] : []);
  const expectedLine = pvToLineSteps(fen, ucis, 6);
  const bestSan = expectedLine?.steps[0]?.san || evaluation.bestSan || null;
  const scoreText = formatEvalScore(evaluation);

  if (!bestSan) return null;
  const mateMover = mateDistanceFor(evaluation, turn);
  const reason = mateMover
    ? `دور ${turnAr}: يوجد كش مات إجباري خلال ${formatArabicMatePlies(mateMover)} يبدأ بالنقلة ${bestSan}.`
    : `دور ${turnAr}: أقوى نقلة مقترحة الآن هي ${bestSan}${scoreText ? ` (التقييم ${scoreText})` : ''}. اضغط على اللاين المتوقع لمشاهدة تسلسل النقلات على الرقعة.`;

  return {
    isWeak: false,
    isInitial: true,
    headline: `توصية المحرك للوضعية الحالية`,
    badge: { label: 'أفضل لاين', icon: '💡', color: '#81b64c' },
    reason,
    evalShift: null,
    refutationLine: expectedLine ? {
      ...expectedLine,
      kind: 'continuation',
      buttonLabel: 'تشغيل اللاين المتوقع على الرقعة',
    } : null,
    bestLine: null,
    returnTarget: 'current',
  };
}
