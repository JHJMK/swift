package app

import (
	"fmt"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"

	"swift/internal/remote"
)

// syncHTTPLabel is how the app's own server is named in the settings.
const syncHTTPLabel = "自建服务"

// swiftServerRepo is the open-source server that speaks the sync API.
const swiftServerRepo = "https://github.com/JHJMK/swift-server"

const (
	syncTabS3 = iota
	syncTabServer
)

// syncSettingsSection is the remote sync part of the settings window.
func (a *app) syncSettingsSection(c *ui.Context) {
	t := c.Theme()
	s := &a.cfg.Sync
	if !a.syncTabInit {
		a.syncTabInit = true
		if s.Server.Enabled && !s.S3.Enabled {
			a.syncTab = syncTabServer
		} else {
			a.syncTab = syncTabS3
		}
	}
	ui.Column(c).Gap(8).Children(func() {
		ui.Text(c, "把文档目录单向镜像到远端：本地改动会自动上传，从回收站彻底删除的文档也会从远端删除。外部引用的知识库不参与同步。S3 和自建服务是两个独立的远端，可以各自开关、同时启用；下面切换要配置的远端。").
			FontSize(12).TextColor(t.TextMuted)

		ui.Tabs(c, &a.syncTab, "S3", syncHTTPLabel)
		if a.syncTab == syncTabServer {
			a.syncRemoteHead(c, syncHTTPLabel, &s.Server.Enabled, &s.Server.IntervalSeconds, &s.Server.Manual)
			if s.Server.Enabled {
				a.serverSyncFields(c, &s.Server)
			}
		} else {
			a.syncRemoteHead(c, "S3", &s.S3.Enabled, &s.S3.IntervalSeconds, &s.S3.Manual)
			if s.S3.Enabled {
				a.s3SyncFields(c, &s.S3)
			}
		}
	})
}

// syncTabProvider is the remote whose settings the selected tab shows.
func (a *app) syncTabProvider() remote.Provider {
	if a.syncTab == syncTabServer {
		return remote.ProviderHTTP
	}
	return remote.ProviderS3
}

// syncRemoteEnabled reports whether provider is switched on in the
// unsaved settings the form is editing.
func (a *app) syncRemoteEnabled(provider remote.Provider) bool {
	if provider == remote.ProviderHTTP {
		return a.cfg.Sync.Server.Enabled
	}
	return a.cfg.Sync.S3.Enabled
}

// syncRemoteHead is one remote's switch and its own automatic sync
// choice; its fields follow when it is on.
func (a *app) syncRemoteHead(c *ui.Context, name string, enabled *bool, interval *int, manual *bool) {
	t := c.Theme()
	ui.Row(c).Gap(8).AlignItems(ui.Center).Children(func() {
		ui.Text(c, name).FontSize(13).Bold()
		ui.Text(c, "启用").FontSize(13)
		ui.Switch(c, enabled)
		ui.Box(c).Grow(1)
		ui.Text(c, "自动同步").FontSize(13)
		label := syncIntervalLabel(*manual, *interval)
		isel := ui.Select(c, &label, []string{"关闭（仅手动）", "15 秒", "30 秒", "1 分钟", "5 分钟"}).
			Label(name + " 自动同步").Width(140)
		if isel.Changed() {
			if label == "关闭（仅手动）" {
				*manual = true
			} else {
				*manual = false
				*interval = intervalSeconds(label)
			}
			a.update()
		}
	})
	if *enabled && *manual {
		ui.Text(c, "自动同步已关闭：只有点“立即同步”时才会上传或删除。").
			FontSize(12).TextColor(t.TextMuted)
	}
}

func (a *app) syncInput(c *ui.Context, label, placeholder string, value *string, password bool) {
	t := c.Theme()
	ui.Text(c, label).FontSize(12).TextColor(t.TextMuted)
	input := ui.TextInput(c, value).Label(label).Placeholder(placeholder).FillWidth()
	if password {
		input = input.Password()
	}
}

// syncProviderLabel names a provider as the settings show it.
func syncProviderLabel(provider remote.Provider) string {
	if provider == remote.ProviderHTTP {
		return syncHTTPLabel
	}
	return "S3"
}

// serverSyncFields sets the address and token of a server of one's own.
func (a *app) serverSyncFields(c *ui.Context, s *remote.ServerSettings) {
	t := c.Theme()
	ui.Column(c).Gap(6).Children(func() {
		a.syncInput(c, "服务地址", "https://notes.example.com，可带路径前缀", &s.ServerURL, false)
		ui.Column(c).Gap(3).Children(func() {
			ui.Text(c, "访问令牌（可选）").FontSize(12).TextColor(t.TextMuted)
			ui.Row(c).Gap(6).AlignItems(ui.Center).Children(func() {
				input := ui.TextInput(c, &s.ServerToken).Label("访问令牌").
					Placeholder("服务端要求时填写，作为 Bearer Token").Grow(1)
				if !a.showSyncSecret {
					input = input.Password()
				}
				tip := "显示访问令牌"
				icon := iconEye
				if a.showSyncSecret {
					tip = "隐藏访问令牌"
					icon = iconEyeOff
				}
				eye := ui.ButtonBase(c).Label(tip).Tooltip(tip).
					Width(30).Height(30).Radius(6).Justify(ui.Center).AlignItems(ui.Center)
				if eye.Hovered() {
					eye.Background(ui.Hex(hoverBg))
				}
				eye.Children(func() {
					ui.Icon(c, icon).FontSize(16).TextColor(t.TextMuted)
				})
				if eye.Clicked() {
					a.showSyncSecret = !a.showSyncSecret
					a.update()
				}
			})
		})
		ui.Row(c).Gap(4).AlignItems(ui.Center).Children(func() {
			ui.Text(c, "服务端程序").FontSize(12).TextColor(t.TextMuted)
			ui.Box(c).Width(4)
			ui.Text(c, swiftServerRepo).FontSize(12).TextColor(t.Accent).Underline().
				Cursor(ui.CursorPointer).Selectable().Role(ui.RoleLink).
				OnClick(func() { mygo.Shell.OpenExternal(swiftServerRepo) })
		})
	})
}

func (a *app) s3SyncFields(c *ui.Context, s *remote.S3Settings) {
	t := c.Theme()
	ui.Column(c).Gap(6).Children(func() {
		ui.Column(c).Gap(3).Children(func() {
			a.syncInput(c, "服务地址", "留空使用 Amazon S3；自建存储填 https://minio.example.com", &s.Endpoint, false)
		})
		ui.Row(c).Gap(12).Children(func() {
			ui.Column(c).Grow(1).MinWidth(0).Gap(3).Children(func() {
				a.syncInput(c, "区域", "us-east-1", &s.Region, false)
			})
			ui.Column(c).Grow(1).MinWidth(0).Gap(3).Children(func() {
				a.syncInput(c, "存储桶", "my-notes", &s.Bucket, false)
			})
			ui.Column(c).Grow(1).MinWidth(0).Gap(3).Children(func() {
				a.syncInput(c, "前缀", "可选，例如 notes", &s.Prefix, false)
			})
		})
		ui.Column(c).Gap(3).Children(func() {
			a.syncInput(c, "Access Key", "访问密钥 ID", &s.AccessKey, false)
		})
		ui.Column(c).Gap(3).Children(func() {
			ui.Text(c, "Secret Key").FontSize(12).TextColor(t.TextMuted)
			ui.Row(c).Gap(6).AlignItems(ui.Center).Children(func() {
				input := ui.TextInput(c, &s.SecretKey).Label("Secret Key").
					Placeholder("访问密钥").Grow(1)
				if !a.showSyncSecret {
					input = input.Password()
				}
				tip := "显示 Secret Key"
				icon := iconEye
				if a.showSyncSecret {
					tip = "隐藏 Secret Key"
					icon = iconEyeOff
				}
				eye := ui.ButtonBase(c).Label(tip).Tooltip(tip).
					Width(30).Height(30).Radius(6).Justify(ui.Center).AlignItems(ui.Center)
				if eye.Hovered() {
					eye.Background(ui.Hex(hoverBg))
				}
				eye.Children(func() {
					ui.Icon(c, icon).FontSize(16).TextColor(t.TextMuted)
				})
				if eye.Clicked() {
					a.showSyncSecret = !a.showSyncSecret
					a.update()
				}
			})
		})
		ui.Column(c).Gap(3).Children(func() {
			a.syncInput(c, "Session Token（可选）", "临时凭证的会话令牌", &s.SessionToken, true)
		})
		ui.Checkbox(c, &s.PathStyle, "路径式地址（MinIO、Ceph 等自建存储通常需要）")

		ui.Box(c).Height(1).Background(t.Border).Margin(4, 0)
		ui.Row(c).Gap(12).Children(func() {
			ui.Column(c).Grow(1).MinWidth(0).Gap(3).Children(func() {
				a.syncInput(c, "分享桶（可选）", "公开读的桶，留空则不分享", &s.ShareBucket, false)
			})
			ui.Column(c).Grow(1).MinWidth(0).Gap(3).Children(func() {
				a.syncInput(c, "分享前缀", "默认 share", &s.SharePrefix, false)
			})
		})
		ui.Text(c, "分享时把文档导出成 PDF 上传到这里；分享桶需允许公开读取，备份桶仍可保持私有。").
			FontSize(12).TextColor(t.TextMuted)
	})
}

func (a *app) syncStatus(c *ui.Context) {
	provider := a.syncTabProvider()
	if !a.syncRemoteEnabled(provider) {
		return
	}
	t := c.Theme()
	ui.Box(c).Height(1).Background(t.Border)
	job := a.syncJobFor(provider)
	if job == nil {
		ui.Text(c, "同步尚未启动，点“完成”后开始。").FontSize(12).TextColor(t.TextMuted)
		return
	}
	st := job.engine.Status()
	text := "等待首次同步"
	if job.manual {
		text = "仅手动同步，尚未同步"
	}
	switch {
	case job.busy.Load() || st.Syncing:
		text = "正在同步…"
	case !st.LastSync.IsZero():
		text = fmt.Sprintf("上次同步 %s · 上传 %d · 删除 %d · 远端 %d 个文件",
			st.LastSync.Local().Format("01-02 15:04:05"), st.Uploaded, st.Deleted, st.Files)
		if job.manual {
			text += "（仅手动）"
		}
	}
	description := st.Description
	if job.manual {
		description += " · 仅手动"
	}
	ui.Text(c, text).FontSize(12).TextColor(t.TextMuted)
	ui.Text(c, description).FontSize(11).TextColor(t.TextMuted).SingleLine()
}

// syncFooterButtons are the sync actions that stay visible below the
// settings, outside the scrolling part.
func (a *app) syncFooterButtons(c *ui.Context) {
	provider := a.syncTabProvider()
	if !a.syncRemoteEnabled(provider) {
		return
	}
	if a.syncRestoring.Load() {
		return
	}
	if ui.Button(c, "测试连接").Padding(3, 10).Clicked() {
		a.testSync(provider)
		a.update()
	}
	if ui.PrimaryButton(c, "立即同步").Padding(3, 10).Clicked() {
		if err := a.applySyncSettings(); err != nil {
			a.syncNoteFor(provider).set(err.Error(), true)
			a.syncNoteFor(provider).setResult(&syncResultState{
				Title:   "远端同步失败",
				Message: "同步设置没有通过检查。",
				Detail:  err.Error(),
				Failed:  true,
			})
		} else if !a.syncNow(provider) {
			msg, _ := a.syncNoteFor(provider).get()
			if msg == "" {
				msg = "同步尚未启动。"
			}
			a.syncNoteFor(provider).setResult(&syncResultState{Title: "远端同步失败", Message: msg, Failed: true})
		}
		a.update()
	}
	if ui.Button(c, "从远端恢复…").Padding(3, 10).Clicked() {
		name := syncProviderLabel(provider)
		a.confirm = &confirmState{
			Title:   "从远端恢复到本地",
			Message: "会从" + name + "下载文档到当前空的文档目录。只适用于新电脑或空目录，不会覆盖已有文件。继续？",
			OKLabel: "开始恢复",
			OnOK: func() {
				a.restoreFromRemote(provider)
			},
		}
		a.update()
	}
}

// syncResultModal reports what 立即同步 did: a quiet popup with the
// number of files or the error, over the settings it was pressed in.
func (a *app) syncResultModal(c *ui.Context) {
	r := a.syncResult
	if r == nil {
		return
	}
	t := c.Theme()
	open := true
	ui.Modal(c, &open, func() {
		ui.Column(c).Width(480).Padding(22).Gap(12).Children(func() {
			ui.Row(c).Gap(10).AlignItems(ui.Center).Children(func() {
				color, icon := t.Accent, iconCheck
				if r.Failed {
					color, icon = t.Danger, iconAlert
				}
				ui.Box(c).Width(28).Height(28).Radius(14).Background(color.Alpha(0.12)).
					Justify(ui.Center).AlignItems(ui.Center).Children(func() {
					ui.Icon(c, icon).FontSize(15).TextColor(color)
				})
				ui.Text(c, r.Title).FontSize(17).Bold()
			})
			ui.Text(c, r.Message).FontSize(14)
			if r.Detail != "" {
				ui.Scroll(c).MaxHeight(180).Children(func() {
					ui.Text(c, r.Detail).FontSize(12).TextColor(t.TextMuted).Selectable()
				})
			}
			ui.Row(c).Justify(ui.End).Children(func() {
				if ui.PrimaryButton(c, "好").Clicked() {
					a.syncResult = nil
					open = false
				}
			})
		})
	})
	if !open {
		a.syncResult = nil
	}
}
