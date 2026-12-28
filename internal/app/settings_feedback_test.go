package app

import (
	"os"
	"testing"

	"github.com/egoist/mygo/ui"
)

// A setting error must be shown no matter which settings section is open
// and keep the settings window open for correction.
func TestSettingsDoneShowsValidationErrorOnAbout(t *testing.T) {
	a, _, _ := newTestApp(t)
	a.settingsOpen = true
	a.settingsSection = settingsAbout
	a.cfg.Sync = testSyncSettings()
	a.cfg.Sync.S3.Bucket = ""
	tt := ui.NewTester(a.view, 1180, 760)

	if err := tt.Click("完成"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()

	if !a.settingsOpen {
		t.Fatal("settings closed after a validation error")
	}
	if want := "S3：请填写 S3 存储桶"; !tt.HasText(want) {
		t.Fatalf("about settings do not show %q: %q", want, tt.Texts())
	}
}

// Waiting for a remote restore must be visible from every settings
// section, not only from 远端同步.
func TestSettingsDoneShowsRestoreWaitOnAbout(t *testing.T) {
	a, _, _ := newTestApp(t)
	a.settingsOpen = true
	a.settingsSection = settingsAbout
	a.syncRestoring.Store(true)
	t.Cleanup(func() { a.syncRestoring.Store(false) })
	tt := ui.NewTester(a.view, 1180, 760)

	if err := tt.Click("完成"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()

	if !a.settingsOpen {
		t.Fatal("settings closed while the restore was running")
	}
	if want := "正在从远端恢复，请稍候…"; !tt.HasText(want) {
		t.Fatalf("about settings do not show %q: %q", want, tt.Texts())
	}
}

// A failure to write config.json must be reported where it was triggered,
// which is also what a locked settings file on Windows looks like.
func TestSettingsDoneShowsSaveErrorOnAbout(t *testing.T) {
	a, _, _ := newTestApp(t)
	path, err := configPath()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(path, 0o755); err != nil {
		t.Fatal(err)
	}
	a.settingsOpen = true
	a.settingsSection = settingsAbout
	tt := ui.NewTester(a.view, 1180, 760)

	if err := tt.Click("完成"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()

	if !a.settingsOpen {
		t.Fatal("settings closed after the config save failed")
	}
	if want := "保存设置失败："; !tt.HasText(want) {
		t.Fatalf("about settings do not show %q: %q", want, tt.Texts())
	}
}
