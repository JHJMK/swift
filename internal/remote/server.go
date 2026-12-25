package remote

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

// The API a server of one's own speaks. The mirror sends whole files
// and deletes them; restoring a new vault lists and reads them. Neither
// needs multipart uploads or S3 signatures.
//
//	PUT    {base}/v1/files/{path}   the file's bytes, its Content-Type
//	DELETE {base}/v1/files/{path}   404 is success, as it is for S3
//	GET    {base}/v1/index          every file path, for restore
//	GET    {base}/v1/files/{path}   the file's bytes, for restore
//	PUT    {base}/v1/probe/{id}     the test connection's object
//	DELETE {base}/v1/probe/{id}
//
// {path} is the vault-relative path, slash separated and URL escaped.
// A server that asks for a token gets
// "Authorization: Bearer <token>".
const serverAPIPrefix = "/v1"

// serverAttempts is how many times one request is tried before it fails,
// as a proxy or a server restart may take the first one.
const serverAttempts = 4

// ServerStore mirrors a vault into a server of one's own over its HTTP
// API, rather than S3.
type ServerStore struct {
	base  *url.URL
	token string

	client    *http.Client
	target    string
	describe  string
	retryWait func(attempt int) time.Duration
}

var _ FS = (*ServerStore)(nil)

// NewServerStore opens the server s names.
func NewServerStore(settings ServerSettings) (*ServerStore, error) {
	settings = settings.Normalized()
	settings.Enabled = true
	if err := settings.Validate(); err != nil {
		return nil, err
	}
	base, err := serverEndpoint(settings.ServerURL)
	if err != nil {
		return nil, err
	}
	base.Path = strings.TrimSuffix(base.Path, "/")
	s := &ServerStore{
		base:  base,
		token: settings.ServerToken,
		client: &http.Client{
			Timeout: putTimeout,
			// A redirect would turn a PUT into a GET in the Go client:
			// the server's final address is the one to use.
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
		target:   settings.Target(),
		describe: settings.Describe(),
		retryWait: func(attempt int) time.Duration {
			return time.Duration(1<<uint(attempt-1)) * 500 * time.Millisecond
		},
	}
	return s, nil
}

// Target names the server and its path.
func (s *ServerStore) Target() string { return s.target }

// Describe names the server for people.
func (s *ServerStore) Describe() string { return s.describe }

// serverEndpoint parses the base address of a server: http or https,
// with an optional path prefix and nothing that a request could not
// carry.
func serverEndpoint(raw string) (*url.URL, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, errors.New("请填写服务地址")
	}
	if !strings.Contains(raw, "://") {
		raw = "https://" + raw
	}
	u, err := url.Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("服务地址无效：%v", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, errors.New("服务地址必须以 http:// 或 https:// 开头")
	}
	if u.Host == "" {
		return nil, errors.New("服务地址缺少主机名")
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("服务地址不能带查询参数或片段")
	}
	if u.User != nil {
		return nil, errors.New("服务地址不能包含账号密码")
	}
	return u, nil
}

// serverURLKey names the server and its prefix, for a manifest's target.
func serverURLKey(u *url.URL) string {
	return u.Scheme + "://" + u.Host + strings.TrimSuffix(u.EscapedPath(), "/")
}

// url returns the address of one resource under the server's prefix.
func (s *ServerStore) url(parts ...string) *url.URL {
	u := *s.base
	u.Path = strings.TrimSuffix(s.base.Path, "/") + serverAPIPrefix + "/" + strings.Join(parts, "/")
	u.RawPath = ""
	return &u
}

// fileURL is where rel lives on the server.
func (s *ServerStore) fileURL(rel string) (*url.URL, error) {
	if err := checkRel(rel); err != nil {
		return nil, err
	}
	return s.url("files", rel), nil
}

func (s *ServerStore) authorize(req *http.Request) {
	if s.token != "" {
		req.Header.Set("Authorization", "Bearer "+s.token)
	}
}

// PutFile uploads path as rel, with the body sent as it is.
func (s *ServerStore) PutFile(ctx context.Context, rel, path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	u, err := s.fileURL(rel)
	if err != nil {
		return err
	}
	contentType := mime.TypeByExtension(strings.ToLower(filepath.Ext(path)))
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	upload := func() error {
		req, err := http.NewRequestWithContext(ctx, http.MethodPut, u.String(),
			io.NewSectionReader(f, 0, info.Size()))
		if err != nil {
			return err
		}
		req.ContentLength = info.Size()
		req.Header.Set("Content-Type", contentType)
		s.authorize(req)
		return s.do(req)
	}
	if err := s.retry(ctx, upload); err != nil {
		return fmt.Errorf("上传 %s 失败：%w", rel, err)
	}
	return nil
}

// Delete removes rel from the server. A file already gone is not an
// error, as the mirror wants.
func (s *ServerStore) Delete(ctx context.Context, rel string) error {
	u, err := s.fileURL(rel)
	if err != nil {
		return err
	}
	remove := func() error {
		req, err := http.NewRequestWithContext(ctx, http.MethodDelete, u.String(), nil)
		if err != nil {
			return err
		}
		s.authorize(req)
		return s.do(req)
	}
	if err := s.retry(ctx, remove); err != nil {
		return fmt.Errorf("删除远端 %s 失败：%w", rel, err)
	}
	return nil
}

// Ping writes and removes a small object, which checks the address, the
// token and the write permission at once.
func (s *ServerStore) Ping(ctx context.Context) error {
	id := "probe-" + strconv.FormatInt(time.Now().UnixNano(), 10)
	u := s.url("probe", id)
	put := func() error {
		req, err := http.NewRequestWithContext(ctx, http.MethodPut, u.String(), bytes.NewReader([]byte("ok")))
		if err != nil {
			return err
		}
		req.ContentLength = 2
		req.Header.Set("Content-Type", "text/plain")
		s.authorize(req)
		return s.do(req)
	}
	if err := s.retry(ctx, put); err != nil {
		return fmt.Errorf("写入测试对象失败：%w", err)
	}
	remove := func() error {
		req, err := http.NewRequestWithContext(ctx, http.MethodDelete, u.String(), nil)
		if err != nil {
			return err
		}
		s.authorize(req)
		return s.do(req)
	}
	if err := s.retry(ctx, remove); err != nil {
		return fmt.Errorf("删除测试对象失败：%w", err)
	}
	return nil
}

// List reads the server's file index, which the restore flow uses to
// learn every path in a new vault before downloading it.
func (s *ServerStore) List(ctx context.Context) ([]string, error) {
	u := s.url("index")
	var out []string
	op := func() error {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
		if err != nil {
			return err
		}
		s.authorize(req)
		resp, err := s.client.Do(req)
		if err != nil {
			return err
		}
		defer resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			body, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<10))
			message := strings.TrimSpace(string(body))
			if message == "" {
				message = http.StatusText(resp.StatusCode)
			}
			return &serverHTTPError{Status: resp.StatusCode, Message: truncate(message, 400)}
		}
		var index struct {
			Files []struct {
				Path  string `json:"path"`
				Size  int64  `json:"size"`
				MTime int64  `json:"mtime"`
			} `json:"files"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&index); err != nil {
			return fmt.Errorf("解析远端清单失败：%w", err)
		}
		files := make([]string, 0, len(index.Files))
		for _, f := range index.Files {
			if err := checkRel(f.Path); err != nil {
				continue
			}
			files = append(files, f.Path)
		}
		sort.Strings(files)
		out = files
		return nil
	}
	if err := s.retry(ctx, op); err != nil {
		return nil, fmt.Errorf("读取远端清单失败：%w", err)
	}
	return out, nil
}

// Open downloads one file. The caller closes the returned body.
func (s *ServerStore) Open(ctx context.Context, rel string) (io.ReadCloser, error) {
	u, err := s.fileURL(rel)
	if err != nil {
		return nil, err
	}
	var body io.ReadCloser
	op := func() error {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
		if err != nil {
			return err
		}
		s.authorize(req)
		resp, err := s.client.Do(req)
		if err != nil {
			return err
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			data, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<10))
			_ = resp.Body.Close()
			message := strings.TrimSpace(string(data))
			if message == "" {
				message = http.StatusText(resp.StatusCode)
			}
			return &serverHTTPError{Status: resp.StatusCode, Message: truncate(message, 400)}
		}
		body = resp.Body
		return nil
	}
	if err := s.retry(ctx, op); err != nil {
		return nil, fmt.Errorf("下载 %s 失败：%w", rel, err)
	}
	return body, nil
}

// retry runs op until it succeeds, fails for good, or the context ends.
func (s *ServerStore) retry(ctx context.Context, op func() error) error {
	var lastErr error
	for attempt := 1; attempt <= serverAttempts; attempt++ {
		if attempt > 1 {
			var delay time.Duration
			if s.retryWait != nil {
				delay = s.retryWait(attempt - 1)
			}
			if delay <= 0 {
				if err := ctx.Err(); err != nil {
					return err
				}
			} else {
				timer := time.NewTimer(delay)
				select {
				case <-ctx.Done():
					timer.Stop()
					return ctx.Err()
				case <-timer.C:
				}
			}
		}
		lastErr = op()
		if lastErr == nil {
			return nil
		}
		if !serverRetryable(lastErr) {
			break
		}
		log.Printf("swift: server sync: attempt %d failed: %v", attempt, lastErr)
	}
	return lastErr
}

// serverRetryable reports whether a request may succeed if sent again.
func serverRetryable(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	var httpErr *serverHTTPError
	if errors.As(err, &httpErr) {
		switch httpErr.Status {
		case http.StatusTooManyRequests, http.StatusInternalServerError,
			http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
			return true
		}
		return false
	}
	// A reset connection or a temporary network failure can be tried
	// again.
	return true
}

// do sends one request and turns an error status into an error with what
// the server said about it.
func (s *ServerStore) do(req *http.Request) error {
	resp, err := s.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<10))
	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
		return nil
	case resp.StatusCode == http.StatusNotFound && req.Method == http.MethodDelete:
		return nil
	}
	message := strings.TrimSpace(string(body))
	if message == "" {
		message = http.StatusText(resp.StatusCode)
	}
	return &serverHTTPError{Status: resp.StatusCode, Message: truncate(message, 400)}
}

// serverHTTPError is an error status the server returned.
type serverHTTPError struct {
	Status  int
	Message string
}

func (e *serverHTTPError) Error() string {
	return fmt.Sprintf("服务返回 %d：%s", e.Status, e.Message)
}
