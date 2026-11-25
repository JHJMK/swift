package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/egoist/mygo/ui"
)

// A Markdown file from outside the vault becomes a tab of the quick note
// page, while the quick note itself keeps its text.
func TestExternalFileOpensAsNoteTab(t *testing.T) {
	a, _, _ := newTestApp(t)
	a.ready = true
	if err := a.vault.WriteNote("原有小记", "小记正文\n"); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "外部文档.md")
	if err := os.WriteFile(path, []byte("# 外部\n\n外部正文\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	a.openExternalFile(path)
	if a.doc == nil || !a.doc.Note || !a.doc.Temp {
		t.Fatalf("doc = %+v", a.doc)
	}
	if a.doc.Source != path || a.doc.Title != "外部文档" {
		t.Fatalf("title = %q, source = %q", a.doc.Title, a.doc.Source)
	}
	if !strings.Contains(a.doc.Markdown, "外部正文") {
		t.Fatalf("markdown = %q", a.doc.Markdown)
	}
	if len(a.noteTabs) != 2 || a.noteActive != 1 {
		t.Fatalf("tabs = %d, active = %d", len(a.noteTabs), a.noteActive)
	}
	if a.noteTabTitle(0) != "原有小记" {
		t.Fatalf("the quick note tab was replaced: %q", a.noteTabTitle(0))
	}
	// The quick note on disk is untouched.
	if title, body, _ := a.vault.ReadNote(); title != "原有小记" || body != "小记正文\n" {
		t.Fatalf("quick note changed: %q %q", title, body)
	}
}

// A file of the vault shows its document instead of a note tab.
func TestExternalFileInVaultOpensDocument(t *testing.T) {
	a, _, rel := newTestApp(t)
	a.ready = true
	abs, err := a.vault.Abs(rel)
	if err != nil {
		t.Fatal(err)
	}
	a.openExternalFile(abs)
	if a.doc == nil || a.doc.Note || a.doc.Rel != rel {
		t.Fatalf("doc = %+v", a.doc)
	}
	if len(a.noteTabs) != 0 {
		t.Fatalf("a note tab was made for a document: %+v", a.noteTabs)
	}
}

// Editing a tab saves its text aside; 保存到 moves it into a knowledge
// base and closes the tab, leaving the quick note as it was.
func TestNoteTabSavesAsideAndToKnowledgeBase(t *testing.T) {
	a, _, _ := newTestApp(t)
	a.ready = true
	if err := a.vault.WriteNote("原有小记", "小记正文\n"); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "临时.md")
	if err := os.WriteFile(path, []byte("临时正文\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	a.openExternalFile(path)
	// The page holds the Markdown, as in the web editor.
	a.doc.Web = true
	a.doc.Markdown = "临时正文，改过\n"
	a.doc.Dirty = true
	a.flushDoc()

	tabs, active, err := a.vault.ReadNoteTabs()
	if err != nil {
		t.Fatal(err)
	}
	if len(tabs) != 1 || tabs[0].Source != path || tabs[0].Body != "临时正文，改过\n" {
		t.Fatalf("stored tabs = %+v", tabs)
	}
	if active != 1 {
		t.Fatalf("active = %d", active)
	}
	if _, body, _ := a.vault.ReadNote(); body != "小记正文\n" {
		t.Fatalf("quick note changed: %q", body)
	}

	if err := a.saveNoteTo("我的知识库"); err != nil {
		t.Fatal(err)
	}
	if a.doc == nil || a.doc.Note {
		t.Fatalf("saved note is still the temporary one: %+v", a.doc)
	}
	if _, _, err := a.vault.ReadDoc(a.doc.Rel); err != nil {
		t.Fatal(err)
	}
	if tabs, _, _ := a.vault.ReadNoteTabs(); len(tabs) != 0 {
		t.Fatalf("the tab was not closed: %+v", tabs)
	}
	if _, body, _ := a.vault.ReadNote(); body != "小记正文\n" {
		t.Fatalf("quick note was cleared: %q", body)
	}
}

// Closing the tab of a file returns to the quick note tab.
func TestCloseNoteTab(t *testing.T) {
	a, _, _ := newTestApp(t)
	a.ready = true
	path := filepath.Join(t.TempDir(), "关掉.md")
	if err := os.WriteFile(path, []byte("内容\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	a.openExternalFile(path)
	a.closeNoteTab(1)
	if len(a.noteTabs) != 1 {
		t.Fatalf("tabs = %+v", a.noteTabs)
	}
	if a.doc == nil || a.doc.Source != "" || a.noteActive != 0 {
		t.Fatalf("the quick note tab is not shown: %+v active=%d", a.doc, a.noteActive)
	}
	if tabs, _, _ := a.vault.ReadNoteTabs(); len(tabs) != 0 {
		t.Fatalf("closed tab stayed on disk: %+v", tabs)
	}
}

// The one temporary note of earlier versions becomes a tab.
func TestNoteImportBecomesTab(t *testing.T) {
	a, _, _ := newTestApp(t)
	path := filepath.Join(t.TempDir(), "旧临时.md")
	if err := os.WriteFile(path, []byte("旧临时内容\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	old, err := json.Marshal(map[string]string{
		"title":  "旧临时",
		"body":   "旧临时内容\n",
		"source": path,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(a.vault.Root, ".swift", "note-import.json"), old, 0o644); err != nil {
		t.Fatal(err)
	}
	a.loadNoteTabs()
	if len(a.noteTabs) != 2 || a.noteTabs[1].Title != "旧临时" {
		t.Fatalf("tabs = %+v", a.noteTabs)
	}
	if _, _, source, _ := a.vault.ReadNoteImport(); source != "" {
		t.Fatalf("the old temporary note was not cleared: %q", source)
	}
	if tabs, _, _ := a.vault.ReadNoteTabs(); len(tabs) != 1 || tabs[0].Source != path {
		t.Fatalf("migrated tabs = %+v", tabs)
	}
}

func TestExternalFilesFromArgs(t *testing.T) {
	dir := t.TempDir()
	files := externalFilesFromArgs([]string{
		filepath.Join(dir, "a.md"),
		"b.markdown",
		"https://example.com",
		"--flag",
	}, dir)
	if len(files) != 2 {
		t.Fatalf("files = %q", files)
	}
	if files[1] != filepath.Join(dir, "b.markdown") {
		t.Fatalf("relative file = %q", files[1])
	}
}

func TestRelUnder(t *testing.T) {
	root := t.TempDir()
	in := filepath.Join(root, "知识库", "a.md")
	rel, ok := relUnder(root, in)
	if !ok || rel != "知识库/a.md" {
		t.Fatalf("rel = %q ok = %v", rel, ok)
	}
	if _, ok := relUnder(root, filepath.Join(root, "..", "b.md")); ok {
		t.Fatal("a file outside the root was taken as inside")
	}
}

func TestCloseBehavior(t *testing.T) {
	a, _, _ := newTestApp(t)
	if !a.closesToBackground() {
		t.Fatal("the default close behavior does not hide the window")
	}
	if err := a.saveCloseBehavior(closeToQuit); err != nil {
		t.Fatal(err)
	}
	if a.closesToBackground() {
		t.Fatal("the close behavior was not saved")
	}
	if got := loadConfig().CloseBehavior; got != closeToQuit {
		t.Fatalf("stored close behavior = %q", got)
	}
	if err := a.saveCloseBehavior(closeToBackground); err != nil {
		t.Fatal(err)
	}
	if !a.closesToBackground() {
		t.Fatal("the close behavior did not go back")
	}
}

// A file opened with Swift shows the quick note page, with its tabs and
// 保存到 ready.
func TestNoteTabPage(t *testing.T) {
	a, _, _ := newTestApp(t)
	a.ready = true
	path := filepath.Join(t.TempDir(), "外部.md")
	if err := os.WriteFile(path, []byte("外部正文\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	a.openExternalFile(path)
	tt := ui.NewTester(a.view, 1180, 760)
	joined := strings.Join(tt.Texts(), "|")
	if !strings.Contains(joined, "临时") {
		t.Fatalf("the page is not marked temporary: %q", joined)
	}
	if !strings.Contains(joined, "保存到") {
		t.Fatalf("保存到 is missing: %q", joined)
	}
	if !strings.Contains(joined, "外部") || !strings.Contains(joined, "小记") {
		t.Fatalf("the tabs are missing: %q", joined)
	}
}

// The settings offer the close button's behavior, and choosing it saves.
func TestSettingsCloseBehavior(t *testing.T) {
	a, _, _ := newTestApp(t)
	a.settingsOpen = true
	tt := ui.NewTester(a.view, 1180, 760)
	if !tt.HasText("常规") || !tt.HasText("点击关闭按钮时") {
		t.Fatalf("general settings not shown: %q", tt.Texts())
	}
	if err := tt.Click("直接退出"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if a.closesToBackground() {
		t.Fatal("choosing 直接退出 did not save")
	}
	if err := tt.Click("关闭到后台"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if !a.closesToBackground() {
		t.Fatal("choosing 关闭到后台 did not save")
	}
}

// Clicking a tab of the quick note page shows that tab.
func TestClickNoteTab(t *testing.T) {
	a, _, _ := newTestApp(t)
	a.ready = true
	if err := a.vault.WriteNote("读书笔记", "小记正文\n"); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "外部.md")
	if err := os.WriteFile(path, []byte("外部正文\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	a.openExternalFile(path)
	tt := ui.NewTester(a.view, 1180, 760)
	if err := tt.Click("读书笔记"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if a.doc == nil || a.doc.Source != "" || a.noteActive != 0 {
		t.Fatalf("the quick note tab was not shown: %+v active=%d", a.doc, a.noteActive)
	}
	if tabs, active, _ := a.vault.ReadNoteTabs(); len(tabs) != 1 || active != 0 {
		t.Fatalf("stored tabs = %+v active=%d", tabs, active)
	}
}

// A .txt opened with Swift becomes a note tab, and 保存到 writes Markdown,
// even when the tab's title carries the file's extension.
func TestTextFileSavesAsMarkdown(t *testing.T) {
	a, _, _ := newTestApp(t)
	a.ready = true
	path := filepath.Join(t.TempDir(), "说明.txt")
	if err := os.WriteFile(path, []byte("纯文本内容\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	a.openExternalFile(path)
	if a.doc == nil || !a.doc.Temp || a.doc.Title != "说明" {
		t.Fatalf("doc = %+v", a.doc)
	}
	a.doc.Title = "说明.txt"
	a.doc.TitleDraft = "说明.txt"
	if err := a.saveNoteTo("我的知识库"); err != nil {
		t.Fatal(err)
	}
	if a.doc == nil || a.doc.Note {
		t.Fatalf("saved note is still a tab: %+v", a.doc)
	}
	if ext := filepath.Ext(a.doc.Rel); ext != ".md" {
		t.Fatalf("saved as %q, want .md (%s)", ext, a.doc.Rel)
	}
	if title := titleOf(a.doc.Rel); title != "说明" {
		t.Fatalf("saved title = %q", title)
	}
}

// A .txt beside the documents is no document of the vault: it opens as a
// note tab too.
func TestTextFileInVaultOpensAsTab(t *testing.T) {
	a, root, _ := newTestApp(t)
	a.ready = true
	path := filepath.Join(root, "我的知识库", "说明.txt")
	if err := os.WriteFile(path, []byte("纯文本\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	a.openExternalFile(path)
	if a.doc == nil || !a.doc.Note || !a.doc.Temp {
		t.Fatalf("doc = %+v", a.doc)
	}
}
