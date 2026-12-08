const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createFake, activate, Range } = require('./fake-vscode');

const sentence = 'Our main estimate is a large increase in citations for treated papers.';
const original = ['We study how funding shapes research.', sentence, 'We conclude that targeted grants matter.'].join('\n');
const sliceByRange = (text, r) => {
  const lines = text.split('\n');
  const offset = (p) => lines.slice(0, p.line).reduce((n, l) => n + l.length + 1, 0) + p.character;
  return text.slice(offset(r.start), offset(r.end));
};

// Activates a fresh copy of the extension on a folder with main.tex and two stored comments, one of them hand-written without an id
async function setup(tweak) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-ext-'));
  const mainPath = path.join(dir, 'main.tex');
  const storePath = path.join(dir, '.comments.jsonl');
  fs.writeFileSync(mainPath, original);
  fs.writeFileSync(
    storePath,
    [
      JSON.stringify({ t: 'thread', id: 'a1', file: 'main.tex', exact: sentence, prefix: 'We study how funding shapes research.', suffix: 'We conclude that targeted grants matter.', author: 'Oska', text: 'Is this right?' }),
      JSON.stringify({ file: 'main.tex', exact: 'targeted grants matter', author: 'Claude (LLM)', text: 'Cite something.' }),
    ].join('\n') + '\n'
  );
  const fake = createFake(dir);
  const { vscode, seen } = fake;
  const makeDoc = (text, scheme = 'file') => ({
    uri: { scheme, fsPath: mainPath, toString: () => scheme + '://' + mainPath },
    getText: (r) => (r ? sliceByRange(text, r) : text),
    offsetAt: (p) => text.split('\n').slice(0, p.line).reduce((n, l) => n + l.length + 1, 0) + p.character,
    lineAt: (n) => ({ range: new Range(n, 0, n, text.split('\n')[n].length) }),
  });
  const editor = { document: makeDoc(original), selection: new Range(0, 0, 0, 0), marks: [] };
  const styles = new Map();
  editor.setDecorations = (type, ranges) => {
    styles.set(type, ranges);
    editor.marks = [...styles.values()].flat();
    editor.styles = styles;
  };
  vscode.workspace.textDocuments.push(editor.document);
  vscode.window.visibleTextEditors.push(editor);
  vscode.window.activeTextEditor = editor;
  if (tweak) tweak(seen, vscode);
  const { context, panel, posted, send } = await activate(fake);
  const lastState = () => posted.filter((m) => m.type === 'state').pop();
  const h = {
    dir,
    mainPath,
    storePath,
    seen,
    vscode,
    editor,
    makeDoc,
    context,
    panel,
    posted,
    send,
    stored: () => fs.readFileSync(storePath, 'utf8'),
    storedEvents: () => h.stored().trim().split('\n').map((l) => JSON.parse(l)),
    lastState,
    lastPost: () => posted[posted.length - 1],
    card: (id) => lastState().cards.find((c) => c.id === id),
    hintsIn: (doc = editor.document) => seen.providers.inlay.provideInlayHints(doc),
    hoverAt: (line, character, doc = editor.document) => seen.providers.hover.provideHover(doc, { line, character }),
    tree: seen.views['marginalia.threads']?.treeDataProvider,
    storage: seen.views['marginalia.storage']?.treeDataProvider,
    sidebar: seen.viewObjects['marginalia.threads'],
  };
  h.handId = lastState()?.cards[1].id;
  return h;
}

test('stored comments are highlighted by their quote, including a hand-written one', async () => {
  const h = await setup();
  assert.deepStrictEqual(h.editor.marks.map((r) => sliceByRange(original, r)), [sentence, 'targeted grants matter']);
  assert.match(h.handId, /^[0-9a-f]{8}$/, 'the hand-written comment gets an id from its content');
});

test('the cards panel loads only its own script and gets every comment', async () => {
  const h = await setup();
  assert.ok(h.panel.webview.options.enableScripts);
  assert.match(h.panel.webview.html, /script-src 'nonce-[0-9a-f]{32}'/);
  assert.match(h.panel.webview.html, /src="webview:\/\/.*media\/cards\.js"/);
  assert.match(h.panel.webview.html, /href="webview:\/\/.*media\/cards\.css"/);
  for (const name of ['cards.js', 'cards.css']) assert.ok(fs.existsSync(path.join(__dirname, '..', 'media', name)), name + ' ships with the extension');
  assert.deepStrictEqual(h.lastState().cards.map((c) => [c.id, c.line]), [['a1', 1], [h.handId, 2]]);
  assert.strictEqual(h.card('a1').exact, sentence);
  assert.strictEqual(h.card('a1').messages[0].text, 'Is this right?');
  assert.strictEqual(h.lastState().compose, null);
});

test('the sidebar tree lists files and threads in text order with an open count', async () => {
  const h = await setup();
  const fileNodes = h.tree.getChildren();
  assert.deepStrictEqual(fileNodes.map((n) => n.file), ['main.tex']);
  const threadNodes = h.tree.getChildren(fileNodes[0]);
  assert.deepStrictEqual(threadNodes.map((n) => n.id), ['a1', h.handId]);
  const item = h.tree.getTreeItem(threadNodes[0]);
  assert.strictEqual(item.label, 'Is this right?');
  assert.match(item.description, /^L2 · Oska/);
  assert.strictEqual(item.contextValue, 'open');
  assert.deepStrictEqual(item.command.arguments, ['a1']);
  assert.strictEqual(h.sidebar.badge.value, 2);
});

test('the comments file view shows where comments are kept and who posts them', async () => {
  const h = await setup();
  const [fileRow, folderRow, sharingRow, authorRow] = h.storage.getChildren();
  assert.strictEqual(fileRow.label, '.comments.jsonl');
  assert.match(fileRow.description, /^2 threads · \d+\.\d KB$/);
  assert.strictEqual(fileRow.command.command, 'vscode.open');
  assert.strictEqual(folderRow.label, 'Folder');
  assert.strictEqual(folderRow.command.command, 'revealFileInOS');
  assert.strictEqual(sharingRow.label, 'Stays on this computer');
  assert.strictEqual(sharingRow.description, 'not in a git repository');
  assert.strictEqual(authorRow.description, 'Tester');
});

test('hovering commented text shows the comment with Resolve and Reply links', async () => {
  const h = await setup();
  const hover = h.hoverAt(1, 10);
  assert.strictEqual(sliceByRange(original, hover.range), sentence);
  assert.strictEqual(hover.contents.length, 1);
  const popup = hover.contents[0];
  assert.match(popup.value, /\*\*Oska\*\*/);
  assert.match(popup.value, /Is this right\?/);
  assert.match(popup.value, /\(command:marginalia\.resolve\?%5B%22a1%22%5D\)/);
  assert.match(popup.value, /\(command:marginalia\.reply\?%5B%22a1%22%5D\)/);
  assert.ok(popup.supportThemeIcons);
  assert.deepStrictEqual(popup.isTrusted.enabledCommands, ['marginalia.resolve', 'marginalia.reply', 'marginalia.setImportance', 'marginalia.accept', 'marginalia.reject'], 'the popup can only run those commands');
  assert.strictEqual(h.hoverAt(0, 3), undefined, 'text without a comment shows nothing');
  assert.match(h.hoverAt(2, 20).contents[0].value, /Claude \(LLM\)/);
  assert.strictEqual(h.hoverAt(1, 10, h.makeDoc(original, 'git')), undefined, 'a git diff of the same file shows nothing');
  assert.deepStrictEqual(h.seen.hoverSelector, { scheme: 'file' });
});

test('Reply in the popup focuses that comment\'s reply box once the panel has loaded', async () => {
  const h = await setup();
  await h.seen.handlers['marginalia.reply']('a1');
  assert.deepStrictEqual(h.seen.executed, ['marginalia.cards.focus']);
  assert.strictEqual(h.lastState().focus, 'a1');
  assert.strictEqual(h.lastState().activeId, 'a1');
  await h.send({ type: 'ready' });
  assert.strictEqual(h.lastState().focus, null, 'the request is only sent once');
  const count = h.posted.length;
  h.seen.executed.length = 0;
  await h.seen.handlers['marginalia.reply']('nope');
  assert.strictEqual(h.posted.length, count, 'a comment that no longer exists is ignored');
  assert.deepStrictEqual(h.seen.executed, []);
  h.seen.providers['marginalia.cards'].resolveWebviewView(h.panel);
  await h.seen.handlers['marginalia.reply']('a1');
  assert.strictEqual(h.posted.length, count, 'nothing is sent to a panel that has not loaded yet');
  await h.send({ type: 'ready' });
  assert.strictEqual(h.lastState().focus, 'a1', 'the request waits until it has');
});

test('replies, resolve and reopen reach the store, cards, popup and tree', async () => {
  const h = await setup();
  await h.send({ type: 'reply', id: 'a1', text: 'Yes, see Table 2.' });
  assert.match(h.stored(), /"t":"reply","id":"a1","author":"Tester"/);
  assert.strictEqual(h.card('a1').messages.length, 2);
  assert.match(h.hoverAt(1, 10).contents[0].value, /Yes, see Table 2\./);
  assert.match(h.tree.getTreeItem({ kind: 'thread', id: 'a1' }).description, /1 reply/);

  let treeFires = 0;
  h.tree.onDidChangeTreeData(() => treeFires++);
  await h.seen.handlers['marginalia.resolve']('a1');
  assert.strictEqual(h.card('a1').resolved, true);
  assert.ok(treeFires > 0, 'the tree refreshes');
  assert.strictEqual(h.hoverAt(1, 10), undefined, 'resolved comments stop showing in the text');
  assert.strictEqual(h.editor.marks.length, 1, 'and lose their highlight');
  const nodes = h.tree.getChildren({ kind: 'file', file: 'main.tex' });
  assert.deepStrictEqual(nodes.map((n) => n.id), [h.handId, 'a1'], 'resolved threads sink below open ones');
  assert.strictEqual(h.tree.getTreeItem(nodes[1]).contextValue, 'resolved');
  assert.strictEqual(h.sidebar.badge.value, 1);
  await h.seen.handlers['marginalia.reopen']({ kind: 'thread', id: 'a1' });
  assert.strictEqual(h.card('a1').resolved, false, 'Reopen from the tree undoes it');
  assert.strictEqual(h.sidebar.badge.value, 2);

  await h.send({ type: 'reply', id: h.handId, text: '  Added.  ' });
  assert.match(h.stored(), new RegExp(`"t":"reply","id":"${h.handId}","author":"Tester","ts":"[^"]+","text":"Added\\."`), 'replies to a hand-written comment use its id');
  await h.send({ type: 'resolve', id: h.handId, resolved: true });
  assert.strictEqual(h.card(h.handId).resolved, true);
  await h.send({ type: 'resolve', id: h.handId, resolved: false });
  assert.strictEqual(h.card(h.handId).resolved, false);
});

test('messages from the panel that do not make sense change nothing', async () => {
  const h = await setup();
  const before = h.stored();
  for (const msg of [
    { type: 'reply', id: 'nope', text: 'x' },
    { type: 'reply', id: 'a1', text: '   ' },
    { type: 'reply', id: 'a1', text: 5 },
    { type: 'resolve', id: 'nope', resolved: true },
    { type: 'delete', id: 'nope' },
    { type: 'go', id: 'nope' },
    { type: 'create', text: 'no comment is being written' },
  ])
    await h.send(msg);
  assert.strictEqual(h.stored(), before);
});

test('clicking an entry jumps to the text and moving the cursor highlights the card', async () => {
  const h = await setup();
  await h.seen.handlers['marginalia.reveal']('a1');
  assert.strictEqual(h.seen.revealed[0].opts.selection.start.line, 1);
  assert.deepStrictEqual(h.lastPost(), { type: 'active', id: 'a1' });
  await h.send({ type: 'go', id: h.handId });
  assert.strictEqual(h.seen.revealed[1].opts.selection.start.line, 2);
  const cursorAt = (line, character) => h.seen.events.selection({ textEditor: h.editor, selections: [{ active: { line, character } }] });
  cursorAt(1, 10);
  assert.deepStrictEqual(h.lastPost(), { type: 'active', id: 'a1' });
  const count = h.posted.length;
  cursorAt(1, 11);
  assert.strictEqual(h.posted.length, count, 'nothing is sent while it stays inside');
  cursorAt(0, 3);
  assert.deepStrictEqual(h.lastPost(), { type: 'active', id: null });

  const count2 = h.posted.length;
  await h.send({ type: 'focus', id: 'a1' });
  assert.strictEqual(h.posted.length, count2, 'focusing a card in the panel does not send anything back');
  assert.deepStrictEqual(h.seen.revealed.length, 2, 'nor move the editor');
  cursorAt(0, 4);
  assert.deepStrictEqual(h.lastPost(), { type: 'active', id: null }, 'but the extension knows which card is active');
});

test('adding a comment opens a card for the selection, or the line when nothing is selected', async () => {
  const h = await setup();
  const before = h.stored();
  h.editor.selection = new Range(0, 13, 0, 27);
  await h.seen.handlers['marginalia.addOnSelection']();
  assert.ok(h.seen.executed.includes('marginalia.cards.focus'));
  assert.deepStrictEqual(h.lastState().compose, { file: 'main.tex', line: 0, exact: 'funding shapes' });
  await h.send({ type: 'create', text: '   ' });
  assert.strictEqual(h.stored(), before, 'an empty comment is not saved');
  assert.ok(h.lastState().compose, 'and the card stays open');
  await h.send({ type: 'cancel' });
  assert.strictEqual(h.lastState().compose, null);

  h.editor.selection = new Range(0, 5, 0, 5);
  await h.seen.handlers['marginalia.addOnSelection']();
  assert.strictEqual(h.lastState().compose.exact, 'We study how funding shapes research.');
  await h.send({ type: 'cancel' });
  h.editor.selection = new Range(0, 2, 0, 3);
  await h.seen.handlers['marginalia.addOnSelection']();
  assert.strictEqual(h.lastState().compose, null, 'selecting only a space does not start a comment');
  assert.match(h.seen.infos[0], /select some text/);

  h.vscode.window.activeTextEditor = { document: { uri: { scheme: 'file', fsPath: '/elsewhere/x.tex' } }, selection: new Range(0, 0, 0, 3) };
  await h.seen.handlers['marginalia.addOnSelection']();
  h.vscode.window.activeTextEditor = { document: h.makeDoc(original, 'untitled'), selection: new Range(0, 0, 0, 3) };
  await h.seen.handlers['marginalia.addOnSelection']();
  assert.strictEqual(h.seen.warnings.length, 2);
  assert.match(h.seen.warnings[0], /not saved inside the comments root/);
  assert.strictEqual(h.lastState().compose, null);
});

test('the Review panel is told which file is open, ignoring files that cannot have comments', async () => {
  const h = await setup();
  assert.strictEqual(h.lastState().file, 'main.tex');
  const fileMsgs = () => h.posted.filter((m) => m.type === 'file').map((m) => m.file);
  const open = (name) => {
    const doc = { uri: { scheme: 'file', fsPath: path.join(h.dir, name) }, languageId: 'plaintext' };
    h.seen.events.activeEditor({ document: doc, selection: new Range(0, 0, 0, 0) });
  };
  open('sections/intro.tex');
  h.seen.events.activeEditor(undefined);
  open('settings.json');
  open('/elsewhere');
  assert.deepStrictEqual(fileMsgs(), ['sections/intro.tex'], 'a file that is not commentable, or no editor, keeps the last file');
  open('main.tex');
  assert.deepStrictEqual(fileMsgs(), ['sections/intro.tex', 'main.tex']);
  await h.send({ type: 'ready' });
  assert.strictEqual(h.lastState().file, 'main.tex');
});

test('a new comment is saved, shown, and removed again after confirming Delete', async () => {
  const h = await setup();
  h.editor.selection = new Range(0, 13, 0, 27);
  await h.seen.handlers['marginalia.addOnSelection']();
  await h.send({ type: 'create', text: 'Say "public funding"?' });
  const added = h.storedEvents().find((e) => e.exact === 'funding shapes');
  assert.strictEqual(added.t, 'thread');
  assert.strictEqual(added.file, 'main.tex');
  assert.strictEqual(added.prefix, 'We study how');
  assert.strictEqual(added.author, 'Tester');
  assert.strictEqual(added.text, 'Say "public funding"?');
  assert.strictEqual(h.lastState().compose, null);
  assert.strictEqual(h.card(added.id).messages[0].text, 'Say "public funding"?');
  assert.strictEqual(h.lastState().activeId, added.id);
  assert.strictEqual(h.lastState().focus, added.id, 'the panel is asked to focus the new card');
  assert.ok(h.editor.marks.some((r) => sliceByRange(original, r) === 'funding shapes'));
  assert.match(h.hoverAt(0, 15).contents[0].value, /public funding/);

  h.seen.warningAnswer = undefined;
  await h.send({ type: 'delete', id: added.id });
  assert.match(h.seen.warnings[0], /Delete this comment thread/);
  assert.ok(h.card(added.id), 'cancelling the confirmation keeps it');
  h.seen.warningAnswer = 'Delete';
  await h.send({ type: 'delete', id: added.id });
  assert.strictEqual(h.card(added.id), undefined);
  assert.strictEqual(h.editor.marks.length, 2);
  assert.match(h.stored(), new RegExp(`"t":"delete","id":"${added.id}","author":"Tester"`));
  assert.ok(!h.tree.getChildren({ kind: 'file', file: 'main.tex' }).some((n) => n.id === added.id));
  assert.strictEqual(h.lastState().activeId, null);
});

test('a file reflowed on disk, as after a git pull, keeps its comments in place', async () => {
  const h = await setup();
  h.vscode.workspace.textDocuments.length = 0;
  h.vscode.window.visibleTextEditors.length = 0;
  const reflowed = original.replace(/\n/g, ' ').replace(/(.{30,}?) /g, '$1\n');
  fs.writeFileSync(h.mainPath, reflowed);
  await h.seen.handlers['marginalia.reload']();
  assert.strictEqual(h.card('a1').line, reflowed.slice(0, reflowed.indexOf('Our main')).split('\n').length - 1);
  h.editor.document = h.makeDoc(reflowed);
  h.vscode.workspace.textDocuments.push(h.editor.document);
  h.vscode.window.visibleTextEditors.push(h.editor);
  await h.seen.handlers['marginalia.reload']();
  assert.strictEqual(sliceByRange(reflowed, h.editor.marks[0]).replace(/\s+/g, ''), sentence.replace(/\s+/g, ''));
});

test('edited text is flagged until saved, and saving right away stores the new wording', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await setup();
  const type = (text) => {
    h.editor.document = h.makeDoc(text);
    h.vscode.workspace.textDocuments[0] = h.editor.document;
    h.seen.events.change({ document: h.editor.document, contentChanges: [{}] });
  };
  const longer = original.replace('large increase', 'very large increase');
  type(longer);
  t.mock.timers.tick(300);
  assert.strictEqual(h.card('a1').status, 'edited');
  assert.match(h.hoverAt(1, 10).contents[0].value, /Commented text has changed/);
  assert.strictEqual(sliceByRange(longer, h.editor.marks[0]), sentence.replace('large increase', 'very large increase'));
  type(longer + ' ');
  t.mock.timers.tick(300);
  assert.strictEqual(h.card('a1').status, 'edited', 'it stays flagged after the next keystroke');

  const newest = original.replace('large increase', 'huge increase');
  type(newest);
  h.seen.events.save(h.editor.document);
  await h.seen.handlers['marginalia.reload']();
  const anchors = h.storedEvents().filter((e) => e.t === 'anchor');
  assert.strictEqual(anchors.length, 1);
  assert.match(anchors[0].exact, /^Our main estimate is a huge increase/, 'a save before the typing pause stores what is in the editor');
  assert.strictEqual(anchors[0].author, 'Tester');
  assert.strictEqual(h.card('a1').status, 'exact');
  assert.doesNotMatch(h.hoverAt(1, 10).contents[0].value, /changed/);
  h.seen.events.save(h.editor.document);
  assert.strictEqual(h.storedEvents().filter((e) => e.t === 'anchor').length, 1, 'saving again stores nothing new');
});

test('deleted text leaves a detached comment', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await setup();
  h.editor.document = h.makeDoc(original.replace(sentence + '\n', ''));
  h.vscode.workspace.textDocuments[0] = h.editor.document;
  h.seen.events.change({ document: h.editor.document, contentChanges: [{}] });
  t.mock.timers.tick(300);
  assert.strictEqual(h.card('a1').status, 'detached');
  assert.strictEqual(h.card('a1').line, -1);
  assert.strictEqual(h.hoverAt(1, 5), undefined);
  const item = h.tree.getTreeItem({ kind: 'thread', id: 'a1' });
  assert.match(item.description, /detached/);
  assert.strictEqual(item.iconPath.id, 'warning');
});

// Applies edits to the open main.tex the way VS Code reports them: offsets into the text before the edit, the last one first
const typer = (h, t) => (changes) => {
  let text = h.editor.document.getText();
  for (const c of changes) text = text.slice(0, c.rangeOffset) + c.text + text.slice(c.rangeOffset + c.rangeLength);
  h.editor.document = h.makeDoc(text);
  h.vscode.workspace.textDocuments[0] = h.editor.document;
  h.seen.events.change({ document: h.editor.document, contentChanges: changes });
  t.mock.timers.tick(300);
  return text;
};
const replace = (h, find, text) => ({ rangeOffset: h.editor.document.getText().indexOf(find), rangeLength: find.length, text });

test('a comment stays on its text when the text and the words around it are rewritten at once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await setup();
  const rewritten = 'The headline result is that treated papers are cited far more often.';
  const text = typer(h, t)([replace(h, sentence, rewritten), replace(h, 'We study how funding shapes research.', 'This paper asks how money steers science.')]);
  assert.strictEqual(h.card('a1').status, 'edited');
  assert.strictEqual(sliceByRange(text, h.editor.marks[0]), rewritten);
  await h.send({ type: 'reply', id: 'a1', text: 'Better.' });
  assert.strictEqual(h.card('a1').status, 'edited', 'and replying does not detach it');
  assert.strictEqual(sliceByRange(text, h.editor.marks[0]), rewritten);
  h.seen.events.save(h.editor.document);
  assert.strictEqual(h.storedEvents().filter((e) => e.t === 'anchor').pop().exact, rewritten);
});

test('text typed just before or after a comment is not added to it, and text typed inside is', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await setup();
  const edit = typer(h, t);
  const at = (find, after = 0) => h.editor.document.getText().indexOf(find) + after;
  edit([{ rangeOffset: at(sentence, sentence.length), rangeLength: 0, text: ' More.' }]);
  edit([{ rangeOffset: at(sentence), rangeLength: 0, text: 'First. ' }]);
  const text = edit([{ rangeOffset: at('large'), rangeLength: 0, text: 'very ' }]);
  assert.strictEqual(sliceByRange(text, h.editor.marks[0]), sentence.replace('large', 'very large'));
});

test('a comment whose text is deleted comes back when new text is typed in its place', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await setup();
  const edit = typer(h, t);
  const offset = h.editor.document.getText().indexOf(sentence);
  edit([replace(h, sentence, '')]);
  assert.strictEqual(h.card('a1').status, 'detached');
  const text = edit([{ rangeOffset: offset, rangeLength: 0, text: 'Citations rise.' }]);
  assert.strictEqual(h.card('a1').status, 'edited');
  assert.strictEqual(sliceByRange(text, h.editor.marks[0]), 'Citations rise.');
});

// Types text one key at a time at offset, the way VS Code reports each keystroke
const typeAt = (edit, offset, text) => {
  let out;
  for (let i = 0; i < text.length; i++) out = edit([{ rangeOffset: offset + i, rangeLength: 0, text: text[i] }]);
  return out;
};

test('typing new wording over the selected commented text, one key at a time, keeps the comment on all of it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await setup();
  const edit = typer(h, t);
  const offset = h.editor.document.getText().indexOf(sentence);
  edit([replace(h, sentence, 'C')]);
  const text = typeAt(edit, offset + 1, 'itations rise.');
  assert.strictEqual(sliceByRange(text, h.editor.marks[0]), 'Citations rise.');
  h.seen.events.save(h.editor.document);
  assert.strictEqual(h.storedEvents().filter((e) => e.t === 'anchor').pop().exact, 'Citations rise.');
});

test('deleting the commented text key by key and typing new wording keeps the comment on the new wording', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await setup();
  const edit = typer(h, t);
  const offset = h.editor.document.getText().indexOf(sentence);
  for (let i = sentence.length - 1; i >= 0; i--) edit([{ rangeOffset: offset + i, rangeLength: 1, text: '' }]);
  assert.strictEqual(h.card('a1').status, 'detached');
  const text = typeAt(edit, offset, 'Citations rise.');
  assert.strictEqual(h.card('a1').status, 'edited');
  assert.strictEqual(sliceByRange(text, h.editor.marks[0]), 'Citations rise.');
});

test('retyping a selection wider than the commented text, words around it included, keeps the comment on what is typed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await setup();
  const edit = typer(h, t);
  const wide = original.slice(0, original.indexOf(sentence) + sentence.length);
  edit([replace(h, wide, '\n')]);
  const text = typeAt(edit, 1, 'A new opening.');
  assert.strictEqual(sliceByRange(text, h.editor.marks[0]), 'A new opening.');
});

test('once the new wording is typed, text typed after it elsewhere first is not added to the comment', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await setup();
  const edit = typer(h, t);
  const offset = h.editor.document.getText().indexOf(sentence);
  edit([replace(h, sentence, '')]);
  typeAt(edit, offset, 'Citations rise.');
  edit([{ rangeOffset: 0, rangeLength: 0, text: 'Title. ' }]);
  const text = edit([{ rangeOffset: offset + 'Title. Citations rise.'.length, rangeLength: 0, text: ' Later.' }]);
  assert.strictEqual(sliceByRange(text, h.editor.marks[0]), 'Citations rise.');
});

test('commented text that is cut and pasted elsewhere keeps its comment', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await setup();
  const edit = typer(h, t);
  edit([replace(h, sentence + '\n', '')]);
  const text = edit([{ rangeOffset: h.editor.document.getText().length, rangeLength: 0, text: '\n' + sentence }]);
  assert.strictEqual(h.card('a1').status, 'exact');
  assert.strictEqual(sliceByRange(text, h.editor.marks[0]), sentence);
});

test('a reload that rewrites the line holding a comment, with the commented text unchanged, keeps it on that text', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await setup();
  const text = typer(h, t)([replace(h, sentence, 'Before it. ' + sentence + ' After it.')]);
  assert.strictEqual(h.card('a1').status, 'exact');
  assert.strictEqual(sliceByRange(text, h.editor.marks[0]), sentence);
});

test('a comment is found by its text again when the file reloads in one piece, as after a git pull', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await setup();
  const pulled = 'A new first line.\n' + original;
  const text = typer(h, t)([{ rangeOffset: 0, rangeLength: original.length, text: pulled }]);
  assert.strictEqual(sliceByRange(text, h.editor.marks[0]), sentence);
});

test('a write of our own is not reloaded twice when the file watcher reports it', async () => {
  const h = await setup();
  await h.send({ type: 'reply', id: 'a1', text: 'once' });
  const count = h.posted.length;
  await h.seen.events.storeChange();
  assert.strictEqual(h.posted.length, count);
  fs.appendFileSync(h.storePath, JSON.stringify({ t: 'reply', id: 'a1', author: 'Sami', text: 'from a co-author' }) + '\n');
  await h.seen.events.storeChange();
  assert.strictEqual(h.card('a1').messages.length, 3, 'a change from outside is picked up');
});

test('settings under the old latexComments name are copied where the new one is unset, once', async () => {
  const scopes = {
    'latexComments.author': { globalValue: 'Old Name' },
    'latexComments.root': { workspaceValue: '.', workspaceFolderValue: '.' },
    'latexComments.files': { workspaceValue: ['**/*.md'] },
    'marginalia.files': { workspaceValue: ['**/*.txt'] },
  };
  const h = await setup((seen) => (seen.scopes = scopes));
  const { Global, Workspace } = h.vscode.ConfigurationTarget;
  assert.deepStrictEqual(h.seen.updates, [['root', '.', Workspace], ['author', 'Old Name', Global]], 'a value already set under the new name is kept, and a single folder is written once');
  assert.strictEqual(h.storage.getChildren()[3].description, 'Old Name', 'the copied setting is used straight away');
  scopes['marginalia.root'] = { workspaceValue: '.', workspaceFolderValue: '.' };
  scopes['marginalia.author'] = { globalValue: 'Old Name' };
  const again = await setup((seen) => (seen.scopes = scopes));
  assert.deepStrictEqual(again.seen.updates, [], 'nothing is copied a second time');
});

test('an old setting is not copied back after the new one is reset', async () => {
  const globalState = {};
  const workspaceState = {};
  const scopes = { 'latexComments.author': { globalValue: 'Old Name' } };
  const first = await setup((seen) => Object.assign(seen, { scopes, globalState, workspaceState }));
  assert.strictEqual(first.seen.updates.length, 1);
  const again = await setup((seen) => Object.assign(seen, { scopes, globalState, workspaceState }));
  assert.deepStrictEqual(again.seen.updates, [], 'marginalia.author is unset again, but the copy already ran');
});

test('changing the author setting applies to the next comment', async () => {
  const h = await setup();
  h.seen.config.author = 'Renamed';
  await h.seen.events.config({ affectsConfiguration: (s) => s === 'marginalia' });
  assert.strictEqual(h.storage.getChildren()[3].description, 'Renamed');
  await h.send({ type: 'reply', id: 'a1', text: 'hi' });
  assert.match(h.stored(), /"author":"Renamed"/);
});

test('the comments file view tells whether git shares the file', async () => {
  const h = await setup();
  const gitIn = (...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: h.dir, stdio: 'ignore' });
  const sharing = async () => {
    await h.seen.events['visibility:marginalia.storage']({ visible: true });
    return h.storage.getChildren()[2];
  };
  gitIn('init', '-q');
  assert.strictEqual((await sharing()).label, 'Not shared yet');
  fs.writeFileSync(path.join(h.dir, '.gitignore'), '.comments.jsonl\n');
  assert.strictEqual((await sharing()).description, 'ignored by git');
  fs.unlinkSync(path.join(h.dir, '.gitignore'));
  gitIn('add', '.comments.jsonl');
  gitIn('commit', '-q', '-m', 'comments');
  assert.strictEqual((await sharing()).label, 'Shared through git');
  assert.strictEqual((await sharing()).description, 'committed');
  fs.appendFileSync(h.storePath, '{"file":"main.tex","exact":"funding shapes","text":"later"}\n');
  assert.strictEqual((await sharing()).description, 'new comments not committed yet');
});

test('git is not run in an untrusted folder', async () => {
  const h = await setup((seen, vscode) => {
    vscode.workspace.isTrusted = false;
    seen.config.author = '';
  });
  assert.strictEqual(h.storage.getChildren()[2].description, 'git is not checked in an untrusted folder');
  assert.strictEqual(h.storage.getChildren()[3].description, os.userInfo().username);
});

test('without a folder open the commands explain why they do nothing and the views do not keep loading', async () => {
  const h = await setup((seen, vscode) => (vscode.workspace.workspaceFolders = undefined));
  assert.deepStrictEqual(Object.keys(h.seen.handlers).sort(), ['accept', 'acceptAll', 'addOnSelection', 'enableFileType', 'reject', 'rejectAll', 'reload', 'reopen', 'reply', 'resolve', 'reveal', 'suggestOnSelection'].map((n) => 'marginalia.' + n));
  await h.seen.handlers['marginalia.addOnSelection']();
  assert.match(h.seen.infos[0], /open a folder/);
  assert.deepStrictEqual(h.tree.getChildren(), []);
  assert.deepStrictEqual(h.storage.getChildren(), []);
  assert.match(h.panel.webview.html, /open a folder/);
});

test('a folder opened through a symlink inside a git repository still gets its comments', async () => {
  const h = await setup((seen, vscode) => {
    const real = vscode.workspace.workspaceFolders[0].uri.fsPath;
    const link = real + '-link';
    execFileSync('git', ['init', '-q'], { cwd: real });
    fs.mkdirSync(path.join(real, 'sections'));
    fs.symlinkSync(real, link);
    vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(path.join(link, 'sections')) }];
    vscode.window.activeTextEditor.document.uri.fsPath = path.join(link, 'main.tex');
    seen.config.root = '';
  });
  assert.strictEqual(h.storage.getChildren()[1].tooltip.split('\n')[0], h.dir + '-link', 'the root is the top of the repository, spelled through the link');
  assert.strictEqual(h.editor.marks.length, 2);
  assert.match(h.hoverAt(1, 10).contents[0].value, /Is this right\?/);
});

test('closing the extension disposes what it created', async () => {
  const h = await setup();
  assert.ok(h.context.subscriptions.every((s) => typeof s.dispose === 'function'));
  for (const s of h.context.subscriptions) s.dispose();
});

test('importance set in the panel or the popup colours the highlight, card and tree, and is stored', async () => {
  const h = await setup();
  assert.strictEqual(h.card('a1').importance, '');
  await h.send({ type: 'importance', id: 'a1', level: 'high' });
  const { t, id, author, level } = h.storedEvents().pop();
  assert.deepStrictEqual({ t, id, author, level }, { t: 'importance', id: 'a1', author: 'Tester', level: 'high' });
  assert.strictEqual(h.card('a1').importance, 'high');
  const style = (name) => [...h.editor.styles.keys()].find((s) => String(s.options.backgroundColor.id) === name);
  assert.deepStrictEqual(h.editor.styles.get(style('marginalia.highImportanceBackground')).map((r) => sliceByRange(original, r)), [sentence]);
  assert.deepStrictEqual(h.editor.styles.get(style('marginalia.highlightBackground')).map((r) => sliceByRange(original, r)), ['targeted grants matter']);
  assert.strictEqual(h.tree.getTreeItem({ kind: 'thread', id: 'a1' }).iconPath.color.id, 'marginalia.highImportanceOverviewRuler');
  assert.match(h.hoverAt(1, 10).contents[0].value, /High importance\]\(command:marginalia\.setImportance\?%5B%22a1%22%5D\)/);

  const count = h.storedEvents().length;
  await h.send({ type: 'importance', id: 'a1', level: 'high' });
  await h.send({ type: 'importance', id: 'nope', level: 'low' });
  assert.strictEqual(h.storedEvents().length, count, 'an unchanged level or a missing comment writes nothing');

  h.seen.pickAnswer = (item) => item.level === 'low';
  await h.seen.handlers['marginalia.setImportance']('a1');
  assert.ok(h.seen.quickPick.items.some((item) => item.level === 'high' && /^\$\(check\)/.test(item.label)), 'the current level is ticked');
  assert.strictEqual(h.card('a1').importance, 'low');
  await h.send({ type: 'importance', id: 'a1', level: 'bogus' });
  assert.strictEqual(h.card('a1').importance, '', 'anything else means normal');
});

test('a new comment can be given an importance as it is posted', async () => {
  const h = await setup();
  h.editor.selection = new Range(0, 13, 0, 27);
  await h.seen.handlers['marginalia.addOnSelection']();
  await h.send({ type: 'create', text: 'Check this', importance: 'medium' });
  const added = h.storedEvents().find((e) => e.exact === 'funding shapes');
  assert.strictEqual(added.importance, 'medium');
  assert.strictEqual(h.card(added.id).importance, 'medium');
  h.editor.selection = new Range(0, 0, 0, 8);
  await h.seen.handlers['marginalia.addOnSelection']();
  await h.send({ type: 'create', text: 'Fine', importance: 'whatever' });
  assert.strictEqual(h.storedEvents().find((e) => e.exact === 'We study').importance, undefined);
});

// adds a suggested edit line to the store, as the marginalia-feedback skill or a person could write it, and reloads
const suggest = async (h, line) => {
  fs.appendFileSync(h.storePath, JSON.stringify({ file: 'main.tex', author: 'Claude', ...line }) + '\n');
  await h.seen.handlers['marginalia.reload']();
  return h.lastState().cards.find((c) => c.exact === line.exact).id;
};
const decorations = (h, kind) => [...h.editor.styles].find(([type]) => (kind === 'struck' ? type.options.textDecoration : type.options.overviewRulerColor?.id === 'marginalia.suggestOverviewRuler'))[1];

test('a suggested edit written into the comments file shows the removed text struck through and the new text after it', async () => {
  const h = await setup();
  const id = await suggest(h, { exact: 'large increase', suggest: 'modest increase', text: 'Overstated.' });
  assert.deepStrictEqual(decorations(h, 'struck').map((r) => sliceByRange(original, r)), ['large']);
  const [add] = decorations(h, 'added');
  assert.deepStrictEqual(add.start, { line: 1, character: sentence.indexOf('large') + 5 });
  assert.deepStrictEqual(h.hintsIn().map((x) => [x.label, x.position, x.paddingLeft]), [['modest', add.start, true]], 'the new text is an inlay hint, so it follows word wrap');
  const highlight = [...h.editor.styles].find(([type]) => type.options.backgroundColor?.id === 'marginalia.highlightBackground')[1];
  assert.deepStrictEqual(highlight.map((r) => sliceByRange(original, r)), [sentence, 'targeted grants matter'], 'the suggestion is not highlighted like a comment');
  assert.deepStrictEqual(h.card(id).change, { removed: 'large', inserted: 'modest', before: 'main estimate is a ', after: ' increase in citations for' }, 'with a few words on each side for the card');
  assert.strictEqual(h.tree.getTreeItem({ kind: 'thread', id }).label, 'Replace "large" with "modest"');
  const popup = h.hoverAt(1, sentence.indexOf('large') + 1).contents.map((md) => md.value).find((v) => v.includes('Overstated'));
  assert.match(popup, /command:marginalia\.accept\?/);
  assert.match(popup, /command:marginalia\.reject\?/);
  assert.match(popup, /Remove ~~large~~, add \*\*modest\*\*/);
  assert.match(popup, /Overstated\./);
  assert.doesNotMatch(popup, /Resolve/);
});

test('a long suggested edit is drawn in full, VS Code is told not to cut it short in LaTeX, and it goes away once settled', async () => {
  const h = await setup();
  const long = 'a substantial and statistically robust\nincrease of roughly twelve percent, which survives every alternative control we tried';
  const id = await suggest(h, { exact: 'large increase', suggest: long });
  assert.deepStrictEqual(h.hintsIn().map((x) => x.label), [h.card(id).change.inserted.replace('\n', ' \u21b5 ')]);
  assert.strictEqual(require('../package.json').contributes.configurationDefaults['[latex]']['editor.inlayHints.maximumLength'], 0);
  await h.send({ type: 'decide', id, outcome: 'rejected' });
  assert.deepStrictEqual(h.hintsIn(), []);
});

test('accepting a suggested edit puts its text in the file and marks it accepted, and rejecting leaves the file alone', async () => {
  const h = await setup();
  const id = await suggest(h, { exact: 'large increase', suggest: 'modest increase' });
  await h.seen.handlers['marginalia.accept'](id);
  assert.strictEqual(h.seen.applied.length, 1);
  const [{ range, text }] = h.seen.applied[0];
  assert.strictEqual(sliceByRange(original, range), 'large increase');
  assert.strictEqual(text, 'modest increase');
  assert.ok(h.seen.revealed.length, 'the file is shown so the change can be seen and undone');
  assert.deepStrictEqual(h.storedEvents().pop(), { ...h.storedEvents().pop(), t: 'status', id, resolved: true, outcome: 'accepted' });
  assert.deepStrictEqual([h.card(id).resolved, h.card(id).outcome], [true, 'accepted']);
  assert.strictEqual(h.tree.getTreeItem({ kind: 'thread', id }).contextValue, 'accepted', 'an accepted edit offers no Reopen');
  assert.strictEqual(decorations(h, 'struck').length, 0);
  await h.send({ type: 'decide', id, outcome: 'accepted' });
  assert.strictEqual(h.seen.applied.length, 1, 'an edit is never applied twice');

  const other = await suggest(h, { exact: 'targeted grants', suggest: 'grants' });
  await h.send({ type: 'decide', id: other, outcome: 'rejected' });
  assert.strictEqual(h.seen.applied.length, 1, 'rejecting does not touch the file');
  assert.strictEqual(h.card(other).outcome, 'rejected');
  assert.strictEqual(h.tree.getTreeItem({ kind: 'thread', id: other }).contextValue, 'resolved', 'a rejected edit can be reopened');
  await h.send({ type: 'resolve', id: other, resolved: false });
  assert.deepStrictEqual([h.card(other).resolved, h.card(other).outcome], [false, '']);
  await h.send({ type: 'decide', id: 'a1', outcome: 'accepted' });
  assert.strictEqual(h.card('a1').resolved, false, 'a plain comment cannot be accepted');
});

test('accepting asks first when the text changed since the edit was suggested, and skips one whose text is gone', async () => {
  const h = await setup();
  const id = await suggest(h, { exact: 'large increase in citations', suggest: 'large rise in citations' });
  const edited = original.replace('increase in citations', 'increase in all citations');
  h.editor.document = h.makeDoc(edited);
  h.vscode.workspace.textDocuments[0] = h.editor.document;
  h.seen.warningAnswer = undefined;
  await h.seen.handlers['marginalia.accept'](id);
  assert.match(h.seen.warnings.pop(), /text has changed/);
  assert.deepStrictEqual([h.seen.applied.length, h.card(id).resolved], [0, false], 'cancelling changes nothing');
  h.seen.warningAnswer = 'Accept anyway';
  await h.seen.handlers['marginalia.accept'](id);
  assert.strictEqual(sliceByRange(edited, h.seen.applied[0][0].range), 'large increase in all citations');

  const gone = await suggest(h, { exact: 'We conclude that', suggest: 'So' });
  h.editor.document = h.makeDoc(edited.replace('We conclude that ', ''));
  h.vscode.workspace.textDocuments[0] = h.editor.document;
  await h.seen.handlers['marginalia.accept'](gone);
  assert.match(h.seen.infos.pop(), /could not be accepted/);
  assert.deepStrictEqual([h.seen.applied.length, h.card(gone).resolved], [1, false]);
});

test('Accept all puts every open suggestion of a file in one edit, and Reject all closes them', async () => {
  const h = await setup();
  const ids = [await suggest(h, { exact: 'study how', suggest: 'ask how' }), await suggest(h, { exact: 'targeted grants', suggest: 'grants' })];
  await h.send({ type: 'decideAll', file: 'main.tex', outcome: 'accepted' });
  assert.deepStrictEqual(h.seen.applied[0].map((e) => [sliceByRange(original, e.range), e.text]), [['study how', 'ask how'], ['targeted grants', 'grants']]);
  assert.ok(ids.every((id) => h.card(id).outcome === 'accepted'));
  assert.strictEqual(h.card('a1').resolved, false, 'comments are left as they are');
  const more = await suggest(h, { exact: 'main estimate', suggest: 'estimate' });
  await h.seen.handlers['marginalia.rejectAll']('main.tex');
  assert.strictEqual(h.card(more).outcome, 'rejected');
  assert.strictEqual(h.seen.applied.length, 1);
});

test('Suggest edit starts from the selected text, or the line, and saves what is typed as the new text', async () => {
  const h = await setup();
  h.editor.selection = new Range(0, 13, 0, 27);
  await h.seen.handlers['marginalia.suggestOnSelection']();
  assert.deepStrictEqual(h.lastState().compose, { file: 'main.tex', line: 0, exact: 'funding shapes', suggest: 'funding shapes' });
  const before = h.stored();
  await h.send({ type: 'create', text: '', suggest: 'funding shapes' });
  assert.strictEqual(h.stored(), before, 'an unchanged text is not a suggestion');
  assert.match(h.seen.infos.pop(), /change the text/);
  await h.send({ type: 'create', text: '', suggest: 'public funding shapes' });
  const added = h.storedEvents().pop();
  assert.deepStrictEqual([added.t, added.exact, added.suggest, added.text], ['thread', 'funding shapes', 'public funding shapes', '']);
  assert.deepStrictEqual([h.card(added.id).change.removed, h.card(added.id).change.inserted], ['', 'public ']);
  assert.strictEqual(h.tree.getTreeItem({ kind: 'thread', id: added.id }).label, 'Add "public"');

  h.editor.selection = new Range(2, 3, 2, 3);
  await h.seen.handlers['marginalia.suggestOnSelection']();
  assert.strictEqual(h.lastState().compose.suggest, 'We conclude that targeted grants matter.');
  await h.send({ type: 'create', text: 'Too strong.', suggest: '' });
  const removal = h.storedEvents().pop();
  assert.deepStrictEqual([removal.suggest, removal.text], ['', 'Too strong.']);
  assert.match(h.tree.getTreeItem({ kind: 'thread', id: removal.id }).label, /^Delete "We conclude/);
});
