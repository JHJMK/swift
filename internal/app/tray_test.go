package app

import (
	"bytes"
	"image/png"
	"testing"

	"swift/internal/app/icon"
)

func TestTrayIconIsPNG(t *testing.T) {
	b := icon.TrayPNG
	if len(b) == 0 {
		t.Fatal("no tray icon")
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(b))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Width != 72 || cfg.Height != 72 {
		t.Fatalf("tray icon is %dx%d", cfg.Width, cfg.Height)
	}
}
