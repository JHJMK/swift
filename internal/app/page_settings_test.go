package app

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
)

// Page display settings are saved by document and come back with it.
func TestPageSettingsPersist(t *testing.T) {
	a, _, rel := newTestApp(t)
	a.openDoc(rel)
	a.doc.PageFontSize = 18
	a.doc.PageLineHeight = 2
	a.savePageSettings(a.doc)
	a.doc = nil
	a.openDoc(rel)
	if a.doc.PageFontSize != 18 || a.doc.PageLineHeight != 2 {
		t.Fatalf("page settings did not persist: %+v", a.doc)
	}
}

// Documents follow the global display settings until they save their own.
func TestGlobalPageSettingsAndDocumentOverride(t *testing.T) {
	a, _, rel := newTestApp(t)
	if err := a.saveDefaultPageSettings(PageSettings{LineHeight: 2, FontSize: 20}); err != nil {
		t.Fatal(err)
	}
	a.openDoc(rel)
	if a.doc.PageFontSize != 20 || a.doc.PageLineHeight != 2 {
		t.Fatalf("document did not use the global settings: %+v", a.doc)
	}
	if a.hasPageSettings(rel) {
		t.Fatal("a fresh document already overrides the global settings")
	}

	// The page's own settings win over a later change to the globals.
	a.doc.PageFontSize = 18
	a.doc.PageLineHeight = 1.5
	a.savePageSettings(a.doc)
	if err := a.saveDefaultPageSettings(PageSettings{LineHeight: 1.75, FontSize: 14}); err != nil {
		t.Fatal(err)
	}
	if a.doc.PageFontSize != 18 || a.doc.PageLineHeight != 1.5 {
		t.Fatalf("global settings replaced a document override: %+v", a.doc)
	}
	a.doc = nil
	a.openDoc(rel)
	if a.doc.PageFontSize != 18 || a.doc.PageLineHeight != 1.5 {
		t.Fatalf("document override did not persist: %+v", a.doc)
	}

	// Resetting drops the override and follows the globals again.
	if err := a.resetPageSettings(a.doc); err != nil {
		t.Fatal(err)
	}
	if a.hasPageSettings(rel) {
		t.Fatal("override was not removed")
	}
	if a.doc.PageFontSize != 14 || a.doc.PageLineHeight != 1.75 {
		t.Fatalf("document did not follow the globals after reset: %+v", a.doc)
	}
}

// The indent marks and the Tab width are editor settings: they are kept
// in the config, clamped to what the settings offer, and sent to the page.
func TestEditorIndentSettings(t *testing.T) {
	a, _, rel := newTestApp(t)
	if !a.showIndentMarks() || a.tabSize() != defaultTabSize {
		t.Fatalf("defaults are marks=%v tab=%d", a.showIndentMarks(), a.tabSize())
	}
	if err := a.saveIndentMarks(false); err != nil {
		t.Fatal(err)
	}
	if err := a.saveTabSize(maxTabSize + 42); err != nil {
		t.Fatal(err)
	}
	if a.showIndentMarks() {
		t.Fatal("indent marks are hidden but still show")
	}
	if got := a.tabSize(); got != maxTabSize {
		t.Fatalf("tab size = %d, want %d", got, maxTabSize)
	}
	cfg := loadConfig()
	if !cfg.HideIndentMarks || cfg.TabSize != maxTabSize {
		t.Fatalf("saved config = %+v", cfg)
	}

	// A page that opens now is told the same.
	a.openDoc(rel)
	payload := a.webOpenPayload()
	if payload.IndentMarks || payload.TabSize != maxTabSize {
		t.Fatalf("open payload = %+v", payload)
	}
}

// The settings page shows the global display defaults, and the page
// settings window says whether the document follows them.
func TestPageSettingsUI(t *testing.T) {
	a, _, rel := newTestApp(t)
	a.settingsOpen = true
	a.settingsSection = settingsDisplay
	tt := ui.NewTester(a.view, 1180, 900)
	tt.Frame()
	if !tt.HasText("文档显示") || !tt.HasText("单独设置过行距或字号的文档会覆盖全局默认。") ||
		!tt.HasText("打开文档时") {
		t.Fatalf("global page settings missing: %q", tt.Texts())
	}
	if !tt.HasText("缩进标记") || !tt.HasText("Tab 宽度") {
		t.Fatalf("editor settings missing: %q", tt.Texts())
	}
	if err := tt.Click("隐藏"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if a.showIndentMarks() {
		t.Fatal("hiding the indent marks did not save")
	}
	if err := tt.Click("4 空格"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if a.tabSize() != 4 {
		t.Fatalf("Tab width = %d, want 4", a.tabSize())
	}
	if err := tt.Click("完成"); err != nil {
		t.Fatal(err)
	}
	a.openDoc(rel)
	a.pageSettingsOpen = true
	tt.Frame()
	if !tt.HasText("此文档跟随全局默认（行距 1.75，字号 16）。") {
		t.Fatalf("page settings did not show the global defaults: %q", tt.Texts())
	}
	if err := tt.Click("18"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if !a.hasPageSettings(rel) || a.doc.PageFontSize != 18 {
		t.Fatalf("choosing a font size did not save an override: %+v", a.doc)
	}
	if !tt.HasText("此文档使用单独设置，覆盖全局默认。") {
		t.Fatalf("page settings did not show the override: %q", tt.Texts())
	}
	if err := tt.Click("恢复为全局默认"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if a.hasPageSettings(rel) || a.doc.PageFontSize != 16 {
		t.Fatalf("resetting did not follow the globals: %+v", a.doc)
	}
}

// The About section shows the version mygo build took from mygo.json.
func TestAboutVersion(t *testing.T) {
	old := mygo.App.Version()
	t.Cleanup(func() { mygo.App.SetVersion(old) })
	mygo.App.SetVersion("1.2.3")
	if got := appVersion(); got != "1.2.3" {
		t.Fatalf("appVersion = %q", got)
	}
	path := filepath.Join(t.TempDir(), "mygo.json")
	if err := os.WriteFile(path, []byte(`{"version":"9.8.7"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := versionFromFile(path); got != "9.8.7" {
		t.Fatalf("versionFromFile = %q", got)
	}
}

func TestAboutUIShowsVersionAndRepository(t *testing.T) {
	old := mygo.App.Version()
	t.Cleanup(func() { mygo.App.SetVersion(old) })
	mygo.App.SetVersion("1.2.3")

	a, _, _ := newTestApp(t)
	a.settingsOpen = true
	a.settingsSection = settingsAbout
	tt := ui.NewTester(a.view, 1180, 760)

	for _, text := range []string{"版本", "1.2.3", "GitHub", "https://github.com/JHJMK/swift"} {
		if !tt.HasText(text) {
			t.Fatalf("about page lacks %q: %q", text, tt.Texts())
		}
	}
	if tt.HasText("运行环境") {
		t.Fatalf("about page still shows the old runtime copy: %q", tt.Texts())
	}
}

// Documents open in the mode the settings choose, and the button still
// switches the one that is open.
func TestOpenDocumentPreviewSetting(t *testing.T) {
	a, _, rel := newTestApp(t)
	second, err := a.vault.CreateDoc("我的知识库", "第二篇")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.vault.WriteDoc(second, "# 第二篇\n"); err != nil {
		t.Fatal(err)
	}

	a.cfg.OpenInPreview = true
	a.openDoc(second)
	if !a.previewMode {
		t.Fatal("document did not open in preview mode")
	}

	a.cfg.OpenInPreview = false
	a.openDoc(rel)
	if a.previewMode {
		t.Fatal("document opened in preview mode with the setting off")
	}
}

// The display settings offer both modes, and the choice is saved.
func TestSettingsOpenInPreview(t *testing.T) {
	a, _, _ := newTestApp(t)
	tt := ui.NewTester(a.view, 1180, 760)
	if err := tt.Click("设置"); err != nil {
		t.Fatal(err)
	}
	if err := tt.Click("文档显示"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if !tt.HasText("打开文档时") || !tt.HasText("阅读模式") {
		t.Fatalf("display settings lack the open mode: %q", tt.Texts())
	}
	if err := tt.Click("阅读模式"); err != nil {
		t.Fatal(err)
	}
	if !a.cfg.OpenInPreview {
		t.Fatal("reading mode was not saved")
	}
	if err := tt.Click("编辑模式"); err != nil {
		t.Fatal(err)
	}
	if a.cfg.OpenInPreview {
		t.Fatal("editing mode was not saved")
	}
	a.settingsOpen = false
	tt.Frame()
}

// A document just made opens for writing, whatever the reader default.
func TestNewDocumentOpensForEditing(t *testing.T) {
	a, _, _ := newTestApp(t)
	a.cfg.OpenInPreview = true
	rel, err := a.vault.CreateDoc("我的知识库", "新文档")
	if err != nil {
		t.Fatal(err)
	}
	a.openNewDoc(rel)
	if a.previewMode {
		t.Fatal("a new document opened in reading mode")
	}
}
