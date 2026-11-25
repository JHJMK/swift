package app

import (
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// externalDocPath reports whether path is a Markdown file the app opens
// when the system hands it one.
func externalDocPath(path string) bool {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".md", ".markdown", ".txt":
		return true
	}
	return false
}

// openExternalFile opens a Markdown file the system handed to Swift. A
// file of the vault shows the document it is; any other opens in a new
// tab of the quick note page, whose 保存到 keeps a copy in the vault.
func (a *app) openExternalFile(path string) {
	if !externalDocPath(path) {
		return
	}
	if !a.ready || a.vault == nil {
		// The file came before the window or the workspace: open it once
		// both are ready.
		a.pendingOpen = append(a.pendingOpen, path)
		return
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		a.flashToast("无法打开 " + filepath.Base(path))
		return
	}
	a.showFromBackground()
	if rel, ok := a.vaultDocRel(abs); ok {
		a.openDoc(rel)
		a.flashToast("已打开 " + filepath.Base(abs))
		return
	}
	raw, err := os.ReadFile(abs)
	if err != nil {
		a.flashToast("无法打开 " + filepath.Base(abs))
		return
	}
	a.openFileTab(abs, externalDocTitle(abs), string(raw))
}

// openPendingFiles opens the files that arrived before the vault was ready.
func (a *app) openPendingFiles() {
	files := a.pendingOpen
	a.pendingOpen = nil
	for _, path := range files {
		a.openExternalFile(path)
	}
}

// externalDocTitle is the title of a document opened from a file: its
// name, or 临时文档 when the name is blank.
func externalDocTitle(path string) string {
	title := strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
	if strings.TrimSpace(title) != "" {
		return title
	}
	return "临时文档"
}

// vaultDocRel returns the document a file is, when it lies in the vault
// or in a knowledge base that reads a folder outside it. The file must be
// in a knowledge base, not beside the knowledge bases' folders.
func (a *app) vaultDocRel(path string) (string, bool) {
	if a.vault == nil {
		return "", false
	}
	// Only a document the tree knows is opened as one: a .txt beside the
	// documents is no document of the vault, and saves as one when kept.
	if !isMarkdown(filepath.Base(path)) {
		return "", false
	}
	if rel, ok := relUnder(a.vault.Root, path); ok && !strings.HasPrefix(rel, ".swift/") {
		if top := strings.Split(rel, "/")[0]; a.findNode(top) != nil {
			return rel, true
		}
	}
	for name, root := range a.vault.External {
		rel, ok := relUnder(root, path)
		if !ok {
			continue
		}
		if a.findNode(name) != nil {
			return name + "/" + rel, true
		}
	}
	return "", false
}

// relUnder returns path relative to root, slash separated, when it lies
// under it.
func relUnder(root, path string) (string, bool) {
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return "", false
	}
	rel, err := filepath.Rel(absRoot, filepath.Clean(path))
	if err != nil || rel == "." || filepath.IsAbs(rel) {
		return "", false
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", false
	}
	return filepath.ToSlash(rel), true
}

// externalFilesFromArgs returns the Markdown files among a launch's
// arguments, as a second instance forwards them.
func externalFilesFromArgs(args []string, workingDir string) []string {
	var files []string
	for _, arg := range args {
		path := arg
		if u, err := url.Parse(arg); err == nil && u.Scheme == "file" {
			path = filepath.FromSlash(u.Path)
			if runtime.GOOS == "windows" {
				path = strings.TrimPrefix(path, `\`)
			}
		}
		if !filepath.IsAbs(path) {
			path = filepath.Join(workingDir, path)
		}
		if externalDocPath(path) {
			files = append(files, path)
		}
	}
	return files
}
