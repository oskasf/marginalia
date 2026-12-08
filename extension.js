const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { promisify } = require('util');
const { execFile } = require('child_process');
const { parse, read, append, LEVELS } = require('./store');
const { squash, makeAnchor, findAnchor, lineStarts, toPos, changeOf } = require('./anchor');

const exec = promisify(execFile);
const MAX_FILE = 20 * 1024 * 1024; // larger files, and anything that is not a plain file, are not read for comments

async function activate(context) {
  const folder = vscode.workspace.workspaceFolders?.find((f) => f.uri.scheme === 'file')?.uri.fsPath;
  if (!folder) {
    const why = 'Marginalia: open a folder on this computer to use comments.';
    for (const name of ['addOnSelection', 'suggestOnSelection', 'enableFileType', 'reload', 'reveal', 'reply', 'resolve', 'reopen', 'accept', 'reject', 'acceptAll', 'rejectAll']) {
      context.subscriptions.push(vscode.commands.registerCommand('marginalia.' + name, () => void vscode.window.showInformationMessage(why)));
    }
    // empty views, so the sidebar shows its welcome text instead of loading forever
    for (const id of ['marginalia.threads', 'marginalia.storage']) {
      context.subscriptions.push(vscode.window.createTreeView(id, { treeDataProvider: { getChildren: () => [], getTreeItem: (item) => item } }));
    }
    context.subscriptions.push(vscode.window.registerWebviewViewProvider('marginalia.cards', { resolveWebviewView: (panel) => (panel.webview.html = `<meta http-equiv="Content-Security-Policy" content="default-src 'none';"><p>${why}</p>`) }));
    return;
  }

  // git is never run in an untrusted folder, since its config can run programs
  const git = (cwd, ...args) => (vscode.workspace.isTrusted ? exec('git', args, { cwd }).then((r) => r.stdout.trim(), () => null) : Promise.resolve(null));
  let root = folder;
  let storePath = path.join(root, '.comments.jsonl');
  let storeName = '.comments.jsonl'; // how the store is shown: relative to the root when inside it, else its full path
  let author = os.userInfo().username;
  let watchers = [];
  let selector = []; // one filter per glob in the marginalia.files setting

  const out = vscode.window.createOutputChannel('Marginalia');
  // one highlight style per importance, '' being a normal comment
  const styles = new Map(
    ['', ...LEVELS].map((level) => {
      const name = level ? level + 'Importance' : 'highlight';
      return [level, vscode.window.createTextEditorDecorationType({
        backgroundColor: new vscode.ThemeColor(`marginalia.${name}Background`),
        overviewRulerColor: new vscode.ThemeColor(level ? `marginalia.${name}OverviewRuler` : 'marginalia.overviewRuler'),
        overviewRulerLane: vscode.OverviewRulerLane.Right,
      })];
    })
  );
  // a suggested edit shows the text it removes struck through, and the text it adds after it
  const struck = vscode.window.createTextEditorDecorationType({
    textDecoration: 'line-through',
    color: new vscode.ThemeColor('marginalia.suggestDeleteForeground'),
    backgroundColor: new vscode.ThemeColor('marginalia.suggestDeleteBackground'),
  });
  const added = vscode.window.createTextEditorDecorationType({
    overviewRulerColor: new vscode.ThemeColor('marginalia.suggestOverviewRuler'),
    overviewRulerLane: vscode.OverviewRulerLane.Right,
  });
  // what a suggestion inserts is not in the file, so it is drawn after the text it replaces as an inlay hint: unlike other drawn text, this
  // follows word wrap. VS Code cuts a line's hints short past editor.inlayHints.maximumLength, which package.json lifts for LaTeX, Markdown
  // and plain text; line breaks in the text are drawn as a symbol
  const insertion = (range, text, gap) => ({ range, text: text.replace(/\r?\n/g, ' \u21b5 '), gap });
  const hints = new Map(); // document uri -> the inserted text of its open suggested edits, as inlay hints
  const hintsChanged = new vscode.EventEmitter();

  let data = new Map(); // id -> thread as read from .comments.jsonl
  let lastText; // the text data was parsed from, null when the file does not exist
  const live = new Map(); // id -> where the comment currently sits and its refreshed anchor
  const shown = new Map(); // id -> what was last sent to the sidebar, so we only update on change
  let sharing = { label: 'Checking', note: '', icon: 'loading~spin' };

  const tilde = (p) => (p === os.homedir() || p.startsWith(os.homedir() + path.sep) ? '~' + p.slice(os.homedir().length) : p);
  const relOf = (uri) => {
    if (uri.scheme !== 'file') return null;
    const rel = path.relative(root, uri.fsPath).split(path.sep).join('/');
    return rel === '..' || rel.startsWith('../') || path.isAbsolute(rel) ? null : rel;
  };
  const enabled = (doc) => vscode.languages.match(selector, doc) > 0;
  const covers = (t, rel, pos) => !t.resolved && t.file === rel && live.get(t.id)?.range?.contains(pos);
  // Adds one line to the store and says whether that worked, telling the user when it did not
  const write = (t, id, extra) => {
    try {
      append(storePath, { t, id, author, ts: new Date().toISOString(), ...extra });
      return true;
    } catch (e) {
      vscode.window.showErrorMessage(`Marginalia: could not save to ${storePath}: ${e.message}`);
      return false;
    }
  };
  const record = (t, id, extra) => write(t, id, extra) && reload();
  const LABELS = { high: 'High', medium: 'Medium', low: 'Low' };
  const isSuggestion = (t) => typeof t?.suggest === 'string';
  // what a suggested edit takes out and puts in, from where it sits now or, when it is not found, from the text it was made on
  const changeIn = (t) => live.get(t.id)?.change || changeAround(t.exact, 0, t.exact.length, t.suggest);
  // a few words on each side of a change, so its card can be read on its own
  const changeAround = (text, start, end, suggest) => {
    const c = changeOf(text.slice(start, end), suggest);
    const before = text.slice(Math.max(0, start + c.start - 60), start + c.start).match(/(\S+\s+){0,3}\S*\s*$/)[0];
    const after = text.slice(start + c.end, start + c.end + 60).match(/^\s*\S*(\s+\S+){0,3}/)[0];
    return { removed: text.slice(start + c.start, start + c.end), inserted: c.insert, before, after, from: start + c.start, to: start + c.end };
  };
  const oneLine = (text) => text.replace(/\s+/g, ' ').trim();
  const describe = (t) => {
    const { removed, inserted } = changeIn(t);
    const q = (text) => `"${oneLine(text)}"`;
    if (!inserted.trim()) return 'Delete ' + q(removed);
    if (!removed.trim()) return 'Add ' + q(inserted);
    return `Replace ${q(removed)} with ${q(inserted)}`;
  };
  const setImportance = (id, level) => {
    const t = data.get(id);
    const next = LEVELS.includes(level) ? level : '';
    if (t && t.importance !== next) return record('importance', id, { level: next });
  };

  let cardsPanel; // the Review cards webview, once VS Code has opened it
  let cardsReady = false; // true once its script has loaded and asked for the comments
  let activeId = null; // the open comment the cursor is inside
  let pending = null; // a new comment being typed in the Review panel: { file, line, anchor, offset }
  let focusReply = null; // id of a card whose reply box the panel should focus the next time it is updated
  let currentFile = null; // the commentable file last focused in the editor, whose comments the Review panel shows first
  const pushCards = () => {
    if (!cardsPanel || !cardsReady) return;
    const cards = [...data.values()].map((t) => {
      const lv = live.get(t.id) || { status: 'detached', line: -1 };
      return { id: t.id, file: t.file, line: lv.line, status: lv.status, resolved: t.resolved, importance: t.importance, exact: t.exact, messages: t.messages, ...(isSuggestion(t) && { change: changeIn(t), outcome: t.outcome }) };
    });
    const compose = pending ? { file: pending.file, line: pending.line, exact: pending.anchor.exact, ...(pending.original !== undefined && { suggest: pending.original }) } : null;
    cardsPanel.webview.postMessage({ type: 'state', cards, activeId, compose, focus: focusReply, file: currentFile });
    focusReply = null;
  };

  let changed = false;
  const treeChanged = new vscode.EventEmitter();
  const provider = {
    onDidChangeTreeData: treeChanged.event,
    getChildren: (node) => {
      const threads = [...data.values()];
      if (!node) return [...new Set(threads.map((t) => t.file))].sort().map((file) => ({ kind: 'file', file }));
      if (node.kind !== 'file') return [];
      return threads
        .filter((t) => t.file === node.file)
        .map((t) => [t, live.get(t.id)?.line ?? -1])
        .sort(([x, a], [y, b]) => x.resolved - y.resolved || (a < 0) - (b < 0) || a - b)
        .map(([t]) => ({ kind: 'thread', id: t.id }));
    },
    getTreeItem: (node) => {
      if (node.kind === 'file') {
        const open = [...data.values()].filter((t) => t.file === node.file && !t.resolved).length;
        const item = new vscode.TreeItem(node.file, vscode.TreeItemCollapsibleState.Expanded);
        item.id = 'file:' + node.file;
        item.description = open ? `${open} open` : 'all resolved';
        item.resourceUri = vscode.Uri.file(path.join(root, node.file));
        item.iconPath = vscode.ThemeIcon.File;
        return item;
      }
      const t = data.get(node.id);
      if (!t) return new vscode.TreeItem('');
      const lv = live.get(t.id) || {};
      const first = [...(isSuggestion(t) ? describe(t) : (t.messages[0]?.text ?? t.exact)).split('\n')[0]]; // whole characters, so an emoji is never cut in half
      const replies = t.messages.length - 1;
      const item = new vscode.TreeItem(first.length > 70 ? first.slice(0, 67).join('') + '...' : first.join(''), vscode.TreeItemCollapsibleState.None);
      item.id = 'thread:' + t.id;
      item.description = [
        lv.line >= 0 ? 'L' + (lv.line + 1) : null,
        t.messages[0]?.author,
        replies > 0 ? `${replies} ${replies === 1 ? 'reply' : 'replies'}` : null,
        lv.status === 'edited' ? 'text changed' : null,
        lv.status === 'detached' ? 'detached' : null,
      ]
        .filter(Boolean)
        .join(' · ');
      item.tooltip = (isSuggestion(t) ? describe(t) : `"${t.exact}"`) + '\n\n' + t.messages.filter((m) => m.text).map((m) => `${m.author}: ${m.text}`).join('\n\n');
      const color = t.importance ? new vscode.ThemeColor(`marginalia.${t.importance}ImportanceOverviewRuler`) : undefined;
      if (t.outcome) item.description = [t.outcome === 'accepted' ? 'accepted' : 'rejected', item.description].filter(Boolean).join(' · ');
      item.iconPath = t.resolved ? new vscode.ThemeIcon(t.outcome === 'rejected' ? 'close' : 'check') : new vscode.ThemeIcon(lv.status === 'detached' ? 'warning' : isSuggestion(t) ? 'edit' : 'comment', color);
      // an accepted edit is already in the file, so it cannot be reopened
      item.contextValue = t.outcome === 'accepted' ? 'accepted' : t.resolved ? 'resolved' : 'open';
      item.command = { command: 'marginalia.reveal', title: 'Open comment', arguments: [t.id] };
      return item;
    },
  };
  const view = vscode.window.createTreeView('marginalia.threads', { treeDataProvider: provider });

  const storageChanged = new vscode.EventEmitter();
  const storageView = vscode.window.createTreeView('marginalia.storage', {
    treeDataProvider: {
      onDidChangeTreeData: storageChanged.event,
      getTreeItem: (item) => item,
      getChildren: () => {
        const exists = lastText != null;
        const file = new vscode.TreeItem(storeName);
        file.iconPath = new vscode.ThemeIcon('file');
        file.tooltip = storePath;
        file.description = exists ? `${data.size} thread${data.size === 1 ? '' : 's'} · ${(Buffer.byteLength(lastText) / 1024).toFixed(1)} KB` : 'not created yet';
        if (exists) file.command = { command: 'vscode.open', title: 'Open comments file', arguments: [vscode.Uri.file(storePath)] };

        const place = new vscode.TreeItem('Folder');
        place.iconPath = new vscode.ThemeIcon('folder');
        place.description = tilde(root);
        place.tooltip = `${root}\nClick to show it in your file manager`;
        place.command = { command: 'revealFileInOS', title: 'Show in file manager', arguments: [vscode.Uri.file(exists ? storePath : root)] };

        const row = new vscode.TreeItem(sharing.label);
        row.iconPath = new vscode.ThemeIcon(sharing.icon);
        row.description = sharing.note;
        row.tooltip = 'Comments are only a text file in your project. Co-authors see them when the file is committed and pushed.';

        const who = new vscode.TreeItem('Posting as');
        who.iconPath = new vscode.ThemeIcon('account');
        who.description = author;
        who.tooltip = 'Taken from git config user.name. Click to change it in settings.';
        who.command = { command: 'workbench.action.openSettings', title: 'Open settings', arguments: ['marginalia.author'] };

        return [file, place, row, who];
      },
    },
  });

  const parsed = new Map(); // file -> its text with the squashed copy and line starts, reused while the text is unchanged
  const readFile = (rel) => {
    try {
      const full = path.join(root, rel);
      const info = fs.statSync(full);
      return info.isFile() && info.size <= MAX_FILE ? fs.readFileSync(full, 'utf8') : null;
    } catch {
      return null;
    }
  };

  function render(onlyFile) {
    try {
      const marks = new Map();
      const edits = new Map(); // file -> the struck and inserted text of its open suggested edits
      const files = new Map();
      for (const t of data.values()) {
        if (onlyFile && t.file !== onlyFile) continue;
        if (!files.has(t.file)) {
          const doc = vscode.workspace.textDocuments.find((d) => relOf(d.uri) === t.file);
          const text = doc ? doc.getText() : readFile(t.file);
          let entry = parsed.get(t.file);
          if (text === null) entry = null;
          else if (entry?.text !== text) entry = { text, sq: squash(text), starts: lineStarts(text) };
          if (entry) Object.assign(entry, { open: !!doc, version: doc?.version });
          if (entry) parsed.set(t.file, entry);
          else parsed.delete(t.file);
          files.set(t.file, entry);
        }
        const file = files.get(t.file);
        const prev = live.get(t.id);
        const hint = prev?.start ?? t.offset;
        // in an open file the comment is moved along with each edit (see follow), so its text is only searched for when that is not known
        const kept = file?.open && prev?.tracked && prev.version === file.version && prev.size === file.text.length ? prev : null;
        // when the live anchor is lost, the stored one may still fit, e.g. after a co-author's re-anchor arrives with git pull
        const held = kept?.end > kept?.start ? kept : null;
        const found = (held && !held.replaced && held) || (file && (findAnchor(file.sq, prev?.anchor ?? t, hint) || (prev && findAnchor(file.sq, t, hint)))) || held;
        const growing = !!kept?.growing && (!found || (found.start === kept.start && found.end === kept.end));

        let lv;
        if (found) {
          const a = toPos(file.text, found.start, file.starts);
          const b = toPos(file.text, found.end, file.starts);
          const anchor = makeAnchor(file.text, found.start, found.end);
          // edited until the new wording is saved to the store
          const status = squash(anchor.exact).s === squash(t.exact).s ? 'exact' : 'edited';
          lv = { start: found.start, end: found.end, tracked: file.open, version: file.version, size: file.text.length, line: a.line, range: new vscode.Range(a.line, a.character, b.line, b.character), anchor, status, growing };
          if (isSuggestion(t)) {
            const { from: f, to: e, ...change } = changeAround(file.text, found.start, found.end, t.suggest);
            lv.change = change;
            const from = toPos(file.text, f, file.starts);
            const to = toPos(file.text, e, file.starts);
            const cut = new vscode.Range(from.line, from.character, to.line, to.character);
            if (!t.resolved) edits.set(t.file, [...(edits.get(t.file) || []), { cut, add: insertion(new vscode.Range(to.line, to.character, to.line, to.character), change.inserted, f < e) }]);
          } else if (!t.resolved) marks.set(t.file, [...(marks.get(t.file) || []), { range: lv.range, level: t.importance }]);
        } else {
          // a comment whose text was deleted keeps its place, so text typed or undone there brings it back
          lv = { start: hint, end: hint, tracked: !!kept, version: kept?.version, size: kept?.size, line: -1, range: undefined, anchor: prev?.anchor ?? t, status: 'detached', growing };
        }
        live.set(t.id, lv);

        const sig = [t.file, t.messages.length, t.resolved, t.outcome, t.importance, lv.status, lv.line, lv.change?.removed, lv.change?.inserted].join('|');
        if (shown.get(t.id) !== sig) {
          shown.set(t.id, sig);
          changed = true;
        }
      }

      for (const editor of vscode.window.visibleTextEditors) {
        const rel = relOf(editor.document.uri);
        if (onlyFile && rel !== onlyFile) continue;
        const here = enabled(editor.document) ? marks.get(rel) || [] : [];
        for (const [level, style] of styles) editor.setDecorations(style, here.filter((m) => m.level === level).map((m) => m.range));
        const changes = enabled(editor.document) ? edits.get(rel) || [] : [];
        editor.setDecorations(struck, changes.map((e) => e.cut).filter((r) => !r.isEmpty));
        editor.setDecorations(added, changes.map((e) => e.add.range));
        const key = editor.document.uri.toString();
        const was = JSON.stringify(hints.get(key) || []);
        hints.set(key, changes.map((e) => e.add));
        if (JSON.stringify(hints.get(key)) !== was) hintsChanged.fire();
      }

      if (changed) {
        changed = false;
        treeChanged.fire();
        const open = [...data.values()].filter((t) => !t.resolved).length;
        view.badge = open ? { value: open, tooltip: `${open} open comment${open === 1 ? '' : 's'} or suggested edit${open === 1 ? '' : 's'}` } : undefined;
        pushCards();
      }
    } catch (e) {
      out.appendLine(e.stack);
    }
  }

  // Rereads the store when it changed (or when forced), then refreshes
  let storeProblem = null;
  async function reload(force) {
    try {
      let text = null;
      try {
        text = read(storePath);
        storeProblem = null;
      } catch (e) {
        if (storeProblem !== e.message) vscode.window.showWarningMessage(`Marginalia: ${e.message}.`);
        storeProblem = e.message;
      }
      if (text === lastText && force !== true) return;
      lastText = text;
      data = text === null ? new Map() : parse(text);
      for (const id of [...shown.keys()]) {
        if (data.has(id)) continue;
        shown.delete(id);
        live.delete(id);
        if (activeId === id) activeId = null;
        changed = true;
      }
    } catch (e) {
      out.appendLine(e.stack);
    }
    return refresh();
  }

  // Redraws the comments from the files as they are now and rechecks whether git shares the store, without rereading it
  async function refresh() {
    render();
    return checkSharing();
  }

  async function checkSharing() {
    if (!storageView.visible) return;
    let [label, note, icon] = ['Stays on this computer', 'not in a git repository', 'device-desktop'];
    // git runs next to the store, which exists whenever lastText is set
    const [dir, base] = [path.dirname(storePath), path.basename(storePath)];
    const inRepo = lastText !== null && (await git(dir, 'rev-parse', '--is-inside-work-tree')) !== null;
    if (lastText === null) [label, note, icon] = ['Nothing saved yet', 'created with your first comment', 'circle-outline'];
    else if (!vscode.workspace.isTrusted) note = 'git is not checked in an untrusted folder';
    else if (inRepo && (await git(dir, 'check-ignore', '-q', base)) !== null) note = 'ignored by git';
    else if (inRepo && (await git(dir, 'ls-files', '--error-unmatch', base)) !== null) {
      label = 'Shared through git';
      note = (await git(dir, 'diff', '--quiet', 'HEAD', '--', base)) !== null ? 'committed' : 'new comments not committed yet';
      icon = 'source-control';
    } else if (inRepo) [label, note, icon] = ['Not shared yet', 'git add and commit it so co-authors can see it', 'info'];
    sharing = { label, note, icon };
    storageChanged.fire();
  }

  // Works out the root and author from settings and git, then reads that root's store
  let runs = 0;
  async function configure(e) {
    if (e && !e.affectsConfiguration('marginalia')) return;
    const run = ++runs;
    const config = vscode.workspace.getConfiguration('marginalia');
    // --show-cdup keeps the folder's path as VS Code spells it, where --show-toplevel would resolve a symlink in it
    const top = path.resolve(folder, config.get('root') || (await git(folder, 'rev-parse', '--show-cdup')) || '.');
    const name = config.get('author') || (await git(top, 'config', 'user.name')) || os.userInfo().username;
    if (run !== runs) return; // a newer run has started
    // the store's path is relative to the root unless it is absolute, and ~ is the home folder
    const where = String(config.get('commentsFile') || '').trim() || '.comments.jsonl';
    const next = path.resolve(top, where.replace(/^~(?=$|[\\/])/, os.homedir()));
    const [was, sameRoot] = [storePath, top === root];
    if (!sameRoot) {
      pending = null; // a comment being typed survives other setting changes
      currentFile = null;
    }
    root = top;
    storePath = next;
    author = name;
    const rel = path.relative(root, storePath);
    const inside = rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
    storeName = inside ? rel.split(path.sep).join('/') : tilde(storePath);
    watchers.forEach((w) => w.dispose());
    const store = vscode.workspace.createFileSystemWatcher(inside ? new vscode.RelativePattern(vscode.Uri.file(root), storeName) : new vscode.RelativePattern(vscode.Uri.file(path.dirname(storePath)), path.basename(storePath)));
    store.onDidChange(reload);
    store.onDidCreate(reload);
    store.onDidDelete(reload);
    selector = [config.get('files')].flat().filter((glob) => glob && typeof glob === 'string').map((glob) => ({ scheme: 'file', pattern: new vscode.RelativePattern(vscode.Uri.file(root), glob) }));
    // so a file that is not open is redrawn when it changes on disk, as after a git pull
    const files = selector.map(({ pattern }) => vscode.workspace.createFileSystemWatcher(pattern));
    const fromDisk = (uri) => touch(uri, true);
    for (const w of files) {
      w.onDidChange(fromDisk);
      w.onDidCreate(fromDisk);
      w.onDidDelete(touch);
    }
    watchers = [store, ...files];
    setFileKey(vscode.window.activeTextEditor);
    live.clear();
    shown.clear();
    parsed.clear();
    activeId = null;
    changed = true;
    out.appendLine(`root: ${root}`);
    out.appendLine(`comments file: ${storePath}`);
    out.appendLine(`author: ${author}`);
    await reload(true);
    if (!currentFile) setFileKey(vscode.window.activeTextEditor); // now that the comments are known
    out.appendLine(`threads loaded: ${data.size}`);
    // when only marginalia.commentsFile changed, offer to bring the comments already saved along, without waiting for the answer
    if (e && sameRoot && was !== storePath && lastText === null && safeRead(was)) offerMove(was, storePath);
  }

  const safeRead = (file) => {
    try {
      return read(file);
    } catch {
      return null;
    }
  };
  function offerMove(from, to) {
    const name = storeName;
    vscode.window.showInformationMessage(`Marginalia: comments are now saved in ${name}. Move the comments already in ${tilde(from)} there?`, 'Move').then(async (answer) => {
      if (answer !== 'Move' || storePath !== to || fs.existsSync(to) || !safeRead(from)) return;
      try {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        try {
          fs.renameSync(from, to);
        } catch (e) {
          if (e.code !== 'EXDEV') throw e;
          fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
          fs.rmSync(from);
        }
      } catch (e) {
        return vscode.window.showErrorMessage(`Marginalia: could not move the comments to ${name}: ${e.message}`);
      }
      out.appendLine(`moved ${from} to ${to}`);
      return reload(true);
    });
  }

  async function reveal(id) {
    const t = data.get(id);
    if (!t) return;
    activeId = id;
    if (cardsPanel) cardsPanel.webview.postMessage({ type: 'active', id });
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, t.file))).catch(() => null);
    if (!doc) return vscode.window.showWarningMessage(`Marginalia: cannot open ${t.file}, it may have been moved or deleted.`);
    const at = live.get(id)?.range?.start;
    await vscode.window.showTextDocument(doc, { selection: at ? new vscode.Range(at, at) : undefined });
  }

  // Accepts or rejects suggested edits. Accepting puts their text in the file, as an edit that can be undone, and is skipped for any whose text is not found
  async function decide(ids, outcome) {
    if (outcome !== 'accepted' && outcome !== 'rejected') return;
    let list = ids.map((id) => data.get(id)).filter((t) => isSuggestion(t) && !t.resolved);
    if (!list.length) return;
    if (outcome === 'accepted') {
      const docs = new Map();
      for (const file of new Set(list.map((t) => t.file))) {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, file))).catch(() => null);
        if (doc) docs.set(file, doc);
        if (doc && docs.size === 1) await vscode.window.showTextDocument(doc, { preserveFocus: true, preview: false });
        dirty.delete(file);
        render(file);
      }
      const taken = [];
      const placed = list.filter((t) => {
        const lv = live.get(t.id);
        if (!docs.has(t.file) || !lv?.range || taken.some((o) => o.file === t.file && o.start < lv.end && lv.start < o.end)) return false;
        taken.push({ file: t.file, start: lv.start, end: lv.end });
        return true;
      });
      if (placed.length < list.length) {
        const n = list.length - placed.length;
        vscode.window.showInformationMessage(`Marginalia: ${n === 1 && list.length === 1 ? 'this suggested edit' : n + ' suggested edit' + (n === 1 ? '' : 's')} could not be accepted, because the text ${n === 1 ? 'it changes' : 'they change'} was not found or overlaps another edit.`);
      }
      list = placed;
      const changed = list.filter((t) => live.get(t.id).status === 'edited');
      if (changed.length) {
        const answer = await vscode.window.showWarningMessage(
          changed.length === 1 ? 'The text has changed since this edit was suggested.' : `The text of ${changed.length} of these suggested edits has changed since they were made.`,
          { modal: true, detail: 'Accepting replaces the text as it is now with the suggested text.' },
          'Accept anyway'
        );
        if (answer !== 'Accept anyway') list = list.filter((t) => !changed.includes(t));
      }
      if (!list.length) return;
      const edit = new vscode.WorkspaceEdit();
      for (const t of list) edit.replace(docs.get(t.file).uri, live.get(t.id).range, t.suggest);
      if (!(await vscode.workspace.applyEdit(edit))) return vscode.window.showErrorMessage('Marginalia: the suggested text could not be put in the file.');
    }
    let wrote = false;
    for (const t of list) wrote = write('status', t.id, { resolved: true, outcome }) || wrote;
    if (wrote) return reload();
  }
  const decideAll = (file, outcome) => decide([...data.values()].filter((t) => t.file === file && isSuggestion(t) && !t.resolved).map((t) => t.id), outcome);

  const cardsProvider = {
    resolveWebviewView(panel) {
      cardsPanel = panel;
      cardsReady = false;
      const media = vscode.Uri.joinPath(context.extensionUri, 'media');
      const nonce = crypto.randomBytes(16).toString('hex');
      panel.webview.options = { enableScripts: true, localResourceRoots: [media] };
      panel.webview.html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'cards.css'))}">
</head>
<body>
<div id="root"></div>
<script nonce="${nonce}" src="${panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'cards.js'))}"></script>
</body>
</html>`;

      const listeners = [
        panel.webview.onDidReceiveMessage(async (msg) => {
          if (msg.type === 'ready') {
            cardsReady = true;
            return pushCards();
          }
          if (msg.type === 'decideAll' && typeof msg.file === 'string') return decideAll(msg.file, msg.outcome);
          if (msg.type === 'cancel') {
            pending = null;
            return pushCards();
          }
          if (msg.type === 'create') {
            const suggesting = pending?.original !== undefined;
            if (typeof msg.text !== 'string' || (!suggesting && !msg.text.trim())) return;
            if (suggesting && typeof msg.suggest !== 'string') return;
            if (suggesting && msg.suggest === pending.original) {
              vscode.window.showInformationMessage('Marginalia: change the text in the box to suggest an edit.');
              return panel.webview.postMessage({ type: 'restore', id: 'new', text: msg.text });
            }
            if (!pending) {
              vscode.window.showInformationMessage('Marginalia: the comment could not be added, select the text again. What you typed is kept.');
              return panel.webview.postMessage({ type: 'restore', id: 'new', text: msg.text });
            }
            const id = crypto.randomBytes(4).toString('hex');
            const { file, anchor, offset } = pending;
            const importance = LEVELS.includes(msg.importance) ? msg.importance : undefined;
            const suggest = suggesting ? msg.suggest : undefined;
            if (!write('thread', id, { file, ...anchor, offset, importance, suggest, text: msg.text.trim() })) return panel.webview.postMessage({ type: 'restore', id: 'new', text: msg.text });
            pending = null;
            activeId = id;
            focusReply = id;
            return reload();
          }
          if (!data.has(msg.id)) {
            if (msg.type === 'reply' && typeof msg.text === 'string' && msg.text.trim()) vscode.window.showInformationMessage(`Marginalia: this comment was deleted, so your reply was not posted. It said: ${msg.text.trim()}`);
            return;
          }
          if (msg.type === 'focus') {
            activeId = msg.id;
            return;
          }
          if (msg.type === 'go') return reveal(msg.id);
          if (msg.type === 'resolve') return record('status', msg.id, { resolved: msg.resolved === true });
          if (msg.type === 'decide') return decide([msg.id], msg.outcome);
          if (msg.type === 'importance') return setImportance(msg.id, msg.level);
          if (msg.type === 'reply' && typeof msg.text === 'string' && msg.text.trim()) return record('reply', msg.id, { text: msg.text.trim() }) || panel.webview.postMessage({ type: 'restore', id: msg.id, text: msg.text });
          if (msg.type === 'delete') {
            const answer = await vscode.window.showWarningMessage('Delete this comment thread?', { modal: true, detail: 'It is removed for everyone who gets this comments file.' }, 'Delete');
            if (answer === 'Delete') return record('delete', msg.id);
          }
        }),
        // a hidden panel is unloaded, and asks for the comments again when it is shown
        panel.onDidChangeVisibility(() => {
          if (!panel.visible) cardsReady = false;
        }),
      ];
      panel.onDidDispose(() => {
        listeners.forEach((l) => l.dispose());
        if (cardsPanel === panel) cardsPanel = undefined;
      });
    },
  };

  // lets menus and the keybinding tell whether comments are on for the file in the editor, and tells the Review panel which file that is
  const setFileKey = (editor) => {
    vscode.commands.executeCommand('setContext', 'marginalia.enabledFile', !!editor && enabled(editor.document));
    const rel = editor && relOf(editor.document.uri);
    // a glance at a file that cannot have comments, such as a settings file, leaves the panel on the last one
    if (!rel || rel === currentFile || !(enabled(editor.document) || [...data.values()].some((t) => t.file === rel))) return;
    currentFile = rel;
    if (cardsPanel && cardsReady) cardsPanel.webview.postMessage({ type: 'file', file: rel });
  };

  // Stores the current wording of comments in this file whose commented text changed since it was last stored
  const saveAnchors = (rel) => {
    let wrote = false;
    for (const t of data.values()) {
      const lv = live.get(t.id);
      if (t.file === rel && lv?.status === 'edited') wrote = write('anchor', t.id, { ...lv.anchor, offset: lv.start }) || wrote;
    }
    if (wrote) reload();
  };

  // Moves the comments in an open file along with an edit, the way Overleaf does, so rewording their text or the text around them keeps them on it.
  // Text typed where the commented text was edited becomes part of the comment, and text typed just before or after it does not,
  // except while the comment's text is being typed afresh after it was deleted or typed over
  const follow = (rel, changes, version) => {
    for (const t of data.values()) {
      const lv = live.get(t.id);
      if (t.file !== rel || !lv?.tracked) continue;
      let { start, end, size, growing, replaced } = lv;
      // the changes are counted from the text before the edit, so the last one is applied first
      for (const c of [...changes].sort((x, y) => y.rangeOffset - x.rangeOffset)) {
        const o = c.rangeOffset;
        const l = c.rangeLength;
        const n = typeof c.text === 'string' ? c.text.length : NaN;
        const over = l > 0 && o <= start && o + l >= end;
        // the whole file reloading, as after a git pull, or a long paste over the comment is left to the text search
        if (!Number.isInteger(o) || !Number.isInteger(l) || isNaN(n) || (over && ((o === 0 && l === size) || n > 3 * (end - start) + 200))) {
          lv.tracked = false;
          break;
        }
        size += n - l;
        if (over || (start === end && l === 0 && o === start)) {
          // what is typed in place of the commented text becomes its text, though the old text is still looked for first in case it was only moved
          const lead = n - c.text.trimStart().length;
          start = o + lead;
          end = Math.max(start, o + n - (n - c.text.trimEnd().length));
          growing = true;
          replaced = replaced || over;
          continue;
        }
        if (growing && l === 0 && o === end) {
          end += n;
          continue;
        }
        if (o > end || o + l < start) growing = false;
        if (start >= o + l) start += n - l;
        else if (start >= o) start = o;
        if (end > o + l) end += n - l;
        else if (end > o) end = o + n;
      }
      if (lv.tracked) Object.assign(lv, { start, end, size, version, growing, replaced });
    }
  };

  // what is open may differ from the file on disk, so its comments are found again by their text
  const untrack = (doc) => {
    for (const t of data.values()) if (t.file === relOf(doc.uri) && live.has(t.id)) live.get(t.id).tracked = false;
    touch(doc.uri);
  };

  const dirty = new Set();
  const onDisk = new Set(); // files changed outside VS Code, such as by another program or a git pull
  let timer;
  const touch = (uri, fromDisk) => {
    const rel = relOf(uri);
    if (!rel) return;
    dirty.add(rel);
    if (fromDisk === true) onDisk.add(rel);
    clearTimeout(timer);
    timer = setTimeout(() => {
      for (const f of dirty) {
        render(f);
        // a file with unsaved changes in VS Code is stored when it is saved
        if (onDisk.has(f) && !vscode.workspace.textDocuments.some((d) => relOf(d.uri) === f && d.isDirty)) saveAnchors(f);
      }
      dirty.clear();
      onDisk.clear();
    }, 300);
  };

  context.subscriptions.push(
    out,
    ...styles.values(),
    struck,
    added,
    view,
    storageView,
    treeChanged,
    storageChanged,
    { dispose: () => clearTimeout(timer) },
    { dispose: () => watchers.forEach((w) => w.dispose()) }
  );

  // the extension used to be latex-comments: copy each old setting to the new name at every scope where the new one is unset,
  // once per scope, so a setting the user later resets is not copied back
  const folderUri = vscode.Uri.file(folder);
  const scopes = { globalValue: vscode.ConfigurationTarget.Global, workspaceValue: vscode.ConfigurationTarget.Workspace, workspaceFolderValue: vscode.ConfigurationTarget.WorkspaceFolder };
  const migrated = (scope) => (scope === 'globalValue' ? context.globalState : context.workspaceState);
  const pendingScopes = Object.keys(scopes).filter((scope) => !migrated(scope).get('marginalia.migratedSettings'));
  for (const key of ['files', 'root', 'author']) {
    const was = vscode.workspace.getConfiguration('latexComments', folderUri).inspect(key) || {};
    const now = vscode.workspace.getConfiguration('marginalia', folderUri).inspect(key) || {};
    for (const scope of pendingScopes) {
      const target = scopes[scope];
      // in a single-folder window the folder's settings are also the workspace's, so they are copied once
      if (was[scope] === undefined || now[scope] !== undefined || (scope === 'workspaceFolderValue' && was[scope] === was.workspaceValue)) continue;
      await vscode.workspace.getConfiguration('marginalia', folderUri).update(key, was[scope], target).then(
        () => out.appendLine(`copied setting latexComments.${key} to marginalia.${key}`),
        (e) => out.appendLine(`could not copy setting latexComments.${key}: ${e.message}`)
      );
    }
  }
  for (const scope of pendingScopes) await migrated(scope).update('marginalia.migratedSettings', true);

  // nothing below runs before the root is known
  await configure();

  context.subscriptions.push(
    storageView.onDidChangeVisibility((e) => e.visible && refresh()),
    // files changed while away are redrawn by their watchers, so only the store and git status are checked here
    vscode.window.onDidChangeWindowState((e) => e.focused && reload().then(checkSharing)),
    vscode.workspace.onDidChangeConfiguration(configure),
    vscode.workspace.onDidGrantWorkspaceTrust(() => configure()),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (!e.contentChanges.length) return;
      follow(relOf(e.document.uri), e.contentChanges, e.document.version);
      touch(e.document.uri);
    }),
    vscode.workspace.onDidOpenTextDocument(untrack),
    vscode.workspace.onDidCloseTextDocument(untrack),
    vscode.window.onDidChangeVisibleTextEditors((editors) => editors.forEach((e) => touch(e.document.uri))),
    vscode.window.onDidChangeActiveTextEditor(setFileKey),
    vscode.languages.registerInlayHintsProvider(
      { scheme: 'file' },
      {
        onDidChangeInlayHints: hintsChanged.event,
        provideInlayHints: (doc) =>
          (enabled(doc) ? hints.get(doc.uri.toString()) || [] : []).map((add) => {
            const hint = new vscode.InlayHint(add.range.start, add.text);
            hint.paddingLeft = add.gap;
            hint.tooltip = 'Suggested text';
            return hint;
          }),
      }
    ),
    vscode.languages.registerHoverProvider(
      { scheme: 'file' },
      {
        provideHover(doc, position) {
          if (!enabled(doc)) return;
          const rel = relOf(doc.uri);
          const here = [...data.values()].filter((t) => covers(t, rel, position));
          if (!here.length) return;
          const cards = here.map((t) => {
            const md = new vscode.MarkdownString('', true);
            md.isTrusted = { enabledCommands: ['marginalia.resolve', 'marginalia.reply', 'marginalia.setImportance', 'marginalia.accept', 'marginalia.reject'] };
            const arg = encodeURIComponent(JSON.stringify([t.id]));
            const suggestion = isSuggestion(t);
            t.messages.forEach((m, i) => {
              const d = new Date(m.ts);
              if (i) md.appendMarkdown('\n\n');
              md.appendMarkdown('**').appendText(m.author).appendMarkdown('** ');
              md.appendText(isNaN(d) ? '' : d.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }));
              if (!i && suggestion) {
                md.appendMarkdown(`&nbsp;&nbsp;[$(check) Accept](command:marginalia.accept?${arg})&nbsp;&nbsp;[$(close) Reject](command:marginalia.reject?${arg})`);
                const { removed, inserted } = changeIn(t);
                md.appendMarkdown('\n\n');
                if (removed.trim()) md.appendMarkdown('Remove ~~').appendText(oneLine(removed)).appendMarkdown('~~');
                if (removed.trim() && inserted.trim()) md.appendMarkdown(', add ');
                else if (inserted.trim()) md.appendMarkdown('Add ');
                if (inserted.trim()) md.appendMarkdown('**').appendText(oneLine(inserted)).appendMarkdown('**');
              }
              if (!i && !suggestion) md.appendMarkdown(`&nbsp;&nbsp;[$(check) Resolve](command:marginalia.resolve?${arg})`);
              if (m.text) md.appendMarkdown('\n\n').appendText(m.text);
            });
            if (live.get(t.id).status === 'edited') md.appendMarkdown(suggestion ? '\n\n_The text has changed since this edit was suggested_' : '\n\n_Commented text has changed_');
            md.appendMarkdown(`\n\n[$(reply) Reply](command:marginalia.reply?${arg})&nbsp;&nbsp;[$(circle-filled) ${t.importance ? LABELS[t.importance] + ' importance' : 'Set importance'}](command:marginalia.setImportance?${arg})`);
            return md;
          });
          return new vscode.Hover(cards, live.get(here[0].id).range);
        },
      }
    ),
    vscode.window.registerWebviewViewProvider('marginalia.cards', cardsProvider),
    vscode.window.onDidChangeTextEditorSelection((e) => {
      const rel = relOf(e.textEditor.document.uri);
      if (!rel || !enabled(e.textEditor.document)) return;
      const cursor = e.selections[0].active;
      const current = data.get(activeId);
      const id = current && covers(current, rel, cursor) ? activeId : ([...data.values()].find((t) => covers(t, rel, cursor))?.id ?? null);
      if (id === activeId) return;
      activeId = id;
      if (cardsPanel) cardsPanel.webview.postMessage({ type: 'active', id });
    }),

    vscode.workspace.onDidSaveTextDocument((d) => {
      const rel = relOf(d.uri);
      if (!rel) return;
      // render now so a save right after typing does not store the anchor from before the debounce
      dirty.delete(rel);
      render(rel);
      saveAnchors(rel);
    }),

    // comments follow a file or folder renamed or moved in VS Code
    vscode.workspace.onDidRenameFiles((e) => {
      let wrote = false;
      for (const { oldUri, newUri } of e.files) {
        const from = relOf(oldUri);
        const to = relOf(newUri);
        if (!from || !to) continue;
        for (const t of data.values()) {
          if (t.file === from || t.file.startsWith(from + '/')) wrote = write('move', t.id, { file: to + t.file.slice(from.length) }) || wrote;
        }
      }
      if (wrote) reload();
    }),

    vscode.commands.registerCommand('marginalia.reload', () => reload(true)),
    vscode.commands.registerCommand('marginalia.reveal', reveal),

    ...[
      ['addOnSelection', false],
      ['suggestOnSelection', true],
    ].map(([name, suggesting]) => vscode.commands.registerCommand(`marginalia.${name}`, async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const doc = editor.document;
      const rel = relOf(doc.uri);
      if (!rel) {
        vscode.window.showWarningMessage(`Marginalia: this file is not saved inside the comments root (${root}).`);
        return;
      }
      if (!enabled(doc)) {
        vscode.window.showInformationMessage('Marginalia: comments are off for this file type. Right-click in the file and choose "Enable comments for this file type".');
        return;
      }
      let range = editor.selection;
      if (range.isEmpty) range = doc.lineAt(range.start.line).range;
      const offset = doc.offsetAt(range.start);
      const anchor = makeAnchor(doc.getText(), offset, doc.offsetAt(range.end));
      if (!anchor.exact.trim()) {
        vscode.window.showInformationMessage(`Marginalia: select some text to ${suggesting ? 'suggest an edit to' : 'comment on'}.`);
        return;
      }
      // offset tells apart copies of the text with the same surroundings; original is the text a suggested edit starts from
      pending = { file: rel, line: range.start.line, anchor, offset, original: suggesting ? doc.getText(range) : undefined };
      await vscode.commands.executeCommand('marginalia.cards.focus');
      pushCards();
    })),

    // from the popup the suggestion is given; from the command palette it is the one the cursor is in
    ...['accept', 'reject'].map((name) =>
      vscode.commands.registerCommand(`marginalia.${name}`, (arg) => {
        const id = typeof arg === 'string' ? arg : (arg?.id ?? activeId);
        if (!isSuggestion(data.get(id))) return vscode.window.showInformationMessage('Marginalia: put the cursor in a suggested edit first.');
        return decide([id], name + 'ed');
      })
    ),
    ...['acceptAll', 'rejectAll'].map((name) =>
      vscode.commands.registerCommand(`marginalia.${name}`, (arg) => {
        const rel = typeof arg === 'string' ? arg : vscode.window.activeTextEditor && relOf(vscode.window.activeTextEditor.document.uri);
        if (rel) return decideAll(rel, name === 'acceptAll' ? 'accepted' : 'rejected');
      })
    ),

    vscode.commands.registerCommand('marginalia.enableFileType', async () => {
      const doc = vscode.window.activeTextEditor?.document;
      const ext = doc && relOf(doc.uri) && path.extname(doc.uri.fsPath);
      if (!ext) {
        vscode.window.showInformationMessage(`Marginalia: open a file inside ${root} whose name ends in an extension, such as notes.md.`);
        return;
      }
      const globs = selector.map((filter) => filter.pattern.pattern);
      if (!globs.includes('**/*' + ext)) await vscode.workspace.getConfiguration('marginalia').update('files', [...globs, '**/*' + ext], vscode.ConfigurationTarget.Workspace);
      vscode.window.showInformationMessage(`Marginalia: comments are on for ${ext} files.`);
    }),

    ...[
      ['resolve', true],
      ['reopen', false],
    ].map(([name, resolved]) =>
      vscode.commands.registerCommand(`marginalia.${name}`, (arg) => {
        const id = typeof arg === 'string' ? arg : arg?.id;
        if (data.has(id)) return record('status', id, { resolved });
      })
    ),

    vscode.commands.registerCommand('marginalia.setImportance', async (arg) => {
      const id = typeof arg === 'string' ? arg : (arg?.id ?? activeId);
      const t = data.get(id);
      if (!t) return vscode.window.showInformationMessage('Marginalia: put the cursor in commented text first.');
      const picked = await vscode.window.showQuickPick(
        ['', ...LEVELS].map((level) => ({ label: (level === t.importance ? '$(check) ' : '') + (level ? LABELS[level] : 'Normal'), level })),
        { title: 'Importance of this comment' }
      );
      if (picked) setImportance(id, picked.level);
    }),

    vscode.commands.registerCommand('marginalia.reply', async (arg) => {
      const id = typeof arg === 'string' ? arg : arg?.id;
      if (!data.has(id)) return;
      activeId = id;
      focusReply = id;
      await vscode.commands.executeCommand('marginalia.cards.focus');
      pushCards();
    })
  );
}

module.exports = { activate };
