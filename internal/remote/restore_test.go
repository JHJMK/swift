package remote

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestRestoreIntoEmptyVault(t *testing.T) {
	vault, mirror := t.TempDir(), t.TempDir()
	writeTestFile(t, mirror, "知识库/一.md", "第一份文档\n", time.Now())
	writeTestFile(t, mirror, "知识库/子/二.md", "第二份文档\n", time.Now())
	writeTestFile(t, mirror, ".swift/sync-state.json", "{}", time.Now())
	writeTestFile(t, mirror, ".hidden/不是文档.md", "skip", time.Now())

	engine, store := newEngineForTest(t, vault, mirror, nil)
	res, err := engine.Restore(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if res.Total != 2 || res.Restored != 2 {
		t.Fatalf("restore = %+v, want 2 of 2", res)
	}
	if got := readTestFile(t, vault, "知识库/一.md"); got != "第一份文档\n" {
		t.Fatalf("restored content = %q", got)
	}
	if got := readTestFile(t, vault, "知识库/子/二.md"); got != "第二份文档\n" {
		t.Fatalf("nested content = %q", got)
	}
	if _, err := os.Stat(filepath.Join(vault, ".swift", "sync-state.json")); err != nil {
		t.Fatalf("manifest was not seeded: %v", err)
	}
	mustNotExist(t, vault, ".hidden/不是文档.md")
	if st := engine.Status(); st.Files != 2 || st.LastSync.IsZero() {
		t.Fatalf("status after restore = %+v", st)
	}

	// The seeded manifest is the baseline of a normal sync: restored
	// files are not uploaded again and nothing is deleted.
	resync, err := engine.SyncNow(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if resync.Uploaded != 0 || resync.Deleted != 0 {
		t.Fatalf("sync after restore = %+v", resync)
	}
	if puts, deletes := store.counts(); puts != 0 || deletes != 0 {
		t.Fatalf("normal sync after restore did work: puts=%d deletes=%d", puts, deletes)
	}

	if _, err := engine.Restore(context.Background()); err == nil ||
		!strings.Contains(err.Error(), "已经有同步记录") {
		t.Fatalf("second restore error = %v", err)
	}
}

func TestRestoreRefusesLocalFiles(t *testing.T) {
	vault, mirror := t.TempDir(), t.TempDir()
	writeTestFile(t, vault, "本地.md", "本地内容", time.Now())
	writeTestFile(t, mirror, "远端.md", "远端内容", time.Now())
	engine, _ := newEngineForTest(t, vault, mirror, nil)

	_, err := engine.Restore(context.Background())
	if err == nil || !strings.Contains(err.Error(), "已有 1 个本地文件") {
		t.Fatalf("restore error = %v", err)
	}
	mustNotExist(t, vault, "远端.md")
	if got := readTestFile(t, vault, "本地.md"); got != "本地内容" {
		t.Fatalf("local file changed: %q", got)
	}
}

func TestRestoreWithEmptyRemote(t *testing.T) {
	vault, mirror := t.TempDir(), t.TempDir()
	engine, _ := newEngineForTest(t, vault, mirror, nil)
	res, err := engine.Restore(context.Background())
	if err != nil || res.Total != 0 || res.Restored != 0 {
		t.Fatalf("empty restore = %+v (%v)", res, err)
	}
}
