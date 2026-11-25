package app

import (
	"testing"

	"github.com/egoist/mygo/ui"
)

// Windows draws the window controls over the top right of the page.
var windowsTitleBar = ui.TitleBar{Height: 32, Right: 138}

// The quick note's 保存到 button sits below the window controls at the
// top right.
func TestNoteHeaderClearsWindowsControls(t *testing.T) {
	a, _, _ := newTestApp(t)
	a.openNote()
	tt := ui.NewTester(a.view, 1180, 760)
	tt.SetTitleBar(windowsTitleBar)
	tt.Frame()
	rect, ok := tt.Find("保存到")
	if !ok {
		t.Fatalf("保存到 not found: %q", tt.Texts())
	}
	if rect.Y < float32(windowsTitleBar.Height) {
		t.Fatalf("保存到 at y=%v, under the controls", rect.Y)
	}
}

// A document header keeps its actions below the controls too, on every
// desktop that puts them at the top right.
func TestDocumentHeaderClearsWindowsControls(t *testing.T) {
	a, _, rel := newTestApp(t)
	a.openDoc(rel)
	tt := ui.NewTester(a.view, 1180, 760)
	tt.SetTitleBar(windowsTitleBar)
	tt.Frame()
	rect, ok := tt.Find("预览")
	if !ok {
		t.Fatalf("预览 not found: %q", tt.Texts())
	}
	if rect.Y < float32(windowsTitleBar.Height) {
		t.Fatalf("预览 at y=%v, under the controls", rect.Y)
	}
}

// The folder page's actions are below the controls as well.
func TestFolderHeaderClearsWindowsControls(t *testing.T) {
	a, _, _ := newTestApp(t)
	a.selected = "我的知识库"
	a.selectedIsDir = true
	tt := ui.NewTester(a.view, 1180, 760)
	tt.SetTitleBar(windowsTitleBar)
	tt.Frame()
	rect, ok := tt.Find("新建目录")
	if !ok {
		t.Fatalf("新建目录 not found: %q", tt.Texts())
	}
	if rect.Y < float32(windowsTitleBar.Height) {
		t.Fatalf("新建目录 at y=%v, under the controls", rect.Y)
	}
}

// With the tree collapsed on macOS the document header starts below the
// traffic lights, clear of them.
func TestCollapsedHeaderClearsTrafficLights(t *testing.T) {
	a, _, rel := newTestApp(t)
	a.openDoc(rel)
	a.treeCollapsed = true
	tt := ui.NewTester(a.view, 1180, 760)
	tt.SetTitleBar(ui.TitleBar{Height: 28, Left: 78})
	tt.Frame()
	rect, ok := tt.Find("预览")
	if !ok {
		t.Fatalf("预览 not found: %q", tt.Texts())
	}
	if rect.Y < 28 {
		t.Fatalf("预览 at y=%v, under the traffic lights", rect.Y)
	}
}
