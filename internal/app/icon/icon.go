// Package icon holds the app's icons, embedded in the binary.
package icon

import _ "embed"

// SwiftPNG is the app's icon, which the sidebar and the onboarding page
// show beside the app's name.
//
//go:embed swift.png
var SwiftPNG []byte

// TrayPNG is the menu bar and notification area icon. It is a template
// image: black strokes on a transparent background, which the system
// tints to match the bar it sits in.
//
//go:embed tray.png
var TrayPNG []byte
