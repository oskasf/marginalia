const vscode = acquireVsCodeApi();
const root = document.getElementById('root');
let state = { cards: [], activeId: null, compose: null };
const saved = vscode.getState() || {};
const drafts = saved.drafts || {};
let composeKey = saved.composeKey || null;
let resolvedOpen = saved.resolvedOpen || false;
let composeLevel = saved.composeLevel || '';
let scope = saved.scope || 'file'; // 'file' shows only the comments on the file open in the editor, 'all' shows every file
let picking = null; // id of the card whose importance choices are showing
const LEVELS = [['high', 'High'], ['medium', 'Medium'], ['low', 'Low'], ['', 'Normal']];
const levelName = (level) => (LEVELS.find(([l]) => l === level) || LEVELS[3])[1];
let composing = false;
let deferred = false;
let pressed = false; // a mouse button is down in the panel, so redrawing now would swallow the click
let lastBox = null; // the reply box that last had focus, to give it back when VS Code refocuses the panel
const save = () => vscode.setState({ drafts, composeKey, resolvedOpen, composeLevel, scope });

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const ago = (ts) => {
  const seconds = (Date.now() - new Date(ts).getTime()) / 1000;
  if (!ts || isNaN(seconds)) return '';
  if (seconds < 60) return 'now';
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm';
  if (seconds < 86400) return Math.floor(seconds / 3600) + 'h';
  if (seconds < 86400 * 30) return Math.floor(seconds / 86400) + 'd';
  return new Date(ts).toLocaleDateString();
};

// a row of coloured buttons, one per importance, that calls choose with the picked one
function makeLevels(current, choose) {
  const row = el('div', 'levels');
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', 'Importance');
  for (const [level, label] of LEVELS) {
    const button = el('button', 'level' + (level === current ? ' on' : ''));
    button.append(el('span', 'dot imp-' + (level || 'normal')), label);
    button.setAttribute('aria-pressed', String(level === current));
    button.dataset.level = level;
    button.dataset.focus = 'importance';
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      choose(level);
    });
    row.append(button);
  }
  return row;
}

const fit = (box) => {
  box.style.height = 'auto';
  box.style.height = box.scrollHeight + 2 + 'px';
};

function makeCard(c) {
  const card = el('div', 'card imp-' + (c.importance || 'normal') + (c.resolved ? ' resolved' : '') + (c.id === state.activeId ? ' active' : '') + (drafts[c.id] ? ' hasdraft' : ''));
  card.dataset.id = c.id;
  const first = c.messages[0] || { author: 'unknown', text: '' };

  const head = el('div', 'head');
  const dot = el('button', 'dot imp-' + (c.importance || 'normal'));
  dot.title = `Importance: ${levelName(c.importance)}. Click to change`;
  dot.setAttribute('aria-label', dot.title);
  dot.setAttribute('aria-expanded', String(picking === c.id));
  dot.dataset.focus = 'importance';
  dot.addEventListener('click', (e) => {
    e.stopPropagation();
    picking = picking === c.id ? null : c.id;
    draw();
  });
  const suggestion = !!c.change;
  head.append(dot, el('span', 'author', first.author), el('span', 'meta', ago(first.ts)), el('span', 'spacer'));
  if (c.outcome) head.append(el('span', 'outcome ' + c.outcome, c.outcome === 'accepted' ? 'Accepted' : 'Rejected'));
  if (c.line >= 0) head.append(el('span', 'meta', 'L' + (c.line + 1)));
  const actions = [['Delete', 'link del', suggestion ? 'Delete this suggested edit and its replies' : 'Delete this comment and its replies', { type: 'delete', id: c.id }]];
  // an accepted edit is already in the file, so it is not reopened
  if (c.resolved && c.outcome !== 'accepted') actions.push(['Reopen', 'link', suggestion ? 'Show this suggested edit again' : 'Mark this comment as open again', { type: 'resolve', id: c.id, resolved: false }]);
  if (!c.resolved && suggestion) {
    actions.push(['Reject', 'link', 'Discard this edit and leave the text as it is', { type: 'decide', id: c.id, outcome: 'rejected' }]);
    actions.push(['Accept', 'link accept', 'Put the suggested text in the file', { type: 'decide', id: c.id, outcome: 'accepted' }]);
  }
  if (!c.resolved && !suggestion) actions.push(['Resolve', 'link', 'Mark this comment as resolved', { type: 'resolve', id: c.id, resolved: true }]);
  for (const [label, className, title, message] of actions) {
    const button = el('button', className, label);
    button.title = title;
    button.dataset.focus = message.type + (message.outcome || '');
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      vscode.postMessage(message);
    });
    head.append(button);
  }
  const quote = suggestion ? makeChange(c.change) : el('div', 'quote', c.exact);
  quote.tabIndex = 0;
  quote.dataset.focus = 'quote';
  quote.setAttribute('role', 'button');
  quote.setAttribute('aria-label', (suggestion ? 'Go to suggested edit: ' : 'Go to commented text: ') + quote.textContent);
  card.append(head);
  if (picking === c.id) {
    card.append(
      makeLevels(c.importance || '', (level) => {
        picking = null;
        vscode.postMessage({ type: 'importance', id: c.id, level });
        draw();
      })
    );
  }
  card.append(quote);

  if (c.status === 'edited' && !c.resolved) card.append(el('div', 'note', suggestion ? 'Text changed since this edit was suggested' : 'Text changed since this comment'));
  if (c.status === 'detached' && c.outcome !== 'accepted') card.append(el('div', 'note warn', 'Text not found in the file'));
  if (first.text) card.append(el('div', 'body', first.text));
  for (const m of c.messages.slice(1)) {
    const reply = el('div', 'reply');
    reply.append(el('span', 'author', m.author), el('span', 'meta', ago(m.ts)), el('div', 'body', m.text));
    card.append(reply);
  }

  const box = el('textarea', 'replybox');
  box.rows = 1;
  box.placeholder = 'Reply (Enter to send)';
  box.setAttribute('aria-label', (suggestion ? 'Reply to the suggested edit by ' : 'Reply to the comment by ') + first.author);
  box.value = drafts[c.id] || '';
  box.dataset.replyFor = c.id;
  card.append(box);

  card.addEventListener('click', (e) => e.target === box || vscode.postMessage({ type: 'go', id: c.id }));
  return card;
}

// what a suggested edit removes, struck through, and what it adds
function makeChange(change) {
  const box = el('div', 'quote change');
  const flat = (text) => text.replace(/\s+/g, ' ').trim();
  if (!flat(change.removed) && !flat(change.inserted)) {
    box.append(el('span', '', 'Whitespace change'));
    return box;
  }
  if (flat(change.before || '')) box.append(el('span', 'context', '\u2026' + flat(change.before)), ' ');
  if (flat(change.removed)) box.append(el('del', '', flat(change.removed)));
  if (flat(change.removed) && flat(change.inserted)) box.append(' ');
  if (flat(change.inserted)) box.append(el('ins', '', flat(change.inserted)));
  if (flat(change.after || '')) box.append(' ', el('span', 'context', flat(change.after) + '\u2026'));
  return box;
}

function makeCompose(c) {
  const suggesting = c.suggest !== undefined;
  const card = el('div', 'card compose active imp-' + (composeLevel || 'normal'));
  const head = el('div', 'head');
  head.append(el('span', 'author', suggesting ? 'Suggest edit' : 'New comment'), el('span', 'spacer'), el('span', 'meta', c.file + ' · L' + (c.line + 1)));
  // updated in place, so the comment being typed keeps its focus
  const levels = makeLevels(composeLevel, (level) => {
    composeLevel = level;
    save();
    card.className = 'card compose active imp-' + (level || 'normal');
    for (const button of levels.children) {
      button.classList.toggle('on', button.dataset.level === level);
      button.setAttribute('aria-pressed', String(button.dataset.level === level));
    }
    box.focus();
  });
  card.append(head, levels);
  if (!suggesting) card.append(el('div', 'quote', c.exact));

  // a suggested edit is typed over a copy of the selected text
  const edit = el('textarea', 'replybox suggestbox');
  if (suggesting) {
    edit.rows = 2;
    edit.placeholder = 'Leave empty to suggest deleting the text';
    edit.setAttribute('aria-label', 'Suggested text');
    edit.value = drafts.suggest ?? c.suggest;
    edit.dataset.replyFor = 'suggest';
    card.append(el('div', 'label', 'Replace with'), edit);
  }

  const box = el('textarea', 'replybox');
  box.rows = suggesting ? 1 : 2;
  box.placeholder = suggesting ? 'Why (optional). Enter to post, Esc to cancel' : 'Write a comment (Enter to post, Esc to cancel)';
  box.setAttribute('aria-label', suggesting ? 'Reason for the suggested edit' : 'New comment');
  box.value = drafts.new || '';
  box.dataset.replyFor = 'new';
  card.append(box);
  return card;
}

root.addEventListener('focusin', (e) => {
  if (e.target.dataset.replyFor) lastBox = e.target.dataset.replyFor;
  const card = e.target.closest('.card[data-id]');
  if (!card || card.dataset.id === state.activeId || !e.target.matches(':focus-visible')) return;
  state.activeId = card.dataset.id;
  markActive(false);
  vscode.postMessage({ type: 'focus', id: state.activeId });
});

root.addEventListener('input', (e) => {
  const box = e.target;
  drafts[box.dataset.replyFor] = box.value;
  box.closest('.card').classList.toggle('hasdraft', box.value !== '');
  fit(box);
  save();
});

root.addEventListener('compositionstart', () => (composing = true));
root.addEventListener('compositionend', () => {
  composing = false;
  if (deferred) draw();
  deferred = false;
});

root.addEventListener('keydown', (e) => {
  const target = e.target;
  const id = target.dataset.replyFor;
  if (target.classList.contains('quote') && (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault();
    vscode.postMessage({ type: 'go', id: target.closest('.card').dataset.id });
  }
  if (!id) return;
  const inCompose = id === 'new' || id === 'suggest';
  if (e.key === 'Escape' && !inCompose) target.blur();
  if (e.key === 'Escape' && inCompose) {
    delete drafts.new;
    delete drafts.suggest;
    composeLevel = '';
    save();
    vscode.postMessage({ type: 'cancel' });
  }
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return;
  e.preventDefault();
  if (inCompose && state.compose && state.compose.suggest !== undefined) {
    const suggest = root.querySelector('textarea[data-reply-for="suggest"]').value;
    const note = root.querySelector('textarea[data-reply-for="new"]').value.trim();
    // the suggested text stays in drafts until the card closes, so it is still there if it cannot be saved
    vscode.postMessage({ type: 'create', text: note, suggest, importance: composeLevel || undefined });
    delete drafts.new;
    composeLevel = '';
    save();
    return;
  }
  const text = target.value.trim();
  if (!text) return;
  delete drafts[id];
  save();
  target.closest('.card').classList.remove('hasdraft');
  target.value = '';
  fit(target);
  vscode.postMessage(id === 'new' ? { type: 'create', text, importance: composeLevel || undefined } : { type: 'reply', id, text });
  if (id === 'new') {
    composeLevel = '';
    save();
  }
});

function markActive(scroll) {
  for (const card of root.querySelectorAll('.card[data-id]')) card.classList.toggle('active', card.dataset.id === state.activeId);
  const active = root.querySelector('.card.active');
  if (active && scroll && active.parentElement.tagName === 'DETAILS') active.parentElement.open = true;
  const typing = document.activeElement && document.activeElement.tagName === 'TEXTAREA';
  if (active && scroll && !typing) active.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function draw() {
  const old = document.activeElement;
  const focused = root.contains(old) ? old.dataset.replyFor : undefined;
  const focusKind = root.contains(old) ? old.dataset.focus : undefined;
  const oldCard = focusKind && old.closest('.card[data-id]');
  const oldIndex = oldCard ? [...root.querySelectorAll('.card[data-id]')].filter((card) => card.checkVisibility()).indexOf(oldCard) : -1;
  const selection = focused && [old.selectionStart, old.selectionEnd, old.scrollTop];
  root.textContent = '';

  const key = state.compose ? [state.compose.file, state.compose.line, state.compose.exact].join('|') : null;
  const freshCompose = key !== null && key !== composeKey;
  if (freshCompose) {
    delete drafts.new;
    delete drafts.suggest;
    composeLevel = '';
  }
  if (key !== composeKey) {
    composeKey = key;
    save();
  }
  if (state.compose) root.append(makeCompose(state.compose));
  if (!state.cards.length && !state.compose) {
    const mac = /Mac/.test(navigator.platform);
    root.append(el('div', 'empty', `No comments yet. Select text in a .tex file and press ${mac ? 'Cmd+K Cmd+M' : 'Ctrl+K Ctrl+M'}, or right-click and choose "Add comment on selection". To propose new wording instead, press ${mac ? 'Cmd+K Cmd+E' : 'Ctrl+K Ctrl+E'} or choose "Suggest edit on selection". For other files, such as Markdown, right-click in one and choose "Enable comments for this file type".`));
  }

  const here = state.file;
  const all = scope === 'all' || !here;
  // the open file's comments come first, then the other files in name order
  const sorted = [...state.cards].sort((a, b) => (b.file === here) - (a.file === here) || a.file.localeCompare(b.file) || (a.line < 0) - (b.line < 0) || a.line - b.line);
  const cards = all ? sorted : sorted.filter((c) => c.file === here || c.id === state.focus);
  const openHere = state.cards.filter((c) => !c.resolved && c.file === here).length;
  const openElsewhere = state.cards.filter((c) => !c.resolved && c.file !== here).length;
  const pick = (value) => {
    scope = value;
    save();
    draw();
  };
  if (here && state.cards.some((c) => c.file !== here)) {
    const bar = el('div', 'scope');
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', 'Which comments to show');
    for (const [value, label, title] of [
      ['file', `This file (${openHere})`, 'Show only the comments on ' + here],
      ['all', `All files (${openHere + openElsewhere})`, 'Show the comments on every file'],
    ]) {
      const button = el('button', value === scope ? 'on' : '', label);
      button.title = title;
      button.dataset.focus = 'scope-' + value;
      button.setAttribute('aria-pressed', String(value === scope));
      button.addEventListener('click', () => pick(value));
      bar.append(button);
    }
    root.append(bar);
  }
  if (!all && state.cards.length && !cards.some((c) => !c.resolved)) {
    root.append(el('div', 'file', here), el('div', 'empty', 'No open comments on this file.'));
  }

  let lastFile = null;
  for (const c of cards.filter((x) => !x.resolved)) {
    if (c.file !== lastFile) {
      const row = el('div', 'file');
      row.append(el('span', 'name', c.file));
      // with several suggested edits in a file they can be settled at once
      const edits = cards.filter((x) => x.file === c.file && x.change && !x.resolved).length;
      if (edits > 1) {
        for (const [label, outcome, title] of [
          ['Reject all', 'rejected', `Discard all ${edits} suggested edits in this file`],
          ['Accept all', 'accepted', `Put all ${edits} suggested edits in this file`],
        ]) {
          const button = el('button', 'link', label);
          button.title = title;
          button.addEventListener('click', () => vscode.postMessage({ type: 'decideAll', file: c.file, outcome }));
          row.append(button);
        }
      }
      root.append(row);
      lastFile = c.file;
    }
    root.append(makeCard(c));
  }

  const done = cards.filter((x) => x.resolved);
  if (done.length) {
    const group = el('details', 'resolvedgroup');
    group.open = resolvedOpen || done.some((c) => c.id === state.focus);
    group.addEventListener('toggle', () => {
      resolvedOpen = group.open;
      save();
    });
    group.append(el('summary', '', `Resolved (${done.length})`));
    for (const c of done) group.append(makeCard(c));
    root.append(group);
  }

  if (!all && openElsewhere) {
    const more = el('button', 'link more', `${openElsewhere} open comment${openElsewhere === 1 ? '' : 's'} on other files`);
    more.title = 'Show the comments on every file';
    more.dataset.focus = 'more';
    more.addEventListener('click', () => pick('all'));
    root.append(more);
  }

  for (const box of root.querySelectorAll('textarea')) {
    if (box.value) fit(box);
  }
  let target = state.focus || (freshCompose ? (state.compose.suggest !== undefined ? 'suggest' : 'new') : focused);
  if ((target === 'new' || target === 'suggest') && !state.compose) target = state.activeId;
  const box = target && root.querySelector(`textarea[data-reply-for="${CSS.escape(target)}"]`);
  if (box) {
    box.focus();
    lastBox = target;
    if (target === focused && !state.focus && !freshCompose) {
      box.setSelectionRange(selection[0], selection[1]);
      box.scrollTop = selection[2];
    } else {
      box.setSelectionRange(box.value.length, box.value.length);
    }
    box.scrollIntoView({ block: state.focus ? 'center' : 'nearest' });
  } else if (oldCard) {
    const cards = [...root.querySelectorAll('.card[data-id]')].filter((card) => card.checkVisibility());
    const same = cards.find((card) => card.dataset.id === oldCard.dataset.id);
    const card = same || cards[Math.min(oldIndex, cards.length - 1)];
    const next = card ? card.querySelector(`[data-focus="${focusKind}"]`) : root.querySelector('summary');
    if (next) next.focus();
  } else if (focusKind === 'more' || focusKind?.startsWith('scope-')) {
    root.querySelector(`[data-focus="scope-${scope}"]`)?.focus();
  }
  markActive(false);
}

window.addEventListener('message', (event) => {
  const msg = event.data;
  if (msg.type === 'state') {
    state = msg;
    if (composing || pressed) deferred = true;
    else draw();
  }
  if (msg.type === 'file') {
    state.file = msg.file;
    if (composing || pressed) deferred = true;
    else draw();
  }
  if (msg.type === 'active') {
    state.activeId = msg.id;
    markActive(true);
  }
  if (msg.type === 'restore') {
    drafts[msg.id] = msg.text;
    save();
    draw();
  }
});

window.addEventListener('pointerdown', () => (pressed = true), true);
// redraw only after the click has been handled, which happens just after the button is released
const release = () => setTimeout(() => {
  pressed = false;
  if (deferred && !composing) draw();
  deferred = false;
});
window.addEventListener('pointerup', release, true);
window.addEventListener('pointercancel', release, true);

// VS Code may move focus out of the webview and back while opening it, which leaves nothing focused
window.addEventListener('focus', () => {
  if (pressed || (document.activeElement && document.activeElement !== document.body)) return;
  const box = lastBox && root.querySelector(`textarea[data-reply-for="${CSS.escape(lastBox)}"]`);
  if (box) box.focus({ preventScroll: true });
});

vscode.postMessage({ type: 'ready' });
