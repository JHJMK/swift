package app

import (
	"os"
	"path/filepath"
	"testing"
)

// TestNoteTabsReadTheFile checks a tab of a file opened from outside the
// vault shows what the file holds, not the copy kept from the last visit:
// another editor may have replaced the file since.
func TestNoteTabsReadTheFile(t *testing.T) {
	a, _, _ := newTestApp(t)
	path := filepath.Join(t.TempDir(), "AGENTS.md")
	if err := os.WriteFile(path, []byte("# 新内容\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	tabs := []NoteTab{{Title: "AGENTS", Body: "# 旧内容\n", Source: path}}
	if err := a.vault.WriteNoteTabs(tabs, 1); err != nil {
		t.Fatal(err)
	}

	a.loadNoteTabs()

	if len(a.noteTabs) != 2 {
		t.Fatalf("tabs = %d, want the quick note and the file", len(a.noteTabs))
	}
	if got := a.noteTabs[1].Body; got != "# 新内容\n" {
		t.Fatalf("tab body = %q, want the file's content", got)
	}
}

// TestNoteTabsKeepTheirsWhenTheFileIsGone checks the cache is still shown
// when the file cannot be read, so a missing file does not empty the tab.
func TestNoteTabsKeepTheirsWhenTheFileIsGone(t *testing.T) {
	a, _, _ := newTestApp(t)
	path := filepath.Join(t.TempDir(), "gone.md")
	tabs := []NoteTab{{Title: "gone", Body: "# 保留\n", Source: path}}
	if err := a.vault.WriteNoteTabs(tabs, 1); err != nil {
		t.Fatal(err)
	}

	a.loadNoteTabs()

	if len(a.noteTabs) != 2 {
		t.Fatalf("tabs = %d, want the quick note and the file", len(a.noteTabs))
	}
	if got := a.noteTabs[1].Body; got != "# 保留\n" {
		t.Fatalf("tab body = %q, want the kept copy", got)
	}
}

// TestWriteNoteTabSavesTheFile checks editing a file opened from outside
// the vault writes that file, not just the tab cache.
func TestWriteNoteTabSavesTheFile(t *testing.T) {
	a, _, _ := newTestApp(t)
	path := filepath.Join(t.TempDir(), "AGENTS.md")
	if err := os.WriteFile(path, []byte("旧内容\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	tabs := []NoteTab{{Title: "AGENTS", Body: "旧内容\n", Source: path}}
	if err := a.vault.WriteNoteTabs(tabs, 1); err != nil {
		t.Fatal(err)
	}

	if err := a.writeNoteTab(path, "AGENTS", "新内容\n"); err != nil {
		t.Fatal(err)
	}

	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(raw) != "新内容\n" {
		t.Fatalf("file = %q, want the edited text", raw)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("mode = %v, want the file's own permissions kept", info.Mode().Perm())
	}
	if a.noteTabs[1].Body != "新内容\n" {
		t.Fatalf("tab body = %q, want the edited text", a.noteTabs[1].Body)
	}
}
