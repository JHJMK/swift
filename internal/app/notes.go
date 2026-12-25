package app

import (
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/egoist/mygo/ui/richtext"
)

// The quick note page is a row of tabs: the quick note first, then the
// Markdown files opened from outside the vault. The quick note keeps its
// own note.json; the other tabs live in .swift/note-tabs.json, so opening
// a file never hides what was written in the quick note.

// loadNoteTabs reads the tabs once. The quick note comes first, then the
// files opened from outside, including the temporary note of earlier
// versions.
func (a *app) loadNoteTabs() {
	if a.notesLoaded || a.vault == nil {
		return
	}
	a.notesLoaded = true
	title, body, err := a.vault.ReadNote()
	if err != nil {
		a.setError(err)
	}
	quick := NoteTab{Title: title, Body: body}
	tabs, active, err := a.vault.ReadNoteTabs()
	if err != nil {
		a.setError(err)
	}
	migrated := false
	if oldTitle, oldBody, oldSource, err := a.vault.ReadNoteImport(); err == nil && (oldSource != "" || oldBody != "") {
		// The one temporary note of earlier versions becomes a tab, unless
		// its file already has one.
		known := false
		for _, tab := range tabs {
			if tab.Source == oldSource {
				known = true
				break
			}
		}
		if !known {
			tabs = append(tabs, NoteTab{Title: oldTitle, Body: oldBody, Source: oldSource})
		}
		migrated = true
	}
	// One tab per file, keeping the first.
	seen := map[string]bool{}
	kept := tabs[:0]
	for _, tab := range tabs {
		if tab.Source == "" || seen[tab.Source] {
			continue
		}
		seen[tab.Source] = true
		kept = append(kept, tab)
	}
	// A tab of a file opened from outside shows what the file holds now:
	// the copy kept here is a cache, and the file may have changed in
	// another editor since it was last opened.
	for i := range kept {
		if kept[i].Source == "" {
			continue
		}
		if raw, err := os.ReadFile(kept[i].Source); err == nil {
			kept[i].Body = string(raw)
		}
	}
	a.noteTabs = append([]NoteTab{quick}, kept...)
	a.noteActive = active
	if a.noteActive < 0 || a.noteActive >= len(a.noteTabs) {
		a.noteActive = 0
	}
	if migrated {
		_ = a.vault.ClearNoteImport()
		a.saveNoteTabs()
	}
}

// saveNoteTabs stores the tabs and the active one.
func (a *app) saveNoteTabs() {
	if a.vault == nil || !a.notesLoaded {
		return
	}
	if err := a.vault.WriteNoteTabs(a.openedTabs(), a.noteActive); err != nil {
		a.setError(err)
	}
}

// openedTabs are the tabs of files opened from outside the vault: every
// tab but the quick note.
func (a *app) openedTabs() []NoteTab {
	if len(a.noteTabs) <= 1 {
		return nil
	}
	return a.noteTabs[1:]
}

// noteTabIndex returns the tab holding source, "" for the quick note, or
// -1.
func (a *app) noteTabIndex(source string) int {
	for i := range a.noteTabs {
		if a.noteTabs[i].Source == source {
			return i
		}
	}
	return -1
}

// noteTabTitle is the title a tab shows: its own, or 小记 for the empty
// quick note.
func (a *app) noteTabTitle(index int) string {
	if index < 0 || index >= len(a.noteTabs) {
		return "小记"
	}
	title := strings.TrimSpace(a.noteTabs[index].Title)
	if title != "" {
		return title
	}
	if index == 0 {
		return "小记"
	}
	return externalDocTitle(a.noteTabs[index].Source)
}

// setNoteTab keeps the tab of source in step with the page.
func (a *app) setNoteTab(source, title, body string) {
	index := a.noteTabIndex(source)
	if index < 0 {
		return
	}
	a.noteTabs[index].Title = title
	a.noteTabs[index].Body = body
}

// openNoteTab shows one tab of the quick note page, after saving the tab
// that is open.
func (a *app) openNoteTab(index int) {
	a.loadNoteTabs()
	if len(a.noteTabs) == 0 {
		return
	}
	if index < 0 || index >= len(a.noteTabs) {
		index = 0
	}
	tab := a.noteTabs[index]
	if a.doc != nil && a.doc.Note && a.doc.Source == tab.Source {
		if a.noteActive != index {
			a.noteActive = index
			a.saveNoteTabs()
			a.update()
		}
		return
	}
	a.allKBs = false
	a.flushTitle()
	a.flushDoc()
	title := a.noteTabTitle(index)
	web := a.editorWeb && a.webView != nil
	var fences map[string]codeFenceInfo
	var document *richtext.Document
	saved := tab.Body
	if !web {
		text := richtext.ParseMarkdown(tab.Body)
		if strings.TrimSpace(tab.Body) == "" {
			text = richtext.NewText("")
		}
		text = a.loadImages(text, "")
		text, fences = a.annotateCodeFences(text, tab.Body)
		document = a.newNativeDocument(text)
		saved = nativeMarkdown(document.Text(), fences)
	}
	a.doc = &docState{
		Note:       true,
		Temp:       tab.Source != "",
		Source:     tab.Source,
		Title:      title,
		Doc:        document,
		Saved:      saved,
		Markdown:   tab.Body,
		Web:        web,
		MTime:      time.Now(),
		codeFences: fences,
	}
	a.previewMode = false
	a.loadPageSettings(a.doc)
	a.doc.ShowTitle = true
	a.doc.TitleDraft = title
	a.selected = ""
	a.selectedIsDir = false
	a.findOpen = false
	a.noteActive = index
	a.saveNoteTabs()
	if web {
		a.sendWebOpen()
	} else {
		a.refocusEditor = true
	}
	a.update()
}

// openFileTab shows a file from outside the vault in its own tab, or the
// tab it already has.
func (a *app) openFileTab(source, title, body string) {
	a.loadNoteTabs()
	if index := a.noteTabIndex(source); index >= 0 {
		// The file is the source of truth: show what was just read, not
		// the copy the tab kept from an earlier visit.
		if a.noteTabs[index].Body != body {
			a.noteTabs[index].Body = body
			a.saveNoteTabs()
		}
		a.openNoteTab(index)
		return
	}
	a.noteTabs = append(a.noteTabs, NoteTab{Title: title, Body: body, Source: source})
	a.saveNoteTabs()
	a.openNoteTab(len(a.noteTabs) - 1)
	a.flashToast("已在新标签页打开 " + filepath.Base(source))
}

// closeNoteTab closes a tab of a file opened from outside the vault; the
// quick note stays.
func (a *app) closeNoteTab(index int) {
	a.loadNoteTabs()
	if index <= 0 || index >= len(a.noteTabs) {
		return
	}
	wasActive := a.noteActive == index
	a.noteTabs = append(a.noteTabs[:index], a.noteTabs[index+1:]...)
	if a.noteActive > index {
		a.noteActive--
	} else if wasActive {
		a.noteActive = index
		if a.noteActive >= len(a.noteTabs) {
			a.noteActive = len(a.noteTabs) - 1
		}
	}
	a.saveNoteTabs()
	if wasActive {
		a.openNoteTab(a.noteActive)
		return
	}
	a.update()
}

// openNote opens the quick note page on the quick note's tab.
func (a *app) openNote() {
	a.loadNoteTabs()
	a.allKBs = false
	if a.doc != nil && a.doc.Note {
		if a.noteActive != 0 {
			a.openNoteTab(0)
		}
		return
	}
	a.openNoteTab(0)
}

// writeNoteTab saves the open note tab: the quick note to note.json, the
// others to note-tabs.json. It returns why the write failed, if it did.
func (a *app) writeNoteTab(source, title, body string) error {
	a.loadNoteTabs()
	a.setNoteTab(source, title, body)
	if source == "" {
		return a.vault.WriteNote(title, body)
	}
	// The tab of a file opened from outside edits that file: keep the
	// cache in step, but write the file the author is looking at.
	if err := writeFileReplacing(source, body); err != nil {
		return err
	}
	return a.vault.WriteNoteTabs(a.openedTabs(), a.noteActive)
}

// writeFileReplacing writes path through a temporary file beside it, so an
// interrupted save never leaves half a document, and keeps the file's own
// permissions.
func writeFileReplacing(path, body string) error {
	mode := os.FileMode(0o644)
	if info, err := os.Stat(path); err == nil {
		mode = info.Mode().Perm()
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".swift-tmp-*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer os.Remove(name)
	if _, err := tmp.WriteString(body); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Chmod(mode); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(name, path)
}
