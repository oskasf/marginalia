# Changelog

## 0.1.12

- The new text of a suggested edit is shown in full in the editor again, and now follows word wrap: with wrapping on it wraps onto the next lines, with it off it runs on to the right as normal text does. It is drawn the way VS Code draws inlay hints, so it takes their colours (`editorInlayHint.foreground` and `editorInlayHint.background`). For LaTeX, Markdown and plain text files Marginalia lifts VS Code's length limit on inlay hints (`editor.inlayHints.maximumLength`); for other file types set it to 0 yourself to see long suggestions in full.

## 0.1.11

- Suggested edits are easier to read. They use your theme's diff colours, softer than before and right in light and dark themes, and long edits wrap in the Review panel. In the editor, where drawn text can't wrap, a long insertion shows its first few words and the hover popup and Review panel show all of it. A long author name on a card no longer pushes the buttons off the edge.

## 0.1.10

- The Review panel now shows the comments and suggested edits on the file you're working on, and follows you as you switch files. Buttons at the top switch between **This file** and **All files**, with a count of open ones on each, and a link at the bottom says how many open comments are on other files. Glancing at a file that can't have comments, such as settings, leaves the panel where it was. In **All files**, the file you're working on comes first.

## 0.1.9

- The comments file can now be moved or renamed with the new `marginalia.commentsFile` setting, for example to `.marginalia/comments.jsonl`. A relative path is inside the comments root, and a full path works too. The folder is created with your first comment, and when you change the setting Marginalia offers to move the comments already saved. The default is still `.comments.jsonl`.

## 0.1.8

- Suggested edits, like Overleaf's track changes. Select text and choose **Suggest edit on selection** (Ctrl+K Ctrl+E, Cmd+K Cmd+E on a Mac), type the new wording and press Enter. The old text is shown struck through and the new text after it, without changing the file. **Accept** puts the new text in the file and **Reject** discards it, from the card in the Review panel or the hover popup; **Accept all** and **Reject all** settle every suggestion in a file. Suggestions are stored in `.comments.jsonl` with a `suggest` field, so LLMs and scripts can write them too.

## 0.1.5

- Comments can be marked High, Medium or Low importance. Click the coloured dot on a card in the Review panel, choose one while writing a new comment, or use Set importance in the hover popup. The highlight, scrollbar mark, card edge and Comments list icon then show red, amber or green; normal comments stay purple. The colours can be changed under `workbench.colorCustomizations`. Older versions of Marginalia ignore the importance and show these comments as normal.

## 0.1.4

- A comment now stays put when you replace all of its text. Select the commented text, or more, and type over it, or delete it and type something new, and the comment moves onto what you type, even when you type it one key at a time. Before, it shrank to the first letter typed, or showed "Text not found" when the words around it were replaced too. If the old text turns up somewhere else, as after cut and paste, the comment still goes with it.

## 0.1.2

- Resolve and Delete in the Review panel now always respond to a click. Before, a click could be lost when the panel jumped back to a reply box as you clicked into it from the editor, or when the cards were redrawn while the mouse button was held down. The buttons also have a larger click area, so a click just beside the word no longer opens the comment instead.

## 0.1.1

- Comments in an open file now move with each edit, as on Overleaf, so they stay on their text when you rewrite it together with the words around it, or delete it and type something new in its place. Before, such edits could leave a comment detached, which often showed up after replying to it.

## 0.1.0

First public release.

- Overleaf-style comment threads on selected text, with replies, Resolve and Delete, shown as cards in the sidebar and in hover popups.
- Comments are stored in one plain text file, `.comments.jsonl`, at the top of your git repository, so they can be committed and shared with co-authors.
- Comments are attached to the text they quote, so they follow it through edits, reflowed paragraphs, git pulls, edits made outside VS Code, and files renamed or moved in VS Code.
- On for `.tex` files by default. Other file types can be turned on with "Enable comments for this file type" or the `marginalia.files` setting.
- Purple highlights and scrollbar marks, which can be changed with `marginalia.highlightBackground` and `marginalia.overviewRuler`.
- Settings from the earlier `latexComments.*` names are copied to `marginalia.*` once.
