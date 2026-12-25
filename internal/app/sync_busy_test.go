package app

import (
	"context"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"

	"swift/internal/remote"
)

// blockingSyncFS stops an upload until the test releases it, so a sync
// can be kept in flight while the settings window is used.
type blockingSyncFS struct {
	remote.FS
	started chan struct{}
	release chan struct{}
}

func (g *blockingSyncFS) PutFile(ctx context.Context, rel, path string) error {
	select {
	case g.started <- struct{}{}:
	default:
	}
	select {
	case <-g.release:
		return g.FS.PutFile(ctx, rel, path)
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Closing the settings window while a manual sync runs does not cancel
// the sync; its result still pops up over the main window.
func TestClosingSettingsKeepsManualSync(t *testing.T) {
	a, _, rel := newTestApp(t)
	t.Cleanup(a.stopSync)
	mirror := t.TempDir()
	gate := &blockingSyncFS{
		FS:      mustTestStoreAt(t, mirror),
		started: make(chan struct{}, 8),
		release: make(chan struct{}),
	}
	a.testSyncFS = gate
	settings := testSyncSettings()
	settings.S3.Manual = true
	a.cfg.Sync = settings
	if err := a.applySyncSettings(); err != nil {
		t.Fatal(err)
	}
	tt := ui.NewTester(a.view, 1180, 760)
	if err := tt.Click("设置"); err != nil {
		t.Fatal(err)
	}
	if err := tt.Click("远端同步"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if err := tt.Click("立即同步"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-gate.started:
	case <-time.After(3 * time.Second):
		t.Fatal("sync did not start")
	}
	tt.Frame()
	if err := tt.Click("完成"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if a.settingsOpen {
		t.Fatal("settings stayed open")
	}
	close(gate.release)
	deadline := time.Now().Add(3 * time.Second)
	for a.syncResult == nil {
		tt.Frame()
		if time.Now().After(deadline) {
			t.Fatal("no popup after closing settings")
		}
		time.Sleep(10 * time.Millisecond)
	}
	for _, want := range []string{"远端同步完成", "S3：上传 1 个文件"} {
		if !tt.HasText(want) {
			t.Fatalf("popup lacks %q: %q", want, tt.Texts())
		}
	}
	remoteFile(t, mirror, rel)
}

// 立即同步 pressed while changed settings wait for the running pass must
// survive closing the window and run on the restarted job's new settings.
func TestQueuedManualSyncSurvivesSettingsRestart(t *testing.T) {
	a, _, _ := newTestApp(t)
	t.Cleanup(a.stopSync)
	mirror := t.TempDir()
	gate := &blockingSyncFS{
		FS:      mustTestStoreAt(t, mirror),
		started: make(chan struct{}, 8),
		release: make(chan struct{}),
	}
	a.testSyncFS = gate
	settings := testSyncSettings()
	settings.S3.Manual = true
	a.cfg.Sync = settings
	if err := a.applySyncSettings(); err != nil {
		t.Fatal(err)
	}
	tt := ui.NewTester(a.view, 1180, 760)
	if err := tt.Click("设置"); err != nil {
		t.Fatal(err)
	}
	if err := tt.Click("远端同步"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if err := tt.Click("立即同步"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-gate.started:
	case <-time.After(3 * time.Second):
		t.Fatal("sync did not start")
	}
	tt.Frame()
	a.cfg.Sync.S3.IntervalSeconds = 30
	if err := tt.Click("立即同步"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if err := tt.Click("完成"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if a.settingsOpen {
		t.Fatal("settings stayed open")
	}
	close(gate.release)
	deadline := time.Now().Add(3 * time.Second)
	for {
		tt.Frame()
		if len(a.syncJobs) > 0 && a.syncJobs[0].settings.S3.IntervalSeconds == 30 &&
			!a.syncBusy() && !a.syncJobs[0].engine.Status().LastSync.IsZero() {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("restart did not settle: pending=%v jobs=%d", a.syncRestartPending, len(a.syncJobs))
		}
		time.Sleep(10 * time.Millisecond)
	}
}
