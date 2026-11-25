package app

import (
	"io"
	"log"
	"os"
	"runtime"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
)

// startDiagnostics opens the day's diagnostic log and makes the standard
// logger write to it. The first line is written right away, so a quiet run
// still leaves a log file to export. A failure is reported to the terminal
// and does not stop the app.
func startDiagnostics() *diagnosticLogger {
	diagnostics, err := openDiagnosticLogger()
	if err != nil {
		log.Printf("swift: diagnostic logs: %v", err)
		return nil
	}
	log.SetOutput(io.MultiWriter(diagnostics, os.Stderr))
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)
	log.Printf("swift: start version=%s os=%s arch=%s", appVersion(), runtime.GOOS, runtime.GOARCH)
	return diagnostics
}

// Run starts Swift and stays until it quits.
func Run() {
	diagnostics := startDiagnostics()
	if diagnostics != nil {
		defer diagnostics.Close()
	}
	if !mygo.App.RequestSingleInstanceLock() {
		// Another Swift has the window: it was handed the files instead.
		return
	}
	// Swift is light throughout: on a dark desktop its window chrome stays
	// light too, as its pages are.
	mygo.Theme.SetSource(mygo.ThemeLight)
	a := newApp()
	a.diagnostics = diagnostics
	// A file opened with Swift, from the file manager or a launch argument,
	// arrives here. It is opened as a temporary note, whose 保存到 keeps it
	// in a knowledge base.
	mygo.App.OnOpenFile(func(path string) {
		mygo.RunOnMain(func() { a.openExternalFile(path) })
	})
	mygo.App.OnSecondInstance(func(args []string, workingDir string) {
		mygo.RunOnMain(func() {
			a.showFromBackground()
			for _, path := range externalFilesFromArgs(args, workingDir) {
				a.openExternalFile(path)
			}
		})
	})
	// The document page is an embedded web page; its scheme and methods
	// must be in place before the window exists.
	a.setupWebSupport()
	mygo.App.WhenReady(func() {
		a.pasteItem = &mygo.MenuItem{
			Label:       "粘贴",
			Accelerator: "CmdOrCtrl+V",
			Disabled:    true,
			Click:       func(*mygo.MenuItem, *mygo.Window) { a.pasteFromMenu() },
		}
		mygo.App.SetMenu(mygo.NewMenu([]*mygo.MenuItem{
			{Role: mygo.RoleAppMenu},
			{Label: "文件", Submenu: []*mygo.MenuItem{
				{Label: "新建文档", Accelerator: "CmdOrCtrl+N", Click: func(*mygo.MenuItem, *mygo.Window) {
					if a.vault != nil {
						a.askNewDoc()
						a.update()
					}
				}},
				{Label: "新建知识库", Click: func(*mygo.MenuItem, *mygo.Window) {
					if a.vault != nil {
						a.askNewKnowledgeBase()
						a.update()
					}
				}},
				{Label: "复制导入知识库…", Click: func(*mygo.MenuItem, *mygo.Window) {
					if a.vault != nil {
						a.askImportKnowledgeBaseCopy()
					}
				}},
				{Label: "引用外部知识库…", Click: func(*mygo.MenuItem, *mygo.Window) {
					if a.vault != nil {
						a.askImportExternalKnowledgeBase()
					}
				}},
				{Label: "新建目录", Click: func(*mygo.MenuItem, *mygo.Window) {
					if a.vault != nil {
						a.askNewFolder()
						a.update()
					}
				}},
				mygo.Separator(),
				{Label: "搜索", Accelerator: "CmdOrCtrl+K", Click: func(*mygo.MenuItem, *mygo.Window) {
					if a.vault != nil {
						a.openSearch()
						a.update()
					}
				}},
				mygo.Separator(),
				{Label: "设置…", Accelerator: "CmdOrCtrl+,", Click: func(*mygo.MenuItem, *mygo.Window) {
					if a.vault != nil {
						a.settingsOpen = true
						a.update()
					}
				}},
			}},
			{Label: "编辑", Submenu: []*mygo.MenuItem{
				{Role: mygo.RoleUndo},
				{Role: mygo.RoleRedo},
				mygo.Separator(),
				{Role: mygo.RoleCut},
				{Role: mygo.RoleCopy},
				a.pasteItem,
				{Role: mygo.RolePasteAndMatchStyle},
				mygo.Separator(),
				{Role: mygo.RoleSelectAll},
				mygo.Separator(),
				{Label: "查找", Accelerator: "CmdOrCtrl+F", Click: func(*mygo.MenuItem, *mygo.Window) {
					a.openFind()
				}},
			}},
			{Label: "插入", Submenu: []*mygo.MenuItem{
				{Label: "插入块…", Accelerator: "CmdOrCtrl+/", Click: func(*mygo.MenuItem, *mygo.Window) {
					a.openInsertMenu()
				}},
				{Label: "附件…", Accelerator: "CmdOrCtrl+Shift+A", Click: func(*mygo.MenuItem, *mygo.Window) {
					a.insertAttachment()
				}},
				{Label: "图片…", Click: func(*mygo.MenuItem, *mygo.Window) {
					a.insertImage()
				}},
			}},
			{Role: mygo.RoleFormatMenu},
			{Role: mygo.RoleWindowMenu},
		}))

		a.win = mygo.NewWindow(mygo.WindowOptions{
			Title:    "Swift",
			Width:    1180,
			Height:   760,
			MinWidth: 860, MinHeight: 520,
			StateKey: "main",
			// The view draws the whole window, the sidebar up to its top
			// edge, under the traffic lights.
			TitleBarStyle: mygo.TitleBarHidden,
			// The window is white under its chrome, so no dark flash shows
			// while it opens.
			BackgroundColor: "#ffffff",
			Content:         ui.View(a.view),
		})
		a.setupEditorWebView()
		a.setupTray()
		mygo.App.OnBeforeQuit(func(*mygo.QuitEvent) {
			a.prepareQuit()
		})
		mygo.App.OnActivate(func(hasVisibleWindows bool) {
			if !hasVisibleWindows {
				a.showFromBackground()
			}
		})
		a.win.OnLeaveFullScreen(func() {
			a.leaveFullScreenForHide()
		})
		a.win.OnClose(func(e *mygo.CloseEvent) {
			if a.quitting {
				return
			}
			if a.tray == nil {
				// Without a tray there would be no way back to the window.
				a.prepareQuit()
				return
			}
			if !a.closesToBackground() {
				a.prepareQuit()
				mygo.App.Quit()
				return
			}
			e.PreventDefault()
			a.hideToBackground()
		})
		// Files that came with the launch can open now.
		a.ready = true
		a.openPendingFiles()
		// Start after the window exists: the mirror's status repaints it.
		a.startSync()
		a.pruneShares()
		// Timed links expire by the PDF being deleted, so sweep the shares
		// while the app stays open, not only at startup.
		go func() {
			ticker := time.NewTicker(time.Hour)
			defer ticker.Stop()
			for range ticker.C {
				a.pruneShares()
			}
		}()
	})
	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}
