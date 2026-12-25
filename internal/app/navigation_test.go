package app

import (
	"testing"
)

func TestKnowledgeBaseRestoresDocumentAndScroll(t *testing.T) {
	a, _, _ := newTestApp(t)
	third, err := a.vault.CreateDoc("我的知识库", "第三篇")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.vault.CreateKnowledgeBase("知识库 B"); err != nil {
		t.Fatal(err)
	}
	secondB, err := a.vault.CreateDoc("知识库 B", "第二篇")
	if err != nil {
		t.Fatal(err)
	}
	a.refreshTree()

	a.openDoc(third)
	a.webScroll(third, 520, 0)
	a.openKB(a.findNode("知识库 B"))
	a.openDoc(secondB)
	a.webScroll(secondB, 240, 0)

	a.openKB(a.findNode("我的知识库"))
	if a.doc == nil || a.doc.Rel != third || a.doc.ScrollTop != 520 {
		t.Fatalf("knowledge base A restored %+v", a.doc)
	}
	if got := a.webOpenPayload().ScrollTop; got != 520 {
		t.Fatalf("knowledge base A payload scroll = %v", got)
	}

	a.openKB(a.findNode("知识库 B"))
	if a.doc == nil || a.doc.Rel != secondB || a.doc.ScrollTop != 240 {
		t.Fatalf("knowledge base B restored %+v", a.doc)
	}
}

func TestKnowledgeBaseFallsBackFromStaleNavigation(t *testing.T) {
	a, _, _ := newTestApp(t)
	first := a.findNode("我的知识库").Children[0].Rel
	if _, err := a.vault.CreateKnowledgeBase("知识库 B"); err != nil {
		t.Fatal(err)
	}
	if _, err := a.vault.CreateDoc("知识库 B", "另一篇"); err != nil {
		t.Fatal(err)
	}
	other, err := a.vault.CreateDoc("知识库 B", "第二篇")
	if err != nil {
		t.Fatal(err)
	}
	a.refreshTree()

	for _, record := range []string{"我的知识库/不存在.md", other} {
		a.vault.SetNavigation("我的知识库", record, 900)
		a.openDoc(other)
		a.openKB(a.findNode("我的知识库"))
		if a.doc == nil || a.doc.Rel != first || a.doc.ScrollTop != 0 {
			t.Fatalf("record %q restored %+v, want %q", record, a.doc, first)
		}
	}
}

func TestNavigationSurvivesWorkbenchAndRestart(t *testing.T) {
	a, root, _ := newTestApp(t)
	doc, err := a.vault.CreateDoc("我的知识库", "第三篇")
	if err != nil {
		t.Fatal(err)
	}
	a.refreshTree()
	a.openDoc(doc)
	a.webScroll(doc, 640, 0)
	a.goHome()

	reopened, err := OpenVault(root)
	if err != nil {
		t.Fatal(err)
	}
	a.vault = reopened
	a.openKB(a.findNode("我的知识库"))
	if a.doc == nil || a.doc.Rel != doc || a.doc.ScrollTop != 640 {
		t.Fatalf("workbench round trip restored %+v", a.doc)
	}
}

func TestRenamingFolderKeepsNavigation(t *testing.T) {
	a, _, _ := newTestApp(t)
	folder, err := a.vault.CreateFolder("我的知识库", "分组")
	if err != nil {
		t.Fatal(err)
	}
	doc, err := a.vault.CreateDoc(folder, "文章")
	if err != nil {
		t.Fatal(err)
	}
	a.refreshTree()
	a.openDoc(doc)
	a.webScroll(doc, 360, 0)

	a.renameNode(folder, "新分组")
	newDoc := "我的知识库/新分组/文章.md"
	nav := a.vault.NavigationFor("我的知识库")
	if nav.Doc != newDoc || nav.ScrollTop != 360 {
		t.Fatalf("navigation after rename = %+v, want %q at 360", nav, newDoc)
	}
	if a.doc == nil || a.doc.Rel != newDoc || a.doc.ScrollTop != 360 {
		t.Fatalf("open document after rename = %+v", a.doc)
	}
}

// Going from one document to another and back resumes where the reader
// stopped in each of them, even when the scroll message of the document
// left behind arrives after the next one opened.
func TestDocumentScrollPositionsRemembered(t *testing.T) {
	a, root, _ := newTestApp(t)
	second, err := a.vault.CreateDoc("我的知识库", "第二篇")
	if err != nil {
		t.Fatal(err)
	}
	a.refreshTree()
	first := a.findNode("我的知识库").Children[0].Rel
	a.refreshTree()

	a.openDoc(first)
	a.webScroll(first, 620, 0)
	a.openDoc(second)
	// A late message from the document that just closed.
	a.webScroll(first, 600, 0)

	a.openDoc(first)
	if a.doc.ScrollTop != 600 {
		t.Fatalf("first document came back at %v, want 600", a.doc.ScrollTop)
	}
	if got := a.webOpenPayload().ScrollTop; got != 600 {
		t.Fatalf("open payload scroll = %v, want 600", got)
	}
	a.openDoc(second)
	if a.doc.ScrollTop != 0 {
		t.Fatalf("second document scroll = %v, want 0", a.doc.ScrollTop)
	}
	a.webScroll(second, 240, 0)
	a.openDoc(first)
	if a.doc.ScrollTop != 600 {
		t.Fatalf("first document after a second path = %v, want 600", a.doc.ScrollTop)
	}
	a.openDoc(second)
	if a.doc.ScrollTop != 240 {
		t.Fatalf("second document scroll = %v, want 240", a.doc.ScrollTop)
	}

	// The per-document positions survive a restart.
	reopened, err := OpenVault(root)
	if err != nil {
		t.Fatal(err)
	}
	a.vault = reopened
	a.openDoc(first)
	if a.doc.ScrollTop != 600 {
		t.Fatalf("after reopening the vault: %v, want 600", a.doc.ScrollTop)
	}
}

// The scroll offset and the document position at the top of the viewport
// are remembered together, and the open payload carries both.
func TestDocumentScrollAnchorRemembered(t *testing.T) {
	a, _, _ := newTestApp(t)
	second, err := a.vault.CreateDoc("我的知识库", "第二篇")
	if err != nil {
		t.Fatal(err)
	}
	a.refreshTree()
	first := a.findNode("我的知识库").Children[0].Rel
	a.refreshTree()

	a.openDoc(first)
	a.webScroll(first, 620, 4123)
	a.openDoc(second)
	a.openDoc(first)
	if a.doc.ScrollAnchor != 4123 {
		t.Fatalf("anchor = %d, want 4123", a.doc.ScrollAnchor)
	}
	if got := a.webOpenPayload().ScrollAnchor; got != 4123 {
		t.Fatalf("payload anchor = %d, want 4123", got)
	}
}
