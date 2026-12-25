package app

import (
	"context"
	"errors"
	"fmt"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/egoist/mygo"

	"swift/internal/remote"
)

// syncJob runs the mirror on its own goroutine. Every call into the
// engine comes from this goroutine, so a settings change only has to stop
// the job and start another: two engines never write the manifest at once.
type syncJob struct {
	provider remote.Provider
	engine   *remote.Engine
	cancel   context.CancelFunc
	// wake asks for a sync after a short quiet spell, as an edit does.
	wake chan struct{}
	// now asks for a sync at once, as the settings' button does.
	now chan struct{}
	// purge carries paths whose remote copies go at once, as a purge from
	// the trash does.
	purge  chan []string
	done   chan struct{}
	update func()
	busy   atomic.Bool
	// manual leaves out the timer, the sync on start and the sync after
	// edits: only a press of 立即同步 syncs.
	manual bool
	// interval is how often the job checks the vault when it does not
	// sync manually.
	interval time.Duration
	onManual func(remote.Provider, remote.Result, error)
	onIdle   func()
	// settings are the settings this job runs with, so a save of the same
	// settings does not restart it.
	settings remote.Settings
	// ctx is the context the job's goroutine runs with.
	ctx context.Context
}

func (j *syncJob) Wake() {
	select {
	case j.wake <- struct{}{}:
	default:
	}
}

func (j *syncJob) SyncNow() {
	select {
	case j.now <- struct{}{}:
	default:
	}
}

func (j *syncJob) Purge(prefixes []string) {
	select {
	case j.purge <- prefixes:
	default:
		// The next full sync finds the file gone from the trash and
		// deletes it, so a full queue loses promptness, not correctness.
	}
}

func (j *syncJob) run(ctx context.Context) {
	defer close(j.done)
	var tick <-chan time.Time
	if !j.manual {
		j.syncOnce(ctx)
		ticker := time.NewTicker(j.interval)
		defer ticker.Stop()
		tick = ticker.C
	}
	var debounce <-chan time.Time
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick:
			j.syncOnce(ctx)
		case <-j.now:
			res, err := j.syncOnce(ctx)
			if j.onManual != nil {
				j.onManual(j.provider, res, err)
			}
		case prefixes := <-j.purge:
			j.busy.Store(true)
			j.update()
			_ = j.engine.DeletePaths(ctx, prefixes)
			j.busy.Store(false)
			j.update()
			if ctx.Err() == nil && j.onIdle != nil {
				j.onIdle()
			}
		case <-j.wake:
			// An edit is usually followed by another: wait for the
			// typing to stop before reading the files.
			if !j.manual && debounce == nil {
				debounce = time.After(700 * time.Millisecond)
			}
		case <-debounce:
			debounce = nil
			j.syncOnce(ctx)
		}
	}
}

func (j *syncJob) syncOnce(ctx context.Context) (remote.Result, error) {
	if ctx.Err() != nil {
		return remote.Result{}, ctx.Err()
	}
	j.busy.Store(true)
	j.update()
	res, err := j.engine.SyncNow(ctx)
	j.busy.Store(false)
	j.update()
	if ctx.Err() == nil && j.onIdle != nil {
		j.onIdle()
	}
	return res, err
}

// syncResultState is the popup after 立即同步.
type syncResultState struct {
	Title   string
	Message string
	Detail  string
	Failed  bool
}

// syncNote is one remote's message in the sync settings, and the result
// of its manual sync waiting for the window to show it.
type syncNote struct {
	mu     sync.Mutex
	text   string
	isErr  bool
	result *syncResultState
}

func (n *syncNote) set(text string, isErr bool) {
	n.mu.Lock()
	n.text, n.isErr = text, isErr
	n.mu.Unlock()
}

func (n *syncNote) get() (string, bool) {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.text, n.isErr
}

func (n *syncNote) setResult(result *syncResultState) {
	n.mu.Lock()
	n.result = result
	n.mu.Unlock()
}

func (n *syncNote) takeResult() *syncResultState {
	n.mu.Lock()
	defer n.mu.Unlock()
	result := n.result
	n.result = nil
	return result
}

// startSync stops the running jobs and starts one per switched-on remote
// for the current settings, when remote sync is on.
func (a *app) startSync() {
	if a.quitting {
		return
	}
	if a.vault == nil || !a.cfg.Sync.AnyEnabled() {
		a.stopSync()
		a.syncQueued = nil
		a.clearSyncNotes()
		return
	}
	settings := a.cfg.Sync.Normalized()
	if len(a.syncJobs) > 0 && a.syncJobs[0].settings == settings {
		a.flushQueuedSyncs()
		return
	}
	remotes, err := settings.Remotes()
	if err != nil {
		// Keep a working mirror running when only the new settings are
		// bad.
		a.setSyncNotes("同步未启动："+err.Error(), true)
		a.scheduleSyncRetry()
		return
	}
	if a.testSyncFS != nil {
		// A test mirrors into a local folder instead of S3.
		for i := range remotes {
			remotes[i].FS = a.testSyncFS
		}
	}
	// Read the manifests only once the running engines have stopped
	// writing them.
	a.stopSync()
	var jobs []*syncJob
	var cancels []context.CancelFunc
	for _, r := range remotes {
		engine, err := remote.NewEngine(remote.Options{
			Root:         a.vault.Root,
			FS:           r.FS,
			StatePath:    syncStatePath(a.vault.Root, r.Provider),
			HeldPrefixes: a.heldPrefixes,
		})
		if err == nil {
			ctx, cancel := context.WithCancel(context.Background())
			cancels = append(cancels, cancel)
			jobs = append(jobs, &syncJob{
				provider: r.Provider,
				engine:   engine,
				cancel:   cancel,
				wake:     make(chan struct{}, 1),
				now:      make(chan struct{}, 1),
				purge:    make(chan []string, 4),
				done:     make(chan struct{}),
				update:   a.update,
				manual:   r.Manual,
				interval: r.Interval,
				onManual: a.manualSyncDone,
				onIdle: func() {
					// Let the next frame restart the job; the sync goroutine must
					// not wait for a main-thread start that waits for it.
					a.update()
				},
				settings: settings,
				ctx:      ctx,
			})
		}
		if err != nil {
			for _, cancel := range cancels {
				cancel()
			}
			a.setSyncNotes("同步未启动："+err.Error(), true)
			a.scheduleSyncRetry()
			return
		}
	}
	a.syncJobs = jobs
	a.clearSyncNotes()
	for _, job := range jobs {
		go job.run(job.ctx)
	}
	a.flushQueuedSyncs()
}

// syncStatePath is where the manifest of one remote's mirror lives. S3
// keeps the file name earlier versions used; the server has its own, so
// both can run at once.
func syncStatePath(root string, provider remote.Provider) string {
	name := "sync-state.json"
	if provider == remote.ProviderHTTP {
		name = "sync-state-http.json"
	}
	return filepath.Join(root, ".swift", name)
}

// scheduleSyncRetry tries again later when the remote is not available
// yet, as a network the machine has not joined when the app starts.
func (a *app) scheduleSyncRetry() {
	if a.syncRetryPending || a.win == nil || !a.cfg.Sync.Auto() {
		return
	}
	a.syncRetryPending = true
	time.AfterFunc(30*time.Second, func() {
		mygo.RunOnMain(func() {
			a.syncRetryPending = false
			if a.quitting || a.vault == nil || !a.cfg.Sync.AnyEnabled() || len(a.syncJobs) > 0 {
				return
			}
			a.startSync()
			a.update()
		})
	})
}

// stopSync stops the jobs and waits for them to leave the engines alone.
func (a *app) stopSync() {
	jobs := a.syncJobs
	if len(jobs) == 0 {
		return
	}
	a.syncJobs = nil
	for _, job := range jobs {
		job.cancel()
	}
	for _, job := range jobs {
		<-job.done
	}
}

// syncBusy reports whether any running job is in the middle of a sync.
func (a *app) syncBusy() bool {
	for _, job := range a.syncJobs {
		if job.busy.Load() {
			return true
		}
	}
	return false
}

// syncTouch asks for a sync soon after a document or a tree changed.
func (a *app) syncTouch() {
	for _, job := range a.syncJobs {
		if !job.manual {
			job.Wake()
		}
	}
}

// applySyncSettings checks the settings, saves them and starts a job for
// each switched-on remote. The old jobs keep running when the new
// settings are not valid. Settings that did not change never restart a
// running job, and a change made while one is syncing waits for that
// sync to finish.
func (a *app) applySyncSettings() error {
	settings := a.cfg.Sync.Normalized()
	if err := settings.Validate(); err != nil {
		return err
	}
	a.cfg.Sync = settings
	if err := saveConfig(a.cfg); err != nil {
		return fmt.Errorf("保存设置失败：%w", err)
	}
	if len(a.syncJobs) > 0 {
		if a.syncJobs[0].settings == settings {
			a.syncRestartPending = false
			a.flushQueuedSyncs()
			return nil
		}
		if a.syncBusy() {
			a.syncRestartPending = true
			a.setSyncNotes("设置已保存，当前同步结束后会重启同步。", false)
			a.flashToast("设置已保存，当前同步结束后会重启同步")
			return nil
		}
	}
	a.syncRestartPending = false
	a.startSync()
	return nil
}

// restartSyncIfPending restarts the mirrors after the sync that was in
// flight when the settings changed has finished.
func (a *app) restartSyncIfPending() {
	if !a.syncRestartPending || a.quitting || a.vault == nil {
		return
	}
	if len(a.syncJobs) == 0 || a.syncBusy() {
		return
	}
	a.syncRestartPending = false
	a.startSync()
	a.update()
}

// syncNow asks the job of one remote to sync at once and reports whether
// that remote has a job. Only that remote's mirror runs.
func (a *app) syncNow(provider remote.Provider) bool {
	if a.syncRestartPending {
		if a.syncQueued == nil {
			a.syncQueued = make(map[remote.Provider]bool)
		}
		a.syncQueued[provider] = true
		return true
	}
	job := a.syncJobFor(provider)
	if job == nil {
		return false
	}
	job.SyncNow()
	return true
}

// flushQueuedSyncs hands 立即同步 requests saved during a pending restart
// to the jobs that now run those settings. Each channel holds one request,
// so repeated clicks still mean one pass.
func (a *app) flushQueuedSyncs() {
	queued := a.syncQueued
	if len(queued) == 0 {
		return
	}
	a.syncQueued = nil
	for provider := range queued {
		if job := a.syncJobFor(provider); job != nil {
			job.SyncNow()
		}
	}
}

// syncNoteFor returns the message slot of one remote.
func (a *app) syncNoteFor(provider remote.Provider) *syncNote {
	if provider == remote.ProviderHTTP {
		return &a.syncNotes[1]
	}
	return &a.syncNotes[0]
}

// syncJobFor finds the job mirroring to provider, if it is on.
func (a *app) syncJobFor(provider remote.Provider) *syncJob {
	for _, job := range a.syncJobs {
		if job.provider == provider {
			return job
		}
	}
	return nil
}

// setSyncNotes stores a message that concerns the whole sync settings (a
// start failure, or a save that waits for the running pass) in both
// remote slots.
func (a *app) setSyncNotes(text string, isErr bool) {
	for i := range a.syncNotes {
		a.syncNotes[i].set(text, isErr)
	}
}

func (a *app) clearSyncNotes() {
	a.setSyncNotes("", false)
}

// takeSyncResult moves a pending result from either remote's slot to the
// window. Only one popup shows at a time.
func (a *app) takeSyncResult() *syncResultState {
	var result *syncResultState
	for i := range a.syncNotes {
		if r := a.syncNotes[i].takeResult(); r != nil {
			result = r
		}
	}
	return result
}

// manualSyncDone shows the outcome of one remote's 立即同步. It runs on
// the sync job's goroutine, so it only touches that remote's locked note.
func (a *app) manualSyncDone(provider remote.Provider, res remote.Result, err error) {
	if errors.Is(err, context.Canceled) {
		return
	}
	name := syncProviderLabel(provider)
	note := a.syncNoteFor(provider)
	if err != nil {
		msg := fmt.Sprintf("上传 %d 个文件，删除 %d 个文件。", res.Uploaded, res.Deleted)
		if res.Uploaded == 0 && res.Deleted == 0 {
			msg = "没有文件成功同步。"
		}
		detail := name + "：" + err.Error()
		note.set("同步失败："+detail, true)
		note.setResult(&syncResultState{
			Title:   "远端同步失败",
			Message: name + "：" + msg,
			Detail:  detail,
			Failed:  true,
		})
		a.update()
		return
	}
	msg := "远端已经是最新的，没有文件需要上传或删除。"
	if res.Uploaded > 0 || res.Deleted > 0 {
		msg = fmt.Sprintf("上传 %d 个文件，删除 %d 个文件。", res.Uploaded, res.Deleted)
	}
	note.set(name+"："+msg, false)
	note.setResult(&syncResultState{Title: "远端同步完成", Message: name + "：" + msg})
	a.update()
}

// testSync checks one remote's address and credentials without touching
// the vault's manifest.
func (a *app) testSync(provider remote.Provider) {
	settings := a.cfg.Sync.Normalized()
	var store remote.FS
	var err error
	if provider == remote.ProviderHTTP {
		store, err = settings.Server.FS()
	} else {
		store, err = settings.S3.FS()
	}
	note := a.syncNoteFor(provider)
	if err != nil {
		note.set(err.Error(), true)
		return
	}
	name := syncProviderLabel(provider)
	note.set("正在测试连接…", false)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if err := store.Ping(ctx); err != nil {
			note.set(name+" 连接失败："+err.Error(), true)
		} else {
			note.set(name+" 连接成功。", false)
		}
		a.update()
	}()
}

// restoreFromRemote downloads the selected remote into a new vault. It
// goes through the same engine as a normal sync, so the manifest is
// seeded for the files it brought in.
func (a *app) restoreFromRemote(provider remote.Provider) {
	if a.syncRestoring.Load() {
		return
	}
	note := a.syncNoteFor(provider)
	if err := a.applySyncSettings(); err != nil {
		a.setSyncNotes(err.Error(), true)
		a.update()
		return
	}
	job := a.syncJobFor(provider)
	if job == nil {
		note.set("同步尚未启动，无法恢复。", true)
		a.update()
		return
	}
	name := syncProviderLabel(provider)
	a.syncRestoring.Store(true)
	note.set("正在从"+name+"读取文件列表…", false)
	a.update()
	go func() {
		res, err := job.engine.Restore(context.Background())
		a.syncRestoring.Store(false)
		a.syncRestoreDone.Store(true)
		switch {
		case err != nil:
			note.set("从远端恢复失败："+err.Error(), true)
			note.setResult(&syncResultState{
				Title:   "远端恢复失败",
				Message: "没有完成从远端恢复到本地。",
				Detail:  err.Error(),
				Failed:  true,
			})
		case res.Restored == 0:
			msg := "远端没有可恢复的文件。"
			note.set(msg, false)
			note.setResult(&syncResultState{Title: "远端恢复完成", Message: msg})
		default:
			msg := fmt.Sprintf("已从%s恢复 %d 个文件到本地。", name, res.Restored)
			note.set(msg, false)
			note.setResult(&syncResultState{Title: "远端恢复完成", Message: msg})
		}
		a.update()
	}()
}

// heldPrefixes lists the paths whose files are in the trash. The mirror
// keeps their remote copies until the trash entry is purged.
func (a *app) heldPrefixes() ([]string, error) {
	if a.vault == nil {
		return nil, nil
	}
	entries, err := a.vault.ListTrash()
	if err != nil {
		return nil, err
	}
	var out []string
	for _, entry := range entries {
		out = append(out, entry.OriginalRel)
		if !entry.IsDir && entry.HasChildren {
			// A document's children live in the folder beside it, which
			// leaves with the same trash entry.
			out = append(out, strings.TrimSuffix(entry.OriginalRel, path.Ext(entry.OriginalRel)))
		}
	}
	return out, nil
}

// syncPurged tells the job that trash entries are gone for good, so their
// remote copies go now rather than at the next scan.
func (a *app) syncPurged(entries []TrashEntry) {
	if len(a.syncJobs) == 0 || len(entries) == 0 {
		return
	}
	var prefixes []string
	for _, entry := range entries {
		prefixes = append(prefixes, entry.OriginalRel)
		if !entry.IsDir && entry.HasChildren {
			prefixes = append(prefixes, strings.TrimSuffix(entry.OriginalRel, path.Ext(entry.OriginalRel)))
		}
	}
	for _, job := range a.syncJobs {
		job.Purge(prefixes)
	}
}

// purgeRemoteNow deletes the remote copies of entries in the foreground.
// The trash window uses syncPurged; tests use this one.
func (a *app) purgeRemoteNow(entries []TrashEntry) error {
	if len(a.syncJobs) == 0 || len(entries) == 0 {
		return nil
	}
	var prefixes []string
	for _, entry := range entries {
		prefixes = append(prefixes, entry.OriginalRel)
		if !entry.IsDir && entry.HasChildren {
			prefixes = append(prefixes, strings.TrimSuffix(entry.OriginalRel, path.Ext(entry.OriginalRel)))
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	for _, job := range a.syncJobs {
		if err := job.engine.DeletePaths(ctx, prefixes); err != nil {
			return err
		}
	}
	return nil
}

// flushSync sends what the last edits left before the app quits. It
// stops the job first, so no other sync is in the engine's way.
func (a *app) flushSync() {
	jobs := a.syncJobs
	if len(jobs) == 0 {
		return
	}
	a.syncJobs = nil
	for _, job := range jobs {
		job.cancel()
	}
	for _, job := range jobs {
		<-job.done
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for _, job := range jobs {
		if job.manual {
			// In manual mode closing the app is not a sync trigger.
			continue
		}
		_, _ = job.engine.SyncNow(ctx)
	}
}

func syncIntervalLabel(manual bool, seconds int) string {
	if manual {
		return "关闭（仅手动）"
	}
	return intervalLabel(seconds)
}

func intervalLabel(seconds int) string {
	switch seconds {
	case 30:
		return "30 秒"
	case 60:
		return "1 分钟"
	case 300:
		return "5 分钟"
	}
	return "15 秒"
}

func intervalSeconds(label string) int {
	switch label {
	case "30 秒":
		return 30
	case "1 分钟":
		return 60
	case "5 分钟":
		return 300
	}
	return 15
}
