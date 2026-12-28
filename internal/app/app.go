package app

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/richtext"

	"swift/internal/markdown"
	"swift/internal/remote"
)

// docState is the document open in the editor.
type docState struct {
	Rel       string
	Title     string
	Doc       *richtext.Document
	Saved     string
	Dirty     bool
	MTime     time.Time
	ScrollTop float64
	// ScrollAnchor is the document position at the top of the viewport,
	// kept with ScrollTop so the same text comes back after a reopen.
	ScrollAnchor int

	// Markdown is the text the web editor holds, the authoritative text
	// while Web is set. The native rich text model is parsed from it only
	// when an export needs it.
	Markdown string
	// Web tells that the document is shown in the page's web editor.
	Web bool

	// ownWrites remembers the last texts this app wrote, so the watch's
	// echo of an earlier save is not mistaken for another program's
	// change while the author keeps typing.
	ownWrites [][sha256.Size]byte

	// TitleDraft is the title as typed on the page, and ShowTitle tells
	// that the page shows the large title field above the text. Every
	// page does, so the name is editable where it is read.
	TitleDraft   string
	ShowTitle    bool
	titleFocused bool

	// PageLineHeight and PageFontSize are the page's display settings.
	PageLineHeight float32
	PageFontSize   float32

	// Note tells that the page is the quick note, which belongs to no
	// knowledge base until it is saved to one.
	Note bool
	// Temp tells that the note came from a Markdown file the system asked
	// the app to open. It is kept aside, so the quick note stays as it
	// was until the temporary one is saved to a knowledge base.
	Temp bool
	// Source is the file a temporary note was opened from.
	Source string

	// ReadOnly shows a document of an external knowledge base, which the
	// app reads where it is and does not write.
	ReadOnly bool

	// codeFences keeps the language and title of the fenced code blocks,
	// by paragraph ID: the editor carries the text, not Markdown's info
	// string, so the app puts it back when it saves.
	codeFences map[string]codeFenceInfo

	// externalConflict and externalDeleted remember that the file on disk
	// was changed or removed while the page had unsaved edits, so the
	// notice shows once and saving resolves it.
	externalConflict bool
	externalDeleted  bool
}

// promptState asks for one line of text.
type promptState struct {
	Title   string
	Label   string
	Value   string
	OKLabel string
	OnOK    func(string) error
	Err     string
}

// firstDocState names the first knowledge base and its first document, in
// a vault that has no knowledge base yet.
type firstDocState struct {
	KB    string
	Title string
	Err   string
}

// confirmState asks whether to do something.
type confirmState struct {
	Title     string
	Message   string
	OKLabel   string
	Dangerous bool
	OnOK      func()
}

// pickerState chooses a folder of a knowledge base.
type pickerState struct {
	Title    string
	Hint     string
	OKLabel  string
	Selected string
	OnOK     func(rel string) error
}

// clipboardState is a resource copied in the tree, and whether its
// children were copied with it.
type clipboardState struct {
	rel  string
	deep bool
}

type app struct {
	cfg   *Config
	vault *Vault
	tree  []*Node
	win   *mygo.Window

	// pasteItem pastes into the editor, and is enabled only while the
	// editor has the focus.
	pasteItem     *mygo.MenuItem
	editorFocused bool

	selected      string
	selectedIsDir bool
	// allKBs shows the page listing every knowledge base, with the
	// sidebar's 常用 list beside it.
	allKBs   bool
	openDirs map[string]*bool

	doc         *docState
	previewMode bool
	saveAt      time.Time
	// pendingOpen are files the system asked to open before the window
	// and the vault were ready.
	pendingOpen []string
	// ready tells that the window exists and the app can show a document.
	ready bool
	// noteTabs are the quick note page's tabs: the quick note first, then
	// the files opened from outside the vault. noteActive is the tab
	// shown.
	noteTabs    []NoteTab
	noteActive  int
	notesLoaded bool
	// dashboardCache holds the workbench statistics until the tree, a
	// document, or the calendar day changes.
	dashboardCache *dashboardData

	prompt  *promptState
	confirm *confirmState

	// firstDoc asks for the names of a first knowledge base and document.
	firstDoc *firstDocState

	settingsOpen        bool
	settingsSection     string
	settingsNotice      string
	settingsNoticeIsErr bool
	pageSettingsOpen    bool
	trashOpen           bool
	trash               []TrashEntry

	searchOpen    bool
	searchQuery   string
	searchResults []SearchResult
	searchNote    string

	// The dropdown menus drawn in the window: the knowledge base's plus,
	// the folder's More and the editor's Export.
	kbMenuOpen       bool
	moreMenuOpen     bool
	kbAddMenuOpen    bool
	kbImportMenuOpen bool
	importMenuOpen   bool
	outlineOpen      bool
	insertMenuOpen   bool
	insertSlash      bool
	insertQuery      string
	caretX, caretY   float32
	insertFocus      bool
	blockMenuOpen    bool
	docMoreOpen      bool
	// share is the open document's share popup, when it shows.
	share *shareDialog
	// rowMenu is the node whose tree row menu shows, by its path, and
	// rowPlus the node whose add menu shows. cardMenu is the knowledge
	// base card whose menu shows on the all-knowledge-bases page.
	rowMenu  string
	rowPlus  string
	cardMenu string

	// clipboard holds the document or folder copied in the tree.
	clipboard *clipboardState

	// picker chooses a knowledge base or folder, for a new document or
	// for saving the quick note.
	picker *pickerState

	// find is the find bar of the editor.
	findOpen    bool
	findFocus   bool
	findQuery   string
	findMatches [][2]int
	findIndex   int
	findRefocus bool

	// searchScope is the knowledge base or resource searched, "" for all.
	searchScope string
	searchFocus bool

	// focusBody puts the caret at the start of the text after a title is
	// entered.
	focusBody   bool
	saveWake    *time.Timer
	toast       string
	toastUntil  time.Time
	lakebookJob *lakebookImportJob
	narrowMode  bool

	pending   func()
	deferred  func()
	lastTitle string
	errMsg    string

	// syncJobs mirror the vault to its switched-on remotes while they
	// run, one per remote.
	syncJobs []*syncJob
	// testSyncFS, when set by tests, is the file system the mirror writes
	// to instead of the S3 one the settings name.
	testSyncFS remote.FS
	// syncNotes holds the test and manual-sync messages of S3 and the
	// server separately, so one remote's error never shows under the
	// other. syncNoteFor maps a provider to its note.
	syncNotes [2]syncNote
	// syncTab chooses which remote's settings show: 0 is S3 and 1 is the
	// server. syncTabInit picks the first tab once, preferring the one
	// that is enabled.
	syncTab     int
	syncTabInit bool
	// syncQueued remembers 立即同步 requests made while a settings change
	// waits for the running sync. They are sent to the new jobs once the
	// restart happens, so closing the settings window does not lose them.
	syncQueued map[remote.Provider]bool
	// syncRestoring is set while a restore from a remote runs; the UI
	// hides the other sync actions until it ends. syncRestoreDone asks
	// the next view to reload the tree after files arrived.
	syncRestoring       atomic.Bool
	syncRestoreDone     atomic.Bool
	syncResult          *syncResultState
	showSyncSecret      bool
	sidebarCollapsed    bool
	treeCollapsed       bool
	kbRailOpen          bool
	syncRetryPending    bool
	syncRestartPending  bool
	hideAfterFullScreen bool
	refocusEditor       bool
	quitting            bool

	tray *mygo.Tray

	// The Obsidian-style document page is a web view.
	webView   *mygo.WebView
	webReady  bool
	webFailed bool
	webSentID string
	editorWeb bool

	// kbWatch follows the open knowledge base's folder on disk.
	kbWatch *kbWatch

	diagnostics *diagnosticLogger
	logNote     string
	logNoteErr  bool
}

func newApp() *app {
	a := &app{cfg: loadConfig(), openDirs: map[string]*bool{}}
	if a.cfg.Workspace != "" {
		if v, err := OpenVault(a.cfg.Workspace); err == nil {
			a.vault = v
			a.refreshTree()
		}
	}
	return a
}

func (a *app) refreshTree() {
	if a.vault == nil {
		return
	}
	a.dashboardCache = nil
	if a.openDirs == nil {
		a.openDirs = map[string]*bool{}
	}
	tree, err := a.vault.Tree()
	if err != nil {
		a.setError(err)
		return
	}
	a.tree = tree
	var walk func([]*Node)
	walk = func(nodes []*Node) {
		for _, n := range nodes {
			if n.IsDir && a.openDirs[n.Rel] == nil {
				open := !strings.Contains(n.Rel, "/")
				a.openDirs[n.Rel] = &open
			}
			walk(n.Children)
		}
	}
	walk(tree)
	if a.selected != "" && a.findNode(a.selected) == nil {
		a.selected = ""
		a.doc = nil
	}
	if n := a.findNode(a.selected); n != nil {
		a.selectedIsDir = n.IsDir
	}
	a.syncTouch()
}

func (a *app) findNode(rel string) *Node {
	var find func([]*Node) *Node
	find = func(nodes []*Node) *Node {
		for _, n := range nodes {
			if n.Rel == rel {
				return n
			}
			if got := find(n.Children); got != nil {
				return got
			}
		}
		return nil
	}
	return find(a.tree)
}

func (a *app) openState(rel string) *bool {
	if a.openDirs == nil {
		a.openDirs = map[string]*bool{}
	}
	p := a.openDirs[rel]
	if p == nil {
		b := false
		p = &b
		a.openDirs[rel] = p
	}
	return p
}

func (a *app) setError(err error) {
	if err == nil {
		return
	}
	a.errMsg = err.Error()
}

func (a *app) update() {
	if a.win != nil {
		a.win.Update(func() {})
	}
}

// openDoc shows a document in the editor.
func (a *app) openDoc(rel string) {
	a.allKBs = false
	a.findOpen = false
	if a.doc != nil && a.doc.Rel == rel {
		a.selected = rel
		a.selectedIsDir = false
		return
	}
	a.flushTitle()
	a.flushDoc()
	md, mtime, err := a.vault.ReadDoc(rel)
	if err != nil {
		a.setError(err)
		return
	}
	kb := topRel(rel)
	scrollTop := a.vault.ScrollFor(kb, rel)
	web := a.editorWeb && a.webView != nil
	saved := md
	var fences map[string]codeFenceInfo
	var document *richtext.Document
	if !web {
		text := richtext.ParseMarkdown(md)
		if strings.TrimSpace(md) == "" {
			text = richtext.NewText("")
		}
		text = a.loadImages(text, rel)
		text, fences = a.annotateCodeFences(text, md)
		document = a.newNativeDocument(text)
		saved = nativeMarkdown(document.Text(), fences)
	}
	a.doc = &docState{
		Rel:          rel,
		Title:        titleOf(rel),
		Doc:          document,
		Saved:        saved,
		Markdown:     md,
		Web:          web,
		MTime:        mtime,
		ScrollTop:    scrollTop,
		ScrollAnchor: a.vault.AnchorFor(kb, rel),
		codeFences:   fences,
	}
	a.previewMode = a.opensInPreview()
	a.loadPageSettings(a.doc)
	// Every page shows its title above the text, editable in place.
	a.doc.ShowTitle = true
	a.doc.TitleDraft = a.doc.Title
	if untitledTitle(a.doc.Title) {
		a.doc.TitleDraft = ""
	}
	a.selected = rel
	a.selectedIsDir = false
	// Open the folders above it, so the tree shows where it is.
	for parent := parentRel(rel); parent != ""; parent = parentRel(parent) {
		*a.openState(parent) = true
	}
	a.vault.TouchRecent(rel)
	a.vault.SetNavigation(kb, rel, scrollTop)
	a.saveNavigation()
	if web {
		a.refocusEditor = false
		a.sendWebOpen()
	} else {
		a.refocusEditor = true
	}
}

// opensInPreview reports whether documents open as a reader.
func (a *app) opensInPreview() bool {
	return a.cfg != nil && a.cfg.OpenInPreview
}

// openNewDoc opens a document just made. A new page is for writing, so it
// opens for editing even when documents default to the reader.
func (a *app) openNewDoc(rel string) {
	a.openDoc(rel)
	if !a.previewMode {
		return
	}
	a.previewMode = false
	if a.isWebDoc() {
		a.sendWebCommand("preview", false)
	}
}

func topRel(rel string) string {
	top, _, _ := strings.Cut(rel, "/")
	return top
}

func (a *app) saveNavigation() {
	if a.vault == nil {
		return
	}
	if err := a.vault.SaveNavigation(); err != nil {
		a.setError(err)
	}
}

// moveNavigation follows a renamed or moved document, folder, or
// knowledge base.
func (a *app) moveNavigation(oldRel, newRel string) {
	if a.vault == nil || oldRel == "" || oldRel == newRel {
		return
	}
	next := make(map[string]NavigationEntry, len(a.vault.Navigation))
	for kb, entry := range a.vault.Navigation {
		if relWithin(entry.Doc, oldRel) {
			entry.Doc = newRel + strings.TrimPrefix(entry.Doc, oldRel)
			kb = topRel(entry.Doc)
		} else if relWithin(kb, oldRel) {
			kb = newRel + strings.TrimPrefix(kb, oldRel)
		}
		if len(entry.Scrolls) > 0 {
			scrolls := make(map[string]float64, len(entry.Scrolls))
			for doc, scrollTop := range entry.Scrolls {
				if relWithin(doc, oldRel) {
					doc = newRel + strings.TrimPrefix(doc, oldRel)
				}
				scrolls[doc] = scrollTop
			}
			entry.Scrolls = scrolls
		}
		if len(entry.Anchors) > 0 {
			anchors := make(map[string]int, len(entry.Anchors))
			for doc, anchor := range entry.Anchors {
				if relWithin(doc, oldRel) {
					doc = newRel + strings.TrimPrefix(doc, oldRel)
				}
				anchors[doc] = anchor
			}
			entry.Anchors = anchors
		}
		next[kb] = entry
	}
	a.vault.Navigation = next
	a.saveNavigation()
}

// rememberWrite records a text this app wrote, keeping only the recent
// ones: a watch may report an older save after a newer one.
func (d *docState) rememberWrite(md string) {
	const keep = 8
	d.ownWrites = append(d.ownWrites, sha256.Sum256([]byte(md)))
	if len(d.ownWrites) > keep {
		d.ownWrites = d.ownWrites[len(d.ownWrites)-keep:]
	}
}

// wrote reports whether md is one of the texts this app wrote.
func (d *docState) wrote(md string) bool {
	sum := sha256.Sum256([]byte(md))
	for _, own := range d.ownWrites {
		if own == sum {
			return true
		}
	}
	return false
}

func titleOf(rel string) string {
	base := path.Base(rel)
	return strings.TrimSuffix(base, filepath.Ext(base))
}

// titleUntitled is the name of a document created without a title, and
// untitledTitle reports whether title is one of its numbered copies.
const titleUntitled = "无标题文档"

func untitledTitle(title string) bool {
	for _, base := range []string{titleUntitled, "未命名文档"} {
		if title == base || strings.HasPrefix(title, base+" ") {
			return true
		}
	}
	return false
}

func parentRel(rel string) string {
	d := path.Dir(rel)
	if d == "." {
		return ""
	}
	return d
}

// flushDoc writes pending edits. The page's Markdown is authoritative for
// documents it holds; the native editor's text otherwise.
func (a *app) flushDoc() {
	if a.doc == nil || !a.doc.Dirty {
		return
	}
	doc := a.doc
	if doc.ReadOnly {
		doc.Dirty = false
		return
	}
	md := doc.Markdown
	if !doc.Web {
		md = nativeMarkdown(doc.Doc.Text(), doc.codeFences)
	}
	if md == doc.Saved && !doc.Note {
		doc.Dirty = false
		if doc.Web {
			a.sendWebStatus("saved", "已保存")
		}
		return
	}
	if doc.Note {
		title := doc.Title
		if title == "" {
			title = "小记"
		}
		if err := a.writeNoteTab(doc.Source, title, md); err != nil {
			a.setError(err)
			return
		}
		doc.rememberWrite(md)
		doc.Saved = md
		doc.MTime = time.Now()
		doc.Dirty = false
		doc.externalConflict = false
		doc.externalDeleted = false
		if doc.Web {
			a.sendWebStatus("saved", "已保存")
		}
		return
	}
	mtime, err := a.vault.WriteDoc(doc.Rel, md)
	if err != nil {
		a.setError(err)
		if doc.Web {
			a.sendWebStatus("error", "保存失败")
		}
		return
	}
	doc.rememberWrite(md)
	doc.Saved = md
	doc.MTime = mtime
	doc.Dirty = false
	doc.externalConflict = false
	doc.externalDeleted = false
	a.dashboardCache = nil
	if doc.Web {
		a.sendWebStatus("saved", "已保存")
	}
	a.syncTouch()
}

func (a *app) markDocDirty() {
	if a.doc == nil {
		return
	}
	a.doc.Dirty = true
	a.saveAt = time.Now().Add(600 * time.Millisecond)
	if a.win == nil {
		return
	}
	// One timer redraws the page after the typing stops. Scheduling a
	// timer for every keystroke used to wake the main thread repeatedly
	// for a save that waits for the same quiet spell.
	if a.saveWake == nil {
		win := a.win
		a.saveWake = time.AfterFunc(650*time.Millisecond, func() {
			win.Update(func() {})
		})
	} else {
		a.saveWake.Reset(650 * time.Millisecond)
	}
}

func (a *app) maybeSave() {
	if a.doc != nil && a.doc.Dirty && !a.saveAt.IsZero() && time.Now().After(a.saveAt) {
		a.flushDoc()
	}
}

// loadImages reads the images referenced by a Markdown document so the
// editor can draw them.
func (a *app) loadImages(text richtext.Text, docRel string) richtext.Text {
	return a.mapAttachments(text, func(at *richtext.Attachment) *richtext.Attachment {
		if at.Image != nil || at.URL == "" {
			return at
		}
		filename, ok := a.vault.ResolveAsset(docRel, at.URL)
		if !ok {
			return at
		}
		b, err := os.ReadFile(filename)
		if err != nil {
			return at
		}
		bmp, err := ui.DecodeBitmap(b)
		if err != nil {
			return at
		}
		cp := *at
		cp.Image = bmp
		return &cp
	})
}

// insertImage asks for a picture and puts it into the open document.
func (a *app) insertImage() {
	if a.doc == nil || a.doc.ReadOnly {
		return
	}
	if a.isWebDoc() {
		result, err := a.webPickImage(a.docKey())
		if err != nil {
			a.setError(err)
			return
		}
		a.sendWebInsert(result.Text)
		return
	}
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
		Parent:  a.win,
		Title:   "插入图片",
		Filters: []mygo.FileFilter{{Name: "图片", Extensions: []string{"png", "jpg", "jpeg", "gif", "webp", "bmp"}}},
	})
	if err != nil {
		a.setError(err)
		return
	}
	for _, filename := range paths {
		b, err := os.ReadFile(filename)
		if err != nil {
			a.setError(err)
			continue
		}
		bmp, err := ui.DecodeBitmap(b)
		if err != nil {
			a.setError(err)
			continue
		}
		var url string
		if a.doc.Note {
			url, err = a.vault.ImportNoteAssetBytes(filepath.Base(filename), b)
		} else {
			url, err = a.vault.ImportAsset(a.doc.Rel, filename)
		}
		if err != nil {
			a.setError(err)
			continue
		}
		a.doc.Doc.InsertAttachment(&richtext.Attachment{
			Image: bmp,
			URL:   url,
			Name:  filepath.Base(filename),
		})
		a.markDocDirty()
	}
}

func (a *app) wordCount() int {
	if a.doc == nil || a.doc.Doc == nil {
		return 0
	}
	return countWords(a.doc.Doc.Text().PlainText())
}

func countWords(s string) int {
	count := 0
	inWord := false
	for _, r := range s {
		switch {
		case r == richtext.ObjectReplacement:
			inWord = false
		case unicode.IsSpace(r):
			inWord = false
		case unicode.Is(unicode.Han, r):
			count++
			inWord = false
		case !inWord:
			count++
			inWord = true
		}
	}
	return count
}

// newParent returns the folder new items go into, creating the first
// knowledge base when the vault is empty.
func (a *app) newParent() (string, bool) {
	if a.vault == nil {
		return "", false
	}
	if a.selected != "" {
		if n := a.findNode(a.selected); n != nil {
			if n.IsDir {
				return n.Rel, true
			}
			return parentRel(n.Rel), true
		}
	}
	if len(a.tree) > 0 {
		return a.tree[0].Rel, true
	}
	kb, err := a.createKnowledgeBase("我的知识库")
	if err != nil {
		a.setError(err)
		return "", false
	}
	a.refreshTree()
	return kb, true
}

func (a *app) askNewKnowledgeBase() {
	if a.vault == nil {
		return
	}
	a.prompt = &promptState{
		Title:   "新建知识库",
		Label:   "名称",
		Value:   "新知识库",
		OKLabel: "创建",
		OnOK: func(value string) error {
			rel, err := a.createKnowledgeBase(value)
			if err != nil {
				return err
			}
			a.allKBs = false
			a.selected = rel
			a.selectedIsDir = true
			a.openState(rel)
			*a.openState(rel) = true
			a.refreshTree()
			return nil
		},
	}
}

func (a *app) askNewFolder() {
	parent, ok := a.newParent()
	if !ok {
		return
	}
	a.askNewFolderIn(parent)
}

// askNewFolderIn asks for a folder directly in parent, as the knowledge
// base's own menu does.
func (a *app) askNewFolderIn(parent string) {
	a.askNewFolderTitled(parent, "新建目录", "新目录")
}

// askNewGroupIn asks for a folder in the words the add menu uses.
func (a *app) askNewGroupIn(parent string) {
	a.askNewFolderTitled(parent, "新建分组", "新分组")
}

func (a *app) askNewFolderTitled(parent, title, value string) {
	a.prompt = &promptState{
		Title:   title,
		Label:   "名称",
		Value:   value,
		OKLabel: "创建",
		OnOK: func(value string) error {
			rel, err := a.vault.CreateFolder(parent, value)
			if err != nil {
				return err
			}
			*a.openState(parent) = true
			*a.openState(rel) = true
			a.flushDoc()
			a.doc = nil
			a.allKBs = false
			a.selected = rel
			a.selectedIsDir = true
			a.refreshTree()
			return nil
		},
	}
}

func (a *app) askNewDoc() {
	if len(a.tree) == 0 {
		a.askFirstDoc()
		return
	}
	parent, ok := a.newParent()
	if !ok {
		return
	}
	a.askNewDocIn(parent)
}

// askNewDocIn creates an untitled document in parent, as 语雀 does: the
// page shows the large title field where the title is typed.
func (a *app) askNewDocIn(parent string) {
	rel, err := a.vault.CreateDoc(parent, titleUntitled)
	if err != nil {
		a.setError(err)
		return
	}
	*a.openState(parent) = true
	a.refreshTree()
	a.openNewDoc(rel)
}

// askFirstDoc asks for the names of a first knowledge base and its first
// document, in a vault that has no knowledge base yet.
func (a *app) askFirstDoc() {
	a.firstDoc = &firstDocState{KB: "我的知识库", Title: "第一篇文档"}
	a.update()
}

// createFirstDoc makes the knowledge base and the document the first-doc
// dialog named, and opens the document.
func (a *app) createFirstDoc() error {
	kbName := strings.TrimSpace(a.firstDoc.KB)
	title := strings.TrimSpace(a.firstDoc.Title)
	if kbName == "" {
		return errors.New("知识库名称不能为空")
	}
	if title == "" {
		title = titleUntitled
	}
	kb, err := a.createKnowledgeBase(kbName)
	if err != nil {
		return err
	}
	rel, err := a.vault.CreateDoc(kb, title)
	if err != nil {
		return err
	}
	a.firstDoc = nil
	*a.openState(kb) = true
	a.refreshTree()
	a.openNewDoc(rel)
	return nil
}

// pickerDir turns a picker's choice into the folder a document goes in: a
// folder itself, or the folder beside a document.
func (a *app) pickerDir(rel string) (string, error) {
	if a.vault.IsDir(rel) {
		return rel, nil
	}
	return a.vault.EnsureDocDir(rel)
}

// defaultPickerDir is where the picker starts: the knowledge base of the
// selected resource, or the first knowledge base.
func (a *app) defaultPickerDir() string {
	if kb := a.contextKB(); kb != nil {
		return kb.Rel
	}
	if len(a.tree) > 0 {
		return a.tree[0].Rel
	}
	return ""
}

// askNewDocAt asks where a new document goes before creating it, and
// asks for the names of a first knowledge base and document when there
// is no knowledge base yet.
func (a *app) askNewDocAt() {
	if a.vault == nil {
		return
	}
	a.flushTitle()
	a.flushDoc()
	if len(a.tree) == 0 {
		a.askFirstDoc()
		return
	}
	a.picker = &pickerState{
		Title:    "新建文档",
		Hint:     "选择知识库、目录或文档，文档会放在其中",
		OKLabel:  "创建",
		Selected: a.defaultPickerDir(),
		OnOK: func(rel string) error {
			dir, err := a.pickerDir(rel)
			if err != nil {
				return err
			}
			a.askNewDocIn(dir)
			return nil
		},
	}
	a.update()
}

// askNoteSaveTo asks where the quick note goes in the knowledge bases.
func (a *app) askNoteSaveTo() {
	if a.doc == nil || !a.doc.Note {
		return
	}
	a.flushTitle()
	a.flushDoc()
	if len(a.tree) == 0 {
		if _, err := a.createKnowledgeBase("我的知识库"); err != nil {
			a.setError(err)
			return
		}
		a.refreshTree()
	}
	a.picker = &pickerState{
		Title:    "保存到",
		Hint:     "选择知识库、目录或文档，小记会成为其中的一篇文档",
		OKLabel:  "保存",
		Selected: a.defaultPickerDir(),
		OnOK:     a.saveNoteTo,
	}
	a.update()
}

// saveNoteTo makes the quick note a document under rel.
func (a *app) saveNoteTo(rel string) error {
	if a.doc == nil || !a.doc.Note {
		return errors.New("没有可保存的小记")
	}
	a.flushTitle()
	a.flushDoc()
	title := strings.TrimSpace(a.doc.Title)
	if title == "" {
		title = "小记"
	}
	// The document is Markdown, whatever the opened file was called.
	if ext := filepath.Ext(title); ext != "" {
		switch strings.ToLower(ext) {
		case ".md", ".markdown", ".txt":
			title = strings.TrimSuffix(title, ext)
		}
	}
	md := a.doc.Markdown
	if !a.doc.Web {
		md = nativeMarkdown(a.doc.Doc.Text(), a.doc.codeFences)
	}
	dir, err := a.pickerDir(rel)
	if err != nil {
		return err
	}
	docRel, err := a.vault.CreateDoc(dir, title)
	if err != nil {
		return err
	}
	md, err = a.vault.MoveNoteAssets(docRel, md)
	if err != nil {
		return err
	}
	if _, err := a.vault.WriteDoc(docRel, md); err != nil {
		return err
	}
	// The tab the note went to a knowledge base from is done: the quick
	// note empties, or the file's tab closes, while the other tabs stay.
	a.loadNoteTabs()
	if a.doc.Source == "" {
		if err := a.vault.ClearNote(); err != nil {
			return err
		}
		// File tabs may still show pictures from the shared asset folder.
		if len(a.noteTabs) == 1 {
			a.vault.RemoveNoteAssets()
		}
		a.noteTabs[0] = NoteTab{}
		if a.noteActive != 0 {
			a.noteActive = 0
		}
	} else if index := a.noteTabIndex(a.doc.Source); index > 0 {
		a.noteTabs = append(a.noteTabs[:index], a.noteTabs[index+1:]...)
		a.noteActive = 0
	}
	a.saveNoteTabs()
	a.doc.Dirty = false
	a.doc.rememberWrite(md)
	a.doc.Saved = md
	a.refreshTree()
	a.openNewDoc(docRel)
	return nil
}

// commitDocTitle renames the open document to the title typed on its page.
// It runs after the frame that reported the title, so that the view is not
// rebuilt halfway through building it.
func (a *app) commitDocTitle() {
	if a.applyTitleDraft() {
		a.update()
	}
}

// flushTitle applies a title typed on the page before the document is
// left, as a click on another document does not wait for the blur.
func (a *app) flushTitle() {
	a.applyTitleDraft()
}

// applyTitleDraft renames the open document to the title typed on its
// page, and reports whether it did.
func (a *app) applyTitleDraft() bool {
	if a.doc == nil || !a.doc.ShowTitle || a.doc.ReadOnly {
		return false
	}
	title := strings.TrimSpace(a.doc.TitleDraft)
	if a.doc.Note {
		if title == "" {
			title = "小记"
		}
		if title == a.doc.Title {
			return false
		}
		a.doc.Title = title
		a.doc.TitleDraft = title
		a.loadNoteTabs()
		a.setNoteTab(a.doc.Source, title, a.doc.Markdown)
		a.saveNoteTabs()
		a.markDocDirty()
		return true
	}
	if title == "" || title == a.doc.Title {
		return false
	}
	if err := a.renameOpenDoc(title); err != nil {
		a.setError(err)
		return false
	}
	return true
}

// renameOpenDoc renames the open document in place, keeping it open and
// its title field in step with the new name.
func (a *app) renameOpenDoc(title string) error {
	if a.doc == nil {
		return nil
	}
	a.flushDoc()
	oldRel := a.doc.Rel
	newRel, err := a.vault.Rename(oldRel, title)
	if err != nil {
		return err
	}
	a.moveNavigation(oldRel, newRel)
	a.doc.Rel = newRel
	a.doc.Title = titleOf(newRel)
	a.doc.TitleDraft = a.doc.Title
	if a.cfg != nil && a.cfg.PageSettings != nil {
		if settings, ok := a.cfg.PageSettings[oldRel]; ok {
			delete(a.cfg.PageSettings, oldRel)
			a.cfg.PageSettings[newRel] = settings
			if err := saveConfig(a.cfg); err != nil {
				a.setError(err)
			}
		}
	}
	a.selected = newRel
	a.selectedIsDir = false
	for parent := parentRel(newRel); parent != ""; parent = parentRel(parent) {
		*a.openState(parent) = true
	}
	a.refreshTree()
	return nil
}

func (a *app) askRename(rel string) {
	// A title typed on the page applies first, so that the prompt renames
	// where the document is now.
	if a.doc != nil && a.doc.Rel == rel {
		a.flushTitle()
		rel = a.doc.Rel
	}
	n := a.findNode(rel)
	if n == nil {
		return
	}
	a.prompt = &promptState{
		Title:   "重命名",
		Label:   "名称",
		Value:   n.Title(),
		OKLabel: "保存",
		OnOK: func(value string) error {
			return a.renameNode(rel, value)
		},
	}
}

// renameNode renames rel and keeps the open document open, with its title
// field, when it is rel or inside it.
func (a *app) renameNode(rel, value string) error {
	under := func(docRel string) bool {
		return docRel == rel || strings.HasPrefix(docRel, rel+"/")
	}
	// Save the open document before the file moves.
	openUnder := a.doc != nil && under(a.doc.Rel)
	if openUnder {
		a.flushDoc()
	}
	show, draft := false, ""
	if openUnder {
		show, draft = a.doc.ShowTitle, a.doc.TitleDraft
	}
	same := a.doc != nil && a.doc.Rel == rel
	newRel, err := a.vault.Rename(rel, value)
	if err != nil {
		return err
	}
	a.moveNavigation(rel, newRel)
	if !strings.Contains(rel, "/") && rel != newRel {
		if err := a.renameKBPin(rel, newRel); err != nil {
			a.setError(err)
		}
	}
	if openUnder {
		moved := newRel + strings.TrimPrefix(a.doc.Rel, rel)
		a.doc = nil
		a.openDoc(moved)
		if a.doc != nil && show {
			a.doc.ShowTitle = true
			if same {
				// The title prompt named the document itself.
				a.doc.TitleDraft = a.doc.Title
			} else {
				a.doc.TitleDraft = draft
			}
		}
	}
	if under(a.selected) {
		a.selected = newRel + strings.TrimPrefix(a.selected, rel)
	}
	a.refreshTree()
	return nil
}

func (a *app) askDelete(rel string) {
	n := a.findNode(rel)
	if n == nil {
		return
	}
	a.confirm = &confirmState{
		Title:     "删除“" + n.Title() + "”",
		Message:   "将移到回收站，可以还原。",
		OKLabel:   "删除",
		Dangerous: true,
		OnOK: func() {
			docAffected := a.doc != nil && relWithin(a.doc.Rel, rel)
			selectedAffected := a.selected != "" && relWithin(a.selected, rel)
			if err := a.vault.Trash(rel); err != nil {
				a.setError(err)
				return
			}
			if !strings.Contains(rel, "/") {
				if err := a.forgetKBPin(rel); err != nil {
					a.setError(err)
				}
			}
			if docAffected {
				a.doc = nil
			}
			a.refreshTree()
			if selectedAffected && !a.selectAfterRemoval(rel, strings.Split(rel, "/")[0]) {
				a.selected = ""
				a.selectedIsDir = false
			}
			a.update()
		},
	}
}

// selectAfterRemoval picks the nearest parent that still exists after rel
// went to the trash, so deleting a folder keeps its knowledge base open
// rather than falling back to the workbench.
func (a *app) selectAfterRemoval(rel, fallback string) bool {
	for parent := parentRel(rel); parent != ""; parent = parentRel(parent) {
		n := a.findNode(parent)
		if n == nil {
			continue
		}
		if n.IsDir {
			a.doc = nil
			a.selected = n.Rel
			a.selectedIsDir = true
			return true
		}
		a.openDoc(n.Rel)
		return true
	}
	if fallback != "" {
		if n := a.findNode(fallback); n != nil {
			if n.IsDir {
				a.doc = nil
				a.selected = n.Rel
				a.selectedIsDir = true
				return true
			}
			a.openDoc(n.Rel)
			return true
		}
	}
	return false
}

func (a *app) dropNode(dragged, target *Node) {
	if dragged.Rel == target.Rel {
		return
	}
	newParent := ""
	before := ""
	switch {
	case !strings.Contains(target.Rel, "/") && target.IsDir:
		// Knowledge bases only reorder among themselves.
		newParent = ""
		before = target.Name
	case target.IsDir:
		if !a.canNest(target) {
			return
		}
		newParent = target.Rel
	case !strings.Contains(target.Rel, "/"):
		return
	default:
		// A document holds children too, in the folder beside it.
		if !a.canNest(target) {
			return
		}
		dir, ok := a.childrenDir(target)
		if !ok {
			return
		}
		newParent = dir
	}
	if newParent != "" && treeLevel(newParent)+a.subtreeDepth(dragged) > maxTreeLevel {
		a.setError(fmt.Errorf("目录最多支持 %d 个层级", maxTreeLevel))
		return
	}
	a.moveNode(dragged.Rel, newParent, before)
}

// dropTreeItem drops a dragged node on a tree row: the row's top or bottom
// strip inserts it between the rows, the middle nests it into the row's
// node.
func (a *app) dropTreeItem(rel string, target *Node, edge string) {
	// Knowledge bases reorder in the sidebar's own list, not in the tree.
	if !strings.Contains(rel, "/") {
		return
	}
	from := a.findNode(rel)
	if from == nil || from.Rel == target.Rel || relWithin(target.Rel, from.Rel) {
		return
	}
	if edge != "top" && edge != "bottom" {
		a.dropNode(from, target)
		a.update()
		return
	}
	parent := parentRel(target.Rel)
	if parent == "" {
		return
	}
	before := target.Name
	if edge == "bottom" {
		before = a.nextSiblingName(parent, target.Name)
	}
	if treeLevel(parent)+a.subtreeDepth(from) > maxTreeLevel {
		a.setError(fmt.Errorf("目录最多支持 %d 个层级", maxTreeLevel))
		return
	}
	a.moveNode(from.Rel, parent, before)
	a.update()
}

// nextSiblingName returns the entry shown after name in parent's children,
// or "" when name is the last one.
func (a *app) nextSiblingName(parent, name string) string {
	n := a.findNode(parent)
	if n == nil {
		return ""
	}
	for i, child := range n.Children {
		if child.Name == name && i+1 < len(n.Children) {
			return n.Children[i+1].Name
		}
	}
	return ""
}

// dropKB reorders a knowledge base dropped on another one in the sidebar,
// above it on the row's top half and below it on its bottom half.
func (a *app) dropKB(rel string, target *Node, edge string) {
	if strings.Contains(rel, "/") || rel == target.Rel {
		return
	}
	if a.findNode(rel) == nil {
		return
	}
	before := target.Name
	if edge == "bottom" {
		before = a.nextKBName(target.Name)
	}
	a.moveNode(rel, "", before)
	a.update()
}

// nextKBName returns the knowledge base shown after name, or "" at the end.
func (a *app) nextKBName(name string) string {
	for i, n := range a.tree {
		if n.Name == name && i+1 < len(a.tree) {
			return a.tree[i+1].Name
		}
	}
	return ""
}

// maxTreeLevel is how many levels the knowledge base's tree shows, below
// the knowledge base itself.
const maxTreeLevel = 4

// treeLevel is how deep rel is below its knowledge base: 1 for the
// knowledge base's own children.
func treeLevel(rel string) int { return strings.Count(rel, "/") }

// canNestRel reports whether rel can hold children within the limit.
func canNestRel(rel string) bool { return treeLevel(rel) < maxTreeLevel }

// canNest reports whether n can hold children within the limit.
func (a *app) canNest(n *Node) bool { return canNestRel(n.Rel) }

// childrenDir returns the folder n's children go in, making the folder
// beside a document when it has none.
func (a *app) childrenDir(n *Node) (string, bool) {
	if !canNestRel(n.Rel) {
		return "", false
	}
	if n.IsDir {
		return n.Rel, true
	}
	dir, err := a.vault.EnsureDocDir(n.Rel)
	if err != nil {
		a.setError(err)
		return "", false
	}
	return dir, true
}

// newChildDoc creates an untitled document under n, which may be a folder
// or a document.
func (a *app) newChildDoc(n *Node) {
	dir, ok := a.childrenDir(n)
	if !ok {
		return
	}
	*a.openState(n.ChildrenRel()) = true
	a.askNewDocIn(dir)
}

// newChildFolder creates a folder under n, which may be a folder or a
// document.
func (a *app) newChildFolder(n *Node) {
	dir, ok := a.childrenDir(n)
	if !ok {
		return
	}
	*a.openState(n.ChildrenRel()) = true
	a.askNewFolderIn(dir)
}

// newChildGroup creates a folder under n, in the words of the add menu.
func (a *app) newChildGroup(n *Node) {
	dir, ok := a.childrenDir(n)
	if !ok {
		return
	}
	*a.openState(n.ChildrenRel()) = true
	a.askNewGroupIn(dir)
}

// subtreeDepth is how many levels a node and its children take.
func (a *app) subtreeDepth(n *Node) int { return subtreeHeight(n) }

// moveNode moves a node and keeps the open document and the selection in
// step with its new path.
func (a *app) moveNode(rel, newParentRel, beforeName string) {
	if a.doc != nil && (a.doc.Rel == rel || strings.HasPrefix(a.doc.Rel, rel+"/")) {
		a.flushDoc()
	}
	newRel, err := a.vault.Move(rel, newParentRel, beforeName)
	if err != nil {
		a.setError(err)
		return
	}
	a.moveNavigation(rel, newRel)
	if a.doc != nil && (a.doc.Rel == rel || strings.HasPrefix(a.doc.Rel, rel+"/")) {
		a.doc.Rel = newRel + strings.TrimPrefix(a.doc.Rel, rel)
	}
	if a.selected == rel || strings.HasPrefix(a.selected, rel+"/") {
		a.selected = newRel + strings.TrimPrefix(a.selected, rel)
	}
	if newParentRel != "" {
		*a.openState(newParentRel) = true
	}
	a.refreshTree()
}

// importDocument asks for a document and imports it under n, which may be
// a folder or a document.
func (a *app) importDocument(n *Node) {
	dir, ok := a.childrenDir(n)
	if !ok {
		return
	}
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
		Parent: a.win,
		Title:  "导入文档",
		Filters: []mygo.FileFilter{
			{Name: "Markdown", Extensions: []string{"md", "markdown", "mdown"}},
			{Name: "文本文件", Extensions: []string{"txt"}},
			{Name: "Word 文档", Extensions: []string{"docx"}},
		},
	})
	if err != nil {
		a.setError(err)
		return
	}
	if len(paths) == 0 {
		return
	}
	a.importDocumentFile(dir, paths[0])
}

// importMarkdownFile imports the Markdown file at srcPath into parentRel,
// copying the images it refers to into the knowledge base's assets.
func (a *app) importMarkdownFile(parentRel, srcPath string) error {
	data, err := os.ReadFile(srcPath)
	if err != nil {
		a.setError(err)
		return err
	}
	return a.writeImportedDocument(parentRel, srcPath, func(rel string) (string, error) {
		return a.importMarkdownImages(rel, filepath.Dir(srcPath), string(data)), nil
	})
}

// importMarkdownImages copies the images a Markdown text refers to, local
// files relative to srcDir, into the knowledge base's assets, and points
// the text at them.
func (a *app) importMarkdownImages(docRel, srcDir, md string) string {
	copyOne := func(ref string) (string, bool) {
		return a.importImage(docRel, srcDir, ref)
	}
	md = markdown.RewriteImageRefs(md, copyOne)
	return markdown.RewriteLocalRefs(md, func(ref string, image bool) (string, bool) {
		if image {
			return "", false
		}
		ext := strings.ToLower(filepath.Ext(ref))
		if ext == ".md" || ext == ".markdown" {
			return "", false
		}
		return copyOne(ref)
	})
}

// importImage copies the image a Markdown URL names into the knowledge
// base's assets, and returns the URL the document refers to it by.
func (a *app) importImage(docRel, srcDir, ref string) (string, bool) {
	ref = strings.TrimSpace(ref)
	if ref == "" || strings.Contains(ref, "://") || strings.HasPrefix(ref, "data:") {
		return "", false
	}
	if i := strings.IndexAny(ref, "?#"); i >= 0 {
		ref = ref[:i]
	}
	if unescaped, err := url.PathUnescape(ref); err == nil {
		ref = unescaped
	}
	p := ref
	if !filepath.IsAbs(p) {
		p = filepath.Join(srcDir, filepath.FromSlash(p))
	}
	b, err := os.ReadFile(p)
	if err != nil {
		return "", false
	}
	// Asset names have no spaces, as documents' images refer to them by
	// plain paths.
	name := strings.ReplaceAll(filepath.Base(p), " ", "-")
	moved, err := a.vault.ImportAssetBytes(docRel, name, b)
	if err != nil {
		a.setError(err)
		return "", false
	}
	return moved, true
}

// copyNode copies n in the tree, with its children when deep is true.
func (a *app) copyNode(n *Node, deep bool) {
	a.clipboard = &clipboardState{rel: n.Rel, deep: deep}
	a.rowMenu = ""
	a.update()
}

// pasteInto pastes the copied resource under n, which may be a document
// or a folder.
func (a *app) pasteInto(n *Node) {
	if a.clipboard == nil || !a.canNest(n) {
		return
	}
	dir, ok := a.childrenDir(n)
	if !ok {
		return
	}
	a.pasteAt(dir)
}

// pasteAt pastes the copied resource into the folder dir.
func (a *app) pasteAt(dir string) {
	src := a.clipboard
	if src == nil {
		return
	}
	depth := a.clipboardDepth()
	if treeLevel(dir)+depth > maxTreeLevel {
		a.setError(fmt.Errorf("目录最多支持 %d 个层级", maxTreeLevel))
		return
	}
	a.flushTitle()
	a.flushDoc()
	newRel, err := a.vault.Copy(src.rel, dir, src.deep)
	if err != nil {
		a.setError(err)
		return
	}
	a.rewriteCopied(src.rel, newRel, src.deep)
	*a.openState(dir) = true
	a.refreshTree()
	if n := a.findNode(newRel); n != nil && !n.IsDir {
		a.openDoc(newRel)
	} else {
		a.doc = nil
		a.selected = newRel
		a.selectedIsDir = true
		a.refreshTree()
	}
	a.update()
}

// clipboardDepth is how many tree levels the copied resource takes.
func (a *app) clipboardDepth() int {
	if a.clipboard == nil || !a.clipboard.deep {
		return 1
	}
	if n := a.findNode(a.clipboard.rel); n != nil {
		return subtreeHeight(n)
	}
	if tree, err := a.vault.Tree(); err == nil {
		if n := findNodeIn(tree, a.clipboard.rel); n != nil {
			return subtreeHeight(n)
		}
	}
	return 1
}

func findNodeIn(nodes []*Node, rel string) *Node {
	for _, n := range nodes {
		if n.Rel == rel {
			return n
		}
		if got := findNodeIn(n.Children, rel); got != nil {
			return got
		}
	}
	return nil
}

func subtreeHeight(n *Node) int {
	depth := 1
	for _, child := range n.Children {
		if d := subtreeHeight(child) + 1; d > depth {
			depth = d
		}
	}
	return depth
}

// rewriteCopied points the images of a copied document or folder at the
// copies in the destination knowledge base.
func (a *app) rewriteCopied(srcRel, dstRel string, deep bool) {
	if !deep {
		if !a.vault.IsDir(srcRel) {
			a.rewriteCopiedDoc(srcRel, dstRel)
		}
		return
	}
	if a.vault.IsDir(srcRel) {
		a.rewriteCopiedTree(srcRel, dstRel)
		return
	}
	a.rewriteCopiedDoc(srcRel, dstRel)
	if srcDir, ok := a.vault.DocDir(srcRel); ok {
		dstDir := strings.TrimSuffix(dstRel, filepath.Ext(dstRel))
		a.rewriteCopiedTree(srcDir, dstDir)
	}
}

// rewriteCopiedTree rewrites the images of the documents below dstDirRel,
// matching them with the documents below srcDirRel.
func (a *app) rewriteCopiedTree(srcDirRel, dstDirRel string) {
	dstAbs, err := a.vault.Abs(dstDirRel)
	if err != nil {
		return
	}
	_ = filepath.WalkDir(dstAbs, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !isMarkdown(d.Name()) {
			return nil
		}
		rel, err := filepath.Rel(dstAbs, p)
		if err != nil {
			return nil
		}
		rel = filepath.ToSlash(rel)
		a.rewriteCopiedDoc(path.Join(srcDirRel, rel), path.Join(dstDirRel, rel))
		return nil
	})
}

// rewriteCopiedDoc rewrites the image references of one copied document.
func (a *app) rewriteCopiedDoc(srcRel, dstRel string) {
	dstAbs, err := a.vault.Abs(dstRel)
	if err != nil {
		return
	}
	b, err := os.ReadFile(dstAbs)
	if err != nil {
		return
	}
	srcKB := strings.Split(srcRel, "/")[0]
	dstKB := strings.Split(dstRel, "/")[0]
	dstDir := filepath.Dir(dstAbs)
	copyOne := func(ref string) (string, bool) {
		srcAsset, ok := a.vault.AssetFile(srcRel, ref)
		if !ok {
			return "", false
		}
		if srcKB == dstKB {
			rel, err := filepath.Rel(dstDir, srcAsset)
			if err != nil {
				return "", false
			}
			return filepath.ToSlash(rel), true
		}
		data, err := os.ReadFile(srcAsset)
		if err != nil {
			return "", false
		}
		moved, err := a.vault.ImportAssetBytes(dstRel, filepath.Base(srcAsset), data)
		if err != nil {
			a.setError(err)
			return "", false
		}
		return moved, true
	}
	md := markdown.RewriteImageRefs(string(b), copyOne)
	md = markdown.RewriteLocalRefs(md, func(ref string, image bool) (string, bool) {
		if image {
			return "", false
		}
		ext := strings.ToLower(filepath.Ext(ref))
		if ext == ".md" || ext == ".markdown" {
			return "", false
		}
		return copyOne(ref)
	})
	if md == string(b) {
		return
	}
	if _, err := a.vault.WriteDoc(dstRel, md); err != nil {
		a.setError(err)
	}
}

// openFind shows the editor's find bar.
func (a *app) openFind() {
	if a.doc == nil {
		return
	}
	if a.isWebDoc() {
		a.sendWebCommand("search", true)
		return
	}
	if !a.findOpen {
		a.findOpen = true
		a.findQuery = ""
		a.findMatches = nil
		a.findIndex = -1
	}
	a.findFocus = true
	a.update()
}

// closeFind hides the find bar and gives the text its focus back.
func (a *app) closeFind() {
	if a.isWebDoc() {
		a.sendWebCommand("close-search", false)
		return
	}
	a.findOpen = false
	a.findFocus = false
	a.findRefocus = true
	a.update()
}

// runFind finds the query in the text, and selects the first match.
func (a *app) runFind() {
	a.findMatches = nil
	a.findIndex = -1
	if a.doc == nil || a.findQuery == "" {
		return
	}
	text := a.doc.Doc.Text().PlainText()
	lower := strings.ToLower(text)
	q := strings.ToLower(a.findQuery)
	if q == "" {
		return
	}
	start := 0
	for {
		i := strings.Index(lower[start:], q)
		if i < 0 {
			break
		}
		b := start + i
		e := b + len(q)
		rs := utf8.RuneCountInString(text[:b])
		re := rs + utf8.RuneCountInString(text[b:e])
		a.findMatches = append(a.findMatches, [2]int{rs, re})
		start = e
		if start >= len(text) {
			break
		}
	}
	if len(a.findMatches) > 0 {
		a.findIndex = 0
		a.selectFind()
	}
}

// selectFind highlights the current match; the editor reveals it.
func (a *app) selectFind() {
	if a.doc == nil || a.findIndex < 0 || a.findIndex >= len(a.findMatches) {
		return
	}
	m := a.findMatches[a.findIndex]
	a.doc.Doc.SetSelection(m[0], m[1])
	a.update()
}

// findNext moves to the match after dir, 1 or -1.
func (a *app) findNext(dir int) {
	if a.doc == nil {
		return
	}
	if len(a.findMatches) == 0 {
		a.runFind()
		return
	}
	a.findIndex = (a.findIndex + dir + len(a.findMatches)) % len(a.findMatches)
	a.selectFind()
}

// chooseTree opens a node chosen in the knowledge base's tree.
func (a *app) chooseTree(n *Node) {
	a.flushTitle()
	a.flushDoc()
	a.allKBs = false
	a.selected = n.Rel
	a.selectedIsDir = n.IsDir
	if n.IsDir {
		a.doc = nil
		*a.openState(n.Rel) = true
	} else {
		a.openDoc(n.Rel)
	}
	a.update()
}

// canMoveOut reports whether n is nested below a knowledge base's root.
func (a *app) canMoveOut(n *Node) bool {
	return strings.Contains(parentRel(n.Rel), "/")
}

// moveOut moves n up one level.
func (a *app) moveOut(n *Node) {
	parent := parentRel(n.Rel)
	a.moveNode(n.Rel, parentRel(parent), "")
}

// pinDoc moves n to the top of its folder.
func (a *app) pinDoc(n *Node) {
	parent := parentRel(n.Rel)
	before := ""
	if p := a.findNode(parent); p != nil {
		for _, c := range p.Children {
			if c.Rel != n.Rel {
				before = c.Name
				break
			}
		}
	}
	if before == "" {
		return
	}
	a.moveNode(n.Rel, parent, before)
}

// nodePath is a node's absolute path, for the row menu's copy action.
func (a *app) nodePath(rel string) (string, bool) {
	if a.vault == nil {
		return "", false
	}
	p, err := a.vault.Abs(rel)
	if err != nil {
		return "", false
	}
	return p, true
}

// copyNodePath puts a node's absolute path on the clipboard.
func (a *app) copyNodePath(rel string) {
	p, ok := a.nodePath(rel)
	if !ok {
		return
	}
	mygo.Clipboard.WriteText(p)
	a.flashToast("路径已复制")
}

func (a *app) refreshTrash() {
	if a.vault == nil {
		return
	}
	list, err := a.vault.ListTrash()
	if err != nil {
		a.setError(err)
		return
	}
	a.trash = list
}

func (a *app) runSearch() {
	a.searchResults = nil
	a.searchNote = ""
	q := strings.TrimSpace(a.searchQuery)
	if q == "" {
		return
	}
	results, err := a.vault.SearchIn(q, 50, a.searchScope)
	if err != nil {
		a.searchNote = err.Error()
		return
	}
	a.searchResults = results
	if len(results) == 0 {
		a.searchNote = "没有找到匹配的文档"
	}
}

func (a *app) chooseWorkspace() {
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
		Parent:            a.win,
		Title:             "选择 Swift 的文档目录",
		ButtonLabel:       "选择",
		Message:           "Swift 会把知识库和 Markdown 文档保存在这个目录中。",
		Directory:         true,
		CreateDirectories: true,
	})
	if err != nil {
		a.setError(err)
		return
	}
	if len(paths) == 0 {
		return
	}
	a.useWorkspace(paths[0])
}

func (a *app) useWorkspace(root string) {
	abs, err := filepath.Abs(root)
	if err != nil {
		a.setError(err)
		return
	}
	if a.vault != nil {
		if filepath.Clean(a.vault.Root) == filepath.Clean(abs) {
			return
		}
		a.confirm = &confirmState{
			Title:     "迁移文档目录",
			Message:   fmt.Sprintf("把当前目录中的知识库和文档移动到：\n%s\n\n目标目录必须为空。", abs),
			OKLabel:   "迁移",
			Dangerous: true,
			OnOK:      func() { a.migrateTo(abs) },
		}
		return
	}
	a.adoptWorkspace(abs)
}

func (a *app) adoptWorkspace(abs string) {
	v, err := OpenVault(abs)
	if err != nil {
		a.setError(err)
		return
	}
	a.stopSync()
	a.vault = v
	// The new vault has its own quick note and tabs.
	a.noteTabs = nil
	a.noteActive = 0
	a.notesLoaded = false
	a.cfg.Workspace = v.Root
	if err := saveConfig(a.cfg); err != nil {
		a.setError(err)
	}
	a.selected = ""
	a.doc = nil
	a.refreshTree()
	a.startSync()
	a.openPendingFiles()
}

func (a *app) migrateTo(newRoot string) {
	oldRoot := a.vault.Root
	if filepath.Clean(newRoot) == filepath.Clean(oldRoot) {
		return
	}
	if strings.HasPrefix(filepath.Clean(newRoot)+string(os.PathSeparator), filepath.Clean(oldRoot)+string(os.PathSeparator)) {
		a.setError(errors.New("新目录不能位于当前目录内部"))
		return
	}
	if err := os.MkdirAll(newRoot, 0o755); err != nil {
		a.setError(err)
		return
	}
	entries, err := os.ReadDir(newRoot)
	if err != nil {
		a.setError(err)
		return
	}
	if len(entries) > 0 {
		a.setError(errors.New("目标目录不是空的，请选择一个空目录"))
		return
	}
	a.flushDoc()
	// Move the files with no mirror reading them halfway.
	a.stopSync()
	old, err := os.ReadDir(oldRoot)
	if err != nil {
		a.startSync()
		a.setError(err)
		return
	}
	for _, e := range old {
		if err := movePath(filepath.Join(oldRoot, e.Name()), filepath.Join(newRoot, e.Name())); err != nil {
			a.startSync()
			a.setError(err)
			return
		}
	}
	a.adoptWorkspace(newRoot)
}

func (a *app) exportDoc(format string) {
	if a.doc == nil {
		return
	}
	a.flushDoc()
	a.refreshDocFromMarkdown()
	title := a.doc.Title
	if title == "" {
		title = "未命名"
	}
	switch format {
	case "md":
		a.exportMarkdownZip()
	case "pdf":
		a.exportPDF()
	case "docx":
		a.exportDOCX()
	}
}

func defaultExportDir() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, "Desktop")
}

// exportMarkdownZip writes the document as a zip holding its Markdown and
// the pictures it shows, so that the two travel together.
func (a *app) exportMarkdownZip() {
	if a.doc == nil {
		return
	}
	a.flushDoc()
	title := strings.ReplaceAll(sanitizeName(a.doc.Title), " ", "-")
	if title == "" {
		title = "未命名"
	}
	p, err := mygo.Dialog.Save(mygo.SaveDialogOptions{
		Parent:      a.win,
		Title:       "导出 Markdown",
		DefaultPath: filepath.Join(defaultExportDir(), title+".zip"),
		Filters:     []mygo.FileFilter{{Name: "ZIP", Extensions: []string{"zip"}}},
	})
	if err != nil || p == "" {
		return
	}
	if !strings.EqualFold(filepath.Ext(p), ".zip") {
		p += ".zip"
	}
	if err := a.writeMarkdownZip(p, title); err != nil {
		a.setError(err)
	}
}

// writeMarkdownZip writes dst with <title>/<title>.md and the pictures it
// refers to in <title>/<title>.assets.
func (a *app) writeMarkdownZip(dst, title string) error {
	if a.doc == nil {
		return errors.New("没有打开的文档")
	}
	a.flushDoc()
	md := a.doc.Markdown
	if !a.doc.Web {
		md = nativeMarkdown(a.doc.Doc.Text(), a.doc.codeFences)
	}
	tmp, err := os.MkdirTemp("", "swift-markdown-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	top := filepath.Join(tmp, title)
	if err := os.MkdirAll(top, 0o755); err != nil {
		return err
	}
	assetsName := title + ".assets"
	assetsDir := filepath.Join(top, assetsName)
	used := map[string]bool{}
	copyAsset := func(ref string) (string, bool) {
		if ref == "" || strings.Contains(ref, "://") || strings.HasPrefix(ref, "data:") {
			return "", false
		}
		src, ok := a.vault.ResolveAsset(a.doc.Rel, ref)
		if !ok {
			return "", false
		}
		data, err := os.ReadFile(src)
		if err != nil {
			return "", false
		}
		name := strings.ReplaceAll(filepath.Base(src), " ", "-")
		if used[name] {
			base, ext := strings.TrimSuffix(name, filepath.Ext(name)), filepath.Ext(name)
			for i := 2; ; i++ {
				candidate := fmt.Sprintf("%s-%d%s", base, i, ext)
				if !used[candidate] {
					name = candidate
					break
				}
			}
		}
		used[name] = true
		if err := os.MkdirAll(assetsDir, 0o755); err != nil {
			return "", false
		}
		if err := os.WriteFile(filepath.Join(assetsDir, name), data, 0o644); err != nil {
			return "", false
		}
		return assetsName + "/" + name, true
	}
	md = markdown.RewriteImageRefs(md, copyAsset)
	md = markdown.RewriteLocalRefs(md, func(ref string, image bool) (string, bool) {
		if image {
			return "", false
		}
		ext := strings.ToLower(filepath.Ext(ref))
		if ext == ".md" || ext == ".markdown" {
			return "", false
		}
		return copyAsset(ref)
	})
	if err := os.WriteFile(filepath.Join(top, title+".md"), []byte(md), 0o644); err != nil {
		return err
	}
	return zipTree(top, title, dst)
}
