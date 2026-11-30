package app

import (
	"encoding/json"
	"os"
	"path/filepath"

	"swift/internal/remote"
)

// Config is the app's settings, kept outside the vault so that the vault
// can be moved.
type Config struct {
	Workspace string `json:"workspace"`
	// FileTreeWidth is the width of the knowledge base tree.
	FileTreeWidth float32 `json:"fileTreeWidth,omitempty"`
	// OutlineWidth is the width of the web editor's outline.
	OutlineWidth float32 `json:"outlineWidth,omitempty"`
	// DefaultPageSettings are the page display settings new documents
	// start with, unless a document has settings of its own.
	DefaultPageSettings PageSettings `json:"defaultPageSettings,omitzero"`
	// OpenInPreview shows a document as a reader when it opens, without
	// the editor, as the preview button does.
	OpenInPreview bool `json:"openInPreview,omitempty"`
	// HideIndentMarks keeps the page from drawing a short dash on each
	// leading space outside code blocks.
	HideIndentMarks bool `json:"hideIndentMarks,omitempty"`
	// TabSize is how many spaces the page indents by Tab, and how wide a
	// literal tab is drawn. Zero means two.
	TabSize int `json:"tabSize,omitempty"`
	// CloseBehavior is what the window's close button does: "" or
	// closeToBackground hides the window, closeToQuit quits Swift.
	CloseBehavior string `json:"closeBehavior,omitempty"`
	// PageSettings are the display settings of documents that override
	// the defaults, by rel.
	PageSettings map[string]PageSettings `json:"pageSettings,omitempty"`
	// PinnedKBs are the knowledge bases shown in the sidebar's 常用 list,
	// in display order. A nil list means every knowledge base is shown,
	// as vaults from before the list existed do.
	PinnedKBs *[]string `json:"pinnedKBs,omitempty"`
	// Sync is the remote the vault is mirrored to, if any.
	Sync remote.Settings `json:"sync,omitempty"`
}

const (
	defaultFileTreeWidth = float32(220)
	minFileTreeWidth     = float32(180)
	maxFileTreeWidth     = float32(360)

	defaultOutlineWidth = float32(240)
	minOutlineWidth     = float32(180)
	maxOutlineWidth     = float32(420)

	defaultPageLineHeight = float32(1.75)
	defaultPageFontSize   = float32(16)

	defaultTabSize = 2
	minTabSize     = 2
	maxTabSize     = 8
)

// What the close button does, as Config.CloseBehavior keeps it.
const (
	closeToBackground = "background"
	closeToQuit       = "quit"
)

// PageSettings are a document page's display settings. They do not
// change its Markdown.
type PageSettings struct {
	LineHeight float32 `json:"lineHeight,omitempty"`
	FontSize   float32 `json:"fontSize,omitempty"`
}

// configDirOverride keeps tests from reading or writing the settings of
// the person running them.
var configDirOverride string

func configPath() (string, error) {
	if configDirOverride != "" {
		return filepath.Join(configDirOverride, "config.json"), nil
	}
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "Swift", "config.json"), nil
}

func loadConfig() *Config {
	cfg := &Config{}
	p, err := configPath()
	if err != nil {
		return cfg
	}
	b, err := os.ReadFile(p)
	if err != nil {
		return cfg
	}
	_ = json.Unmarshal(b, cfg)
	// A mirror to an NFS or SMB share of an earlier version is off now:
	// only S3 is offered.
	cfg.Sync = cfg.Sync.Migrated()
	return cfg
}

func saveConfig(cfg *Config) error {
	p, err := configPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return err
	}
	b, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	if err := writeFileAtomic(p, b); err != nil {
		return err
	}
	// The file may hold S3 keys, so only this user reads it.
	return os.Chmod(p, 0o600)
}

func (a *app) fileTreeWidth() float32 {
	if a.cfg == nil {
		return defaultFileTreeWidth
	}
	return clampPanelWidth(a.cfg.FileTreeWidth, defaultFileTreeWidth, minFileTreeWidth, maxFileTreeWidth)
}

// closesToBackground reports whether the close button leaves Swift in the
// background, as it does unless the settings say to quit.
func (a *app) closesToBackground() bool {
	return a.cfg == nil || a.cfg.CloseBehavior != closeToQuit
}

// saveCloseBehavior stores what the close button does.
func (a *app) saveCloseBehavior(behavior string) error {
	if a.cfg == nil || a.cfg.CloseBehavior == behavior {
		return nil
	}
	a.cfg.CloseBehavior = behavior
	return saveConfig(a.cfg)
}

// showIndentMarks reports whether the page draws a short dash on each
// leading space outside code blocks.
func (a *app) showIndentMarks() bool {
	return a.cfg == nil || !a.cfg.HideIndentMarks
}

// saveIndentMarks stores whether the page draws those dashes.
func (a *app) saveIndentMarks(show bool) error {
	if a.cfg == nil || a.cfg.HideIndentMarks == !show {
		return nil
	}
	a.cfg.HideIndentMarks = !show
	if err := saveConfig(a.cfg); err != nil {
		return err
	}
	a.sendWebSettings()
	return nil
}

// tabSize is how many spaces the page indents by Tab.
func (a *app) tabSize() int {
	if a.cfg == nil || a.cfg.TabSize <= 0 {
		return defaultTabSize
	}
	return min(max(a.cfg.TabSize, minTabSize), maxTabSize)
}

// saveTabSize stores how many spaces the page indents by Tab.
func (a *app) saveTabSize(size int) error {
	if a.cfg == nil {
		return nil
	}
	size = min(max(size, minTabSize), maxTabSize)
	if a.cfg.TabSize == size {
		return nil
	}
	a.cfg.TabSize = size
	if err := saveConfig(a.cfg); err != nil {
		return err
	}
	a.sendWebSettings()
	return nil
}

func (a *app) outlineWidth() float32 {
	if a.cfg == nil {
		return defaultOutlineWidth
	}
	return clampPanelWidth(a.cfg.OutlineWidth, defaultOutlineWidth, minOutlineWidth, maxOutlineWidth)
}

func (a *app) setOutlineWidth(width float32) error {
	if a.cfg == nil {
		return nil
	}
	width = clampPanelWidth(width, defaultOutlineWidth, minOutlineWidth, maxOutlineWidth)
	if a.cfg.OutlineWidth == width {
		return nil
	}
	a.cfg.OutlineWidth = width
	return saveConfig(a.cfg)
}

func clampPanelWidth(width, fallback, minWidth, maxWidth float32) float32 {
	if width <= 0 {
		return fallback
	}
	return min(max(width, minWidth), maxWidth)
}
