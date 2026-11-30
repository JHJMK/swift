package app

import (
	"bytes"
	"errors"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/transfer"
	"github.com/egoist/mygo/ui/richtext"
)

func TestPasteImageAddsAsset(t *testing.T) {
	a, root, rel := newTestApp(t)
	a.openDoc(rel)
	a.doc.Doc.SetSelection(0, 0)

	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewRGBA(image.Rect(0, 0, 4, 4))); err != nil {
		t.Fatal(err)
	}
	a.pasteImage(buf.Bytes())
	if a.errMsg != "" {
		t.Fatalf("paste failed: %s", a.errMsg)
	}
	if md := a.doc.Doc.Text().Markdown(); !strings.Contains(md, "![图片](") {
		t.Fatalf("image not inserted: %q", md)
	}
	a.flushDoc()
	if a.doc.Dirty {
		t.Fatal("document not saved")
	}

	saved, _, err := a.vault.ReadDoc(rel)
	if err != nil {
		t.Fatal(err)
	}
	const open = "![图片]("
	i := strings.Index(saved, open)
	if i < 0 {
		t.Fatalf("image missing from saved markdown: %q", saved)
	}
	rest := saved[i+len(open):]
	j := strings.Index(rest, ")")
	if j < 0 {
		t.Fatalf("malformed image markdown: %q", saved)
	}
	url := rest[:j]
	asset := filepath.Join(root, filepath.Dir(rel), filepath.FromSlash(url))
	if _, err := os.Stat(asset); err != nil {
		t.Fatalf("asset not written: %v", err)
	}
}

// A modal may hold a text field while the editor keeps the focus behind
// it, as the web editor does: Cmd+V must reach the field, so the Paste
// menu item is off while a modal is up.
func TestPasteMenuOffWhileModalOpen(t *testing.T) {
	a, _, rel := newTestApp(t)
	a.pasteItem = &mygo.MenuItem{Label: "粘贴", Disabled: true}
	a.doc = &docState{Rel: rel}
	a.editorFocused = true
	a.syncPasteItem()
	if !a.pasteItem.IsEnabled() {
		t.Fatal("paste not enabled for a focused editor")
	}

	a.settingsOpen = true
	a.syncPasteItem()
	if a.pasteItem.IsEnabled() {
		t.Fatal("paste enabled while the settings modal is open")
	}

	a.settingsOpen = false
	a.syncPasteItem()
	if !a.pasteItem.IsEnabled() {
		t.Fatal("paste not enabled again after closing the settings")
	}

	// The same holds for the other inputs over the page.
	a.findOpen = true
	a.syncPasteItem()
	if a.pasteItem.IsEnabled() {
		t.Fatal("paste enabled while the find bar is open")
	}
	a.findOpen = false

	a.previewMode = true
	a.syncPasteItem()
	if a.pasteItem.IsEnabled() {
		t.Fatal("paste enabled in preview mode")
	}
}

func TestWebClipboardPayloadKeepsEveryForm(t *testing.T) {
	data := transfer.New(transfer.NewItem(
		transfer.Bytes(transfer.HTML, []byte("<p><strong>加粗</strong></p>")),
		transfer.Bytes(transfer.Markdown, []byte("**加粗**")),
		transfer.Bytes(transfer.Text, []byte("加粗")),
	))
	got := webClipboardPayload(data)
	if got.HTML != "<p><strong>加粗</strong></p>" || got.Markdown != "**加粗**" || got.Text != "加粗" {
		t.Fatalf("payload = %+v", got)
	}
}

func TestWebClipboardPayloadTurnsRTFIntoMarkdown(t *testing.T) {
	rtf := []byte(`{\rtf1\ansi\deff0{\fonttbl{\f0 Helvetica;}}\f0\fs24 plain \b bold\b0}`)
	data := transfer.New(transfer.NewItem(
		transfer.Bytes(richtext.RTF, rtf),
		transfer.Bytes(transfer.Text, []byte("plain bold")),
	))
	got := webClipboardPayload(data)
	if !strings.Contains(got.Markdown, "**bold**") {
		t.Fatalf("markdown = %q", got.Markdown)
	}
	if got.Text != "plain bold" {
		t.Fatalf("text = %q", got.Text)
	}
}

func TestWebClipboardPayloadOfPlainText(t *testing.T) {
	got := webClipboardPayload(transfer.TextData("纯文本\n第二行"))
	if got.HTML != "" || got.Markdown != "" || got.Text != "纯文本\n第二行" {
		t.Fatalf("payload = %+v", got)
	}
}

// fakeClipboard makes the fallback read a clipboard of the test's own:
// the combined read fails, as a broken rich representation makes it.
func fakeClipboard(t *testing.T, text, html string, formats map[transfer.Format][]byte) {
	t.Helper()
	oldAll, oldText, oldHTML, oldFormat := clipboardReadAll, clipboardText, clipboardHTML, clipboardFormat
	t.Cleanup(func() {
		clipboardReadAll, clipboardText, clipboardHTML, clipboardFormat = oldAll, oldText, oldHTML, oldFormat
	})
	clipboardReadAll = func(...transfer.Format) (transfer.Data, error) {
		return transfer.Data{}, errors.New("unreadable")
	}
	clipboardText = func() string { return text }
	clipboardHTML = func() string { return html }
	clipboardFormat = func(f transfer.Format) []byte { return formats[f] }
}

// A Windows editor may write an HTML representation this build cannot
// read (Notepad's rich text, for one). The text must still paste.
func TestReadClipboardDataKeepsTextWhenHTMLIsUnreadable(t *testing.T) {
	fakeClipboard(t, "第一行\r\n第二行", "", nil)
	got := webClipboardPayload(readClipboardData(false))
	if got.HTML != "" {
		t.Fatalf("html = %q", got.HTML)
	}
	if got.Text != "第一行\r\n第二行" {
		t.Fatalf("text = %q", got.Text)
	}
	plain := webClipboardPayload(readClipboardData(true))
	if plain.Text != "第一行\r\n第二行" || plain.HTML != "" || plain.Markdown != "" {
		t.Fatalf("plain = %+v", plain)
	}
}

// The fallback still reads rich formats when they are readable.
func TestReadClipboardDataKeepsRichFormats(t *testing.T) {
	fakeClipboard(t,
		"加粗",
		"<p><strong>加粗</strong></p>",
		map[transfer.Format][]byte{transfer.Markdown: []byte("**加粗**")},
	)
	got := webClipboardPayload(readClipboardData(false))
	if got.HTML != "<p><strong>加粗</strong></p>" || got.Markdown != "**加粗**" || got.Text != "加粗" {
		t.Fatalf("clipboard = %+v", got)
	}
}

// When the clipboard reads at once, the fallback is not used.
func TestReadClipboardDataPrefersOneRead(t *testing.T) {
	oldAll, oldText := clipboardReadAll, clipboardText
	t.Cleanup(func() { clipboardReadAll, clipboardText = oldAll, oldText })
	clipboardReadAll = func(...transfer.Format) (transfer.Data, error) {
		return transfer.TextData("一次读取"), nil
	}
	clipboardText = func() string { t.Fatal("fallback read the clipboard"); return "" }
	got := webClipboardPayload(readClipboardData(false))
	if got.Text != "一次读取" {
		t.Fatalf("text = %q", got.Text)
	}
}

// A very large HTML fragment is dropped in favour of its text, which is
// what a webview can take without hitting a message limit.
func TestWebClipboardPayloadDropsHugeHTML(t *testing.T) {
	big := "<p>" + strings.Repeat("x", maxClipboardHTML) + "</p>"
	data := transfer.New(transfer.NewItem(
		transfer.Bytes(transfer.HTML, []byte(big)),
		transfer.Bytes(transfer.Text, []byte("正文")),
	))
	got := webClipboardPayload(data)
	if got.HTML != "" {
		t.Fatalf("huge html kept: %d bytes", len(got.HTML))
	}
	if got.Text != "正文" {
		t.Fatalf("text = %q", got.Text)
	}
}
