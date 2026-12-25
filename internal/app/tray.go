package app

import (
	"log"
	"runtime"

	"github.com/egoist/mygo"

	"swift/internal/app/icon"
)

// setupTray adds the menu bar or notification area icon that keeps Swift
// reachable after its window is closed. Closing the window hides it; the
// tray menu is where the app quits for good.
func (a *app) setupTray() {
	if a.win == nil {
		return
	}
	menu := mygo.NewMenu([]*mygo.MenuItem{
		{Label: "显示 Swift", Click: func(*mygo.MenuItem, *mygo.Window) {
			a.showFromBackground()
		}},
		mygo.Separator(),
		{Label: "退出 Swift", Click: func(*mygo.MenuItem, *mygo.Window) {
			mygo.App.Quit()
		}},
	})
	tray, err := mygo.NewTray(mygo.TrayOptions{
		ID:             "main",
		Icon:           icon.TrayPNG,
		IconIsTemplate: true,
		ToolTip:        "Swift",
		Menu:           menu,
	})
	if err != nil {
		log.Printf("swift: tray: %v", err)
		return
	}
	a.tray = tray
	// macOS opens the menu on a click of a menu bar item. Windows keeps
	// the menu for a right click, so a left click brings the window back.
	if runtime.GOOS == "windows" {
		tray.OnClick(a.showFromBackground)
	}
}

// showFromBackground shows the main window and the app again.
func (a *app) showFromBackground() {
	if a.win == nil {
		return
	}
	a.hideAfterFullScreen = false
	if runtime.GOOS == "darwin" {
		mygo.App.Show()
	}
	a.win.Show()
}

// prepareQuit flushes the open page and the mirror once, before the
// window closes for good.
func (a *app) prepareQuit() {
	if a.quitting {
		return
	}
	a.quitting = true
	a.hideAfterFullScreen = false
	a.stopKBWatch()
	a.flushTitle()
	a.flushDoc()
	a.saveNavigation()
	a.flushSync()
}

// hideToBackground hides the window but leaves the app and its sync
// running, with the tray icon to bring it back.
func (a *app) hideToBackground() {
	if a.win == nil {
		return
	}
	// Hiding is not quitting, but the page should still be on disk before
	// the window leaves the screen.
	a.flushTitle()
	a.flushDoc()
	a.saveNavigation()
	// A macOS window hidden while it is in native full screen leaves a
	// black full-screen Space behind. Leave full screen first, then hide
	// the window once the system reports the transition.
	if a.win.IsFullScreen() {
		a.hideAfterFullScreen = true
		a.win.SetFullScreen(false)
		return
	}
	a.hideNow()
}

// leaveFullScreenForHide finishes a close that came from full screen.
func (a *app) leaveFullScreenForHide() {
	if !a.hideAfterFullScreen {
		return
	}
	a.hideAfterFullScreen = false
	a.hideNow()
}

func (a *app) hideNow() {
	if a.win == nil {
		return
	}
	a.win.Hide()
	if runtime.GOOS == "darwin" {
		mygo.App.Hide()
	}
}
