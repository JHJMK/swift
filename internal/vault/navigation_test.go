package vault

import (
	"os"
	"path/filepath"
	"testing"
)

func TestNavigationRoundTrip(t *testing.T) {
	root := t.TempDir()
	v, err := OpenVault(root)
	if err != nil {
		t.Fatal(err)
	}
	v.SetNavigation("知识库 A", "知识库 A/第三篇.md", 520)
	v.SetNavigation("知识库 B", "知识库 B/第二篇.md", -12)
	if err := v.SaveNavigation(); err != nil {
		t.Fatal(err)
	}

	reopened, err := OpenVault(root)
	if err != nil {
		t.Fatal(err)
	}
	a := reopened.NavigationFor("知识库 A")
	if a.Doc != "知识库 A/第三篇.md" || a.ScrollTop != 520 {
		t.Fatalf("knowledge base A = %+v", a)
	}
	b := reopened.NavigationFor("知识库 B")
	if b.Doc != "知识库 B/第二篇.md" || b.ScrollTop != 0 {
		t.Fatalf("knowledge base B = %+v", b)
	}
}

func TestNavigationIgnoresMissingOrBrokenFile(t *testing.T) {
	root := t.TempDir()
	v, err := OpenVault(root)
	if err != nil {
		t.Fatal(err)
	}
	if got := v.NavigationFor("知识库 A"); got.Doc != "" {
		t.Fatalf("missing file has navigation %+v", got)
	}

	filename := filepath.Join(root, metaDirName, navigationFileName)
	if err := os.WriteFile(filename, []byte("{broken"), 0o644); err != nil {
		t.Fatal(err)
	}
	reopened, err := OpenVault(root)
	if err != nil {
		t.Fatal(err)
	}
	if got := reopened.NavigationFor("知识库 A"); got.Doc != "" {
		t.Fatalf("broken file has navigation %+v", got)
	}
}

// Each document of a knowledge base keeps its own reading position.
func TestNavigationRemembersEachDocument(t *testing.T) {
	root := t.TempDir()
	v, err := OpenVault(root)
	if err != nil {
		t.Fatal(err)
	}
	v.SetNavigation("知识库 A", "知识库 A/一.md", 520)
	v.SetNavigation("知识库 A", "知识库 A/二.md", 300)
	v.RememberScroll("知识库 A", "知识库 A/一.md", 610)
	if got := v.ScrollFor("知识库 A", "知识库 A/一.md"); got != 610 {
		t.Fatalf("一.md scroll = %v, want 610", got)
	}
	if got := v.ScrollFor("知识库 A", "知识库 A/二.md"); got != 300 {
		t.Fatalf("二.md scroll = %v, want 300", got)
	}
	if err := v.SaveNavigation(); err != nil {
		t.Fatal(err)
	}
	reopened, err := OpenVault(root)
	if err != nil {
		t.Fatal(err)
	}
	if got := reopened.ScrollFor("知识库 A", "知识库 A/一.md"); got != 610 {
		t.Fatalf("一.md scroll after reopen = %v, want 610", got)
	}
	if nav := reopened.NavigationFor("知识库 A"); nav.Doc != "知识库 A/二.md" || nav.ScrollTop != 300 {
		t.Fatalf("knowledge base navigation = %+v", nav)
	}
}

// The position at the top of the viewport is kept with the scroll offset,
// and survives switching documents and restarting.
func TestNavigationRemembersScrollAnchors(t *testing.T) {
	root := t.TempDir()
	v, err := OpenVault(root)
	if err != nil {
		t.Fatal(err)
	}
	v.SetNavigation("知识库 A", "知识库 A/一.md", 520)
	v.SetAnchor("知识库 A", "知识库 A/一.md", 4123)
	// Switching the knowledge base's current document keeps the anchor.
	v.SetNavigation("知识库 A", "知识库 A/二.md", 300)
	if got := v.AnchorFor("知识库 A", "知识库 A/一.md"); got != 4123 {
		t.Fatalf("一.md anchor = %d, want 4123", got)
	}
	if err := v.SaveNavigation(); err != nil {
		t.Fatal(err)
	}
	reopened, err := OpenVault(root)
	if err != nil {
		t.Fatal(err)
	}
	if got := reopened.AnchorFor("知识库 A", "知识库 A/一.md"); got != 4123 {
		t.Fatalf("anchor after reopen = %d, want 4123", got)
	}
}
