package app

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"

	"swift/internal/remote"
)

// A new vault can pull its documents from the remote through 设置 >
// 远端同步. It seeds the manifest so the next sync does not upload them.
func TestRestoreFromRemoteIntoNewVault(t *testing.T) {
	a, _, rel := newTestApp(t)
	if err := a.vault.Trash(rel); err != nil {
		t.Fatal(err)
	}
	a.refreshTree()
	t.Cleanup(a.stopSync)

	mirror := t.TempDir()
	for name, body := range map[string]string{
		"我的知识库/来自远端.md":    "# 来自远端的文档\n",
		"我的知识库/子目录/另一篇.md": "# 另一篇\n",
	} {
		p := filepath.Join(mirror, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	a.testSyncFS = mustTestStoreAt(t, mirror)
	settings := testSyncSettings()
	settings.S3.Manual = true
	a.cfg.Sync = settings

	tt := ui.NewTester(a.view, 1180, 760)
	if err := tt.Click("设置"); err != nil {
		t.Fatal(err)
	}
	if err := tt.Click("远端同步"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if !tt.HasText("从远端恢复…") {
		t.Fatalf("restore button missing: %q", tt.Texts())
	}
	if err := tt.Click("从远端恢复…"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if !tt.HasText("从远端恢复到本地") {
		t.Fatalf("restore confirmation missing: %q", tt.Texts())
	}
	if err := tt.Click("开始恢复"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()

	deadline := time.Now().Add(3 * time.Second)
	for a.syncResult == nil {
		tt.Frame()
		if time.Now().After(deadline) {
			msg, _ := a.syncNoteFor(a.syncTabProvider()).get()
			t.Fatalf("restore produced no result (note=%q)", msg)
		}
		time.Sleep(10 * time.Millisecond)
	}
	for _, want := range []string{"远端恢复完成", "已从S3恢复 2 个文件到本地。"} {
		if !tt.HasText(want) {
			t.Fatalf("restore popup lacks %q: %q", want, tt.Texts())
		}
	}
	if a.syncRestoring.Load() {
		t.Fatal("restore is still marked as running")
	}
	for name, want := range map[string]string{
		"我的知识库/来自远端.md":    "# 来自远端的文档\n",
		"我的知识库/子目录/另一篇.md": "# 另一篇\n",
	} {
		got, err := os.ReadFile(filepath.Join(a.vault.Root, filepath.FromSlash(name)))
		if err != nil {
			t.Fatalf("restored file %s: %v", name, err)
		}
		if string(got) != want {
			t.Fatalf("restored %s = %q", name, got)
		}
	}
	if a.findNode("我的知识库/来自远端.md") == nil {
		t.Fatal("the tree was not refreshed after restore")
	}
	state, err := os.ReadFile(filepath.Join(a.vault.Root, ".swift", "sync-state.json"))
	if err != nil || !strings.Contains(string(state), "我的知识库/来自远端.md") {
		t.Fatalf("restore did not seed the sync manifest: %v %s", err, state)
	}
	if err := tt.Click("好"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
}

// Restoring into a vault with local documents is refused, so nothing is
// overwritten and no remote file is pulled.
func TestRestoreFromRemoteRefusesNonEmptyVault(t *testing.T) {
	a, _, _ := newTestApp(t)
	t.Cleanup(a.stopSync)
	mirror := t.TempDir()
	p := filepath.Join(mirror, "我的知识库", "远端.md")
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte("remote"), 0o644); err != nil {
		t.Fatal(err)
	}
	a.testSyncFS = mustTestStoreAt(t, mirror)
	settings := testSyncSettings()
	settings.S3.Manual = true
	a.cfg.Sync = settings
	tt := ui.NewTester(a.view, 1180, 760)
	a.restoreFromRemote(remote.ProviderS3)
	deadline := time.Now().Add(3 * time.Second)
	for a.syncResult == nil {
		tt.Frame()
		if time.Now().After(deadline) {
			t.Fatal("non-empty restore produced no result")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !a.syncResult.Failed || !strings.Contains(a.syncResult.Detail, "本地文件") {
		t.Fatalf("restore result = %+v", a.syncResult)
	}
	if _, err := os.Stat(filepath.Join(a.vault.Root, "我的知识库", "远端.md")); !os.IsNotExist(err) {
		t.Fatalf("remote file was written into a non-empty vault: %v", err)
	}
}
