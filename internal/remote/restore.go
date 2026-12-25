package remote

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
)

// RestoreResult counts one restore into a new vault.
type RestoreResult struct {
	Restored int
	Total    int
}

// Restore downloads every file the remote lists into a vault with no
// local documents yet. It seeds the same manifest a normal sync uses, so
// the next sync knows the files are already matched and will not upload
// them again. It never overwrites an existing local file.
func (e *Engine) Restore(ctx context.Context) (RestoreResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return RestoreResult{}, err
	}
	if err := e.acquire(ctx); err != nil {
		return RestoreResult{}, err
	}
	defer e.release()
	e.setSyncing(true)
	res, err := e.restore(ctx)
	e.finish(Result{Scanned: res.Total}, err)
	return res, err
}

func (e *Engine) restore(ctx context.Context) (RestoreResult, error) {
	var res RestoreResult
	if e.hasEntries() {
		return res, errors.New("这里已经有同步记录，不能用作新电脑恢复；请先准备空的文档目录")
	}
	local, err := e.localFileCount()
	if err != nil {
		return res, fmt.Errorf("扫描本地文档失败：%w", err)
	}
	if local > 0 {
		return res, fmt.Errorf("当前文档目录已有 %d 个本地文件；从远端恢复只适用于空的文档目录", local)
	}

	files, err := e.fs.List(ctx)
	if err != nil {
		return res, err
	}
	sort.Strings(files)
	eligible := make([]string, 0, len(files))
	seen := make(map[string]bool, len(files))
	for _, rel := range files {
		if err := checkRel(rel); err != nil {
			return res, fmt.Errorf("远端清单包含非法路径 %q", rel)
		}
		if e.skipRestorePath(rel) {
			continue
		}
		if seen[rel] {
			return res, fmt.Errorf("远端清单有重复路径 %q", rel)
		}
		seen[rel] = true
		eligible = append(eligible, rel)
	}
	res.Total = len(eligible)
	if len(eligible) == 0 {
		return res, nil
	}

	swiftDir := filepath.Join(e.root, ".swift")
	if err := os.MkdirAll(swiftDir, 0o755); err != nil {
		return res, fmt.Errorf("创建 .swift 目录失败：%w", err)
	}
	staging, err := os.MkdirTemp(swiftDir, "restore-*")
	if err != nil {
		return res, fmt.Errorf("创建恢复临时目录失败：%w", err)
	}
	defer os.RemoveAll(staging)

	type download struct {
		rel  string
		path string
		hash string
	}
	downloads := make([]download, 0, len(eligible))
	for _, rel := range eligible {
		if err := ctx.Err(); err != nil {
			return res, err
		}
		src, err := e.fs.Open(ctx, rel)
		if err != nil {
			return res, fmt.Errorf("下载 %s 失败：%w", rel, err)
		}
		dst := filepath.Join(staging, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			_ = src.Close()
			return res, fmt.Errorf("准备下载 %s 失败：%w", rel, err)
		}
		out, err := os.Create(dst)
		if err != nil {
			_ = src.Close()
			return res, fmt.Errorf("准备下载 %s 失败：%w", rel, err)
		}
		h := sha256.New()
		_, copyErr := io.Copy(io.MultiWriter(out, h), src)
		closeErr := out.Close()
		_ = src.Close()
		if copyErr != nil {
			return res, fmt.Errorf("下载 %s 失败：%w", rel, copyErr)
		}
		if closeErr != nil {
			return res, fmt.Errorf("写入 %s 失败：%w", rel, closeErr)
		}
		downloads = append(downloads, download{
			rel: rel, path: dst, hash: hex.EncodeToString(h.Sum(nil)),
		})
	}

	for _, item := range downloads {
		target := filepath.Join(e.root, filepath.FromSlash(item.rel))
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			e.savePartialRestore()
			return res, fmt.Errorf("创建目录 %s 失败：%w", path.Dir(item.rel), err)
		}
		if _, err := os.Lstat(target); err == nil {
			e.savePartialRestore()
			return res, fmt.Errorf("目标文件已存在：%s", item.rel)
		} else if !errors.Is(err, os.ErrNotExist) {
			e.savePartialRestore()
			return res, fmt.Errorf("检查目标文件 %s 失败：%w", item.rel, err)
		}
		if err := os.Rename(item.path, target); err != nil {
			e.savePartialRestore()
			return res, fmt.Errorf("写入 %s 失败：%w", item.rel, err)
		}
		info, err := os.Stat(target)
		if err != nil {
			e.savePartialRestore()
			return res, fmt.Errorf("读取 %s 失败：%w", item.rel, err)
		}
		e.setEntry(item.rel, Entry{
			Size: info.Size(), MTime: info.ModTime().UnixNano(), Hash: item.hash,
		})
		res.Restored++
	}
	if err := e.save(); err != nil {
		return res, fmt.Errorf("保存同步状态失败：%w", err)
	}
	return res, nil
}

// skipRestorePath applies the same directory rules the sync walk uses,
// including a skipped directory at the vault root.
func (e *Engine) skipRestorePath(rel string) bool {
	if e.skip(rel, path.Base(rel), false) {
		return true
	}
	for dir := path.Dir(rel); dir != "." && dir != "/"; dir = path.Dir(dir) {
		if e.skip(dir, path.Base(dir), true) {
			return true
		}
	}
	return false
}

// savePartialRestore keeps the manifest in step with files that were
// already moved into the vault if a restore stops halfway.
func (e *Engine) savePartialRestore() {
	_ = e.save()
}

func (e *Engine) localFileCount() (int, error) {
	count := 0
	err := filepath.WalkDir(e.root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(e.root, p)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if rel == "." {
			return nil
		}
		if d.IsDir() {
			if e.skip(rel, d.Name(), true) {
				return filepath.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() || e.skip(rel, d.Name(), false) {
			return nil
		}
		count++
		return nil
	})
	if err != nil {
		return 0, err
	}
	return count, nil
}
